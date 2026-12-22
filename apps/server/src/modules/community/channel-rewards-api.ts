/**
 * Rotte interne dei collegamenti dei Channel Points (Step 4.6.1): solo configurazione. Il permesso di ogni
 * rotta lo decide core/permissions.ts (prefisso + metodo): lettura = community:read, scrittura =
 * community:write. Non esistono rotte per elaborare riscatti o aggiornare Twitch.
 *
 * I corpi si leggono a mano, come per l'inventario: Fastify converte i tipi (`"5"` → 5), qui un tipo
 * sbagliato o una proprietà non prevista è un errore.
 */
import { Type } from 'typebox';
import { INVENTORY_LIMITS, type ChannelRewardArchiveResponse, type ChannelRewardCreateBody, type ChannelRewardListResponse, type ChannelRewardPatchBody, type ChannelRewardState, CHANNEL_REWARD_LIMITS } from '@streamforge/shared';
import type { FastifyRequest } from 'fastify';
import { HttpError, type App, type Guards } from '../../api/http.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import type { ChannelRewardsService } from './channel-rewards.ts';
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
  // Archivia, non elimina.
  app.delete(`${base}/:id`, { preHandler: guards.mutate, schema: { params: Id } }, async (req): Promise<ChannelRewardArchiveResponse> => {
    const { id } = req.params as { id: string };
    const r = await domain(() => service.archive(id));
    if (!r.alreadyArchived) audit(req, 'community.channel_reward_archived', id);
    return r;
  });
}
