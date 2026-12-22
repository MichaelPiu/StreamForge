// Rettifiche amministrative dell'inventario (Step 4.5.8, D-69, D-73): una macchina a stati senza React.
//
// Un'INTENZIONE è una richiesta con parametri congelati e un `requestId` casuale. Lo stesso identificativo
// vale per doppi clic, nuovi tentativi, `busy` ed esiti incerti; parametri diversi sono un'altra intenzione
// e ricevono un identificativo nuovo. Nessun nuovo tentativo automatico: ogni invio parte dall'operatore.
//
// La richiesta si conserva PRIMA dell'invio (`inventory-pending.ts`), così sopravvive anche a un ricaricamento
// durante l'invio, e si elimina appena l'esito è definitivo.

import { INVENTORY_LIMITS, type InventoryAdjustOp, type InventoryAdjustRequest, type InventoryAdjustResponse } from '@streamforge/shared';
import { type ApiError, idempotencyKey } from './api-error.ts';
import { inventoryError, parseWhole } from './inventory.ts';
import { clearPending, forgetPending, loadPending, pendingChanged, pendingUsers, savePending } from './inventory-pending.ts';
import { localDateTimeToMs, msToLocalDateTime } from './multipliers.ts';

export const REASON_MIN = 3;
export const REASON_MAX = 300;
export const REF_MAX = 200;
export const maxQuantity = (op: InventoryAdjustOp) => (op === 'grant' ? INVENTORY_LIMITS.maxGrant : INVENTORY_LIMITS.maxBalance);

export const ADJUST_OPS: Record<InventoryAdjustOp, { label: string; hint: string }> = {
  grant: { label: 'Assegna', hint: 'Aggiunge unità all’inventario. Rispetta il limite per utente; non è un acquisto e non addebita punti.' },
  consume: { label: 'Consuma', hint: 'Usa l’oggetto per conto dell’utente: toglie le unità e fa partire le automazioni «Oggetto dell’inventario usato».' },
  revoke: { label: 'Revoca', hint: 'Toglie le unità come correzione: nessuna automazione parte. Vale anche per oggetti disattivati o archiviati e per utenti bloccati.' },
};

export interface AdjustDraft {
  op: InventoryAdjustOp;
  itemId: string;
  quantity: string;
  reason: string;
  /** Solo `grant`: scadenza esplicita al posto del TTL del catalogo. */
  customExpiry: boolean;
  /** Valore di `datetime-local`, nel fuso del browser. */
  expiresAt: string;
  ref: string;
}
export type AdjustField = 'itemId' | 'quantity' | 'reason' | 'expiresAt' | 'ref';
export const EMPTY_ADJUST: AdjustDraft = { op: 'grant', itemId: '', quantity: '1', reason: '', customExpiry: false, expiresAt: '', ref: '' };

type Params = Omit<InventoryAdjustRequest, 'requestId'>;

/** Bozza → parametri della richiesta: solo i campi ammessi per l'operazione scelta. */
export function adjustParams(d: AdjustDraft, now: number): { params: Params } | { errors: Partial<Record<AdjustField, string>> } {
  const errors: Partial<Record<AdjustField, string>> = {};
  if (!d.itemId) errors.itemId = 'Scegli un oggetto';
  const quantity = parseWhole(d.quantity, 1, maxQuantity(d.op));
  if (quantity === null) errors.quantity = `Numero intero da 1 a ${maxQuantity(d.op)}`;
  const reason = d.reason.trim();
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) errors.reason = `Obbligatoria, da ${REASON_MIN} a ${REASON_MAX} caratteri`;
  let expiresAt: number | null = null;
  if (d.op === 'grant' && d.customExpiry) {
    expiresAt = localDateTimeToMs(d.expiresAt);
    if (expiresAt === null) errors.expiresAt = 'Data o ora non valida';
    else if (expiresAt <= now) errors.expiresAt = 'La scadenza deve essere futura';
  }
  const ref = d.op === 'consume' ? '' : d.ref.trim();
  if (ref.length > REF_MAX) errors.ref = `Al massimo ${REF_MAX} caratteri`;
  if (Object.keys(errors).length || quantity === null) return { errors };
  return { params: { op: d.op, item: d.itemId, quantity, reason, ...(expiresAt !== null ? { expiresAt } : {}), ...(ref ? { ref } : {}) } };
}

const sameParams = (a: InventoryAdjustRequest, b: Params) => a.op === b.op && a.item === b.item && a.quantity === b.quantity && a.reason === b.reason && a.expiresAt === b.expiresAt && a.ref === b.ref;

/**
 * - `edit`: si compila il modulo;
 * - `confirm`: richiesta congelata, in attesa della conferma esplicita;
 * - `sending`: invio in corso (altri clic non hanno effetto);
 * - `retry`: nessun effetto certo (`busy` o rifiuto temporaneo): si può riprovare o tornare al modulo;
 * - `uncertain`: la richiesta potrebbe essere stata eseguita: solo riprovarla identica o abbandonarla esplicitamente;
 * - `conflict`: identificativo già usato per altro: mai rigenerato da solo;
 * - `done`: esito registrato (anche quando era un duplicato).
 */
export type AdjustPhase = 'edit' | 'confirm' | 'sending' | 'retry' | 'uncertain' | 'conflict' | 'done';

export interface AdjustState {
  phase: AdjustPhase;
  draft: AdjustDraft;
  errors: Partial<Record<AdjustField, string>>;
  /** Intenzione congelata; dopo un rifiuto certo resta qui, così lo stesso contenuto riusa lo stesso identificativo. */
  request: InventoryAdjustRequest | null;
  /** Un invio precedente di questa richiesta ha avuto esito incerto e nessuna risposta successiva l'ha chiarito. */
  uncertain: boolean;
  error: { code: string; message: string } | null;
  response: InventoryAdjustResponse | null;
  /** Il browser non ha potuto conservare la richiesta: serve un secondo clic consapevole per inviarla comunque. */
  unsaved: boolean;
  /** Richiesta recuperata dopo un ricaricamento: istante dell'ultimo invio. */
  restoredAt: number | null;
}

/** Dove conservare la richiesta in corso. Senza, il controller vive solo in memoria. */
export interface AdjustPersistence {
  save(state: 'uncertain' | 'retry', request: InventoryAdjustRequest): boolean;
  clear(): void;
  load(): { state: 'uncertain' | 'retry'; request: InventoryAdjustRequest; savedAt: number } | null;
}

const draftOf = (r: InventoryAdjustRequest): AdjustDraft => ({ op: r.op, itemId: r.item, quantity: String(r.quantity), reason: r.reason, customExpiry: r.expiresAt !== undefined, expiresAt: r.expiresAt !== undefined ? msToLocalDateTime(r.expiresAt) : '', ref: r.ref ?? '' });

/**
 * Rifiuti che chiariscono anche un invio precedente dall'esito incerto: il server cerca il duplicato PRIMA di
 * controllare oggetto e saldo (D-73), quindi se risponde così la richiesta non era stata eseguita.
 * `blocked`, `forbidden` e `unauthenticated` precedono invece quella ricerca e non chiariscono nulla.
 */
const SETTLES = new Set(['item_disabled', 'item_archived', 'insufficient', 'inventory_limit']);

type Post = (body: InventoryAdjustRequest) => Promise<InventoryAdjustResponse>;

export class AdjustController {
  private state: AdjustState;
  private readonly listeners = new Set<() => void>();
  private readonly newId: () => string;
  private readonly store: AdjustPersistence | null;
  private disposed = false;

  constructor(newId: () => string = idempotencyKey, store: AdjustPersistence | null = null) {
    this.newId = newId;
    this.store = store;
    this.state = AdjustController.initial();
    const p = store?.load();
    if (p) this.state = { ...this.state, phase: p.state, uncertain: p.state === 'uncertain', draft: draftOf(p.request), request: p.request, restoredAt: p.savedAt };
  }

  private static initial(draft: AdjustDraft = EMPTY_ADJUST): AdjustState {
    return { phase: 'edit', draft: { ...draft }, errors: {}, request: null, uncertain: false, error: null, response: null, unsaved: false, restoredAt: null };
  }

  readonly get = (): AdjustState => this.state;
  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  private set(patch: Partial<AdjustState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
    pendingChanged();
  }

  /** Vero se chiudere e dimenticare farebbe perdere una richiesta non ancora chiarita. */
  get pending(): boolean {
    return this.state.phase === 'sending' || this.state.uncertain;
  }

  /** Fine della sessione: la risposta di un invio ancora in corso non cambia più nulla qui né nello storage. */
  dispose(): void {
    this.state = AdjustController.initial();
    this.listeners.forEach((l) => l());
    this.disposed = true;
  }

  /** Modifica del modulo: possibile solo quando nessuna richiesta è congelata. */
  edit(patch: Partial<AdjustDraft>): void {
    if (this.state.phase !== 'edit') return;
    this.set({ draft: { ...this.state.draft, ...patch }, errors: {}, error: null });
  }

  /** Congela la richiesta e chiede conferma. Stesso contenuto dell'ultimo rifiuto → stesso identificativo. */
  prepare(now: number): void {
    if (this.state.phase !== 'edit') return;
    const r = adjustParams(this.state.draft, now);
    if ('errors' in r) return this.set({ errors: r.errors, error: null });
    const prev = this.state.request;
    this.set({ phase: 'confirm', errors: {}, error: null, request: prev && sameParams(prev, r.params) ? prev : { ...r.params, requestId: this.newId() }, unsaved: false });
  }

  /** Torna al modulo: mai da una richiesta in corso, incerta o in conflitto. */
  back(): void {
    if ((this.state.phase === 'confirm' || this.state.phase === 'retry') && !this.state.uncertain) {
      this.store?.clear();
      this.set({ phase: 'edit', error: null, restoredAt: null });
    }
  }

  /** Primo invio (`confirm`) o nuovo tentativo esplicito (`retry`, `uncertain`): sempre la stessa richiesta. */
  async send(post: Post, onDone?: (r: InventoryAdjustResponse) => unknown): Promise<void> {
    const { phase, request } = this.state;
    if (!request || (phase !== 'confirm' && phase !== 'retry' && phase !== 'uncertain')) return;
    if (this.disposed) return;
    const saved = !this.store || this.store.save('uncertain', request);
    if (!saved && !this.state.unsaved) return this.set({ unsaved: true });
    this.set({ phase: 'sending', error: null, unsaved: !saved });
    let response: InventoryAdjustResponse;
    try {
      response = await post(request);
    } catch (e) {
      return this.failed(e);
    }
    if (this.disposed) return;
    this.store?.clear();
    this.set({ phase: 'done', uncertain: false, response, restoredAt: null });
    await onDone?.(response);
  }

  private failed(e: unknown): void {
    if (this.disposed) return;
    const error = inventoryError(e);
    const was = this.state.uncertain;
    if (error.uncertain) return this.set({ phase: 'uncertain', uncertain: true, error });
    // Senza risposta definitiva una richiesta incerta resta incerta e conservata così com'è.
    if (was && error.code !== 'conflict' && !SETTLES.has(error.code)) return this.set({ phase: 'uncertain', error });
    const status = (e as ApiError).status;
    if (error.code === 'busy' || status === 401 || status === 429) {
      this.store?.save('retry', this.state.request!);
      return this.set({ phase: 'retry', error });
    }
    this.store?.clear();
    // Conflitto: la stessa richiesta già eseguita sarebbe un duplicato, quindi questa non lo è stata.
    if (error.code === 'conflict') return this.set({ phase: 'conflict', uncertain: false, error, restoredAt: null });
    // Rifiuto certo: nessun effetto. Il modulo torna modificabile con tutti i valori.
    this.set({ phase: 'edit', uncertain: false, error, restoredAt: null });
  }

  /**
   * Abbandono esplicito di una richiesta incerta o in conflitto: i valori restano nel modulo, ma la prossima
   * conferma sarà una NUOVA operazione con un nuovo identificativo.
   */
  abandon(): void {
    if (this.state.phase !== 'uncertain' && this.state.phase !== 'conflict') return;
    this.store?.clear();
    this.state = AdjustController.initial(this.state.draft);
    this.set({});
  }

  /** Dopo un esito registrato: modulo nuovo, intenzione nuova. Resta solo il tipo di operazione. */
  next(): void {
    if (this.state.phase !== 'done') return;
    this.state = AdjustController.initial({ ...EMPTY_ADJUST, op: this.state.draft.op });
    this.set({});
  }
}

// Un controller per operatore e utente. In memoria restano quelli aperti e quelli ancora da chiarire; dopo un
// ricaricamento si ricostruiscono dalla richiesta conservata. Nessuna richiesta parte da sola.
const controllers = new Map<string, { operator: string; user: string; c: AdjustController }>();
const keyOf = (operator: string, user: string) => JSON.stringify([operator, user]);

/** Controller dell'operatore per un utente: quello da chiarire (in memoria o conservato), altrimenti uno nuovo. */
export const adjustController = (operator: string, user: string): AdjustController =>
  controllers.get(keyOf(operator, user))?.c ??
  new AdjustController(idempotencyKey, {
    save: (state, request) => savePending({ operator, user, state, request }),
    clear: () => clearPending(operator, user),
    load: () => loadPending(operator, user),
  });

/** Pannello montato: registra il controller; allo smontaggio lo dimentica se non resta nulla da chiarire. */
export function attachAdjust(operator: string, user: string, c: AdjustController): () => void {
  const key = keyOf(operator, user);
  controllers.set(key, { operator, user, c });
  return () => {
    if (!c.pending && c.get().phase !== 'conflict' && controllers.get(key)?.c === c) controllers.delete(key);
    pendingChanged();
  };
}

/** Utenti con una rettifica dell'operatore da chiarire, conservata o solo in memoria. */
export function unsettledUsers(operator: string): string[] {
  const memory = [...controllers.values()].filter((x) => x.operator === operator && x.c.get().uncertain).map((x) => x.user);
  return [...new Set([...pendingUsers(operator), ...memory])].sort();
}

/**
 * Da chiamare quando cambia l'identità autenticata: `null` = nessuna sessione (logout o sessione scaduta).
 * Elimina, in memoria e nello storage, le richieste di chiunque altro. Restituisce quante erano da chiarire.
 */
export function keepOnlyOperator(operator: string | null): number {
  const lost = new Set(forgetPending(operator));
  for (const [key, x] of controllers) {
    if (x.operator === operator) continue;
    if (x.c.pending) lost.add(key);
    x.c.dispose();
    controllers.delete(key);
  }
  pendingChanged();
  return lost.size;
}
