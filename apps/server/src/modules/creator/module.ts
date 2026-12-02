import { Type } from 'typebox';
import {
  CREATOR_LIMITS,
  GOAL_METRICS,
  type CreatorProfile,
  type CreatorSettings,
  type GoalDef,
  type NowPlaying,
  type SupporterPeriod,
} from '@streamforge/shared';
import type { FastifyRequest } from 'fastify';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { ulid } from '../../core/ids.ts';
import type { AutomationModule } from '../automation/module.ts';
import type { RunCtx } from '../automation/engine.ts';
import type { OverlaysModule } from '../overlays/module.ts';
import { requireApiKey } from '../extapi/module.ts';
import { CreatorError, CreatorService, MAX_CREATOR_CHAIN } from './service.ts';
import { CreatorStore } from './store.ts';

/**
 * Modulo Creator Tools (M5, docs/M5_ARCHITECTURE.md §4). Facoltativo e spento per impostazione
 * predefinita: spento non viene importato (nessuna rotta, nessun sottoscrittore, nessun compito).
 * Non ha pagine pubbliche: l'overlay riceve i dati con il proprio token, la dashboard con la sessione,
 * i programmi esterni con una chiave API che ha il permesso `creator:*` esplicito.
 */

export interface CreatorModule extends AppModule {
  store: CreatorStore;
  service: CreatorService;
}

export const CREATOR_SUBSCRIBER = 'creator';
const OWNER = 'creator';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max: number, d = '') => (typeof v === 'string' ? v.trim().slice(0, max) : d);
const num = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : d);
const bad = (msg: string) => new HttpError(400, 'invalid_input', msg);
const date = (v: unknown): string | null => (typeof v === 'string' && v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
/** Solo file caricati nella libreria dello Studio: nessuna immagine esterna. */
const assetRef = (v: unknown): string => {
  const s = str(v, 40);
  if (!s) return '';
  if (!/^asset:[0-9A-Z]{26}$/.test(s)) throw bad('Immagine non valida: usa un file caricato nella libreria (asset:<id>)');
  return s;
};
const httpsUrl = (v: unknown): string => {
  const s = str(v, 300);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw bad(`Link non valido: ${s.slice(0, 60)}`);
  }
  if (u.protocol !== 'https:' || u.username || u.password) throw bad('I link devono essere https e senza credenziali');
  return u.toString();
};
const currencyCode = (v: unknown): string | null => {
  const s = str(v, 10).toUpperCase();
  return /^[A-Z]{3}$/.test(s) ? s : null;
};

export function cleanGoal(b: unknown, id: string, settings: CreatorSettings): GoalDef {
  const o = isObj(b) ? b : {};
  const name = str(o.name, 80);
  if (!name) throw bad('Nome obbligatorio');
  const metric = (GOAL_METRICS as readonly string[]).includes(String(o.metric)) ? (o.metric as GoalDef['metric']) : null;
  if (!metric) throw bad('Metrica non valida');
  const target = num(o.target, 0, 0, CREATOR_LIMITS.maxTarget);
  if (!(target > 0)) throw bad('Il target deve essere maggiore di zero');
  const period = ['stream', 'since', 'range', 'all'].includes(String(o.period)) ? (o.period as GoalDef['period']) : 'stream';
  const startsAt = period === 'since' || period === 'range' ? date(o.startsAt) : null;
  const endsAt = period === 'range' ? date(o.endsAt) : null;
  if ((period === 'since' || period === 'range') && !startsAt) throw bad('Indica la data di inizio');
  if (period === 'range' && (!endsAt || endsAt <= startsAt!)) throw bad('La fine deve seguire l’inizio');
  const given = typeof o.currency === 'string' && o.currency.trim() !== '';
  const currency = metric === 'donations' ? (given ? currencyCode(o.currency) : currencyCode(settings.supporters.currency)) : null;
  if (metric === 'donations' && !currency) throw bad('Valuta non valida (codice ISO di 3 lettere)');
  const raw = Array.isArray(o.milestones) ? o.milestones : [];
  const milestones = [...new Set(raw.map((m) => Number(m)).filter((m) => Number.isFinite(m) && m > 0 && m < target))].sort((a, b) => a - b);
  if (milestones.length > CREATOR_LIMITS.maxMilestones) throw bad(`Massimo ${CREATOR_LIMITS.maxMilestones} traguardi`);
  return { id, name, metric, currency, target, period, startsAt, endsAt, milestones, showInOverlay: o.showInOverlay !== false, enabled: o.enabled !== false };
}

export function cleanProfile(b: unknown): CreatorProfile {
  const o = isObj(b) ? b : {};
  const links = Array.isArray(o.links) ? o.links : [];
  if (links.length > CREATOR_LIMITS.maxLinks) throw bad(`Massimo ${CREATOR_LIMITS.maxLinks} link`);
  const sched = Array.isArray(o.schedule) ? o.schedule : [];
  if (sched.length > 21) throw bad('Massimo 21 fasce orarie');
  const hhmm = (v: unknown) => {
    const s = str(v, 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw bad('Orario non valido (HH:MM)');
    return s;
  };
  return {
    displayName: str(o.displayName, 60),
    avatar: assetRef(o.avatar),
    bio: str(o.bio, 300),
    links: links.map((l) => {
      const x = isObj(l) ? l : {};
      const label = str(x.label, 40);
      if (!label) throw bad('Ogni link ha bisogno di un’etichetta');
      return { platform: str(x.platform, 20).toLowerCase().replace(/[^a-z0-9_-]/g, ''), label, url: httpsUrl(x.url) };
    }),
    schedule: sched.map((t) => {
      const x = isObj(t) ? t : {};
      const day = Math.trunc(num(x.day, -1, -1, 6));
      if (day < 0) throw bad('Giorno non valido');
      return { day, start: hhmm(x.start), end: hhmm(x.end), title: str(x.title, 60) };
    }),
  };
}

export function cleanNowPlaying(b: unknown, source: string): Omit<NowPlaying, 'startedAt'> {
  const o = isObj(b) ? b : {};
  const title = str(o.title, 120);
  if (!title) throw bad('Titolo obbligatorio');
  return { title, artist: str(o.artist, 120), cover: assetRef(o.cover), durationSec: Math.trunc(num(o.durationSec, 0, 0, 24 * 3600)), source: source.slice(0, 60) };
}

export function cleanSettings(b: unknown, cur: CreatorSettings): CreatorSettings {
  const o = isObj(b) ? b : {};
  const sp = isObj(o.supporters) ? o.supporters : {};
  const w = isObj(sp.weights) ? sp.weights : {};
  const g = isObj(o.goals) ? o.goals : {};
  const c = cur.supporters;
  const currency = sp.currency === undefined ? c.currency : currencyCode(sp.currency);
  if (!currency) throw bad('Valuta non valida (codice ISO di 3 lettere)');
  return {
    supporters: {
      weights: {
        donationUnit: num(w.donationUnit, c.weights.donationUnit, 0, 1000),
        bitsPer100: num(w.bitsPer100, c.weights.bitsPer100, 0, 1000),
        sub: num(w.sub, c.weights.sub, 0, 1000),
        gift: num(w.gift, c.weights.gift, 0, 1000),
      },
      currency,
      retentionDays: Math.trunc(num(sp.retentionDays, c.retentionDays, CREATOR_LIMITS.minRetentionDays, CREATOR_LIMITS.maxRetentionDays)),
      countTestEvents: typeof sp.countTestEvents === 'boolean' ? sp.countTestEvents : c.countTestEvents,
    },
    goals: { countTestEvents: typeof g.countTestEvents === 'boolean' ? g.countTestEvents : cur.goals.countTestEvents },
  };
}

export function creatorModule(ctx: AppContext, deps: { automation: AutomationModule; overlays: OverlaysModule }): CreatorModule {
  const store = new CreatorStore(ctx.db);
  const auto = deps.automation.engine;
  const ledger = deps.automation.store.ledger;
  // Controllo "c'è un trigger di avanzamento?": letto al massimo una volta ogni 5 s.
  let triggerCache = { at: 0, has: false };
  const service = new CreatorService(store, {
    db: ctx.db,
    publish: (e) => auto.publish(e),
    hasTrigger: (type) => {
      const now = Date.now();
      if (now - triggerCache.at > 5000) triggerCache = { at: now, has: deps.automation.store.triggersOfTypes([type]).some((t) => t.enabled !== false) };
      return triggerCache.has;
    },
    notify: (topic, id) => ctx.adminHub.broadcast({ type: 'creator', topic, ...(id ? { id } : {}) }),
    refreshOverlays: () => deps.overlays.refreshState(),
    // D-57: un solo compito rinviato alla volta, tolto con gli altri allo spegnimento del modulo.
    later: (ms, fn) => void ctx.scheduler.after(OWNER, 'supporters-refresh', ms, fn),
    now: () => Date.now(),
  });

  const who = (req: FastifyRequest) => req.session!.user.username;
  const audit = (req: FastifyRequest | null, action: string, target: string | null, details: Record<string, unknown> = {}) =>
    ctx.audit.record({ actorType: req?.session ? 'user' : 'system', actorId: req?.session?.user.id ?? null, action, target, details, ...(req ? { ip: req.ip } : {}) });
  const wrap = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof CreatorError) throw new HttpError(e.status, e.code, e.message);
      throw e;
    }
  };

  /** Obiettivo da id o nome (sotto-azioni). */
  const findGoal = (ref: string) => {
    const r = ref.trim();
    const g = store.goal(r) ?? store.goals().find((x) => x.def.name.toLowerCase() === r.toLowerCase());
    if (!g) throw new Error(`Obiettivo non trovato: ${r}`);
    return g;
  };
  const chainOf = (c: RunCtx) => Number(c.args.get('__chain') ?? 0);

  return {
    name: 'creator',
    dependsOn: ['auth', 'automation', 'overlays'],
    store,
    service,
    init() {
      const { app, guards, bus } = ctx;
      bus.subscribe(CREATOR_SUBSCRIBER, (e) => service.onEvent(e));

      // --- Sotto-azioni (M2) ----------------------------------------------------------------
      auto.register('creator.goal_get', (c, p) => {
        const g = service.dto(findGoal(c.sub(p.goal)));
        const prefix = c.sub(p.into).trim() || 'goal';
        c.args.set(`${prefix}Name`, g.name);
        c.args.set(`${prefix}Value`, g.value);
        c.args.set(`${prefix}Target`, g.target);
        c.args.set(`${prefix}Percent`, g.target > 0 ? Math.min(100, Math.floor((g.value / g.target) * 100)) : 0);
        c.args.set(`${prefix}Reached`, !!g.reachedAt);
      });
      auto.register('creator.goal_adjust', (c, p) => {
        const g = findGoal(c.sub(p.goal));
        const amount = Number(c.sub(p.amount ?? '1'));
        if (!Number.isFinite(amount)) throw new Error('Quantità non valida');
        const chain = chainOf(c);
        if (chain >= MAX_CREATOR_CHAIN) throw new Error(`Catena di obiettivi troppo lunga (${MAX_CREATOR_CHAIN}): possibile ricorsione`);
        const r = service.adjust(g.def.id, amount, `action:${c.action.name}`.slice(0, 80), chain);
        audit(null, 'creator.goal_adjusted', g.def.id, { delta: amount, value: r.value, by: 'automation', actionId: c.action.id });
        c.args.set('goalValue', r.value);
      });
      auto.register('creator.goal_reset', (c, p) => {
        const g = findGoal(c.sub(p.goal));
        const chain = chainOf(c);
        if (chain >= MAX_CREATOR_CHAIN) throw new Error(`Catena di obiettivi troppo lunga (${MAX_CREATOR_CHAIN}): possibile ricorsione`);
        service.reset(g.def.id, `action:${c.action.name}`.slice(0, 80), chain);
        audit(null, 'creator.goal_reset', g.def.id, { by: 'automation', actionId: c.action.id });
      });
      auto.register('creator.now_playing_set', (c, p) => {
        const np = service.setNowPlaying(cleanNowPlaying({ title: c.sub(p.title), artist: c.sub(p.artist), durationSec: Number(c.sub(p.durationSec ?? '0')) || 0, cover: c.sub(p.cover ?? '') }, `action:${c.action.name}`));
        audit(null, 'creator.now_playing_set', null, { title: np?.title ?? '', by: 'automation', actionId: c.action.id });
        c.args.set('nowPlaying', np ? `${np.artist ? `${np.artist} — ` : ''}${np.title}` : '');
      });
      auto.register('creator.now_playing_clear', (c) => {
        service.setNowPlaying(null);
        audit(null, 'creator.now_playing_cleared', null, { by: 'automation', actionId: c.action.id });
      });
      auto.register('creator.top_supporters', (c, p) => {
        const period = (['stream', 'week', 'month', 'all'] as const).includes(p.period as SupporterPeriod) ? (p.period as SupporterPeriod) : 'stream';
        const limit = Math.min(Math.max(Number(p.limit ?? 3), 1), 25);
        const prefix = c.sub(p.into).trim() || 'supporter';
        const list = service.topSupporters(period, limit);
        list.forEach((s, i) => {
          c.args.set(`${prefix}${i + 1}`, s.displayName);
          c.args.set(`${prefix}${i + 1}Score`, s.score);
        });
        c.args.set(`${prefix}Text`, list.map((s, i) => `${i + 1}. ${s.displayName}`).join(' · '));
      });

      // --- API della dashboard ----------------------------------------------------------
      const Id = Type.Object({ id: Type.String({ pattern: '^[0-9A-Za-z_-]{1,40}$' }) });
      const Period = Type.Union(['stream', 'week', 'month', 'all'].map((x) => Type.Literal(x)));

      app.get('/api/v1/creator', { preHandler: guards.auth }, async () => ({
        goals: service.goals(),
        nowPlaying: store.nowPlaying(),
        profile: store.profile(),
        settings: service.settings(),
        supporterRows: store.countSupporterRows(),
        streamStart: store.streamStart(),
      }));
      app.put('/api/v1/creator/settings', { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req) => {
        const s = cleanSettings(req.body, service.settings());
        store.saveSettings(s);
        service.invalidateSupporters();
        audit(req, 'creator.settings_changed', null, { retentionDays: s.supporters.retentionDays, currency: s.supporters.currency });
        ctx.adminHub.broadcast({ type: 'creator', topic: 'settings' });
        deps.overlays.refreshState();
        return s;
      });

      // Obiettivi
      app.put('/api/v1/creator/goals/:id', { preHandler: guards.mutate, schema: { params: Id, body: Type.Unknown() } }, async (req) => {
        const { id } = req.params as { id: string };
        if (id !== 'new' && !store.goal(id)) throw new HttpError(404, 'not_found', 'Obiettivo non trovato');
        const d = cleanGoal(req.body, id === 'new' ? ulid() : id, service.settings());
        const g = wrap(() => service.saveGoal(d, who(req)));
        audit(req, 'creator.goal_saved', g.id, { name: g.name, metric: g.metric, target: g.target, period: g.period });
        return g;
      });
      app.delete('/api/v1/creator/goals/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
        const { id } = req.params as { id: string };
        const ok = service.deleteGoal(id);
        if (ok) audit(req, 'creator.goal_deleted', id);
        return { ok };
      });
      app.get('/api/v1/creator/goals/:id/history', { preHandler: guards.auth, schema: { params: Id } }, async (req) => store.history((req.params as { id: string }).id));
      app.post('/api/v1/creator/goals/:id/recount', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
        const { id } = req.params as { id: string };
        const g = wrap(() => service.recount(id, who(req)));
        audit(req, 'creator.goal_recounted', id, { value: g.value });
        return g;
      });
      app.post(
        '/api/v1/creator/goals/:id/adjust',
        { preHandler: guards.mutate, schema: { params: Id, body: Type.Object({ delta: Type.Number({ minimum: -CREATOR_LIMITS.maxTarget, maximum: CREATOR_LIMITS.maxTarget }), reason: Type.Optional(Type.String({ maxLength: 300 })) }, { additionalProperties: false }) } },
        async (req) => {
          const { id } = req.params as { id: string };
          const b = req.body as { delta: number; reason?: string };
          const g = wrap(() => service.adjust(id, b.delta, who(req)));
          audit(req, 'creator.goal_adjusted', id, { delta: b.delta, value: g.value, reason: b.reason ?? '' });
          return g;
        },
      );
      app.post('/api/v1/creator/goals/:id/reset', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
        const { id } = req.params as { id: string };
        const g = wrap(() => service.reset(id, who(req)));
        audit(req, 'creator.goal_reset', id);
        return g;
      });

      // Supporter (dati personali: lettura, cancellazione per utente o totale)
      app.get('/api/v1/creator/supporters', { preHandler: guards.auth, schema: { querystring: Type.Object({ period: Type.Optional(Period), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }) } }, async (req) => {
        const q = req.query as { period?: SupporterPeriod; limit?: number };
        return service.topSupporters(q.period ?? 'stream', q.limit ?? 20);
      });
      app.delete('/api/v1/creator/supporters/:user', { preHandler: guards.mutate, schema: { params: Type.Object({ user: Type.String({ minLength: 1, maxLength: 120, pattern: '^(\\*|[a-z0-9_-]+:[A-Za-z0-9_.@-]+)$' }) }) } }, async (req) => {
        const { user } = req.params as { user: string };
        const n = service.deleteSupporter(user);
        audit(req, 'creator.supporters_deleted', user === '*' ? null : user, { rows: n, all: user === '*' });
        return { deleted: n };
      });

      // Now Playing
      app.put('/api/v1/creator/now-playing', { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req) => {
        const np = service.setNowPlaying(cleanNowPlaying(req.body, `dashboard:${who(req)}`));
        audit(req, 'creator.now_playing_set', null, { title: np?.title ?? '' });
        return np;
      });
      app.delete('/api/v1/creator/now-playing', { preHandler: guards.mutate }, async (req) => {
        service.setNowPlaying(null);
        audit(req, 'creator.now_playing_cleared', null);
        return { ok: true };
      });

      // Profilo
      app.put('/api/v1/creator/profile', { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req) => {
        const p = cleanProfile(req.body);
        store.saveProfile(p);
        audit(req, 'creator.profile_changed', null, { links: p.links.length, schedule: p.schedule.length });
        ctx.adminHub.broadcast({ type: 'creator', topic: 'profile' });
        deps.overlays.refreshState();
        return p;
      });

      // --- API esterna (solo con il modulo «Plugin e API esterna» attivo) ---------------------
      if (ctx.modules.isEnabled('extapi')) {
        const rl = { rateLimit: { max: 120, timeWindow: '1 minute' } };
        app.put('/api/ext/v1/creator/now-playing', { config: rl, schema: { body: Type.Unknown() } }, async (req) => {
          const k = requireApiKey(ctx.db, req, 'creator:now_playing');
          const np = service.setNowPlaying(cleanNowPlaying(req.body, `api:${k.name}`));
          ctx.audit.record({ actorType: 'system', actorId: null, action: 'creator.now_playing_set', target: null, details: { title: np?.title ?? '', key: k.name, apiKeyId: k.id }, ip: req.ip });
          return np;
        });
        app.delete('/api/ext/v1/creator/now-playing', { config: rl }, async (req) => {
          const k = requireApiKey(ctx.db, req, 'creator:now_playing');
          service.setNowPlaying(null);
          ctx.audit.record({ actorType: 'system', actorId: null, action: 'creator.now_playing_cleared', target: null, details: { key: k.name, apiKeyId: k.id }, ip: req.ip });
          return { ok: true };
        });
        app.post(
          '/api/ext/v1/creator/goals/:id/adjust',
          { config: rl, schema: { params: Type.Object({ id: Type.String({ maxLength: 80 }) }), body: Type.Object({ delta: Type.Number({ minimum: -CREATOR_LIMITS.maxTarget, maximum: CREATOR_LIMITS.maxTarget }) }, { additionalProperties: false }) } },
          async (req) => {
            const k = requireApiKey(ctx.db, req, 'creator:goal_adjust');
            const { id } = req.params as { id: string };
            const b = req.body as { delta: number };
            const ref = store.goal(id) ?? store.goals().find((g) => g.def.name.toLowerCase() === id.toLowerCase());
            if (!ref) throw new HttpError(404, 'not_found', 'Obiettivo non trovato');
            const g = wrap(() => service.adjust(ref.def.id, b.delta, `api:${k.name}`));
            ctx.audit.record({ actorType: 'system', actorId: null, action: 'creator.goal_adjusted', target: ref.def.id, details: { delta: b.delta, value: g.value, key: k.name, apiKeyId: k.id }, ip: req.ip });
            return g;
          },
        );
      }
    },
    start() {
      deps.overlays.setCreatorHook((need) => service.overlayState(need));
      ledger.onPosted = (entry) => queueMicrotask(() => {
        // Il movimento potrebbe appartenere a una transazione poi annullata: si conta solo se esiste.
        if (ctx.db.get('SELECT 1 AS x FROM points_ledger WHERE id = ?', [entry.id])) service.onLedger(entry);
      });
      // Cancellazione automatica dei supporter oltre la conservazione: all'avvio e poi ogni 6 ore.
      ctx.scheduler.every(OWNER, 'supporters-retention', 6 * 3600_000, () => {
        const n = service.pruneSupporters();
        if (n) ctx.audit.record({ actorType: 'system', action: 'creator.supporters_pruned', target: null, details: { rows: n, retentionDays: service.settings().supporters.retentionDays } });
      }, 30_000);
    },
    stop() {
      ctx.scheduler.cancelOwner(OWNER);
      deps.overlays.setCreatorHook(null);
      ledger.onPosted = null;
    },
  };
}
