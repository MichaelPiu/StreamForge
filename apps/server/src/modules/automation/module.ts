import { Type } from 'typebox';
import {
  type ActionDef,
  type AutomationBundle,
  type CommandDef,
  type SubActionNode,
  type StreamEvent,
  type TriggerDef,
  AUTOMATION_TEMPLATES,
  TWITCH_ONLY_IN_V020,
  automationRequires,
  automationV020Report,
  toV020Bundle,
} from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { ulid } from '../../core/ids.ts';
import { deliveryRef, holdRun, isHeld } from '../../core/restore-holds.ts';
import { holdsOf } from '../../core/restore-recovery.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from './store.ts';
import { LEDGER_QUERY_SCHEMA, ledgerHistory, type LedgerQuery } from './ledger.ts';
import { AUTOMATION_SUBSCRIBER, AutomationEngine, MAX_CHAT_CHAIN, RunReplayError } from './engine.ts';
import { readOrigin, withOrigin, type StreamForgeOrigin } from '../../core/origin.ts';
import { AutomationDebugger, DebugError } from './debugger.ts';
import { filesDirOf, registerCoreSubActions } from './core-subactions.ts';
import { registerScriptSubAction } from './script.ts';
import { SandboxHost } from '../../core/sandbox/host.ts';
import { decide, matchCommand, userRoles } from './commands.ts';
import { Scheduler } from './scheduler.ts';
import { cleanAction, cleanCommand, cleanSchedule, cleanTimer, cleanTrigger, setKnownTypes, typesIn } from './validate.ts';
import { substitute } from './vars.ts';

export { AUTOMATION_SUBSCRIBER };

interface ExportRequest {
  actionIds?: string[];
  commandIds?: string[];
  name?: string;
  author?: string;
  description?: string;
}

export interface AutomationModule extends AppModule {
  store: AutomationStore;
  engine: AutomationEngine;
  scheduler: Scheduler;
  debug: AutomationDebugger;
  /** Sandbox degli script (processo separato, avviato al primo script). */
  sandbox: SandboxHost;
  /** Collegato dal modulo API esterna: invia un evento ai client WebSocket API. */
  setWsBroadcast(fn: (name: string, data: unknown) => void): void;
  /** Azioni gestite da un altro modulo (wrapper dei Channel Points): un file importato non le sostituisce e non le ricrea. */
  setManagedActions(fn: (actionId: string) => boolean): void;
}

export function automationModule(ctx: AppContext): AutomationModule {
  const store = new AutomationStore(ctx.db);
  const engine = new AutomationEngine({
    store,
    bus: ctx.bus,
    log: ctx.log,
    queues: ctx.queues,
    tasks: ctx.scheduler,
    runHeld: (id) => isHeld(ctx.db, 'run', id),
    holdRun: (h, durable) => holdRun(ctx.db, h, durable),
    releasedRestores: (id) => holdsOf(ctx.db, 'run', id).filter((h) => h.releasedAt !== null).map((h) => h.restoreId),
    deliveryRestores: (id) => holdsOf(ctx.db, 'delivery', deliveryRef(id, AUTOMATION_SUBSCRIBER)).map((h) => h.restoreId),
    onRun: (run) => ctx.adminHub.broadcast({ type: 'action_run', run: { ...run, args: undefined, log: undefined, trace: undefined } }),
    // Protezione dai cicli (SR-02): blocchi e sospensioni nell'audit log, sospensioni anche in dashboard.
    audit: (e) => ctx.audit.record({ actorType: 'system', action: e.action, target: e.target, details: e.details }),
    onSuspend: (id) => ctx.adminHub.broadcast({ type: 'automation_loop', actionId: id, actionName: store.action(id)?.name ?? id }),
  });
  setKnownTypes({ sub: (t) => engine.isKnownSubAction(t), trigger: (t) => engine.isKnownTrigger(t) });
  const debug = new AutomationDebugger(engine, ctx.scheduler, (session) => ctx.adminHub.broadcast({ type: 'automation_debug', session }));
  let managedAction: (actionId: string) => boolean = () => false;
  let wsBroadcast: (name: string, data: unknown) => void = () => {};
  let sessionStart = Date.now();
  const bootId = ulid();

  const scheduler = new Scheduler({
    timers: () => store.restrictedTimers(),
    schedules: () => store.schedules(),
    fire: (kind, id, name, at, restored) => engine.publishScheduled({ platform: 'system', type: kind, sourceId: `${kind}:${id}:${at}`, data: kind === 'timer' ? { timerId: id, timerName: name } : { scheduleId: id, scheduleName: name } }, restored),
    disableTimer: (id) => {
      const t = store.timers().find((x) => x.id === id);
      if (t) store.saveTimer({ ...t, enabled: false });
    },
    log: ctx.log,
    tasks: ctx.scheduler,
  });
  engine.onTimersChanged = () => scheduler.reload();

  registerCoreSubActions(engine, {
    filesDir: filesDirOf(ctx.config.dataDir),
    allowPrivateNetwork: () => store.getGlobal('__settings.allowPrivateNetwork') === true,
    broadcastWs: (name, data) => wsBroadcast(name, data),
    outbound: ctx.outbound,
  });
  const sandbox = new SandboxHost({ log: ctx.log, memoryMb: ctx.config.scriptMemoryMb });
  registerScriptSubAction(engine, sandbox);

  /** Risposta in chat sulla piattaforma d'origine, se l'integrazione è collegata. */
  const reply = async (platform: string, message: string, replyTo: string | null, origin: StreamForgeOrigin) => {
    if (!message.trim() || !['twitch', 'youtube', 'kick'].includes(platform)) return;
    try {
      // La risposta porta l'origine del comando: la sua eco in chat è riconosciuta come messaggio proprio.
      await withOrigin(origin, () => ctx.integrations.invoke(platform, 'chat.send', { message, replyTo }));
    } catch (e) {
      ctx.log.warn({ err: e, platform }, 'Risposta del comando non inviata');
    }
  };

  /** Comando non eseguito dalla protezione dai cicli: log e audit al massimo ogni 10 minuti per comando. */
  const cmdBlocks = new Map<string, { at: number; suppressed: number }>();
  const commandLoopBlocked = (c: CommandDef, o: StreamForgeOrigin) => {
    const reason = o.commandId === c.id ? 'self_trigger' : 'chat_chain_limit';
    const now = Date.now();
    const w = cmdBlocks.get(c.id);
    if (w && now - w.at < 10 * 60_000) {
      w.suppressed++;
      return;
    }
    cmdBlocks.set(c.id, { at: now, suppressed: 0 });
    const details = { reason, command: c.name, chain: o.chain + 1, originSource: o.source, suppressedSinceLast: w?.suppressed ?? 0 };
    ctx.log.warn({ commandId: c.id, ...details }, 'Comando bloccato dalla protezione dai cicli');
    ctx.audit.record({ actorType: 'system', action: 'automation.loop_blocked', target: `command:${c.id}`, details });
  };

  const processChat = (e: StreamEvent): Record<string, unknown> => {
    const login = e.user?.login.toLowerCase() ?? '';
    const extra: Record<string, unknown> = {};
    if (login && !e.test) extra.firstWords = store.seenChatter(`${e.platform}:${login}`, e.user?.displayName ?? login, e.platform, sessionStart);
    if (!e.test || e.data.simulateChat === true) scheduler.chatLine();
    const text = e.message ?? '';
    if (!text) return extra;
    // Utenti bloccati dalla Moderazione (blacklist): nessun comando.
    if (login && ctx.chatPolicy?.blocksCommands(e.platform, login)) return extra;
    // Messaggio inviato da StreamForge (eco riconosciuta): i comandi lo ignorano salvo «ignoreBot» disattivato,
    // e mai il comando che l'ha prodotto. Oltre MAX_CHAT_CHAIN la catena si ferma.
    const origin = readOrigin(e.data);
    const own = origin !== null || e.data.isBot === true;
    for (const c of store.commands()) {
      if (!c.enabled) continue;
      if (c.platforms.length && !c.platforms.includes(e.platform)) continue;
      if (c.ignoreBot && own) continue;
      if (origin && (origin.commandId === c.id || origin.chain + 1 > MAX_CHAT_CHAIN)) {
        commandLoopBlocked(c, origin);
        continue;
      }
      const m = matchCommand(c, text);
      if (!m) continue;
      const d = decide(store, c, m, e, sessionStart);
      const base = {
        commandId: c.id,
        command: c.name,
        alias: m.alias,
        rawInput: m.rawInput,
        inputCount: m.inputs.length,
        targetUser: (m.inputs[0] ?? '').replace(/^@/, ''),
        sourcePlatform: e.platform,
        sourceEventId: e.id,
        messageId: typeof e.data.messageId === 'string' ? e.data.messageId : null,
        roles: userRoles(e),
        ...Object.fromEntries(m.inputs.slice(0, 20).map((v, i) => [`input${i}`, v])),
        ...m.groups,
      };
      // L'evento del comando eredita l'origine del messaggio (stessa catena); la risposta del comando è un passaggio in più.
      // `runId`: l'esecuzione che ha scritto il comando, se c'è. Serve a ereditarne la restrizione di ripristino (E4-21), non dà identità.
      const replyOrigin: StreamForgeOrigin = { kind: 'streamforge', source: 'command', commandId: c.id, chain: origin ? origin.chain + 1 : 0, root: origin?.root ?? `command:${e.id}`, ...(origin?.runId ? { runId: origin.runId } : {}) };
      if (d.ok) {
        engine.publish({ platform: 'system', type: 'command', sourceId: `cmd:${e.id}:${c.id}`, user: e.user, message: m.rawInput || null, test: e.test, data: { ...base, role: d.role } }, origin);
        if (c.reply) {
          const args = new Map<string, unknown>(Object.entries({ ...base, user: e.user?.displayName ?? '', userLogin: login }));
          void reply(e.platform, substitute(c.reply, args, (n) => engine.getGlobal(n)), base.messageId, replyOrigin);
        }
      } else {
        engine.publish({ platform: 'system', type: 'command_cooldown', sourceId: `cmdcd:${e.id}:${c.id}`, user: e.user, test: e.test, data: { ...base, reason: d.reason, remaining: d.remainingSec ?? 0 } }, origin);
        if (c.cooldownReply && d.reason !== 'permission') {
          const args = new Map<string, unknown>(Object.entries({ ...base, user: e.user?.displayName ?? '', reason: d.reason, remaining: d.remainingSec ?? 0 }));
          void reply(e.platform, substitute(c.cooldownReply, args, (n) => engine.getGlobal(n)), base.messageId, replyOrigin);
        }
      }
    }
    return extra;
  };

  /**
   * Importa un bundle (file, template). In "copia" ogni elemento riceve un id nuovo e i
   * riferimenti interni (trigger → comandi/timer, Esegui azione/Chiama macro → azioni) seguono.
   *
   * `fromFile` (R1): un file con `version: 1` può venire dalla 0.2.0, dove Timeout, Ban ed Elimina
   * messaggio andavano sempre a Twitch. Se il nodo non indica la piattaforma, la si fissa su Twitch:
   * senza, la 0.3.0 userebbe quella dell'evento (anche YouTube) e il comportamento cambierebbe.
   * Una piattaforma indicata esplicitamente resta com'è. I template non passano di qui.
   */
  const importBundle = (raw: unknown, mode: 'merge' | 'copy', author: string | null, reason: string, fromFile = false) => {
    const b = raw as Partial<AutomationBundle>;
    if (!b || b.format !== 'streamforge.automation' || (b.version !== 1 && b.version !== 2)) throw new HttpError(400, 'invalid_input', 'Non è un file di automazioni StreamForge (formato o versione non riconosciuti)');
    const pinTwitch = fromFile && b.version === 1;
    const lists = ['actions', 'triggers', 'queues', 'commands', 'timers', 'schedules'] as const;
    for (const k of lists) if (b[k] !== undefined && !Array.isArray(b[k])) throw new HttpError(400, 'invalid_input', `Sezione ${k} non valida`);
    if ((b.actions?.length ?? 0) > 1000 || (b.triggers?.length ?? 0) > 5000) throw new HttpError(400, 'invalid_input', 'Bundle troppo grande');
    // Due timer con lo stesso id: il secondo sovrascriverebbe il primo, e «spento poi acceso» aprirebbe un ciclo nuovo. Prima di ogni scrittura.
    if (new Set((b.timers ?? []).map((t) => String(t?.id))).size !== (b.timers?.length ?? 0)) throw new HttpError(400, 'invalid_input', 'Il file contiene più timer con lo stesso id');
    // In "copia" ogni elemento riceve un nuovo id (nessuna sovrascrittura); in "unisci" gli id esistenti vengono aggiornati.
    const remap = new Map<string, string>();
    const newId = (old: string) => {
      if (mode === 'merge') return old;
      if (!remap.has(old)) remap.set(old, ulid());
      return remap.get(old)!;
    };
    const result: { actions: number; triggers: number; queues: number; commands: number; timers: number; schedules: number; timersLeftOff?: number; pinnedToTwitch?: number; scriptsDisabled?: string[]; managedSkipped?: string[] } = { actions: 0, triggers: 0, queues: 0, commands: 0, timers: 0, schedules: 0, ...(pinTwitch ? { pinnedToTwitch: 0 } : {}) };
    const hasScript = (nodes: SubActionNode[] | undefined): boolean => (nodes ?? []).some((nd) => nd.type === 'core.script' || hasScript(nd.children) || hasScript(nd.elseChildren));
    const actionIds: string[] = [];
    ctx.db.transaction(() => {
      for (const q of b.queues ?? []) {
        const id = typeof q.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(q.id) ? q.id : 'imported';
        if (!store.queue(id)) {
          store.saveQueue({ id, name: String(q.name ?? id).slice(0, 60), blocking: q.blocking === true, paused: false });
          result.queues++;
        }
      }
      const qids = store.queues().map((q) => q.id);
      for (const a of b.actions ?? []) {
        const clean = cleanAction({ ...a, id: newId(String(a.id)) }, qids);
        // Il wrapper di un collegamento si sostituisce solo con «Ripara». Vale anche se è stato eliminato: ricrearlo da un file
        // ridarebbe a un collegamento acceso l'autorità sugli aggiornamenti remoti senza le verifiche dell'attivazione.
        if (managedAction(clean.id)) {
          (result.managedSkipped ??= []).push(clean.name);
          continue;
        }
        if (pinTwitch) {
          const pin = (nodes: SubActionNode[] | undefined) => {
            for (const nd of nodes ?? []) {
              if (TWITCH_ONLY_IN_V020.has(nd.type) && nd.params.platform === undefined) {
                nd.params.platform = 'twitch';
                result.pinnedToTwitch!++;
              }
              pin(nd.children);
              pin(nd.elseChildren);
            }
          };
          pin(clean.subActions);
        }
        // Script da un file: l'azione arriva disattivata. Si attiva solo dopo aver letto il codice
        // (SECURITY_PLAN § 8): un file di terzi non esegue codice al primo evento.
        if (fromFile && clean.enabled && hasScript(clean.subActions)) {
          clean.enabled = false;
          (result.scriptsDisabled ??= []).push(clean.name);
        }
        store.saveAction(clean);
        store.replaceTriggers(clean.id, []);
        actionIds.push(clean.id);
        result.actions++;
      }
      const owners = new Map(store.triggers().map((t) => [t.id, t.actionId]));
      for (const t of b.triggers ?? []) {
        const actionId = mode === 'merge' ? String(t.actionId) : remap.get(String(t.actionId));
        if (!actionId || managedAction(actionId) || !store.action(actionId)) continue;
        const clean = cleanTrigger({ ...t, id: mode === 'merge' ? t.id : ulid() }, actionId);
        // Con l'id di un trigger riservato, il salvataggio lo toglierebbe al suo wrapper.
        const owner = owners.get(clean.id);
        if (owner !== undefined && managedAction(owner)) continue;
        store.saveTrigger(clean);
        result.triggers++;
      }
      for (const c of b.commands ?? []) {
        store.saveCommand(cleanCommand({ ...c, id: newId(String(c.id)) }));
        result.commands++;
      }
      const off = new Set(b.timers?.length ? store.timers().filter((t) => !t.enabled).map((t) => t.id) : []);
      for (const t of b.timers ?? []) {
        const clean = cleanTimer({ ...t, id: newId(String(t.id)) });
        // Un file non decide di riaccendere un timer spento: ne aggiorna la configurazione e lo lascia spento (E4-40).
        if (clean.enabled && off.has(clean.id)) {
          clean.enabled = false;
          result.timersLeftOff = (result.timersLeftOff ?? 0) + 1;
        }
        store.saveTimer(clean);
        result.timers++;
      }
      for (const s of b.schedules ?? []) {
        store.saveSchedule(cleanSchedule({ ...s, id: newId(String(s.id)) }));
        result.schedules++;
      }
    });
    // In copia anche i riferimenti tra azioni (Esegui azione, Chiama macro) seguono i nuovi id.
    if (mode === 'copy') {
      for (const id of actionIds) {
        const a = store.action(id)!;
        let changed = false;
        const fix = (nodes: SubActionNode[]) => {
          for (const nd of nodes) {
            for (const k of ['actionId', 'macroId']) {
              const v = nd.params[k];
              if (typeof v === 'string' && remap.has(v)) {
                nd.params[k] = remap.get(v);
                changed = true;
              }
            }
            if (nd.children) fix(nd.children);
            if (nd.elseChildren) fix(nd.elseChildren);
          }
        };
        fix(a.subActions);
        if (changed) store.saveAction(a);
      }
    }
    for (const id of actionIds) store.saveVersion(id, reason, author);
    // I trigger con riferimenti a comandi/timer copiati seguono i nuovi id.
    if (mode === 'copy') {
      for (const t of store.triggers()) {
        let changed = false;
        const criteria = { ...t.criteria };
        for (const k of ['commandId', 'timerId', 'scheduleId']) {
          const v = criteria[k];
          if (typeof v === 'string' && remap.has(v)) {
            criteria[k] = remap.get(v);
            changed = true;
          }
        }
        if (changed) store.saveTrigger({ ...t, criteria });
      }
    }
    scheduler.reload();
    return { result, actionIds };
  };

  /**
   * Contenuto di un'esportazione. Con `actionIds`, entrano anche le azioni e le macro chiamate (Esegui
   * azione, Chiama macro) e i comandi, timer e pianificazioni usati dai trigger, come per i template:
   * senza, il file avrebbe riferimenti a elementi assenti.
   */
  const buildExport = (b: ExportRequest): AutomationBundle => {
    let actions = store.actions();
    let commands = store.commands().filter((c) => !b.commandIds || b.commandIds.includes(c.id));
    let timers = store.timers();
    let schedules = store.schedules();
    if (b.actionIds) {
      const ids = new Set(b.actionIds.filter((x) => store.action(x)));
      const queue = [...ids];
      while (queue.length) {
        const a = store.action(queue.pop()!)!;
        const visit = (nodes: SubActionNode[]) => {
          for (const nd of nodes) {
            for (const k of ['actionId', 'macroId']) {
              const v = nd.params[k];
              if (typeof v === 'string' && !ids.has(v) && store.action(v)) {
                ids.add(v);
                queue.push(v);
              }
            }
            if (nd.children) visit(nd.children);
            if (nd.elseChildren) visit(nd.elseChildren);
          }
        };
        visit(a.subActions);
      }
      actions = actions.filter((a) => ids.has(a.id));
      const used = (k: string) => new Set(store.triggers().filter((t) => ids.has(t.actionId)).map((t) => t.criteria[k]).filter((x): x is string => typeof x === 'string'));
      const cmd = used('commandId');
      if (b.commandIds) commands = store.commands().filter((c) => b.commandIds!.includes(c.id) || cmd.has(c.id));
      const tim = used('timerId');
      const sch = used('scheduleId');
      timers = timers.filter((t) => tim.has(t.id));
      schedules = schedules.filter((x) => sch.has(x.id));
    }
    const ids = new Set(actions.map((a) => a.id));
    return {
      format: 'streamforge.automation',
      version: 1,
      exportedAt: new Date().toISOString(),
      name: b.name ?? 'Automazioni StreamForge',
      author: b.author ?? '',
      description: b.description ?? '',
      actions: actions.map(({ createdAt: _c, updatedAt: _u, ...a }) => a as ActionDef),
      triggers: store.triggers().filter((t) => ids.has(t.actionId)),
      queues: store.queues().filter((q) => actions.some((a) => a.queueId === q.id)),
      commands,
      timers,
      schedules,
    };
  };

  const audit = (req: { session: { user: { id: string } } | null; ip: string }, action: string, target?: string | null, details?: Record<string, unknown>) =>
    ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action, target: target ?? null, ip: req.ip, ...(details ? { details } : {}) });

  return {
    name: 'automation',
    dependsOn: ['auth', 'events'],
    migrations: AUTOMATION_MIGRATIONS,
    store,
    engine,
    scheduler,
    debug,
    sandbox,
    setWsBroadcast(fn) {
      wsBroadcast = fn;
    },
    setManagedActions(fn) {
      managedAction = fn;
    },

    init() {
      const { app, guards, bus } = ctx;

      bus.subscribe(AUTOMATION_SUBSCRIBER, (e) => {
        if (e.type === 'stream_online' && !e.test) {
          sessionStart = Date.parse(e.occurredAt) || Date.now();
        }
        if (e.type !== 'chat_message' || (e.platform === 'system' && !e.test)) return void engine.handleEvent(e);
        // La restrizione si legge prima di `processChat` (E4-30): se la lettura fallisce non c'è stato nessun effetto e il bus riprova la consegna.
        const restored = engine.restrictionOf(e);
        engine.handleEvent(e, processChat(e), restored);
      });

      const Any = Type.Unknown();
      const IdParams = { params: Type.Object({ id: Type.String({ maxLength: 80 }) }) };
      const queueIds = () => store.queues().map((q) => q.id);

      app.get('/api/v1/automation/catalog', { preHandler: guards.auth }, async () => engine.catalog());
      // Script: controllo della sintassi (nessuna esecuzione) e stato del processo sandbox.
      app.post('/api/v1/automation/script/check', { preHandler: guards.mutate, config: { rateLimit: { max: 120, timeWindow: '1 minute' } }, bodyLimit: 300_000, schema: { body: Type.Object({ code: Type.String({ maxLength: 65_536 }) }, { additionalProperties: false }) } }, async (req) => {
        const r = await sandbox.check((req.body as { code: string }).code);
        return { ok: r.ok, error: r.error ?? null };
      });
      app.get('/api/v1/automation/script/status', { preHandler: guards.auth }, async () => sandbox.status());

      // --- Azioni ---------------------------------------------------------------
      app.get('/api/v1/automation/actions', { preHandler: guards.auth }, async () => {
        const triggers = store.triggers();
        return store.actions().map((a) => ({ ...a, triggers: triggers.filter((t) => t.actionId === a.id) }));
      });
      app.get('/api/v1/automation/actions/:id', { preHandler: guards.auth, schema: IdParams }, async (req) => {
        const a = store.action((req.params as { id: string }).id);
        if (!a) throw new HttpError(404, 'not_found', 'Azione non trovata');
        return { ...a, triggers: store.triggers(a.id) };
      });
      app.put('/api/v1/automation/actions/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Any } }, async (req) => {
        const body = req.body as Record<string, unknown>;
        const prevId = (req.params as { id: string }).id;
        const prev = store.action(prevId);
        const a = cleanAction({ ...body, id: prevId }, queueIds(), typesIn(prev?.subActions));
        const keepTriggers = new Set(store.triggers(prevId).map((t) => t.type));
        const triggers: TriggerDef[] = Array.isArray(body.triggers) && a.kind !== 'macro' ? (body.triggers as unknown[]).slice(0, 50).map((t) => cleanTrigger(t, a.id, keepTriggers)) : a.kind === 'macro' ? [] : store.triggers(a.id);
        const who = req.session!.user.username;
        ctx.db.transaction(() => {
          // Prima versione per le azioni nate prima delle versioni (0.2.0): lo stato precedente non va perso.
          store.saveVersion(a.id, 'precedente', who);
          store.saveAction(a);
          store.replaceTriggers(a.id, triggers);
          store.saveVersion(a.id, 'salvataggio', who);
          store.deleteDraft(a.id);
        });
        audit(req, 'automation.action_saved', a.id);
        return { ...store.action(a.id), triggers: store.triggers(a.id) };
      });
      app.post('/api/v1/automation/actions', { preHandler: guards.mutate, schema: { body: Any } }, async (req, reply) => {
        const body = req.body as Record<string, unknown>;
        const a = cleanAction({ ...body, id: ulid() }, queueIds());
        const triggers = Array.isArray(body.triggers) && a.kind !== 'macro' ? (body.triggers as unknown[]).slice(0, 50).map((t) => cleanTrigger(t, a.id)) : [];
        const draftKey = typeof body.draftKey === 'string' ? body.draftKey : null;
        ctx.db.transaction(() => {
          store.saveAction(a);
          store.replaceTriggers(a.id, triggers);
          store.saveVersion(a.id, 'creazione', req.session!.user.username);
          if (draftKey) store.deleteDraft(draftKey);
        });
        audit(req, 'automation.action_created', a.id);
        return reply.code(201).send({ ...store.action(a.id), triggers: store.triggers(a.id) });
      });
      app.delete('/api/v1/automation/actions/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const { id } = req.params as { id: string };
        // L'ultima versione resta 30 giorni: l'azione eliminata si può ripristinare.
        store.saveVersion(id, 'eliminazione', req.session!.user.username);
        if (!store.deleteAction(id)) throw new HttpError(404, 'not_found', 'Azione non trovata');
        store.deleteDraft(id);
        audit(req, 'automation.action_deleted', id);
        return { ok: true };
      });
      app.post('/api/v1/automation/actions/:id/run', { preHandler: guards.mutate, schema: { ...IdParams, body: Type.Optional(Type.Object({ args: Type.Optional(Type.Record(Type.String({ maxLength: 60 }), Type.Union([Type.String({ maxLength: 2000 }), Type.Number(), Type.Boolean()]))), priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })) }, { additionalProperties: false })) } }, async (req, reply) => {
        const { id } = req.params as { id: string };
        const body = req.body as { args?: Record<string, unknown>; priority?: number } | undefined;
        const args = body?.args ?? {};
        const runId = engine.enqueue(id, { user: req.session!.user.username, userLogin: req.session!.user.username, platform: 'system', isTest: true, ...args }, `manual:${req.session!.user.username}`, body?.priority);
        if (!runId) throw new HttpError(404, 'not_found', 'Azione non trovata');
        return reply.code(202).send({ runId });
      });

      // --- Versioni, bozze, duplicazione, template -----------------------------------
      const VersionParams = { params: Type.Object({ id: Type.String({ maxLength: 40 }), n: Type.Integer({ minimum: 1 }) }) };
      app.get('/api/v1/automation/actions/:id/versions', { preHandler: guards.auth, schema: IdParams }, async (req) => store.versions((req.params as { id: string }).id));
      app.get('/api/v1/automation/actions/:id/versions/:n', { preHandler: guards.auth, schema: VersionParams }, async (req) => {
        const { id, n } = req.params as { id: string; n: number };
        const v = store.version(id, n);
        if (!v) throw new HttpError(404, 'not_found', 'Versione non trovata');
        return v;
      });
      app.post('/api/v1/automation/actions/:id/versions/:n/restore', { preHandler: guards.mutate, schema: VersionParams }, async (req) => {
        const { id, n } = req.params as { id: string; n: number };
        const v = store.version(id, n);
        if (!v) throw new HttpError(404, 'not_found', 'Versione non trovata');
        // Validata con il catalogo e le code di oggi: una coda eliminata nel frattempo diventa quella predefinita.
        const a = cleanAction({ ...v.def, id }, queueIds(), typesIn(v.def.subActions));
        const triggers = a.kind === 'macro' ? [] : v.triggers.map((t) => cleanTrigger(t, id, new Set(v.triggers.map((x) => x.type))));
        const who = req.session!.user.username;
        ctx.db.transaction(() => {
          if (store.action(id)) store.saveVersion(id, 'precedente', who);
          store.saveAction(a);
          store.replaceTriggers(id, triggers);
          store.saveVersion(id, `ripristino v${n}`, who);
        });
        scheduler.reload();
        audit(req, 'automation.action_restored', `${id}@${n}`);
        return { ...store.action(id), triggers: store.triggers(id) };
      });
      app.get('/api/v1/automation/deleted', { preHandler: guards.auth }, async () => store.deletedWithVersions());
      app.post('/api/v1/automation/actions/:id/duplicate', { preHandler: guards.mutate, schema: IdParams }, async (req, reply) => {
        const src = store.action((req.params as { id: string }).id);
        if (!src) throw new HttpError(404, 'not_found', 'Azione non trovata');
        const { createdAt: _c, updatedAt: _u, ...def } = src;
        const a = cleanAction({ ...def, id: ulid(), name: `${src.name} (copia)`.slice(0, 100) }, queueIds());
        // I trigger della copia nascono disattivati: un evento non deve avviare due azioni uguali.
        const triggers = store.triggers(src.id).map((t) => ({ ...t, id: ulid(), actionId: a.id, enabled: false }));
        ctx.db.transaction(() => {
          store.saveAction(a);
          store.replaceTriggers(a.id, triggers);
          store.saveVersion(a.id, `copia di ${src.name}`.slice(0, 60), req.session!.user.username);
        });
        audit(req, 'automation.action_duplicated', a.id);
        return reply.code(201).send({ ...store.action(a.id), triggers: store.triggers(a.id) });
      });

      // Bozze dell'editor: salvataggio automatico senza toccare l'azione attiva.
      const DraftParams = { params: Type.Object({ key: Type.String({ pattern: '^[A-Za-z0-9_:-]{1,60}$' }) }) };
      app.get('/api/v1/automation/drafts', { preHandler: guards.auth }, async () => store.drafts());
      app.get('/api/v1/automation/drafts/:key', { preHandler: guards.auth, schema: DraftParams }, async (req) => {
        // Nessuna bozza è un caso normale (null), non un errore.
        return store.draft((req.params as { key: string }).key);
      });
      app.put('/api/v1/automation/drafts/:key', { preHandler: guards.mutate, bodyLimit: 1_048_576, schema: { ...DraftParams, body: Type.Object({ def: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false }) } }, async (req) => {
        const { key } = req.params as { key: string };
        if (store.drafts().length >= 200 && !store.draft(key)) throw new HttpError(409, 'too_many_drafts', 'Troppe bozze aperte: salva o scarta quelle vecchie');
        return { updatedAt: store.saveDraft(key, (req.body as { def: unknown }).def, req.session!.user.username) };
      });
      app.delete('/api/v1/automation/drafts/:key', { preHandler: guards.mutate, schema: DraftParams }, async (req) => ({ ok: store.deleteDraft((req.params as { key: string }).key) }));

      // Template: libreria originale (shared) e template salvati dall'utente.
      app.get('/api/v1/automation/templates', { preHandler: guards.auth }, async () => ({
        builtin: AUTOMATION_TEMPLATES.map((t) => ({ id: t.id, name: t.name, category: t.category, description: t.description, requires: t.requires, actions: t.bundle.actions.length })),
        user: store.userTemplates().map((t) => ({ id: t.id, name: t.name, category: t.category, description: t.description, author: t.author, createdAt: t.createdAt })),
      }));
      app.post('/api/v1/automation/templates/:id/apply', { preHandler: guards.mutate, schema: IdParams }, async (req, reply) => {
        const { id } = req.params as { id: string };
        const builtin = AUTOMATION_TEMPLATES.find((t) => t.id === id);
        const user = builtin ? null : store.userTemplates().find((t) => t.id === id);
        if (!builtin && !user) throw new HttpError(404, 'not_found', 'Template non trovato');
        const bundle = builtin ? { format: 'streamforge.automation', version: 1, queues: [], schedules: [], commands: [], timers: [], ...builtin.bundle } : user!.bundle;
        const { result, actionIds } = importBundle(bundle, 'copy', req.session!.user.username, `template ${builtin?.name ?? user!.name}`.slice(0, 60));
        audit(req, 'automation.template_applied', id);
        return reply.code(201).send({ ...result, actionIds });
      });
      app.post('/api/v1/automation/templates', { preHandler: guards.mutate, schema: { body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }), description: Type.Optional(Type.String({ maxLength: 1000 })), category: Type.Optional(Type.String({ maxLength: 60 })), actionIds: Type.Array(Type.String({ maxLength: 40 }), { minItems: 1, maxItems: 50 }) }, { additionalProperties: false }) } }, async (req, reply) => {
        const b = req.body as { name: string; description?: string; category?: string; actionIds: string[] };
        // Le macro chiamate e i comandi usati dai trigger entrano nel template, così si applica da solo.
        const ids = new Set(b.actionIds.filter((x) => store.action(x)));
        if (!ids.size) throw new HttpError(404, 'not_found', 'Nessuna azione trovata');
        const queue = [...ids];
        while (queue.length) {
          const a = store.action(queue.pop()!)!;
          const visit = (nodes: SubActionNode[]) => {
            for (const nd of nodes) {
              for (const k of ['actionId', 'macroId']) {
                const v = nd.params[k];
                if (typeof v === 'string' && !ids.has(v) && store.action(v)) {
                  ids.add(v);
                  queue.push(v);
                }
              }
              if (nd.children) visit(nd.children);
              if (nd.elseChildren) visit(nd.elseChildren);
            }
          };
          visit(a.subActions);
        }
        const actions = [...ids].map((x) => store.action(x)!).map(({ createdAt: _c, updatedAt: _u, ...a }) => a as ActionDef);
        const triggers = store.triggers().filter((t) => ids.has(t.actionId));
        const cmdIds = new Set(triggers.map((t) => t.criteria.commandId).filter((x): x is string => typeof x === 'string'));
        const timerIds = new Set(triggers.map((t) => t.criteria.timerId).filter((x): x is string => typeof x === 'string'));
        const bundle: AutomationBundle = { format: 'streamforge.automation', version: 1, exportedAt: new Date().toISOString(), name: b.name, author: req.session!.user.username, description: b.description ?? '', actions, triggers, queues: [], commands: store.commands().filter((c) => cmdIds.has(c.id)), timers: store.timers().filter((t) => timerIds.has(t.id)), schedules: [] };
        const requires = automationRequires(bundle);
        if (requires) Object.assign(bundle, { version: 2, requires });
        const id = ulid();
        store.saveUserTemplate({ id, name: b.name, description: b.description ?? '', category: b.category ?? 'I miei template', bundle, author: req.session!.user.username });
        audit(req, 'automation.template_saved', id);
        return reply.code(201).send({ id, actions: actions.length });
      });
      app.delete('/api/v1/automation/templates/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        if (!store.deleteUserTemplate((req.params as { id: string }).id)) throw new HttpError(404, 'not_found', 'Template non trovato');
        return { ok: true };
      });

      // --- Debugger ----------------------------------------------------------------
      const debugFail = (e: unknown): never => {
        if (e instanceof DebugError) throw new HttpError(e.code === 'not_found' ? 404 : 409, e.code, e.message);
        throw e;
      };
      const NodeIds = Type.Array(Type.String({ maxLength: 40 }), { maxItems: 200 });
      app.post('/api/v1/automation/actions/:id/debug', { preHandler: guards.mutate, schema: { ...IdParams, body: Type.Object({ args: Type.Optional(Type.Record(Type.String({ maxLength: 60 }), Type.Union([Type.String({ maxLength: 2000 }), Type.Number(), Type.Boolean()]))), breakpoints: Type.Optional(NodeIds), step: Type.Optional(Type.Boolean()), simulate: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (req, reply) => {
        const b = req.body as { args?: Record<string, unknown>; breakpoints?: string[]; step?: boolean; simulate?: boolean };
        const user = req.session!.user.username;
        try {
          const st = debug.start((req.params as { id: string }).id, { user, userLogin: user, platform: 'system', isTest: true, ...(b.args ?? {}) }, { breakpoints: b.breakpoints ?? [], step: b.step === true, user, simulate: b.simulate !== false });
          audit(req, st.simulate ? 'automation.debug_started' : 'automation.debug_started_real_effects', st.runId);
          return reply.code(202).send(st);
        } catch (e) {
          return debugFail(e);
        }
      });
      app.get('/api/v1/automation/debug', { preHandler: guards.auth }, async () => debug.list());
      app.get('/api/v1/automation/debug/:runId', { preHandler: guards.auth, schema: { params: Type.Object({ runId: Type.String({ maxLength: 40 }) }) } }, async (req) => {
        try {
          return debug.state((req.params as { runId: string }).runId);
        } catch (e) {
          return debugFail(e);
        }
      });
      app.post('/api/v1/automation/debug/:runId', { preHandler: guards.mutate, schema: { params: Type.Object({ runId: Type.String({ maxLength: 40 }) }), body: Type.Object({ command: Type.Union([Type.Literal('continue'), Type.Literal('step'), Type.Literal('stop')]), breakpoints: Type.Optional(NodeIds) }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { command: 'continue' | 'step' | 'stop'; breakpoints?: string[] };
        try {
          return debug.command((req.params as { runId: string }).runId, b.command, b.breakpoints);
        } catch (e) {
          return debugFail(e);
        }
      });

      // --- Esecuzioni -------------------------------------------------------------
      app.get('/api/v1/automation/runs', { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })), actionId: Type.Optional(Type.String({ maxLength: 40 })), status: Type.Optional(Type.String({ maxLength: 20 })) }) } }, async (req) => store.runs(req.query as { limit?: number; actionId?: string; status?: string }));
      app.get('/api/v1/automation/runs/:id', { preHandler: guards.auth, schema: IdParams }, async (req) => {
        const r = store.run((req.params as { id: string }).id);
        if (!r) throw new HttpError(404, 'not_found', 'Esecuzione non trovata');
        return r;
      });
      app.post('/api/v1/automation/runs/:id/cancel', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: engine.cancel((req.params as { id: string }).id) }));
      /** Unico punto che registra una richiesta bloccata da una sospensione: il motore rifiuta, qui si sa chi l'ha chiesta. */
      const replayFail = (req: Parameters<typeof audit>[0], runId: string, operation: 'requeue' | 'simulate' | 'run_real', e: unknown): never => {
        if (e instanceof RunReplayError && e.code === 'restore_hold') {
          try {
            audit(req, 'automation.restore_hold_blocked', runId, { operation });
          } catch (err) {
            // Il rifiuto vale comunque.
            ctx.log.error({ err, runId }, 'Audit della richiesta bloccata non scritto');
          }
        }
        if (e instanceof RunReplayError) throw new HttpError(e.code === 'action_missing' ? 404 : 409, e.code, e.message);
        throw e;
      };
      /** Corpo letto a mano: con lo schema la coercizione dei tipi accetterebbe anche `"true"` o `1` come conferma. */
      const strictBody = (body: unknown, key: string, value: unknown, required: boolean): boolean => {
        if (!required && (body === undefined || body === null)) return false;
        const b = body as Record<string, unknown>;
        const keys = b !== null && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : null;
        if (!required && keys?.length === 0) return false;
        if (keys?.length !== 1 || keys[0] !== key || b[key] !== value) throw new HttpError(400, 'invalid_input', `Corpo non valido: è ammesso solo {"${key}": ${JSON.stringify(value)}}`);
        return true;
      };
      // Riesegui conserva la modalità: una simulazione resta una simulazione, una modalità sconosciuta non parte senza una scelta.
      app.post('/api/v1/automation/runs/:id/requeue', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const simulate = strictBody(req.body, 'mode', 'simulated', false);
        const r = store.run((req.params as { id: string }).id, false);
        if (!r) throw new HttpError(404, 'not_found', 'Esecuzione non trovata');
        const operation = r.mode === 'simulated' || simulate ? 'simulate' : 'requeue';
        try {
          // Prima di tutto il resto: una simulazione è una sessione del debugger, che non conosce l'esecuzione da cui nasce.
          engine.refuseHeld(r.id);
        } catch (e) {
          return replayFail(req, r.id, operation, e);
        }
        if (r.mode === 'real' && simulate) throw new HttpError(409, 'real_run', 'L’esecuzione aveva effetti reali: Riesegui non la converte in una simulazione');
        if (r.mode === 'simulated' || simulate) {
          try {
            const st = debug.start(r.actionId, r.args ?? {}, { breakpoints: [], step: false, user: req.session!.user.username, simulate: true, replayOf: r.id });
            audit(req, 'automation.debug_started', st.runId, { actionId: r.actionId, replayOf: r.id, originalMode: r.mode });
            return { runId: st.runId, mode: 'simulated' };
          } catch (e) {
            return debugFail(e);
          }
        }
        try {
          // Il requeue conserva l'identità della run originaria (D-68): non diventa amministrativo.
          return { runId: engine.requeue(r.id), mode: 'real' };
        } catch (e) {
          return replayFail(req, r.id, operation, e);
        }
      });
      // Passaggio esplicito agli effetti reali: mai implicito in Riesegui. Riga e audit nella stessa transazione, prima dell'avvio.
      app.post('/api/v1/automation/runs/:id/run-real', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        strictBody(req.body, 'confirm', true, true);
        const r = store.run((req.params as { id: string }).id, false);
        if (!r) throw new HttpError(404, 'not_found', 'Esecuzione non trovata');
        try {
          const runId = engine.runReal(r.id, (id) => audit(req, 'automation.simulation_run_real', id, { actionId: r.actionId, originalRunId: r.id, originalMode: r.mode, confirmed: true }));
          if (!runId) throw new HttpError(404, 'not_found', 'Esecuzione non trovata');
          return { runId, mode: 'real' };
        } catch (e) {
          return replayFail(req, r.id, 'run_real', e);
        }
      });

      // --- Code ----------------------------------------------------------------
      app.get('/api/v1/automation/queues', { preHandler: guards.auth }, async () => store.queues().map((q) => ({ ...q, pending: store.pendingCount(q.id) })));
      app.put('/api/v1/automation/queues/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60 }), blocking: Type.Boolean(), paused: Type.Boolean() }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: string };
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw new HttpError(400, 'invalid_input', 'Id coda non valido');
        const b = req.body as { name: string; blocking: boolean; paused: boolean };
        store.saveQueue({ id, ...b });
        engine.pump();
        return store.queue(id);
      });
      app.delete('/api/v1/automation/queues/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: store.deleteQueue((req.params as { id: string }).id) }));
      app.post('/api/v1/automation/queues/:id/clear', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ cancelled: store.clearQueue((req.params as { id: string }).id) }));

      // --- Comandi, timer, pianificazioni ----------------------------------------
      app.get('/api/v1/automation/commands', { preHandler: guards.auth }, async () => store.commands());
      app.put('/api/v1/automation/commands/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Any } }, async (req) => {
        const c = cleanCommand({ ...(req.body as object), id: (req.params as { id: string }).id });
        store.saveCommand(c);
        audit(req, 'automation.command_saved', c.id);
        return c;
      });
      app.delete('/api/v1/automation/commands/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: store.deleteCommand((req.params as { id: string }).id) }));
      app.post('/api/v1/automation/commands/:id/reset', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        store.resetCommandUsage((req.params as { id: string }).id);
        return { ok: true };
      });
      app.get('/api/v1/automation/timers', { preHandler: guards.auth }, async () => store.timers());
      app.put('/api/v1/automation/timers/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Any } }, async (req) => {
        const { id } = req.params as { id: string };
        const b = req.body as { enabled?: unknown; expectedEnabled?: unknown } | null;
        // `expectedEnabled`: lo stato che chi scrive ha visto. Non si salva: accende un timer spento solo chi dichiara di averlo visto spento,
        // perché una copia vecchia o un salvataggio ordinario hanno lo stesso `enabled: true` (E4-39). `new` crea, il resto aggiorna (E4-42).
        const seen = b?.expectedEnabled;
        if (seen !== undefined && typeof seen !== 'boolean') throw new HttpError(400, 'invalid_input', 'expectedEnabled deve essere true o false');
        const create = id === 'new' && seen === undefined;
        const t = cleanTimer({ ...b, id: create ? ulid() : id });
        if (!create) {
          const old = store.timers().find((x) => x.id === t.id);
          if (!old && seen === undefined) throw new HttpError(404, 'not_found', 'Timer non trovato: ricarica la pagina');
          if (!old || (seen !== undefined && seen !== old.enabled)) throw new HttpError(409, 'conflict', 'Il timer è cambiato nel frattempo: controlla l’elenco aggiornato e riprova');
          if (!old.enabled && t.enabled && !(seen === false && b?.enabled === true)) throw new HttpError(409, 'conflict', 'Il timer è spento: per accenderlo serve una richiesta esplicita (ricarica la pagina e usa l’interruttore)');
        }
        store.saveTimer(t);
        scheduler.reload();
        // Un timer modificato riparte da zero.
        return t;
      });
      app.delete('/api/v1/automation/timers/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const ok = store.deleteTimer((req.params as { id: string }).id);
        scheduler.reload();
        return { ok };
      });
      app.get('/api/v1/automation/schedules', { preHandler: guards.auth }, async () => store.schedules());
      app.put('/api/v1/automation/schedules/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Any } }, async (req) => {
        const s = cleanSchedule({ ...(req.body as object), id: (req.params as { id: string }).id });
        store.saveSchedule(s);
        scheduler.reload();
        return s;
      });
      app.delete('/api/v1/automation/schedules/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const ok = store.deleteSchedule((req.params as { id: string }).id);
        scheduler.reload();
        return { ok };
      });

      // --- Variabili, contatori, citazioni, gruppi, punti ------------------------
      app.get('/api/v1/automation/globals', { preHandler: guards.auth }, async () => ({ persisted: store.globals().filter((g) => !g.name.startsWith('__')), temporary: engine.tempGlobalList(), userVars: store.userVars() }));
      app.put('/api/v1/automation/globals/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Type.Object({ value: Type.Union([Type.String({ maxLength: 10_000 }), Type.Number(), Type.Boolean(), Type.Null()]), persisted: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: string };
        if (id.startsWith('__')) throw new HttpError(400, 'invalid_input', 'Nome riservato');
        const b = req.body as { value: unknown; persisted?: boolean };
        engine.setGlobal(id, b.value, b.persisted !== false);
        return { ok: true };
      });
      app.delete('/api/v1/automation/globals/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: engine.deleteGlobal((req.params as { id: string }).id) }));
      app.get('/api/v1/automation/settings', { preHandler: guards.auth }, async () => ({ allowPrivateNetwork: store.getGlobal('__settings.allowPrivateNetwork') === true }));
      app.put('/api/v1/automation/settings', { preHandler: guards.mutate, schema: { body: Type.Object({ allowPrivateNetwork: Type.Boolean() }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { allowPrivateNetwork: boolean };
        store.setGlobal('__settings.allowPrivateNetwork', b.allowPrivateNetwork);
        audit(req, 'automation.settings_changed');
        return b;
      });
      app.get('/api/v1/automation/counters', { preHandler: guards.auth }, async () => store.counters());
      app.put('/api/v1/automation/counters/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Type.Object({ value: Type.Number() }, { additionalProperties: false }) } }, async (req) => ({ value: store.updateCounter((req.params as { id: string }).id, 'set', (req.body as { value: number }).value) }));
      app.delete('/api/v1/automation/counters/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: store.deleteCounter((req.params as { id: string }).id) }));
      app.get('/api/v1/automation/quotes', { preHandler: guards.auth }, async () => store.quotes());
      app.post('/api/v1/automation/quotes', { preHandler: guards.mutate, schema: { body: Type.Object({ text: Type.String({ minLength: 1, maxLength: 500 }), author: Type.String({ minLength: 1, maxLength: 80 }) }, { additionalProperties: false }) } }, async (req, reply) => {
        const b = req.body as { text: string; author: string };
        return reply.code(201).send({ number: store.addQuote(b.text, b.author, req.session!.user.username, 'system') });
      });
      app.delete('/api/v1/automation/quotes/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: store.deleteQuote(Number((req.params as { id: string }).id)) }));
      app.get('/api/v1/automation/groups', { preHandler: guards.auth }, async () => store.groups());
      app.put('/api/v1/automation/groups/:id', { preHandler: guards.mutate, schema: { ...IdParams, body: Type.Object({ members: Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { maxItems: 5000 }) }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: string };
        if (!/^[\w .-]{1,40}$/.test(id)) throw new HttpError(400, 'invalid_input', 'Nome gruppo non valido');
        ctx.db.transaction(() => {
          store.ensureGroup(id);
          store.clearGroup(id);
          for (const m of (req.body as { members: string[] }).members) store.addToGroup(id, m.replace(/^@/, ''));
        });
        return store.groups().find((g) => g.name.toLowerCase() === id.toLowerCase());
      });
      app.delete('/api/v1/automation/groups/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: store.deleteGroup((req.params as { id: string }).id) }));
      app.get('/api/v1/automation/points', { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }) } }, async (req) => store.leaderboard((req.query as { limit?: number }).limit ?? 50));
      app.post('/api/v1/automation/points', { preHandler: guards.mutate, schema: { body: Type.Object({ user: Type.String({ minLength: 1, maxLength: 80 }), delta: Type.Integer({ minimum: -1_000_000, maximum: 1_000_000 }), reason: Type.Optional(Type.String({ maxLength: 300 })) }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { user: string; delta: number; reason?: string };
        const key = b.user.includes(':') ? b.user.toLowerCase() : `twitch:${b.user.toLowerCase()}`;
        const r = store.addPoints(key, b.user.split(':').pop()!, b.delta, false, { kind: 'admin', actor: req.session!.user.username, reason: b.reason ?? 'Modifica manuale' });
        audit(req, 'points.adjusted', key, { delta: b.delta, balance: r.balance, reason: b.reason ?? null });
        return r;
      });
      app.post('/api/v1/automation/points/reset', { preHandler: guards.mutate, schema: { body: Type.Optional(Type.Object({ user: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })) }, { additionalProperties: false })) } }, async (req) => {
        const user = (req.body as { user?: string } | undefined)?.user;
        const removed = store.resetPoints(user ? (user.includes(':') ? user.toLowerCase() : `twitch:${user.toLowerCase()}`) : undefined, req.session!.user.username);
        audit(req, 'automation.points_reset', user ?? null, { users: removed });
        return { removed };
      });
      // Registro dei punti (M4): storico, verifica dell'invariante e correzioni tracciate.
      app.get(
        '/api/v1/automation/points/ledger',
        { preHandler: guards.auth, schema: { querystring: LEDGER_QUERY_SCHEMA } },
        async (req) => ledgerHistory(store.ledger, req.query as LedgerQuery),
      );
      app.get('/api/v1/automation/points/verify', { preHandler: guards.auth }, async () => store.ledger.verify());
      app.post(
        '/api/v1/automation/points/ledger/:id/reverse',
        { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }), body: Type.Object({ reason: Type.String({ minLength: 3, maxLength: 300 }), allowNegative: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } },
        async (req) => {
          const { id } = req.params as { id: string };
          const b = req.body as { reason: string; allowNegative?: boolean };
          const r = store.ledger.reverse(id, { actor: req.session!.user.username, reason: b.reason, allowNegative: b.allowNegative });
          if (!r.ok) {
            const reason = r.reason;
            if (reason === 'not_found') throw new HttpError(404, 'not_found', 'Movimento non trovato');
            throw new HttpError(409, reason, reason === 'already_reversed' ? 'Movimento già stornato' : reason === 'insufficient' ? 'Saldo insufficiente per lo storno (punti già spesi)' : 'Movimento non stornabile');
          }
          audit(req, 'points.reversed', id, { reason: b.reason, entry: r.entry?.id ?? null, balance: r.balance });
          return r;
        },
      );

      // --- Import / Export ------------------------------------------------------
      const ExportBody = {
        actionIds: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 1000 })),
        commandIds: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 1000 })),
        name: Type.Optional(Type.String({ maxLength: 100 })),
        author: Type.Optional(Type.String({ maxLength: 100 })),
        description: Type.Optional(Type.String({ maxLength: 2000 })),
      };
      app.post('/api/v1/automation/export/check', { preHandler: guards.mutate, schema: { body: Type.Object(ExportBody, { additionalProperties: false }) } }, async (req) => {
        const bundle = buildExport(req.body as ExportRequest);
        const report = automationV020Report(bundle);
        return { ...report, actions: bundle.actions.length, commands: bundle.commands.length, fullVersion: report.compatible ? 1 : 2, requires: automationRequires(bundle) };
      });
      app.post(
        '/api/v1/automation/export',
        { preHandler: guards.mutate, schema: { body: Type.Object({ ...ExportBody, target: Type.Optional(Type.Union([Type.Literal('0.3.0'), Type.Literal('0.2.0')])), acknowledgeLosses: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } },
        async (req, reply) => {
          const b = req.body as ExportRequest & { target?: '0.3.0' | '0.2.0'; acknowledgeLosses?: boolean };
          const bundle = buildExport(b);
          const report = automationV020Report(bundle);
          if (b.target !== '0.2.0') {
            // Completa: tutto. Se la 0.2.0 la rifiuterebbe o la eseguirebbe diversamente, versione 2: la 0.2.0
            // la rifiuta per intero prima di scrivere (controllo del formato in testa all'import).
            const requires = automationRequires(bundle);
            const out: AutomationBundle = requires ? { ...bundle, version: 2, requires } : bundle;
            audit(req, 'automation.exported', null, { target: '0.3.0', version: out.version, requires: out.requires ?? null, actions: out.actions.length });
            return out;
          }
          if (bundle.actions.length && !report.includedActions.length) {
            return reply.code(422).send({ statusCode: 422, error: 'nothing_compatible', message: 'Nessuna automazione esportabile per la 0.2.0: tutte usano funzioni che lì non esistono o si comporterebbero diversamente', report });
          }
          const losses = report.excludedActions.length + report.excludedCommands.length;
          if (losses && !b.acknowledgeLosses) {
            return reply.code(409).send({ statusCode: 409, error: 'compat_losses', message: 'Alcune automazioni restano fuori dal file per la 0.2.0: conferma per esportare le altre', report });
          }
          const out = toV020Bundle(bundle, report);
          audit(req, 'automation.exported', null, { target: '0.2.0', version: 1, actions: out.actions.length, excludedActions: report.excludedActions.length, excludedCommands: report.excludedCommands.length });
          return out;
        },
      );
      app.post('/api/v1/automation/import', { preHandler: guards.mutate, schema: { body: Type.Object({ bundle: Type.Unknown(), mode: Type.Union([Type.Literal('merge'), Type.Literal('copy')]) }, { additionalProperties: false }) } }, async (req) => {
        const { bundle: raw, mode } = req.body as { bundle: unknown; mode: 'merge' | 'copy' };
        const { result } = importBundle(raw, mode, req.session!.user.username, 'import', true);
        audit(req, 'automation.imported', null, { version: (raw as { version?: unknown })?.version ?? null, ...result });
        return result;
      });
    },

    start() {
      engine.start();
      scheduler.start();
      engine.publish({ platform: 'system', type: 'started', sourceId: `started:${bootId}`, data: { version: ctx.config.version } }, null);
    },

    async stop() {
      scheduler.stop();
      // Prima del debugger, che annulla le proprie sessioni: una ripresa da un backup risulta interrotta, non annullata.
      engine.stopRestored();
      debug.stopAll();
      await engine.stop();
      await sandbox.stop();
    },
  };
}
