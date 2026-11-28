import { Type } from 'typebox';
import type { FastifyRequest } from 'fastify';
import type { OverlayDto } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { OverlayGateway } from './gateway.ts';
import { OVERLAY_KINDS, OVERLAY_MIGRATIONS, OverlayService, toOverlayPayload, type OverlayKind } from './service.ts';

export const OVERLAY_SUBSCRIBER = 'overlays.feed';

/** URL assoluto dell'overlay, costruito dall'host con cui l'utente sta usando la dashboard. */
function overlayUrl(req: FastifyRequest, kind: string, token: string): string {
  return `${req.protocol}://${req.host}/overlay/${kind}/${token}`;
}

export function overlaysModule(ctx: AppContext): AppModule & { service: OverlayService; gateway: OverlayGateway } {
  const service = new OverlayService(ctx.db, ctx.keys);
  const gateway = new OverlayGateway(service, ctx.log);
  ctx.keys.registerField({
    name: 'overlay token',
    table: 'overlay_tokens',
    idColumn: 'id',
    column: 'token_enc',
    aad: (id) => service.aad(id),
    onReset: () => service.revokeEverything(),
  });
  let pruneTimer: NodeJS.Timeout | null = null;

  return {
    name: 'overlays',
    dependsOn: ['auth'],
    migrations: OVERLAY_MIGRATIONS,
    service,
    gateway,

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
      });

      gateway.onClientsChange = (overlayId, clients) => ctx.adminHub.broadcast({ type: 'overlay_clients', overlayId, clients });

      app.get('/ws/overlay', { websocket: true }, (socket, req) => gateway.handle(socket, req.ip));

      const toDto = (req: FastifyRequest, o: ReturnType<OverlayService['list']>[number]): OverlayDto => ({
        id: o.id,
        name: o.name,
        kind: o.kind,
        createdAt: o.createdAt,
        url: o.token ? overlayUrl(req, o.kind, o.token) : null,
        tokenHint: o.tokenHint,
        clients: gateway.count(o.id),
      });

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
          const o = service.create(body.name.trim(), body.kind ?? 'events');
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
      pruneTimer = setInterval(() => service.prune(), 3600_000);
      pruneTimer.unref();
    },

    stop() {
      if (pruneTimer) clearInterval(pruneTimer);
      gateway.close();
    },
  };
}
