import { createHash } from 'node:crypto';
import { DEFAULT_SOUNDBOARD_SETTINGS, type SoundboardPlayDto, type SoundboardSettings, type SoundboardTokenDto, type SoundRule } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';

/** Schema della Soundboard (M4). Solo aggiunte. I suoni restano in `effect_sounds`. */
export const SOUNDBOARD_MIGRATIONS: Migration[] = [
  {
    id: 'soundboard/0001_init',
    sql: `
      CREATE TABLE soundboard_settings (
        id  INTEGER PRIMARY KEY CHECK (id = 1),
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE soundboard_sounds (
        sound_id TEXT PRIMARY KEY,
        def      TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE soundboard_users (
        user       TEXT PRIMARY KEY COLLATE NOCASE,
        muted      INTEGER NOT NULL CHECK (muted IN (0, 1)),
        actor      TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE soundboard_plays (
        id          TEXT PRIMARY KEY,
        sound_id    TEXT NOT NULL,
        sound_name  TEXT NOT NULL,
        user        TEXT,
        source      TEXT NOT NULL,
        status      TEXT NOT NULL,
        reason      TEXT,
        priority    INTEGER NOT NULL,
        cost        INTEGER NOT NULL DEFAULT 0,
        queued_at   INTEGER NOT NULL,
        started_at  INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX soundboard_plays_queued ON soundboard_plays(queued_at);
      -- Token della soundboard web: si salva solo l'hash SHA-256 (il token si mostra una volta).
      CREATE TABLE soundboard_tokens (
        id           TEXT PRIMARY KEY,
        label        TEXT NOT NULL,
        token_hash   TEXT NOT NULL UNIQUE,
        user_key     TEXT,
        sounds       TEXT NOT NULL CHECK (json_valid(sounds)),
        expires_at   INTEGER NOT NULL,
        revoked_at   INTEGER,
        max_plays    INTEGER NOT NULL DEFAULT 0,
        plays        INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        last_used_at INTEGER
      );
    `,
  },
];

export const hashToken = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

interface PlayRow {
  id: string;
  sound_id: string;
  sound_name: string;
  user: string | null;
  source: string;
  status: SoundboardPlayDto['status'];
  reason: string | null;
  priority: number;
  cost: number;
  queued_at: number;
  started_at: number | null;
  finished_at: number | null;
}
const toPlay = (r: PlayRow): SoundboardPlayDto => ({ id: r.id, soundId: r.sound_id, soundName: r.sound_name, user: r.user, source: r.source, status: r.status, reason: r.reason, priority: r.priority, cost: r.cost, queuedAt: r.queued_at, startedAt: r.started_at, finishedAt: r.finished_at });

interface TokenRow {
  id: string;
  label: string;
  token_hash: string;
  user_key: string | null;
  sounds: string;
  expires_at: number;
  revoked_at: number | null;
  max_plays: number;
  plays: number;
  created_at: number;
  last_used_at: number | null;
}
const toToken = (r: TokenRow): SoundboardTokenDto => ({ id: r.id, label: r.label, userKey: r.user_key, sounds: JSON.parse(r.sounds) as string[], expiresAt: r.expires_at, revokedAt: r.revoked_at, maxPlays: r.max_plays, plays: r.plays, createdAt: r.created_at, lastUsedAt: r.last_used_at });

export class SoundboardStore {
  readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  settings(): SoundboardSettings {
    const r = this.db.get<{ def: string }>('SELECT def FROM soundboard_settings WHERE id = 1');
    const s = r ? (JSON.parse(r.def) as Partial<SoundboardSettings>) : {};
    return { ...DEFAULT_SOUNDBOARD_SETTINGS, ...s, remote: { ...DEFAULT_SOUNDBOARD_SETTINGS.remote, ...(s.remote ?? {}) } };
  }
  saveSettings(s: SoundboardSettings): void {
    this.db.run('INSERT INTO soundboard_settings (id, def) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [JSON.stringify(s)]);
  }

  rules(): SoundRule[] {
    return this.db.all<{ def: string }>('SELECT def FROM soundboard_sounds').map((r) => JSON.parse(r.def) as SoundRule);
  }
  rule(soundId: string): SoundRule | null {
    const r = this.db.get<{ def: string }>('SELECT def FROM soundboard_sounds WHERE sound_id = ?', [soundId]);
    return r ? (JSON.parse(r.def) as SoundRule) : null;
  }
  saveRule(r: SoundRule): void {
    this.db.run('INSERT INTO soundboard_sounds (sound_id, def) VALUES (?, ?) ON CONFLICT(sound_id) DO UPDATE SET def = excluded.def', [r.soundId, JSON.stringify(r)]);
  }
  deleteRule(soundId: string): void {
    this.db.run('DELETE FROM soundboard_sounds WHERE sound_id = ?', [soundId]);
  }

  muted(user: string): boolean {
    return this.db.get<{ muted: number }>('SELECT muted FROM soundboard_users WHERE user = ?', [user])?.muted === 1;
  }
  setMuted(user: string, muted: boolean, actor: string | null): void {
    if (!muted) this.db.run('DELETE FROM soundboard_users WHERE user = ?', [user]);
    else this.db.run('INSERT INTO soundboard_users (user, muted, actor, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(user) DO UPDATE SET muted = 1, actor = excluded.actor, updated_at = excluded.updated_at', [user, actor, Date.now()]);
  }
  mutedUsers(): { user: string; actor: string | null; updatedAt: number }[] {
    return this.db.all<{ user: string; actor: string | null; updated_at: number }>('SELECT user, actor, updated_at FROM soundboard_users WHERE muted = 1 ORDER BY updated_at DESC').map((r) => ({ user: r.user, actor: r.actor, updatedAt: r.updated_at }));
  }

  savePlay(p: SoundboardPlayDto): void {
    this.db.run(
      `INSERT INTO soundboard_plays (id, sound_id, sound_name, user, source, status, reason, priority, cost, queued_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, reason = excluded.reason, priority = excluded.priority, started_at = excluded.started_at, finished_at = excluded.finished_at`,
      [p.id, p.soundId, p.soundName, p.user, p.source.slice(0, 120), p.status, p.reason, p.priority, p.cost, p.queuedAt, p.startedAt, p.finishedAt],
    );
  }
  plays(limit = 100): SoundboardPlayDto[] {
    return this.db.all<PlayRow>('SELECT * FROM soundboard_plays ORDER BY queued_at DESC, id DESC LIMIT ?', [Math.min(Math.max(limit, 1), 500)]).map(toPlay);
  }
  /** Dopo un riavvio i suoni in coda o in riproduzione non suonano più: chiusi (i costi si rimborsano). */
  stalePlays(): SoundboardPlayDto[] {
    return this.db.all<PlayRow>("SELECT * FROM soundboard_plays WHERE status IN ('queued','playing')").map(toPlay);
  }
  prunePlays(before: number): void {
    this.db.run('DELETE FROM soundboard_plays WHERE queued_at < ?', [before]);
  }

  tokens(): SoundboardTokenDto[] {
    return this.db.all<TokenRow>('SELECT * FROM soundboard_tokens ORDER BY created_at DESC').map(toToken);
  }
  insertToken(t: SoundboardTokenDto, hash: string): void {
    this.db.run('INSERT INTO soundboard_tokens (id, label, token_hash, user_key, sounds, expires_at, revoked_at, max_plays, plays, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, NULL)', [
      t.id,
      t.label,
      hash,
      t.userKey,
      JSON.stringify(t.sounds),
      t.expiresAt,
      t.maxPlays,
      t.createdAt,
    ]);
  }
  tokenByHash(hash: string): SoundboardTokenDto | null {
    const r = this.db.get<TokenRow>('SELECT * FROM soundboard_tokens WHERE token_hash = ?', [hash]);
    return r ? toToken(r) : null;
  }
  revokeToken(id: string, now: number): boolean {
    return this.db.run('UPDATE soundboard_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [now, id]).changes > 0;
  }
  /** Conta una riproduzione; false se il token ha raggiunto il massimo (controllo atomico). */
  useToken(id: string, now: number): boolean {
    return this.db.run('UPDATE soundboard_tokens SET plays = plays + 1, last_used_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND (max_plays = 0 OR plays < max_plays)', [now, id, now]).changes > 0;
  }
  /** Restituisce la riproduzione contata da `useToken` quando il suono poi non parte (rifiutato dai controlli). */
  releaseToken(id: string): void {
    this.db.run('UPDATE soundboard_tokens SET plays = plays - 1 WHERE id = ? AND plays > 0', [id]);
  }
  countActiveTokens(now: number): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM soundboard_tokens WHERE revoked_at IS NULL AND expires_at > ?', [now])?.n ?? 0;
  }
}
