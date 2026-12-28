import { createHash, timingSafeEqual } from 'node:crypto';
import { Type } from 'typebox';
import type { WebSocket } from 'ws';
import type { FastifyRequest } from 'fastify';
import type { StreamEvent } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { EXTAPI_MIGRATIONS } from './migrations.ts';
import {
  OBS_OUTPUT_ACTIONS,
  OBS_OUTPUT_TARGETS,
  controlObsMute,
  controlObsOutput,
  getObsScenes,
  getObsStatus,
  selectObsScene,
} from './obs.ts';
import { HttpError } from '../../api/http.ts';
import { randomToken, ulid } from '../../core/ids.ts';
import type { AutomationModule } from '../automation/module.ts';
import type { Database } from '../../core/db/database.ts';
import { publicEvent, stripReserved } from '../../core/origin.ts';

/**
 * API esterne e Plugin API (fuori processo): HTTP con chiave, WebSocket per eventi e richieste,
 * webhook in entrata. I plugin non girano dentro StreamForge: si collegano con una chiave che
 * ha solo i permessi concessi (isolamento). Pensata per Stream Deck, Touch Portal, script, bot.
 *
 *   Authorization: Bearer sfk_<id>_<segreto>   (salvata come hash SHA-256, mai in chiaro)
 *   GET  /api/ext/v1/status                       status:read
 *   GET  /api/ext/v1/obs/status                   obs:read
 *   GET  /api/ext/v1/obs/scenes                   obs:read
 *   POST /api/ext/v1/obs/scene                    obs:control     { sceneName }
 *   POST /api/ext/v1/obs/mute                     obs:control     { inputName, muted? }
 *   POST /api/ext/v1/obs/output                   obs:control     { target, action }
 *   GET  /api/ext/v1/actions                      actions:read
 *   POST /api/ext/v1/actions/:idOrName/run        actions:run     { args? }
 *   POST /api/ext/v1/events                       events:write    { name, data?, user? }
 *   GET  /api/ext/v1/globals/:name                globals:read
 *   PUT  /api/ext/v1/globals/:name                globals:write   { value, persisted? }
 *   WS   /ws/ext  → handshake Authorization: Bearer sfk_… (o primo messaggio { type:'auth', key })
 *   POST /hooks/:token                            webhook in entrata (token per webhook)
 */

export { EXTAPI_MIGRATIONS };

/** Permessi delle chiavi. Nessun privilegio implicito, nessun wildcard. */
export const API_SCOPES = [
  'actions:read',
  'actions:run',
  'events:read',
  'events:write',
  'globals:read',
  'globals:write',
  'status:read',
  'obs:read',
  'obs:control',
  'creator:now_playing',
  'creator:goal_adjust',
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export interface ExtApiLimits {
  restPerMin?: number;
  obsControlPerMin?: number;
  wsHandshakePerMin?: number;
  authFailPerMin?: number;
  maxSocketsPerKey?: number;
  maxWsMessageBytes?: number;
}

const DEFAULT_LIMITS: Required<ExtApiLimits> = {
  restPerMin: 120,
  obsControlPerMin: 60,
  wsHandshakePerMin: 30,
  authFailPerMin: 10,
  maxSocketsPerKey: 4,
  maxWsMessageBytes: 16 * 1024,
};

const WINDOW_MS = 60_000;
const AUDIT_DEDUP_MS = 60_000;
const MAX_MAP_ENTRIES = 10_000;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface KeyRow {
  id: string;
  name: string;
  scopes: string[];
}

interface WsSession {
  key: KeyRow;
  sessionId: string | null;
  events: Set<string> | null;
  alive: boolean;
}

interface ExtUpgradeRequest extends FastifyRequest {
  extApiKey?: KeyRow;
  extApiSessionId?: string | null;
}

/** Finestra scorrevole con tetto rigido alle voci in memoria (previene crescita illimitata). */
class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max: number, windowMs = WINDOW_MS) {
    this.max = max;
    this.windowMs = windowMs;
  }

  private prune(now: number): void {
    for (const [k, v] of this.buckets) {
      if (!v.length || now - v[v.length - 1]! >= this.windowMs) this.buckets.delete(k);
    }
    while (this.buckets.size > MAX_MAP_ENTRIES) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  allow(key: string): boolean {
    const now = Date.now();
    const w = (this.buckets.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (w.length >= this.max) {
      this.buckets.set(key, w);
      return false;
    }
    w.push(now);
    this.buckets.set(key, w);
    this.prune(now);
    return true;
  }

  isBlocked(key: string): boolean {
    const now = Date.now();
    const w = (this.buckets.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (!w.length) {
      this.buckets.delete(key);
      return false;
    }
    this.buckets.set(key, w);
    return w.length >= this.max;
  }

  record(key: string): boolean {
    return this.allow(key);
  }
}

/** Verifica una chiave `sfk_<id>_<segreto>` (hash SHA-256, confronto a tempo costante, rifiuto se revocata). */
export function verifyApiKey(db: Database, raw: string | undefined): KeyRow | null {
  const m = /^sfk_([0-9A-Z]{26})_([A-Za-z0-9_-]{40,64})$/.exec(raw ?? '');
  if (!m) return null;
  const r = db.get<{ id: string; name: string; hash: string; scopes: string; revoked_at: string | null }>(
    'SELECT id, name, hash, scopes, revoked_at FROM api_keys WHERE id = ?',
    [m[1]!],
  );
  if (!r || r.revoked_at !== null) return null;
  const a = Buffer.from(sha(m[2]!), 'hex');
  const b = Buffer.from(r.hash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  db.run('UPDATE api_keys SET last_used = ? WHERE id = ?', [new Date().toISOString(), r.id]);
  return { id: r.id, name: r.name, scopes: JSON.parse(r.scopes) as string[] };
}

/** Chiave dall'header Authorization con il permesso richiesto (401 / 403 altrimenti). */
export function requireApiKey(db: Database, req: FastifyRequest, scope: string): KeyRow {
  const h = req.headers.authorization;
  const k = verifyApiKey(db, typeof h === 'string' ? h.replace(/^Bearer\s+/i, '') : undefined);
  if (!k) throw new HttpError(401, 'invalid_key', 'Chiave API mancante o non valida');
  if (!k.scopes.includes(scope)) throw new HttpError(403, 'scope', `La chiave non ha il permesso ${scope}`);
  return k;
}

function rawByteLength(raw: unknown): number {
  if (Buffer.isBuffer(raw)) return raw.byteLength;
  if (Array.isArray(raw)) return raw.reduce((n, b) => n + (Buffer.isBuffer(b) ? b.byteLength : 0), 0);
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  return Buffer.byteLength(String(raw ?? ''));
}

function parseSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return SESSION_ID_RE.test(t) ? t : null;
}

function assertAllowedParams(params: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) {
      throw new HttpError(400, 'invalid_input', `Parametro non ammesso: ${key.slice(0, 40)}`);
    }
  }
}

export function extApiModule(ctx: AppContext, deps: { automation: AutomationModule; limits?: ExtApiLimits }): AppModule {
  const { automation } = deps;
  const lim: Required<ExtApiLimits> = { ...DEFAULT_LIMITS, ...(deps.limits ?? {}) };
  const sockets = new Map<WebSocket, WsSession>();
  /** Bucket generale condiviso (120/min per key.id) tra richieste REST autenticate e messaggi WebSocket. */
  const keyRateLimiter = new SlidingWindowLimiter(lim.restPerMin);
  const obsControlLimiter = new SlidingWindowLimiter(lim.obsControlPerMin);
  const handshakeLimiter = new SlidingWindowLimiter(lim.wsHandshakePerMin);
  const authFailLimiter = new SlidingWindowLimiter(lim.authFailPerMin);
  const auditDedup = new Map<string, number>();

  let pingTask: { cancel(): void } | null = null;
  let syncPing: () => void = () => {};

  const recordAudit = (
    action: string,
    target: string | null,
    ip: string | null,
    details: Record<string, unknown>,
    actorId: string | null = null,
    dedup = false,
  ) => {
    if (dedup) {
      const now = Date.now();
      const key = `${ip ?? '-'}|${action}|${target ?? '-'}`;
      const prev = auditDedup.get(key);
      if (prev !== undefined && now - prev < AUDIT_DEDUP_MS) return;
      auditDedup.set(key, now);
      for (const [k, ts] of auditDedup) if (now - ts >= AUDIT_DEDUP_MS * 2) auditDedup.delete(k);
      while (auditDedup.size > MAX_MAP_ENTRIES) {
        const oldest = auditDedup.keys().next().value;
        if (oldest === undefined) break;
        auditDedup.delete(oldest);
      }
    }
    ctx.audit.record({
      actorType: actorId ? 'system' : 'anonymous',
      actorId,
      action,
      target,
      details,
      ip,
    });
  };

  const verify = (raw: string | undefined): KeyRow | null => verifyApiKey(ctx.db, raw);

  const need = (req: FastifyRequest, scope: string): KeyRow => {
    const ip = req.ip ?? 'unknown';
    if (authFailLimiter.isBlocked(ip)) {
      recordAudit('extapi.auth_rate_limited', 'rest', ip, { reason: 'too_many_failures' }, null, true);
      throw new HttpError(429, 'auth_rate_limited', 'Troppi tentativi di autenticazione falliti');
    }
    const h = req.headers.authorization;
    const k = verify(typeof h === 'string' ? h.replace(/^Bearer\s+/i, '') : undefined);
    if (!k) {
      authFailLimiter.record(ip);
      recordAudit('extapi.auth_failed', 'rest', ip, { reason: 'invalid_or_revoked_key' }, null, true);
      throw new HttpError(401, 'invalid_key', 'Chiave API mancante o non valida');
    }
    if (!k.scopes.includes(scope)) {
      recordAudit('extapi.scope_denied', scope, ip, { keyId: k.id, result: 'denied', reason: 'missing_scope' }, k.id, true);
      throw new HttpError(403, 'scope', `La chiave non ha il permesso ${scope}`);
    }
    if (!keyRateLimiter.allow(k.id)) {
      recordAudit('extapi.rate_limited', 'rest', ip, { keyId: k.id, result: 'rate_limited' }, k.id, true);
      throw new HttpError(429, 'rate_limited', `Troppe richieste: limite di ${lim.restPerMin} al minuto per chiave`);
    }
    return k;
  };

  const checkObsControlRate = (key: KeyRow, ip: string | null, operation: string) => {
    if (!obsControlLimiter.allow(key.id)) {
      recordAudit('extapi.obs_control', operation, ip, { keyId: key.id, result: 'rate_limited' }, key.id, true);
      throw new HttpError(429, 'rate_limited', `Troppe operazioni OBS: limite di ${lim.obsControlPerMin} al minuto per chiave`);
    }
  };

  const actionList = () => automation.store.actions().map((a) => ({ id: a.id, name: a.name, group: a.group, enabled: a.enabled }));
  const runAction = (idOrName: string, args: Record<string, unknown>, by: string) => {
    const a = automation.store.action(idOrName) ?? automation.store.actionByName(idOrName);
    if (!a) throw new HttpError(404, 'not_found', 'Azione non trovata');
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args).slice(0, 50)) {
      if (/^[A-Za-z_]\w{0,40}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) {
        clean[k] = typeof v === 'string' ? v.slice(0, 2000) : v;
      }
    }
    return { runId: automation.engine.enqueue(a.id, { ...clean, platform: 'api', source: by }, `api:${by}`) };
  };
  const publishCustom = (name: string, data: Record<string, unknown>, by: string, user?: string) => {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(name)) throw new HttpError(400, 'invalid_input', 'Nome evento non valido');
    const body = JSON.stringify(data ?? {});
    if (body.length > 8192) throw new HttpError(413, 'too_large', 'Dati troppo grandi');
    const r = ctx.bus.publish({
      platform: 'custom',
      type: 'custom',
      user: user ? { id: `api-${user}`, login: user.toLowerCase(), displayName: user } : null,
      data: { ...stripReserved(JSON.parse(body) as Record<string, unknown>), name, origin: by },
    });
    return { eventId: r.event.id };
  };

  const buildStatus = async () => {
    const obs = await getObsStatus(ctx);
    return {
      version: ctx.config.version,
      uptimeSec: Math.floor(process.uptime()),
      modules: { enabled: ctx.modules.enabledIds() },
      integrations: ctx.integrations.list().map((i) => ({ id: i.id, status: i.status })),
      obs,
    };
  };

  const broadcast = (msg: unknown, eventType?: string) => {
    const text = JSON.stringify(msg);
    for (const [ws, s] of sockets) {
      if (!s.key.scopes.includes('events:read')) continue;
      if (eventType && s.events && !s.events.has('*') && !s.events.has(eventType)) continue;
      if (ws.readyState === ws.OPEN) ws.send(text);
    }
  };

  return {
    name: 'extapi',
    dependsOn: ['automation'],
    migrations: EXTAPI_MIGRATIONS,

    init() {
      const { app, guards, bus } = ctx;
      automation.setWsBroadcast((name, data) => broadcast({ type: 'custom', name, data }, `custom:${name}`));
      bus.onEvent((e: StreamEvent) => {
        if (sockets.size) broadcast({ type: 'event', event: publicEvent(e) }, `${e.platform}:${e.type}`);
      });

      // --- Gestione chiavi e webhook (dashboard amministrativa + CSRF) -------------
      app.get('/api/v1/extapi/keys', { preHandler: guards.auth }, async () =>
        ctx.db
          .all<{ id: string; name: string; scopes: string; created_at: string; last_used: string | null; revoked_at: string | null }>(
            'SELECT id, name, scopes, created_at, last_used, revoked_at FROM api_keys ORDER BY created_at',
          )
          .map((r) => ({
            id: r.id,
            name: r.name,
            scopes: JSON.parse(r.scopes) as string[],
            createdAt: r.created_at,
            lastUsed: r.last_used,
            revokedAt: r.revoked_at,
            status: r.revoked_at ? 'revoked' : 'active',
          })),
      );
      app.post(
        '/api/v1/extapi/keys',
        {
          preHandler: guards.mutate,
          schema: {
            body: Type.Object(
              {
                name: Type.String({ minLength: 1, maxLength: 60 }),
                scopes: Type.Array(Type.Union(API_SCOPES.map((s) => Type.Literal(s))), { minItems: 1, maxItems: API_SCOPES.length }),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req, reply) => {
          const b = req.body as { name: string; scopes: string[] };
          const id = ulid();
          const secret = randomToken(32);
          const uniqueScopes = [...new Set(b.scopes)];
          ctx.db.run('INSERT INTO api_keys (id, name, hash, scopes, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)', [
            id,
            b.name,
            sha(secret),
            JSON.stringify(uniqueScopes),
            new Date().toISOString(),
          ]);
          ctx.audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'extapi.key_created', target: id, details: { scopes: uniqueScopes }, ip: req.ip });
          // La chiave completa è mostrata solo ora e mai salvata in chiaro.
          return reply.code(201).header('Cache-Control', 'no-store').send({ id, key: `sfk_${id}_${secret}` });
        },
      );
      app.delete(
        '/api/v1/extapi/keys/:id',
        { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } },
        async (req) => {
          const { id } = req.params as { id: string };
          const now = new Date().toISOString();
          const ok = ctx.db.run('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [now, id]).changes > 0;
          for (const [ws, s] of sockets) if (s.key.id === id) ws.close(4401, 'key_revoked');
          ctx.audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'extapi.key_revoked', target: id, details: { ok }, ip: req.ip });
          return { ok };
        },
      );
      app.get('/api/v1/extapi/webhooks', { preHandler: guards.auth }, async () =>
        ctx.db
          .all<{ id: string; name: string; hint: string; enabled: number; created_at: string; last_used: string | null }>(
            'SELECT id, name, hint, enabled, created_at, last_used FROM webhooks ORDER BY created_at',
          )
          .map((r) => ({ id: r.id, name: r.name, hint: r.hint, enabled: r.enabled === 1, createdAt: r.created_at, lastUsed: r.last_used })),
      );
      app.post(
        '/api/v1/extapi/webhooks',
        {
          preHandler: guards.mutate,
          schema: { body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60, pattern: '^[A-Za-z0-9 _.-]+$' }) }, { additionalProperties: false }) },
        },
        async (req, reply) => {
          const id = ulid();
          const token = `wh_${randomToken(32)}`;
          ctx.db.run('INSERT INTO webhooks (id, name, hash, hint, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)', [
            id,
            (req.body as { name: string }).name,
            sha(token),
            token.slice(-4),
            new Date().toISOString(),
          ]);
          return reply.code(201).header('Cache-Control', 'no-store').send({ id, path: `/hooks/${token}` });
        },
      );
      app.delete(
        '/api/v1/extapi/webhooks/:id',
        { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } },
        async (req) => ({ ok: ctx.db.run('DELETE FROM webhooks WHERE id = ?', [(req.params as { id: string }).id]).changes > 0 }),
      );

      // --- API HTTP esterna (/api/ext/v1/*) ---------------------------------------
      // Protezione per IP via @fastify/rate-limit (rete esterna per chiavi multiple dallo stesso IP);
      // il limite generale 120/min per key.id è condiviso tra REST e /ws/ext tramite keyRateLimiter.
      const rl = { rateLimit: { max: lim.restPerMin * 4, timeWindow: '1 minute' } };

      app.get('/api/ext/v1/status', { config: rl }, async (req) => {
        need(req, 'status:read');
        return buildStatus();
      });

      app.get('/api/ext/v1/obs/status', { config: rl }, async (req) => {
        need(req, 'obs:read');
        return getObsStatus(ctx);
      });

      app.get('/api/ext/v1/obs/scenes', { config: rl }, async (req) => {
        need(req, 'obs:read');
        return getObsScenes(ctx);
      });

      app.post(
        '/api/ext/v1/obs/scene',
        {
          config: rl,
          schema: {
            body: Type.Object({ sceneName: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
          },
        },
        async (req) => {
          const k = need(req, 'obs:control');
          checkObsControlRate(k, req.ip ?? null, 'obs.select_scene');
          const b = req.body as { sceneName: string };
          try {
            const res = await selectObsScene(ctx, b.sceneName);
            recordAudit('extapi.obs_control', 'obs.select_scene', req.ip ?? null, { keyId: k.id, result: 'ok' }, k.id);
            return res;
          } catch (e) {
            recordAudit('extapi.obs_control', 'obs.select_scene', req.ip ?? null, { keyId: k.id, result: 'error', reason: e instanceof HttpError ? e.code : 'obs_error' }, k.id);
            throw e;
          }
        },
      );

      app.post(
        '/api/ext/v1/obs/mute',
        {
          config: rl,
          schema: {
            body: Type.Object(
              { inputName: Type.String({ minLength: 1, maxLength: 128 }), muted: Type.Optional(Type.Boolean()) },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const k = need(req, 'obs:control');
          checkObsControlRate(k, req.ip ?? null, 'obs.mute');
          const b = req.body as { inputName: string; muted?: boolean };
          try {
            const res = await controlObsMute(ctx, b.inputName, b.muted);
            recordAudit('extapi.obs_control', 'obs.mute', req.ip ?? null, { keyId: k.id, result: 'ok' }, k.id);
            return res;
          } catch (e) {
            recordAudit('extapi.obs_control', 'obs.mute', req.ip ?? null, { keyId: k.id, result: 'error', reason: e instanceof HttpError ? e.code : 'obs_error' }, k.id);
            throw e;
          }
        },
      );

      app.post(
        '/api/ext/v1/obs/output',
        {
          config: rl,
          schema: {
            body: Type.Object(
              {
                target: Type.Union(OBS_OUTPUT_TARGETS.map((t) => Type.Literal(t))),
                action: Type.Union(OBS_OUTPUT_ACTIONS.map((a) => Type.Literal(a))),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const k = need(req, 'obs:control');
          checkObsControlRate(k, req.ip ?? null, 'obs.output');
          const b = req.body as { target: string; action: string };
          try {
            const res = await controlObsOutput(ctx, b.target, b.action);
            recordAudit('extapi.obs_control', 'obs.output', req.ip ?? null, { keyId: k.id, target: b.target, action: b.action, result: 'ok' }, k.id);
            return res;
          } catch (e) {
            recordAudit('extapi.obs_control', 'obs.output', req.ip ?? null, { keyId: k.id, target: b.target, action: b.action, result: 'error', reason: e instanceof HttpError ? e.code : 'obs_error' }, k.id);
            throw e;
          }
        },
      );

      app.get('/api/ext/v1/actions', { config: rl }, async (req) => {
        need(req, 'actions:read');
        return actionList();
      });
      app.post(
        '/api/ext/v1/actions/:id/run',
        {
          config: rl,
          schema: {
            params: Type.Object({ id: Type.String({ maxLength: 100 }) }),
            body: Type.Optional(
              Type.Object(
                { args: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Union([Type.String({ maxLength: 2000 }), Type.Number(), Type.Boolean()]))) },
                { additionalProperties: false },
              ),
            ),
          },
        },
        async (req, reply) => {
          const k = need(req, 'actions:run');
          return reply.code(202).send(runAction((req.params as { id: string }).id, (req.body as { args?: Record<string, unknown> } | undefined)?.args ?? {}, k.name));
        },
      );
      app.post(
        '/api/ext/v1/events',
        {
          config: rl,
          schema: {
            body: Type.Object(
              { name: Type.String({ maxLength: 64 }), data: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Unknown())), user: Type.Optional(Type.String({ maxLength: 64 })) },
              { additionalProperties: false },
            ),
          },
        },
        async (req, reply) => {
          const k = need(req, 'events:write');
          const b = req.body as { name: string; data?: Record<string, unknown>; user?: string };
          return reply.code(201).send(publishCustom(b.name, b.data ?? {}, k.name, b.user));
        },
      );
      app.get('/api/ext/v1/globals/:name', { config: rl, schema: { params: Type.Object({ name: Type.String({ maxLength: 80 }) }) } }, async (req) => {
        need(req, 'globals:read');
        const { name } = req.params as { name: string };
        if (name.startsWith('__')) throw new HttpError(403, 'reserved', 'Variabile riservata');
        return { name, value: automation.engine.getGlobal(name) ?? null };
      });
      app.put(
        '/api/ext/v1/globals/:name',
        {
          config: rl,
          schema: {
            params: Type.Object({ name: Type.String({ maxLength: 80, pattern: '^[A-Za-z_][\\w.]*$' }) }),
            body: Type.Object({ value: Type.Union([Type.String({ maxLength: 10_000 }), Type.Number(), Type.Boolean(), Type.Null()]), persisted: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
          },
        },
        async (req) => {
          need(req, 'globals:write');
          const { name } = req.params as { name: string };
          if (name.startsWith('__')) throw new HttpError(403, 'reserved', 'Variabile riservata');
          const b = req.body as { value: unknown; persisted?: boolean };
          automation.engine.setGlobal(name, b.value, b.persisted !== false);
          return { ok: true };
        },
      );

      // --- Webhook in entrata ------------------------------------------------------
      app.post(
        '/hooks/:token',
        { config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, bodyLimit: 16 * 1024, schema: { params: Type.Object({ token: Type.String({ maxLength: 80 }) }) } },
        async (req, reply) => {
          const { token } = req.params as { token: string };
          const h = ctx.db.get<{ id: string; name: string; enabled: number }>('SELECT id, name, enabled FROM webhooks WHERE hash = ?', [sha(token)]);
          if (!h || !h.enabled) throw new HttpError(404, 'not_found', 'Webhook non trovato');
          ctx.db.run('UPDATE webhooks SET last_used = ? WHERE id = ?', [new Date().toISOString(), h.id]);
          const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : { body: req.body ?? null };
          const flat: Record<string, unknown> = {};
          // Le chiavi riservate (`__origin`, `__chain`…) non arrivano dall'esterno: la provenienza non si falsifica.
          for (const [k, v] of Object.entries(stripReserved(body)).slice(0, 50)) {
            flat[k.slice(0, 40)] = typeof v === 'object' && v !== null ? JSON.stringify(v).slice(0, 2000) : v;
          }
          ctx.bus.publish({
            platform: 'webhook',
            type: h.name.toLowerCase().replace(/[^a-z0-9_.:-]+/g, '_').slice(0, 60) || 'hook',
            user: null,
            data: { ...flat, hookId: h.id, hookName: h.name },
          });
          return reply.code(202).send({ ok: true });
        },
      );

      // --- WebSocket esterno (/ws/ext) ---------------------------------------------
      app.get(
        '/ws/ext',
        {
          websocket: true,
          preHandler: async (req) => {
            const ip = req.ip ?? 'unknown';
            // Policy Origin: client nativi (Stream Deck, script, bot) non inviano Origin;
            // qualsiasi header Origin da browser viene rifiutato (protezione CSWSH).
            if (req.headers.origin !== undefined) {
              recordAudit('extapi.origin_rejected', 'ws', ip, { reason: 'origin_header_not_allowed' }, null, true);
              throw new HttpError(403, 'origin_not_allowed', 'Header Origin non autorizzato su /ws/ext');
            }
            if (!handshakeLimiter.allow(ip)) {
              recordAudit('extapi.ws_handshake_rate_limited', 'ws', ip, { reason: 'handshake_rate_limit' }, null, true);
              throw new HttpError(429, 'rate_limited', 'Troppi tentativi di connessione WebSocket');
            }
            if (authFailLimiter.isBlocked(ip)) {
              recordAudit('extapi.auth_rate_limited', 'ws', ip, { reason: 'too_many_failures' }, null, true);
              throw new HttpError(429, 'auth_rate_limited', 'Troppi tentativi di autenticazione falliti');
            }
            const authHeader = req.headers.authorization;
            if (typeof authHeader === 'string' && authHeader.trim() !== '') {
              const k = verify(authHeader.replace(/^Bearer\s+/i, ''));
              if (!k) {
                authFailLimiter.record(ip);
                recordAudit('extapi.auth_failed', 'ws', ip, { reason: 'invalid_or_revoked_key' }, null, true);
                throw new HttpError(401, 'invalid_key', 'Chiave API mancante o non valida');
              }
              const extReq = req as ExtUpgradeRequest;
              extReq.extApiKey = k;
              extReq.extApiSessionId = parseSessionId(req.headers['x-session-id']);
            }
          },
        },
        (socket, req) => {
          const extReq = req as ExtUpgradeRequest;
          const ip = req.ip ?? 'unknown';
          let state: WsSession | null = null;
          let authTimer: NodeJS.Timeout | null = null;
          const send = (m: unknown) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(m));

          const attachSession = (key: KeyRow, sessionId: string | null): boolean => {
            if (sessionId) {
              for (const [otherWs, otherState] of sockets) {
                if (otherState.key.id === key.id && otherState.sessionId === sessionId) {
                  otherWs.close(4409, 'session_replaced');
                  sockets.delete(otherWs);
                }
              }
            }
            let activeForKey = 0;
            for (const s of sockets.values()) if (s.key.id === key.id) activeForKey++;
            if (activeForKey >= lim.maxSocketsPerKey) {
              send({ type: 'error', code: 'too_many_connections' });
              socket.close(4429, 'too_many_connections');
              return false;
            }
            state = { key, sessionId, events: null, alive: true };
            sockets.set(socket, state);
            syncPing();
            send({ type: 'welcome', name: key.name, scopes: key.scopes, version: ctx.config.version });
            return true;
          };

          if (extReq.extApiKey) {
            if (!attachSession(extReq.extApiKey, extReq.extApiSessionId ?? null)) return;
          } else {
            authTimer = setTimeout(() => socket.close(4401, 'auth_timeout'), 5000);
          }

          socket.on('message', (raw, bin) => {
            if (rawByteLength(raw) > lim.maxWsMessageBytes) {
              send({ type: 'error', code: 'message_too_big' });
              socket.close(1009, 'message_too_big');
              return;
            }
            let m: { type?: unknown; key?: unknown; sessionId?: unknown; events?: unknown; id?: unknown; method?: unknown; params?: unknown };
            try {
              if (bin) throw new Error('binary');
              const parsed: unknown = JSON.parse(String(raw));
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object');
              m = parsed as typeof m;
            } catch {
              socket.close(4400, 'bad_message');
              return;
            }

            if (!state) {
              if (authFailLimiter.isBlocked(ip)) {
                send({ type: 'error', code: 'auth_rate_limited' });
                socket.close(4429, 'auth_rate_limited');
                return;
              }
              const k = m.type === 'auth' && typeof m.key === 'string' ? verify(m.key) : null;
              if (!k) {
                authFailLimiter.record(ip);
                recordAudit('extapi.auth_failed', 'ws', ip, { reason: 'invalid_or_revoked_key' }, null, true);
                send({ type: 'error', code: 'invalid_key' });
                socket.close(4401, 'invalid_key');
                return;
              }
              if (authTimer) {
                clearTimeout(authTimer);
                authTimer = null;
              }
              attachSession(k, parseSessionId(m.sessionId));
              return;
            }

            if (m.type === 'ping') {
              state.alive = true;
              send({ type: 'pong' });
              return;
            }

            if (m.type === 'subscribe') {
              if (!state.key.scopes.includes('events:read')) {
                recordAudit('extapi.scope_denied', 'events:read', ip, { keyId: state.key.id, result: 'denied', reason: 'missing_scope' }, state.key.id, true);
                send({ type: 'error', code: 'scope', error: 'Permesso mancante: events:read' });
                return;
              }
              state.events = new Set(Array.isArray(m.events) ? m.events.filter((x): x is string => typeof x === 'string' && x.length <= 64).slice(0, 100) : ['*']);
              send({ type: 'subscribed', events: [...state.events] });
              return;
            }

            if (m.type === 'request' && typeof m.id === 'string' && m.id.length <= 64 && typeof m.method === 'string') {
              const reqId = m.id;
              const method = m.method;
              const reply = (ok: boolean, data: unknown, code?: string) =>
                send({ type: 'response', id: reqId, ok, ...(ok ? { data } : { error: data, ...(code ? { code } : {}) }) });
              if (!keyRateLimiter.allow(state.key.id)) {
                reply(false, `Troppe richieste: limite di ${lim.restPerMin} al minuto per chiave`, 'rate_limited');
                return;
              }
              if (m.params !== undefined && (typeof m.params !== 'object' || m.params === null || Array.isArray(m.params))) {
                reply(false, 'Parametri non validi', 'invalid_input');
                return;
              }
              const p = (m.params as Record<string, unknown> | undefined) ?? {};
              const currentKey = state.key;
              const has = (s: string) => {
                if (!currentKey.scopes.includes(s)) {
                  recordAudit('extapi.scope_denied', s, ip, { keyId: currentKey.id, result: 'denied', reason: 'missing_scope' }, currentKey.id, true);
                  throw new HttpError(403, 'scope', `Permesso mancante: ${s}`);
                }
              };
              const runAsync = async (): Promise<unknown> => {
                switch (method) {
                  case 'getActions':
                    has('actions:read');
                    assertAllowedParams(p, []);
                    return actionList();
                  case 'doAction':
                    has('actions:run');
                    assertAllowedParams(p, ['action', 'args']);
                    return runAction(String(p.action ?? ''), (p.args as Record<string, unknown>) ?? {}, currentKey.name);
                  case 'publish':
                    has('events:write');
                    assertAllowedParams(p, ['name', 'data', 'user']);
                    return publishCustom(String(p.name ?? ''), (p.data as Record<string, unknown>) ?? {}, currentKey.name, typeof p.user === 'string' ? p.user : undefined);
                  case 'getGlobal':
                    has('globals:read');
                    assertAllowedParams(p, ['name']);
                    return { value: String(p.name ?? '').startsWith('__') ? null : (automation.engine.getGlobal(String(p.name ?? '')) ?? null) };
                  case 'getStatus':
                    has('status:read');
                    assertAllowedParams(p, []);
                    return buildStatus();
                  case 'obsGetStatus':
                    has('obs:read');
                    assertAllowedParams(p, []);
                    return getObsStatus(ctx);
                  case 'obsGetScenes':
                    has('obs:read');
                    assertAllowedParams(p, []);
                    return getObsScenes(ctx);
                  case 'obsSelectScene': {
                    has('obs:control');
                    assertAllowedParams(p, ['sceneName']);
                    checkObsControlRate(currentKey, ip, 'obs.select_scene');
                    const r = await selectObsScene(ctx, p.sceneName);
                    recordAudit('extapi.obs_control', 'obs.select_scene', ip, { keyId: currentKey.id, result: 'ok' }, currentKey.id);
                    return r;
                  }
                  case 'obsSetMute': {
                    has('obs:control');
                    assertAllowedParams(p, ['inputName', 'muted']);
                    checkObsControlRate(currentKey, ip, 'obs.mute');
                    const r = await controlObsMute(ctx, p.inputName, p.muted);
                    recordAudit('extapi.obs_control', 'obs.mute', ip, { keyId: currentKey.id, result: 'ok' }, currentKey.id);
                    return r;
                  }
                  case 'obsControlOutput': {
                    has('obs:control');
                    assertAllowedParams(p, ['target', 'action']);
                    checkObsControlRate(currentKey, ip, 'obs.output');
                    const r = await controlObsOutput(ctx, p.target, p.action);
                    recordAudit('extapi.obs_control', 'obs.output', ip, { keyId: currentKey.id, target: p.target, action: p.action, result: 'ok' }, currentKey.id);
                    return r;
                  }
                  default:
                    throw new HttpError(400, 'unknown_method', 'Metodo sconosciuto');
                }
              };
              void runAsync().then(
                (data) => reply(true, data),
                (e: unknown) => {
                  if (e instanceof HttpError) reply(false, e.message, e.code);
                  else reply(false, e instanceof Error ? e.message : 'Errore interno');
                },
              );
              return;
            }

            send({ type: 'error', code: 'bad_message' });
          });

          socket.on('pong', () => {
            if (state) state.alive = true;
          });
          socket.on('close', () => {
            if (authTimer) clearTimeout(authTimer);
            sockets.delete(socket);
            syncPing();
          });
        },
      );

      // Ping dei client WebSocket: un solo compito nello Scheduler, attivo solo con client collegati.
      syncPing = () => {
        if (sockets.size && !pingTask) {
          pingTask = ctx.scheduler.every('extapi', 'ws-ping', 30_000, () => {
            for (const [ws, s] of sockets) {
              if (!s.alive) {
                ws.terminate();
                continue;
              }
              s.alive = false;
              ws.ping();
            }
          });
        } else if (!sockets.size && pingTask) {
          pingTask.cancel();
          pingTask = null;
        }
      };
    },

    stop() {
      for (const ws of sockets.keys()) ws.close(1001, 'shutdown');
      sockets.clear();
      ctx.scheduler.cancelOwner('extapi');
      pingTask = null;
    },
  };
}
