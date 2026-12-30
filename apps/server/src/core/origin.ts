/**
 * Provenienza degli eventi e dei messaggi generati da StreamForge (protezione dai cicli).
 *
 * - Durante un'esecuzione di automazione (e durante le risposte dei comandi o gli invii dalla
 *   dashboard) è attivo un contesto `AsyncLocalStorage` con l'origine: azione, esecuzione, catena.
 * - Gli eventi pubblicati dal motore in quel contesto ricevono `data.__origin`.
 * - I connettori registrano i messaggi inviati (per id e, finché manca la risposta, per impronta
 *   del testo): quando la piattaforma rimanda il messaggio come evento di chat, l'evento riceve la
 *   stessa origine e `isBot: true`.
 * - Il motore usa l'origine per escludere i messaggi propri dai trigger, impedire l'autoinnesco,
 *   limitare la catena e aprire l'interruttore dei cicli.
 *
 * `__origin` arriva solo da qui: gli ingressi esterni (API, webhook) lo rimuovono.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type OriginSource = 'action' | 'command' | 'dashboard' | 'api' | 'other';

export interface StreamForgeOrigin {
  kind: 'streamforge';
  source: OriginSource;
  /** Esecuzione che ha prodotto l'evento o il messaggio. */
  runId?: string;
  /** Azione che lo ha prodotto: non può riattivarsi da sola. */
  actionId?: string;
  /** Comando di chat che lo ha prodotto (risposta del comando). */
  commandId?: string;
  /** Passaggi già compiuti dalla catena (0 = esecuzione nata da un evento esterno). */
  chain: number;
  /** Radice della catena: la prima esecuzione o il primo invio. */
  root: string;
}

const store = new AsyncLocalStorage<StreamForgeOrigin>();

/**
 * Restrizione (D-93) dell'evento che un modulo sta elaborando: la eredita ciò che l'elaborazione pubblica (E4-18). Non è un'origine:
 * non dice chi ha prodotto l'evento e non dà né identità né permessi. `stored` è il contrassegno già normalizzato da Automation.
 */
export interface Restriction {
  readonly stored: unknown;
}
const restriction = new AsyncLocalStorage<Restriction>();

export function currentRestriction(): Restriction | undefined {
  return restriction.getStore();
}

/** `null`: nessuna restrizione, nemmeno quella di un'elaborazione che contenga questa. */
export function withRestriction<T>(r: Restriction | null, fn: () => T): T {
  return r ? restriction.run(r, fn) : restriction.exit(fn);
}

/** Origine attiva (esecuzione di automazione, risposta di un comando, invio dalla dashboard). */
export function currentOrigin(): StreamForgeOrigin | undefined {
  return store.getStore();
}

export function withOrigin<T>(o: StreamForgeOrigin, fn: () => T): T {
  return store.run(o, fn);
}

/**
 * Esegue fuori da qualunque origine e restrizione. Per i cicli di lunga vita (dispatcher del bus, scheduler,
 * code) che un'esecuzione può armare: senza questo, i loro callback erediterebbero l'origine
 * dell'esecuzione che li ha programmati e la attribuirebbero a lavoro che non le appartiene.
 */
export function detached<T>(fn: () => T): T {
  return store.exit(() => restriction.exit(fn));
}

/** Origine per un invio senza contesto (API, altro): catena 0, radice nuova. */
export function freshOrigin(source: OriginSource): StreamForgeOrigin {
  return { kind: 'streamforge', source, chain: 0, root: `${source}:${randomUUID()}` };
}

/** Legge e valida `data.__origin` di un evento. Qualunque forma diversa vale «nessuna origine». */
export function readOrigin(data: Record<string, unknown> | null | undefined): StreamForgeOrigin | null {
  const o = data?.__origin;
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  if (r.kind !== 'streamforge' || typeof r.root !== 'string' || !Number.isInteger(r.chain) || (r.chain as number) < 0) return null;
  const str = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : undefined);
  const source = (['action', 'command', 'dashboard', 'api', 'other'] as const).find((s) => s === r.source) ?? 'other';
  return { kind: 'streamforge', source, chain: r.chain as number, root: r.root, runId: str('runId'), actionId: str('actionId'), commandId: str('commandId') };
}

/** Rimuove le chiavi riservate (`__…`) dai dati arrivati dall'esterno (API, webhook, file). */
export function stripReserved<T extends Record<string, unknown>>(data: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (!k.startsWith('__')) out[k] = v;
  return out as T;
}

/** Evento da mostrare fuori dal server (Dashboard, API, WebSocket): senza il contrassegno di ripristino, che resta interno (E4-24). */
export function publicEvent<E extends { data: Record<string, unknown> }>(e: E): E {
  if (!Object.hasOwn(e.data, '__restored')) return e;
  const { __restored: _internal, ...data } = e.data;
  return { ...e, data };
}

const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Registro degli invii di un connettore. Associa l'origine all'id del messaggio restituito dalla
 * piattaforma e, finché la risposta non è arrivata, a un'impronta del testo (corsa
 * notifica-prima-della-risposta). Voci con scadenza e numero massimo: nessuna crescita illimitata.
 */
export class SentRegistry {
  private readonly byId = new Map<string, { origin: StreamForgeOrigin; at: number }>();
  private pending: { key: string; origin: StreamForgeOrigin; at: number; id: number }[] = [];
  private seq = 0;
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly pendingMs: number;
  private readonly maxPending: number;
  private readonly now: () => number;
  constructor(o: { ttlMs?: number; max?: number; pendingMs?: number; maxPending?: number; now?: () => number } = {}) {
    this.ttlMs = o.ttlMs ?? 10 * 60_000;
    this.max = o.max ?? 1000;
    this.pendingMs = o.pendingMs ?? 15_000;
    this.maxPending = o.maxPending ?? 100;
    this.now = o.now ?? Date.now;
  }

  /** Prima dell'invio: impronta in attesa. Restituisce il riferimento da confermare o annullare. */
  begin(text: string, origin: StreamForgeOrigin): number {
    this.prune();
    const id = ++this.seq;
    this.pending.push({ key: norm(text), origin, at: this.now(), id });
    if (this.pending.length > this.maxPending) this.pending.shift();
    return id;
  }

  /** Risposta arrivata: l'impronta diventa l'id reale. */
  confirm(ref: number, messageId: string | null | undefined): void {
    const i = this.pending.findIndex((p) => p.id === ref);
    if (i < 0) return;
    const p = this.pending[i]!;
    if (messageId) {
      this.pending.splice(i, 1);
      this.byId.set(messageId, { origin: p.origin, at: this.now() });
      if (this.byId.size > this.max) this.byId.delete(this.byId.keys().next().value!);
    }
    // Senza id l'impronta resta fino alla scadenza: copre comunque l'eco.
  }

  /** Invio rifiutato: nessuna eco attesa. Senza una risposta certa non si annulla: l'invio può essere riuscito. */
  cancel(ref: number): void {
    this.pending = this.pending.filter((p) => p.id !== ref);
  }

  /**
   * Origine di un messaggio ricevuto: per id; oppure, se è dell'account collegato, per impronta
   * di un invio ancora in attesa (consumata: un'impronta vale per una sola eco).
   */
  match(messageId: string | null | undefined, text: string | null | undefined, fromOwnAccount: boolean): StreamForgeOrigin | null {
    this.prune();
    if (messageId) {
      const hit = this.byId.get(messageId);
      if (hit) return hit.origin;
    }
    if (!fromOwnAccount || !text) return null;
    const k = norm(text);
    const i = this.pending.findIndex((p) => p.key === k);
    if (i < 0) return null;
    const [p] = this.pending.splice(i, 1);
    if (messageId) this.byId.set(messageId, { origin: p!.origin, at: this.now() });
    return p!.origin;
  }

  has(messageId: string): boolean {
    return this.byId.has(messageId);
  }

  private prune(): void {
    const t = this.now();
    for (const [k, v] of this.byId) {
      if (t - v.at <= this.ttlMs) break;
      this.byId.delete(k);
    }
    if (this.pending.length && t - this.pending[0]!.at > this.pendingMs) this.pending = this.pending.filter((p) => t - p.at <= this.pendingMs);
  }
}
