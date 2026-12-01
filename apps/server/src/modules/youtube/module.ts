import { Type } from 'typebox';
import type { FastifyRequest } from 'fastify';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import type { IntegrationConfigStore } from '../../integrations/config-store.ts';
import { YOUTUBE_ENDPOINTS, YouTubeConnector, YouTubeError } from '../../integrations/youtube/connector.ts';

/**
 * YouTube module (M3). Optional and off by default: when off it is not imported, so there is no
 * connector, no route and no timer. When on, nothing is polled until the user authorises and a
 * live chat is found (button, or 60 s after a stream goes online on another platform).
 */

export interface YouTubeModule extends AppModule {
  connector: YouTubeConnector;
}

function endpointsFromEnv() {
  // Only for automatic tests with a simulated Google server (never a user setting).
  const e = process.env;
  return { oauth: e.SF_TEST_YOUTUBE_OAUTH_URL ?? YOUTUBE_ENDPOINTS.oauth, api: e.SF_TEST_YOUTUBE_API_URL ?? YOUTUBE_ENDPOINTS.api };
}

export function youtubeModule(ctx: AppContext, deps: { config: IntegrationConfigStore }): YouTubeModule {
  const OWNER = 'youtube';
  const connector = new YouTubeConnector(deps.config, endpointsFromEnv(), {
    outbound: ctx.outbound,
    schedule: (ms, fn) => {
      const t = ctx.scheduler.after(OWNER, 'youtube.poll', ms, fn);
      return () => t.cancel();
    },
  });
  let unlisten: (() => void) | null = null;
  let lookup: { cancel(): void } | null = null;
  const audit = (req: FastifyRequest, action: string) => ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action, ip: req.ip });
  const yt = (e: unknown): never => {
    if (e instanceof YouTubeError) throw new HttpError(e.status >= 400 && e.status < 500 ? 400 : 502, 'youtube', e.message);
    throw e;
  };

  return {
    name: 'youtube',
    dependsOn: ['auth', 'integrations'],
    connector,
    init() {
      const { app, guards, integrations } = ctx;
      integrations.register(connector);

      app.get('/api/v1/integrations/youtube', { preHandler: guards.auth }, async () => ({ ...connector.view(), status: integrations.status('youtube') }));
      app.put(
        '/api/v1/integrations/youtube',
        {
          preHandler: guards.mutate,
          schema: {
            body: Type.Object(
              {
                clientId: Type.String({ minLength: 10, maxLength: 200, pattern: '^[A-Za-z0-9._-]+$' }),
                // null = keep the stored secret. Never returned by any route.
                clientSecret: Type.Union([Type.String({ minLength: 8, maxLength: 200 }), Type.Null()]),
                dailyBudget: Type.Optional(Type.Integer({ minimum: 100, maximum: 1_000_000 })),
                liveHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 })),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const b = req.body as { clientId: string; clientSecret: string | null; dailyBudget?: number; liveHours?: number };
          connector.setClient(b.clientId, b.clientSecret);
          const c = connector.config();
          connector.setBudget(b.dailyBudget ?? c.dailyBudget, b.liveHours ?? c.liveHours);
          audit(req, 'integration.youtube_client_set');
          await integrations.restart('youtube');
          return { ok: true };
        },
      );
      app.post('/api/v1/integrations/youtube/device', { preHandler: guards.mutate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async () => {
        try {
          return await connector.startDeviceFlow();
        } catch (e) {
          return yt(e);
        }
      });
      app.post('/api/v1/integrations/youtube/device/poll', { preHandler: guards.mutate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
        try {
          const r = await connector.pollDeviceFlow();
          if (r.status === 'authorized') {
            audit(req, 'integration.youtube_connected');
            await integrations.restart('youtube');
          }
          return r;
        } catch (e) {
          return yt(e);
        }
      });
      app.post('/api/v1/integrations/youtube/find-live', { preHandler: guards.mutate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async () => {
        try {
          return await connector.findLive();
        } catch (e) {
          return yt(e);
        }
      });
      app.post('/api/v1/integrations/youtube/disconnect', { preHandler: guards.mutate }, async (req) => {
        connector.disconnect();
        await integrations.restart('youtube');
        audit(req, 'integration.youtube_disconnected');
        return { ok: true };
      });
    },
    start() {
      // A stream going online elsewhere (e.g. Twitch) is the hint to look for the YouTube live chat.
      unlisten = ctx.bus.onEvent((e) => {
        if (e.type !== 'stream_online' || e.test || e.platform === 'youtube' || lookup) return;
        lookup = ctx.scheduler.after(OWNER, 'youtube.find_live', 60_000, () => {
          lookup = null;
          if (connector.config().liveChatId) return;
          connector.findLive().catch((err: unknown) => ctx.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'YouTube: ricerca della live non riuscita'));
        });
      });
    },
    stop() {
      unlisten?.();
      unlisten = null;
      lookup = null;
      ctx.scheduler.cancelOwner(OWNER);
    },
  };
}
