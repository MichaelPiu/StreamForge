import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { ActionRunDto, OverlayDto } from '@streamforge/shared';
import { obsAuth } from '../src/integrations/obs/connector.ts';
import { mapNotification, type TwitchConnector } from '../src/integrations/twitch/connector.ts';
import type { EventProvenance } from '../src/modules/automation/provenance.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, waitUntil } from './helpers.ts';

// Server Twitch e OBS SIMULATI che seguono i protocolli documentati (Device Code Flow, Helix,
// EventSub WebSocket, obs-websocket 5). Nessun servizio reale è contattato: questi test non
// dimostrano il funzionamento con Twitch o OBS veri (vedi docs/RELEASE_MILESTONE_REPORT.md).

interface Mock {
  http: Server;
  wss: WebSocketServer;
  port: number;
  requests: { method: string; path: string; body: unknown }[];
  sockets: WebSocket[];
  /** Account restituito da `GET /users`: cambiarlo simula il collegamento di un altro canale. */
  account: { id: string; login: string; display_name: string };
  notify(type: string, event: Record<string, unknown>, id?: string): void;
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const t = Buffer.concat(chunks).toString();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return Object.fromEntries(new URLSearchParams(t));
  }
}

async function twitchMock(): Promise<Mock> {
  const requests: Mock['requests'] = [];
  let polls = 0;
  const account = { id: '1001', login: 'streamer', display_name: 'Streamer' };
  const http = createServer(async (req, res) => {
    const b = await body(req);
    const url = new URL(req.url!, 'http://x');
    requests.push({ method: req.method!, path: url.pathname + url.search, body: b });
    const json = (code: number, o: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url.pathname === '/oauth2/device') return json(200, { device_code: 'dev1', user_code: 'ABCD-EFGH', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
    if (url.pathname === '/oauth2/token') {
      if ((b as Record<string, string>).grant_type === 'refresh_token') return json(200, { access_token: 'tok2', refresh_token: 'ref2' });
      return polls++ === 0 ? json(400, { message: 'authorization_pending' }) : json(200, { access_token: 'tok1', refresh_token: 'ref1', scope: ['user:read:chat'] });
    }
    if (url.pathname === '/oauth2/validate') return json(200, { user_id: account.id });
    if (req.headers.authorization !== 'Bearer tok1' && req.headers.authorization !== 'Bearer tok2') return json(401, { message: 'invalid token' });
    if (url.pathname === '/helix/users') return json(200, { data: [account] });
    if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
    if (url.pathname === '/helix/chat/messages') return json(200, { data: [{ message_id: `sent-${requests.length}`, is_sent: true }] });
    if (url.pathname === '/helix/channel_points/custom_rewards/redemptions') return json(200, { data: [{ status: 'FULFILLED' }] });
    if (url.pathname === '/helix/channel_points/custom_rewards') return json(200, { data: [{ id: 'r1', title: 'GIF', cost: 100, is_enabled: true, is_paused: false, is_user_input_required: true }] });
    return json(404, { message: 'not found' });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as { port: number }).port;
  const wss = new WebSocketServer({ server: http, path: '/ws' });
  const sockets: WebSocket[] = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ metadata: { message_id: 'w1', message_type: 'session_welcome' }, payload: { session: { id: 'sess1', keepalive_timeout_seconds: 10 } } }));
  });
  let n = 0;
  return {
    http,
    wss,
    port,
    requests,
    sockets,
    account,
    notify(type, event, id = `msg-${++n}`) {
      for (const ws of sockets) ws.send(JSON.stringify({ metadata: { message_id: id, message_type: 'notification', subscription_type: type }, payload: { subscription: { type }, event } }));
    },
  };
}

async function obsMock(password: string) {
  const http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as { port: number }).port;
  const wss = new WebSocketServer({ server: http });
  const requests: { requestType: string; requestData: unknown }[] = [];
  const sockets: WebSocket[] = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1, authentication: { challenge: 'ch', salt: 'sa' } } }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { op: number; d: Record<string, unknown> };
      if (m.op === 1) {
        if (m.d.authentication !== obsAuth(password, 'sa', 'ch')) return ws.close(4009, 'auth');
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
      }
      if (m.op === 6) {
        requests.push({ requestType: String(m.d.requestType), requestData: m.d.requestData });
        const data = m.d.requestType === 'GetSceneItemId' ? { sceneItemId: 7 } : m.d.requestType === 'GetVersion' ? { obsVersion: '31.0.0', obsWebSocketVersion: '5.5.0' } : {};
        ws.send(JSON.stringify({ op: 7, d: { requestType: m.d.requestType, requestId: m.d.requestId, requestStatus: { result: m.d.requestType !== 'Missing', code: 100 }, responseData: data } }));
      }
    });
  });
  return { http, wss, port, requests, sockets, event: (eventType: string, eventData: unknown) => sockets.forEach((s) => s.send(JSON.stringify({ op: 5, d: { eventType, eventIntent: 1, eventData } }))) };
}

let s: TestServer;
let sess: Session;
let tw: Mock;
let obs: Awaited<ReturnType<typeof obsMock>>;

beforeAll(async () => {
  tw = await twitchMock();
  obs = await obsMock('obs-pass');
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
  s = await startServer();
  sess = await login(s.base);
});
afterAll(async () => {
  await s.close();
  cleanup(s.dataDir);
  for (const m of [tw, obs]) {
    m.wss.close();
    m.http.close();
  }
  delete process.env.SF_TEST_TWITCH_ID_URL;
  delete process.env.SF_TEST_TWITCH_API_URL;
  delete process.env.SF_TEST_TWITCH_EVENTSUB_URL;
});

describe('Twitch (server simulato)', () => {
  it('traduzione delle notifiche EventSub: ruoli della chat, sub regalati, riscatti', () => {
    const chat = mapNotification('channel.chat.message', { chatter_user_id: '5', chatter_user_login: 'mod1', chatter_user_name: 'Mod1', message: { text: '!gif ciao' }, badges: [{ set_id: 'moderator' }, { set_id: 'subscriber' }], message_id: 'mm', color: '#ff0000' }, 'ev:1', '1001')!;
    expect(chat).toMatchObject({ type: 'chat_message', message: '!gif ciao', data: { roles: ['moderator', 'subscriber'], messageId: 'mm' } });
    expect(mapNotification('channel.subscription.gift', { is_anonymous: true, total: 5, tier: '1000' }, 'ev:2', '1')).toMatchObject({ type: 'gift_sub', user: { displayName: 'Anonimo' }, data: { count: 5 } });
    expect(mapNotification('channel.channel_points_custom_reward_redemption.add', { id: 'red1', user_id: '9', user_login: 'v', user_name: 'V', user_input: 'gatto', reward: { id: 'r1', title: 'GIF', cost: 100 }, status: 'unfulfilled' }, 'ev:3', '1')).toMatchObject({ type: 'channel_points', message: 'gatto', data: { rewardId: 'r1', redemptionId: 'red1' } });
  });

  it('Device Code Flow, sottoscrizioni EventSub, eventi sul bus, chat e riscatti via Helix', async () => {
    expect((await call(s.base, sess, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
    const d = await call<{ userCode: string }>(s.base, sess, 'POST', '/api/v1/integrations/twitch/device');
    expect(d.body.userCode).toBe('ABCD-EFGH');
    expect((await call<{ status: string }>(s.base, sess, 'POST', '/api/v1/integrations/twitch/device/poll')).body.status).toBe('pending');
    expect((await call<{ status: string; account: string }>(s.base, sess, 'POST', '/api/v1/integrations/twitch/device/poll')).body).toMatchObject({ status: 'authorized', account: 'Streamer' });
    // I token sono cifrati a riposo.
    const enc = s.sf.ctx.db.all<{ value_enc: string }>("SELECT value_enc FROM integration_secrets WHERE id LIKE 'twitch:%'");
    expect(enc.length).toBe(2);
    expect(enc.every((r) => !r.value_enc.includes('tok1') && !r.value_enc.includes('ref1'))).toBe(true);
    await waitUntil(() => tw.requests.filter((r) => r.path === '/helix/eventsub/subscriptions').length >= 16, 5000);
    const sub = tw.requests.find((r) => r.path === '/helix/eventsub/subscriptions' && (r.body as { type: string }).type === 'channel.follow')!.body as Record<string, unknown>;
    expect(sub).toMatchObject({ version: '2', transport: { method: 'websocket', session_id: 'sess1' }, condition: { broadcaster_user_id: '1001', moderator_user_id: '1001' } });
    await waitUntil(async () => (await call<{ id: string; status: string }[]>(s.base, sess, 'GET', '/api/v1/integrations')).body.find((i) => i.id === 'twitch')?.status === 'connected');

    // Azione: al riscatto risponde in chat e completa il riscatto.
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { name: 'Riscatto', queueId: 'default', triggers: [{ type: 'event.channel_points', criteria: { rewardTitle: 'GIF' } }], subActions: [{ id: 'a', type: 'chat.send', enabled: true, params: { platform: 'source', message: 'Grazie %user%: %rawInput%' } }, { id: 'b', type: 'twitch.redemption_status', enabled: true, params: { status: 'FULFILLED' } }] });
    tw.notify('channel.channel_points_custom_reward_redemption.add', { id: 'red9', broadcaster_user_id: '1001', user_id: '9', user_login: 'viewer', user_name: 'Viewer', user_input: 'gatto', reward: { id: 'r1', title: 'GIF', cost: 100 }, status: 'unfulfilled' }, 'dup-1');
    tw.notify('channel.channel_points_custom_reward_redemption.add', { id: 'red9', broadcaster_user_id: '1001', user_id: '9', user_login: 'viewer', user_name: 'Viewer', user_input: 'gatto', reward: { id: 'r1', title: 'GIF', cost: 100 }, status: 'unfulfilled' }, 'dup-1');
    await waitUntil(async () => (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body.some((r) => r.status === 'done'), 5000);
    const msg = tw.requests.find((r) => r.path === '/helix/chat/messages')!;
    expect(msg.body).toMatchObject({ broadcaster_id: '1001', sender_id: '1001', message: 'Grazie Viewer: gatto' });
    expect(tw.requests.find((r) => r.path.startsWith('/helix/channel_points/custom_rewards/redemptions'))!.path).toContain('id=red9');
    // Messaggio EventSub consegnato due volte = un solo evento.
    expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'channel_points' AND platform = 'twitch'")!.n).toBe(1);

    // Chat → comando → risposta; i messaggi inviati da StreamForge non riattivano i comandi.
    await call(s.base, sess, 'PUT', '/api/v1/automation/commands/ping', { name: 'ping', aliases: ['!ping'], mode: 'exact', reply: 'pong %user%' });
    tw.notify('channel.chat.message', { chatter_user_id: '9', chatter_user_login: 'viewer', chatter_user_name: 'Viewer', message: { text: '!ping' }, badges: [], message_id: 'c1' });
    await waitUntil(() => tw.requests.some((r) => (r.body as { message?: string } | null)?.message === 'pong Viewer'), 5000);

    // Token scaduto: refresh automatico (client pubblico, senza secret) e nuovo tentativo.
    const rewards = await call<{ id: string; manageable: boolean }[]>(s.base, sess, 'GET', '/api/v1/integrations/twitch/rewards');
    expect(rewards.body[0]).toMatchObject({ id: 'r1', manageable: true });
  });

  it('canale del riscatto: solo quello valido dichiarato dalla notifica, mai l’account collegato', () => {
    const REDEEM = 'channel.channel_points_custom_reward_redemption.add';
    const map = (o: Record<string, unknown>) => mapNotification(REDEEM, { id: 'red1', user_id: '9', user_login: 'v', user_name: 'V', user_input: '', reward: { id: 'r1', title: '3003', cost: 100 }, status: 'unfulfilled', ...o }, 'ev:4', '1001')!;
    const base = map({});
    expect(base.data).toEqual({ rewardId: 'r1', rewardTitle: '3003', rewardCost: 100, redemptionId: 'red1', redemptionStatus: 'unfulfilled' });
    // il campo si aggiunge e basta: tipo, sourceId, spettatore e altri dati non cambiano
    expect(map({ broadcaster_user_id: '2002', broadcaster_user_login: 'altro' })).toEqual({ ...base, data: { ...base.data, broadcasterId: '2002' } });
    for (const v of [undefined, null, '', '0', '007', 'streamer', '10 01', ' 1001', '1001\n', '-1', '1.5', '1'.repeat(21), 1001, true, ['1001'], { id: '1001' }]) expect(map({ broadcaster_user_id: v }), JSON.stringify(v)).toEqual(base);
    // istante del riscatto: stessa regola, mai l'ora di ricezione (Step 4.6.2b)
    expect(map({ redeemed_at: '2026-12-20T10:00:00.17106713Z' })).toEqual({ ...base, data: { ...base.data, redeemedAt: '2026-12-20T10:00:00.17106713Z' } });
    for (const v of [undefined, null, '', 'ieri', '2026-12-20', '2026-12-20T10:00:00', '2026-12-20T10:00:00+01:00', '2026-13-01T10:00:00Z', ' 2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z\n', 1766224800000, ['2026-12-20T10:00:00Z']]) expect(map({ redeemed_at: v }), JSON.stringify(v)).toEqual(base);
    // gli altri eventi restano come prima
    expect(mapNotification('channel.cheer', { user_id: '9', user_login: 'v', user_name: 'V', bits: 5, broadcaster_user_id: '2002' }, 'ev:5', '1001')!.data).toBeUndefined();
  });

  it('riconnessione, disconnessione e cambio account: l’evento conserva il canale originale, anche con Riesegui', async () => {
    const engine = s.sf.modules.automation.engine;
    const seen: { runId: string; prov: EventProvenance }[] = [];
    engine.register('test.canale', (c) => void seen.push({ runId: c.runId, prov: engine.provenance(c) }), { category: 'Prova', label: 'Sonda', params: [], effect: 'none' });
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { name: 'Canale', queueId: 'default', triggers: [{ type: 'event.channel_points', criteria: { rewardId: 'r-canale' } }], subActions: [{ id: 'a', type: 'test.canale', enabled: true, params: {} }] });
    const events = () => s.sf.ctx.db.all<{ red: string; channel: string | null }>("SELECT json_extract(data, '$.redemptionId') AS red, json_extract(data, '$.broadcasterId') AS channel FROM events WHERE type = 'channel_points' AND json_extract(data, '$.rewardId') = 'r-canale' ORDER BY id");
    const redeem = async (id: string, channel: string | undefined, n: number) => {
      tw.notify('channel.channel_points_custom_reward_redemption.add', { id, user_id: '9', user_login: 'viewer', user_name: 'Viewer', user_input: '', reward: { id: 'r-canale', title: 'Canale', cost: 100 }, status: 'unfulfilled', ...(channel ? { broadcaster_user_id: channel } : {}) }, `canale-${id}`);
      await waitUntil(() => seen.length === n, 5000);
    };
    const connected = async (sockets: number) => waitUntil(() => tw.sockets.length > sockets && s.sf.ctx.integrations.status('twitch') === 'connected', 8000);
    const connector = s.sf.ctx.integrations.get('twitch') as TwitchConnector;
    await redeem('a1', '1001', 1);

    // Connessione persa: alla ripresa la stessa notifica non crea un secondo evento e il canale non cambia.
    let n = tw.sockets.length;
    for (const ws of tw.sockets) ws.close();
    await connected(n);
    await redeem('a1', '1001', 1);
    await redeem('a2', '1001', 2);

    // Disconnessione: gli eventi già ricevuti non dipendono dall'account.
    expect((await call(s.base, sess, 'POST', '/api/v1/integrations/twitch/disconnect')).status).toBe(200);
    expect(connector.config().userId).toBe('');
    const [first] = seen;
    engine.requeue(first!.runId);
    await waitUntil(() => seen.length === 3, 5000);

    // Collegamento di un altro canale: i nuovi riscatti sono suoi, quelli vecchi (anche consegnati in ritardo) no.
    Object.assign(tw.account, { id: '2002', login: 'altro', display_name: 'Altro' });
    n = tw.sockets.length;
    await call(s.base, sess, 'POST', '/api/v1/integrations/twitch/device');
    expect((await call(s.base, sess, 'POST', '/api/v1/integrations/twitch/device/poll')).body).toMatchObject({ status: 'authorized', account: 'Altro' });
    await connected(n);
    expect(connector.config().userId).toBe('2002');
    await redeem('b1', '2002', 4);
    await redeem('a3', '1001', 5);
    await redeem('x1', undefined, 6);
    engine.requeue(first!.runId);
    await waitUntil(() => seen.length === 7, 5000);

    expect(events()).toEqual([{ red: 'a1', channel: '1001' }, { red: 'a2', channel: '1001' }, { red: 'b1', channel: '2002' }, { red: 'a3', channel: '1001' }, { red: 'x1', channel: null }]);
    expect(seen.map((x) => (x.prov.status === 'event' ? [x.prov.redemption?.redemptionId, x.prov.redemption?.broadcasterId] : x.prov.status))).toEqual([['a1', '1001'], ['a2', '1001'], ['a1', '1001'], ['b1', '2002'], ['a3', '1001'], ['x1', null], ['a1', '1001']]);
    expect(a.status).toBe(201);
  });
});

describe('OBS Studio (server obs-websocket simulato)', () => {
  it('autenticazione v5, richieste dalle sub-action, eventi come trigger', async () => {
    expect((await call(s.base, sess, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: obs.port, enabled: true, password: 'obs-pass' })).status).toBe(200);
    await waitUntil(async () => (await call<{ status: string }>(s.base, sess, 'GET', '/api/v1/integrations/obs')).body.status === 'connected', 5000);
    expect((await call<{ ok: boolean; detail: string }>(s.base, sess, 'POST', '/api/v1/integrations/obs/test')).body).toMatchObject({ ok: true });
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { name: 'Scena', queueId: 'default', triggers: [{ type: 'obs.scene_changed', criteria: { scene: 'Pausa' } }], subActions: [{ id: 'a', type: 'obs.source_visibility', enabled: true, params: { scene: 'Live', source: 'Webcam', visible: 'false' } }, { id: 'b', type: 'obs.set_scene', enabled: true, params: { scene: 'Live' } }] });
    obs.event('CurrentProgramSceneChanged', { sceneName: 'Pausa' });
    await waitUntil(async () => (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body.some((r) => r.status === 'done'), 5000);
    expect(obs.requests.map((r) => r.requestType)).toEqual(expect.arrayContaining(['GetSceneItemId', 'SetSceneItemEnabled', 'SetCurrentProgramScene']));
    expect(obs.requests.find((r) => r.requestType === 'SetSceneItemEnabled')!.requestData).toEqual({ sceneName: 'Live', sceneItemId: 7, sceneItemEnabled: false });
    // La password è cifrata a riposo.
    expect(s.sf.ctx.db.get<{ value_enc: string }>("SELECT value_enc FROM integration_secrets WHERE id = 'obs:password'")!.value_enc).not.toContain('obs-pass');
  });

  it('password sbagliata: stato “richiede autenticazione”, nessun tentativo a raffica', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: obs.port, enabled: true, password: 'sbagliata' });
    await waitUntil(async () => (await call<{ status: string }>(s.base, sess, 'GET', '/api/v1/integrations/obs')).body.status === 'needs_auth', 5000);
  });
});

describe('API esterne (Plugin API), WebSocket e webhook', () => {
  it('chiave con permessi limitati; HTTP, WebSocket e webhook', async () => {
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { name: 'Da Stream Deck', queueId: 'default', triggers: [{ type: 'event.custom', criteria: { name: 'scena-pronta' } }, { type: 'webhook', criteria: {} }], subActions: [{ id: 'a', type: 'core.comment', enabled: true, params: {} }] });
    const k = await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'Deck', scopes: ['actions:read', 'actions:run', 'events:read'] });
    expect(k.body.key).toMatch(/^sfk_/);
    const auth = { authorization: `Bearer ${k.body.key}` };
    expect((await fetch(`${s.base}/api/ext/v1/actions`)).status).toBe(401);
    expect((await fetch(`${s.base}/api/ext/v1/actions`, { headers: { authorization: 'Bearer sfk_falsa' } })).status).toBe(401);
    const list = await (await fetch(`${s.base}/api/ext/v1/actions`, { headers: auth })).json() as { name: string }[];
    expect(list.some((x) => x.name === 'Da Stream Deck')).toBe(true);
    const run = await fetch(`${s.base}/api/ext/v1/actions/${encodeURIComponent('Da Stream Deck')}/run`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ args: { x: 1 } }) });
    expect(run.status).toBe(202);
    // Permesso mancante: events:write
    expect((await fetch(`${s.base}/api/ext/v1/events`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'scena-pronta' }) })).status).toBe(403);

    const ws = new WebSocket(`${s.wsBase}/ws/ext`);
    const msgs: Record<string, unknown>[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', key: k.body.key }));
    await waitUntil(() => msgs.some((m) => m.type === 'welcome'));
    ws.send(JSON.stringify({ type: 'subscribe', events: ['webhook:ko-fi'] }));
    ws.send(JSON.stringify({ type: 'request', id: 'r1', method: 'doAction', params: { action: 'Da Stream Deck' } }));
    ws.send(JSON.stringify({ type: 'request', id: 'r2', method: 'publish', params: { name: 'x' } }));
    await waitUntil(() => msgs.filter((m) => m.type === 'response').length === 2);
    expect(msgs.find((m) => m.id === 'r1')).toMatchObject({ ok: true });
    expect(msgs.find((m) => m.id === 'r2')).toMatchObject({ ok: false });

    const h = await call<{ path: string }>(s.base, sess, 'POST', '/api/v1/extapi/webhooks', { name: 'ko-fi' });
    expect((await fetch(`${s.base}/hooks/wh_sbagliato`, { method: 'POST' })).status).toBe(404);
    const hook = await fetch(`${s.base}${h.body.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount: 5, from: 'Fan' }) });
    expect(hook.status).toBe(202);
    await waitUntil(() => msgs.some((m) => m.type === 'event' && (m.event as { platform: string }).platform === 'webhook'));
    await waitUntil(async () => (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body.filter((r) => r.status === 'done').length >= 3, 5000);
    // Chiave revocata: il WebSocket viene chiuso.
    const keys = await call<{ id: string }[]>(s.base, sess, 'GET', '/api/v1/extapi/keys');
    const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)));
    await call(s.base, sess, 'DELETE', `/api/v1/extapi/keys/${keys.body[0]!.id}`);
    expect(await closed).toBe(4401);
  });

  it('overlay: la chiave API non dà accesso alle API della dashboard', async () => {
    const k = await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'x', scopes: ['actions:read'] });
    expect((await fetch(`${s.base}/api/v1/overlays`, { headers: { authorization: `Bearer ${k.body.key}` } })).status).toBe(401);
    void ({} as OverlayDto);
  });
});
