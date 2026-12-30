/**
 * Rotte interne dei collegamenti dei Channel Points: configurazione (Step 4.6.1) e consultazione del registro dei
 * riscatti (Step 4.6.2b). Il permesso di ogni rotta lo decide core/permissions.ts (prefisso + metodo): lettura =
 * community:read, scrittura = community:write. Recupero manuale: `channel-rewards-recovery-api.ts`. Nessuna rotta aggiorna Twitch. Attivare, disattivare e
 * riparare sono richieste a parte: salvare una configurazione non accende mai un collegamento.
 *
 * I corpi si leggono a mano, come per l'inventario: Fastify converte i tipi (`"5"` → 5), qui un tipo
 * sbagliato o una proprietà non prevista è un errore.
 */
import { Type } from 'typebox';
import { INVENTORY_LIMITS, type ChannelRewardArchiveResponse, type ChannelRewardCreateBody, type ChannelRewardListResponse, type ChannelRewardPatchBody, type ChannelRewardRedemption, type ChannelRewardRedemptionsResponse, type ChannelRewardRedemptionStatus, type ChannelRewardState, CHANNEL_REWARD_LIMITS, CHANNEL_REWARD_REDEMPTION_STATUSES } from '@streamforge/shared';
import type { FastifyRequest } from 'fastify';
import { HttpError, type App, type Guards } from '../../api/http.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import { rewardHeld } from './channel-rewards-delivery.ts';
import type { ChannelRewardsService } from './channel-rewards.ts';
import type { RedemptionCursor, RewardRedemptionRow } from './channel-rewards-store.ts';
import { CommunityError } from './service.ts';

const invalid = (message: string) => new HttpError(400, 'invalid_input', message);
const ID = /^[0-9A-Za-z_-]{1,40}$/;
const REWARD_ID = /^[0-9A-Za-z_-]{1,80}$/;
const CONFIG_KEYS = ['itemId', 'quantity', 'expiresInSec', 'targetActionId', 'autoFulfill', 'autoCancel', 'enabled', 'confirmCoexistence'];

function fields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Corpo della richiesta non valido');
  // Comprende i campi del server: id, broadcasterId, rewardTitle, actionId, activeSince, archivedAt, createdAt…
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw invalid(`Proprietà non ammessa: ${k.slice(0, 40)}`);
  return body as Record<string, unknown>;
}

function config(b: Record<string, unknown>): ChannelRewardPatchBody {
  const out: ChannelRewardPatchBody = {};
  for (const k of ['itemId', 'targetActionId'] as const) {
    const v = b[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !ID.test(v)) throw invalid(`${k}: id non valido`);
    out[k] = v;
  }
  if (b.quantity !== undefined) {
    if (typeof b.quantity !== 'number' || !Number.isSafeInteger(b.quantity) || b.quantity < 1 || b.quantity > INVENTORY_LIMITS.maxGrant) throw invalid(`quantity: intero da 1 a ${INVENTORY_LIMITS.maxGrant}`);
    out.quantity = b.quantity;
  }
  if (b.expiresInSec !== undefined) {
    const v = b.expiresInSec;
    if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > MAX_TIME_MS / 1000)) throw invalid('expiresInSec: intero positivo di secondi, oppure null per la durata del catalogo');
    out.expiresInSec = v;
  }
  for (const k of ['autoFulfill', 'autoCancel', 'enabled', 'confirmCoexistence'] as const) {
    const v = b[k];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') throw invalid(`${k}: deve essere vero o falso`);
    out[k] = v;
  }
  return out;
}

export function cleanCreateBody(body: unknown): ChannelRewardCreateBody {
  const b = fields(body, ['rewardId', 'kind', ...CONFIG_KEYS]);
  if (typeof b.rewardId !== 'string' || !REWARD_ID.test(b.rewardId)) throw invalid('rewardId: id non valido');
  if (b.kind !== 'inventory' && b.kind !== 'action') throw invalid('kind: inventory o action');
  return { rewardId: b.rewardId, kind: b.kind, ...config(b) };
}

export function cleanPatchBody(body: unknown): ChannelRewardPatchBody {
  const b = fields(body, CONFIG_KEYS);
  if (!Object.keys(b).some((k) => k !== 'confirmCoexistence')) throw invalid('Nessuna modifica indicata');
  return config(b);
}

const CURSOR = /^(\d{1,16})\.([1-9]\d{0,19})\.([0-9A-Za-z_-]{1,80})$/;
function cursor(v: string): RedemptionCursor {
  const m = CURSOR.exec(v);
  const createdAt = Number(m?.[1]);
  if (!m || createdAt > MAX_TIME_MS) throw invalid('before: cursore non valido');
  return { createdAt, broadcasterId: m[2]!, redemptionId: m[3]! };
}

/** Solo i campi locali: il registro aggiunge a parte lo stato di Twitch conosciuto e la sospensione dopo un ripristino. */
export const toRedemptionDto = (r: RewardRedemptionRow): ChannelRewardRedemption => ({
  platform: r.platform,
  broadcasterId: r.broadcasterId,
  redemptionId: r.redemptionId,
  rewardId: r.rewardId,
  linkId: r.linkId,
  user: r.user,
  redeemedAt: r.redeemedAt,
  applied: { kind: r.applied.kind, itemId: r.applied.itemId, quantity: r.applied.quantity, expiresInSec: r.applied.expiresInSec, targetActionId: r.applied.targetActionId },
  status: r.localStatus,
  operationId: r.opId,
  ...(r.runId !== null ? { runId: r.runId } : {}),
  errorCode: r.errorCode,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

export function registerChannelRewardRoutes(o: {
  app: App;
  guards: Guards;
  service: ChannelRewardsService;
  audit: (req: FastifyRequest, action: string, target: string | null, details?: Record<string, unknown>) => void;
}): void {
  const { app, guards, service, audit } = o;
  const base = '/api/v1/community/channel-rewards';
  const Id = Type.Object({ id: Type.String({ pattern: ID.source }) });
  const domain = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CommunityError) throw new HttpError(e.status, e.code, e.message);
      throw e;
    }
  };

  app.get(base, { preHandler: guards.auth, schema: { querystring: Type.Object({ includeArchived: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (req): Promise<ChannelRewardListResponse> => {
    const q = req.query as { includeArchived?: boolean };
    return { links: await service.list({ includeArchived: q.includeArchived === true }), max: CHANNEL_REWARD_LIMITS.maxLinks };
  });
  // Registro dei riscatti: sola lettura, dal database locale.
  const Query = Type.Object(
    {
      linkId: Type.Optional(Type.String({ pattern: ID.source })),
      status: Type.Optional(Type.Union(CHANNEL_REWARD_REDEMPTION_STATUSES.map((s) => Type.Literal(s)))),
      details: Type.Optional(Type.Literal('true')),
      before: Type.Optional(Type.String({ maxLength: 120 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: CHANNEL_REWARD_LIMITS.maxRedemptionsPage })),
    },
    { additionalProperties: false },
  );
  app.get(`${base}/redemptions`, { preHandler: guards.auth, schema: { querystring: Query } }, async (req): Promise<ChannelRewardRedemptionsResponse> => {
    const q = req.query as { linkId?: string; status?: ChannelRewardRedemptionStatus; before?: string; limit?: number; details?: 'true' };
    const limit = q.limit ?? CHANNEL_REWARD_LIMITS.redemptionsPage;
    const rows = service.store.redemptions({ limit: limit + 1, ...(q.linkId !== undefined ? { linkId: q.linkId } : {}), ...(q.status !== undefined ? { status: q.status } : {}), ...(q.before !== undefined ? { before: cursor(q.before) } : {}) });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      // Senza `details` la risposta resta quella dello Step 4.6.2b.
      redemptions: q.details === undefined ? page.map(toRedemptionDto) : page.map((r) => ({ ...toRedemptionDto(r), remote: { status: r.remoteStatus, observedAt: r.remoteObservedAt, pending: r.remotePending }, held: rewardHeld(service.store.db, r, r.linkId) })),
      nextBefore: rows.length > limit && last ? `${last.createdAt}.${last.broadcasterId}.${last.redemptionId}` : null,
    };
  });
  app.post(base, { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req, reply) => {
    const b = cleanCreateBody(req.body);
    const s: ChannelRewardState = await domain(() => service.create(b));
    audit(req, 'community.channel_reward_created', s.link.id, { rewardId: s.link.rewardId, kind: s.link.kind, conflicts: s.conflicts.status, coexistenceConfirmed: b.confirmCoexistence === true });
    return reply.code(201).send(s);
  });
  app.patch(`${base}/:id`, { preHandler: guards.mutate, schema: { params: Id, body: Type.Unknown() } }, async (req): Promise<ChannelRewardState> => {
    const { id } = req.params as { id: string };
    const b = cleanPatchBody(req.body);
    const s = await domain(() => service.patch(id, b));
    audit(req, 'community.channel_reward_updated', id, { fields: Object.keys(b), coexistenceConfirmed: b.confirmCoexistence === true });
    return s;
  });
  const state = (action: string, done: string, clean: (body: unknown) => Record<string, unknown>, run: (id: string, b: Record<string, unknown>) => Promise<{ state: ChannelRewardState; changed: boolean; details?: Record<string, unknown> }>) =>
    app.post(`${base}/:id/${action}`, { preHandler: guards.mutate, schema: { params: Id, body: Type.Unknown() } }, async (req): Promise<ChannelRewardState> => {
      const { id } = req.params as { id: string };
      const b = clean(req.body);
      const r = await domain(() => run(id, b));
      if (r.changed) audit(req, `community.channel_reward_${done}`, id, r.details ?? {});
      return r.state;
    });
  state(
    'activate',
    'activated',
    (body) => {
      const b = fields(body ?? {}, ['confirmConflicts']);
      if (b.confirmConflicts !== undefined && (typeof b.confirmConflicts !== 'string' || !/^[0-9a-f]{16}$/.test(b.confirmConflicts))) throw invalid('confirmConflicts: usa il valore di conflictsKey');
      return b;
    },
    (id, b) => service.activate(id, b),
  );
  state('deactivate', 'deactivated', (body) => fields(body ?? {}, []), (id) => service.deactivate(id));
  state(
    'repair',
    'repaired',
    (body) => {
      const b = fields(body ?? {}, ['replaceModified']);
      if (b.replaceModified !== undefined && typeof b.replaceModified !== 'boolean') throw invalid('replaceModified: deve essere vero o falso');
      return b;
    },
    (id, b) => service.repair(id, b),
  );
  // Archivia, non elimina.
  app.delete(`${base}/:id`, { preHandler: guards.mutate, schema: { params: Id } }, async (req): Promise<ChannelRewardArchiveResponse> => {
    const { id } = req.params as { id: string };
    const r = await domain(() => service.archive(id));
    if (!r.alreadyArchived) audit(req, 'community.channel_reward_archived', id);
    return r;
  });
}
