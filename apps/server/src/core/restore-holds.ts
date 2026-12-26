import type { Database } from './db/database.ts';

/**
 * Lettura delle sospensioni registrate dopo un ripristino (D-93, Step 4.6.2c.3.4b). La tabella è del Core (`restore-safety.ts`): bus e
 * moduli chiedono qui se un elemento è sospeso, senza conoscere altro.
 *
 * - Una sospensione vale finché non è rilasciata; più sospensioni attive dello stesso elemento valgono come una.
 * - Sincrona, senza scritture né cache: una ricerca sull'indice parziale `restore_holds_active`.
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
