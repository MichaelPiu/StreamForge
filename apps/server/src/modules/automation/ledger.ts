import { Type } from 'typebox';
import { HttpError } from '../../api/http.ts';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { ulid } from '../../core/ids.ts';

/**
 * Registro dei punti (M4, D-38): ogni variazione di punti o XP è una riga append-only.
 *
 * - Il saldo dei punti resta in `automation_points` (lo leggono le sotto-azioni 0.2.0, il costo dei
 *   comandi e il widget classifica dell'overlay) ed è aggiornato nella stessa transazione SQLite
 *   della riga del registro: per ogni utente SUM(delta) = saldo (`verify()`).
 * - Idempotenza: una chiave (`idem_key`, UNIQUE) per ogni accredito/addebito automatico. Una seconda
 *   scrittura con la stessa chiave non cambia nulla e restituisce l'esito della prima: una consegna
 *   ripetuta dell'Event Bus non assegna né addebita due volte.
 * - Le righe non si modificano né si cancellano: una correzione è una riga `reversal` che punta
 *   all'originale (una sola correzione per riga, indice unico parziale).
 * - I punti sono esclusivamente virtuali: nessuna conversione in denaro esiste nel codice.
 */

export const LEDGER_MIGRATIONS: Migration[] = [
  {
    id: 'automation/0005_points_ledger',
    sql: `
      CREATE TABLE points_ledger (
        id            TEXT PRIMARY KEY,
        user          TEXT NOT NULL COLLATE NOCASE,
        currency      TEXT NOT NULL CHECK (currency IN ('points','xp')),
        delta         INTEGER NOT NULL CHECK (delta <> 0),
        balance_after INTEGER NOT NULL,
        kind          TEXT NOT NULL,
        reason        TEXT NOT NULL DEFAULT '',
        idem_key      TEXT UNIQUE,
        ref           TEXT,
        actor         TEXT,
        reverses      TEXT REFERENCES points_ledger(id),
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX points_ledger_user ON points_ledger(user, currency, created_at);
      CREATE INDEX points_ledger_kind ON points_ledger(kind, created_at);
      CREATE UNIQUE INDEX points_ledger_reverses ON points_ledger(reverses) WHERE reverses IS NOT NULL;
      -- Saldi esistenti (0.2.0, M1–M3): una riga di apertura per utente, così SUM(delta) = saldo.
      INSERT INTO points_ledger (id, user, currency, delta, balance_after, kind, reason, idem_key, created_at)
        SELECT 'open-' || lower(hex(randomblob(10))), user, 'points', points, points, 'opening', 'Saldo precedente al registro', 'opening:' || lower(user), updated_at
        FROM automation_points WHERE points <> 0;
    `,
  },
  {
    // Fase 4 (Step 4.2): storico ordinato per (created_at, id) con cursore stabile. Solo indici,
    // nessuna riga toccata: lo storico senza filtri e quello di un utente restano letture indicizzate.
    id: 'automation/0006_ledger_history_index',
    sql: `
      CREATE INDEX points_ledger_time ON points_ledger(created_at, id);
      CREATE INDEX points_ledger_user_time ON points_ledger(user, created_at, id);
    `,
  },
];

/** Massimo valore di una data in JavaScript (ms dall'epoca Unix, UTC). */
export const MAX_TIME_MS = 8_640_000_000_000_000;

/** Querystring dello storico, condivisa dalle due rotte. Parametri sconosciuti ignorati (client 0.3.0). */
export const LEDGER_QUERY_SCHEMA = Type.Object({
  user: Type.Optional(Type.String({ maxLength: 120 })),
  currency: Type.Optional(Type.Union([Type.Literal('points'), Type.Literal('xp')])),
  kind: Type.Optional(Type.String({ maxLength: 20 })),
  before: Type.Optional(Type.String({ maxLength: 40 })),
  from: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_TIME_MS })),
  to: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_TIME_MS })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
});

/** Storico per le rotte: 400 per intervallo vuoto o cursore inesistente, poi `list()`. Sola lettura. */
export function ledgerHistory(ledger: PointsLedger, q: LedgerQuery): LedgerEntry[] {
  const bad = ledger.checkQuery(q);
  if (bad === 'invalid_range') throw new HttpError(400, bad, 'Intervallo non valido: «from» deve precedere «to»');
  if (bad === 'invalid_cursor') throw new HttpError(400, bad, 'Cursore «before» sconosciuto');
  return ledger.list(q);
}

/**
 * Filtri dello storico (`GET /api/v1/community/ledger`, `GET /api/v1/automation/points/ledger`).
 * Ordine: dal più recente, `created_at DESC, id DESC` (l'id ULID è crescente nello stesso millisecondo).
 * `before` è l'id dell'ultima riga della pagina precedente; `from` incluso e `to` escluso, in ms UTC.
 */
export interface LedgerQuery {
  user?: string;
  currency?: Currency;
  kind?: string;
  before?: string;
  from?: number;
  to?: number;
  limit?: number;
}

export const LEDGER_KINDS = ['opening', 'earn', 'spend', 'command', 'admin', 'refund', 'reversal', 'game', 'transfer', 'reset', 'reward', 'automation', 'watch'] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];
export type Currency = 'points' | 'xp';

export interface LedgerEntry {
  id: string;
  user: string;
  currency: Currency;
  delta: number;
  balanceAfter: number;
  kind: string;
  reason: string;
  idemKey: string | null;
  ref: string | null;
  actor: string | null;
  reverses: string | null;
  reversedBy: string | null;
  createdAt: number;
}

export interface PostInput {
  user: string;
  displayName?: string;
  delta: number;
  kind: LedgerKind;
  currency?: Currency;
  reason?: string;
  idemKey?: string | null;
  ref?: string | null;
  actor?: string | null;
  reverses?: string | null;
  /** Rifiuta se il saldo andrebbe sotto zero (addebiti). */
  requireBalance?: boolean;
}

export type PostResult = { ok: true; balance: number; entry: LedgerEntry | null; duplicate: boolean } | { ok: false; balance: number; reason: 'insufficient' | 'invalid'; duplicate: false };

interface Row {
  id: string;
  user: string;
  currency: string;
  delta: number;
  balance_after: number;
  kind: string;
  reason: string;
  idem_key: string | null;
  ref: string | null;
  actor: string | null;
  reverses: string | null;
  reversed_by?: string | null;
  created_at: number;
}

const toEntry = (r: Row): LedgerEntry => ({
  id: r.id,
  user: r.user,
  currency: r.currency as Currency,
  delta: r.delta,
  balanceAfter: r.balance_after,
  kind: r.kind,
  reason: r.reason,
  idemKey: r.idem_key,
  ref: r.ref,
  actor: r.actor,
  reverses: r.reverses,
  reversedBy: r.reversed_by ?? null,
  createdAt: r.created_at,
});

const MAX_ABS = 1_000_000_000;

/**
 * Un `duplicate` di `post()` è un nuovo tentativo legittimo solo se la riga già registrata ha lo
 * stesso utente, valuta e importo della richiesta; altrimenti la chiave è in conflitto (nessun effetto).
 */
export function sameEffect(e: LedgerEntry | null, user: string, currency: Currency, delta: number): boolean {
  return e !== null && e.user === user.trim() && e.currency === currency && e.delta === Math.trunc(delta);
}

/** Saldo XP: tenuto dal modulo Community (`community_profiles`), se presente. */
export interface XpBalancePort {
  get(user: string): number;
  set(user: string, displayName: string, xp: number): void;
}

export class PointsLedger {
  private readonly db: Database;
  private readonly now: () => number;
  /** Fornito dal modulo Community quando è attivo; senza, l'XP non si registra. */
  xp: XpBalancePort | null = null;
  /** Modulo Creator (M5): avvisato dopo ogni movimento nuovo (mai per i duplicati). Gli errori non toccano il registro. */
  onPosted: ((e: LedgerEntry) => void) | null = null;

  constructor(db: Database, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  balance(user: string, currency: Currency = 'points'): number {
    if (currency === 'xp') return this.xp?.get(user) ?? 0;
    return this.db.get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
  }

  private byKey(key: string): Row | undefined {
    return this.db.get<Row>('SELECT * FROM points_ledger WHERE idem_key = ?', [key]);
  }

  /** Movimento registrato con la chiave di idempotenza esatta (null se assente). */
  entryByKey(key: string): LedgerEntry | null {
    const r = this.byKey(key.slice(0, 200));
    return r ? toEntry(r) : null;
  }

  /**
   * Una variazione atomica: controllo del saldo, riga del registro e saldo aggiornato nella stessa
   * transazione. Con `idemKey` già usata restituisce l'esito originale (duplicate: true).
   */
  post(i: PostInput): PostResult {
    const delta = Math.trunc(i.delta);
    const currency = i.currency ?? 'points';
    const user = i.user.trim();
    if (!user || user.length > 120) return { ok: false, balance: 0, reason: 'invalid', duplicate: false };
    if (!Number.isFinite(delta) || Math.abs(delta) > MAX_ABS) return { ok: false, balance: this.balance(user, currency), reason: 'invalid', duplicate: false };
    if (currency === 'xp' && !this.xp) return { ok: false, balance: 0, reason: 'invalid', duplicate: false };
    const key = i.idemKey ? i.idemKey.slice(0, 200) : null;
    const r = this.db.transaction((): PostResult => {
      if (key) {
        const prev = this.byKey(key);
        if (prev) return { ok: true, balance: this.balance(user, currency), entry: toEntry(prev), duplicate: true };
      }
      const cur = this.balance(user, currency);
      if (delta === 0) return { ok: true, balance: cur, entry: null, duplicate: false };
      const next = cur + delta;
      if (i.requireBalance && next < 0) return { ok: false, balance: cur, reason: 'insufficient', duplicate: false };
      const name = (i.displayName || user.split(':').pop() || user).slice(0, 80);
      if (currency === 'points') {
        this.db.run(
          'INSERT INTO automation_points (user, display_name, points, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET points = excluded.points, display_name = excluded.display_name, updated_at = excluded.updated_at',
          [user, name, next, this.now()],
        );
      } else this.xp!.set(user, name, next);
      const row: Row = { id: ulid(this.now()), user, currency, delta, balance_after: next, kind: i.kind, reason: (i.reason ?? '').slice(0, 300), idem_key: key, ref: i.ref?.slice(0, 200) ?? null, actor: i.actor?.slice(0, 80) ?? null, reverses: i.reverses ?? null, created_at: this.now() };
      this.db.run('INSERT INTO points_ledger (id, user, currency, delta, balance_after, kind, reason, idem_key, ref, actor, reverses, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        row.id,
        row.user,
        row.currency,
        row.delta,
        row.balance_after,
        row.kind,
        row.reason,
        row.idem_key,
        row.ref,
        row.actor,
        row.reverses,
        row.created_at,
      ]);
      return { ok: true, balance: next, entry: toEntry(row), duplicate: false };
    });
    if (r.ok && !r.duplicate && r.entry && this.onPosted) {
      try {
        this.onPosted(r.entry);
      } catch {
        /* un ascoltatore non può far fallire il registro */
      }
    }
    return r;
  }

  /** Trasferimento tra due utenti in un'unica transazione (entrambe le righe o nessuna). */
  transfer(o: { from: string; fromName?: string; to: string; toName?: string; amount: number; idemKey?: string | null; actor?: string | null; reason?: string }): PostResult {
    const amount = Math.trunc(o.amount);
    if (amount <= 0 || o.from.toLowerCase() === o.to.toLowerCase()) return { ok: false, balance: this.balance(o.from), reason: 'invalid', duplicate: false };
    return this.db.transaction(() => {
      const out = this.post({ user: o.from, displayName: o.fromName, delta: -amount, kind: 'transfer', requireBalance: true, idemKey: o.idemKey ? `${o.idemKey}:out` : null, ref: o.to, actor: o.actor, reason: o.reason });
      if (!out.ok || out.duplicate) return out;
      this.post({ user: o.to, displayName: o.toName, delta: amount, kind: 'transfer', idemKey: o.idemKey ? `${o.idemKey}:in` : null, ref: o.from, actor: o.actor, reason: o.reason });
      return out;
    });
  }

  /**
   * Correzione: una riga opposta che punta all'originale. Una riga si corregge una sola volta;
   * una correzione o un'apertura non si correggono. Con `requireBalance` (default) un accredito già
   * speso non si storna sotto zero.
   */
  reverse(id: string, o: { actor: string; reason: string; allowNegative?: boolean }): PostResult | { ok: false; reason: 'not_found' | 'already_reversed' | 'not_reversible'; balance: number; duplicate: false } {
    return this.db.transaction(() => {
      const r = this.db.get<Row>('SELECT * FROM points_ledger WHERE id = ?', [id]);
      if (!r) return { ok: false as const, reason: 'not_found' as const, balance: 0, duplicate: false as const };
      if (r.kind === 'reversal' || r.kind === 'opening' || r.kind === 'reset') return { ok: false as const, reason: 'not_reversible' as const, balance: this.balance(r.user, r.currency as Currency), duplicate: false as const };
      if (this.db.get('SELECT 1 FROM points_ledger WHERE reverses = ?', [id])) return { ok: false as const, reason: 'already_reversed' as const, balance: this.balance(r.user, r.currency as Currency), duplicate: false as const };
      return this.post({ user: r.user, delta: -r.delta, kind: 'reversal', currency: r.currency as Currency, reverses: r.id, actor: o.actor, reason: o.reason, requireBalance: !o.allowNegative && r.delta > 0 });
    });
  }

  /** Azzeramento tracciato: una riga `reset` per ogni saldo diverso da zero (o per un solo utente). */
  reset(o: { user?: string; actor: string; reason?: string }): number {
    return this.db.transaction(() => {
      const rows = o.user ? this.db.all<{ user: string; points: number }>('SELECT user, points FROM automation_points WHERE user = ? AND points <> 0', [o.user]) : this.db.all<{ user: string; points: number }>('SELECT user, points FROM automation_points WHERE points <> 0');
      for (const r of rows) this.post({ user: r.user, delta: -r.points, kind: 'reset', actor: o.actor, reason: o.reason ?? 'Azzeramento dei punti' });
      return rows.length;
    });
  }

  list(q: LedgerQuery = {}): LedgerEntry[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.user) {
      where.push('l.user = ?');
      params.push(q.user);
    }
    if (q.currency) {
      where.push('l.currency = ?');
      params.push(q.currency);
    }
    if (q.kind) {
      where.push('l.kind = ?');
      params.push(q.kind);
    }
    if (q.from !== undefined) {
      where.push('l.created_at >= ?');
      params.push(q.from);
    }
    if (q.to !== undefined) {
      where.push('l.created_at < ?');
      params.push(q.to);
    }
    if (q.before) {
      // Cursore keyset: le righe che vengono dopo quella indicata nell'ordine dello storico.
      // Il registro è append-only, quindi la riga del cursore esiste sempre e non cambia.
      const c = this.db.get<{ created_at: number }>('SELECT created_at FROM points_ledger WHERE id = ?', [q.before]);
      if (!c) return [];
      where.push('(l.created_at, l.id) < (?, ?)');
      params.push(c.created_at, q.before);
    }
    params.push(Math.min(Math.max(q.limit ?? 100, 1), 500));
    return this.db
      .all<Row>(
        `SELECT l.*, (SELECT r.id FROM points_ledger r WHERE r.reverses = l.id) AS reversed_by FROM points_ledger l ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.created_at DESC, l.id DESC LIMIT ?`,
        params,
      )
      .map(toEntry);
  }

  /** Controlli dei filtri dello storico che lo schema della rotta non può esprimere. */
  checkQuery(q: LedgerQuery): 'invalid_range' | 'invalid_cursor' | null {
    if (q.from !== undefined && q.to !== undefined && q.from >= q.to) return 'invalid_range';
    if (q.before && !this.db.get('SELECT 1 FROM points_ledger WHERE id = ?', [q.before])) return 'invalid_cursor';
    return null;
  }

  entry(id: string): LedgerEntry | null {
    const r = this.db.get<Row>('SELECT l.*, (SELECT r.id FROM points_ledger r WHERE r.reverses = l.id) AS reversed_by FROM points_ledger l WHERE l.id = ?', [id]);
    return r ? toEntry(r) : null;
  }

  /** Somma delle variazioni di un utente da un istante (limiti giornalieri, statistiche). */
  sumSince(user: string, since: number, kinds: string[], currency: Currency = 'points'): number {
    if (!kinds.length) return 0;
    return this.db.get<{ s: number | null }>(`SELECT SUM(delta) AS s FROM points_ledger WHERE user = ? AND currency = ? AND created_at >= ? AND kind IN (${kinds.map(() => '?').join(',')})`, [user, currency, since, ...kinds])?.s ?? 0;
  }

  /** Verifica dell'invariante: per ogni utente SUM(delta) del registro = saldo materializzato. */
  verify(): { ok: boolean; users: number; mismatches: { user: string; balance: number; ledger: number }[] } {
    const rows = this.db.all<{ user: string; balance: number; ledger: number }>(
      `SELECT u.user AS user, u.balance AS balance, COALESCE(l.s, 0) AS ledger FROM
         (SELECT user, points AS balance FROM automation_points
          UNION SELECT user, 0 FROM points_ledger WHERE currency = 'points' AND user NOT IN (SELECT user FROM automation_points)) u
       LEFT JOIN (SELECT user, SUM(delta) AS s FROM points_ledger WHERE currency = 'points' GROUP BY user) l ON l.user = u.user`,
    );
    const mismatches = rows.filter((r) => r.balance !== r.ledger);
    return { ok: mismatches.length === 0, users: rows.length, mismatches: mismatches.slice(0, 50) };
  }

  stats(since: number): { kind: string; currency: string; count: number; total: number }[] {
    return this.db.all<{ kind: string; currency: string; count: number; total: number }>('SELECT kind, currency, COUNT(*) AS count, SUM(delta) AS total FROM points_ledger WHERE created_at >= ? GROUP BY kind, currency ORDER BY kind', [since]);
  }
}
