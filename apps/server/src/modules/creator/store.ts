import {
  DEFAULT_CREATOR_SETTINGS,
  EMPTY_PROFILE,
  type CreatorProfile,
  type CreatorSettings,
  type GoalDef,
  type GoalLogEntry,
  type NowPlaying,
  type SupporterDto,
} from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { ulid } from '../../core/ids.ts';

/** Schema del modulo Creator (M5). Solo aggiunte: nessuna tabella esistente cambia. */
export const CREATOR_MIGRATIONS: Migration[] = [
  {
    id: 'creator/0001_init',
    sql: `
      -- Impostazioni, profilo, Now Playing e inizio della live: righe singole chiave → JSON.
      CREATE TABLE creator_kv (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL CHECK (json_valid(value))
      );
      CREATE TABLE creator_goals (
        id             TEXT PRIMARY KEY,
        def            TEXT NOT NULL CHECK (json_valid(def)),
        value          REAL NOT NULL DEFAULT 0,
        epoch          INTEGER NOT NULL DEFAULT 0,
        milestones_hit TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(milestones_hit)),
        reached_at     TEXT,
        -- Eventi (id ULID, monotoni) e movimenti del registro punti fino a questi id sono già nel
        -- valore (calcolo iniziale o "Ricalcola"): si contano solo quelli successivi.
        baseline_event  TEXT NOT NULL DEFAULT '',
        baseline_ledger TEXT NOT NULL DEFAULT '',
        created_at     TEXT NOT NULL,
        updated_at     TEXT NOT NULL
      );
      CREATE TABLE creator_goal_log (
        id      TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        kind    TEXT NOT NULL,
        value   REAL NOT NULL,
        delta   REAL,
        by      TEXT,
        at      TEXT NOT NULL
      );
      CREATE INDEX creator_goal_log_goal ON creator_goal_log(goal_id, at);
      -- Idempotenza: un evento (o un movimento del registro punti) si conta una volta sola.
      CREATE TABLE creator_seen (
        key TEXT PRIMARY KEY,
        at  INTEGER NOT NULL
      );
      CREATE INDEX creator_seen_at ON creator_seen(at);
      -- Supporter: un riga per utente e ora (UTC). Dati personali: conservazione limitata.
      CREATE TABLE creator_supporters (
        user         TEXT NOT NULL COLLATE NOCASE,
        bucket       TEXT NOT NULL,
        display_name TEXT NOT NULL,
        donations    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(donations)),
        bits         INTEGER NOT NULL DEFAULT 0,
        subs         INTEGER NOT NULL DEFAULT 0,
        gifts        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user, bucket)
      );
      CREATE INDEX creator_supporters_bucket ON creator_supporters(bucket);
    `,
  },
];

interface GoalRow {
  id: string;
  def: string;
  value: number;
  epoch: number;
  milestones_hit: string;
  reached_at: string | null;
  baseline_event: string;
  baseline_ledger: string;
  created_at: string;
  updated_at: string;
}

export interface GoalState {
  def: GoalDef;
  value: number;
  epoch: number;
  milestonesHit: number[];
  reachedAt: string | null;
  baselineEvent: string;
  baselineLedger: string;
  createdAt: string;
  updatedAt: string;
}

const json = <T>(s: string): T => JSON.parse(s) as T;

/** Ora UTC del bucket dei supporter: `YYYY-MM-DDTHH`. */
export const hourBucket = (ms: number): string => new Date(ms).toISOString().slice(0, 13);

export class CreatorStore {
  private readonly db: Database;
  /** Obiettivi in memoria: l'aggiornamento per evento non rilegge il database. */
  private goalsCache: Map<string, GoalState> | null = null;
  private kvCache = new Map<string, unknown>();

  constructor(db: Database) {
    this.db = db;
  }

  // --- Chiave → valore --------------------------------------------------------------
  private kv<T>(key: string, d: T): T {
    if (this.kvCache.has(key)) return this.kvCache.get(key) as T;
    const r = this.db.get<{ value: string }>('SELECT value FROM creator_kv WHERE key = ?', [key]);
    const v = r ? json<T>(r.value) : d;
    this.kvCache.set(key, v);
    return v;
  }
  private setKv(key: string, v: unknown): void {
    this.db.run('INSERT INTO creator_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, JSON.stringify(v)]);
    this.kvCache.set(key, v);
  }
  private delKv(key: string): void {
    this.db.run('DELETE FROM creator_kv WHERE key = ?', [key]);
    this.kvCache.set(key, null);
  }

  settings(): CreatorSettings {
    const s = this.kv<Partial<CreatorSettings> | null>('settings', null);
    if (!s) return DEFAULT_CREATOR_SETTINGS;
    const d = DEFAULT_CREATOR_SETTINGS;
    return {
      supporters: { ...d.supporters, ...(s.supporters ?? {}), weights: { ...d.supporters.weights, ...(s.supporters?.weights ?? {}) } },
      goals: { ...d.goals, ...(s.goals ?? {}) },
    };
  }
  saveSettings(s: CreatorSettings): void {
    this.setKv('settings', s);
  }
  profile(): CreatorProfile {
    return { ...EMPTY_PROFILE, ...(this.kv<CreatorProfile | null>('profile', null) ?? {}) };
  }
  saveProfile(p: CreatorProfile): void {
    this.setKv('profile', p);
  }
  nowPlaying(): NowPlaying | null {
    return this.kv<NowPlaying | null>('now_playing', null);
  }
  setNowPlaying(n: NowPlaying | null): void {
    if (n) this.setKv('now_playing', n);
    else this.delKv('now_playing');
  }
  /** Inizio dell'ultima live (ISO), dall'ultimo `stream_online` ricevuto. */
  streamStart(): string | null {
    return this.kv<string | null>('stream_start', null);
  }
  setStreamStart(at: string): void {
    this.setKv('stream_start', at);
  }

  /** Ultimi id presenti (eventi e registro punti): la linea di base di un ricalcolo. */
  heads(): { event: string; ledger: string } {
    return {
      event: this.db.get<{ m: string | null }>('SELECT MAX(id) AS m FROM events')?.m ?? '',
      ledger: this.db.get<{ m: string | null }>('SELECT MAX(id) AS m FROM points_ledger')?.m ?? '',
    };
  }

  // --- Idempotenza -------------------------------------------------------------------
  markSeen(key: string, now: number): boolean {
    return this.db.run('INSERT INTO creator_seen (key, at) VALUES (?, ?) ON CONFLICT DO NOTHING', [key, now]).changes > 0;
  }
  pruneSeen(before: number): number {
    return this.db.run('DELETE FROM creator_seen WHERE at < ?', [before]).changes;
  }

  // --- Obiettivi ----------------------------------------------------------------------
  private load(): Map<string, GoalState> {
    if (this.goalsCache) return this.goalsCache;
    const m = new Map<string, GoalState>();
    for (const r of this.db.all<GoalRow>('SELECT * FROM creator_goals ORDER BY created_at')) {
      m.set(r.id, { def: json<GoalDef>(r.def), value: r.value, epoch: r.epoch, milestonesHit: json<number[]>(r.milestones_hit), reachedAt: r.reached_at, baselineEvent: r.baseline_event, baselineLedger: r.baseline_ledger, createdAt: r.created_at, updatedAt: r.updated_at });
    }
    this.goalsCache = m;
    return m;
  }
  goals(): GoalState[] {
    return [...this.load().values()];
  }
  goal(id: string): GoalState | null {
    return this.load().get(id) ?? null;
  }
  /** Scrive lo stato completo dell'obiettivo (definizione e valore). */
  putGoal(g: GoalState): void {
    this.db.run(
      `INSERT INTO creator_goals (id, def, value, epoch, milestones_hit, reached_at, baseline_event, baseline_ledger, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET def = excluded.def, value = excluded.value, epoch = excluded.epoch, milestones_hit = excluded.milestones_hit,
         reached_at = excluded.reached_at, baseline_event = excluded.baseline_event, baseline_ledger = excluded.baseline_ledger, updated_at = excluded.updated_at`,
      [g.def.id, JSON.stringify(g.def), g.value, g.epoch, JSON.stringify(g.milestonesHit), g.reachedAt, g.baselineEvent, g.baselineLedger, g.createdAt, g.updatedAt],
    );
    this.load().set(g.def.id, g);
  }
  /** Solo il valore (percorso caldo: un UPDATE per obiettivo interessato da un evento). */
  putProgress(g: GoalState): void {
    this.db.run('UPDATE creator_goals SET value = ?, milestones_hit = ?, reached_at = ?, updated_at = ? WHERE id = ?', [g.value, JSON.stringify(g.milestonesHit), g.reachedAt, g.updatedAt, g.def.id]);
  }
  deleteGoal(id: string): boolean {
    const ok = this.db.run('DELETE FROM creator_goals WHERE id = ?', [id]).changes > 0;
    this.db.run('DELETE FROM creator_goal_log WHERE goal_id = ?', [id]);
    this.load().delete(id);
    return ok;
  }
  /** Scarta la cache (dopo un rollback di transazione). */
  invalidate(): void {
    this.goalsCache = null;
    this.kvCache.clear();
  }
  log(e: Omit<GoalLogEntry, 'id'>): void {
    this.db.run('INSERT INTO creator_goal_log (id, goal_id, kind, value, delta, by, at) VALUES (?, ?, ?, ?, ?, ?, ?)', [ulid(), e.goalId, e.kind, e.value, e.delta, e.by, e.at]);
  }
  history(goalId: string, limit = 50): GoalLogEntry[] {
    return this.db
      .all<{ id: string; goal_id: string; kind: GoalLogEntry['kind']; value: number; delta: number | null; by: string | null; at: string }>('SELECT * FROM creator_goal_log WHERE goal_id = ? ORDER BY at DESC, id DESC LIMIT ?', [goalId, limit])
      .map((r) => ({ id: r.id, goalId: r.goal_id, kind: r.kind, value: r.value, delta: r.delta, by: r.by, at: r.at }));
  }

  // --- Supporter ----------------------------------------------------------------------
  addSupport(user: string, displayName: string, bucket: string, c: { currency?: string; amount?: number; bits?: number; subs?: number; gifts?: number }): void {
    const cur = this.db.get<{ donations: string }>('SELECT donations FROM creator_supporters WHERE user = ? AND bucket = ?', [user, bucket]);
    const don = cur ? json<Record<string, number>>(cur.donations) : {};
    if (c.currency && c.amount) don[c.currency] = Math.round(((don[c.currency] ?? 0) + c.amount) * 100) / 100;
    this.db.run(
      `INSERT INTO creator_supporters (user, bucket, display_name, donations, bits, subs, gifts) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user, bucket) DO UPDATE SET display_name = excluded.display_name, donations = excluded.donations,
         bits = bits + excluded.bits, subs = subs + excluded.subs, gifts = gifts + excluded.gifts`,
      [user, bucket, displayName.slice(0, 80), JSON.stringify(don), c.bits ?? 0, c.subs ?? 0, c.gifts ?? 0],
    );
  }
  /**
   * Classifica calcolata da SQLite (aggregazione, punteggio e ordinamento): nessuna riga caricata in
   * memoria oltre ai primi `limit`. Le donazioni contano solo nella valuta del punteggio.
   */
  topSupporters(fromBucket: string, currency: string, w: { donationUnit: number; bitsPer100: number; sub: number; gift: number }, limit: number): SupporterDto[] {
    const cur = /^[A-Z]{3}$/.test(currency) ? currency : 'EUR';
    const rows = this.db.all<{ user: string; display_name: string; d: number; bits: number; subs: number; gifts: number; anyDon: number; score: number }>(
      `SELECT user, MAX(display_name) AS display_name, SUM(COALESCE(json_extract(donations, '$.${cur}'), 0)) AS d,
              SUM(bits) AS bits, SUM(subs) AS subs, SUM(gifts) AS gifts, MAX(donations <> '{}') AS anyDon,
              ROUND(SUM(COALESCE(json_extract(donations, '$.${cur}'), 0)) * ? + SUM(bits) / 100.0 * ? + SUM(subs) * ? + SUM(gifts) * ?, 2) AS score
       FROM creator_supporters WHERE bucket >= ? GROUP BY user COLLATE NOCASE
       HAVING score > 0 OR anyDon = 1
       ORDER BY score DESC, display_name LIMIT ?`,
      [w.donationUnit, w.bitsPer100, w.sub, w.gift, fromBucket, limit],
    );
    if (!rows.length) return [];
    // Importi per valuta (non convertiti) solo per gli utenti in classifica.
    const dons = new Map<string, Record<string, number>>();
    const marks = rows.map(() => '?').join(',');
    for (const r of this.db.all<{ user: string; donations: string }>(`SELECT user, donations FROM creator_supporters WHERE bucket >= ? AND donations <> '{}' AND user IN (${marks})`, [fromBucket, ...rows.map((r) => r.user)])) {
      const k = r.user.toLowerCase();
      const acc = dons.get(k) ?? {};
      for (const [c, v] of Object.entries(json<Record<string, number>>(r.donations))) acc[c] = Math.round(((acc[c] ?? 0) + v) * 100) / 100;
      dons.set(k, acc);
    }
    return rows.map((r) => ({ user: r.user, displayName: r.display_name, score: r.score, donations: dons.get(r.user.toLowerCase()) ?? {}, bits: r.bits, subs: r.subs, gifts: r.gifts }));
  }
  countSupporterRows(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM creator_supporters')?.n ?? 0;
  }
  pruneSupporters(beforeBucket: string): number {
    return this.db.run('DELETE FROM creator_supporters WHERE bucket < ?', [beforeBucket]).changes;
  }
  deleteSupporter(user: string): number {
    return this.db.run('DELETE FROM creator_supporters WHERE user = ?', [user]).changes;
  }
  deleteAllSupporters(): number {
    return this.db.run('DELETE FROM creator_supporters').changes;
  }
}
