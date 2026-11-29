import type { Migration } from './db/migrate.ts';
import type { Logger } from './logger.ts';

/**
 * Contratto di un modulo applicativo. Il Core non conosce i moduli concreti:
 * vengono registrati dal punto di composizione (main.ts / app.ts).
 *
 * Ciclo di vita: migrazioni → init (registrazioni: rotte, sottoscrizioni) →
 * start (connessioni, timer) → stop (in ordine inverso).
 */
export interface AppModule {
  name: string;
  dependsOn?: string[];
  migrations?: Migration[];
  init?(): void | Promise<void>;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
}

export class ModuleHost {
  private readonly modules = new Map<string, AppModule>();
  private order: AppModule[] = [];
  private started: AppModule[] = [];

  private readonly log: Logger;
  constructor(log: Logger) {
    this.log = log;
  }

  add(m: AppModule): this {
    if (this.modules.has(m.name)) throw new Error(`Modulo già registrato: ${m.name}`);
    this.modules.set(m.name, m);
    this.order = []; // un modulo aggiunto dopo resolveOrder() (moduli opzionali caricati dopo le migrazioni)
    return this;
  }

  /** Ordine topologico sulle dipendenze dichiarate; errore su dipendenze mancanti o cicliche. */
  resolveOrder(): AppModule[] {
    const out: AppModule[] = [];
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (name: string, chain: string[]) => {
      const m = this.modules.get(name);
      if (!m) throw new Error(`Dipendenza mancante: ${chain.join(' → ')} → ${name}`);
      const s = state.get(name);
      if (s === 'done') return;
      if (s === 'visiting') throw new Error(`Dipendenza circolare: ${[...chain, name].join(' → ')}`);
      state.set(name, 'visiting');
      for (const d of m.dependsOn ?? []) visit(d, [...chain, name]);
      state.set(name, 'done');
      out.push(m);
    };
    for (const name of this.modules.keys()) visit(name, []);
    this.order = out;
    return out;
  }

  migrations(): Migration[] {
    return this.resolveOrder().flatMap((m) => m.migrations ?? []);
  }

  async init(): Promise<void> {
    for (const m of this.resolveOrder()) await m.init?.();
  }

  async start(): Promise<void> {
    for (const m of this.order) {
      await m.start?.();
      this.started.push(m);
      this.log.debug({ module: m.name }, 'Modulo avviato');
    }
  }

  async stop(): Promise<void> {
    for (const m of [...this.started].reverse()) {
      try {
        await m.stop?.();
      } catch (e) {
        this.log.error({ err: e, module: m.name }, 'Errore durante lo stop del modulo');
      }
    }
    this.started = [];
  }
}
