import { randomUUID } from 'node:crypto';
import type { Database } from './db/database.ts';
import type { HoldKind } from './restore-holds.ts';

/**
 * Consultazione e rilascio delle sospensioni dopo un ripristino (D-93, Step 4.6.3). Conosce solo le tabelle del Core: che cosa sia un
 * elemento lo sa chi chiama.
 *
 * Rilasciare vuol dire solo che la sospensione non è più attiva: qui non parte nulla e nulla cambia nell'elemento. Una sospensione si
 * rilascia una alla volta, per id: le altre dello stesso elemento, di questo o di altri ripristini, restano attive.
 */
export interface HoldRow {
  id: string;
  restoreId: string;
  kind: HoldKind;
  ref: string;
  reason: string;
  previous: Record<string, unknown> | null;
  heldAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
}
interface Raw {
  id: string;
  restore_id: string;
  kind: HoldKind;
  ref: string;
  reason: string;
  previous: string | null;
  held_at: string;
  released_at: string | null;
  released_by: string | null;
}
const toHold = (r: Raw): HoldRow => ({
  id: r.id,
  restoreId: r.restore_id,
  kind: r.kind,
  ref: r.ref,
  reason: r.reason,
  previous: r.previous === null ? null : (JSON.parse(r.previous) as Record<string, unknown>),
  heldAt: r.held_at,
  releasedAt: r.released_at,
  releasedBy: r.released_by,
});

export interface HoldQuery {
  kind: HoldKind;
  state: 'active' | 'released' | 'all';
  restoreId?: string;
  /** Id dell'ultima sospensione della pagina precedente. */
  before?: string;
  limit: number;
}
/** Dalla più recente. `null` se `before` non è una sospensione. */
export function listHolds(db: Database, q: HoldQuery): HoldRow[] | null {
  const where = ['kind = ?'];
  const p: (string | number)[] = [q.kind];
  if (q.state !== 'all') where.push(`released_at IS ${q.state === 'active' ? '' : 'NOT '}NULL`);
  if (q.restoreId !== undefined) {
    where.push('restore_id = ?');
    p.push(q.restoreId);
  }
  if (q.before !== undefined) {
    const last = db.get<{ held_at: string }>('SELECT held_at FROM restore_holds WHERE id = ?', [q.before]);
    if (!last) return null;
    where.push('(held_at, id) < (?, ?)');
    p.push(last.held_at, q.before);
  }
  return db.all<Raw>(`SELECT * FROM restore_holds WHERE ${where.join(' AND ')} ORDER BY held_at DESC, id DESC LIMIT ?`, [...p, q.limit]).map(toHold);
}

export function hold(db: Database, id: string): HoldRow | null {
  const r = db.get<Raw>('SELECT * FROM restore_holds WHERE id = ?', [id]);
  return r ? toHold(r) : null;
}

/** Tutte le sospensioni di un elemento, anche rilasciate. Passa dai ripristini perché l'indice completo comincia da lì. */
export function holdsOf(db: Database, kind: HoldKind, ref: string): HoldRow[] {
  return db
    .all<Raw>('SELECT h.* FROM restore_finalizations f CROSS JOIN restore_holds h ON h.restore_id = f.restore_id AND h.kind = ? AND h.ref = ? ORDER BY h.held_at, h.id', [kind, ref])
    .map(toHold);
}

export interface FinalizationRow {
  restoreId: string;
  protocol: number;
  backupCreatedAt: string;
  finalizedAt: string;
}
export function finalization(db: Database, restoreId: string): FinalizationRow | null {
  return db.get<FinalizationRow>('SELECT restore_id AS restoreId, protocol, backup_created_at AS backupCreatedAt, finalized_at AS finalizedAt FROM restore_finalizations WHERE restore_id = ?', [restoreId]) ?? null;
}
export function finalizations(db: Database): (FinalizationRow & { active: number; released: number })[] {
  return db.all(
    `SELECT f.restore_id AS restoreId, f.protocol, f.backup_created_at AS backupCreatedAt, f.finalized_at AS finalizedAt,
       COUNT(h.id) - COUNT(h.released_at) AS active, COUNT(h.released_at) AS released
     FROM restore_finalizations f LEFT JOIN restore_holds h ON h.restore_id = f.restore_id GROUP BY f.restore_id ORDER BY f.finalized_at DESC, f.restore_id`,
  );
}

/** Rilascia una sospensione. Falso se non esiste o era già rilasciata: chi chiama deve annullare la transazione. */
export function releaseHold(db: Database, id: string, by: string, at: string): boolean {
  return db.run('UPDATE restore_holds SET released_at = ?, released_by = ? WHERE id = ? AND released_at IS NULL', [at, by, id]).changes === 1;
}

/**
 * Registra come rilasciata la restrizione di un'esecuzione che non aveva una sospensione propria per quel ripristino (contrassegno senza
 * riga). Il ripristino deve risultare finalizzato, altrimenti la chiave esterna rifiuta: non se ne inventa uno.
 */
export function recordReleased(db: Database, h: { restoreId: string; runId: string; previous: Record<string, unknown> }, by: string, at: string): string {
  const id = randomUUID();
  db.run("INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at, released_at, released_by) VALUES (?, ?, 'run', ?, 'run_restriction', ?, ?, ?, ?)", [id, h.restoreId, h.runId, JSON.stringify(h.previous), at, at, by]);
  return id;
}
