import type { Database } from './db/database.ts';
import type { Migration } from './db/migrate.ts';
import { ulid } from './ids.ts';

export const AUDIT_MIGRATIONS: Migration[] = [
  {
    id: 'core/0002_audit_log',
    sql: `
      CREATE TABLE audit_log (
        id         TEXT PRIMARY KEY,
        at         TEXT NOT NULL,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user','system','anonymous')),
        actor_id   TEXT,
        action     TEXT NOT NULL,
        target     TEXT,
        details    TEXT CHECK (details IS NULL OR json_valid(details)),
        ip         TEXT
      );
      CREATE INDEX audit_log_at ON audit_log(at);
    `,
  },
];

export interface AuditEntry {
  id: string;
  at: string;
  actorType: string;
  actorId: string | null;
  action: string;
  target: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
}

/** Registro delle azioni rilevanti per la sicurezza (SECURITY_PLAN §10). Mai segreti nei dettagli. */
export class AuditLog {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  record(e: { actorType: 'user' | 'system' | 'anonymous'; actorId?: string | null; action: string; target?: string | null; details?: Record<string, unknown>; ip?: string | null }): void {
    this.db.run('INSERT INTO audit_log (id, at, actor_type, actor_id, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      ulid(),
      new Date().toISOString(),
      e.actorType,
      e.actorId ?? null,
      e.action,
      e.target ?? null,
      e.details ? JSON.stringify(e.details) : null,
      e.ip ?? null,
    ]);
  }

  list(limit = 100): AuditEntry[] {
    return this.db
      .all<{ id: string; at: string; actor_type: string; actor_id: string | null; action: string; target: string | null; details: string | null; ip: string | null }>(
        'SELECT * FROM audit_log ORDER BY id DESC LIMIT ?',
        [Math.min(Math.max(limit, 1), 500)],
      )
      .map((r) => ({ id: r.id, at: r.at, actorType: r.actor_type, actorId: r.actor_id, action: r.action, target: r.target, details: r.details ? JSON.parse(r.details) : null, ip: r.ip }));
  }

  prune(olderThanDays = 180): number {
    return this.db.run('DELETE FROM audit_log WHERE at < ?', [new Date(Date.now() - olderThanDays * 86_400_000).toISOString()]).changes;
  }
}
