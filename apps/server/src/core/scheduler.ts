import type { Logger } from './logger.ts';
import { detached } from './origin.ts';

/**
 * Scheduler unico dei compiti periodici.
 *
 * Tutti i compiti periodici del server (ping dei WebSocket, pulizie, campionamenti, cron)
 * passano da qui: un solo timer di sistema, armato sulla scadenza più vicina, e nessun timer
 * quando non c'è nulla da fare. Ogni compito appartiene a un "owner" (modulo o servizio):
 * fermare un modulo cancella i suoi compiti con `cancelOwner`.
 *
 * I timeout legati a una singola operazione (attesa dell'hello di un overlay, timeout di
 * sicurezza di un effetto, prossima consegna dell'Event Bus) restano locali: si armano solo
 * quando c'è un'operazione in corso.
 */

export interface TaskHandle {
  readonly id: number;
  cancel(): void;
}

export interface TaskInfo {
  owner: string;
  name: string;
  everyMs: number | null;
  dueInMs: number;
  runs: number;
}

interface Task {
  id: number;
  owner: string;
  name: string;
  everyMs: number | null;
  due: number;
  runs: number;
  fn: () => void | Promise<void>;
  running: boolean;
}

export class Scheduler {
  private readonly tasks = new Map<number, Task>();
  private timer: NodeJS.Timeout | null = null;
  private armedFor = Infinity;
  private seq = 0;
  private stopped = false;
  private readonly log: Logger | null;
  private readonly now: () => number;

  constructor(o: { log?: Logger; now?: () => number } = {}) {
    this.log = o.log ?? null;
    this.now = o.now ?? Date.now;
  }

  /** Compito periodico. Il primo giro avviene dopo `everyMs` (o `firstInMs`). */
  every(owner: string, name: string, everyMs: number, fn: () => void | Promise<void>, firstInMs?: number): TaskHandle {
    return this.add(owner, name, Math.max(10, everyMs), firstInMs ?? everyMs, fn);
  }

  /** Compito singolo. */
  after(owner: string, name: string, delayMs: number, fn: () => void | Promise<void>): TaskHandle {
    return this.add(owner, name, null, delayMs, fn);
  }

  private add(owner: string, name: string, everyMs: number | null, inMs: number, fn: () => void | Promise<void>): TaskHandle {
    if (this.stopped) return { id: -1, cancel() {} };
    const id = ++this.seq;
    this.tasks.set(id, { id, owner, name, everyMs, due: this.now() + Math.max(0, inMs), runs: 0, fn, running: false });
    this.arm();
    return { id, cancel: () => this.cancel(id) };
  }

  cancel(id: number): void {
    if (this.tasks.delete(id)) this.arm();
  }

  /** Cancella tutti i compiti di un modulo o servizio. Ritorna quanti ne ha cancellati. */
  cancelOwner(owner: string): number {
    let n = 0;
    for (const [id, t] of this.tasks) if (t.owner === owner) {
      this.tasks.delete(id);
      n++;
    }
    if (n) this.arm();
    return n;
  }

  /** Elenco dei compiti attivi (diagnostica e test). */
  list(): TaskInfo[] {
    const t = this.now();
    return [...this.tasks.values()].map((x) => ({ owner: x.owner, name: x.name, everyMs: x.everyMs, dueInMs: Math.max(0, x.due - t), runs: x.runs })).sort((a, b) => a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name));
  }

  /** Esegue subito il compito indicato, come al suo turno (diagnostica e test). False se non esiste. */
  async runNow(owner: string, name: string): Promise<boolean> {
    const task = [...this.tasks.values()].find((t) => t.owner === owner && t.name === name);
    if (!task) return false;
    task.runs++;
    await task.fn();
    return true;
  }

  /** True se il timer di sistema è armato (zero compiti → nessun timer). */
  get armed(): boolean {
    return this.timer !== null;
  }

  stop(): void {
    this.stopped = true;
    this.tasks.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.armedFor = Infinity;
  }

  private arm(): void {
    let next = Infinity;
    for (const t of this.tasks.values()) if (t.due < next) next = t.due;
    if (next === this.armedFor && this.timer) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.armedFor = next;
    if (next === Infinity) return;
    // Limite di Node per setTimeout: ~24,8 giorni.
    const delay = Math.min(Math.max(0, next - this.now()), 2_000_000_000);
    this.timer = setTimeout(() => detached(() => this.fire()), delay);
    this.timer.unref();
  }

  private fire(): void {
    this.timer = null;
    this.armedFor = Infinity;
    const t = this.now();
    for (const task of [...this.tasks.values()]) {
      if (task.due > t || !this.tasks.has(task.id)) continue;
      task.runs++;
      if (task.everyMs === null) this.tasks.delete(task.id);
      else task.due = t + task.everyMs;
      if (task.running) continue; // il giro precedente (asincrono) non è ancora finito: si salta
      task.running = true;
      try {
        const r = task.fn();
        if (r && typeof (r as Promise<void>).then === 'function') {
          (r as Promise<void>).catch((err: unknown) => this.log?.error({ err, owner: task.owner, task: task.name }, 'Compito pianificato: errore')).finally(() => (task.running = false));
        } else task.running = false;
      } catch (err) {
        task.running = false;
        this.log?.error({ err, owner: task.owner, task: task.name }, 'Compito pianificato: errore');
      }
    }
    if (!this.stopped) this.arm();
  }
}
