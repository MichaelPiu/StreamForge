import { randomUUID } from 'node:crypto';
import type { Database } from './db/database.ts';

/**
 * Sospensioni registrate dopo un ripristino (D-93, Step 4.6.2c.3.4b). La tabella è del Core (`restore-safety.ts`): bus e moduli chiedono
 * qui se un elemento è sospeso, senza conoscere altro. Qui l'unica scrittura è `holdRun`; le altre sono della finalizzazione e del
 * rilascio amministrativo (`restore-recovery.ts`).
 *
 * - Una sospensione vale finché non è rilasciata; più sospensioni attive dello stesso elemento valgono come una.
 * - La lettura è sincrona, senza scritture né cache: una ricerca sull'indice parziale `restore_holds_active`.
 * - Un errore di lettura si propaga e non significa mai «non sospeso»: chi chiama non deve produrre l'effetto.
 */
export type HoldKind = 'link' | 'redemption' | 'run' | 'delivery';

/** `ref`: identità scritta dalla finalizzazione (id del collegamento, `redemptionRef`, id dell'esecuzione, `deliveryRef`). */
export function isHeld(db: Database, kind: HoldKind, ref: string): boolean {
  return db.get('SELECT 1 AS x FROM restore_holds WHERE kind = ? AND ref = ? AND released_at IS NULL LIMIT 1', [kind, ref]) !== undefined;
}

/** Una consegna è di un solo sottoscrittore: gli altri dello stesso evento hanno un'altra identità. */
export const deliveryRef = (eventId: string, subscriber: string): string => `${eventId}:${subscriber}`;

/**
 * Lo schema prevede le sospensioni? Nell'applicazione sempre: le migrazioni del Core precedono l'avvio. Serve a chi usa il bus da solo,
 * su un database che non può contenerne.
 */
export function tracksHolds(db: Database): boolean {
  return db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'restore_holds'") !== undefined;
}

/**
 * Prima di avviare qualunque servizio: l'applicazione non parte se non può sapere che cosa è sospeso. `tracksHolds` non basta, perché legge
 * «tabella assente» come «nessuna sospensione». Lancia se manca una tabella, una colonna o l'indice, o se una lettura non riesce.
 */
export function requireHolds(db: Database): void {
  const has = (table: string, columns: string[]) => {
    const found = new Set(db.all<{ name: string }>('SELECT name FROM pragma_table_info(?)', [table]).map((c) => c.name));
    const missing = columns.filter((c) => !found.has(c));
    if (missing.length) throw new Error(`${table}: ${found.size ? `mancano ${missing.join(', ')}` : 'tabella assente'}`);
  };
  has('restore_finalizations', ['restore_id', 'protocol', 'binding', 'finalized_at']);
  has('restore_holds', ['id', 'restore_id', 'kind', 'ref', 'reason', 'previous', 'held_at', 'released_at', 'released_by']);
  // Una vista con lo stesso nome avrebbe le colonne ma non accetterebbe scritture.
  if (db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE (type = 'table' AND name = 'restore_holds') OR (type = 'index' AND name = 'restore_holds_active' AND tbl_name = 'restore_holds')")!.n !== 2) throw new Error('restore_holds: tabella o indice non riconosciuti');
  // Letture vere, su tutte le righe: un tipo sconosciuto o un rilascio incoerente non si interpretano.
  const odd = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM restore_holds WHERE kind NOT IN ('link', 'redemption', 'run', 'delivery') OR (released_at IS NULL) <> (released_by IS NULL)")!.n;
  if (odd) throw new Error(`restore_holds: ${odd} righe non riconosciute`);
  isHeld(db, 'run', '');
}

/** Richiesta esplicita su un elemento sospeso: nulla è cambiato. */
export class RestoreHoldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreHoldError';
  }
}

const HELD = 'Sospesa dopo il ripristino di un backup';
/** Motivo da scrivere su un elemento fermato ancora. Quello già scritto dalla finalizzazione resta; un altro errore si conserva in coda. */
export function heldReason(previous: string | null): string {
  if (previous?.startsWith(HELD)) return previous;
  return `${HELD}: non riparte finché la sospensione è attiva${previous ? `. Errore precedente: ${previous}` : ''}`.slice(0, 1000);
}

/** `run_blocked`: ha raggiunto un nodo vietato (F4). `run_interrupted`: trovata in corso all'avvio, non si sa che cosa avesse già fatto. */
export type RunHoldReason = 'run_blocked' | 'run_interrupted';
export interface RunHold {
  runId: string;
  /** Ripristini indicati dal contrassegno dell'esecuzione, dal più vecchio al più recente. */
  restoreIds: readonly string[];
  reason: RunHoldReason;
  /** Stato da conservare per il recupero: mai argomenti né segreti. */
  previous: Record<string, string | number | boolean | null>;
}

/**
 * Sospende un'esecuzione ripresa da un backup, se non lo è già. La sospensione si attribuisce al ripristino più recente del contrassegno
 * che risulta finalizzato; se non ce n'è nessuno restituisce `false` e non scrive nulla: non se ne inventa uno. Se lancia, nulla è registrato.
 * `durable`: al ritorno è su disco (non dentro una transazione, che potrebbe ancora annullarla).
 */
export function holdRun(db: Database, h: RunHold, durable: boolean): boolean {
  if (isHeld(db, 'run', h.runId)) return true;
  const restoreId = h.restoreIds.findLast((id) => db.get('SELECT 1 AS x FROM restore_finalizations WHERE restore_id = ?', [id]) !== undefined);
  if (restoreId === undefined) return false;
  const write = () =>
    void db.run("INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at) VALUES (?, ?, 'run', ?, ?, ?, ?)", [
      randomUUID(),
      restoreId,
      h.runId,
      h.reason,
      JSON.stringify(h.previous),
      new Date().toISOString(),
    ]);
  if (durable) durably(db, write);
  else write();
  return true;
}

const FULL = 2;
/** Livello di `synchronous` che non si è riusciti a ripristinare: il FULL attuale è un residuo, non una scelta. */
const residual = new WeakMap<Database, number>();

/**
 * Stesse garanzie dell'annullamento (P14/P15): si attende il disco (`synchronous = FULL`), e l'esito è solo quello della scrittura. Se il
 * livello di prima non si ripristina la connessione resta a FULL, più lenta ma non meno sicura, e ci riprova la scrittura successiva.
 */
function durably(db: Database, write: () => void): void {
  if (db.health.depth > 0) throw new Error('Sospensione non registrabile in modo durevole dentro una transazione');
  const level = () => db.get<{ synchronous: number }>('PRAGMA synchronous')!.synchronous;
  const now = level();
  const before = now < FULL ? now : now === FULL ? residual.get(db) : undefined;
  if (before === undefined) residual.delete(db);
  else residual.set(db, before);
  try {
    if (now < FULL) db.exec('PRAGMA synchronous = FULL');
    if (level() < FULL) throw new Error('SQLite non ha accettato la scrittura durevole');
    write();
  } finally {
    if (before !== undefined) {
      try {
        db.exec(`PRAGMA synchronous = ${before}`);
        residual.delete(db);
      } catch (e) {
        warnSync(e);
      }
    }
  }
}
/** Non cambia l'esito della scrittura, già deciso. */
function warnSync(e: unknown): void {
  try {
    process.emitWarning(`Livello di synchronous non ripristinato dopo una sospensione: resta FULL (${e instanceof Error ? e.message : String(e)})`, { type: 'StreamForgeWarning', code: 'SF_RESTORE_HOLD_SYNC' });
  } catch {
    /* la diagnostica non decide nulla */
  }
}
