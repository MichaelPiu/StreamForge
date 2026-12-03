import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import type { ActionDef, ActionRunDto } from '@streamforge/shared';
import { SentRegistry, freshOrigin, readOrigin, stripReserved, withOrigin, currentOrigin, detached } from '../src/core/origin.ts';
import { obsAuth } from '../src/integrations/obs/connector.ts';
import { MAX_CHAT_CHAIN, OWN_BURST_MAX } from '../src/modules/automation/engine.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, waitUntil } from './helpers.ts';

// SR-02 / SR-11 (0.3.0): provenienza dei messaggi e degli eventi, protezione dai cicli di automazione.
// Twitch e OBS sono SIMULATI secondo i protocolli documentati (Helix, EventSub WebSocket,
// obs-websocket 5): nessun servizio reale è contattato. Il simulatore Twitch rimanda in chat ogni
// messaggio inviato, dall'account collegato, come fa Twitch: è l'eco che prima innescava i cicli.

type EchoMode = 'after' | 'before' | 'unmarked' | 'none';

interface TwitchSim {
  http: Server;
  wss: WebSocketServer;
  port: number;
  sent: string[];
  mode: EchoMode;
  notify(type: string, event: Record<string, unknown>): void;
  chat(text: string, from?: { id: string; login: string; badges?: string[] }, messageId?: string): void;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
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

async function twitchSim(): Promise<TwitchSim> {
  const sockets: WebSocket[] = [];
  let n = 0;
  let polls = 0;
  const sim = {} as TwitchSim;
  const notify = (type: string, event: Record<string, unknown>) => {
    const id = `n-${++n}`;
    for (const ws of sockets) ws.send(JSON.stringify({ metadata: { message_id: id, message_type: 'notification', subscription_type: type }, payload: { subscription: { type }, event } }));
  };
  const chat = (text: string, from = { id: '9', login: 'viewer', badges: [] as string[] }, messageId = `m-${++n}`) =>
    notify('channel.chat.message', { chatter_user_id: from.id, chatter_user_login: from.login, chatter_user_name: from.login, message: { text }, badges: (from.badges ?? []).map((set_id) => ({ set_id })), message_id: messageId });
  const http = createServer(async (req, res) => {
    const b = (await readBody(req)) as Record<string, unknown> | null;
    const url = new URL(req.url!, 'http://x');
    const json = (code: number, o: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url.pathname === '/oauth2/device') return json(200, { device_code: 'dev1', user_code: 'ABCD-EFGH', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
    if (url.pathname === '/oauth2/token') return polls++ === 0 ? json(400, { message: 'authorization_pending' }) : json(200, { access_token: 'tok1', refresh_token: 'ref1', scope: ['user:read:chat', 'user:write:chat'] });
    if (url.pathname === '/oauth2/validate') return json(200, {});
    if (req.headers.authorization !== 'Bearer tok1') return json(401, { message: 'invalid token' });
    if (url.pathname === '/helix/users') return json(200, { data: [{ id: '1001', login: 'streamer', display_name: 'Streamer' }] });
    if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
    if (url.pathname === '/helix/chat/messages') {
      const text = String(b?.message ?? '');
      sim.sent.push(text);
      const mid = `sent-${sim.sent.length}`;
      const self = { id: '1001', login: 'streamer', badges: ['broadcaster'] };
      if (sim.mode === 'before') {
        // Corsa: l'eco EventSub arriva prima della risposta HTTP.
        chat(text, self, mid);
        await new Promise((r) => setTimeout(r, 120));
        return json(200, { data: [{ message_id: mid, is_sent: true }] });
      }
      json(200, { data: [{ message_id: mid, is_sent: true }] });
      // 'unmarked': la piattaforma rimanda un id diverso e un testo alterato (marcatura impossibile).
      if (sim.mode === 'after') setTimeout(() => chat(text, self, mid), 20);
      if (sim.mode === 'unmarked') setTimeout(() => chat(`${text} ·`, self, `other-${mid}`), 20);
      return;
    }
    return json(404, { message: 'not found' });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as { port: number }).port;
  const wss = new WebSocketServer({ server: http, path: '/ws' });
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ metadata: { message_id: 'w1', message_type: 'session_welcome' }, payload: { session: { id: 'sess1', keepalive_timeout_seconds: 10 } } }));
  });
  return Object.assign(sim, { http, wss, port, sent: [] as string[], mode: 'after' as EchoMode, notify, chat });
}

async function obsSim(password: string) {
  const http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as { port: number }).port;
  const wss = new WebSocketServer({ server: http });
  const sockets: WebSocket[] = [];
  const sceneSets: string[] = [];
  const event = (eventType: string, eventData: unknown) => sockets.forEach((s) => s.send(JSON.stringify({ op: 5, d: { eventType, eventIntent: 1, eventData } })));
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
        const data = m.d.requestType === 'GetVersion' ? { obsVersion: '31.0.0', obsWebSocketVersion: '5.5.0' } : {};
        ws.send(JSON.stringify({ op: 7, d: { requestType: m.d.requestType, requestId: m.d.requestId, requestStatus: { result: true, code: 100 }, responseData: data } }));
        // Come OBS: il cambio di scena chiesto produce l'evento CurrentProgramSceneChanged.
        if (m.d.requestType === 'SetCurrentProgramScene') {
          const scene = String((m.d.requestData as { sceneName?: string })?.sceneName ?? '');
          sceneSets.push(scene);
          setTimeout(() => event('CurrentProgramSceneChanged', { sceneName: scene }), 10);
        }
      }
    });
  });
  return { http, wss, port, sceneSets, event };
}

let s: TestServer;
let sess: Session;
let tw: TwitchSim;
let obs: Awaited<ReturnType<typeof obsSim>>;
let seq = 0;

const node = (type: string, params: Record<string, unknown> = {}) => ({ id: `n${++seq}`, type, enabled: true, params });
async function action(name: string, subActions: ReturnType<typeof node>[], triggers: { type: string; criteria?: Record<string, unknown> }[]): Promise<string> {
  const r = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { name, queueId: 'default', subActions, triggers: triggers.map((t) => ({ criteria: {}, ...t })) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}
const runs = async (id: string) => (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${id}`)).body;
const runCount = (id: string) => s.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ?', [id])!.n;
const audits = (action: string, target: string) => s.sf.ctx.db.all<{ details: string }>('SELECT details FROM audit_log WHERE action = ? AND target = ? ORDER BY id', [action, target]).map((r) => JSON.parse(r.details) as Record<string, unknown>);
const enabled = async (id: string) => (await call<ActionDef>(s.base, sess, 'GET', `/api/v1/automation/actions/${id}`)).body.enabled;
const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
const engine = () => s.sf.modules.automation.engine;
/** Disattiva le azioni dei test precedenti: ogni test parte da un insieme pulito. */
async function disableAll() {
  for (const a of (await call<{ id: string; enabled: boolean }[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body) if (a.enabled) s.sf.modules.automation.store.setActionEnabled(a.id, false);
}

beforeAll(async () => {
  tw = await twitchSim();
  obs = await obsSim('obs-pass');
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
  s = await startServer();
  sess = await login(s.base);
  expect((await call(s.base, sess, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
  await call(s.base, sess, 'POST', '/api/v1/integrations/twitch/device');
  await call(s.base, sess, 'POST', '/api/v1/integrations/twitch/device/poll');
  expect((await call<{ status: string }>(s.base, sess, 'POST', '/api/v1/integrations/twitch/device/poll')).body.status).toBe('authorized');
  await waitUntil(async () => (await call<{ id: string; status: string }[]>(s.base, sess, 'GET', '/api/v1/integrations')).body.find((i) => i.id === 'twitch')?.status === 'connected', 5000);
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

describe('SR-02: provenienza (unità)', () => {
  it('readOrigin accetta solo la forma prodotta da StreamForge', () => {
    const o = freshOrigin('dashboard');
    expect(readOrigin({ __origin: o })).toEqual(o);
    for (const bad of [null, 'x', [], { kind: 'other', chain: 0, root: 'r' }, { kind: 'streamforge', chain: -1, root: 'r' }, { kind: 'streamforge', chain: 1.5, root: 'r' }, { kind: 'streamforge', chain: 0 }]) expect(readOrigin({ __origin: bad })).toBeNull();
    expect(readOrigin({ __origin: { kind: 'streamforge', chain: 2, root: 'r', source: 'inventata', actionId: 5 } })).toEqual({ kind: 'streamforge', source: 'other', chain: 2, root: 'r', runId: undefined, actionId: undefined, commandId: undefined });
  });
  it('stripReserved toglie le chiavi riservate (`__…`) e lascia le altre', () => {
    expect(stripReserved({ a: 1, __origin: { kind: 'streamforge' }, __chain: -5, __root: 'x', b_: 2 })).toEqual({ a: 1, b_: 2 });
  });
  it('contesto: withOrigin lo propaga nelle attese, detached lo toglie', async () => {
    const o = freshOrigin('other');
    await withOrigin(o, async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(currentOrigin()).toBe(o);
      expect(detached(() => currentOrigin())).toBeUndefined();
    });
    expect(currentOrigin()).toBeUndefined();
  });
  it('SentRegistry: id, impronta in attesa (consumata una volta), annullo, scadenza, limite', () => {
    const clock = { t: 0 };
    const r = new SentRegistry({ ttlMs: 1000, max: 3, pendingMs: 100, now: () => clock.t });
    const o = freshOrigin('other');
    // Impronta: l'eco dell'account collegato arriva prima della risposta.
    const ref = r.begin('  Ciao   a TUTTI ', o);
    expect(r.match('x1', 'ciao a tutti', false)).toBeNull(); // non è dell'account collegato
    expect(r.match('x1', 'ciao a tutti', true)).toBe(o);
    expect(r.match('x2', 'ciao a tutti', true)).toBeNull(); // consumata
    expect(r.match('x1', null, false)).toBe(o); // ora noto per id
    r.confirm(ref, 'x1');
    // Invio fallito: nessuna eco attesa.
    const ref2 = r.begin('b', o);
    r.cancel(ref2);
    expect(r.match(null, 'b', true)).toBeNull();
    // Scadenza dell'impronta e dell'id.
    r.begin('c', o);
    clock.t += 101;
    expect(r.match(null, 'c', true)).toBeNull();
    clock.t += 1000;
    expect(r.has('x1')).toBe(true);
    expect(r.match('x1', null, false)).toBeNull();
    // Limite di voci.
    for (const id of ['a', 'b', 'c', 'd']) r.confirm(r.begin(id, o), id);
    expect(r.has('a')).toBe(false);
    expect(r.has('d')).toBe(true);
  });
});

describe('SR-02: chat su Twitch (simulato)', () => {
  it('T1: un messaggio di un viewer avvia esattamente una esecuzione', async () => {
    await disableAll();
    const a = await action('T1', [node('core.comment')], [{ type: 'event.chat_message' }]);
    tw.chat('ciao a tutti');
    await waitUntil(async () => runCount(a) === 1, 5000);
    await settle();
    expect(runCount(a)).toBe(1);
  });

  it('T2+T3: risposta inviata una volta; la sua eco è riconosciuta, non riattiva nulla e finisce nell’audit', async () => {
    await disableAll();
    tw.mode = 'after';
    const before = tw.sent.length;
    const a = await action('Saluto', [node('chat.send', { platform: 'source', message: 'Ciao %user%!' })], [{ type: 'event.chat_message' }]);
    tw.chat('buongiorno');
    await waitUntil(() => tw.sent.length > before, 5000);
    await waitUntil(() => audits('automation.loop_blocked', a).length > 0, 5000);
    await settle();
    // Un solo messaggio, una sola esecuzione (prima della correzione: messaggi ed esecuzioni senza fine).
    expect(tw.sent.slice(before)).toEqual(['Ciao viewer!']);
    expect(runCount(a)).toBe(1);
    const echo = s.sf.ctx.db.get<{ data: string }>("SELECT data FROM events WHERE type = 'chat_message' AND message = 'Ciao viewer!'")!;
    const data = JSON.parse(echo.data) as Record<string, unknown>;
    expect(data.isBot).toBe(true);
    expect(readOrigin(data)).toMatchObject({ kind: 'streamforge', source: 'action', actionId: a, chain: 0 });
    expect(audits('automation.loop_blocked', a)[0]).toMatchObject({ reason: 'self_trigger', eventType: 'chat_message' });
  });

  it('esclusione predefinita: l’eco non attiva un’altra azione di chat; con opt-in sì, una volta', async () => {
    await disableAll();
    const sender = await action('Annuncio', [node('chat.send', { platform: 'twitch', message: 'Nuovo video online' })], [{ type: 'event.custom', criteria: { name: 'annuncia' } }]);
    const listener = await action('Ascolta', [node('core.comment')], [{ type: 'event.chat_message' }]);
    const optIn = await action('Ascolta anche i propri', [node('core.comment')], [{ type: 'event.chat_message', criteria: { includeOwnMessages: true } }]);
    engine().publish({ platform: 'custom', type: 'custom', data: { name: 'annuncia' } }, null);
    await waitUntil(() => runCount(optIn) === 1, 5000);
    await settle();
    expect(runCount(sender)).toBe(1);
    expect(runCount(listener)).toBe(0);
    expect(runCount(optIn)).toBe(1);
    expect(audits('automation.loop_blocked', listener)[0]).toMatchObject({ reason: 'own_message' });
    const r = (await runs(optIn))[0]!;
    expect(r.status).toBe('done');
  });

  it('T4: con opt-in l’azione che ha inviato il messaggio non si riattiva', async () => {
    await disableAll();
    const before = tw.sent.length;
    const a = await action('Eco con opt-in', [node('chat.send', { platform: 'source', message: 'ripeto: %message%' })], [{ type: 'event.chat_message', criteria: { includeOwnMessages: true } }]);
    tw.chat('ciao');
    await waitUntil(() => audits('automation.loop_blocked', a).length > 0, 5000);
    await settle();
    expect(tw.sent.length - before).toBe(1);
    expect(runCount(a)).toBe(1);
    expect(audits('automation.loop_blocked', a)[0]).toMatchObject({ reason: 'self_trigger' });
  });

  it('T5: due azioni che si rispondono in chat con opt-in: catena fermata a MAX_CHAT_CHAIN', async () => {
    await disableAll();
    const before = tw.sent.length;
    const a = await action('Ping', [node('chat.send', { platform: 'source', message: 'pong da A' })], [{ type: 'event.chat_message', criteria: { includeOwnMessages: true, contains: 'ping' } }]);
    const b = await action('Pong', [node('chat.send', { platform: 'source', message: 'ping da B' })], [{ type: 'event.chat_message', criteria: { includeOwnMessages: true, contains: 'pong' } }]);
    tw.chat('ping');
    await waitUntil(() => audits('automation.loop_blocked', a).length + audits('automation.loop_blocked', b).length > 0, 5000);
    await settle(1000);
    const total = runCount(a) + runCount(b);
    expect(total).toBe(MAX_CHAT_CHAIN + 1); // catena 0 (il viewer) … MAX_CHAT_CHAIN, poi stop
    expect(tw.sent.length - before).toBe(total);
    const reasons = [...audits('automation.loop_blocked', a), ...audits('automation.loop_blocked', b)].map((d) => d.reason);
    expect(reasons).toContain('chat_chain_limit');
    await settle(500);
    expect(runCount(a) + runCount(b)).toBe(total);
  });

  it('T6: eco consegnata prima della risposta di Helix: riconosciuta dall’impronta', async () => {
    await disableAll();
    tw.mode = 'before';
    const before = tw.sent.length;
    const a = await action('Corsa', [node('chat.send', { platform: 'source', message: 'risposta veloce' })], [{ type: 'event.chat_message', criteria: { contains: 'veloce' } }]);
    try {
      tw.chat('sei veloce?');
      await waitUntil(() => tw.sent.length > before, 5000);
      await waitUntil(() => !!s.sf.ctx.db.get("SELECT 1 FROM events WHERE type = 'chat_message' AND message = 'risposta veloce'"), 5000);
      await settle();
      expect(tw.sent.length - before).toBe(1);
      expect(runCount(a)).toBe(1);
      const data = JSON.parse(s.sf.ctx.db.get<{ data: string }>("SELECT data FROM events WHERE type = 'chat_message' AND message = 'risposta veloce'")!.data) as Record<string, unknown>;
      expect(readOrigin(data)?.actionId).toBe(a);
    } finally {
      tw.mode = 'after';
    }
  });

  it('T7: eco non riconoscibile (id e testo alterati): la rete di sicurezza sospende l’azione', async () => {
    await disableAll();
    tw.mode = 'unmarked';
    const before = tw.sent.length;
    const a = await action('Ciclo non marcato', [node('chat.send', { platform: 'source', message: 'eco %message%' })], [{ type: 'event.chat_message' }]);
    try {
      tw.chat('via');
      await waitUntil(() => audits('automation.loop_suspended', a).length > 0, 10_000);
      await settle();
      expect(await enabled(a)).toBe(false);
      const n = runCount(a);
      expect(n).toBeLessThanOrEqual(OWN_BURST_MAX + 1); // il primo dal viewer + al più OWN_BURST_MAX echi
      expect(tw.sent.length - before).toBe(n);
      expect(audits('automation.loop_suspended', a)[0]).toMatchObject({ reason: 'own_account_burst' });
      await settle(500);
      expect(runCount(a)).toBe(n);
    } finally {
      tw.mode = 'after';
    }
  });

  it('T8: un messaggio scritto a mano dallo streamer (id sconosciuto) attiva il trigger normalmente', async () => {
    await disableAll();
    const a = await action('Dallo streamer', [node('core.comment')], [{ type: 'event.chat_message', criteria: { contains: 'manuale' } }]);
    tw.chat('messaggio manuale', { id: '1001', login: 'streamer', badges: ['broadcaster'] });
    await waitUntil(() => runCount(a) === 1, 5000);
    await settle();
    expect(runCount(a)).toBe(1);
    expect(audits('automation.loop_blocked', a)).toEqual([]);
  });

  it('comandi: la risposta di un comando che contiene il comando stesso non lo riattiva', async () => {
    await disableAll();
    const before = tw.sent.length;
    const put = await call(s.base, sess, 'PUT', '/api/v1/automation/commands/eco', { name: 'eco', aliases: ['!eco'], mode: 'start', reply: '!eco %rawInput%', ignoreBot: false });
    expect(put.status).toBe(200);
    try {
      tw.chat('!eco prova');
      await waitUntil(() => tw.sent.length > before, 5000);
      await waitUntil(() => s.sf.ctx.db.all("SELECT 1 FROM audit_log WHERE action = 'automation.loop_blocked' AND target LIKE 'command:%'").length > 0, 5000);
      await settle();
      expect(tw.sent.length - before).toBe(1);
    } finally {
      await call(s.base, sess, 'DELETE', '/api/v1/automation/commands/eco');
    }
  });

  it('dashboard: il messaggio inviato dalla chat della dashboard non attiva i trigger di chat (salvo opt-in)', async () => {
    await disableAll();
    const a = await action('Da dashboard', [node('core.comment')], [{ type: 'event.chat_message' }]);
    const b = await action('Da dashboard con opt-in', [node('core.comment')], [{ type: 'event.chat_message', criteria: { includeOwnMessages: true } }]);
    expect((await call(s.base, sess, 'POST', '/api/v1/chat/send', { platform: 'twitch', message: 'scritto in dashboard' })).status).toBe(200);
    await waitUntil(() => runCount(b) === 1, 5000);
    await settle();
    expect(runCount(a)).toBe(0);
    const data = JSON.parse(s.sf.ctx.db.get<{ data: string }>("SELECT data FROM events WHERE type = 'chat_message' AND message = 'scritto in dashboard'")!.data) as Record<string, unknown>;
    expect(readOrigin(data)).toMatchObject({ source: 'dashboard', chain: 0 });
  });
});

describe('SR-11: eventi di sistema prodotti dalle azioni', () => {
  it('variabile globale che riattiva sé stessa: una sola esecuzione (prima: migliaia in pochi secondi)', async () => {
    await disableAll();
    const a = await action('Contatore', [node('core.global_set', { name: 'sr11', value: '1', operation: 'add' })], [{ type: 'global_changed', criteria: { name: 'sr11' } }]);
    engine().setGlobal('sr11', 0, true);
    await waitUntil(() => audits('automation.loop_blocked', a).length > 0, 5000);
    await settle();
    expect(runCount(a)).toBe(1);
    expect(engine().getGlobal('sr11')).toBe(1);
    expect(audits('automation.loop_blocked', a)[0]).toMatchObject({ reason: 'self_trigger', eventType: 'global_changed' });
  });

  it('riscrivere lo stesso valore non è una modifica: nessun evento global_changed', async () => {
    const count = () => s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'global_changed' AND data LIKE '%\"sr11same\"%'")!.n;
    engine().setGlobal('sr11same', 'x', true);
    engine().setGlobal('sr11same', 'x', true);
    engine().setGlobal('sr11same', 'y', true);
    expect(count()).toBe(2);
  });

  it('due azioni che si rimbalzano due variabili: ciclo rilevato, una sospesa, esecuzioni limitate', async () => {
    await disableAll();
    const a = await action('Ping var', [node('core.global_set', { name: 'sr11b', value: '1', operation: 'add' })], [{ type: 'global_changed', criteria: { name: 'sr11a' } }]);
    const b = await action('Pong var', [node('core.global_set', { name: 'sr11a', value: '1', operation: 'add' })], [{ type: 'global_changed', criteria: { name: 'sr11b' } }]);
    engine().setGlobal('sr11a', 0, true);
    await waitUntil(() => audits('automation.loop_suspended', a).length + audits('automation.loop_suspended', b).length > 0, 5000);
    await settle();
    const total = runCount(a) + runCount(b);
    expect(total).toBeLessThanOrEqual(8);
    expect([await enabled(a), await enabled(b)].filter((x) => !x)).toHaveLength(1);
    expect(engine().loopGuardStats().blocked.loop_detected).toBeGreaterThan(0);
    await settle(500);
    expect(runCount(a) + runCount(b)).toBe(total);
  });

  it('citazioni, gruppi ed eventi personalizzati: nessuna autoattivazione', async () => {
    await disableAll();
    const q = await action('Cita', [node('quote.add', { text: 'frase', author: 'x' })], [{ type: 'quote_added' }]);
    const g = await action('Gruppo', [node('group.add_user', { group: 'vip-sr11', user: 'u%runId%' })], [{ type: 'group_changed', criteria: { group: 'vip-sr11' } }]);
    const c = await action('Personalizzato', [node('core.trigger_custom_event', { name: 'sr11c', data: '' })], [{ type: 'event.custom', criteria: { name: 'sr11c' } }]);
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${q}/run`, {});
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${g}/run`, {});
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${c}/run`, {});
    await waitUntil(() => [q, g, c].every((id) => audits('automation.loop_blocked', id).length > 0), 5000);
    await settle();
    for (const id of [q, g, c]) {
      expect(runCount(id)).toBe(1);
      expect(audits('automation.loop_blocked', id)[0]).toMatchObject({ reason: 'self_trigger' });
    }
  });

  it('catena lunga di azioni diverse: fermata al limite (16), con audit', async () => {
    await disableAll();
    // Anello di 20 azioni diverse, ognuna modifica la variabile della successiva (nessuna si ripete).
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await action(`Anello ${i}`, [node('core.global_set', { name: `sr11-ring-${i + 1}`, value: '1', operation: 'add' })], [{ type: 'global_changed', criteria: { name: `sr11-ring-${i}` } }]));
    engine().setGlobal('sr11-ring-0', 1, false);
    await waitUntil(() => audits('automation.loop_blocked', ids[17]!).length > 0, 10_000);
    await settle();
    expect(ids.map((id) => runCount(id))).toEqual([...Array(17).fill(1), 0, 0, 0]); // catena 0…16
    expect(audits('automation.loop_blocked', ids[17]!)[0]).toMatchObject({ reason: 'chain_limit', chain: 17 });
  }, 30_000);

  it('ramificazione esponenziale: fermata dal budget per radice', async () => {
    await disableAll();
    // Ogni esecuzione pubblica due eventi «fan»: senza limiti sarebbero 2^16 esecuzioni.
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await action(`Ramo ${i}`, [node('core.trigger_custom_event', { name: `sr11-fan-${(i + 1) % 3}`, data: '' }), node('core.trigger_custom_event', { name: `sr11-fan-${(i + 1) % 3}`, data: '{"k":2}' })], [{ type: 'event.custom', criteria: { name: `sr11-fan-${i}` } }]));
    engine().publish({ platform: 'custom', type: 'custom', data: { name: 'sr11-fan-0' } }, null);
    await waitUntil(() => ids.some((id) => audits('automation.loop_suspended', id).length > 0 || audits('automation.loop_blocked', id).length > 0), 10_000);
    await settle(1500);
    const total = ids.reduce((n, id) => n + runCount(id), 0);
    expect(total).toBeLessThan(300);
    await settle(500);
    expect(ids.reduce((n, id) => n + runCount(id), 0)).toBe(total);
  }, 30_000);

  it('audit deduplicato: molti blocchi dello stesso tipo, una voce con il conteggio', async () => {
    await disableAll();
    const a = await action('Rumoroso', [node('core.global_set', { name: 'sr11d', value: '1', operation: 'add' })], [{ type: 'global_changed', criteria: { name: 'sr11d' } }]);
    for (let i = 0; i < 5; i++) await call(s.base, sess, 'POST', `/api/v1/automation/actions/${a}/run`, {});
    await waitUntil(() => runCount(a) === 5, 5000);
    await settle();
    expect(runCount(a)).toBe(5);
    expect(audits('automation.loop_blocked', a)).toHaveLength(1);
    expect(engine().loopGuardStats().blocked.self_trigger).toBeGreaterThanOrEqual(5);
  });
});

describe('SR-02: OBS e ingressi esterni', () => {
  it('OBS: l’azione che cambia scena non si riattiva con il proprio scene_changed; un cambio manuale sì', async () => {
    await disableAll();
    expect((await call(s.base, sess, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: obs.port, enabled: true, password: 'obs-pass' })).status).toBe(200);
    await waitUntil(async () => (await call<{ status: string }>(s.base, sess, 'GET', '/api/v1/integrations/obs')).body.status === 'connected', 5000);
    const before = obs.sceneSets.length;
    const a = await action('Torna in Live', [node('obs.set_scene', { scene: 'Live' })], [{ type: 'obs.scene_changed' }]);
    obs.event('CurrentProgramSceneChanged', { sceneName: 'Pausa' }); // cambio manuale in OBS
    await waitUntil(() => audits('automation.loop_blocked', a).length > 0, 5000);
    await settle();
    expect(obs.sceneSets.length - before).toBe(1);
    expect(runCount(a)).toBe(1);
    expect(audits('automation.loop_blocked', a)[0]).toMatchObject({ reason: 'self_trigger', eventType: 'scene_changed' });
  });

  it('webhook e API esterna non possono falsificare la provenienza', async () => {
    await disableAll();
    const a = await action('Da webhook', [node('core.comment')], [{ type: 'webhook' }]);
    const h = await call<{ path: string }>(s.base, sess, 'POST', '/api/v1/extapi/webhooks', { name: 'sr02' });
    expect(h.status).toBe(201);
    const path = h.body.path;
    // Origine falsa che imita un'azione e una catena oltre il limite: deve essere ignorata.
    const fake = { kind: 'streamforge', source: 'action', actionId: a, chain: 99, root: 'x' };
    const res = await fetch(`${s.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ __origin: fake, __chain: 99, __root: 'x', ok: 1 }) });
    expect(res.status).toBe(202);
    await waitUntil(() => runCount(a) === 1, 5000);
    const ev = s.sf.ctx.db.get<{ data: string }>("SELECT data FROM events WHERE platform = 'webhook' ORDER BY id DESC LIMIT 1")!;
    const data = JSON.parse(ev.data) as Record<string, unknown>;
    expect(data).not.toHaveProperty('__origin');
    expect(data).not.toHaveProperty('__chain');
    expect(data.ok).toBe(1);
    expect(audits('automation.loop_blocked', a)).toEqual([]);
  });

  it('avvio manuale o da API: gli argomenti riservati non accorciano né falsificano la catena', async () => {
    await disableAll();
    const a = await action('Manuale', [node('core.comment')], []);
    const r = await call<{ runId: string }>(s.base, sess, 'POST', `/api/v1/automation/actions/${a}/run`, { args: { __chain: 99, __root: 'falsa', __origin: 'streamforge' } });
    expect(r.status).toBeLessThan(300);
    await waitUntil(async () => (await runs(a)).some((x) => x.status === 'done'), 5000);
    const row = s.sf.ctx.db.get<{ args: string }>('SELECT args FROM automation_runs WHERE action_id = ?', [a])!;
    const args = JSON.parse(row.args) as Record<string, unknown>;
    expect(args.__chain).toBeUndefined();
    expect(args.__root).toBeUndefined();
    expect(args.__origin).toBeUndefined();
  });
});
