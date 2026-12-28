import { Type } from 'typebox';
import { KNOWN_EVENT_TYPES } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { EventValidationError } from '../../core/events/bus.ts';
import { HttpError } from '../../api/http.ts';
import { publicEvent } from '../../core/origin.ts';
import { RestoreHoldError } from '../../core/restore-holds.ts';

/**
 * API dell'Event Engine: consultazione dell'event log, consegne fallite e
 * "evento di test". Gli eventi di test sono sempre marcati `test: true`,
 * piattaforma `system`: non rappresentano e non simulano integrazioni reali.
 */
export function eventsModule(ctx: AppContext): AppModule {
  return {
    name: 'events',
    dependsOn: ['auth'],
    init() {
      const { app, guards, bus, adminHub } = ctx;

      bus.onEvent((event) => adminHub.broadcast({ type: 'event', event: publicEvent(event) }));

      app.get(
        '/api/v1/events',
        { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), before: Type.Optional(Type.String({ maxLength: 40 })) }) } },
        async (req) => bus.listEvents(req.query as { limit?: number; before?: string }).map(publicEvent),
      );

      app.post(
        '/api/v1/events/test',
        {
          preHandler: guards.mutate,
          config: { rateLimit: { max: ctx.config.testEventsPerMinute, timeWindow: '1 minute' } },
          schema: {
            body: Type.Object(
              {
                type: Type.Union(KNOWN_EVENT_TYPES.map((t) => Type.Literal(t))),
                displayName: Type.String({ minLength: 1, maxLength: 64 }),
                amount: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000_000 })),
                currency: Type.Optional(Type.String({ pattern: '^[A-Z]{3}$' })),
                message: Type.Optional(Type.String({ maxLength: 500 })),
                /** Chiave di idempotenza generata dal client: lo stesso invio ripetuto produce un solo evento. */
                idempotencyKey: Type.String({ minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' }),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req, reply) => {
          const b = req.body as { type: string; displayName: string; amount?: number; currency?: string; message?: string; idempotencyKey: string };
          try {
            const res = bus.publish({
              platform: 'system',
              type: b.type,
              sourceId: `test:${b.idempotencyKey}`,
              user: { id: `test-${b.displayName.toLowerCase()}`, login: b.displayName.toLowerCase(), displayName: b.displayName },
              amount: b.amount !== undefined ? { value: b.amount, currency: b.currency ?? 'EUR' } : null,
              message: b.message?.trim() || null,
              data: { origin: 'dashboard', by: req.session!.user.username },
              test: true,
            });
            return reply.code(res.duplicate ? 200 : 201).send(res);
          } catch (e) {
            if (e instanceof EventValidationError) throw new HttpError(400, 'invalid_input', e.message);
            throw e;
          }
        },
      );

      app.get('/api/v1/events/deliveries', { preHandler: guards.auth }, async () => ({ stats: bus.stats(), dead: bus.listDead(), subscribers: bus.subscriberNames() }));

      app.post(
        '/api/v1/events/deliveries/retry',
        { preHandler: guards.mutate, schema: { body: Type.Object({ eventId: Type.String({ maxLength: 40 }), subscriber: Type.String({ maxLength: 64 }) }, { additionalProperties: false }) } },
        async (req) => {
          const { eventId, subscriber } = req.body as { eventId: string; subscriber: string };
          const entry = (action: string) => ({ actorType: 'user' as const, actorId: req.session!.user.id, action, target: `${eventId}/${subscriber}`, ip: req.ip });
          let retried: boolean;
          try {
            retried = bus.retryDead(eventId, subscriber);
          } catch (e) {
            if (!(e instanceof RestoreHoldError)) throw e;
            try {
              ctx.audit.record(entry('events.restore_hold_blocked'));
            } catch (err) {
              // Il rifiuto vale comunque.
              ctx.log.error({ err, eventId, subscriber }, 'Audit della richiesta bloccata non scritto');
            }
            throw new HttpError(409, 'restore_hold', e.message);
          }
          if (!retried) throw new HttpError(404, 'not_found', 'Consegna non trovata o non in errore');
          ctx.audit.record(entry('events.delivery_retry'));
          return { ok: true };
        },
      );
    },
  };
}
