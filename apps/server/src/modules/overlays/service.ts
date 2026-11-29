import { createHash } from 'node:crypto';
import type { OverlayEventPayload, OverlayPayload, StreamEvent } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { KeysLockedError } from '../../core/security/keys.ts';
import { randomToken, ulid } from '../../core/ids.ts';

export const OVERLAY_MIGRATIONS: Migration[] = [
  {
    id: 'overlays/0001_overlays',
    sql: `
      CREATE TABLE overlays (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('events')),
        created_at TEXT NOT NULL
      );

      CREATE TABLE overlay_tokens (
        id           TEXT PRIMARY KEY,
        overlay_id   TEXT NOT NULL REFERENCES overlays(id) ON DELETE CASCADE,
        token_hash   TEXT NOT NULL UNIQUE,
        token_enc    TEXT NOT NULL,
        token_hint   TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        revoked_at   TEXT,
        last_used_at TEXT
      );
      CREATE INDEX overlay_tokens_overlay ON overlay_tokens(overlay_id);

      -- Messaggi numerati per overlay: base del "resume" dopo una riconnessione.
      CREATE TABLE overlay_messages (
        seq        INTEGER PRIMARY KEY AUTOINCREMENT,
        overlay_id TEXT NOT NULL REFERENCES overlays(id) ON DELETE CASCADE,
        event_id   TEXT NOT NULL,
        payload    TEXT NOT NULL CHECK (json_valid(payload)),
        created_at INTEGER NOT NULL,
        acked_at   INTEGER,
        UNIQUE (overlay_id, event_id)
      );
      CREATE INDEX overlay_messages_resume ON overlay_messages(overlay_id, seq);
    `,
  },
];

export const OVERLAY_KINDS = ['events'] as const;
export type OverlayKind = (typeof OVERLAY_KINDS)[number];

/** Finestra di riproduzione: dopo una disconnessione più lunga non ha senso mostrare eventi vecchi. */
export const REPLAY_WINDOW_MS = 5 * 60_000;
const MESSAGE_RETENTION_MS = 24 * 3600_000;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export interface OverlayRecord {
  id: string;
  name: string;
  kind: OverlayKind;
  createdAt: string;
}

export interface StoredMessage {
  seq: number;
  payload: OverlayPayload;
}

export type TokenLookup = { status: 'ok'; overlay: OverlayRecord } | { status: 'revoked' } | { status: 'invalid' };

const EXTRA_KEYS = ['months', 'tier', 'count', 'viewers', 'rewardTitle', 'rewardId', 'color', 'isGift', 'gifter', 'level'] as const;

export function toOverlayPayload(e: StreamEvent): OverlayEventPayload {
  const extra: Record<string, string | number | boolean | null> = {};
  for (const k of EXTRA_KEYS) {
    const v = e.data[k];
    if (v === null || typeof v === 'number' || typeof v === 'boolean') extra[k] = v;
    else if (typeof v === 'string') extra[k] = v.slice(0, 120);
  }
  return {
    eventId: e.id,
    platform: e.platform,
    type: e.type,
    displayName: e.user?.displayName?.slice(0, 64) ?? null,
    amount: e.amount,
    message: e.message?.slice(0, 500) ?? null,
    test: e.test,
    occurredAt: e.occurredAt,
    ...(Object.keys(extra).length ? { extra } : {}),
  };
}

/** Cifratura dei segreti a riposo (implementata da KeyManager). */
export interface SecretCipher {
  encrypt(plaintext: string, aad: string): string;
  decrypt(sealed: string, aad: string): string;
}

export class OverlayService {
  private readonly db: Database;
  private readonly secrets: SecretCipher;
  private readonly now: () => number;

  constructor(db: Database, secrets: SecretCipher, now: () => number = Date.now) {
    this.db = db;
    this.secrets = secrets;
    this.now = now;
  }

  aad(tokenId: string) {
    return `overlay_tokens:token:${tokenId}`;
  }

  /** Il token in chiaro, se le chiavi sono disponibili; altrimenti null (l'URL resta valido via hash). */
  private reveal(tokenId: string, sealed: string): string | null {
    if (!sealed) return null;
    try {
      return this.secrets.decrypt(sealed, this.aad(tokenId));
    } catch (e) {
      if (e instanceof KeysLockedError) return null;
      throw e;
    }
  }

  list(): (OverlayRecord & { token: string | null; tokenHint: string | null })[] {
    const rows = this.db.all<{ id: string; name: string; kind: OverlayKind; created_at: string; tid: string | null; token_enc: string | null; token_hint: string | null }>(
      `SELECT o.id, o.name, o.kind, o.created_at, t.id AS tid, t.token_enc, t.token_hint
       FROM overlays o LEFT JOIN overlay_tokens t ON t.overlay_id = o.id AND t.revoked_at IS NULL
       ORDER BY o.created_at`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      createdAt: r.created_at,
      token: r.tid && r.token_enc ? this.reveal(r.tid, r.token_enc) : null,
      tokenHint: r.token_hint,
    }));
  }

  get(id: string): OverlayRecord | null {
    const r = this.db.get<{ id: string; name: string; kind: OverlayKind; created_at: string }>('SELECT * FROM overlays WHERE id = ?', [id]);
    return r ? { id: r.id, name: r.name, kind: r.kind, createdAt: r.created_at } : null;
  }

  create(name: string, kind: OverlayKind): OverlayRecord {
    const id = ulid();
    this.db.transaction(() => {
      this.db.run('INSERT INTO overlays (id, name, kind, created_at) VALUES (?, ?, ?, ?)', [id, name, kind, new Date(this.now()).toISOString()]);
      this.issueToken(id);
    });
    return this.get(id)!;
  }

  rename(id: string, name: string): boolean {
    return this.db.run('UPDATE overlays SET name = ? WHERE id = ?', [name, id]).changes > 0;
  }

  delete(id: string): boolean {
    return this.db.run('DELETE FROM overlays WHERE id = ?', [id]).changes > 0;
  }

  private issueToken(overlayId: string): string {
    const token = randomToken(32);
    const tid = ulid();
    this.db.run('INSERT INTO overlay_tokens (id, overlay_id, token_hash, token_enc, token_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      tid,
      overlayId,
      sha256(token),
      this.secrets.encrypt(token, this.aad(tid)),
      token.slice(-4),
      new Date(this.now()).toISOString(),
    ]);
    return token;
  }

  /** Revoca il token attivo e ne emette uno nuovo. Il vecchio URL smette di funzionare subito. */
  regenerate(overlayId: string): string {
    return this.db.transaction(() => {
      this.revokeAll(overlayId);
      return this.issueToken(overlayId);
    });
  }

  /** Revoca tutti i token: l'overlay resta, ma nessun URL è valido finché non se ne genera uno nuovo. */
  revokeAll(overlayId: string): number {
    // Del token revocato resta solo l'hash (per rispondere "revocato" invece di "non valido"): la copia cifrata non serve più.
    return this.db.run("UPDATE overlay_tokens SET revoked_at = ?, token_enc = '' WHERE overlay_id = ? AND revoked_at IS NULL", [new Date(this.now()).toISOString(), overlayId]).changes;
  }

  /** Chiavi perse e segreti scartati: nessun URL è più rivisualizzabile, quindi vanno tutti rigenerati. */
  revokeEverything(): number {
    return this.db.run("UPDATE overlay_tokens SET revoked_at = ?, token_enc = '' WHERE revoked_at IS NULL", [new Date(this.now()).toISOString()]).changes;
  }

  lookupToken(token: string): TokenLookup {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return { status: 'invalid' };
    const r = this.db.get<{ id: string; overlay_id: string; revoked_at: string | null }>('SELECT id, overlay_id, revoked_at FROM overlay_tokens WHERE token_hash = ?', [sha256(token)]);
    if (!r) return { status: 'invalid' };
    if (r.revoked_at) return { status: 'revoked' };
    const overlay = this.get(r.overlay_id);
    if (!overlay) return { status: 'invalid' };
    this.db.run('UPDATE overlay_tokens SET last_used_at = ? WHERE id = ?', [new Date(this.now()).toISOString(), r.id]);
    return { status: 'ok', overlay };
  }

  /**
   * Overlay che devono ricevere un evento: tutti tranne gli overlay "effects" (che ricevono solo
   * i comandi degli effetti interattivi). Gli eventi interni (comandi, timer...) non vanno agli overlay.
   */
  targetsFor(e: StreamEvent): OverlayRecord[] {
    if (e.platform === 'system' && !e.test) return [];
    if (e.platform === 'obs' || e.platform === 'bridge' || e.platform === 'webhook') return [];
    if (e.platform === 'system' && ['command', 'command_cooldown', 'timer', 'schedule', 'started', 'global_changed', 'group_changed', 'quote_added', 'effect_played', 'file_changed'].includes(e.type)) return [];
    return this.db.all<{ id: string; name: string; kind: OverlayKind; created_at: string }>("SELECT o.* FROM overlays o LEFT JOIN overlay_docs d ON d.overlay_id = o.id WHERE o.kind = 'events' AND (d.mode IS NULL OR d.mode <> 'effects')").map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      createdAt: r.created_at,
    }));
  }

  /** Accoda il messaggio per l'overlay. Idempotente: un secondo tentativo di consegna non crea duplicati. */
  enqueue(overlayId: string, payload: OverlayPayload): { seq: number; inserted: boolean } {
    const ins = this.db.run('INSERT INTO overlay_messages (overlay_id, event_id, payload, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (overlay_id, event_id) DO NOTHING', [
      overlayId,
      payload.eventId,
      JSON.stringify(payload),
      this.now(),
    ]);
    if (ins.changes) return { seq: ins.lastInsertRowid, inserted: true };
    const r = this.db.get<{ seq: number }>('SELECT seq FROM overlay_messages WHERE overlay_id = ? AND event_id = ?', [overlayId, payload.eventId]);
    return { seq: r!.seq, inserted: false };
  }

  currentSeq(overlayId: string): number {
    return this.db.get<{ s: number | null }>('SELECT MAX(seq) AS s FROM overlay_messages WHERE overlay_id = ?', [overlayId])?.s ?? 0;
  }

  /** Messaggi persi durante la disconnessione, entro la finestra di riproduzione. */
  missedSince(overlayId: string, lastSeq: number, limit = 100): StoredMessage[] {
    return this.db
      .all<{ seq: number; payload: string }>('SELECT seq, payload FROM overlay_messages WHERE overlay_id = ? AND seq > ? AND created_at >= ? ORDER BY seq LIMIT ?', [
        overlayId,
        lastSeq,
        this.now() - REPLAY_WINDOW_MS,
        limit,
      ])
      .map((r) => ({ seq: r.seq, payload: JSON.parse(r.payload) as OverlayPayload }));
  }

  ack(overlayId: string, seq: number): boolean {
    return this.db.run('UPDATE overlay_messages SET acked_at = ? WHERE overlay_id = ? AND seq = ? AND acked_at IS NULL', [this.now(), overlayId, seq]).changes > 0;
  }

  eventIdOf(overlayId: string, seq: number): string | null {
    return this.db.get<{ event_id: string }>('SELECT event_id FROM overlay_messages WHERE overlay_id = ? AND seq = ?', [overlayId, seq])?.event_id ?? null;
  }

  messageState(overlayId: string, eventId: string): { seq: number; acked: boolean } | null {
    const r = this.db.get<{ seq: number; acked_at: number | null }>('SELECT seq, acked_at FROM overlay_messages WHERE overlay_id = ? AND event_id = ?', [overlayId, eventId]);
    return r ? { seq: r.seq, acked: r.acked_at !== null } : null;
  }

  prune(): number {
    return this.db.run('DELETE FROM overlay_messages WHERE created_at < ?', [this.now() - MESSAGE_RETENTION_MS]).changes;
  }
}
