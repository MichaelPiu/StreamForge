import { Type } from 'typebox';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import type { Connector, ConnectorContext } from '../../core/integrations.ts';
import { HttpError } from '../../api/http.ts';
import { INTEGRATION_MIGRATIONS, IntegrationConfigStore } from '../../integrations/config-store.ts';
import { TWITCH_ENDPOINTS, TWITCH_SCOPES, TwitchConnector, TwitchError } from '../../integrations/twitch/connector.ts';
import { ObsConnector } from '../../integrations/obs/connector.ts';
import type { AutomationEngine, RunCtx } from '../automation/engine.ts';
import { freshOrigin, stripReserved, withOrigin } from '../../core/origin.ts';

/**
 * Integrazioni reali (Twitch, OBS Studio, Desktop Bridge): configurazione dalla dashboard,
 * collegamento all'Integration Registry e sub-action che le usano.
 * YouTube e Kick: vedi docs/STREAMERBOT_FEATURE_PARITY.md (non incluse in questa milestone).
 */

/** Desktop Bridge: una pagina della dashboard aperta sul PC (Web MIDI, sintesi/riconoscimento vocale, gamepad). */
class BridgeConnector implements Connector {
  manifest = { id: 'bridge', name: 'Desktop Bridge', capabilities: ['events:midi', 'events:voice', 'events:hotkey', 'events:gamepad', 'actions:bridge.notify', 'actions:bridge.midi_out', 'actions:bridge.speak'] };
  ctx: ConnectorContext | null = null;
  lastSeen = 0;
  features: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  send: (cmd: { op: 'notify' | 'midi_out' | 'speak'; params: Record<string, string | number> }) => void = () => {};
  start(ctx: ConnectorContext) {
    this.ctx = ctx;
    ctx.setStatus('disconnected', 'Apri la pagina Desktop Bridge sul PC');
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  /** Ogni heartbeat riarma un solo timeout: senza pagina Bridge aperta non c'è alcun timer. */
  heartbeat(features: string[]) {
    const was = this.lastSeen;
    this.lastSeen = Date.now();
    this.features = features;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.lastSeen = 0;
      this.ctx?.setStatus('disconnected', 'Pagina Desktop Bridge chiusa');
    }, 45_000);
    this.timer.unref();
    if (!was) this.ctx?.setStatus('connected', features.length ? `Funzioni: ${features.join(', ')}` : null);
  }
  info() {
    return { account: this.features.length ? this.features.join(', ') : null, configured: true };
  }
  async invoke(action: string, p: Record<string, unknown>) {
    const op = action.replace('bridge.', '') as 'notify' | 'midi_out' | 'speak';
    const params: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(p)) if (typeof v === 'string' || typeof v === 'number') params[k] = typeof v === 'string' ? v.slice(0, 1000) : v;
    this.send({ op, params });
    return { sent: true };
  }
}

export interface IntegrationsModule extends AppModule {
  config: IntegrationConfigStore;
  twitch: TwitchConnector;
  obs: ObsConnector;
  bridge: BridgeConnector;
}

function endpointsFromEnv(): typeof TWITCH_ENDPOINTS {
  // Solo per i test automatici con server Twitch simulato (mai documentato come impostazione utente).
  const e = process.env;
  return { id: e.SF_TEST_TWITCH_ID_URL ?? TWITCH_ENDPOINTS.id, api: e.SF_TEST_TWITCH_API_URL ?? TWITCH_ENDPOINTS.api, eventsub: e.SF_TEST_TWITCH_EVENTSUB_URL ?? TWITCH_ENDPOINTS.eventsub };
}

export function integrationsModule(ctx: AppContext, opts: { enabled?: (id: 'twitch' | 'obs' | 'bridge') => boolean } = {}): IntegrationsModule {
  const on = opts.enabled ?? (() => true);
  const config = new IntegrationConfigStore(ctx.db, ctx.keys);
  const twitch = new TwitchConnector(config, endpointsFromEnv(), ctx.outbound);
  const obs = new ObsConnector(config);
  const bridge = new BridgeConnector();
  bridge.send = (command) => ctx.adminHub.broadcast({ type: 'bridge', command });

  return {
    name: 'integrations',
    dependsOn: ['auth'],
    migrations: INTEGRATION_MIGRATIONS,
    config,
    twitch,
    obs,
    bridge,

    init() {
      const { app, guards, integrations } = ctx;
      // Un'integrazione disattivata non viene registrata: nessun avvio, nessuna connessione, nessun timer.
      // Le sue rotte rispondono 404 (filtro per prefisso in app.ts).
      if (on('twitch')) integrations.register(twitch);
      else integrations.markDisabled('twitch', 'Twitch');
      if (on('obs')) integrations.register(obs);
      else integrations.markDisabled('obs', 'OBS Studio');
      if (on('bridge')) integrations.register(bridge);
      else integrations.markDisabled('bridge', 'Desktop Bridge');
      integrations.onStatus((dto) => ctx.adminHub.broadcast({ type: 'integration', integration: dto }));
      const audit = (req: { session: { user: { id: string } } | null; ip: string }, action: string) => ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action, ip: req.ip });
      const tw = (e: unknown): never => {
        if (e instanceof TwitchError) throw new HttpError(e.status >= 400 && e.status < 500 ? 400 : 502, 'twitch', e.message);
        throw e;
      };

      app.get('/api/v1/integrations/twitch', { preHandler: guards.auth }, async () => {
        const c = twitch.config();
        return { clientId: c.clientId, account: c.displayName || null, login: c.login || null, scopes: c.scopes, requiredScopes: TWITCH_SCOPES, status: integrations.status('twitch') };
      });
      app.put('/api/v1/integrations/twitch', { preHandler: guards.mutate, schema: { body: Type.Object({ clientId: Type.String({ pattern: '^[a-z0-9]{20,40}$' }) }, { additionalProperties: false }) } }, async (req) => {
        twitch.setClientId((req.body as { clientId: string }).clientId);
        audit(req, 'integration.twitch_client_set');
        return { ok: true };
      });
      app.post('/api/v1/integrations/twitch/device', { preHandler: guards.mutate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async () => {
        try {
          return await twitch.startDeviceFlow();
        } catch (e) {
          return tw(e);
        }
      });
      app.post('/api/v1/integrations/twitch/device/poll', { preHandler: guards.mutate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
        try {
          const r = await twitch.pollDeviceFlow();
          if (r.status === 'authorized') {
            audit(req, 'integration.twitch_connected');
            await integrations.restart('twitch');
          }
          return r;
        } catch (e) {
          return tw(e);
        }
      });
      app.post('/api/v1/integrations/twitch/disconnect', { preHandler: guards.mutate }, async (req) => {
        twitch.disconnect();
        await integrations.restart('twitch');
        audit(req, 'integration.twitch_disconnected');
        return { ok: true };
      });
      app.get('/api/v1/integrations/twitch/rewards', { preHandler: guards.auth }, async () => {
        try {
          return await integrations.invoke('twitch', 'twitch.rewards', {});
        } catch (e) {
          if (e instanceof TwitchError) return tw(e);
          throw new HttpError(409, 'unavailable', e instanceof Error ? e.message : String(e));
        }
      });
      app.post('/api/v1/integrations/twitch/rewards', { preHandler: guards.mutate, schema: { body: Type.Object({ title: Type.String({ minLength: 1, maxLength: 45 }), cost: Type.Integer({ minimum: 1, maximum: 10_000_000 }), prompt: Type.Optional(Type.String({ maxLength: 200 })), userInput: Type.Optional(Type.Boolean()), cooldownSec: Type.Optional(Type.Integer({ minimum: 0, maximum: 604_800 })) }, { additionalProperties: false }) } }, async (req) => {
        try {
          const r = await integrations.invoke('twitch', 'twitch.create_reward', req.body as Record<string, unknown>);
          audit(req, 'integration.twitch_reward_created');
          return r;
        } catch (e) {
          if (e instanceof TwitchError) return tw(e);
          throw new HttpError(409, 'unavailable', e instanceof Error ? e.message : String(e));
        }
      });

      app.get('/api/v1/integrations/obs', { preHandler: guards.auth }, async () => {
        const c = obs.config();
        return { ...c, hasPassword: !!config.secret('obs', 'password'), status: integrations.status('obs'), version: obs.version };
      });
      app.put('/api/v1/integrations/obs', { preHandler: guards.mutate, schema: { body: Type.Object({ host: Type.String({ maxLength: 255, pattern: '^[A-Za-z0-9.:\\[\\]-]*$' }), port: Type.Integer({ minimum: 1, maximum: 65535 }), enabled: Type.Boolean(), password: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])) }, { additionalProperties: false }) } }, async (req) => {
        obs.save(req.body as { host: string; port: number; enabled: boolean; password?: string | null });
        await integrations.restart('obs');
        audit(req, 'integration.obs_saved');
        return { ok: true };
      });
      app.post('/api/v1/integrations/obs/test', { preHandler: guards.mutate }, async () => obs.test());

      app.post('/api/v1/chat/send', { preHandler: guards.mutate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { body: Type.Object({ platform: Type.Union([Type.Literal('twitch'), Type.Literal('youtube'), Type.Literal('kick')]), message: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { platform: string; message: string };
        try {
          // Messaggio della dashboard: è di StreamForge, la sua eco non attiva i trigger di chat (salvo opt-in).
          await withOrigin(freshOrigin('dashboard'), () => integrations.invoke(b.platform, 'chat.send', { message: b.message }));
        } catch (e) {
          if (e instanceof TwitchError) return tw(e);
          throw new HttpError(409, 'unavailable', e instanceof Error ? e.message : String(e));
        }
        return { ok: true };
      });
      app.post('/api/v1/bridge/heartbeat', { preHandler: guards.mutate, schema: { body: Type.Object({ features: Type.Array(Type.String({ maxLength: 20 }), { maxItems: 10 }) }, { additionalProperties: false }) } }, async (req) => {
        bridge.heartbeat((req.body as { features: string[] }).features);
        return { ok: true };
      });
      app.post('/api/v1/bridge/event', { preHandler: guards.mutate, config: { rateLimit: { max: 300, timeWindow: '1 minute' } }, schema: { body: Type.Object({ type: Type.Union([Type.Literal('midi'), Type.Literal('voice'), Type.Literal('hotkey'), Type.Literal('gamepad')]), data: Type.Record(Type.String({ maxLength: 20 }), Type.Union([Type.String({ maxLength: 200 }), Type.Number(), Type.Boolean()])) }, { additionalProperties: false }) } }, async (req) => {
        const b = req.body as { type: string; data: Record<string, unknown> };
        bridge.heartbeat(bridge.features);
        ctx.bus.publish({ platform: 'bridge', type: b.type, user: { id: req.session!.user.id, login: req.session!.user.username, displayName: req.session!.user.username }, data: stripReserved(b.data) });
        return { ok: true };
      });
    },
  };
}

/** Sub-action che usano le integrazioni: errore chiaro se l'integrazione non è collegata. */
export function registerIntegrationSubActions(engine: AutomationEngine, ctx: AppContext): void {
  const inv = (id: string, action: string, p: Record<string, unknown>) => ctx.integrations.invoke(id, action, p);
  const platformOf = (c: RunCtx, p: Record<string, unknown>) => {
    const sel = String(p.platform ?? 'source');
    const src = String(c.args.get('platform') ?? 'twitch');
    return sel === 'source' ? (['twitch', 'youtube', 'kick'].includes(src) ? src : 'twitch') : sel;
  };
  engine.register('chat.send', async (c, p) => {
    await inv(platformOf(c, p), 'chat.send', { message: c.sub(p.message), replyTo: p.reply === true ? c.args.get('messageId') : null });
  });
  const tw = (type: string, map: (c: RunCtx, p: Record<string, unknown>) => Record<string, unknown>) => engine.register(type, async (c, p) => {
    const r = await inv('twitch', type, map(c, p));
    if (r && typeof r === 'object') c.args.set(`${type.split('.').pop()}Result`, r);
  });
  tw('chat.announce', (c, p) => ({ message: c.sub(p.message), color: p.color }));
  tw('chat.shoutout', (c, p) => ({ user: c.sub(p.user) }));
  // Moderazione: sulla piattaforma dell'evento (o scelta), tramite l'adapter che dichiara l'azione.
  // Every moderation action an automation really performs goes to the audit log, done or failed (M3).
  // Simulated runs (Prova, Debug) never reach this handler, so they leave no audit entry.
  const chat = (type: string, map: (c: RunCtx, p: Record<string, unknown>) => Record<string, unknown>) => engine.register(type, async (c, p) => {
    const platform = platformOf(c, p);
    const params = map(c, p);
    const record = (ok: boolean, error?: string) =>
      ctx.audit.record({
        actorType: 'system',
        action: `automation.${type.replace('.', '_')}`,
        target: `${platform}:${String(params.user ?? params.messageId ?? '').toLowerCase()}`,
        details: { actionId: c.action.id, actionName: c.action.name, runId: c.runId, ok, ...(params.seconds !== undefined ? { seconds: params.seconds } : {}), ...(error ? { error: error.slice(0, 200) } : {}) },
      });
    try {
      await inv(platform, type, params);
    } catch (err) {
      record(false, err instanceof Error ? err.message : String(err));
      throw err;
    }
    record(true);
  });
  chat('chat.timeout', (c, p) => ({ user: c.sub(p.user), seconds: c.num(p.seconds, 60), reason: c.sub(p.reason) }));
  chat('chat.ban', (c, p) => ({ user: c.sub(p.user), reason: c.sub(p.reason) }));
  chat('chat.unban', (c, p) => ({ user: c.sub(p.user) }));
  chat('chat.warn', (c, p) => ({ user: c.sub(p.user), reason: c.sub(p.reason) }));
  chat('chat.delete_message', (c, p) => ({ messageId: c.sub(p.messageId) }));
  tw('twitch.set_title', (c, p) => ({ title: c.sub(p.title) }));
  tw('twitch.set_game', (c, p) => ({ game: c.sub(p.game) }));
  tw('twitch.marker', (c, p) => ({ description: c.sub(p.description) }));
  tw('twitch.clip', () => ({}));
  tw('twitch.redemption_status', (c, p) => ({ status: p.status, rewardId: c.args.get('rewardId'), redemptionId: c.args.get('redemptionId') }));
  tw('twitch.reward_state', (c, p) => ({ rewardId: c.sub(p.rewardId), enabled: p.enabled !== false, paused: p.paused === true }));

  const obs = (type: string, run: (c: RunCtx, p: Record<string, unknown>, req: (t: string, d?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<void>) =>
    engine.register(type, (c, p) => run(c, p, async (t, d = {}) => (await inv('obs', 'obs.request', { requestType: t, requestData: d })) as Record<string, unknown>));
  obs('obs.set_scene', async (c, p, req) => {
    await req('SetCurrentProgramScene', { sceneName: c.sub(p.scene) });
  });
  obs('obs.get_scene', async (c, p, req) => {
    const r = await req('GetCurrentProgramScene');
    c.args.set(c.sub(p.into) || 'obsScene', r.currentProgramSceneName ?? r.sceneName ?? '');
  });
  obs('obs.source_visibility', async (c, p, req) => {
    const sceneName = c.sub(p.scene);
    const { sceneItemId } = (await req('GetSceneItemId', { sceneName, sourceName: c.sub(p.source) })) as { sceneItemId: number };
    let enabled = p.visible !== 'false';
    if (p.visible === 'toggle') enabled = !((await req('GetSceneItemEnabled', { sceneName, sceneItemId })) as { sceneItemEnabled: boolean }).sceneItemEnabled;
    await req('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: enabled });
  });
  obs('obs.filter_state', async (c, p, req) => {
    await req('SetSourceFilterEnabled', { sourceName: c.sub(p.source), filterName: c.sub(p.filter), filterEnabled: p.enabled !== false });
  });
  obs('obs.mute', async (c, p, req) => {
    if (p.muted === 'toggle') await req('ToggleInputMute', { inputName: c.sub(p.input) });
    else await req('SetInputMute', { inputName: c.sub(p.input), inputMuted: p.muted !== 'false' });
  });
  obs('obs.text', async (c, p, req) => {
    await req('SetInputSettings', { inputName: c.sub(p.input), inputSettings: { text: c.sub(p.text) } });
  });
  obs('obs.browser_url', async (c, p, req) => {
    const url = c.sub(p.url);
    if (!/^https?:\/\//.test(url)) throw new Error('URL non valido');
    await req('SetInputSettings', { inputName: c.sub(p.input), inputSettings: { url } });
  });
  obs('obs.media', async (c, p, req) => {
    await req('TriggerMediaInputAction', { inputName: c.sub(p.input), mediaAction: String(p.action ?? 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART') });
  });
  obs('obs.stream', async (_c, p, req) => {
    await req(p.state === 'stop' ? 'StopStream' : p.state === 'toggle' ? 'ToggleStream' : 'StartStream');
  });
  obs('obs.record', async (_c, p, req) => {
    await req(p.state === 'stop' ? 'StopRecord' : p.state === 'toggle' ? 'ToggleRecord' : 'StartRecord');
  });
  obs('obs.replay', async (_c, _p, req) => {
    await req('SaveReplayBuffer');
  });
  obs('obs.screenshot', async (c, p, req) => {
    await req('SaveSourceScreenshot', { sourceName: c.sub(p.source), imageFormat: 'png', imageFilePath: c.sub(p.path) });
  });
  obs('obs.raw', async (c, p, req) => {
    let data: Record<string, unknown> = {};
    const raw = c.sub(p.requestData).trim();
    if (raw) {
      try {
        data = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new Error('requestData non è JSON valido');
      }
    }
    const r = await req(c.sub(p.requestType), data);
    const into = c.sub(p.into);
    if (into) c.args.set(into, r);
  });

  for (const op of ['notify', 'midi_out', 'speak'] as const) {
    engine.register(`bridge.${op}`, async (c, p) => {
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(p)) params[k] = typeof v === 'string' ? c.sub(v) : v;
      await inv('bridge', `bridge.${op}`, params);
    });
  }
}
