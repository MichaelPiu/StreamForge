import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Database } from './database.ts';

/**
 * Una migrazione appartiene a un modulo (`owner`): così ogni modulo possiede il
 * proprio schema e le integrazioni future potranno aggiungere tabelle senza
 * toccare il Core. L'id è globale e stabile, es. "events/0001_event_log".
 */
export interface Migration {
  id: string;
  sql: string;
}

export interface MigrationResult {
  applied: string[];
  backupFile: string | null;
}

const checksum = (sql: string) => createHash('sha256').update(sql).digest('hex');

export class MigrationError extends Error {}

/**
 * Applica in ordine le migrazioni non ancora eseguite, ognuna nella propria
 * transazione. Prima di modificare un database già esistente ne salva una copia
 * in `backupDir`. Una migrazione già applicata ma modificata in seguito blocca
 * l'avvio: lo schema reale non corrisponderebbe più al codice.
 */
export async function migrate(db: Database, migrations: Migration[], backupDir: string | null): Promise<MigrationResult> {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id         TEXT PRIMARY KEY,
    checksum   TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);

  const seen = new Set<string>();
  for (const m of migrations) {
    if (seen.has(m.id)) throw new MigrationError(`Migrazione duplicata: ${m.id}`);
    seen.add(m.id);
  }

  const done = new Map(db.all<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations').map((r) => [r.id, r.checksum]));
  for (const [id, sum] of done) {
    const m = migrations.find((x) => x.id === id);
    if (m && checksum(m.sql) !== sum) {
      throw new MigrationError(`La migrazione "${id}" è stata modificata dopo essere stata applicata. Crea una nuova migrazione invece di modificarla.`);
    }
  }

  // Database aggiornato da una versione più recente (es. dopo un rollback dell'immagine):
  // il codice non conosce lo schema reale. Meglio fermarsi che scrivere dati incoerenti.
  const known = new Set(migrations.map((m) => m.id));
  const unknown = [...done.keys()].filter((id) => !known.has(id));
  if (unknown.length) {
    throw new MigrationError(
      `Il database è stato aggiornato da una versione più recente di StreamForge (migrazioni sconosciute: ${unknown.join(', ')}). ` +
        'Torna alla versione più recente oppure ripristina il backup fatto prima dell’aggiornamento (docs/ROLLBACK.md).',
    );
  }

  const pending = migrations.filter((m) => !done.has(m.id));
  if (pending.length === 0) return { applied: [], backupFile: null };

  let backupFile: string | null = null;
  if (done.size > 0 && backupDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupFile = join(backupDir, `pre-migration-${stamp}.db`);
    await db.backupTo(backupFile);
  }

  for (const m of pending) {
    db.transaction(() => {
      db.exec(m.sql);
      db.run('INSERT INTO schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)', [m.id, checksum(m.sql), new Date().toISOString()]);
    });
  }
  return { applied: pending.map((m) => m.id), backupFile };
}

export function appliedCount(db: Database): number {
  return db.get<{ n: number }>('SELECT COUNT(*) AS n FROM schema_migrations')?.n ?? 0;
}
