import type { DebugSessionDto, SubActionNode } from '@streamforge/shared';
import type { Scheduler as TaskScheduler } from '../../core/scheduler.ts';
import type { AutomationEngine, RunCtx } from './engine.ts';

/**
 * Debugger passo-passo dell'Automation Center.
 *
 * Una sessione esegue l'azione fuori dalle code (pseudo-coda `__debug`): non occupa posti nelle
 * lane, non blocca le automazioni della live e non viene ripresa né ripetuta dopo un riavvio.
 * Modalità simulata (predefinita): i nodi con effetti (stato di StreamForge o servizi esterni:
 * chat, OBS, rete, code, globali…) non vengono eseguiti; con `simulate: false` gli effetti sono reali.
 * La "Prova" dell'editor è una sessione senza punti di interruzione. Prima di ogni nodo il motore
 * chiama `beforeNode`: se il nodo ha un punto di interruzione o si sta procedendo passo-passo,
 * l'esecuzione si ferma finché arriva un comando (continua, passo, ferma).
 *
 * Rami paralleli: una pausa visibile alla volta, ed è quella su cui agisce il comando; gli altri rami attendono il turno e
 * poi ricontrollano se devono ancora fermarsi. Un ramo annullato (dall'utente, o perché il suo blocco è terminato) lascia
 * subito la pausa: il motore non ne avvia il nodo.
 *
 * Limiti: al massimo MAX_SESSIONS sessioni aperte; una pausa senza comandi per PAUSE_LIMIT_MS
 * ferma la sessione; lo stato finale resta leggibile per KEEP_FINISHED_MS.
 */

export const MAX_SESSIONS = 3;
export const PAUSE_LIMIT_MS = 10 * 60_000;
const KEEP_FINISHED_MS = 5 * 60_000;
const MAX_ARG_CHARS = 2000;

interface Session {
  dto: DebugSessionDto;
  ctx: RunCtx | null;
  resume: (() => void) | null;
  pauseTimer: { cancel(): void } | null;
  /** Rami paralleli che aspettano la fine della pausa visibile. */
  waiting: Set<() => void>;
}

export class DebugError extends Error {
  readonly code: 'not_found' | 'too_many' | 'not_paused';
  constructor(code: DebugError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** Copia degli argomenti per la dashboard: valori lunghi accorciati, oggetti serializzati. */
function snapshot(args: Map<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of args) {
    if (k.startsWith('__')) continue;
    if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else {
      const s = typeof v === 'string' ? v : JSON.stringify(v) ?? String(v);
      out[k] = s.length > MAX_ARG_CHARS ? `${s.slice(0, MAX_ARG_CHARS)}…` : s;
    }
  }
  return out;
}

export class AutomationDebugger {
  /** Modificabile nei test. */
  pauseLimitMs = PAUSE_LIMIT_MS;
  private readonly sessions = new Map<string, Session>();

  private readonly engine: AutomationEngine;
  private readonly tasks: TaskScheduler;
  private readonly publish: (s: DebugSessionDto) => void;

  constructor(engine: AutomationEngine, tasks: TaskScheduler, publish: (s: DebugSessionDto) => void) {
    this.engine = engine;
    this.tasks = tasks;
    this.publish = publish;
  }

  /** Avvia una sessione: ritorna subito lo stato (l'esecuzione prosegue in background). `replayOf`: esecuzione che la sessione ripete. */
  start(actionId: string, args: Record<string, unknown>, opts: { breakpoints: string[]; step: boolean; user: string; simulate: boolean; replayOf?: string }): DebugSessionDto {
    const a = this.engine.store.action(actionId);
    if (!a) throw new DebugError('not_found', 'Azione non trovata');
    const open = [...this.sessions.values()].filter((x) => x.dto.status === 'running' || x.dto.status === 'paused').length;
    if (open >= MAX_SESSIONS) throw new DebugError('too_many', `Già ${MAX_SESSIONS} sessioni di debug aperte: fermane una`);
    const runId = this.engine.createDebugRun(a, args, opts.user, opts.simulate ? 'simulated' : 'real', opts.replayOf);
    const s: Session = {
      dto: { runId, actionId: a.id, actionName: a.name, user: opts.user, status: 'running', pausedAt: null, breakpoints: [...new Set(opts.breakpoints)].slice(0, 200), stepping: opts.step, args: {}, trace: [], error: null, startedAt: Date.now(), simulate: opts.simulate },
      ctx: null,
      resume: null,
      pauseTimer: null,
      waiting: new Set(),
    };
    this.sessions.set(runId, s);
    void this.engine
      .execute(runId, a.id, args, 1, {
        beforeNode: (ctx, node) => this.beforeNode(s, ctx, node),
        onCtx: (ctx) => (s.ctx = ctx),
        simulate: opts.simulate,
      })
      .finally(() => this.finish(s));
    return this.state(runId);
  }

  private async beforeNode(s: Session, ctx: RunCtx, node: SubActionNode): Promise<void> {
    const { signal } = ctx;
    const mustPause = () => !signal.aborted && (s.dto.stepping || s.dto.breakpoints.includes(node.id));
    while (s.resume && mustPause()) {
      await new Promise<void>((resolve) => {
        const go = () => {
          signal.removeEventListener('abort', go);
          s.waiting.delete(go);
          resolve();
        };
        s.waiting.add(go);
        signal.addEventListener('abort', go, { once: true });
      });
    }
    if (!mustPause()) return;
    s.dto.status = 'paused';
    s.dto.pausedAt = { nodeId: node.id, type: node.type, depth: ctx.depth };
    s.dto.args = snapshot(ctx.args);
    s.dto.trace = [...ctx.trace];
    this.publish(this.copy(s));
    await new Promise<void>((resolve) => {
      const aborted = () => {
        this.wake(s);
        this.publish(this.copy(s));
      };
      s.resume = () => {
        signal.removeEventListener('abort', aborted);
        resolve();
      };
      signal.addEventListener('abort', aborted, { once: true });
      s.pauseTimer = this.tasks.after('automation-debug', `pause:${s.dto.runId}`, this.pauseLimitMs, () => {
        s.dto.error = 'Pausa troppo lunga: sessione fermata';
        this.engine.cancel(s.dto.runId);
        this.wake(s);
      });
    });
  }

  private wake(s: Session): void {
    s.pauseTimer?.cancel();
    s.pauseTimer = null;
    const r = s.resume;
    s.resume = null;
    if (s.dto.status === 'paused') s.dto.status = 'running';
    s.dto.pausedAt = null;
    r?.();
    for (const go of [...s.waiting]) go();
  }

  /** continue: fino al prossimo punto di interruzione; step: un nodo; stop: annulla l'esecuzione. */
  command(runId: string, cmd: 'continue' | 'step' | 'stop', breakpoints?: string[]): DebugSessionDto {
    const s = this.sessions.get(runId);
    if (!s) throw new DebugError('not_found', 'Sessione di debug non trovata');
    if (breakpoints) s.dto.breakpoints = [...new Set(breakpoints)].slice(0, 200);
    if (cmd === 'stop') {
      if (s.dto.status === 'running' || s.dto.status === 'paused') {
        this.engine.cancel(runId);
        this.wake(s);
      }
      return this.state(runId);
    }
    if (s.dto.status !== 'paused') {
      if (s.dto.status === 'running') {
        s.dto.stepping = cmd === 'step';
        return this.state(runId);
      }
      throw new DebugError('not_paused', 'La sessione è terminata');
    }
    s.dto.stepping = cmd === 'step';
    this.wake(s);
    this.publish(this.copy(s));
    return this.state(runId);
  }

  private finish(s: Session): void {
    s.pauseTimer?.cancel();
    const run = this.engine.store.run(s.dto.runId);
    s.dto.status = run?.status === 'done' ? 'done' : run?.status === 'cancelled' ? 'cancelled' : 'failed';
    s.dto.error ??= run?.error ?? null;
    s.dto.pausedAt = null;
    s.dto.trace = run?.trace ?? (s.ctx ? [...s.ctx.trace] : []);
    s.dto.args = run?.args ? snapshot(new Map(Object.entries(run.args))) : s.dto.args;
    s.ctx = null;
    this.publish(this.copy(s));
    this.tasks.after('automation-debug', `forget:${s.dto.runId}`, KEEP_FINISHED_MS, () => {
      this.sessions.delete(s.dto.runId);
    });
  }

  state(runId: string): DebugSessionDto {
    const s = this.sessions.get(runId);
    if (!s) throw new DebugError('not_found', 'Sessione di debug non trovata');
    // Durante l'esecuzione la traccia cresce: si legge dal contesto.
    if (s.ctx && s.dto.status === 'running') s.dto.trace = [...s.ctx.trace];
    return this.copy(s);
  }

  list(): DebugSessionDto[] {
    return [...this.sessions.keys()].map((id) => this.state(id));
  }

  private copy(s: Session): DebugSessionDto {
    return { ...s.dto, breakpoints: [...s.dto.breakpoints], args: { ...s.dto.args }, trace: [...s.dto.trace] };
  }

  /** Arresto del server: le sessioni in pausa vengono sbloccate e annullate. */
  stopAll(): void {
    for (const s of this.sessions.values()) {
      if (s.dto.status === 'paused' || s.dto.status === 'running') {
        this.engine.cancel(s.dto.runId);
        this.wake(s);
      }
    }
  }
}
