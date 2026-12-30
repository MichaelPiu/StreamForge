import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import type { ActionDef, EffectJob, StreamEvent, SubActionNode } from '@streamforge/shared';
import { SentRegistry, freshOrigin } from '../src/core/origin.ts';
import { obsAuth } from '../src/integrations/obs/connector.ts';
import { YouTubeConnector } from '../src/integrations/youtube/connector.ts';
import { ACTOR_ADMIN, type RunCtx, type SubActionHandler } from '../src/modules/automation/engine.ts';
import { type AutomationStore, type RestoreMark, mergeRestoreMarks, readRestoreMark } from '../src/modules/automation/store.ts';
import type { EffectQueue } from '../src/modules/effects/queue.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4e.2c.4 — chiusura di E4-18:
// - E4-25: l'origine di un effetto in coda non si scarta finché l'effetto non è finito;
// - E4-26: avvio e arresto di diretta e registrazione (OBS), ban e timeout (Twitch) riconosciuti come effetti di chi li ha chiesti;
// - E4-29: due restrizioni sullo stesso lavoro si uniscono.
// Server, bus, motore, code e connettori reali; OBS e Twitch SIMULATI in locale secondo i protocolli documentati. Contrassegni scritti a mano.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const MARK = { v: 1, ids: [uuid(2)] };

let srv: TestServer;
let s: Session;
let seq = 0;
let calls: string[] = [];
let inside: ((c: RunCtx) => void | Promise<void>) | null = null;

const engine = () => srv.sf.modules.automation.engine;
const inner = () => engine() as unknown as { store: AutomationStore; handlers: Map<string, SubActionHandler>; restrictionOf(e: StreamEvent): RestoreMark | null };
const store = () => inner().store;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const node = (type: string, params: Record<string, unknown> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params });
const action = (subActions: SubActionNode[], id = `a${++seq}`): string => {
  store().saveAction({
    id, name: id, group: '', queueId: 'parallela', enabled: true, random: false, concurrent: false, alwaysRun: false, priority: 0, maxAttempts: 1, retryDelayMs: 50, timeoutMs: 30_000,
    onError: 'stop', kind: 'action', subActions,
  } as unknown as ActionDef);
  return id;
};
const listen = (type: string): string => {
  const id = action([node('core.comment'), node('net.fetch')], `l${++seq}`);
  store().saveTrigger({ id: `t${++seq}`, actionId: id, type, enabled: true, criteria: {} } as never);
  return id;
};
/** Esecuzione accodata con il contrassegno dato, come la lascerebbe un ripristino. */
const start = (nodes: SubActionNode[], mark?: unknown): string => {
  const [id, a] = [`r${String(++seq).padStart(6, '0')}`, action(nodes)];
  db().run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [
    id, a, a, JSON.stringify({ __actor: ACTOR_ADMIN, ...(mark === undefined ? {} : { __restored: mark }) }), Date.now(),
  ]);
  engine().pump();
  return id;
};
const status = (run: string) => db().get<{ status: string }>('SELECT status FROM automation_runs WHERE id = ?', [run])?.status;
const done = async (run: string, as = 'done') => {
  await waitUntil(() => !['queued', 'running'].includes(status(run)!), 10_000);
  expect(status(run), db().get<{ error: string | null }>('SELECT error FROM automation_runs WHERE id = ?', [run])?.error ?? '').toBe(as);
};
const runsBy = (a: string) =>
  db()
    .all<{ status: string; args: string }>('SELECT status, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a])
    .map((r) => [r.status, (JSON.parse(r.args) as Record<string, unknown>).__restored]);
const heard = async (a: string, n: number) => {
  await waitUntil(() => runsBy(a).length >= n && runsBy(a).every(([st]) => st !== 'queued' && st !== 'running'), 10_000);
  return runsBy(a);
};
const events = (type: string) => db().all<{ data: string }>('SELECT data FROM events WHERE type = ? ORDER BY id', [type]).map((e) => JSON.parse(e.data) as Record<string, unknown>);

// --- OBS simulato -----------------------------------------------------------------------
/** Che cosa fa OBS con una richiesta: accetta e annuncia, annuncia prima di rispondere, rifiuta, non risponde, accetta senza annunciare. */
type Reply = 'after' | 'before' | 'refuse' | 'silent' | 'quiet';
const obs = { http: null as unknown as Server, wss: null as unknown as WebSocketServer, port: 0, sockets: [] as WebSocket[], got: [] as string[], reply: 'after' as Reply };
const obsEvent = (output: 'Stream' | 'Record', active: boolean) => {
  for (const w of obs.sockets) w.send(JSON.stringify({ op: 5, d: { eventType: `${output}StateChanged`, eventIntent: 64, eventData: { outputActive: active, outputState: `OBS_WEBSOCKET_OUTPUT_${active ? 'STARTED' : 'STOPPED'}` } } }));
};
async function startObs() {
  obs.http = createServer();
  await new Promise<void>((r) => obs.http.listen(0, '127.0.0.1', r));
  obs.port = (obs.http.address() as { port: number }).port;
  obs.wss = new WebSocketServer({ server: obs.http });
  obs.wss.on('connection', (ws) => {
    obs.sockets.push(ws);
    ws.on('close', () => (obs.sockets = obs.sockets.filter((x) => x !== ws)));
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1, authentication: { challenge: 'ch', salt: 'sa' } } }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { op: number; d: { requestType: string; requestId: string; authentication?: string } };
      if (m.op === 1) return void (m.d.authentication === obsAuth('obs-pass', 'sa', 'ch') ? ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })) : ws.close(4009));
      const { requestType: t, requestId } = m.d;
      obs.got.push(t);
      const x = /^(Start|Stop|Toggle)(Stream|Record)$/.exec(t);
      const answer = (ok: boolean) => ws.send(JSON.stringify({ op: 7, d: { requestType: t, requestId, requestStatus: ok ? { result: true, code: 100 } : { result: false, code: 500 }, responseData: {} } }));
      if (!x) return answer(true);
      const tell = () => obsEvent(x[2] as 'Stream' | 'Record', x[1] !== 'Stop');
      if (obs.reply === 'refuse') return answer(false);
      if (obs.reply === 'silent') return;
      if (obs.reply === 'before') tell();
      answer(true);
      if (obs.reply === 'after') setTimeout(tell, 10);
    });
  });
}
const obsReady = () => waitUntil(async () => (await call<{ status: string }>(srv.base, s, 'GET', '/api/v1/integrations/obs')).body.status === 'connected', 10_000);

// --- Twitch simulato --------------------------------------------------------------------
type Ban = { user: string; duration?: number };
const tw = { http: null as unknown as Server, wss: null as unknown as WebSocketServer, sockets: [] as WebSocket[], bans: [] as Ban[], reply: 'after' as Reply | 'error', chats: 0 };
const notify = (type: string, event: Record<string, unknown>) => {
  for (const w of tw.sockets) w.send(JSON.stringify({ metadata: { message_id: `n${++seq}`, message_type: 'notification', subscription_type: type }, payload: { subscription: { type }, event } }));
};
const banned = (user: string, o: { by?: string; duration?: number } = {}) =>
  notify('channel.ban', { user_id: user, user_login: `u${user}`, user_name: `u${user}`, moderator_user_id: o.by ?? '1001', moderator_user_login: 'x', is_permanent: o.duration === undefined, ends_at: null, reason: '' });
const chatted = (text: string) => notify('channel.chat.message', { chatter_user_id: '1001', chatter_user_login: 'streamer', chatter_user_name: 'Streamer', message: { text }, badges: [], message_id: `m${++seq}` });
async function startTwitch() {
  let polls = 0;
  tw.http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, 'http://x');
    const json = (code: number, o: unknown) => void res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (url.pathname === '/oauth2/device') return json(200, { device_code: 'd', user_code: 'ABCD-EFGH', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
    if (url.pathname === '/oauth2/token') return polls++ === 0 ? json(400, { message: 'authorization_pending' }) : json(200, { access_token: 'tok1', refresh_token: 'ref1', scope: [] });
    if (url.pathname === '/helix/users') {
      const l = url.searchParams.get('login');
      return json(200, { data: [l ? { id: l.slice(1), login: l } : { id: '1001', login: 'streamer', display_name: 'Streamer' }] });
    }
    if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
    if (url.pathname === '/helix/chat/messages') {
      tw.chats++;
      return json(tw.reply === 'error' ? 503 : 400, { message: 'no' });
    }
    if (url.pathname === '/helix/moderation/bans') {
      const { data } = JSON.parse(text) as { data: { user_id: string; duration?: number } };
      const b: Ban = { user: data.user_id, ...(data.duration ? { duration: data.duration } : {}) };
      tw.bans.push(b);
      if (tw.reply === 'refuse') return json(400, { message: 'already banned' });
      if (tw.reply === 'error') return json(503, { message: 'riprova' });
      if (tw.reply === 'before') {
        banned(b.user, b);
        await new Promise((r) => setTimeout(r, 100));
      }
      json(200, { data: [{}] });
      if (tw.reply === 'after') setTimeout(() => banned(b.user, b), 10);
      return;
    }
    return json(url.pathname === '/oauth2/validate' ? 200 : 404, {});
  });
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => {
    tw.sockets.push(ws);
    ws.send(JSON.stringify({ metadata: { message_id: 'w', message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 600 } } }));
    // Un secondo messaggio fa valere i 600 secondi: il primo controllo di silenzio parte prima che il connettore li abbia letti.
    ws.send(JSON.stringify({ metadata: { message_id: 'k', message_type: 'session_keepalive' }, payload: {} }));
  });
  return (tw.http.address() as { port: number }).port;
}

const ENV = ['SF_TEST_TWITCH_ID_URL', 'SF_TEST_TWITCH_API_URL', 'SF_TEST_TWITCH_EVENTSUB_URL'] as const;
beforeAll(async () => {
  await startObs();
  const port = await startTwitch();
  [`http://127.0.0.1:${port}`, `http://127.0.0.1:${port}/helix`, `ws://127.0.0.1:${port}/ws`].forEach((v, i) => (process.env[ENV[i]!] = v));
  const { dataDir, sf, close } = await startServer();
  sf.ctx.db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '') ON CONFLICT DO UPDATE SET enabled = 1");
  await close();
  srv = await startServer({ dataDir });
  s = await login(srv.base);
  db().run("INSERT OR IGNORE INTO automation_queues (id, name, blocking, paused) VALUES ('parallela', 'parallela', 0, 0)");
  inner().handlers.set('core.comment', async (c) => {
    calls.push(`ordinario:${c.action.id}`);
    if (c.action.id.startsWith('a')) await inside?.(c);
  });
  inner().handlers.set('net.fetch', (c) => void calls.push(`vietato:${c.action.id}`));
  expect((await call(srv.base, s, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: obs.port, enabled: true, password: 'obs-pass' })).status).toBe(200);
  await obsReady();
  await call(srv.base, s, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' });
  await call(srv.base, s, 'POST', '/api/v1/integrations/twitch/device');
  await call(srv.base, s, 'POST', '/api/v1/integrations/twitch/device/poll');
  await call(srv.base, s, 'POST', '/api/v1/integrations/twitch/device/poll');
  await waitUntil(async () => (await call<{ id: string; status: string }[]>(srv.base, s, 'GET', '/api/v1/integrations')).body.find((i) => i.id === 'twitch')?.status === 'connected', 10_000);
}, 60_000);
afterAll(async () => {
  await srv.close();
  cleanup(srv.dataDir);
  for (const m of [obs, tw]) {
    m.wss.close();
    m.http.close();
  }
  for (const k of ENV) delete process.env[k];
});
beforeEach(() => {
  for (const a of store().actions()) store().setActionEnabled(a.id, false);
  calls = [];
  inside = null;
  obs.reply = 'after';
  tw.reply = 'after';
});

describe('unione delle restrizioni (E4-29)', () => {
  const mark = (v: unknown) => readRestoreMark({ __restored: v })!;
  const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => uuid(from + i));
  const valid = (...n: number[]) => mark({ v: 1, ids: n.map(uuid) });

  it('una sola restrizione resta identica, qualunque sia la sua forma; nessuna resta nessuna', () => {
    expect(mergeRestoreMarks(null, null)).toBeNull();
    for (const v of [MARK, { v: 1, ids: [], incomplete: true }, { v: 2, x: 'dopo' }, 'rotto', null, []]) {
      const m = mark(v);
      expect(mergeRestoreMarks(m, null)).toBe(m);
      expect(mergeRestoreMarks(null, m)).toBe(m);
      expect(mergeRestoreMarks(m, mark(structuredClone(v)))).toEqual(m);
    }
  });

  it('due restrizioni valide: tutti gli id, una volta sola', () => {
    expect(mergeRestoreMarks(valid(1, 2), valid(2, 3))).toEqual({ state: 'valid', ids: [uuid(1), uuid(2), uuid(3)], stored: { v: 1, ids: [uuid(1), uuid(2), uuid(3)] } });
    expect(mergeRestoreMarks(valid(3), valid(1))!.ids).toEqual([uuid(3), uuid(1)]);
  });

  it('oltre 16 id: il primo e gli ultimi 15, dichiarato incompleto; 16 esatti restano completi', () => {
    const at = (a: number, b: number) => mergeRestoreMarks(mark({ v: 1, ids: ids(1, a) }), mark({ v: 1, ids: ids(100, b) }))!;
    expect(at(8, 8)).toMatchObject({ state: 'valid', ids: [...ids(1, 8), ...ids(100, 8)] });
    expect(at(9, 8)).toEqual({ state: 'incomplete', ids: [uuid(1), ...ids(3, 7), ...ids(100, 8)], stored: { v: 1, ids: [uuid(1), ...ids(3, 7), ...ids(100, 8)], incomplete: true } });
    expect(at(16, 16).ids).toEqual([uuid(1), ...ids(101, 15)]);
  });

  it.each([
    ['incompleta', { v: 1, ids: [uuid(9)], incomplete: true }, [uuid(9)]],
    ['versione sconosciuta', { v: 2, ids: [uuid(9)] }, []],
    ['malformata', 'rotto', []],
  ])('%s con una valida, nei due ordini: gli id noti restano e l’unione è incompleta', (_n, v, extra) => {
    expect(mergeRestoreMarks(valid(1), mark(v))).toEqual({ state: 'incomplete', ids: [uuid(1), ...extra], stored: { v: 1, ids: [uuid(1), ...extra], incomplete: true } });
    expect(mergeRestoreMarks(mark(v), valid(1))).toMatchObject({ state: 'incomplete', ids: [...extra, uuid(1)] });
  });

  it('due illeggibili diverse: resta una restrizione, senza id e incompleta', () => {
    expect(mergeRestoreMarks(mark({ v: 2 }), mark('rotto'))).toEqual({ state: 'incomplete', ids: [], stored: { v: 1, ids: [], incomplete: true } });
  });

  it('evento con un’origine ripresa e un contesto ripreso: l’esecuzione che avvia le porta entrambe; con un’origine persa resta incompleta', async () => {
    const l = listen('community_badge');
    const run = start([node('core.log', { message: 'x' })], { v: 1, ids: [uuid(7)] });
    await done(run);
    const publish = (runId: string) =>
      bus().publish({
        platform: 'system', type: 'community_badge', sourceId: `x${++seq}`, user: { id: 'twitch:a', login: 'a', displayName: 'a' },
        data: { badgeId: 'b', __restored: MARK, __origin: { kind: 'streamforge', source: 'action', runId, chain: 0, root: `run:${runId}` } },
      } as never);
    publish(run);
    publish('mai-esistita');
    expect(await heard(l, 2)).toEqual([
      ['interrupted', { v: 1, ids: [uuid(7), uuid(2)] }],
      ['interrupted', { v: 1, ids: [uuid(2)], incomplete: true }],
    ]);
    expect(calls.filter((c) => c.startsWith('vietato'))).toEqual([]);
  });
});

describe('origini degli effetti (E4-25)', () => {
  const effects = () => srv.sf.modules.effects!;
  const queue = () => effects().queue as unknown as Pick<EffectQueue, 'enqueue' | 'approve' | 'complete' | 'snapshot'> & { d: { deliver: () => number }; pendingApproval: Map<string, EffectJob> };

  it('oltre 5000 effetti in attesa di approvazione dopo quello di un’esecuzione ripresa: quando finisce, la restrizione c’è ancora', async () => {
    const fx = effects().store;
    const prev = fx.settings();
    const e = fx.effects().find((x) => x.enabled)!;
    fx.saveSettings({ ...prev, globalCooldownMs: 0, userCooldownMs: 0, dedupWindowMs: 0, requests: { ...prev.requests, enabled: true, approval: true, who: 'everyone', source: 'local', blocklist: [] } });
    fx.saveEffect({ ...e, name: 'zzprova', media: [{ ...(e.media[0] ?? {}), provider: 'local' } as never] });
    const deliver = queue().d.deliver;
    queue().d.deliver = () => 1;
    try {
      const search = inner().handlers.get('effects.search')!;
      const ask = (times: number) => (inside = async (c) => {
        for (let i = 0; i < times; i++) await search(c, { query: 'zzprova', provider: 'local' }, node('effects.search'));
        expect(c.args.get('effectStatus')).toBe('pending_approval');
      });
      ask(1);
      await done(start([node('core.comment')], MARK));
      const [marked] = [...queue().pendingApproval.keys()];
      ask(5001);
      await done(start([node('core.comment')]));
      const last = [...queue().pendingApproval.keys()].at(-1)!;
      ask(1);
      await done(start([node('core.comment')], MARK));
      expect(queue().pendingApproval.size).toBe(5003);
      const recent = [...queue().pendingApproval.keys()].at(-1)!;
      const l = listen('effect_played');
      // Il moderatore ne approva uno alla volta; l'overlay (simulato) li dichiara finiti.
      for (const [i, id] of [marked!, last, recent].entries()) {
        expect(queue().approve(id, true)).toBe(true);
        // La coda libera il posto al giro successivo: l'effetto parte allora.
        await waitUntil(() => queue().snapshot().playing.some((j) => j.id === id), 5000);
        expect(queue().complete(id, 'done')).toBe(true);
        await heard(l, i + 1);
      }
      expect(await heard(l, 3)).toEqual([['interrupted', MARK], ['done', undefined], ['interrupted', MARK]]);
      expect(calls.filter((c) => c === `vietato:${l}`)).toHaveLength(1);
    } finally {
      queue().d.deliver = deliver;
      queue().pendingApproval.clear();
      fx.saveSettings(prev);
      fx.saveEffect(e);
    }
  }, 60_000);

  it('un effetto chiesto dalla Dashboard mentre altri hanno un’origine non ne riceve nessuna', async () => {
    const deliver = queue().d.deliver;
    queue().d.deliver = () => 1;
    try {
      const l = listen('effect_played');
      const e = effects().store.effects().find((x) => x.enabled)!;
      await done(start([node('effects.play', { effectId: e.id })], MARK));
      const r = queue().enqueue({ effect: e, source: 'dashboard', bypassLimits: true });
      expect(r.ok).toBe(true);
      for (let i = 0; i < 2; i++) {
        await waitUntil(() => queue().snapshot().playing.length > 0, 5000);
        for (const j of queue().snapshot().playing) queue().complete(j.id, 'done');
      }
      expect((await heard(l, 2)).sort()).toEqual([['done', undefined], ['interrupted', MARK]]);
    } finally {
      queue().d.deliver = deliver;
    }
  });
});

describe('OBS: diretta e registrazione (E4-26)', () => {
  const both = [['obs.stream', 'Stream', 'obs.streaming'], ['obs.record', 'Record', 'obs.recording']] as const;

  it.each(both)('%s chiesto da un’esecuzione ripresa: chi ascolta l’evento ne eredita la restrizione, qualunque sia l’ordine di OBS', async (type, _o, trigger) => {
    const l = listen(trigger);
    let n = 0;
    for (const reply of ['after', 'before'] as const) {
      obs.reply = reply;
      for (const state of ['start', 'stop', 'toggle']) {
        await done(start([node(type, { state })], MARK));
        expect((await heard(l, ++n)).at(-1), `${reply} ${state}`).toEqual(['interrupted', MARK]);
      }
    }
    expect(calls).not.toContain(`vietato:${l}`);
  });

  it.each(both)('%s chiesto da un’esecuzione libera, o a mano in OBS: resta libero; una richiesta vale per un solo evento', async (type, output, trigger) => {
    const l = listen(trigger);
    await done(start([node(type, { state: 'start' })]));
    expect(await heard(l, 1)).toEqual([['done', undefined]]);
    await done(start([node(type, { state: 'start' })], MARK));
    await heard(l, 2);
    obsEvent(output, false);
    expect(await heard(l, 3)).toEqual([['done', undefined], ['interrupted', MARK], ['done', undefined]]);
    expect(events(trigger === 'obs.streaming' ? 'streaming' : 'recording').at(-1)).not.toHaveProperty('__origin');
  });

  it('un arresto richiesto non spiega un avvio, e un’uscita non spiega l’altra', async () => {
    const [a, b] = [listen('obs.streaming'), listen('obs.recording')];
    obs.reply = 'quiet';
    await done(start([node('obs.stream', { state: 'stop' })], MARK));
    obsEvent('Record', false);
    expect(await heard(b, 1)).toEqual([['done', undefined]]);
    obsEvent('Stream', true);
    expect(await heard(a, 1)).toEqual([['done', undefined]]);
    obsEvent('Stream', false);
    expect(await heard(a, 2)).toEqual([['done', undefined], ['interrupted', MARK]]);
  });

  it('avvio accettato che finisce in un arresto: è ancora l’esito di quella richiesta', async () => {
    const l = listen('obs.streaming');
    obs.reply = 'quiet';
    await done(start([node('obs.stream', { state: 'start' })], MARK));
    obsEvent('Stream', false);
    expect(await heard(l, 1)).toEqual([['interrupted', MARK]]);
  });

  it('richiesta rifiutata: l’evento successivo è di qualcun altro', async () => {
    const l = listen('obs.streaming');
    obs.reply = 'refuse';
    await done(start([node('obs.stream', { state: 'start' })], MARK), 'failed');
    obsEvent('Stream', true);
    expect(await heard(l, 1)).toEqual([['done', undefined]]);
  });

  it('OBS non risponde ma avvia lo stesso: la restrizione non si perde', async () => {
    const l = listen('obs.recording');
    obs.reply = 'silent';
    await done(start([node('obs.record', { state: 'start' })], MARK), 'failed');
    obsEvent('Record', true);
    expect(await heard(l, 1)).toEqual([['interrupted', MARK]]);
  }, 20_000);

  it('connessione caduta dopo un avvio accettato: l’esito annunciato al ricollegamento è ancora di quella richiesta, ma non oltre un minuto', async () => {
    const l = listen('obs.streaming');
    obs.reply = 'quiet';
    for (let i = 0; i < 2; i++) await done(start([node('obs.stream', { state: 'start' })], MARK));
    for (const w of obs.sockets) w.terminate();
    await waitUntil(() => obs.sockets.length === 0, 5000);
    await waitUntil(() => obs.sockets.length === 1, 10_000);
    await obsReady();
    obsEvent('Stream', true);
    expect(await heard(l, 1)).toEqual([['interrupted', MARK]]);
    const waiting = (srv.sf.ctx.integrations.get('obs') as unknown as { outputRequests: { until: number }[] }).outputRequests;
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.until - Date.now()).toBeLessThanOrEqual(60_000);
    waiting[0]!.until = Date.now() - 1;
    obsEvent('Stream', true);
    expect(await heard(l, 2)).toEqual([['interrupted', MARK], ['done', undefined]]);
  }, 20_000);

  it('una richiesta scade, e quella fatta a un altro OBS non spiega gli eventi di questo', async () => {
    const l = listen('obs.streaming');
    obs.reply = 'quiet';
    const c = srv.sf.ctx.integrations.get('obs') as unknown as { outputRequests: { until: number; address: string }[] };
    await done(start([node('obs.stream', { state: 'start' })], MARK));
    expect(c.outputRequests).toHaveLength(1);
    expect(c.outputRequests[0]!.until - Date.now()).toBeLessThanOrEqual(3600_000);
    c.outputRequests[0]!.address = 'altro-pc:4455';
    obsEvent('Stream', true);
    expect(await heard(l, 1)).toEqual([['done', undefined]]);
    // Scaduta: la richiesta successiva la toglie anche se OBS non annuncia più nulla.
    c.outputRequests[0]!.until = Date.now() - 1;
    await done(start([node('obs.stream', { state: 'start' })], MARK));
    expect(c.outputRequests).toHaveLength(1);
    obsEvent('Stream', true);
    expect((await heard(l, 2))[1]).toEqual(['interrupted', MARK]);
    expect(c.outputRequests).toHaveLength(0);
  });
});

describe('Twitch: ban e timeout (E4-26)', () => {
  it('collegato un altro account, un ban chiesto da quello di prima non spiega i suoi', async () => {
    const l = listen('event.ban');
    tw.reply = 'quiet';
    await done(start([node('chat.ban', { platform: 'twitch', user: 'u601', reason: '' })], MARK));
    const c = srv.sf.ctx.integrations.get('twitch') as unknown as { config(): { userId: string } };
    const real = c.config.bind(c);
    const other = vi.spyOn(c, 'config').mockImplementation(() => ({ ...real(), userId: '2002' }));
    try {
      banned('601', { by: '2002' });
      expect(await heard(l, 1)).toEqual([['done', undefined]]);
    } finally {
      other.mockRestore();
    }
    banned('601');
    expect((await heard(l, 2))[1]).toEqual(['interrupted', MARK]);
  });

  it.each([['chat.ban', 'event.ban'], ['chat.timeout', 'event.timeout']])('%s chiesto da un’esecuzione ripresa o libera, con l’evento prima o dopo la risposta', async (type, trigger) => {
    const l = listen(trigger);
    let n = 0;
    for (const reply of ['after', 'before'] as const) {
      tw.reply = reply;
      for (const [mark, want] of [[MARK, ['interrupted', MARK]], [undefined, ['done', undefined]]] as const) {
        await done(start([node(type, { platform: 'twitch', user: `u${++seq}`, seconds: 30, reason: '' })], mark));
        expect((await heard(l, ++n)).at(-1), reply).toEqual(want);
      }
    }
  });

  it('un altro utente, un altro moderatore, un altro tipo o un secondo ban restano indipendenti', async () => {
    const [b, t] = [listen('event.ban'), listen('event.timeout')];
    tw.reply = 'quiet';
    await done(start([node('chat.ban', { platform: 'twitch', user: 'u501', reason: '' })], MARK));
    banned('502');
    expect(await heard(b, 1)).toEqual([['done', undefined]]);
    banned('501', { by: '77' });
    expect((await heard(b, 2))[1]).toEqual(['done', undefined]);
    banned('501', { duration: 5 });
    expect(await heard(t, 1)).toEqual([['done', undefined]]);
    banned('501');
    expect((await heard(b, 3))[2]).toEqual(['interrupted', MARK]);
    banned('501');
    expect((await heard(b, 4))[3]).toEqual(['done', undefined]);
  });

  it('rifiuto di Twitch: nessuna attesa; errore 5xx: il ban può essere avvenuto e la restrizione resta', async () => {
    const l = listen('event.ban');
    for (const [reply, want] of [['refuse', ['done', undefined]], ['error', ['interrupted', MARK]]] as const) {
      tw.reply = reply;
      const u = `${++seq}`;
      await done(start([node('chat.ban', { platform: 'twitch', user: `u${u}`, reason: '' })], MARK), 'failed');
      banned(u);
      expect((await heard(l, reply === 'refuse' ? 1 : 2)).at(-1), reply).toEqual(want);
    }
  });

  it('messaggio in chat con esito incerto: l’eco è ancora riconosciuta; se è stato rifiutato no', async () => {
    const l = listen('event.chat_message');
    store().saveTrigger({ id: `t${++seq}`, actionId: l, type: 'event.chat_message', enabled: true, criteria: { includeOwnMessages: true, contains: 'incerto' } } as never);
    for (const [reply, want] of [['error', true], ['refuse', false]] as const) {
      tw.reply = reply;
      await done(start([node('chat.send', { platform: 'twitch', message: `incerto ${reply}` })], MARK), 'failed');
      const n = events('chat_message').length;
      chatted(`incerto ${reply}`);
      await waitUntil(() => events('chat_message').length > n, 5000);
      expect(Object.hasOwn(events('chat_message').at(-1)!, '__origin'), reply).toBe(want);
    }
  });

  it('YouTube: stessa regola per un messaggio con esito incerto o rifiutato', async () => {
    const got: { message?: string | null; data?: Record<string, unknown> }[] = [];
    let items: unknown[] = [];
    let fail: () => { ok: boolean; status: number; text(): string } = () => ({ ok: true, status: 200, text: () => '{}' });
    const cfg = { get: () => ({ liveChatId: 'chat', channelId: 'UC1', dailyBudget: 10_000, liveHours: 1 }), set: () => undefined, secret: () => 'x', setSecret: () => undefined };
    const outbound = { request: async (q: { method: string }) => (q.method === 'POST' ? fail() : { ok: true, status: 200, text: () => JSON.stringify({ items }) }) };
    const yt = new YouTubeConnector(cfg as never, undefined, { outbound: outbound as never, schedule: () => () => undefined });
    Object.assign(yt, { stopped: false, ctx: { emit: (e: never) => got.push(e), setStatus: () => undefined, log: { warn: () => undefined } } });
    await yt.poll();
    const reply = (status: number) => () => ({ ok: false, status, text: () => '{}' });
    const lost = () => {
      throw new Error('timeout');
    };
    for (const [f, text, want] of [[lost, 'persa', true], [reply(503), 'errore', true], [reply(403), 'rifiutata', false]] as const) {
      fail = f;
      await expect(yt.invoke('chat.send', { message: text })).rejects.toThrow();
      items = [{ id: `y-${text}`, snippet: { type: 'textMessageEvent', liveChatId: 'chat', displayMessage: text, textMessageDetails: { messageText: text } }, authorDetails: { channelId: 'UC1', displayName: 'Io' } }];
      await yt.poll();
      expect([got.at(-1)?.message, Object.hasOwn(got.at(-1)?.data ?? {}, '__origin')]).toEqual([text, want]);
    }
  });

  it('registro degli invii: il numero di attese si può alzare e resta limitato', () => {
    const r = new SentRegistry({ maxPending: 3 });
    const o = freshOrigin('other');
    for (const k of ['a', 'b', 'c', 'd']) r.begin(k, o);
    expect(['a', 'b', 'c', 'd'].map((k) => r.match(null, k, true) !== null)).toEqual([false, true, true, true]);
  });
});

describe('eventi esterni senza correlazione (E4-26)', () => {
  it('non danno autorità sui riscatti: un riscatto dei Punti Canale non si aggiorna né si consegna da un evento di piattaforma', async () => {
    const got: string[] = [];
    for (const type of ['twitch.redemption_status', 'community.channel_reward']) {
      const id = action([node(type, { status: 'FULFILLED' }), node('core.comment')], `l${++seq}`);
      for (const t of ['event.stream_online', 'bridge.os_audio_changed']) store().saveTrigger({ id: `t${++seq}`, actionId: id, type: t, enabled: true, criteria: {} } as never);
      got.push(id);
    }
    // `rewardId` e `redemptionId` nel payload imitano un riscatto: non contano, conta l'evento che ha avviato l'esecuzione.
    const data = { rewardId: 'premio', redemptionId: 'riscatto', broadcasterId: '1001' };
    bus().publish({ platform: 'twitch', type: 'stream_online', sourceId: `x${++seq}`, user: null, data } as never);
    bus().publish({ platform: 'bridge', type: 'os.audio_changed', sourceId: `x${++seq}`, user: null, data } as never);
    for (const id of got) {
      await heard(id, 2);
      expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ? AND status = 'done'", [id])!.n, JSON.stringify(db().all('SELECT status, error FROM automation_runs WHERE action_id = ?', [id]))).toBe(id === got[0] ? 0 : 2);
    }
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_reward_redemptions')?.n ?? 0).toBe(0);
  });
});
