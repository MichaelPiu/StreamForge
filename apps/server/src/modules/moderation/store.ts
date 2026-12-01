import { DEFAULT_MOD_SETTINGS, type ModLogEntry, type ModRule, type ModSettings, type ModStats, type ModUser, type TrustLevel } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { ulid } from '../../core/ids.ts';

/**
 * Moderation data (M3). Additive migration, applied even when the module is off (like the
 * other optional modules), so turning it back on finds rules, trust levels and log intact.
 * The log is written only on a match or a manual action, never per chat message.
 */
export const MODERATION_MIGRATIONS: Migration[] = [
  {
    id: 'moderation/0001_init',
    sql: `
      CREATE TABLE mod_settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL CHECK (json_valid(value)),
        updated_at TEXT NOT NULL
      );
      CREATE TABLE mod_rules (
        id         TEXT PRIMARY KEY,
        data       TEXT NOT NULL CHECK (json_valid(data)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE mod_users (
        platform     TEXT NOT NULL,
        login        TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        trust        TEXT NOT NULL CHECK (trust IN ('blocked','normal','trusted','exempt')),
        note         TEXT NOT NULL DEFAULT '',
        updated_at   TEXT NOT NULL,
        updated_by   TEXT,
        PRIMARY KEY (platform, login)
      );
      CREATE TABLE mod_log (
        id         TEXT PRIMARY KEY,
        at         TEXT NOT NULL,
        platform   TEXT NOT NULL,
        user_login TEXT NOT NULL,
        user_name  TEXT NOT NULL DEFAULT '',
        rule_id    TEXT,
        rule_name  TEXT,
        filter     TEXT,
        action     TEXT NOT NULL,
        seconds    INTEGER,
        mode       TEXT NOT NULL CHECK (mode IN ('observe','enforce','manual')),
        status     TEXT NOT NULL CHECK (status IN ('ok','error','unsupported','skipped','pending')),
        detail     TEXT,
        excerpt    TEXT,
        event_id   TEXT,
        message_id TEXT,
        actor      TEXT,
        ref        TEXT,
        undone_by  TEXT
      );
      CREATE INDEX mod_log_at ON mod_log(at);
      CREATE INDEX mod_log_user ON mod_log(platform, user_login, at);
    `,
  },
];

const LOG_MAX_ROWS = 50_000;
const LOG_MAX_DAYS = 90;

interface LogRow {
  id: string;
  at: string;
  platform: string;
  user_login: string;
  user_name: string;
  rule_id: string | null;
  rule_name: string | null;
  filter: string | null;
  action: string;
  seconds: number | null;
  mode: string;
  status: string;
  detail: string | null;
  excerpt: string | null;
  event_id: string | null;
  message_id: string | null;
  actor: string | null;
  ref: string | null;
  undone_by: string | null;
}

const toEntry = (r: LogRow): ModLogEntry => ({
  id: r.id,
  at: r.at,
  platform: r.platform,
  userLogin: r.user_login,
  userName: r.user_name,
  ruleId: r.rule_id,
  ruleName: r.rule_name,
  filter: r.filter,
  action: r.action as ModLogEntry['action'],
  seconds: r.seconds,
  mode: r.mode as ModLogEntry['mode'],
  status: r.status as ModLogEntry['status'],
  detail: r.detail,
  excerpt: r.excerpt,
  eventId: r.event_id,
  messageId: r.message_id,
  actor: r.actor,
  undoneBy: r.undone_by,
});

export type NewLogEntry = Omit<ModLogEntry, 'id' | 'at' | 'undoneBy'> & { ref?: string | null };

export class ModerationStore {
  private readonly db: Database;
  private inserts = 0;
  private rulesCache: ModRule[] | null = null;
  private settingsCache: ModSettings | null = null;
  private trustCache = new Map<string, TrustLevel>();
  private trustLoaded = false;

  constructor(db: Database) {
    this.db = db;
  }

  // --- Settings ------------------------------------------------------------------
  settings(): ModSettings {
    if (!this.settingsCache) {
      const out: Record<string, unknown> = { ...DEFAULT_MOD_SETTINGS };
      for (const r of this.db.all<{ key: string; value: string }>('SELECT key, value FROM mod_settings')) if (r.key in out) out[r.key] = JSON.parse(r.value);
      this.settingsCache = out as unknown as ModSettings;
    }
    return this.settingsCache;
  }

  saveSettings(patch: Partial<ModSettings>): ModSettings {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (!(k in DEFAULT_MOD_SETTINGS) || v === undefined) continue;
        this.db.run('INSERT INTO mod_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [k, JSON.stringify(v), now]);
      }
    });
    this.settingsCache = null;
    return this.settings();
  }

  // --- Rules ---------------------------------------------------------------------
  rules(): ModRule[] {
    if (!this.rulesCache) {
      this.rulesCache = this.db
        .all<{ data: string }>('SELECT data FROM mod_rules')
        .map((r) => JSON.parse(r.data) as ModRule)
        .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
    }
    return this.rulesCache;
  }

  rule(id: string): ModRule | null {
    return this.rules().find((r) => r.id === id) ?? null;
  }

  saveRule(r: ModRule): ModRule {
    this.db.run('INSERT INTO mod_rules (id, data, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at', [r.id, JSON.stringify(r), r.createdAt, r.updatedAt]);
    this.rulesCache = null;
    return r;
  }

  deleteRule(id: string): boolean {
    const n = this.db.run('DELETE FROM mod_rules WHERE id = ?', [id]).changes;
    this.rulesCache = null;
    return n > 0;
  }

  // --- Users (trust levels) --------------------------------------------------------
  private loadTrust() {
    if (this.trustLoaded) return;
    this.trustCache = new Map(this.db.all<{ platform: string; login: string; trust: TrustLevel }>('SELECT platform, login, trust FROM mod_users').map((r) => [`${r.platform}:${r.login}`, r.trust]));
    this.trustLoaded = true;
  }

  trust(platform: string, login: string): TrustLevel {
    this.loadTrust();
    return this.trustCache.get(`${platform}:${login.toLowerCase()}`) ?? 'normal';
  }

  users(): ModUser[] {
    return this.db
      .all<{ platform: string; login: string; display_name: string; trust: TrustLevel; note: string; updated_at: string; updated_by: string | null }>('SELECT * FROM mod_users ORDER BY updated_at DESC LIMIT 2000')
      .map((r) => ({ platform: r.platform, login: r.login, displayName: r.display_name, trust: r.trust, note: r.note, updatedAt: r.updated_at, updatedBy: r.updated_by }));
  }

  setUser(u: { platform: string; login: string; displayName?: string; trust: TrustLevel; note?: string }, by: string | null): ModUser {
    const login = u.login.toLowerCase();
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO mod_users (platform, login, display_name, trust, note, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(platform, login) DO UPDATE SET display_name = CASE WHEN excluded.display_name = '' THEN mod_users.display_name ELSE excluded.display_name END, trust = excluded.trust, note = excluded.note, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      [u.platform, login, u.displayName ?? '', u.trust, u.note ?? '', now, by],
    );
    this.loadTrust();
    this.trustCache.set(`${u.platform}:${login}`, u.trust);
    return this.users().find((x) => x.platform === u.platform && x.login === login)!;
  }

  deleteUser(platform: string, login: string): boolean {
    const n = this.db.run('DELETE FROM mod_users WHERE platform = ? AND login = ?', [platform, login.toLowerCase()]).changes;
    this.trustCache.delete(`${platform}:${login.toLowerCase()}`);
    return n > 0;
  }

  // --- Log -------------------------------------------------------------------------
  /** Runs fn in one transaction (nestable). fn must be synchronous. */
  batch<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  addLog(e: NewLogEntry): ModLogEntry {
    const id = ulid();
    const at = new Date().toISOString();
    this.db.run(
      `INSERT INTO mod_log (id, at, platform, user_login, user_name, rule_id, rule_name, filter, action, seconds, mode, status, detail, excerpt, event_id, message_id, actor, ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, at, e.platform, e.userLogin.toLowerCase(), e.userName, e.ruleId, e.ruleName, e.filter, e.action, e.seconds, e.mode, e.status, e.detail?.slice(0, 500) ?? null, e.excerpt?.slice(0, 300) ?? null, e.eventId, e.messageId, e.actor, e.ref ?? null],
    );
    if (++this.inserts % 500 === 0) this.prune();
    return { ...e, id, at, undoneBy: null };
  }

  updateLog(id: string, patch: { status?: ModLogEntry['status']; detail?: string | null; ref?: string | null; undoneBy?: string }): void {
    const sets: string[] = [];
    const vals: (string | null)[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      vals.push(patch.status);
    }
    if (patch.detail !== undefined) {
      sets.push('detail = ?');
      vals.push(patch.detail?.slice(0, 500) ?? null);
    }
    if (patch.ref !== undefined) {
      sets.push('ref = ?');
      vals.push(patch.ref);
    }
    if (patch.undoneBy !== undefined) {
      sets.push('undone_by = ?');
      vals.push(patch.undoneBy);
    }
    if (!sets.length) return;
    this.db.run(`UPDATE mod_log SET ${sets.join(', ')} WHERE id = ?`, [...vals, id]);
  }

  logEntry(id: string): (ModLogEntry & { ref: string | null }) | null {
    const r = this.db.get<LogRow>('SELECT * FROM mod_log WHERE id = ?', [id]);
    return r ? { ...toEntry(r), ref: r.ref } : null;
  }

  log(o: { limit?: number; before?: string; platform?: string; user?: string } = {}): ModLogEntry[] {
    const where: string[] = [];
    const p: (string | number)[] = [];
    if (o.before) {
      where.push('id < ?');
      p.push(o.before);
    }
    if (o.platform) {
      where.push('platform = ?');
      p.push(o.platform);
    }
    if (o.user) {
      where.push('user_login = ?');
      p.push(o.user.toLowerCase());
    }
    p.push(Math.min(Math.max(o.limit ?? 100, 1), 500));
    return this.db.all<LogRow>(`SELECT * FROM mod_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, p).map(toEntry);
  }

  stats(sinceIso: string, seen: number, breakerTrips: number): ModStats {
    const byRule = this.db.all<{ rule_id: string | null; rule_name: string | null; n: number }>(
      "SELECT rule_id, rule_name, COUNT(*) AS n FROM mod_log WHERE at >= ? AND mode != 'manual' GROUP BY rule_id, rule_name ORDER BY n DESC LIMIT 50",
      [sinceIso],
    );
    const byAction = this.db.all<{ action: string; mode: string; status: string; n: number }>('SELECT action, mode, status, COUNT(*) AS n FROM mod_log WHERE at >= ? GROUP BY action, mode, status ORDER BY n DESC', [sinceIso]);
    const matched = this.db.get<{ n: number }>("SELECT COUNT(DISTINCT COALESCE(event_id, id)) AS n FROM mod_log WHERE at >= ? AND mode != 'manual'", [sinceIso])?.n ?? 0;
    return {
      since: sinceIso,
      messagesSeen: seen,
      matched,
      byRule: byRule.map((r) => ({ ruleId: r.rule_id, ruleName: r.rule_name ?? '—', count: r.n })),
      byAction: byAction.map((r) => ({ action: r.action, mode: r.mode, status: r.status, count: r.n })),
      breakerTrips,
    };
  }

  /** Oldest entries beyond 90 days or 50,000 rows. */
  prune(): number {
    const cutoff = new Date(Date.now() - LOG_MAX_DAYS * 86_400_000).toISOString();
    let n = this.db.run('DELETE FROM mod_log WHERE at < ?', [cutoff]).changes;
    const total = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM mod_log')?.n ?? 0;
    if (total > LOG_MAX_ROWS) n += this.db.run('DELETE FROM mod_log WHERE id IN (SELECT id FROM mod_log ORDER BY id ASC LIMIT ?)', [total - LOG_MAX_ROWS]).changes;
    return n;
  }
}
