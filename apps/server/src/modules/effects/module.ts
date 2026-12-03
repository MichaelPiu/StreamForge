import { effectsKeyAad as keyAad } from './static.ts';
import { Type } from 'typebox';
import { checkQuery } from '@streamforge/overlay-runtime/providers';
import {
  BUILTIN_VISUALS,
  DEFAULT_QUEUE_ID,
  SYNTH_PRESETS,
  newEffect,
  type EffectCommand,
  type EffectDef,
  type EffectsSettings,
  type MediaRef,
  type OverlayServerMessage,
  type SoundDef,
  type SubActionNode,
} from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { KeysLockedError } from '../../core/security/keys.ts';
import { ulid } from '../../core/ids.ts';
import type { OverlaysModule } from '../overlays/module.ts';
import type { AutomationModule } from '../automation/module.ts';
import { defaultCommand } from '../automation/commands.ts';
import type { RunCtx } from '../automation/engine.ts';
import { EFFECTS_MIGRATIONS, EffectsStore } from './store.ts';
import { EffectQueue, type EnqueueResult } from './queue.ts';
import type { StreamForgeOrigin } from '../../core/origin.ts';

/**
 * Interactive GIF & Sound Engine: effetti (GIF/immagini/video/visual integrati + suoni), coda,
 * comandi di chat e ricompense dei punti canale (generati come azioni del motore di automazione),
 * modalità richiesta GIF con moderazione, mixer, provider GIPHY/Tenor (chiavi cifrate).
 */

export interface EffectsModule extends AppModule {
  store: EffectsStore;
  queue: EffectQueue;
  /** Consegna diretta agli overlay effetti (Soundboard, M4): ritorna quanti client l'hanno ricevuta. */
  deliver(cmd: EffectCommand): number;
  /** Ack di job che non sono della coda effetti (Soundboard): il gestore ritorna true se è suo. */
  onForeignAck(fn: (eventId: string) => boolean): () => void;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const n = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : d);
const ENTER = ['pop', 'fade', 'slide-up', 'slide-down', 'zoom', 'spin', 'glitch', 'bounce', 'shake', 'none'] as const;
const FXS = ['none', 'shake', 'rgb-split', 'glow', 'rainbow', 'spin', 'pulse', 'flash'] as const;

function cleanMedia(v: unknown): MediaRef | null {
  if (!isObj(v)) return null;
  if (v.provider === 'local' && typeof v.assetId === 'string' && /^[0-9A-Z]{26}$/.test(v.assetId)) return { provider: 'local', assetId: v.assetId, ...(typeof v.mime === 'string' ? { mime: v.mime.slice(0, 60) } : {}) };
  if ((v.provider === 'giphy' || v.provider === 'tenor') && typeof v.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v.id)) return { provider: v.provider, id: v.id };
  if (v.provider === 'builtin' && typeof v.name === 'string' && (BUILTIN_VISUALS as readonly string[]).includes(v.name)) return { provider: 'builtin', name: v.name };
  return null;
}

function cleanSoundSrc(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  if (/^synth:[a-z-]+$/.test(v) && (SYNTH_PRESETS as readonly string[]).includes(v.slice(6))) return v;
  if (/^asset:[0-9A-Z]{26}$/.test(v)) return v;
  return null;
}

export function cleanEffect(raw: unknown, id?: string): EffectDef {
  if (!isObj(raw)) throw new HttpError(400, 'invalid_input', 'Effetto non valido');
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
  if (!name) throw new HttpError(400, 'invalid_input', 'Nome dell’effetto obbligatorio');
  const pos = isObj(raw.position) ? raw.position : {};
  const area = isObj(pos.area) ? pos.area : {};
  return newEffect({
    id: id ?? (typeof raw.id === 'string' && /^[0-9A-Z]{26}$/.test(raw.id) ? raw.id : ulid()),
    name,
    enabled: raw.enabled !== false,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim().toLowerCase().slice(0, 30)).filter(Boolean).slice(0, 20) : [],
    media: (Array.isArray(raw.media) ? raw.media : []).slice(0, 50).map(cleanMedia).filter((m): m is MediaRef => !!m),
    mediaPick: raw.mediaPick === 'sequential' ? 'sequential' : 'random',
    sounds: (Array.isArray(raw.sounds) ? raw.sounds : []).slice(0, 20).flatMap((s) => {
      const src = isObj(s) ? cleanSoundSrc(s.src) : null;
      return src && isObj(s) ? [{ src, volume: n(s.volume, 80, 0, 100), delayMs: n(s.delayMs, 0, 0, 10_000), fadeInMs: n(s.fadeInMs, 0, 0, 5000), fadeOutMs: n(s.fadeOutMs, 0, 0, 5000) }] : [];
    }),
    soundPick: raw.soundPick === 'sequential' || raw.soundPick === 'all' ? raw.soundPick : 'random',
    caption: typeof raw.caption === 'string' ? raw.caption.slice(0, 200) : '',
    position: {
      mode: pos.mode === 'random' || pos.mode === 'fullscreen' ? pos.mode : 'fixed',
      x: n(pos.x, 50, 0, 100),
      y: n(pos.y, 50, 0, 100),
      area: { x: n(area.x, 10, 0, 100), y: n(area.y, 10, 0, 100), w: n(area.w, 80, 1, 100), h: n(area.h, 80, 1, 100) },
    },
    size: n(raw.size, 30, 2, 100),
    rotation: n(raw.rotation, 0, -180, 180),
    opacity: n(raw.opacity, 1, 0.05, 1),
    durationMs: n(raw.durationMs, 5000, 500, 60_000),
    enter: (ENTER as readonly string[]).includes(String(raw.enter)) ? (raw.enter as EffectDef['enter']) : 'pop',
    exit: (ENTER as readonly string[]).includes(String(raw.exit)) ? (raw.exit as EffectDef['exit']) : 'fade',
    fx: (FXS as readonly string[]).includes(String(raw.fx)) ? (raw.fx as EffectDef['fx']) : 'none',
    loop: raw.loop !== false,
    maxRepeats: Math.trunc(n(raw.maxRepeats, 0, 0, 20)),
    priority: Math.trunc(n(raw.priority, 50, 0, 100)),
    exclusive: raw.exclusive === true,
  });
}


export function effectsModule(ctx: AppContext, deps: { overlays: OverlaysModule; automation: AutomationModule }): EffectsModule {
  const store = new EffectsStore(ctx.db);
  const { overlays, automation } = deps;

  // Il campo cifrato delle chiavi GIF è registrato da static.ts anche con il modulo disattivato.

  const providerKey = (id: 'giphy' | 'tenor'): string | null => {
    const r = store.keyRow(id);
    if (!r?.value_enc) return null;
    try {
      return ctx.keys.decrypt(r.value_enc, keyAad(id));
    } catch (e) {
      if (e instanceof KeysLockedError) return null;
      throw e;
    }
  };

  const configCommand = (): Extract<EffectCommand, { op: 'config' }> => {
    const s = store.settings();
    return { op: 'config', mixer: s.mixer, mode: s.mode, providers: { giphy: s.providers.giphy.enabled ? providerKey('giphy') : null, tenor: s.providers.tenor.enabled ? providerKey('tenor') : null } };
  };

  const foreignAck = new Set<(eventId: string) => boolean>();
  const deliverCmd = (cmd: EffectCommand): number => {
    let clients = 0;
    for (const id of overlays.overlaysWithMode('effects')) clients += overlays.command(id, { eventId: cmd.op === 'play' ? cmd.job.id : `fx-${ulid()}`, type: 'sf.effect', effect: cmd });
    return clients;
  };
  const queue = new EffectQueue({
    queues: ctx.queues,
    settings: () => store.settings(),
    persist: (j) => store.saveJob(j),
    onChange: (j) => {
      ctx.adminHub.broadcast({ type: 'effect_job', job: j });
      // L'evento effect_played porta l'origine di chi ha accodato l'effetto (protezione dai cicli).
      if (j.status === 'done') automation.engine.publish({ platform: 'system', type: 'effect_played', sourceId: `effect:${j.id}`, user: j.user ? { id: j.user, login: j.user, displayName: j.vars.user ?? j.user } : null, data: { effectId: j.effectId, effectName: j.effectName, jobId: j.id } }, effectOrigins.get(j.id) ?? enqueuing);
      if (!['pending_approval', 'queued', 'playing'].includes(j.status)) effectOrigins.delete(j.id);
    },
    deliver: (cmd) => deliverCmd(cmd),
  });

  /** Provenienza degli effetti accodati da un'automazione, fino alla fine della riproduzione. */
  const effectOrigins = new Map<string, StreamForgeOrigin>();
  let enqueuing: StreamForgeOrigin | null = null;
  const enqueueFx = (r: Parameters<EffectQueue['enqueue']>[0]): EnqueueResult => {
    const o = automation.engine.activeOrigin() ?? null;
    enqueuing = o;
    try {
      const res = queue.enqueue(r);
      if (o && res.job && ['pending_approval', 'queued', 'playing'].includes(res.job.status)) {
        effectOrigins.set(res.job.id, o);
        if (effectOrigins.size > 5000) effectOrigins.delete(effectOrigins.keys().next().value!);
      }
      return res;
    } finally {
      enqueuing = null;
    }
  };

  overlays.setEffectsHooks({
    config: (): OverlayServerMessage => ({ type: 'config', mode: 'effects', doc: null, state: { counts: { follows: 0, subs: 0, donations: 0, bits: 0 }, session: { follows: 0, subs: 0, donations: 0, bits: 0 }, recent: [], topDonor: null, leaderboard: [], vars: {} }, effects: configCommand() }),
    mixer: () => store.settings().mixer,
    onAck: (_overlayId, eventId) => {
      if (queue.complete(eventId, 'done')) return;
      for (const h of foreignAck) if (h(eventId)) return;
    },
  });

  const pushConfig = () => {
    for (const id of overlays.overlaysWithMode('effects')) overlays.sendConfig(id);
  };

  // --- Richieste degli spettatori ------------------------------------------------
  const roleAllowed = (who: EffectsSettings['requests']['who'], roles: string[]) => {
    if (who === 'everyone' || roles.includes('broadcaster')) return true;
    if (who === 'moderators') return roles.includes('moderator');
    if (who === 'subscribers') return roles.includes('subscriber') || roles.includes('moderator') || roles.includes('vip');
    return false;
  };

  const requestEffect = (text: string, ctxArgs: { user: string | null; platform: string | null; roles: string[]; source: string; vars: Record<string, string> }, opts: { provider?: string; soundId?: string; bypass?: boolean }) => {
    const s = store.settings();
    const r = s.requests;
    if (!r.enabled && !opts.bypass) return { ok: false as const, reason: 'Richieste di GIF disattivate' };
    if (!opts.bypass && !roleAllowed(r.who, ctxArgs.roles)) return { ok: false as const, reason: 'Richieste riservate' };
    const chk = checkQuery(text, { blocklist: r.blocklist, allowlist: r.source === 'categories' ? r.categories : r.allowlist, maxLength: r.maxQueryLength });
    if (!chk.ok) return { ok: false as const, reason: chk.reason };
    const sound = opts.soundId ? store.sound(opts.soundId) : null;
    const base = newEffect({ id: 'request', name: `Richiesta: ${chk.query}`, durationMs: s.defaultDurationMs, priority: s.defaultPriority, sounds: sound ? [{ src: sound.src, volume: sound.volume, delayMs: 0, fadeInMs: 0, fadeOutMs: 0 }] : [], caption: '{{user}}: {{query}}' });
    const provider = (opts.provider ?? r.provider) as 'giphy' | 'tenor' | 'local';
    let effect = base;
    let search: { provider: 'giphy' | 'tenor'; query: string; rating: string } | null = null;
    if (r.source === 'approved' || r.source === 'random' || r.source === 'local' || provider === 'local') {
      // Libreria approvata/locale: si sceglie tra effetti esistenti per nome o tag.
      const q = chk.query.toLowerCase();
      const pool = store.effects().filter((e) => e.enabled && e.media.length && (r.source === 'local' || provider === 'local' ? e.media.some((m) => m.provider === 'local') : true));
      const matches = r.source === 'random' ? pool : pool.filter((e) => e.name.toLowerCase().includes(q) || e.tags.includes(q));
      const pick = matches[Math.floor(Math.random() * matches.length)];
      if (!pick) return { ok: false as const, reason: 'Nessuna GIF approvata corrisponde alla richiesta' };
      effect = { ...pick, sounds: sound ? base.sounds : pick.sounds };
    } else {
      const key = providerKey(provider as 'giphy' | 'tenor');
      if (!key || !s.providers[provider as 'giphy' | 'tenor']?.enabled) return { ok: false as const, reason: `Provider ${provider} non configurato` };
      search = { provider: provider as 'giphy' | 'tenor', query: chk.query, rating: r.rating };
      store.addHistory(chk.query);
    }
    return enqueueFx({ effect, search, user: ctxArgs.user, platform: ctxArgs.platform, source: ctxArgs.source, vars: { ...ctxArgs.vars, query: chk.query }, needsApproval: r.approval && !opts.bypass, bypassLimits: opts.bypass });
  };

  // --- Sub-action ------------------------------------------------------------------
  const argsOf = (c: RunCtx) => ({
    user: String(c.args.get('userLogin') ?? '') || null,
    platform: String(c.args.get('platform') ?? '') || null,
    roles: (c.args.get('roles') as string[] | undefined) ?? [],
    source: `action:${c.action.name}`,
    vars: { user: String(c.args.get('user') ?? ''), target: String(c.args.get('targetUser') ?? ''), command: String(c.args.get('command') ?? ''), message: String(c.args.get('rawInput') ?? c.args.get('message') ?? ''), reward: String(c.args.get('rewardTitle') ?? '') },
  });
  const report = (c: RunCtx, r: { ok: boolean; reason?: string; job?: { id: string; status: string } }) => {
    c.args.set('effectQueued', r.ok);
    c.args.set('effectStatus', r.job?.status ?? (r.ok ? 'queued' : 'rejected'));
    c.args.set('effectReason', r.ok ? '' : (r.reason ?? ''));
    if (r.job) c.args.set('effectJobId', r.job.id);
  };
  const E = automation.engine;
  E.register('effects.play', (c, p) => {
    const id = c.sub(p.effectId);
    const e = store.effect(id) ?? store.effectByName(id);
    if (!e) throw new Error('Effetto non trovato');
    const a = argsOf(c);
    report(c, enqueueFx({ effect: e, user: a.user, platform: a.platform, source: a.source, vars: a.vars, priority: typeof p.priority === 'number' ? p.priority : undefined, bypassLimits: a.roles.includes('broadcaster') }));
  });
  E.register('effects.play_random', (c, p) => {
    const tag = c.sub(p.collection).trim().toLowerCase();
    const pool = store.effects().filter((e) => e.enabled && (e.tags.includes(tag) || e.name.toLowerCase() === tag));
    const e = pool[Math.floor(Math.random() * pool.length)];
    if (!e) throw new Error(`Nessun effetto nella collezione "${tag}"`);
    const a = argsOf(c);
    report(c, enqueueFx({ effect: e, user: a.user, platform: a.platform, source: a.source, vars: a.vars, priority: typeof p.priority === 'number' ? p.priority : undefined }));
  });
  E.register('effects.random', (c, p) => {
    const tag = c.sub(p.tag).trim().toLowerCase();
    const pool = store.effects().filter((e) => e.enabled && (!tag || e.tags.includes(tag)));
    const e = pool[Math.floor(Math.random() * pool.length)];
    if (!e) throw new Error('Nessun effetto disponibile');
    const a = argsOf(c);
    report(c, enqueueFx({ effect: e, user: a.user, platform: a.platform, source: a.source, vars: a.vars }));
  });
  E.register('effects.search', (c, p) => {
    const a = argsOf(c);
    const r = requestEffect(c.sub(p.query), a, { provider: typeof p.provider === 'string' ? p.provider : undefined, soundId: c.sub(p.soundId) || undefined, bypass: false });
    report(c, r);
  });
  const soundEffect = (s: SoundDef, volume: number): EffectDef => newEffect({ id: `sound-${s.id}`, name: `Suono: ${s.name}`, media: [], sounds: [{ src: s.src, volume, delayMs: 0, fadeInMs: 0, fadeOutMs: 0 }], durationMs: 2500 });
  E.register('effects.sound', (c, p) => {
    const s = store.sound(c.sub(p.soundId));
    if (!s) throw new Error('Suono non trovato');
    const a = argsOf(c);
    report(c, enqueueFx({ effect: soundEffect(s, c.num(p.volume, s.volume)), user: a.user, platform: a.platform, source: a.source, vars: a.vars, bypassLimits: true }));
  });
  E.register('effects.sound_pack', (c, p) => {
    const pack = c.sub(p.pack).trim().toLowerCase();
    const list = store.sounds().filter((s) => s.pack.toLowerCase() === pack);
    const s = list[Math.floor(Math.random() * list.length)];
    if (!s) throw new Error('Pacchetto di suoni vuoto o inesistente');
    const a = argsOf(c);
    report(c, enqueueFx({ effect: soundEffect(s, c.num(p.volume, s.volume)), user: a.user, platform: a.platform, source: a.source, vars: a.vars, bypassLimits: true }));
  });
  E.register('effects.stop', () => {
    queue.skip();
  });
  E.register('effects.stop_all', () => {
    queue.stopAll();
  });
  E.register('effects.clear_queue', () => {
    queue.clear();
  });
  E.register('effects.pause', (c, p) => {
    store.saveSettings({ ...store.settings(), paused: p.paused !== false });
    if (p.paused === false) queue.pump();
  });
  E.register('effects.set_volume', (c, p) => {
    const s = store.settings();
    store.saveSettings({ ...s, mixer: { ...s.mixer, master: Math.min(Math.max(c.num(p.volume, s.mixer.master), 0), 100) } });
    pushConfig();
  });
  E.register('effects.set_defaults', (c, p) => {
    const s = store.settings();
    const dur = c.sub(p.durationMs).trim();
    const pr = c.sub(p.priority).trim();
    store.saveSettings({ ...s, ...(dur ? { defaultDurationMs: Math.min(Math.max(Number(dur) || s.defaultDurationMs, 500), s.maxDurationMs) } : {}), ...(pr ? { defaultPriority: Math.min(Math.max(Number(pr) || 0, 0), 100) } : {}) });
  });
  E.register('effects.queue_state', (c, p) => {
    const prefix = c.sub(p.into).trim() || 'effects';
    const snap = queue.snapshot();
    c.args.set(`${prefix}Queued`, snap.queued.length);
    c.args.set(`${prefix}Playing`, snap.playing.length);
    c.args.set(`${prefix}Paused`, store.settings().paused);
  });

  // --- Collegamenti (comandi, ricompense, richieste) → azioni generate -----------------
  const buildBindingAction = (kind: 'command' | 'reward' | 'request', cfg: Record<string, unknown>, name: string): SubActionNode[] => {
    const nodes: SubActionNode[] = [];
    if (kind === 'request') nodes.push({ id: ulid(), type: 'effects.search', enabled: true, params: { query: '%rawInput%', provider: String(cfg.provider ?? 'giphy'), soundId: String(cfg.soundId ?? '') } });
    else if (cfg.collection) nodes.push({ id: ulid(), type: 'effects.play_random', enabled: true, params: { collection: String(cfg.collection), priority: Number(cfg.priority ?? 50) } });
    else nodes.push({ id: ulid(), type: 'effects.play', enabled: true, params: { effectId: String(cfg.effectId ?? ''), priority: Number(cfg.priority ?? 50) } });
    if (kind === 'reward' && cfg.manageRedemption === true) {
      // Solo per ricompense create da StreamForge: completata se l'effetto entra in coda, altrimenti rimborsata.
      nodes.push({ id: ulid(), type: 'logic.if', enabled: true, params: { left: '%effectQueued%', op: 'eq', right: 'True', ignoreCase: true }, children: [{ id: ulid(), type: 'twitch.redemption_status', enabled: true, params: { status: 'FULFILLED' } }], elseChildren: [{ id: ulid(), type: 'twitch.redemption_status', enabled: true, params: { status: 'CANCELED' } }] });
    }
    const replyOk = typeof cfg.replyOk === 'string' ? cfg.replyOk : '';
    const replyFail = typeof cfg.replyFail === 'string' ? cfg.replyFail : '';
    if (replyOk || replyFail) {
      nodes.push({ id: ulid(), type: 'logic.if', enabled: true, params: { left: '%effectQueued%', op: 'eq', right: 'True', ignoreCase: true }, children: replyOk ? [{ id: ulid(), type: 'chat.send', enabled: true, params: { platform: 'source', message: replyOk } }] : [], elseChildren: replyFail ? [{ id: ulid(), type: 'chat.send', enabled: true, params: { platform: 'source', message: replyFail } }] : [] });
    }
    void name;
    return nodes;
  };

  return {
    name: 'effects',
    dependsOn: ['overlays', 'automation'],
    migrations: EFFECTS_MIGRATIONS,
    store,
    queue,
    deliver: deliverCmd,
    onForeignAck(fn) {
      foreignAck.add(fn);
      return () => foreignAck.delete(fn);
    },

    init() {
      const { app, guards } = ctx;
      const Id = Type.Object({ id: Type.String({ maxLength: 60 }) });
      const audit = (req: { session: { user: { id: string } } | null; ip: string }, action: string, target?: string | null) => ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action, target: target ?? null, ip: req.ip });

      app.get('/api/v1/effects', { preHandler: guards.auth }, async () => ({ effects: store.effects(), sounds: store.sounds(), settings: store.settings(), bindings: store.bindings(), builtins: BUILTIN_VISUALS, synths: SYNTH_PRESETS }));
      app.put('/api/v1/effects/items/:id', { preHandler: guards.mutate, schema: { params: Id, body: Type.Unknown() } }, async (req) => {
        const { id } = req.params as { id: string };
        const e = cleanEffect(req.body, id === 'new' ? undefined : id);
        store.saveEffect(e);
        return e;
      });
      app.delete('/api/v1/effects/items/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => ({ ok: store.deleteEffect((req.params as { id: string }).id) }));
      app.post('/api/v1/effects/items/:id/test', { preHandler: guards.mutate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { params: Id } }, async (req) => {
        const e = store.effect((req.params as { id: string }).id);
        if (!e) throw new HttpError(404, 'not_found', 'Effetto non trovato');
        const r = enqueueFx({ effect: e, user: req.session!.user.username, platform: 'system', source: 'test:dashboard', vars: { user: req.session!.user.username, target: 'tester', command: '!test', message: 'test' }, bypassLimits: true });
        return r.ok ? { ok: true, job: r.job } : { ok: false, reason: r.reason };
      });
      app.put('/api/v1/effects/sounds/:id', { preHandler: guards.mutate, schema: { params: Id, body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60 }), pack: Type.String({ maxLength: 60 }), src: Type.String({ maxLength: 60 }), volume: Type.Number({ minimum: 0, maximum: 100 }), tags: Type.Optional(Type.Array(Type.String({ maxLength: 30 }), { maxItems: 20 })) }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: string };
        const b = req.body as Omit<SoundDef, 'id'>;
        const src = cleanSoundSrc(b.src);
        if (!src) throw new HttpError(400, 'invalid_input', 'Sorgente audio non valida (synth:<preset> o asset:<id>)');
        if (src.startsWith('asset:')) {
          const a = overlays.studio.asset(src.slice(6));
          if (!a || a.cls !== 'audio') throw new HttpError(400, 'invalid_input', 'La risorsa non è un file audio');
        }
        const s: SoundDef = { id: id === 'new' ? ulid() : id, name: b.name, pack: b.pack || 'Personali', src, volume: b.volume, tags: b.tags ?? [] };
        store.saveSound(s);
        return s;
      });
      app.delete('/api/v1/effects/sounds/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => ({ ok: store.deleteSound((req.params as { id: string }).id) }));
      app.post('/api/v1/effects/sounds/:id/test', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
        const s = store.sound((req.params as { id: string }).id);
        if (!s) throw new HttpError(404, 'not_found', 'Suono non trovato');
        const r = enqueueFx({ effect: soundEffect(s, s.volume), source: 'test:dashboard', bypassLimits: true });
        return { ok: r.ok, reason: r.ok ? null : r.reason };
      });

      app.put('/api/v1/effects/settings', { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req) => {
        const cur = store.settings();
        const b = isObj(req.body) ? req.body : {};
        const rq = isObj(b.requests) ? b.requests : {};
        const mx = isObj(b.mixer) ? b.mixer : {};
        const ch = isObj(b.chaos) ? b.chaos : {};
        const pv = isObj(b.providers) ? b.providers : {};
        const list = (v: unknown, max = 200) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, 60)).filter(Boolean).slice(0, max) : undefined);
        const next: EffectsSettings = {
          ...cur,
          mode: (['sequential', 'stack', 'random-position', 'fullscreen', 'chaos'] as const).find((m) => m === b.mode) ?? cur.mode,
          maxQueue: Math.trunc(n(b.maxQueue, cur.maxQueue, 1, 500)),
          maxConcurrent: Math.trunc(n(b.maxConcurrent, cur.maxConcurrent, 1, 10)),
          maxDurationMs: n(b.maxDurationMs, cur.maxDurationMs, 1000, 60_000),
          defaultDurationMs: n(b.defaultDurationMs, cur.defaultDurationMs, 500, 60_000),
          defaultPriority: Math.trunc(n(b.defaultPriority, cur.defaultPriority, 0, 100)),
          globalCooldownMs: n(b.globalCooldownMs, cur.globalCooldownMs, 0, 3_600_000),
          userCooldownMs: n(b.userCooldownMs, cur.userCooldownMs, 0, 3_600_000),
          dedupWindowMs: n(b.dedupWindowMs, cur.dedupWindowMs, 0, 600_000),
          overflow: b.overflow === 'replace-lowest' ? 'replace-lowest' : b.overflow === 'drop' ? 'drop' : cur.overflow,
          paused: typeof b.paused === 'boolean' ? b.paused : cur.paused,
          chaos: { maxConcurrent: Math.trunc(n(ch.maxConcurrent, cur.chaos.maxConcurrent, 1, 12)), maxPerMinute: Math.trunc(n(ch.maxPerMinute, cur.chaos.maxPerMinute, 1, 120)) },
          mixer: { master: n(mx.master, cur.mixer.master, 0, 100), alerts: n(mx.alerts, cur.mixer.alerts, 0, 100), effects: n(mx.effects, cur.mixer.effects, 0, 100), max: n(mx.max, cur.mixer.max, 0, 100) },
          requests: {
            enabled: typeof rq.enabled === 'boolean' ? rq.enabled : cur.requests.enabled,
            source: (['free', 'categories', 'approved', 'random', 'local'] as const).find((x) => x === rq.source) ?? cur.requests.source,
            categories: list(rq.categories, 50) ?? cur.requests.categories,
            blocklist: list(rq.blocklist, 500) ?? cur.requests.blocklist,
            allowlist: list(rq.allowlist, 500) ?? cur.requests.allowlist,
            rating: (['g', 'pg', 'pg-13'] as const).find((x) => x === rq.rating) ?? cur.requests.rating,
            approval: typeof rq.approval === 'boolean' ? rq.approval : cur.requests.approval,
            who: (['everyone', 'subscribers', 'moderators', 'broadcaster'] as const).find((x) => x === rq.who) ?? cur.requests.who,
            maxQueryLength: Math.trunc(n(rq.maxQueryLength, cur.requests.maxQueryLength, 3, 100)),
            provider: (['giphy', 'tenor', 'local'] as const).find((x) => x === rq.provider) ?? cur.requests.provider,
          },
          providers: {
            giphy: { enabled: isObj(pv.giphy) && typeof pv.giphy.enabled === 'boolean' ? pv.giphy.enabled : cur.providers.giphy.enabled, hasKey: false },
            tenor: { enabled: isObj(pv.tenor) && typeof pv.tenor.enabled === 'boolean' ? pv.tenor.enabled : cur.providers.tenor.enabled, hasKey: false },
          },
        };
        store.saveSettings(next);
        pushConfig();
        if (!next.paused) queue.pump();
        audit(req, 'effects.settings_changed');
        return store.settings();
      });

      // Chiavi API: inviate una volta, salvate cifrate, mai restituite per intero tranne che alla
      // dashboard che le usa per le ricerche dal client (come richiesto da GIPHY).
      app.put('/api/v1/effects/providers/:id/key', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.Union([Type.Literal('giphy'), Type.Literal('tenor')]) }), body: Type.Object({ key: Type.String({ minLength: 10, maxLength: 200, pattern: '^[A-Za-z0-9_-]+$' }) }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: 'giphy' | 'tenor' };
        const { key } = req.body as { key: string };
        store.setKeyRow(id, ctx.keys.encrypt(key, keyAad(id)), key.slice(-4));
        const s = store.settings();
        store.saveSettings({ ...s, providers: { ...s.providers, [id]: { enabled: true, hasKey: true } } });
        pushConfig();
        audit(req, 'effects.provider_key_set', id);
        return { ok: true, hint: key.slice(-4) };
      });
      app.delete('/api/v1/effects/providers/:id/key', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.Union([Type.Literal('giphy'), Type.Literal('tenor')]) }) } }, async (req) => {
        const { id } = req.params as { id: 'giphy' | 'tenor' };
        store.deleteKey(id);
        pushConfig();
        audit(req, 'effects.provider_key_deleted', id);
        return { ok: true };
      });
      app.get('/api/v1/effects/providers/keys', { preHandler: guards.auth }, async (_req, reply) => {
        reply.header('Cache-Control', 'no-store');
        const s = store.settings();
        return { giphy: s.providers.giphy.enabled ? providerKey('giphy') : null, tenor: s.providers.tenor.enabled ? providerKey('tenor') : null, hints: { giphy: store.keyRow('giphy')?.hint ?? null, tenor: store.keyRow('tenor')?.hint ?? null } };
      });

      app.get('/api/v1/effects/gifs', { preHandler: guards.auth }, async () => ({ favorites: store.favorites(), history: store.history() }));
      app.put('/api/v1/effects/gifs/favorites', { preHandler: guards.mutate, schema: { body: Type.Object({ provider: Type.Union([Type.Literal('giphy'), Type.Literal('tenor')]), id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,80}$' }), title: Type.String({ maxLength: 140 }), on: Type.Boolean() }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { provider: string; id: string; title: string; on: boolean };
        store.setFavorite(b.provider, b.id, b.title, b.on);
        return { ok: true };
      });

      // --- Coda ------------------------------------------------------------------------
      app.get('/api/v1/effects/queue', { preHandler: guards.auth }, async () => ({ ...queue.snapshot(), history: store.jobs(100), paused: store.settings().paused }));
      app.post('/api/v1/effects/queue/:action', { preHandler: guards.mutate, schema: { params: Type.Object({ action: Type.Union(['pause', 'resume', 'clear', 'skip', 'stop_all'].map((a) => Type.Literal(a))) }) } }, async (req) => {
        const { action } = req.params as { action: string };
        if (action === 'pause' || action === 'resume') {
          store.saveSettings({ ...store.settings(), paused: action === 'pause' });
          if (action === 'resume') queue.pump();
        } else if (action === 'clear') queue.clear();
        else if (action === 'skip') queue.skip();
        else queue.stopAll();
        audit(req, `effects.queue_${action}`);
        return { ok: true, ...queue.snapshot() };
      });
      app.post('/api/v1/effects/queue/jobs/:id', { preHandler: guards.mutate, schema: { params: Id, body: Type.Object({ op: Type.Union([Type.Literal('approve'), Type.Literal('reject'), Type.Literal('remove'), Type.Literal('skip'), Type.Literal('priority')]), priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })) }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: string };
        const b = req.body as { op: string; priority?: number };
        const ok = b.op === 'approve' ? queue.approve(id, true) : b.op === 'reject' ? queue.approve(id, false) : b.op === 'remove' ? queue.remove(id) : b.op === 'skip' ? !!queue.skip(id) : queue.setPriority(id, b.priority ?? 50);
        if (!ok) throw new HttpError(404, 'not_found', 'Job non trovato');
        return { ok };
      });

      // --- Comandi, ricompense, richieste ------------------------------------------------
      app.post('/api/v1/effects/bindings', { preHandler: guards.mutate, schema: { body: Type.Object({
        kind: Type.Union([Type.Literal('command'), Type.Literal('reward'), Type.Literal('request')]),
        name: Type.String({ minLength: 1, maxLength: 60 }),
        // comando: alias e opzioni; ricompensa: id/titolo della ricompensa Twitch
        aliases: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { maxItems: 10 })),
        rewardId: Type.Optional(Type.String({ maxLength: 80 })),
        rewardTitle: Type.Optional(Type.String({ maxLength: 80 })),
        effectId: Type.Optional(Type.String({ maxLength: 60 })),
        collection: Type.Optional(Type.String({ maxLength: 30 })),
        provider: Type.Optional(Type.String({ maxLength: 10 })),
        soundId: Type.Optional(Type.String({ maxLength: 60 })),
        priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
        roles: Type.Optional(Type.Array(Type.String({ maxLength: 20 }), { maxItems: 5 })),
        platforms: Type.Optional(Type.Array(Type.String({ maxLength: 20 }), { maxItems: 3 })),
        cost: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
        globalCooldownSec: Type.Optional(Type.Integer({ minimum: 0, maximum: 86_400 })),
        userCooldownSec: Type.Optional(Type.Integer({ minimum: 0, maximum: 86_400 })),
        maxPerUser: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
        maxTotal: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
        replyOk: Type.Optional(Type.String({ maxLength: 300 })),
        replyFail: Type.Optional(Type.String({ maxLength: 300 })),
        manageRedemption: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }) } }, async (req, reply) => {
        const b = req.body as Record<string, unknown> & { kind: 'command' | 'reward' | 'request'; name: string };
        if (b.kind !== 'request' && !b.effectId && !b.collection) throw new HttpError(400, 'invalid_input', 'Scegli un effetto o una collezione');
        if (b.effectId && !store.effect(String(b.effectId))) throw new HttpError(400, 'invalid_input', 'Effetto non trovato');
        if (b.kind === 'reward' && !b.rewardId && !b.rewardTitle) throw new HttpError(400, 'invalid_input', 'Indica la ricompensa (id o titolo)');
        const actionId = ulid();
        const bindingId = ulid();
        let ref = '';
        ctx.db.transaction(() => {
          automation.store.saveAction({ id: actionId, name: `Effetto · ${b.name}`, group: 'Effetti interattivi', queueId: DEFAULT_QUEUE_ID, enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 1000, onError: 'continue', timeoutMs: 30_000, subActions: buildBindingAction(b.kind, b, b.name) });
          if (b.kind === 'reward') {
            ref = String(b.rewardId ?? b.rewardTitle);
            automation.store.saveTrigger({ id: ulid(), actionId, type: 'event.channel_points', enabled: true, criteria: { platform: 'twitch', ...(b.rewardId ? { rewardId: b.rewardId } : { rewardTitle: b.rewardTitle }) } });
          } else {
            const cmd = defaultCommand({
              id: ulid(),
              name: b.name,
              group: 'Effetti interattivi',
              aliases: (b.aliases as string[] | undefined)?.length ? (b.aliases as string[]) : [`!${b.name.toLowerCase().replace(/[^a-z0-9]/g, '')}`],
              roles: ((b.roles as string[] | undefined) ?? []).filter((r) => ['broadcaster', 'moderator', 'vip', 'subscriber'].includes(r)),
              platforms: ((b.platforms as string[] | undefined) ?? []).filter((p) => ['twitch', 'youtube', 'kick'].includes(p)),
              cost: Number(b.cost ?? 0),
              globalCooldownSec: Number(b.globalCooldownSec ?? 0),
              userCooldownSec: Number(b.userCooldownSec ?? 30),
              maxPerUser: Number(b.maxPerUser ?? 0),
              maxTotal: Number(b.maxTotal ?? 0),
            });
            automation.store.saveCommand(cmd);
            ref = cmd.id;
            automation.store.saveTrigger({ id: ulid(), actionId, type: 'command', enabled: true, criteria: { commandId: cmd.id } });
          }
          store.saveBinding({ id: bindingId, kind: b.kind, ref, actionId, config: b });
        });
        audit(req, 'effects.binding_created', bindingId);
        return reply.code(201).send({ id: bindingId, actionId, ref });
      });
      app.delete('/api/v1/effects/bindings/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
        const r = store.deleteBinding((req.params as { id: string }).id);
        if (!r) throw new HttpError(404, 'not_found', 'Collegamento non trovato');
        automation.store.deleteAction(r.actionId);
        if (r.kind !== 'reward') automation.store.deleteCommand(r.ref);
        return { ok: true };
      });
    },

    start() {
      store.seedDefaults();
      store.closeStale();
      store.pruneJobs(30 * 86_400_000);
    },

    stop() {
      queue.dispose();
    },
  };
}
