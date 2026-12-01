import { Type } from 'typebox';
import {
  MOD_FILTERS,
  MOD_LIMITS,
  MOD_STEP_KINDS,
  TRUST_LEVELS,
  type ModOverviewDto,
  type ModRule,
  type ModSettings,
  type ModStep,
  type StreamEvent,
  type TrustLevel,
} from '@streamforge/shared';
import type { FastifyRequest } from 'fastify';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { ulid } from '../../core/ids.ts';
import type { AutomationModule } from '../automation/module.ts';
import type { RunCtx } from '../automation/engine.ts';
import { ModerationEngine, ModerationError, type ChatAction } from './engine.ts';
import { ruleProblem } from './filters.ts';
import { ModerationStore } from './store.ts';

/**
 * Chat moderation module (M3, docs/M3_ARCHITECTURE.md). Optional: when it is off it is not
 * imported, so no bus listener, no lane and no routes exist.
 */

export interface ModerationModule extends AppModule {
  store: ModerationStore;
  engine: ModerationEngine;
}

const CHAT_PLATFORMS = ['twitch', 'youtube', 'kick'] as const;
const CHAT_ACTIONS: ChatAction[] = ['chat.delete_message', 'chat.warn', 'chat.timeout', 'chat.ban', 'chat.unban'];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const clampInt = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), min), max) : d);
const strList = (v: unknown, max: number, len = 100) => (Array.isArray(v) ? v.map((x) => String(x).trim().slice(0, len)).filter(Boolean).slice(0, max) : []);

export function cleanStep(v: unknown): ModStep {
  if (!isObj(v) || !(MOD_STEP_KINDS as readonly string[]).includes(String(v.kind))) throw new HttpError(400, 'invalid_input', 'Passo della scala non valido');
  const kind = v.kind as ModStep['kind'];
  return kind === 'timeout' ? { kind, seconds: clampInt(v.seconds, 60, 1, MOD_LIMITS.maxTimeoutSec) } : { kind };
}

function cleanParams(filter: ModRule['filter'], p: unknown): Record<string, unknown> {
  const o = isObj(p) ? p : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (Array.isArray(v)) out[k] = strList(v, MOD_LIMITS.maxTerms);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.min(Math.max(v, 0), 100_000);
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, filter === 'regex' ? 200 : 500);
  }
  return out;
}

/** Validates a rule from the API. A ladder containing `ban` must be saved with `confirmBan`. */
export function cleanRule(raw: unknown, id: string, prev: ModRule | null): ModRule {
  if (!isObj(raw)) throw new HttpError(400, 'invalid_input', 'Regola non valida');
  const filter = String(raw.filter) as ModRule['filter'];
  if (!(MOD_FILTERS as readonly string[]).includes(filter)) throw new HttpError(400, 'invalid_input', 'Filtro sconosciuto');
  const name = String(raw.name ?? '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'invalid_input', 'Nome obbligatorio');
  const steps = Array.isArray(raw.steps) ? raw.steps.slice(0, MOD_LIMITS.maxSteps).map(cleanStep) : [];
  if (!steps.length) throw new HttpError(400, 'invalid_input', 'Serve almeno un passo nella scala delle azioni');
  if (steps.some((s) => s.kind === 'ban') && raw.confirmBan !== true && !prev?.steps.some((s) => s.kind === 'ban')) {
    throw new HttpError(400, 'confirm_ban', 'Una regola che può bannare automaticamente va confermata esplicitamente');
  }
  const now = new Date().toISOString();
  const rule: ModRule = {
    id,
    name,
    enabled: raw.enabled !== false,
    filter,
    params: cleanParams(filter, raw.params),
    // A new rule starts in observation unless the caller asks otherwise explicitly.
    mode: raw.mode === 'enforce' ? 'enforce' : 'observe',
    steps,
    windowSec: clampInt(raw.windowSec, 600, 10, MOD_LIMITS.maxWindowSec),
    exemptRoles: strList(raw.exemptRoles, 5, 20).filter((r) => ['vip', 'subscriber'].includes(r)),
    platforms: strList(raw.platforms, 3, 20).filter((p) => (CHAT_PLATFORMS as readonly string[]).includes(p)),
    priority: clampInt(raw.priority, 0, -1000, 1000),
    reason: String(raw.reason ?? '').trim().slice(0, 300),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
  const problem = ruleProblem(rule);
  if (problem) throw new HttpError(400, 'invalid_input', problem);
  return rule;
}

export function moderationModule(ctx: AppContext, deps: { automation: AutomationModule }): ModerationModule {
  const store = new ModerationStore(ctx.db);
  const actor = (req: FastifyRequest) => req.session!.user.username;
  const audit = (req: FastifyRequest | null, action: string, target: string | null, details: Record<string, unknown> = {}) =>
    ctx.audit.record({ actorType: req ? 'user' : 'system', actorId: req?.session?.user.id ?? null, action, target, details, ip: req?.ip ?? null });

  const capabilities = (platform: string): string[] => {
    const dto = ctx.integrations.dto(platform);
    if (!dto || (dto.status !== 'connected' && dto.status !== 'degraded')) return [];
    return CHAT_ACTIONS.filter((a) => dto.capabilities.includes(`actions:${a}`));
  };

  const engine = new ModerationEngine({
    store,
    log: ctx.log,
    queues: ctx.queues,
    ports: {
      capabilities,
      invoke: (platform, action, params) => ctx.integrations.invoke(platform, action, params),
      publish: (e) => {
        try {
          ctx.bus.publish({ platform: 'system', ...e });
        } catch (err) {
          ctx.log.warn({ err }, 'Evento di moderazione non pubblicato');
        }
      },
      notify: (m) => ctx.adminHub.broadcast({ type: 'moderation', ...m }),
      audit: (action, target, details) => audit(null, action, target, details),
    },
  });

  let unlisten: (() => void) | null = null;

  const platformOf = (c: RunCtx, p: Record<string, unknown>) => {
    const sel = String(p.platform ?? 'source');
    const src = String(c.args.get('platform') ?? 'twitch');
    return sel === 'source' ? ((CHAT_PLATFORMS as readonly string[]).includes(src) ? src : 'twitch') : sel;
  };
  const loginOf = (c: RunCtx, p: Record<string, unknown>) => c.sub(p.user).replace(/^@/, '').trim().toLowerCase();

  return {
    name: 'moderation',
    dependsOn: ['auth', 'automation'],
    store,
    engine,
    init() {
      const { app, guards } = ctx;
      const { engine: auto } = deps.automation;

      // --- Sub-actions for the M2 engine ---------------------------------------------
      auto.register('moderation.set_trust', async (c, p) => {
        const login = loginOf(c, p);
        if (!login) throw new Error('Utente mancante');
        const trust = (TRUST_LEVELS as readonly string[]).includes(String(p.trust)) ? (p.trust as TrustLevel) : 'normal';
        const platform = platformOf(c, p);
        store.setUser({ platform, login, trust }, 'automazione');
        audit(null, 'moderation.trust_changed', `${platform}:${login.toLowerCase()}`, { trust, by: 'automation', actionId: c.action.id, actionName: c.action.name, runId: c.runId });
      });
      auto.register('moderation.permit_link', async (c, p) => {
        const login = loginOf(c, p);
        if (!login) throw new Error('Utente mancante');
        engine.permit(platformOf(c, p), login, c.num(p.seconds, 60));
      });
      auto.register('moderation.reset_strikes', async (c, p) => {
        const login = loginOf(c, p);
        if (login) c.args.set('strikesReset', engine.resetStrikes(platformOf(c, p), login));
      });

      // --- API --------------------------------------------------------------------------
      const RuleId = Type.Object({ id: Type.String({ pattern: '^[0-9A-Za-z_-]{1,40}$' }) });
      const Platform = Type.Union(CHAT_PLATFORMS.map((p) => Type.Literal(p)));
      const Login = Type.String({ minLength: 1, maxLength: 60, pattern: '^@?[A-Za-z0-9_.-]+$' });

      app.get('/api/v1/moderation', { preHandler: guards.auth }, async (): Promise<ModOverviewDto> => ({
        settings: store.settings(),
        rules: store.rules(),
        capabilities: Object.fromEntries(CHAT_PLATFORMS.map((p) => [p, capabilities(p)])),
      }));

      app.put(
        '/api/v1/moderation/settings',
        {
          preHandler: guards.mutate,
          schema: {
            body: Type.Object(
              {
                mode: Type.Optional(Type.Union([Type.Literal('observe'), Type.Literal('enforce')])),
                breakerPerMinute: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
                maxAutoTimeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: MOD_LIMITS.maxTimeoutSec })),
                exemptVip: Type.Optional(Type.Boolean()),
                blockedAction: Type.Optional(Type.Unknown()),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const b = req.body as Partial<ModSettings>;
          const patch: Partial<ModSettings> = { ...b };
          if (b.blockedAction !== undefined) {
            patch.blockedAction = cleanStep(b.blockedAction);
            if (patch.blockedAction.kind === 'ban') throw new HttpError(400, 'invalid_input', 'Per gli utenti bloccati il ban automatico non è ammesso: usa timeout o eliminazione');
          }
          // Turning enforce on (again) is a person's decision: it also clears the breaker.
          if (b.mode === 'enforce') patch.trippedAt = null;
          const settings = store.saveSettings(patch);
          audit(req, 'moderation.settings_changed', null, { ...b });
          ctx.adminHub.broadcast({ type: 'moderation', settings });
          return settings;
        },
      );

      app.put('/api/v1/moderation/rules/:id', { preHandler: guards.mutate, schema: { params: RuleId, body: Type.Unknown() } }, async (req) => {
        const { id } = req.params as { id: string };
        const prev = store.rule(id);
        if (!prev && store.rules().length >= MOD_LIMITS.maxRules) throw new HttpError(400, 'invalid_input', `Massimo ${MOD_LIMITS.maxRules} regole`);
        const rule = store.saveRule(cleanRule(req.body, id, prev));
        audit(req, prev ? 'moderation.rule_updated' : 'moderation.rule_created', id, { name: rule.name, filter: rule.filter, mode: rule.mode, steps: rule.steps });
        return rule;
      });
      app.post('/api/v1/moderation/rules', { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req) => {
        if (store.rules().length >= MOD_LIMITS.maxRules) throw new HttpError(400, 'invalid_input', `Massimo ${MOD_LIMITS.maxRules} regole`);
        const rule = store.saveRule(cleanRule(req.body, ulid(), null));
        audit(req, 'moderation.rule_created', rule.id, { name: rule.name, filter: rule.filter, mode: rule.mode, steps: rule.steps });
        return rule;
      });
      app.delete('/api/v1/moderation/rules/:id', { preHandler: guards.mutate, schema: { params: RuleId } }, async (req) => {
        const { id } = req.params as { id: string };
        const ok = store.deleteRule(id);
        if (ok) audit(req, 'moderation.rule_deleted', id);
        return { ok };
      });

      // Test box: evaluation without side effects (no strikes, no history, no action, no log).
      app.post(
        '/api/v1/moderation/test',
        { preHandler: guards.mutate, schema: { body: Type.Object({ platform: Type.Optional(Platform), message: Type.String({ maxLength: 2000 }), login: Type.Optional(Login), roles: Type.Optional(Type.Array(Type.String({ maxLength: 20 }), { maxItems: 5 })), emotes: Type.Optional(Type.Integer({ minimum: 0, maximum: 500 })) }, { additionalProperties: false }) } },
        async (req) => {
          const b = req.body as { platform?: string; message: string; login?: string; roles?: string[]; emotes?: number };
          const login = (b.login ?? 'prova').replace(/^@/, '').toLowerCase();
          return engine.evaluate({ platform: (b.platform ?? 'twitch') as StreamEvent['platform'], user: { id: login, login, displayName: login }, message: b.message, data: { roles: b.roles ?? ['viewer'], emotes: b.emotes ?? 0 }, test: false }, false);
        },
      );

      app.get(
        '/api/v1/moderation/log',
        { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })), before: Type.Optional(Type.String({ maxLength: 40 })), platform: Type.Optional(Platform), user: Type.Optional(Login) }) } },
        async (req) => store.log(req.query as { limit?: number; before?: string; platform?: string; user?: string }),
      );
      app.post('/api/v1/moderation/log/:id/undo', { preHandler: guards.mutate, schema: { params: RuleId } }, async (req) => {
        const { id } = req.params as { id: string };
        try {
          const u = await engine.undo(id, actor(req));
          audit(req, 'moderation.undo', id, { status: u.status });
          return u;
        } catch (e) {
          if (e instanceof ModerationError) throw new HttpError(e.status, e.status === 404 ? 'not_found' : 'conflict', e.message);
          throw e;
        }
      });

      app.get(
        '/api/v1/moderation/stats',
        { preHandler: guards.auth, schema: { querystring: Type.Object({ hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 * 90 })) }) } },
        async (req) => {
          const hours = (req.query as { hours?: number }).hours ?? 24;
          return { ...store.stats(new Date(Date.now() - hours * 3600_000).toISOString(), engine.messagesSeen, engine.breakerTrips), state: engine.stateSize(), engineSince: engine.since };
        },
      );

      app.get('/api/v1/moderation/users', { preHandler: guards.auth }, async () => store.users());
      app.put(
        '/api/v1/moderation/users/:platform/:login',
        { preHandler: guards.mutate, schema: { params: Type.Object({ platform: Platform, login: Login }), body: Type.Object({ trust: Type.Union(TRUST_LEVELS.map((t) => Type.Literal(t))), note: Type.Optional(Type.String({ maxLength: 300 })), displayName: Type.Optional(Type.String({ maxLength: 60 })) }, { additionalProperties: false }) } },
        async (req) => {
          const { platform, login } = req.params as { platform: string; login: string };
          const b = req.body as { trust: TrustLevel; note?: string; displayName?: string };
          const u = store.setUser({ platform, login: login.replace(/^@/, ''), ...b }, actor(req));
          const entry = store.addLog({ platform, userLogin: u.login, userName: u.displayName || u.login, ruleId: null, ruleName: null, filter: null, action: 'trust', seconds: null, mode: 'manual', status: 'ok', detail: `livello: ${b.trust}`, excerpt: null, eventId: null, messageId: null, actor: actor(req) });
          ctx.adminHub.broadcast({ type: 'moderation', entry });
          audit(req, 'moderation.trust_changed', `${platform}:${u.login}`, { trust: b.trust });
          return u;
        },
      );
      app.delete('/api/v1/moderation/users/:platform/:login', { preHandler: guards.mutate, schema: { params: Type.Object({ platform: Platform, login: Login }) } }, async (req) => {
        const { platform, login } = req.params as { platform: string; login: string };
        const ok = store.deleteUser(platform, login.replace(/^@/, ''));
        if (ok) audit(req, 'moderation.trust_changed', `${platform}:${login.toLowerCase()}`, { trust: 'normal' });
        return { ok };
      });

      // Manual actions (moderators included). A ban needs `confirm: true`.
      app.post(
        '/api/v1/moderation/actions',
        {
          preHandler: guards.mutate,
          config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
          schema: {
            body: Type.Object(
              {
                platform: Platform,
                user: Login,
                displayName: Type.Optional(Type.String({ maxLength: 60 })),
                action: Type.Union([Type.Literal('delete'), Type.Literal('warn'), Type.Literal('timeout'), Type.Literal('ban'), Type.Literal('unban')]),
                seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: MOD_LIMITS.maxTimeoutSec })),
                messageId: Type.Optional(Type.String({ maxLength: 100 })),
                reason: Type.Optional(Type.String({ maxLength: 500 })),
                confirm: Type.Optional(Type.Boolean()),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const b = req.body as { platform: string; user: string; displayName?: string; action: 'delete' | 'warn' | 'timeout' | 'ban' | 'unban'; seconds?: number; messageId?: string; reason?: string; confirm?: boolean };
          if (b.action === 'ban' && b.confirm !== true) throw new HttpError(400, 'confirm_ban', 'Il ban va confermato esplicitamente');
          if (b.action === 'delete' && !b.messageId) throw new HttpError(400, 'invalid_input', 'Id del messaggio mancante');
          if (b.action === 'warn' && !b.reason?.trim()) throw new HttpError(400, 'invalid_input', 'L’avviso richiede un motivo');
          const step = b.action === 'unban' ? ({ kind: 'unban' } as const) : b.action === 'timeout' ? { kind: 'timeout' as const, seconds: b.seconds ?? 600 } : { kind: b.action };
          const entry = await engine.manual({ platform: b.platform, login: b.user.replace(/^@/, '').toLowerCase(), displayName: b.displayName, step, messageId: b.messageId ?? null, reason: b.reason, actor: actor(req) });
          audit(req, `moderation.manual_${b.action}`, `${b.platform}:${b.user.toLowerCase()}`, { status: entry.status, seconds: b.seconds ?? null });
          return entry;
        },
      );
    },
    start() {
      unlisten = ctx.bus.onEvent((e) => engine.onEvent(e));
      ctx.chatPolicy = { blocksCommands: (platform, login) => store.trust(platform, login) === 'blocked' };
    },
    stop() {
      unlisten?.();
      unlisten = null;
      ctx.chatPolicy = undefined;
      engine.stop();
      ctx.queues.remove('moderation');
    },
  };
}
