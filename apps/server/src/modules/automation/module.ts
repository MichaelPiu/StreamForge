import { Type } from 'typebox';
import {
  type ActionDef,
  type AutomationBundle,
  type StreamEvent,
  type TriggerDef,
} from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { ulid } from '../../core/ids.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from './store.ts';
import { AutomationEngine } from './engine.ts';
import { filesDirOf, registerCoreSubActions } from './core-subactions.ts';
import { decide, matchCommand, userRoles } from './commands.ts';
import { Scheduler } from './scheduler.ts';
import { cleanAction, cleanCommand, cleanSchedule, cleanTimer, cleanTrigger, setKnownTypes } from './validate.ts';
import { substitute } from './vars.ts';

export const AUTOMATION_SUBSCRIBER = 'automation.engine';

export interface AutomationModule extends AppModule {
  store: AutomationStore;
  engine: AutomationEngine;
  scheduler: Scheduler;
  /** Collegato dal modulo API esterna: invia un evento ai client WebSocket API. */
  setWsBroadcast(fn: (name: string, data: unknown) => void): void;
}

export function automationModule(ctx: AppContext): AutomationModule {
  const store = new AutomationStore(ctx.db);
  const engine = new AutomationEngine({ store, bus: ctx.bus, log: ctx.log, queues: ctx.queues, tasks: ctx.scheduler, onRun: (run) => ctx.adminHub.broadcast({ type: 'action_run', run: { ...run, args: undefined, log: undefined, trace: undefined } }) });
  setKnownTypes({ sub: (t) => engine.isKnownSubAction(t), trigger: (t) => engine.isKnownTrigger(t) });
  let wsBroadcast: (name: string, data: unknown) => void = () => {};
  let sessionStart = Date.now();
  const bootId = ulid();

  const scheduler = new Scheduler({
    timers: () => store.timers(),
    schedules: () => store.schedules(),
    fire: (kind, id, name, at) => engine.publish({ platform: 'system', type: kind, sourceId: `${kind}:${id}:${at}`, data: kind === 'timer' ? { timerId: id, timerName: name } : { scheduleId: id, scheduleName: name } }),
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

  /** Risposta in chat sulla piattaforma d'origine, se l'integrazione è collegata. */
  const reply = async (platform: string, message: string, replyTo: string | null) => {
    if (!message.trim() || !['twitch', 'youtube', 'kick'].includes(platform)) return;
    try {
      await ctx.integrations.invoke(platform, 'chat.send', { message, replyTo });
    } catch (e) {
      ctx.log.warn({ err: e, platform }, 'Risposta del comando non inviata');
    }
  };

  const processChat = (e: StreamEvent): Record<string, unknown> => {
    const login = e.user?.login.toLowerCase() ?? '';
    const extra: Record<string, unknown> = {};
    if (login && !e.test) extra.firstWords = store.seenChatter(`${e.platform}:${login}`, e.user?.displayName ?? login, e.platform, sessionStart);
    if (!e.test || e.data.simulateChat === true) scheduler.chatLine();
    const text = e.message ?? '';
    if (!text) return extra;
    for (const c of store.commands()) {
      if (!c.enabled) continue;
      if (c.platforms.length && !c.platforms.includes(e.platform)) continue;
      if (c.ignoreBot && e.data.isBot === true) continue;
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
      if (d.ok) {
        engine.publish({ platform: 'system', type: 'command', sourceId: `cmd:${e.id}:${c.id}`, user: e.user, message: m.rawInput || null, test: e.test, data: { ...base, role: d.role } });
        if (c.reply) {
          const args = new Map<string, unknown>(Object.entries({ ...base, user: e.user?.displayName ?? '', userLogin: login }));
          void reply(e.platform, substitute(c.reply, args, (n) => engine.getGlobal(n)), base.messageId);
        }
      } else {
        engine.publish({ platform: 'system', type: 'command_cooldown', sourceId: `cmdcd:${e.id}:${c.id}`, user: e.user, test: e.test, data: { ...base, reason: d.reason, remaining: d.remainingSec ?? 0 } });
        if (c.cooldownReply && d.reason !== 'permission') {
          const args = new Map<string, unknown>(Object.entries({ ...base, user: e.user?.displayName ?? '', reason: d.reason, remaining: d.remainingSec ?? 0 }));
          void reply(e.platform, substitute(c.cooldownReply, args, (n) => engine.getGlobal(n)), base.messageId);
        }
      }
    }
    return extra;
  };

  const audit = (req: { session: { user: { id: string } } | null; ip: string }, action: string, target?: string) =>
    ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action, target: target ?? null, ip: req.ip });

  return {
    name: 'automation',
    dependsOn: ['auth', 'events'],
    migrations: AUTOMATION_MIGRATIONS,
    store,
    engine,
    scheduler,
    setWsBroadcast(fn) {
      wsBroadcast = fn;
    },

    init() {
      const { app, guards, bus } = ctx;

      bus.subscribe(AUTOMATION_SUBSCRIBER, (e) => {
        if (e.type === 'stream_online' && !e.test) {
          sessionStart = Date.parse(e.occurredAt) || Date.now();
        }
        const extra = e.type === 'chat_message' && e.platform !== 'system' ? processChat(e) : e.type === 'chat_message' && e.test ? processChat(e) : {};
        engine.handleEvent(e, extra);
      });

      const Any = Type.Unknown();
      const IdParams = { params: Type.Object({ id: Type.String({ maxLength: 80 }) }) };
      const queueIds = () => store.queues().map((q) => q.id);

      app.get('/api/v1/automation/catalog', { preHandler: guards.auth }, async () => engine.catalog());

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
        const a = cleanAction({ ...body, id: (req.params as { id: string }).id }, queueIds());
        const triggers: TriggerDef[] = Array.isArray(body.triggers) && a.kind !== 'macro' ? (body.triggers as unknown[]).slice(0, 50).map((t) => cleanTrigger(t, a.id)) : a.kind === 'macro' ? [] : store.triggers(a.id);
        ctx.db.transaction(() => {
          store.saveAction(a);
          store.replaceTriggers(a.id, triggers);
        });
        audit(req, 'automation.action_saved', a.id);
        return { ...store.action(a.id), triggers: store.triggers(a.id) };
      });
      app.post('/api/v1/automation/actions', { preHandler: guards.mutate, schema: { body: Any } }, async (req, reply) => {
        const body = req.body as Record<string, unknown>;
        const a = cleanAction({ ...body, id: ulid() }, queueIds());
        const triggers = Array.isArray(body.triggers) && a.kind !== 'macro' ? (body.triggers as unknown[]).slice(0, 50).map((t) => cleanTrigger(t, a.id)) : [];
        ctx.db.transaction(() => {
          store.saveAction(a);
          store.replaceTriggers(a.id, triggers);
        });
        audit(req, 'automation.action_created', a.id);
        return reply.code(201).send({ ...store.action(a.id), triggers: store.triggers(a.id) });
      });
      app.delete('/api/v1/automation/actions/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const { id } = req.params as { id: string };
        if (!store.deleteAction(id)) throw new HttpError(404, 'not_found', 'Azione non trovata');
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

      // --- Esecuzioni -------------------------------------------------------------
      app.get('/api/v1/automation/runs', { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })), actionId: Type.Optional(Type.String({ maxLength: 40 })), status: Type.Optional(Type.String({ maxLength: 20 })) }) } }, async (req) => store.runs(req.query as { limit?: number; actionId?: string; status?: string }));
      app.get('/api/v1/automation/runs/:id', { preHandler: guards.auth, schema: IdParams }, async (req) => {
        const r = store.run((req.params as { id: string }).id);
        if (!r) throw new HttpError(404, 'not_found', 'Esecuzione non trovata');
        return r;
      });
      app.post('/api/v1/automation/runs/:id/cancel', { preHandler: guards.mutate, schema: IdParams }, async (req) => ({ ok: engine.cancel((req.params as { id: string }).id) }));
      app.post('/api/v1/automation/runs/:id/requeue', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const r = store.run((req.params as { id: string }).id);
        if (!r) throw new HttpError(404, 'not_found', 'Esecuzione non trovata');
        return { runId: engine.enqueue(r.actionId, r.args ?? {}, `requeue:${r.id}`) };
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
        const t = cleanTimer({ ...(req.body as object), id: (req.params as { id: string }).id });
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
      app.post('/api/v1/automation/points', { preHandler: guards.mutate, schema: { body: Type.Object({ user: Type.String({ minLength: 1, maxLength: 80 }), delta: Type.Integer({ minimum: -1_000_000, maximum: 1_000_000 }) }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { user: string; delta: number };
        const key = b.user.includes(':') ? b.user.toLowerCase() : `twitch:${b.user.toLowerCase()}`;
        return store.addPoints(key, b.user.split(':').pop()!, b.delta);
      });
      app.post('/api/v1/automation/points/reset', { preHandler: guards.mutate }, async (req) => {
        audit(req, 'automation.points_reset');
        return { removed: store.resetPoints() };
      });

      // --- Import / Export ------------------------------------------------------
      app.post('/api/v1/automation/export', { preHandler: guards.mutate, schema: { body: Type.Object({ actionIds: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 1000 })), commandIds: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 1000 })), name: Type.Optional(Type.String({ maxLength: 100 })), author: Type.Optional(Type.String({ maxLength: 100 })), description: Type.Optional(Type.String({ maxLength: 2000 })) }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { actionIds?: string[]; commandIds?: string[]; name?: string; author?: string; description?: string };
        const actions = store.actions().filter((a) => !b.actionIds || b.actionIds.includes(a.id));
        const ids = new Set(actions.map((a) => a.id));
        const bundle: AutomationBundle = {
          format: 'streamforge.automation',
          version: 1,
          exportedAt: new Date().toISOString(),
          name: b.name ?? 'Automazioni StreamForge',
          author: b.author ?? '',
          description: b.description ?? '',
          actions: actions.map(({ createdAt: _c, updatedAt: _u, ...a }) => a as ActionDef),
          triggers: store.triggers().filter((t) => ids.has(t.actionId)),
          queues: store.queues().filter((q) => actions.some((a) => a.queueId === q.id)),
          commands: store.commands().filter((c) => !b.commandIds || b.commandIds.includes(c.id)),
          timers: b.actionIds ? [] : store.timers(),
          schedules: b.actionIds ? [] : store.schedules(),
        };
        return bundle;
      });
      app.post('/api/v1/automation/import', { preHandler: guards.mutate, schema: { body: Type.Object({ bundle: Type.Unknown(), mode: Type.Union([Type.Literal('merge'), Type.Literal('copy')]) }, { additionalProperties: false }) } }, async (req) => {
        const { bundle: raw, mode } = req.body as { bundle: unknown; mode: 'merge' | 'copy' };
        const b = raw as Partial<AutomationBundle>;
        if (!b || b.format !== 'streamforge.automation' || b.version !== 1) throw new HttpError(400, 'invalid_input', 'Non è un file di automazioni StreamForge (formato o versione non riconosciuti)');
        const lists = ['actions', 'triggers', 'queues', 'commands', 'timers', 'schedules'] as const;
        for (const k of lists) if (b[k] !== undefined && !Array.isArray(b[k])) throw new HttpError(400, 'invalid_input', `Sezione ${k} non valida`);
        if ((b.actions?.length ?? 0) > 1000 || (b.triggers?.length ?? 0) > 5000) throw new HttpError(400, 'invalid_input', 'Bundle troppo grande');
        // In "copia" ogni elemento riceve un nuovo id (nessuna sovrascrittura); in "unisci" gli id esistenti vengono aggiornati.
        const remap = new Map<string, string>();
        const newId = (old: string) => {
          if (mode === 'merge') return old;
          if (!remap.has(old)) remap.set(old, ulid());
          return remap.get(old)!;
        };
        const result = { actions: 0, triggers: 0, queues: 0, commands: 0, timers: 0, schedules: 0 };
        ctx.db.transaction(() => {
          for (const q of b.queues ?? []) {
            const id = typeof q.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(q.id) ? q.id : 'imported';
            if (!store.queue(id)) {
              store.saveQueue({ id, name: String(q.name ?? id).slice(0, 60), blocking: q.blocking === true, paused: false });
              result.queues++;
            }
          }
          const qids = queueIds();
          for (const a of b.actions ?? []) {
            const clean = cleanAction({ ...a, id: newId(String(a.id)) }, qids);
            store.saveAction(clean);
            store.replaceTriggers(clean.id, []);
            result.actions++;
          }
          for (const t of b.triggers ?? []) {
            const actionId = mode === 'merge' ? String(t.actionId) : remap.get(String(t.actionId));
            if (!actionId || !store.action(actionId)) continue;
            store.saveTrigger(cleanTrigger({ ...t, id: mode === 'merge' ? t.id : ulid() }, actionId));
            result.triggers++;
          }
          for (const c of b.commands ?? []) {
            store.saveCommand(cleanCommand({ ...c, id: newId(String(c.id)) }));
            result.commands++;
          }
          for (const t of b.timers ?? []) {
            store.saveTimer(cleanTimer({ ...t, id: newId(String(t.id)) }));
            result.timers++;
          }
          for (const s of b.schedules ?? []) {
            store.saveSchedule(cleanSchedule({ ...s, id: newId(String(s.id)) }));
            result.schedules++;
          }
        });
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
        audit(req, 'automation.imported');
        return result;
      });
    },

    start() {
      engine.start();
      scheduler.start();
      engine.publish({ platform: 'system', type: 'started', sourceId: `started:${bootId}`, data: { version: ctx.config.version } });
    },

    async stop() {
      scheduler.stop();
      await engine.stop();
    },
  };
}
