/**
 * Pulizia delle scadenze dell'inventario (D-65, Step 4.5.3 e 4.5.3b). Un solo lavoratore, nessun timer
 * periodico (D-39), due tipi di lavoro che si alternano a blocchi di al massimo 500 lotti:
 *
 * 1. **Pulizia iniziale** (`start()`): parte una volta all'avvio del modulo Community (se il modulo è
 *    disattivato non esiste, quindi non parte) e registra tutte le scadenze già maturate.
 * 2. **Drain mirato** (`requestDrain()`): una mutazione che trova troppi lotti scaduti nella sua coppia
 *    utente-oggetto risponde `busy`, annulla ogni suo effetto e chiede qui di registrare le scadenze di
 *    quella coppia. La richiesta è solo un elemento in memoria: il lavoro parte con `setImmediate`,
 *    cioè dopo che la transazione sincrona del chiamante (anche una esterna, come l'acquisto dello
 *    Shop) è finita, e non dipende dal suo esito. Il drain registra soltanto scadenze maturate: non
 *    esegue assegnazioni, consumi, revoche o trasferimenti e non ritenta la richiesta originale; il
 *    chiamante la ripete con la stessa chiave.
 *
 * Garanzie comuni:
 * - Ogni blocco è una transazione breve e propria; nessuna transazione resta aperta durante un `await`.
 * - Tra un blocco e il successivo si cede il controllo al runtime (`setImmediate`).
 * - Un solo lavoratore alla volta: un secondo `start()` o una seconda richiesta non ne avviano altri.
 *   Pulizia iniziale e coppie si alternano blocco per blocco (round-robin): una coppia enorme non
 *   affama le altre né la pulizia iniziale.
 * - `stop()` è cooperativo: il blocco in corso termina, il lavoro in coda viene scartato (è solo in
 *   memoria: una nuova mutazione `busy` lo richiede di nuovo) e `stop()` risolve a lavoratore fermo,
 *   quindi prima della chiusura del database. Un hook non deve attendere `stop()` (si bloccherebbe).
 * - Un lotto orfano (oggetto inesistente) è corruzione, non un errore di business: il lavoro che lo
 *   incontra si interrompe, lo segnala e non è mai dichiarato completato. Nessuna cancellazione,
 *   nessun oggetto ricreato, nessuna riparazione, nessun nuovo tentativo automatico. Un errore di una
 *   coppia non ferma le altre; un orfano che interrompe la pulizia iniziale non ferma i drain mirati.
 * - Le letture non dipendono dalla pulizia: filtrano comunque `expires_at > now`.
 */
import { EXPIRY_BATCH, InventoryStoreError } from './inventory-store.ts';
import type { InventoryService } from './inventory-service.ts';

/**
 * Coppie in attesa di un drain. Una coppia entra solo se ha oltre 20.000 lotti scaduti (40 blocchi),
 * cioè decine di migliaia di assegnazioni con scadenza distinta allo stesso utente: 256 coppie sono
 * milioni di righe, ben oltre ogni uso plausibile, e restano circa 30 KB di memoria. Oltre il limite
 * la richiesta è rifiutata in modo esplicito (`rejected`, conteggiato): il chiamante ha già ricevuto
 * `busy` e al prossimo tentativo la richiede di nuovo. Nessuna coda persistente.
 */
export const DRAIN_QUEUE_LIMIT = 256;

export interface OrphanLot {
  user: string;
  itemId: string;
  expiresAt: number;
  quantity: number;
}

export type SweepState = 'idle' | 'running' | 'completed' | 'stopped' | 'interrupted' | 'failed';

/** Stato della pulizia iniziale (globale). */
export interface SweepReport {
  state: SweepState;
  blocks: number;
  lots: number;
  units: number;
  operations: number;
  /** `orphan_lot` per un lotto senza oggetto; altrimenti il messaggio dell'errore imprevisto. */
  reason: string | null;
  /** Primi lotti orfani trovati (al massimo 5), per la verifica amministrativa. */
  orphans: OrphanLot[];
}

/** Esito di un drain mirato terminato in modo anomalo. Le coppie completate si contano soltanto. */
export interface DrainFailure {
  user: string;
  itemId: string;
  reason: string;
  orphans: OrphanLot[];
}

/** Stato dei drain mirati, distinto da quello della pulizia iniziale. */
export interface DrainStatus {
  queued: number;
  accepted: number;
  duplicates: number;
  rejected: number;
  completed: number;
  blocks: number;
  lots: number;
  /** Ultimi fallimenti (al massimo 10). */
  failures: DrainFailure[];
}

export interface SweeperHooks {
  /** Cede il controllo al runtime tra due blocchi (di norma `setImmediate`); sostituibile nei test. */
  yield?: () => Promise<void>;
  /** Segnalazione di una pulizia iniziale interrotta o fallita. */
  report?: (r: SweepReport) => void;
  /** Segnalazione di un drain mirato fallito. */
  reportDrain?: (f: DrainFailure) => void;
}

const MAX_FAILURES = 10;
const yieldToRuntime = () => new Promise<void>((resolve) => setImmediate(resolve));
const fresh = (): SweepReport => ({ state: 'idle', blocks: 0, lots: 0, units: 0, operations: 0, reason: null, orphans: [] });
const copy = (r: SweepReport): SweepReport => ({ ...r, orphans: [...r.orphans] });
const pairKey = (p: { user: string; itemId: string }) => JSON.stringify([p.user, p.itemId]);

export class InventoryExpirySweeper {
  private readonly service: InventoryService;
  private readonly hooks: SweeperHooks;
  /** Pulizia iniziale: la promessa resta (con l'esito) finché non si chiama `stop()`. */
  private current: Promise<SweepReport> | null = null;
  private settleCurrent: ((r: SweepReport) => void) | null = null;
  private globalActive = false;
  private last: SweepReport = fresh();
  /** Coda dei drain mirati, in ordine di arrivo; la chiave è la coppia normalizzata. */
  private readonly queue = new Map<string, { user: string; itemId: string }>();
  private worker: Promise<void> | null = null;
  private stopping = false;
  /** Dopo `stop()` e fino al prossimo `start()` le richieste non si accettano. */
  private closed = false;
  private readonly drains: DrainStatus = { queued: 0, accepted: 0, duplicates: 0, rejected: 0, completed: 0, blocks: 0, lots: 0, failures: [] };

  constructor(service: InventoryService, hooks: SweeperHooks = {}) {
    this.service = service;
    this.hooks = hooks;
    service.setDrainRequester((pair) => this.requestDrain(pair));
  }

  /** Stato dell'ultima pulizia iniziale (o di quella in corso). */
  status(): SweepReport {
    return copy(this.last);
  }

  /** Stato dei drain mirati. */
  drainStatus(): DrainStatus {
    return { ...this.drains, queued: this.queue.size, failures: this.drains.failures.map((f) => ({ ...f, orphans: [...f.orphans] })) };
  }

  /**
   * Avvia la pulizia iniziale. Non rilancia mai: l'esito sta nel rapporto. Se un ciclo è in corso (o
   * concluso senza un `stop()` nel frattempo) restituisce lo stesso, senza avviarne un altro.
   */
  start(): Promise<SweepReport> {
    if (this.current) return this.current;
    this.stopping = false;
    this.closed = false;
    this.last = { ...fresh(), state: 'running' };
    this.globalActive = true;
    this.current = new Promise<SweepReport>((resolve) => {
      this.settleCurrent = resolve;
    });
    this.ensureWorker();
    return this.current;
  }

  /**
   * Chiede il drain di una coppia già normalizzata (`piattaforma:login`, id oggetto). Non fa nulla di
   * sincrono sul database: accoda e basta.
   */
  requestDrain(pair: { user: string; itemId: string }): 'accepted' | 'duplicate' | 'rejected' {
    if (this.closed) {
      this.drains.rejected++;
      return 'rejected';
    }
    const key = pairKey(pair);
    if (this.queue.has(key)) {
      this.drains.duplicates++;
      return 'duplicate';
    }
    if (this.queue.size >= DRAIN_QUEUE_LIMIT) {
      this.drains.rejected++;
      return 'rejected';
    }
    this.queue.set(key, { user: pair.user, itemId: pair.itemId });
    this.drains.accepted++;
    this.ensureWorker();
    return 'accepted';
  }

  /** Risolve quando il lavoratore non ha più nulla da fare (senza fermare né scartare nulla). */
  async whenIdle(): Promise<void> {
    while (this.worker) await this.worker;
  }

  /** Ferma il lavoro al prossimo confine tra blocchi, scarta la coda e attende il lavoratore. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.closed = true;
    const running = this.current;
    const worker = this.worker;
    if (worker) await worker;
    // Lavoratore fermo: la coda in memoria non ha più senso (una nuova mutazione `busy` la ripropone).
    this.queue.clear();
    if (running) await running;
    if (this.current === running) this.current = null;
  }

  // --- Lavoratore ---------------------------------------------------------------------------

  private ensureWorker(): void {
    if (this.worker) return;
    // `worker` si assegna prima che qualunque blocco o hook possa girare (anche `stop()` sincrono) e si
    // azzera in modo sincrono all'uscita dal ciclo (vedi `work`): una richiesta non può cadere nel mezzo.
    this.worker = this.work();
  }

  private async work(): Promise<void> {
    // Il lavoro parte dopo il codice sincrono del chiamante: una transazione esterna è già conclusa.
    await yieldToRuntime();
    let turn = 0;
    try {
      while (!this.stopping && (this.globalActive || this.queue.size > 0)) {
        // Alternanza: pulizia iniziale e coppie a turno; quando ne resta una sola, solo quella.
        if (this.globalActive && (turn % 2 === 0 || this.queue.size === 0)) this.globalStep();
        else this.pairStep();
        turn++;
        if (!this.stopping && (this.globalActive || this.queue.size > 0)) await (this.hooks.yield ?? yieldToRuntime)();
      }
    } catch (e) {
      // Un hook difettoso non deve lasciare il lavoratore in uno stato indefinito né rifiutare la promessa.
      if (this.globalActive) this.finishGlobal('failed', e instanceof Error ? e.message : 'errore');
    } finally {
      // Nessun `await` tra l'ultimo controllo della coda e questo punto: ogni richiesta successiva vede
      // `worker === null` e ne avvia uno nuovo; ogni richiesta precedente è già stata servita.
      this.worker = null;
      if (this.globalActive) this.finishGlobal(this.stopping ? 'stopped' : 'failed', this.stopping ? null : 'lavoratore terminato');
    }
  }

  private globalStep(): void {
    const r = this.last;
    try {
      const b = this.service.expireBlock();
      r.blocks++;
      r.lots += b.lots;
      r.units += b.units;
      r.operations += b.operations;
      // Un blocco incompleto significa che non resta altro.
      if (b.lots < EXPIRY_BATCH) this.finishGlobal('completed', null);
    } catch (e) {
      if (e instanceof InventoryStoreError && e.code === 'not_found') {
        r.orphans = this.orphans();
        this.finishGlobal('interrupted', 'orphan_lot');
      } else {
        this.finishGlobal('failed', e instanceof Error ? e.message : 'errore');
      }
    }
  }

  private pairStep(): void {
    const head = this.queue.entries().next();
    if (head.done) return;
    const [key, pair] = head.value;
    try {
      const b = this.service.expirePairBlock(pair);
      this.drains.blocks++;
      this.drains.lots += b.lots;
      this.queue.delete(key);
      if (b.lots < EXPIRY_BATCH) {
        this.drains.completed++;
      } else {
        // Round-robin: la coppia torna in fondo, le altre non aspettano la sua fine.
        this.queue.set(key, pair);
      }
    } catch (e) {
      this.queue.delete(key);
      const orphan = e instanceof InventoryStoreError && e.code === 'not_found';
      const failure: DrainFailure = { user: pair.user, itemId: pair.itemId, reason: orphan ? 'orphan_lot' : e instanceof Error ? e.message : 'errore', orphans: orphan ? this.orphans() : [] };
      this.drains.failures.push(failure);
      if (this.drains.failures.length > MAX_FAILURES) this.drains.failures.shift();
      try {
        this.hooks.reportDrain?.({ ...failure, orphans: [...failure.orphans] });
      } catch {
        // La segnalazione non deve mai far cadere il lavoratore.
      }
    }
  }

  private orphans(): OrphanLot[] {
    try {
      return this.service.store.orphanLots(5);
    } catch {
      // Diagnostica best effort: lo stato `interrupted` o il fallimento restano validi.
      return [];
    }
  }

  private finishGlobal(state: SweepState, reason: string | null): void {
    const r = this.last;
    r.state = state;
    r.reason = reason;
    this.globalActive = false;
    if (state === 'interrupted' || state === 'failed') {
      try {
        this.hooks.report?.(copy(r));
      } catch {
        // La segnalazione non deve mai far cadere il lavoratore.
      }
    }
    const settle = this.settleCurrent;
    this.settleCurrent = null;
    settle?.(copy(r));
  }
}
