import { Type } from 'typebox';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { INTEGRATION_MIGRATIONS, IntegrationConfigStore } from '../../integrations/config-store.ts';
import { TWITCH_ENDPOINTS, TWITCH_SCOPES, TwitchConnector, TwitchError } from '../../integrations/twitch/connector.ts';
import { isHeld } from '../../core/restore-holds.ts';
import { ObsConnector } from '../../integrations/obs/connector.ts';
import type { AutomationEngine, RunCtx } from '../automation/engine.ts';
import type { EventProvenance } from '../automation/provenance.ts';
import { redemptionRef } from '../community/channel-rewards-delivery.ts';
import { freshOrigin, withOrigin } from '../../core/origin.ts';

/**
 * Integrazioni reali (Twitch, OBS Studio): configurazione dalla dashboard,
 * collegamento all'Integration Registry e sub-action che le usano.
 * Desktop Bridge vive nel modulo dedicato `modules/bridge/`.
 */

export interface IntegrationsModule extends AppModule {
  config: IntegrationConfigStore;
  twitch: TwitchConnector;
  obs: ObsConnector;
}

function endpointsFromEnv(): typeof TWITCH_ENDPOINTS {
  // Solo per i test automatici con server Twitch simulato (mai documentato come impostazione utente).
  const e = process.env;
  return { id: e.SF_TEST_TWITCH_ID_URL ?? TWITCH_ENDPOINTS.id, api: e.SF_TEST_TWITCH_API_URL ?? TWITCH_ENDPOINTS.api, eventsub: e.SF_TEST_TWITCH_EVENTSUB_URL ?? TWITCH_ENDPOINTS.eventsub };
}

/**
 * Il riscatto è sospeso dopo un ripristino (D-93)? `redemptionId` può arrivare dagli argomenti di un amministratore: gli id di Twitch
 * sono minuscoli, e non è verificato se Twitch ne accetti varianti con maiuscole o spazi. Vale anche la sospensione della forma canonica.
 */
export function redemptionHeld(db: AppContext['db'], broadcasterId: string, redemptionId: string): boolean {
  const held = (id: string) => isHeld(db, 'redemption', redemptionRef({ platform: 'twitch', broadcasterId, redemptionId: id }));
  const canonical = redemptionId.trim().toLowerCase();
  return held(redemptionId) || (canonical !== redemptionId && held(canonical));
}

export function integrationsModule(ctx: AppContext, opts: { enabled?: (id: 'twitch' | 'obs') => boolean } = {}): IntegrationsModule {
  const on = opts.enabled ?? (() => true);
  const config = new IntegrationConfigStore(ctx.db, ctx.keys);
  const twitch = new TwitchConnector(config, endpointsFromEnv(), ctx.outbound, (broadcasterId, redemptionId) => redemptionHeld(ctx.db, broadcasterId, redemptionId));
  const obs = new ObsConnector(config);

  return {
    name: 'integrations',
    dependsOn: ['auth'],
    migrations: INTEGRATION_MIGRATIONS,
    config,
    twitch,
    obs,

    init() {
      const { app, guards, integrations } = ctx;
      // Un'integrazione disattivata non viene registrata: nessun avvio, nessuna connessione, nessun timer.
      // Le sue rotte rispondono 404 (filtro per prefisso in app.ts).
      if (on('twitch')) integrations.register(twitch);
      else integrations.markDisabled('twitch', 'Twitch');
      if (on('obs')) integrations.register(obs);
      else integrations.markDisabled('obs', 'OBS Studio');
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
    },
  };
}

/**
 * Riscatto Twitch che `twitch.redemption_status` può aggiornare (CP9; D-89, D-90, D-91), oppure un errore: nessuna chiamata.
 * Autentico non vuol dire autorizzato: si aggiorna solo il riscatto che ha avviato l'esecuzione, o quello indicato da un amministratore.
 * `broadcasterId` null = account collegato (solo avvii amministrativi); il connettore verifica in ogni caso di chi è il token.
 *
 * - Riscatto autentico e completo: solo gli id dell'evento salvato. Gli argomenti si possono riscrivere (anche senza volerlo:
 *   `community.buy` usa lo stesso nome `redemptionId`) e non contano.
 * - Avvio diretto (dashboard, API autenticata, debugger): id dagli argomenti, solo con identità amministrativa. Servono entrambe le
 *   condizioni: un premio dello Shop è un avvio diretto di uno spettatore, un timer è amministrativo ma nasce da un evento.
 * - Tutto il resto è rifiutato, senza ripieghi: ogni altro evento (comandi, anche dei moderatori, timer, webhook, eventi personalizzati),
 *   riscatti di prova o incompleti, eventi derivati, provenienza non verificabile.
 */
export function redemptionTarget(prov: EventProvenance, actor: string | null, args: ReadonlyMap<string, unknown>): { broadcasterId: string | null; rewardId: unknown; redemptionId: unknown } {
  const refuse = (why: string): never => {
    throw new Error(`Riscatto non aggiornato su Twitch: ${why}`);
  };
  switch (prov.status) {
    case 'event': {
      if (prov.event.type !== 'channel_points') return refuse('l’azione non è partita da un riscatto né da un amministratore');
      if (prov.event.test) return refuse('è un evento di prova');
      const r = prov.redemption;
      if (!r) return refuse('l’evento non contiene un riscatto Twitch completo');
      if (!r.broadcasterId) return refuse('l’evento non indica il canale (ricevuto da una versione precedente)');
      return { broadcasterId: r.broadcasterId, rewardId: r.rewardId, redemptionId: r.redemptionId };
    }
    case 'none':
      return actor === null ? { broadcasterId: null, rewardId: args.get('rewardId'), redemptionId: args.get('redemptionId') } : refuse('l’esecuzione non è amministrativa');
    case 'derived':
      return refuse('l’azione è partita da un evento prodotto da StreamForge, non dal riscatto');
    default:
      return refuse('l’origine dell’esecuzione non è verificabile');
  }
}

/**
 * Stato chiesto da `twitch.redemption_status`: `FULFILLED` solo se il parametro manca, altrimenti il valore esatto. Ogni altro valore è
 * un errore: fino alla 0.3.0 completava il riscatto, anche quando si voleva annullarlo. Qui le variabili `%…%` non si sostituiscono.
 */
function redemptionStatus(value: unknown): 'FULFILLED' | 'CANCELED' {
  if (value === undefined) return 'FULFILLED';
  if (value === 'FULFILLED' || value === 'CANCELED') return value;
  throw new Error(`Riscatto non aggiornato su Twitch: stato non valido ${JSON.stringify(value).slice(0, 60)}. Valori ammessi: FULFILLED (completa) o CANCELED (annulla e restituisce i punti)`);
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
  tw('twitch.redemption_status', (c, p) => ({ status: redemptionStatus(p.status), ...redemptionTarget(engine.provenance(c), c.idem.actor, c.args) }));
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
}
