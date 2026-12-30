/**
 * Rotte del recupero manuale dei riscatti (Step 4.6.3, D-88). Tutte, anche la consultazione, richiedono community:adjust: la lettura
 * interroga Twitch con l'account collegato. Sospensioni: `modules/recovery/module.ts`.
 */
import { Type } from 'typebox';
import type { RedemptionRecoveryInspection, RedemptionRecoveryResult, RemoteReconcileResult } from '@streamforge/shared';
import type { FastifyRequest } from 'fastify';
import { HttpError, type App, type Guards } from '../../api/http.ts';
import { motivation, strict } from '../recovery/module.ts';
import { toRedemptionDto } from './channel-rewards-api.ts';
import { acknowledgeMessage, blockerMessage, type ChannelRewardRecovery } from './channel-rewards-recovery.ts';
import type { RewardRedemptionKey } from './channel-rewards-store.ts';
import { CommunityError } from './service.ts';

const id = (v: unknown, name: string, re: RegExp): string => {
  if (typeof v !== 'string' || !re.test(v)) throw new HttpError(400, 'invalid_input', `${name}: id non valido`);
  return v;
};
const LINK = /^[0-9A-Za-z_-]{1,40}$/;
const REDEMPTION = /^[0-9A-Za-z_-]{1,80}$/;
const BROADCASTER = /^[1-9]\d{0,19}$/;

export function registerRecoveryRoutes({ app, guards, recovery, changed }: { app: App; guards: Guards; recovery: ChannelRewardRecovery; changed?: () => void }): void {
  const base = '/api/v1/recovery/redemptions';
  const operator = (req: FastifyRequest) => ({ userId: req.session!.user.id, ip: req.ip });
  const domain = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CommunityError) throw new HttpError(e.status, e.code, e.message);
      throw e;
    }
  };
  const keyOf = (b: Record<string, unknown>): RewardRedemptionKey => ({ platform: 'twitch', broadcasterId: id(b.broadcasterId, 'broadcasterId', BROADCASTER), redemptionId: id(b.redemptionId, 'redemptionId', REDEMPTION) });
  const route = { preHandler: guards.mutate, schema: { body: Type.Unknown() }, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

  app.post(`${base}/inspect`, route, async (req): Promise<RedemptionRecoveryInspection> => {
    const b = strict(req.body, ['linkId', 'redemptionId']);
    const { assessment: a, seen } = await domain(() => recovery.inspect(id(b.linkId, 'linkId', LINK), id(b.redemptionId, 'redemptionId', REDEMPTION), operator(req)));
    const { kind, itemId, quantity, expiresInSec, targetActionId } = a.applied;
    return {
      linkId: a.link.id,
      broadcasterId: a.key.broadcasterId,
      redemptionId: a.key.redemptionId,
      registered: a.row && toRedemptionDto(a.row),
      saved: a.row && { remoteStatus: a.row.remoteStatus, remoteObservedAt: a.row.remoteObservedAt, remotePending: a.row.remotePending },
      remote: 'code' in seen ? { status: 'unread', code: seen.code } : seen,
      applied: { kind, itemId, quantity, expiresInSec, targetActionId },
      result: a.result,
      blocker: a.blocker && { code: a.blocker, message: blockerMessage(a.blocker) },
      acknowledge: a.acknowledge.map((code) => ({ code, message: acknowledgeMessage(code) })),
    };
  });
  app.post(`${base}/recover`, route, async (req): Promise<RedemptionRecoveryResult> => {
    const b = strict(req.body, ['linkId', 'redemptionId', 'reason', 'acknowledge']);
    const { acknowledge } = b;
    if (!Array.isArray(acknowledge) || acknowledge.length > 10 || !acknowledge.every((x): x is string => typeof x === 'string')) throw new HttpError(400, 'invalid_input', 'acknowledge: elenco delle conferme');
    const o = { linkId: id(b.linkId, 'linkId', LINK), redemptionId: id(b.redemptionId, 'redemptionId', REDEMPTION), reason: motivation(b.reason), acknowledge };
    const { opId, remote, ...r } = await domain(() => recovery.recover(o, operator(req)));
    changed?.();
    return { ...r, operationId: opId, remoteStatus: remote };
  });
  app.post(`${base}/reconcile`, route, async (req): Promise<RemoteReconcileResult> => {
    const key = keyOf(strict(req.body, ['broadcasterId', 'redemptionId']));
    const { status, code, intent, persisted } = await domain(() => recovery.reconcile(key, operator(req)));
    return { status, code, intent, persisted };
  });
  app.post(`${base}/close-intent`, route, async (req): Promise<{ intent: 'closed' }> => {
    const b = strict(req.body, ['broadcasterId', 'redemptionId', 'reason']);
    const [key, reason] = [keyOf(b), motivation(b.reason)];
    await domain(() => recovery.closeIntent(key, reason, operator(req)));
    return { intent: 'closed' };
  });
}
