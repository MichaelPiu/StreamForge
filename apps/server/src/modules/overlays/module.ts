import { Type } from 'typebox';
import type { FastifyRequest } from 'fastify';
import type { OverlayDto, OverlayPayload, OverlayServerMessage, OverlayState, SupporterPeriod } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { OverlayGateway } from './gateway.ts';
import { OVERLAY_KINDS, OVERLAY_MIGRATIONS, OverlayService, toOverlayPayload, type OverlayKind } from './service.ts';
import { STUDIO_MIGRATIONS, StudioStore } from './studio-store.ts';
import { createStudio } from './studio.ts';
import { randomToken } from '../../core/ids.ts';
import type { AutomationEngine } from '../automation/engine.ts';

export const OVERLAY_SUBSCRIBER = 'overlays.feed';

/** URL assoluto dell'overlay, costruito dall'host con cui l'utente sta usando la dashboard. */
function overlayUrl(req: FastifyRequest, kind: string, token: string): string {
  return `${req.protocol}://${req.host}/overlay/${kind}/${token}`;
}

export interface OverlaysModule extends AppModule {
  service: OverlayService;
  gateway: OverlayGateway;
  studio: StudioStore;
  /** Invia un comando numerato (replay dopo riconnessione) a un overlay. */
  command(overlayId: string, payload: OverlayPayload): number;
  /** Overlay di un certo tipo. */
  overlaysWithMode(mode: 'events' | 'studio' | 'effects'): string[];
  /** Collegati dal modulo effetti. */
  setEffectsHooks(h: { config: () => OverlayServerMessage | null; mixer: () => OverlayState['mixer']; onAck: (overlayId: string, eventId: string) => void }): void;
  sendConfig(overlayId: string): void;
  /** Modulo Creator (M5): fornisce il suo stato agli overlay; null quando si ferma. */
  /** `need`: periodi della classifica supporter mostrati dagli overlay connessi (D-57). */
  setCreatorHook(h: ((need: SupporterPeriod[]) => OverlayState['creator'] | null) | null): void;
  /** Modulo Community (0.4.0): chiamato solo se un overlay collegato ha un widget che lo usa, con gli utenti di cui mostrare il saldo (L-5); null quando si ferma. */
  setCommunityHook(h: ((users: string[]) => OverlayState['community'] | null) | null): void;
  /** Ricalcola e invia lo stato agli overlay collegati (con il raggruppamento dello Studio). */
  refreshState(): void;
}

export function overlaysModule(ctx: AppContext): OverlaysModule {
  const service = new OverlayService(ctx.db, ctx.keys);
  const gateway = new OverlayGateway(service, ctx.log, ctx.scheduler);
  const studio = new StudioStore(ctx.db);
  let effectsHooks: { config: () => OverlayServerMessage | null; mixer: () => OverlayState['mixer']; onAck: (overlayId: string, eventId: string) => void } = { config: () => null, mixer: () => undefined, onAck: () => {} };
  let creatorHook: ((need: SupporterPeriod[]) => OverlayState['creator'] | null) | null = null;
  let communityHook: ((users: string[]) => OverlayState['community'] | null) | null = null;
  const st = createStudio(ctx, { store: studio, service, gateway, effectsConfig: () => effectsHooks.config(), mixer: () => effectsHooks.mixer(), creator: (need) => creatorHook?.(need) ?? null, community: (users) => communityHook?.(users) ?? null });
  gateway.onWelcome = (id) => st.configFor(id);
  gateway.onAck = (overlayId, seq) => {
    const eventId = service.eventIdOf(overlayId, seq);
    if (eventId) effectsHooks.onAck(overlayId, eventId);
  };
  const command = (overlayId: string, payload: OverlayPayload) => {
    const { seq } = service.enqueue(overlayId, payload);
    return gateway.push(overlayId, seq, payload);
  };
  ctx.keys.registerField({
    name: 'overlay token',
    table: 'overlay_tokens',
    idColumn: 'id',
    column: 'token_enc',
    aad: (id) => service.aad(id),
    onReset: () => service.revokeEverything(),
  });

  return {
    name: 'overlays',
    dependsOn: ['auth'],
    migrations: [...OVERLAY_MIGRATIONS, ...STUDIO_MIGRATIONS],
    service,
    gateway,
    studio,
    command,
    overlaysWithMode: (mode) => studio.overlaysWithMode(mode),
    setEffectsHooks(h) {
      effectsHooks = h;
    },
    sendConfig(overlayId) {
      st.pushDoc(overlayId);
    },
    setCreatorHook(h) {
      creatorHook = h;
    },
    setCommunityHook(h) {
      communityHook = h;
    },
    refreshState() {
      st.scheduleState();
    },

    init() {
      const { app, guards, bus, audit } = ctx;

      // Sottoscrittore durevole: ogni evento diventa un messaggio numerato per ciascun overlay interessato.
      // Prima si persiste (idempotente), poi si invia: un overlay disconnesso lo recupera alla riconnessione.
      bus.subscribe(OVERLAY_SUBSCRIBER, (event) => {
        const payload = toOverlayPayload(event);
        for (const o of service.targetsFor(event)) {
          const { seq } = service.enqueue(o.id, payload);
          gateway.push(o.id, seq, payload);
        }
        // Obiettivi, ultimi eventi e classifiche degli overlay connessi.
        st.scheduleState();
      });
      st.routes();

      gateway.onClientsChange = (overlayId, clients) => ctx.adminHub.broadcast({ type: 'overlay_clients', overlayId, clients });

      app.get('/ws/overlay', { websocket: true }, (socket, req) => gateway.handle(socket, req.ip));

      const toDto = (req: FastifyRequest, o: ReturnType<OverlayService['list']>[number]): OverlayDto => {
        const info = studio.docInfo(o.id);
        return {
        id: o.id,
        name: o.name,
        kind: o.kind,
        mode: info?.mode ?? 'events',
        templateId: info?.templateId ?? null,
        packageId: info?.packageId ?? null,
        updatedAt: info?.updatedAt ?? null,
        createdAt: o.createdAt,
        url: o.token ? overlayUrl(req, o.kind, o.token) : null,
        tokenHint: o.tokenHint,
        clients: gateway.count(o.id),
        };
      };

      app.get('/api/v1/overlays', { preHandler: guards.auth }, async (req) => service.list().map((o) => toDto(req, o)));

      app.post(
        '/api/v1/overlays',
        {
          preHandler: guards.mutate,
          schema: {
            body: Type.Object(
              { name: Type.String({ minLength: 1, maxLength: 80 }), kind: Type.Optional(Type.Union(OVERLAY_KINDS.map((k) => Type.Literal(k)))) },
              { additionalProperties: false },
            ),
          },
        },
        async (req, reply) => {
          const body = req.body as { name: string; kind?: OverlayKind };
          const o = st.createOverlay(body.name.trim(), 'events', null, null);
          void (body.kind satisfies OverlayKind | undefined);
          audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'overlay.create', target: o.id, ip: req.ip });
          const listed = service.list().find((x) => x.id === o.id)!;
          return reply.code(201).send(toDto(req, listed));
        },
      );

      const IdParams = { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) };

      app.patch(
        '/api/v1/overlays/:id',
        { preHandler: guards.mutate, schema: { ...IdParams, body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 80 }) }, { additionalProperties: false }) } },
        async (req) => {
          const { id } = req.params as { id: string };
          if (!service.rename(id, (req.body as { name: string }).name.trim())) throw new HttpError(404, 'not_found', 'Overlay non trovato');
          return { ok: true };
        },
      );

      app.post('/api/v1/overlays/:id/regenerate', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const { id } = req.params as { id: string };
        const o = service.get(id);
        if (!o) throw new HttpError(404, 'not_found', 'Overlay non trovato');
        const token = service.regenerate(id);
        gateway.disconnect(id);
        audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'overlay.token_regenerated', target: id, ip: req.ip });
        return { url: overlayUrl(req, o.kind, token) };
      });

      app.post('/api/v1/overlays/:id/revoke', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const { id } = req.params as { id: string };
        if (!service.get(id)) throw new HttpError(404, 'not_found', 'Overlay non trovato');
        service.revokeAll(id);
        gateway.disconnect(id);
        audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'overlay.token_revoked', target: id, ip: req.ip });
        return { ok: true };
      });

      app.delete('/api/v1/overlays/:id', { preHandler: guards.mutate, schema: IdParams }, async (req) => {
        const { id } = req.params as { id: string };
        gateway.disconnect(id, 4404, 'deleted');
        if (!service.delete(id)) throw new HttpError(404, 'not_found', 'Overlay non trovato');
        audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'overlay.delete', target: id, ip: req.ip });
        return { ok: true };
      });
    },

    start() {
      service.prune();
      ctx.scheduler.every('overlays', 'prune', 3600_000, () => {
        service.prune();
      });
    },

    stop() {
      ctx.scheduler.cancelOwner('overlays');
      gateway.close();
    },
  };
}

/** Sub-action degli overlay (alert, livelli), registrate dal punto di composizione. */
export function registerOverlaySubActions(engine: AutomationEngine, m: OverlaysModule): void {
  const targets = (id: string) => (id ? [id] : [...m.overlaysWithMode('studio'), ...m.overlaysWithMode('events')]);
  engine.register('overlay.alert', (ctx, p) => {
    const eventId = `auto-${randomToken(9)}`;
    const alert = {
      eventId,
      platform: 'system' as const,
      type: ctx.sub(p.alertType) || 'custom',
      displayName: ctx.sub(p.title).slice(0, 64) || null,
      amount: null,
      message: ctx.sub(p.message).slice(0, 500) || null,
      test: false,
      occurredAt: new Date().toISOString(),
    };
    let n = 0;
    for (const id of targets(ctx.sub(p.overlayId))) n += m.command(id, { eventId, type: 'sf.alert', alert });
    ctx.args.set('overlayClients', n);
  });
  engine.register('overlay.set_layer', (ctx, p) => {
    const id = ctx.sub(p.overlayId);
    if (!m.service.get(id)) throw new Error('Overlay non trovato');
    m.command(id, { eventId: `layer-${randomToken(9)}`, type: 'sf.layer', layer: { name: ctx.sub(p.layer), visible: p.visible !== false } });
  });
  engine.register('overlay.set_text', (ctx, p) => {
    const id = ctx.sub(p.overlayId);
    if (!m.service.get(id)) throw new Error('Overlay non trovato');
    m.command(id, { eventId: `layer-${randomToken(9)}`, type: 'sf.layer', layer: { name: ctx.sub(p.layer), text: ctx.sub(p.text).slice(0, 500) } });
  });
}
