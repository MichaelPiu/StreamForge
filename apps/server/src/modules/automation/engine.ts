import { TRIGGER_CATALOG, type ActionDef, type ActionRunDto, type StreamEvent, type SubActionNode, type TriggerDef } from '@streamforge/shared';
import type { Logger } from '../../core/logger.ts';
import type { EventBus, EventInput } from '../../core/events/bus.ts';
import type { AutomationStore } from './store.ts';
import { QueueManager, type Backlog, type Lane } from '../../core/queue.ts';
import { compare, getPath, stringify, substitute, type Args } from './vars.ts';

/**
 * Motore di automazione (Trigger Registry → Queue Manager → Action Executor).
 *
 * - Ogni evento dell'Event Bus arriva qui tramite un sottoscrittore durevole: i trigger che
 *   corrispondono creano un'esecuzione persistente (deduplicata per evento+trigger).
 * - Le code eseguono le azioni: bloccanti (una alla volta) o parallele (fino a 16), con pausa;
 *   le azioni "Always Run" passano anche con la coda in pausa.
 * - Le sub-action sono risolte dal Sub-Action Registry: i moduli (overlay, effetti, integrazioni)
 *   registrano le proprie, il core registra logica, variabili, contatori, file, rete.
 * - Protezioni: profondità di "Esegui azione" (8), catena di esecuzioni accodate (16),
 *   10 000 passi per esecuzione, 1000 iterazioni per ciclo, timeout per azione.
 * - Errori: retry con backoff (maxAttempts), onError=continue per proseguire, cronologia completa.
 */

export type Flow = 'break' | 'loop_break' | 'loop_continue' | void;

export interface RunCtx {
  runId: string;
  action: ActionDef;
  args: Args;
  depth: number;
  steps: number;
  log: string[];
  signal: AbortSignal;
  /** Sostituisce %variabili%, ~globali~ e $funzioni$. */
  sub(v: unknown): string;
  num(v: unknown, def?: number): number;
  bool(v: unknown): boolean;
  exec(nodes: SubActionNode[] | undefined): Promise<Flow>;
  engine: AutomationEngine;
}

export type SubActionHandler = (ctx: RunCtx, params: Record<string, unknown>, node: SubActionNode) => Promise<Flow> | Flow;

export class BreakSignal extends Error {}

const MAX_STEPS = 10_000;
const MAX_DEPTH = 8;
const MAX_CHAIN = 16;
const PARALLEL_LIMIT = 16;
const HISTORY_MS = 7 * 86_400_000;
/** Backpressure: oltre questo numero di esecuzioni in attesa in una coda, le nuove vengono registrate come fallite (mai perse in silenzio). */
export const MAX_QUEUED_PER_QUEUE = 10_000;

export function eventArgs(e: StreamEvent): Record<string, unknown> {
  const a: Record<string, unknown> = {
    eventId: e.id,
    eventType: e.type,
    eventSource: e.platform,
    platform: e.platform,
    isTest: e.test,
    occurredAt: e.occurredAt,
    user: e.user?.displayName ?? '',
    userName: e.user?.displayName ?? '',
    userLogin: e.user?.login ?? '',
    userId: e.user?.id ?? '',
    message: e.message ?? '',
    rawInput: e.message ?? '',
    amount: e.amount?.value ?? 0,
    currency: e.amount?.currency ?? '',
    data: e.data,
  };
  for (const [k, v] of Object.entries(e.data)) {
    if (a[k] === undefined && (v === null || ['string', 'number', 'boolean'].includes(typeof v))) a[k] = v;
  }
  // Eventi derivati (comandi): la piattaforma utile per rispondere è quella del messaggio originale.
  if (typeof e.data.sourcePlatform === 'string') a.platform = e.data.sourcePlatform;
  if (Array.isArray(e.data.roles)) a.roles = e.data.roles;
  return a;
}

function triggerMatches(t: TriggerDef, e: StreamEvent): boolean {
  const c = t.criteria;
  const str = (k: string) => (typeof c[k] === 'string' ? (c[k] as string).trim() : '');
  const num = (k: string) => (typeof c[k] === 'number' && Number.isFinite(c[k]) ? (c[k] as number) : null);
  const platform = str('platform');
  if (platform && platform !== '*' && platform !== e.platform) return false;
  const user = str('user').toLowerCase();
  if (user && e.user?.login.toLowerCase() !== user) return false;
  const amount = e.amount?.value ?? Number(e.data.amount ?? 0);
  const min = num('minAmount');
  const max = num('maxAmount');
  if (min !== null && amount < min) return false;
  if (max !== null && amount > max) return false;
  const contains = str('contains').toLowerCase();
  if (contains && !(e.message ?? '').toLowerCase().includes(contains)) return false;
  if (c.firstWords === true && e.data.firstWords !== true) return false;
  const eq = (k: string, field: string) => {
    const v = str(k);
    return !v || String(e.data[field] ?? '').toLowerCase() === v.toLowerCase();
  };
  if (!eq('rewardId', 'rewardId') || !eq('rewardTitle', 'rewardTitle') || !eq('tier', 'tier') || !eq('commandId', 'commandId') || !eq('timerId', 'timerId') || !eq('scheduleId', 'scheduleId')) return false;
  if (!eq('scene', 'scene') || !eq('state', 'state') || !eq('effectId', 'effectId') || !eq('hookId', 'hookId') || !eq('group', 'group') || !eq('path', 'path')) return false;
  if (t.type === 'global_changed' && !eq('name', 'name')) return false;
  if (t.type === 'event.custom' && !eq('name', 'name')) return false;
  const minMonths = num('minMonths');
  if (minMonths !== null && Number(e.data.months ?? 0) < minMonths) return false;
  const minCount = num('minCount');
  if (minCount !== null && Number(e.data.count ?? 1) < minCount) return false;
  const minViewers = num('minViewers');
  if (minViewers !== null && Number(e.data.viewers ?? 0) < minViewers) return false;
  if (t.type === 'bridge.midi') {
    const cmd = num('command');
    const d1 = num('data1');
    if (cmd !== null && Number(e.data.command) !== cmd) return false;
    if (d1 !== null && Number(e.data.data1) !== d1) return false;
  }
  if (t.type === 'bridge.voice') {
    const phrase = str('phrase').toLowerCase();
    const said = String(e.data.phrase ?? '').toLowerCase().trim();
    const loc = str('location') || 'exact';
    if (!phrase || !(loc === 'exact' ? said === phrase : loc === 'start' ? said.startsWith(phrase) : said.includes(phrase))) return false;
  }
  if (t.type === 'bridge.hotkey' && str('key').toLowerCase() !== String(e.data.key ?? '').toLowerCase()) return false;
  if (t.type === 'bridge.gamepad' && num('button') !== null && Number(e.data.button) !== num('button')) return false;
  return true;
}

/** Tipi di trigger che possono corrispondere a un evento (prima dei criteri). */
export function triggerTypesFor(e: StreamEvent): string[] {
  return TRIGGER_CATALOG.filter((d) => d.match && (d.match.platform === '*' ? !['system', 'obs', 'bridge', 'webhook'].includes(e.platform) || (e.platform === 'system' && e.test) : d.match.platform === e.platform) && (d.match.type === '*' || d.match.type === e.type)).map((d) => d.type);
}

export interface EngineOptions {
  store: AutomationStore;
  bus: EventBus;
  log: Logger;
  onRun?: (run: ActionRunDto) => void;
  /** Queue Manager comune: ogni coda delle azioni è una sua lane. */
  queues?: QueueManager;
  /** Backpressure per coda (predefinito MAX_QUEUED_PER_QUEUE). */
  maxQueued?: number;
}

type RunRow = { id: string; action_id: string; args: string; attempt: number; source: string };

export class AutomationEngine {
  readonly store: AutomationStore;
  readonly bus: EventBus;
  readonly log: Logger;
  private readonly handlers = new Map<string, SubActionHandler>();
  private readonly lanes = new Map<string, Lane<RunRow>>();
  private readonly queueDefs = new Map<string, { blocking: boolean; paused: boolean }>();
  readonly queueManager: QueueManager;
  /** Modificabile (test, o un'impostazione futura). */
  maxQueued: number;
  private readonly rejectLog = new Map<string, { at: number; since: number }>();
  private readonly tempGlobals = new Map<string, unknown>();
  private readonly controllers = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private pumping = false;
  private inflight = new Set<Promise<void>>();
  onRun: ((run: ActionRunDto) => void) | null;
  /** Chiamata quando una sub-action modifica i timer (lo scheduler li riprogramma). */
  onTimersChanged: (() => void) | null = null;

  constructor(o: EngineOptions) {
    this.store = o.store;
    this.bus = o.bus;
    this.log = o.log.child({ module: 'automation' });
    this.onRun = o.onRun ?? null;
    this.queueManager = o.queues ?? new QueueManager();
    this.maxQueued = o.maxQueued ?? MAX_QUEUED_PER_QUEUE;
  }

  // --- Registro sub-action ------------------------------------------------
  register(type: string, h: SubActionHandler): void {
    if (this.handlers.has(type)) throw new Error(`Sub-action già registrata: ${type}`);
    this.handlers.set(type, h);
  }
  has(type: string): boolean {
    return this.handlers.has(type);
  }
  registeredTypes(): string[] {
    return [...this.handlers.keys()].sort();
  }
  private readonly unavailable: { prefix: string; reason: string }[] = [];
  /** Sub-action di un modulo disattivato: restano nelle azioni salvate e falliscono con un messaggio chiaro. */
  markUnavailable(prefix: string, reason: string): void {
    this.unavailable.push({ prefix, reason });
  }

  // --- Globali (persistenti nel DB, temporanee in memoria) -----------------
  getGlobal(name: string): unknown {
    return this.tempGlobals.has(name) ? this.tempGlobals.get(name) : this.store.getGlobal(name);
  }
  setGlobal(name: string, value: unknown, persisted: boolean): void {
    if (persisted) {
      this.tempGlobals.delete(name);
      this.store.setGlobal(name, value);
    } else this.tempGlobals.set(name, value);
    this.publish({ platform: 'system', type: 'global_changed', data: { name, value: stringify(value), persisted } });
  }
  deleteGlobal(name: string): boolean {
    const a = this.tempGlobals.delete(name);
    const b = this.store.deleteGlobal(name);
    return a || b;
  }
  tempGlobalList(): { name: string; value: unknown }[] {
    return [...this.tempGlobals].map(([name, value]) => ({ name, value }));
  }
  clearTempGlobals(): void {
    this.tempGlobals.clear();
  }

  publish(e: EventInput): void {
    try {
      this.bus.publish(e);
    } catch (err) {
      this.log.warn({ err }, 'Evento interno rifiutato');
    }
  }

  // --- Trigger ------------------------------------------------------------
  /** Gestore del sottoscrittore durevole: idempotente (esecuzioni deduplicate per evento+trigger). */
  handleEvent(ev: StreamEvent, extra: Record<string, unknown> = {}): number {
    const e = Object.keys(extra).length ? { ...ev, data: { ...ev.data, ...extra } } : ev;
    const types = triggerTypesFor(e);
    if (!types.length) return 0;
    let created = 0;
    for (const t of this.store.triggersOfTypes(types)) {
      if (!triggerMatches(t, e)) continue;
      const a = this.store.action(t.actionId);
      if (!a || !a.enabled) continue;
      const id = this.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source: `event:${e.id}:${t.id}`, args: { ...eventArgs(e), triggerId: t.id, triggerType: t.type } });
      if (id) created++;
    }
    if (created) this.pump();
    return created;
  }

  /** Esecuzione manuale o da API (Do Action). */
  enqueue(actionId: string, args: Record<string, unknown>, source: string): string | null {
    const a = this.store.action(actionId);
    if (!a) return null;
    const id = this.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source, args });
    this.pump();
    return id;
  }

  /** Crea un'esecuzione in coda con backpressure: coda piena → esecuzione registrata come fallita. */
  private createRun(r: { actionId: string; actionName: string; queueId: string; source: string; args: Record<string, unknown> }): string | null {
    if (this.store.pendingCount(r.queueId) >= this.maxQueued) {
      const id = this.store.createRun({ ...r, status: 'failed' });
      if (id) {
        this.store.finishRun(id, 'failed', { error: `Coda piena (${this.maxQueued} esecuzioni in attesa): esecuzione non accodata`, steps: 0, log: [] });
        // Contatore sempre presente (la lane si crea se serve) e log limitato: una riga subito,
        // poi al massimo una al minuto per coda con il numero di rifiuti nel frattempo.
        this.laneFor(r.queueId).counters.rejected++;
        const now = Date.now();
        const w = this.rejectLog.get(r.queueId) ?? { at: 0, since: 0 };
        w.since++;
        if (now - w.at >= 60_000) {
          this.log.warn({ queue: r.queueId, action: r.actionName, limit: this.maxQueued, rejected: w.since }, 'Coda delle azioni piena: esecuzioni rifiutate e registrate come fallite');
          w.at = now;
          w.since = 0;
        }
        this.rejectLog.set(r.queueId, w);
      }
      return id;
    }
    return this.store.createRun(r);
  }

  // --- Queue manager ------------------------------------------------------
  start(): void {
    this.running = true;
    for (const r of this.store.recoverInterrupted()) {
      const a = this.store.action(r.action_id);
      // Un'azione interrotta a metà viene ripetuta solo se prevede nuovi tentativi (azioni idempotenti).
      if (a && r.attempt < a.maxAttempts) {
        this.store.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source: `retry:${r.id}`, args: JSON.parse(r.args) as Record<string, unknown>, attempt: r.attempt + 1 });
      }
    }
    this.store.pruneRuns(HISTORY_MS);
    this.pump();
  }

  async stop(graceMs = 5000): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    for (const id of this.lanes.keys()) this.queueManager.remove(`automation:${id}`);
    this.lanes.clear();
    for (const c of this.controllers.values()) c.abort(new Error('Arresto del server'));
    if (this.inflight.size) await Promise.race([Promise.allSettled([...this.inflight]), new Promise((r) => setTimeout(r, graceMs).unref())]);
  }

  /** Lane del Queue Manager per una coda: le esecuzioni in attesa restano in SQLite (backlog persistente). */
  private laneFor(queueId: string): Lane<RunRow> {
    let l = this.lanes.get(queueId);
    if (l) return l;
    let cached: RunRow | undefined;
    const compute = (): RunRow | undefined => {
      const q = this.queueDefs.get(queueId);
      const t = Date.now();
      if (!q) return undefined;
      if (!q.paused) return this.store.nextQueued(queueId, t);
      // In pausa partono solo le azioni "Always Run".
      const always = this.store.actions().filter((a) => a.alwaysRun && a.queueId === queueId).map((a) => a.id);
      return this.store.queuedAlwaysRun(queueId, t, always);
    };
    const backlog: Backlog<RunRow> = {
      size: () => this.store.pendingCount(queueId),
      peek: () => (cached ??= compute()),
      take: () => {
        const row = cached ?? compute();
        cached = undefined;
        if (row) this.store.markRunning(row.id);
        return row;
      },
    };
    l = this.queueManager.lane<RunRow>(`automation:${queueId}`, {
      backlog,
      trackDepth: false,
      capacity: () => (this.queueDefs.get(queueId)?.blocking ? 1 : PARALLEL_LIMIT),
      start: (row, done) => {
        const p = this.execute(row.id, row.action_id, JSON.parse(row.args) as Record<string, unknown>, row.attempt).finally(() => {
          this.inflight.delete(p);
          done();
          // Anche le esecuzioni ritardate (retry, not_before) vanno ripianificate.
          setImmediate(() => this.pump());
        });
        this.inflight.add(p);
      },
    });
    this.lanes.set(queueId, l);
    return l;
  }

  pump(): void {
    if (!this.running || this.pumping) return;
    this.pumping = true;
    try {
      const defs = this.store.queues();
      this.queueDefs.clear();
      for (const q of defs) this.queueDefs.set(q.id, { blocking: q.blocking, paused: q.paused });
      for (const [id] of this.lanes) if (!this.queueDefs.has(id)) {
        this.queueManager.remove(`automation:${id}`);
        this.lanes.delete(id);
      }
      for (const q of defs) {
        if (!this.running) break;
        this.laneFor(q.id).pump();
      }
      this.schedule();
    } catch (e) {
      this.log.error({ err: e }, 'Queue manager: errore');
    } finally {
      this.pumping = false;
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    const next = this.store.nextDue();
    if (next === null) return;
    const delay = Math.max(50, Math.min(next - Date.now(), 60_000));
    this.timer = setTimeout(() => this.pump(), delay);
    this.timer.unref();
  }

  cancel(runId: string): boolean {
    const c = this.controllers.get(runId);
    if (c) {
      c.abort(new Error('Annullata dall’utente'));
      return true;
    }
    const r = this.store.run(runId);
    if (r?.status === 'queued') {
      this.store.finishRun(runId, 'cancelled', { steps: 0, log: [] });
      return true;
    }
    return false;
  }

  // --- Executor -------------------------------------------------------------
  private async execute(runId: string, actionId: string, rawArgs: Record<string, unknown>, attempt: number): Promise<void> {
    const action = this.store.action(actionId);
    if (!action) {
      this.store.finishRun(runId, 'failed', { error: 'Azione eliminata', steps: 0, log: [] });
      return;
    }
    const ctl = new AbortController();
    this.controllers.set(runId, ctl);
    const timeout = setTimeout(() => ctl.abort(new Error(`Timeout dopo ${action.timeoutMs} ms`)), Math.max(1000, action.timeoutMs));
    const args: Args = new Map(Object.entries(rawArgs));
    args.set('actionId', action.id);
    args.set('actionName', action.name);
    args.set('runId', runId);
    args.set('attempt', attempt);
    const ctx = this.makeCtx(runId, action, args, 0, ctl.signal);
    let status: 'done' | 'failed' | 'cancelled' = 'done';
    let error: string | null = null;
    try {
      await this.runTopLevel(ctx);
    } catch (e) {
      if (!(e instanceof BreakSignal)) {
        error = e instanceof Error ? e.message : String(e);
        status = ctl.signal.aborted && /Annullata/.test(error) ? 'cancelled' : 'failed';
      }
    } finally {
      clearTimeout(timeout);
      this.controllers.delete(runId);
    }
    const plainArgs: Record<string, unknown> = {};
    for (const [k, v] of args) if (k !== 'data' || typeof v !== 'object') plainArgs[k] = v;
    this.store.finishRun(runId, status, { error, steps: ctx.steps, log: ctx.log, args: plainArgs });
    if (status === 'failed') {
      this.log.warn({ action: action.name, runId, attempt, error }, 'Azione fallita');
      if (attempt < action.maxAttempts) {
        const delay = Math.min(action.retryDelayMs * 2 ** (attempt - 1), 300_000);
        this.store.createRun({ actionId: action.id, actionName: action.name, queueId: action.queueId, source: `retry:${runId}`, args: rawArgs, attempt: attempt + 1, notBefore: Date.now() + delay });
      }
    }
    const dto = this.store.run(runId);
    if (dto) this.onRun?.(dto);
  }

  /** Esegue un'azione "in linea" (Esegui azione con attesa): stessi argomenti, stessa esecuzione. */
  async runInline(parent: RunCtx, actionId: string): Promise<void> {
    if (parent.depth + 1 > MAX_DEPTH) throw new Error(`Esegui azione: profondità massima (${MAX_DEPTH}) superata, possibile ricorsione`);
    const a = this.store.action(actionId) ?? this.store.actionByName(actionId);
    if (!a) throw new Error(`Azione non trovata: ${actionId}`);
    if (!a.enabled) return;
    const ctx = this.makeCtx(parent.runId, a, parent.args, parent.depth + 1, parent.signal, parent);
    try {
      await this.runTopLevel(ctx);
    } catch (e) {
      if (!(e instanceof BreakSignal)) throw e;
    } finally {
      parent.steps = ctx.steps;
    }
  }

  /** Accoda un'altra azione (Esegui azione senza attesa), con protezione dalle catene infinite. */
  enqueueChained(parent: RunCtx, actionId: string): void {
    const chain = Number(parent.args.get('__chain') ?? 0) + 1;
    if (chain > MAX_CHAIN) throw new Error(`Catena di azioni troppo lunga (${MAX_CHAIN}): possibile ricorsione`);
    const a = this.store.action(actionId) ?? this.store.actionByName(actionId);
    if (!a) throw new Error(`Azione non trovata: ${actionId}`);
    const args: Record<string, unknown> = {};
    for (const [k, v] of parent.args) args[k] = v;
    args.__chain = chain;
    this.store.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source: `action:${parent.runId}`, args });
    setImmediate(() => this.pump());
  }

  private makeCtx(runId: string, action: ActionDef, args: Args, depth: number, signal: AbortSignal, parent?: RunCtx): RunCtx {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- le funzioni del contesto restano legate al motore
    const engine = this;
    const ctx: RunCtx = {
      runId,
      action,
      args,
      depth,
      steps: parent?.steps ?? 0,
      log: parent?.log ?? [],
      signal,
      engine,
      sub: (v) => substitute(typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v), args, (n) => engine.getGlobal(n)),
      num: (v, def = 0) => {
        const n = Number(ctx.sub(v));
        return Number.isFinite(n) ? n : def;
      },
      bool: (v) => (typeof v === 'boolean' ? v : ['true', '1', 'yes', 'sì', 'si'].includes(ctx.sub(v).trim().toLowerCase())),
      exec: (nodes) => engine.execList(ctx, nodes ?? []),
    };
    return ctx;
  }

  private async runTopLevel(ctx: RunCtx): Promise<void> {
    const list = ctx.action.subActions.filter((n) => n.enabled);
    if (ctx.action.random) {
      const pick = weightedPick(list);
      if (pick) await this.execNode(ctx, pick);
      return;
    }
    if (ctx.action.concurrent) {
      await Promise.all(list.map((n) => this.execNode(ctx, n)));
      return;
    }
    await this.execList(ctx, list);
  }

  async execList(ctx: RunCtx, nodes: SubActionNode[]): Promise<Flow> {
    for (const n of nodes) {
      if (!n.enabled) continue;
      const flow = await this.execNode(ctx, n);
      if (flow === 'loop_break' || flow === 'loop_continue') return flow;
      if (flow === 'break') throw new BreakSignal();
    }
  }

  async execNode(ctx: RunCtx, node: SubActionNode): Promise<Flow> {
    if (ctx.signal.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('Esecuzione annullata');
    if (++ctx.steps > MAX_STEPS) throw new Error(`Limite di ${MAX_STEPS} passi superato`);
    const h = this.handlers.get(node.type);
    if (!h) {
      const off = this.unavailable.find((u) => node.type.startsWith(u.prefix));
      throw new Error(off ? `${off.reason} (sub-action ${node.type})` : `Sub-action sconosciuta o integrazione non disponibile: ${node.type}`);
    }
    try {
      return await h(ctx, node.params ?? {}, node);
    } catch (e) {
      if (e instanceof BreakSignal) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      ctx.log.push(`✗ ${node.type}: ${msg}`);
      if (ctx.action.onError === 'continue' && !ctx.signal.aborted) return;
      throw e;
    }
  }

  // --- Condizioni --------------------------------------------------------
  evalCondition(ctx: RunCtx, p: Record<string, unknown>): boolean {
    const leftRaw = typeof p.left === 'string' ? p.left : '';
    const left = ctx.sub(leftRaw);
    const right = ctx.sub(p.right);
    const roles = (getPath(ctx.args, 'roles') as string[] | undefined) ?? [];
    return compare(left, String(p.op ?? 'eq'), right, p.ignoreCase !== false, {
      inGroup: (g, u) => this.store.inGroup(g, u),
      hasRole: (r) => Array.isArray(roles) && roles.map(String).includes(r.toLowerCase()),
    }, leftRaw);
  }
}

export function weightedPick<T extends { weight?: number }>(list: T[]): T | undefined {
  const total = list.reduce((s, n) => s + Math.max(0, n.weight ?? 1), 0);
  if (total <= 0) return list[0];
  let r = Math.random() * total;
  for (const n of list) {
    r -= Math.max(0, n.weight ?? 1);
    if (r < 0) return n;
  }
  return list[list.length - 1];
}
