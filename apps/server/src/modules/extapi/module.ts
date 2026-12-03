import { createHash, timingSafeEqual } from 'node:crypto';
import { Type } from 'typebox';
import type { WebSocket } from 'ws';
import type { FastifyRequest } from 'fastify';
import type { StreamEvent } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { EXTAPI_MIGRATIONS } from './migrations.ts';
import { HttpError } from '../../api/http.ts';
import { randomToken, ulid } from '../../core/ids.ts';
import type { AutomationModule } from '../automation/module.ts';
import type { Database } from '../../core/db/database.ts';
import { stripReserved } from '../../core/origin.ts';

/**
 * API esterne e Plugin API (fuori processo): HTTP con chiave, WebSocket per eventi e richieste,
 * webhook in entrata. I plugin non girano dentro StreamForge: si collegano con una chiave che
 * ha solo i permessi concessi (isolamento). Pensata per Stream Deck, Touch Portal, script, bot.
 *
 *   Authorization: Bearer sfk_<id>_<segreto>   (salvata come hash SHA-256, mai in chiaro)
 *   GET  /api/ext/v1/actions                      actions:read
 *   POST /api/ext/v1/actions/:idOrName/run        actions:run     { args? }
 *   POST /api/ext/v1/events                       events:write    { name, data?, user? }
 *   GET  /api/ext/v1/globals/:name                globals:read
 *   PUT  /api/ext/v1/globals/:name                globals:write   { value, persisted? }
 *   WS   /ws/ext  → { type:'auth', key } → { type:'subscribe', events:['*'] } / { type:'request', id, method, params }
 *   POST /hooks/:token                            webhook in entrata (token per webhook)
 */

export { EXTAPI_MIGRATIONS };

/** Permessi delle chiavi. `creator:*` (M5) servono solo con il modulo Creator attivo; nessuna chiave li riceve da sola. */
export const API_SCOPES = ['actions:read', 'actions:run', 'events:read', 'events:write', 'globals:read', 'globals:write', 'creator:now_playing', 'creator:goal_adjust'] as const;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface KeyRow {
  id: string;
  name: string;
  scopes: string[];
}

/** Verifica una chiave `sfk_<id>_<segreto>` (hash SHA-256, confronto a tempo costante). */
export function verifyApiKey(db: Database, raw: string | undefined): KeyRow | null {
  const m = /^sfk_([0-9A-Z]{26})_([A-Za-z0-9_-]{40,64})$/.exec(raw ?? '');
  if (!m) return null;
  const r = db.get<{ id: string; name: string; hash: string; scopes: string }>('SELECT * FROM api_keys WHERE id = ?', [m[1]!]);
  if (!r) return null;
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

export function extApiModule(ctx: AppContext, deps: { automation: AutomationModule }): AppModule {
  const { automation } = deps;
  const sockets = new Map<WebSocket, { key: KeyRow; events: Set<string> | null; alive: boolean }>();
  /**
   * SR-05: le richieste via WebSocket hanno lo stesso limite della API HTTP (120 al minuto),
   * contato per chiave e condiviso da tutti i socket della stessa chiave. Finestra scorrevole;
   * le voci senza richieste recenti si eliminano, quindi la mappa resta grande al più quanto le chiavi.
   */
  const WS_LIMIT = 120;
  const WS_WINDOW_MS = 60_000;
  const wsWindows = new Map<string, number[]>();
  const wsAllow = (keyId: string): boolean => {
    const t = Date.now();
    const w = (wsWindows.get(keyId) ?? []).filter((x) => t - x < WS_WINDOW_MS);
    if (w.length >= WS_LIMIT) {
      wsWindows.set(keyId, w);
      return false;
    }
    w.push(t);
    wsWindows.set(keyId, w);
    for (const [k, v] of wsWindows) if (!v.length || t - v[v.length - 1]! >= WS_WINDOW_MS) wsWindows.delete(k);
    return true;
  };
  let pingTask: { cancel(): void } | null = null;
  let syncPing: () => void = () => {};

  const verify = (raw: string | undefined): KeyRow | null => verifyApiKey(ctx.db, raw);
  const need = (req: FastifyRequest, scope: string): KeyRow => requireApiKey(ctx.db, req, scope);

  const actionList = () => automation.store.actions().map((a) => ({ id: a.id, name: a.name, group: a.group, enabled: a.enabled }));
  const runAction = (idOrName: string, args: Record<string, unknown>, by: string) => {
    const a = automation.store.action(idOrName) ?? automation.store.actionByName(idOrName);
    if (!a) throw new HttpError(404, 'not_found', 'Azione non trovata');
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args).slice(0, 50)) if (/^[A-Za-z_]\w{0,40}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) clean[k] = typeof v === 'string' ? v.slice(0, 2000) : v;
    return { runId: automation.engine.enqueue(a.id, { ...clean, platform: 'api', source: by }, `api:${by}`) };
  };
  const publishCustom = (name: string, data: Record<string, unknown>, by: string, user?: string) => {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(name)) throw new HttpError(400, 'invalid_input', 'Nome evento non valido');
    const body = JSON.stringify(data ?? {});
    if (body.length > 8192) throw new HttpError(413, 'too_large', 'Dati troppo grandi');
    const r = ctx.bus.publish({ platform: 'custom', type: 'custom', user: user ? { id: `api-${user}`, login: user.toLowerCase(), displayName: user } : null, data: { ...stripReserved(JSON.parse(body) as Record<string, unknown>), name, origin: by } });
    return { eventId: r.event.id };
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
        if (sockets.size) broadcast({ type: 'event', event: e }, `${e.platform}:${e.type}`);
      });

      // --- Gestione chiavi e webhook (dashboard) ------------------------------------
      app.get('/api/v1/extapi/keys', { preHandler: guards.auth }, async () => ctx.db.all<{ id: string; name: string; scopes: string; created_at: string; last_used: string | null }>('SELECT id, name, scopes, created_at, last_used FROM api_keys ORDER BY created_at').map((r) => ({ id: r.id, name: r.name, scopes: JSON.parse(r.scopes) as string[], createdAt: r.created_at, lastUsed: r.last_used })));
      app.post('/api/v1/extapi/keys', { preHandler: guards.mutate, schema: { body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60 }), scopes: Type.Array(Type.Union(API_SCOPES.map((s) => Type.Literal(s))), { minItems: 1, maxItems: API_SCOPES.length }) }, { additionalProperties: false }) } }, async (req, reply) => {
        const b = req.body as { name: string; scopes: string[] };
        const id = ulid();
        const secret = randomToken(32);
        ctx.db.run('INSERT INTO api_keys (id, name, hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)', [id, b.name, sha(secret), JSON.stringify([...new Set(b.scopes)]), new Date().toISOString()]);
        ctx.audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'extapi.key_created', target: id, details: { scopes: b.scopes }, ip: req.ip });
        // La chiave completa è mostrata solo ora.
        return reply.code(201).header('Cache-Control', 'no-store').send({ id, key: `sfk_${id}_${secret}` });
      });
      app.delete('/api/v1/extapi/keys/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } }, async (req) => {
        const { id } = req.params as { id: string };
        const ok = ctx.db.run('DELETE FROM api_keys WHERE id = ?', [id]).changes > 0;
        for (const [ws, s] of sockets) if (s.key.id === id) ws.close(4401, 'key_revoked');
        ctx.audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'extapi.key_revoked', target: id, ip: req.ip });
        return { ok };
      });
      app.get('/api/v1/extapi/webhooks', { preHandler: guards.auth }, async () => ctx.db.all<{ id: string; name: string; hint: string; enabled: number; created_at: string; last_used: string | null }>('SELECT id, name, hint, enabled, created_at, last_used FROM webhooks ORDER BY created_at').map((r) => ({ id: r.id, name: r.name, hint: r.hint, enabled: r.enabled === 1, createdAt: r.created_at, lastUsed: r.last_used })));
      app.post('/api/v1/extapi/webhooks', { preHandler: guards.mutate, schema: { body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60, pattern: '^[A-Za-z0-9 _.-]+$' }) }, { additionalProperties: false }) } }, async (req, reply) => {
        const id = ulid();
        const token = `wh_${randomToken(32)}`;
        ctx.db.run('INSERT INTO webhooks (id, name, hash, hint, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)', [id, (req.body as { name: string }).name, sha(token), token.slice(-4), new Date().toISOString()]);
        return reply.code(201).header('Cache-Control', 'no-store').send({ id, path: `/hooks/${token}` });
      });
      app.delete('/api/v1/extapi/webhooks/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } }, async (req) => ({ ok: ctx.db.run('DELETE FROM webhooks WHERE id = ?', [(req.params as { id: string }).id]).changes > 0 }));

      // --- API HTTP esterna -----------------------------------------------------------
      const rl = { rateLimit: { max: 120, timeWindow: '1 minute' } };
      app.get('/api/ext/v1/actions', { config: rl }, async (req) => {
        need(req, 'actions:read');
        return actionList();
      });
      app.post('/api/ext/v1/actions/:id/run', { config: rl, schema: { params: Type.Object({ id: Type.String({ maxLength: 100 }) }), body: Type.Optional(Type.Object({ args: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Union([Type.String({ maxLength: 2000 }), Type.Number(), Type.Boolean()]))) }, { additionalProperties: false })) } }, async (req, reply) => {
        const k = need(req, 'actions:run');
        return reply.code(202).send(runAction((req.params as { id: string }).id, (req.body as { args?: Record<string, unknown> } | undefined)?.args ?? {}, k.name));
      });
      app.post('/api/ext/v1/events', { config: rl, schema: { body: Type.Object({ name: Type.String({ maxLength: 64 }), data: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Unknown())), user: Type.Optional(Type.String({ maxLength: 64 })) }, { additionalProperties: false }) } }, async (req, reply) => {
        const k = need(req, 'events:write');
        const b = req.body as { name: string; data?: Record<string, unknown>; user?: string };
        return reply.code(201).send(publishCustom(b.name, b.data ?? {}, k.name, b.user));
      });
      app.get('/api/ext/v1/globals/:name', { config: rl, schema: { params: Type.Object({ name: Type.String({ maxLength: 80 }) }) } }, async (req) => {
        need(req, 'globals:read');
        const { name } = req.params as { name: string };
        if (name.startsWith('__')) throw new HttpError(403, 'reserved', 'Variabile riservata');
        return { name, value: automation.engine.getGlobal(name) ?? null };
      });
      app.put('/api/ext/v1/globals/:name', { config: rl, schema: { params: Type.Object({ name: Type.String({ maxLength: 80, pattern: '^[A-Za-z_][\\w.]*$' }) }), body: Type.Object({ value: Type.Union([Type.String({ maxLength: 10_000 }), Type.Number(), Type.Boolean(), Type.Null()]), persisted: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (req) => {
        need(req, 'globals:write');
        const { name } = req.params as { name: string };
        if (name.startsWith('__')) throw new HttpError(403, 'reserved', 'Variabile riservata');
        const b = req.body as { value: unknown; persisted?: boolean };
        automation.engine.setGlobal(name, b.value, b.persisted !== false);
        return { ok: true };
      });

      // --- Webhook in entrata ----------------------------------------------------------
      app.post('/hooks/:token', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, bodyLimit: 16 * 1024, schema: { params: Type.Object({ token: Type.String({ maxLength: 80 }) }) } }, async (req, reply) => {
        const { token } = req.params as { token: string };
        const h = ctx.db.get<{ id: string; name: string; enabled: number }>('SELECT id, name, enabled FROM webhooks WHERE hash = ?', [sha(token)]);
        if (!h || !h.enabled) throw new HttpError(404, 'not_found', 'Webhook non trovato');
        ctx.db.run('UPDATE webhooks SET last_used = ? WHERE id = ?', [new Date().toISOString(), h.id]);
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : { body: req.body ?? null };
        const flat: Record<string, unknown> = {};
        // Le chiavi riservate (`__origin`, `__chain`…) non arrivano dall'esterno: la provenienza non si falsifica.
        for (const [k, v] of Object.entries(stripReserved(body)).slice(0, 50)) flat[k.slice(0, 40)] = typeof v === 'object' && v !== null ? JSON.stringify(v).slice(0, 2000) : v;
        ctx.bus.publish({ platform: 'webhook', type: h.name.toLowerCase().replace(/[^a-z0-9_.:-]+/g, '_').slice(0, 60) || 'hook', user: null, data: { ...flat, hookId: h.id, hookName: h.name } });
        return reply.code(202).send({ ok: true });
      });

      // --- WebSocket esterno ---------------------------------------------------------------
      app.get('/ws/ext', { websocket: true }, (socket) => {
        let state: { key: KeyRow; events: Set<string> | null; alive: boolean } | null = null;
        const authTimer = setTimeout(() => socket.close(4401, 'auth_timeout'), 5000);
        const send = (m: unknown) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(m));
        socket.on('message', (raw, bin) => {
          let m: { type?: string; key?: string; events?: unknown; id?: string; method?: string; params?: Record<string, unknown> };
          try {
            if (bin) throw new Error('binary');
            m = JSON.parse(String(raw));
          } catch {
            socket.close(4400, 'bad_message');
            return;
          }
          if (!state) {
            const k = m.type === 'auth' ? verify(m.key) : null;
            if (!k) {
              send({ type: 'error', code: 'invalid_key' });
              socket.close(4401, 'invalid_key');
              return;
            }
            clearTimeout(authTimer);
            state = { key: k, events: null, alive: true };
            sockets.set(socket, state);
            syncPing();
            send({ type: 'welcome', name: k.name, scopes: k.scopes, version: ctx.config.version });
            return;
          }
          if (m.type === 'subscribe') {
            state.events = new Set(Array.isArray(m.events) ? m.events.filter((x): x is string => typeof x === 'string').slice(0, 100) : ['*']);
            send({ type: 'subscribed', events: [...state.events] });
            return;
          }
          if (m.type === 'request' && typeof m.id === 'string') {
            const reply = (ok: boolean, data: unknown) => send({ type: 'response', id: m.id, ok, ...(ok ? { data } : { error: data }) });
            if (!wsAllow(state.key.id)) return send({ type: 'response', id: m.id, ok: false, error: 'Troppe richieste: limite di 120 al minuto per chiave', code: 'rate_limited' });
            try {
              const p = m.params ?? {};
              const has = (s: string) => {
                if (!state!.key.scopes.includes(s)) throw new HttpError(403, 'scope', `Permesso mancante: ${s}`);
              };
              switch (m.method) {
                case 'getActions':
                  has('actions:read');
                  return reply(true, actionList());
                case 'doAction':
                  has('actions:run');
                  return reply(true, runAction(String(p.action ?? ''), (p.args as Record<string, unknown>) ?? {}, state.key.name));
                case 'publish':
                  has('events:write');
                  return reply(true, publishCustom(String(p.name ?? ''), (p.data as Record<string, unknown>) ?? {}, state.key.name, typeof p.user === 'string' ? p.user : undefined));
                case 'getGlobal':
                  has('globals:read');
                  return reply(true, { value: String(p.name ?? '').startsWith('__') ? null : (automation.engine.getGlobal(String(p.name ?? '')) ?? null) });
                default:
                  return reply(false, 'Metodo sconosciuto');
              }
            } catch (e) {
              return reply(false, e instanceof Error ? e.message : String(e));
            }
          }
        });
        socket.on('pong', () => {
          if (state) state.alive = true;
        });
        socket.on('close', () => {
          clearTimeout(authTimer);
          sockets.delete(socket);
          syncPing();
        });
      });
      // Ping dei client WebSocket: un solo compito nello Scheduler, attivo solo con client collegati.
      syncPing = () => {
        if (sockets.size && !pingTask)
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
        else if (!sockets.size && pingTask) {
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
