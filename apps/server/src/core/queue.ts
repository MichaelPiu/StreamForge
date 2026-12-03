/**
 * Queue Manager comune.
 *
 * Una "lane" decide QUANDO un elemento può partire: concorrenza massima, pausa, regole di
 * avvio (per esempio un effetto esclusivo) e statistiche. DOVE stanno gli elementi in attesa
 * lo decide il backlog:
 * - `PriorityBacklog`: in memoria, ordine per priorità poi arrivo, dimensione massima e
 *   overflow (`reject` o `replace-lowest`): usato dalla coda degli effetti;
 * - un backlog persistente fornito dal modulo (per esempio le esecuzioni delle automazioni,
 *   salvate in SQLite per sopravvivere ai riavvii).
 *
 * Così code diverse condividono la stessa logica di avvio, backpressure e misura, senza
 * duplicare motori.
 */
import { detached } from './origin.ts';

export interface Backlog<T> {
  /** Elementi in attesa (per backpressure e statistiche). */
  size(): number;
  /** Prossimo elemento avviabile, senza rimuoverlo. */
  peek(): T | undefined;
  /** Rimuove e restituisce il prossimo elemento avviabile. */
  take(): T | undefined;
}

export interface LaneOptions<T> {
  backlog: Backlog<T>;
  /** Concorrenza massima (letta a ogni giro: può dipendere dalle impostazioni). */
  capacity: () => number;
  /** Avvia l'elemento; chiamare `done()` quando è terminato. */
  start: (item: T, done: () => void) => void;
  /** Regola aggiuntiva: false = il prossimo elemento non può ancora partire. */
  canStart?: (next: T, running: number) => boolean;
  /** Dopo l'avvio di questo elemento non se ne avviano altri nello stesso giro. */
  stopAfter?: (started: T) => boolean;
  paused?: () => boolean;
  /** Registra la profondità massima a ogni giro (false per i backlog persistenti: size() costa una query). */
  trackDepth?: boolean;
}

export interface LaneStats {
  name: string;
  queued: number;
  running: number;
  capacity: number;
  paused: boolean;
  started: number;
  completed: number;
  rejected: number;
  displaced: number;
  skipped: number;
  maxQueued: number;
}

export class Lane<T> {
  readonly name: string;
  private readonly o: LaneOptions<T>;
  private runningCount = 0;
  private pumping = false;
  private again = false;
  private disposed = false;
  /** `skipped`: elementi non accodati per scelta configurata (es. cooldown di un'azione), non perdite. */
  readonly counters = { started: 0, completed: 0, rejected: 0, displaced: 0, skipped: 0, maxQueued: 0 };

  constructor(name: string, o: LaneOptions<T>) {
    this.name = name;
    this.o = o;
  }

  get running(): number {
    return this.runningCount;
  }

  /** Avvia quanti più elementi possibile. Rientrante: una chiamata durante un giro ne programma un altro. */
  pump(): void {
    if (this.disposed) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        if (this.o.trackDepth !== false) this.counters.maxQueued = Math.max(this.counters.maxQueued, this.o.backlog.size());
        if (this.o.paused?.()) break;
        while (this.runningCount < Math.max(1, this.o.capacity())) {
          const next = this.o.backlog.peek();
          if (next === undefined) break;
          if (this.o.canStart && !this.o.canStart(next, this.runningCount)) break;
          const item = this.o.backlog.take();
          if (item === undefined) break;
          this.runningCount++;
          this.counters.started++;
          let finished = false;
          const done = () => {
            if (finished) return;
            finished = true;
            this.runningCount--;
            this.counters.completed++;
            if (!this.disposed) setImmediate(() => detached(() => this.pump()));
          };
          try {
            this.o.start(item, done);
          } catch (e) {
            done();
            throw e;
          }
          if (this.o.stopAfter?.(item)) break;
        }
      } while (this.again && !this.disposed);
    } finally {
      this.pumping = false;
    }
  }

  stats(): LaneStats {
    const queued = this.o.backlog.size();
    this.counters.maxQueued = Math.max(this.counters.maxQueued, queued);
    return { name: this.name, queued, running: this.runningCount, capacity: Math.max(1, this.o.capacity()), paused: !!this.o.paused?.(), ...this.counters };
  }

  dispose(): void {
    this.disposed = true;
  }
}

export interface Prioritized {
  priority: number;
  queuedAt: number;
}

export type Overflow = 'reject' | 'drop' | 'replace-lowest';

export type AdmitResult<T> = { ok: true; displaced?: T } | { ok: false; reason: 'full' };

/** Backlog in memoria ordinato per priorità decrescente, poi per arrivo (FIFO). */
export class PriorityBacklog<T extends Prioritized> implements Backlog<T> {
  private items: T[] = [];
  private readonly maxSize: () => number;
  private readonly overflow: () => Overflow;
  private readonly lane: () => Lane<T> | null;

  constructor(o: { maxSize: () => number; overflow: () => Overflow; lane?: () => Lane<T> | null }) {
    this.maxSize = o.maxSize;
    this.overflow = o.overflow;
    this.lane = o.lane ?? (() => null);
  }

  private sort() {
    this.items.sort((a, b) => b.priority - a.priority || a.queuedAt - b.queuedAt);
  }

  /** Inserisce con backpressure: coda piena → rifiuto ('reject'/'drop'), o sostituzione del meno prioritario. */
  admit(item: T): AdmitResult<T> {
    if (this.items.length >= Math.max(0, this.maxSize())) {
      const lowest = this.items[this.items.length - 1];
      if (this.overflow() === 'replace-lowest' && lowest && lowest.priority < item.priority) {
        this.items.pop();
        this.items.push(item);
        this.sort();
        const l = this.lane();
        if (l) l.counters.displaced++;
        return { ok: true, displaced: lowest };
      }
      const l = this.lane();
      if (l) l.counters.rejected++;
      return { ok: false, reason: 'full' };
    }
    this.items.push(item);
    this.sort();
    return { ok: true };
  }

  size(): number {
    return this.items.length;
  }
  peek(): T | undefined {
    return this.items[0];
  }
  take(): T | undefined {
    return this.items.shift();
  }
  list(): T[] {
    return [...this.items];
  }
  find(pred: (x: T) => boolean): T | undefined {
    return this.items.find(pred);
  }
  remove(pred: (x: T) => boolean): T | undefined {
    const i = this.items.findIndex(pred);
    if (i < 0) return undefined;
    return this.items.splice(i, 1)[0];
  }
  /** Cambia la priorità di un elemento e riordina. */
  reprioritize(pred: (x: T) => boolean, priority: number): T | undefined {
    const x = this.items.find(pred);
    if (!x) return undefined;
    x.priority = priority;
    this.sort();
    return x;
  }
  drain(): T[] {
    const out = this.items;
    this.items = [];
    return out;
  }
}

/** Registro delle lane: un solo punto per statistiche e diagnostica di tutte le code. */
export class QueueManager {
  private readonly lanes = new Map<string, Lane<unknown>>();

  lane<T>(name: string, o: LaneOptions<T>): Lane<T> {
    const prev = this.lanes.get(name);
    if (prev) prev.dispose();
    const l = new Lane<T>(name, o);
    this.lanes.set(name, l as Lane<unknown>);
    return l;
  }

  get(name: string): Lane<unknown> | undefined {
    return this.lanes.get(name);
  }

  remove(name: string): void {
    this.lanes.get(name)?.dispose();
    this.lanes.delete(name);
  }

  /** Rimuove tutte le lane con questo prefisso (per esempio quando un modulo si ferma). */
  removePrefix(prefix: string): void {
    for (const k of [...this.lanes.keys()]) if (k.startsWith(prefix)) this.remove(k);
  }

  stats(): LaneStats[] {
    return [...this.lanes.values()].map((l) => l.stats()).sort((a, b) => a.name.localeCompare(b.name));
  }
}
