import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { TwitchConnector } from '../src/integrations/twitch/connector.ts';
import { type FinalStatus, type UpdateOutcome, compareStatus } from '../src/integrations/twitch/redemptions.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.2b — primitive remote tipizzate sui riscatti, con il connettore, il trasporto e il deposito delle credenziali reali e un
// server Twitch SIMULATO. Non dimostra nulla su Twitch vero, né su `remote_pending`, riconciliazione o crash: appartengono al servizio
// Community, che ancora non usa queste primitive.

const REWARDS = '/helix/channel_points/custom_rewards';
const REDEMPTIONS = `${REWARDS}/redemptions`;
type Status = 'UNFULFILLED' | FinalStatus;
interface Req { method: string; path: string; query: Record<string, string>; token: string; body: unknown }
/** Risposta forzata; `undefined` lascia rispondere il server simulato. */
type Hook = (req: Req, res: ServerResponse, raw: IncomingMessage) => unknown;

const tw = {
  http: null as unknown as Server,
  wss: null as unknown as WebSocketServer,
  port: 0,
  n: 0,
  account: '1001',
  tokens: new Map<string, string>(),
  refreshTokens: new Map<string, string>(),
  scopes: ['channel:manage:redemptions'],
  reward: { id: 'rw-1', broadcaster: '1001' },
  status: 'UNFULFILLED' as Status,
  log: [] as Req[],
  onValidate: null as Hook | null,
  onRefresh: null as Hook | null,
  onRewards: null as Hook | null,
  onRead: null as Hook | null,
  onPatch: null as Hook | null,
};
const json = (res: ServerResponse, code: number, o: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(typeof o === 'string' ? o : JSON.stringify(o));
  return true;
};
const error = (res: ServerResponse, status: number, message = 'errore simulato') => json(res, status, { error: 'x', status, message });
const issue = (account: string) => {
  const access_token = `tok-${++tw.n}`;
  tw.tokens.set(access_token, account);
  tw.refreshTokens.set(`ref-${tw.n}`, account);
  return { access_token, refresh_token: `ref-${tw.n}`, scope: ['channel:manage:redemptions'] };
};
const item = (o: Record<string, unknown> = {}) => ({ broadcaster_id: '1001', id: 'red-1', user_id: '7', user_login: 'anna', reward: { id: 'rw-1', title: 'Pozione', cost: 100 }, status: tw.status, ...o });

async function handle(raw: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of raw) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  const url = new URL(raw.url!, 'http://x');
  const token = (raw.headers.authorization ?? '').replace(/^\w+ /, '');
  const isJson = raw.headers['content-type'] === 'application/json';
  const req: Req = { method: raw.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), token, body: isJson ? JSON.parse(text) : null };
  tw.log.push(req);
  const form = new URLSearchParams(text);
  const owner = tw.tokens.get(token);
  switch (url.pathname) {
    case '/oauth2/device':
      return json(res, 200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800 });
    case '/oauth2/token': {
      if (form.get('grant_type') !== 'refresh_token') return json(res, 200, issue(tw.account));
      if (await tw.onRefresh?.(req, res, raw)) return;
      const rt = form.get('refresh_token')!;
      const of = tw.refreshTokens.get(rt);
      tw.refreshTokens.delete(rt);
      return of ? json(res, 200, issue(of)) : error(res, 400, 'Invalid refresh token');
    }
    case '/oauth2/revoke':
      return json(res, 200, {});
    case '/oauth2/validate':
      if (await tw.onValidate?.(req, res, raw)) return;
      return owner ? json(res, 200, { client_id: 'c', login: 'x', user_id: owner, scopes: tw.scopes }) : error(res, 401, 'invalid access token');
  }
  if (!owner) return error(res, 401, 'Invalid OAuth token');
  if (url.pathname === '/helix/users') return json(res, 200, { data: [{ id: owner, login: `canale${owner}`, display_name: `Canale${owner}` }] });
  if (url.pathname === '/helix/eventsub/subscriptions') return json(res, 202, { data: [{ id: 's' }] });
  if (url.pathname === REWARDS) {
    if (await tw.onRewards?.(req, res, raw)) return;
    return json(res, 200, { data: [{ id: tw.reward.id, broadcaster_id: tw.reward.broadcaster, title: 'Pozione', cost: 100, is_enabled: true, is_paused: false, is_user_input_required: false }] });
  }
  if (url.pathname === REDEMPTIONS && req.method === 'GET') {
    if (await tw.onRead?.(req, res, raw)) return;
    return json(res, 200, { data: [item()] });
  }
  if (url.pathname === REDEMPTIONS) {
    if (await tw.onPatch?.(req, res, raw)) return;
    // Come da contratto: si aggiorna solo da UNFULFILLED, altrimenti 404.
    if (tw.status !== 'UNFULFILLED') return error(res, 404, 'not found');
    tw.status = (req.body as { status: FinalStatus }).status;
    return json(res, 200, { data: [item()] });
  }
  return error(res, 404);
}

let srv: TestServer;
let s: Session;
let dir: string;
const connector = () => srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
const ops = (channel = '1001') => connector().redemptions(channel);
const windows = () => (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows;
/** Porta al massimo il limite locale di richieste verso il server simulato. */
const saturate = () => void windows().set(`127.0.0.1:${tw.port}`, Array.from({ length: 120 }, () => Date.now()));
const api = <T = unknown>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, path, body);
async function connect(account: string): Promise<void> {
  tw.account = account;
  windows().clear();
  // Come le rotte `device` e `device/poll`, ma senza il loro limite di richieste: qui i collegamenti sono molti.
  await connector().startDeviceFlow();
  expect((await connector().pollDeviceFlow()).status).toBe('authorized');
  await srv.sf.ctx.integrations.restart('twitch');
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
}
const of = (path: string, method?: string) => tw.log.filter((r) => r.path === path && (!method || r.method === method));
const patches = () => of(REDEMPTIONS, 'PATCH');
const validations = () => of('/oauth2/validate');
const refreshes = () => of('/oauth2/token');
const yes = () => true;
const update = (status: FinalStatus = 'FULFILLED', beforeSend: () => boolean = yes) => ops().update('rw-1', 'red-1', status, beforeSend);
const read = () => ops().read('rw-1', 'red-1');
/** Usa l'aggancio una volta sola. */
const once = (k: 'onValidate' | 'onRefresh' | 'onRewards' | 'onRead' | 'onPatch', h: Hook) => {
  tw[k] = (...a) => {
    tw[k] = null;
    return h(...a);
  };
};
/** I 10 secondi del connettore diventano 200 ms; l'errore resta quello vero del trasporto. */
const shortTimeouts = () => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => real(ms === 10_000 ? 200 : ms));
};
const hang: Hook = () => true;
const cut: Hook = (_q, _r, raw) => {
  raw.socket.destroy();
  return true;
};
const sent = { requests: 1, sessionChanged: false };

beforeAll(async () => {
  tw.http = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.port = (tw.http.address() as { port: number }).port;
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => ws.send(JSON.stringify({ metadata: { message_id: `w${++tw.n}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 60 } } })));
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
  dir = tempDir('sf-p462c2b-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  expect((await api('PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
  tw.wss.close();
  tw.http.closeAllConnections();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
beforeEach(async () => {
  Object.assign(tw, { onValidate: null, onRefresh: null, onRewards: null, onRead: null, onPatch: null, scopes: ['channel:manage:redemptions'], reward: { id: 'rw-1', broadcaster: '1001' }, status: 'UNFULFILLED' });
  await connect('1001');
  windows().clear();
  tw.log = [];
});
afterEach(() => void vi.restoreAllMocks());

describe('Gestibilità a tre stati', () => {
  it('presente nell’elenco filtrato: gestibile; assente da un elenco valido, anche vuoto: non gestibile', async () => {
    expect(await ops().manageability('rw-1')).toEqual({ state: 'manageable' });
    expect(await ops().manageability('rw-2')).toEqual({ state: 'not_manageable' });
    once('onRewards', (_q, res) => json(res, 200, { data: [] }));
    expect(await ops().manageability('rw-1')).toEqual({ state: 'not_manageable' });
    expect(of(REWARDS).map((r) => r.query)).toEqual(Array(3).fill({ broadcaster_id: '1001', only_manageable_rewards: 'true' }));
  });

  it.each([
    [400, 'invalid_request'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'rate_limited'],
    [500, 'server_uncertain'],
  ])('elenco rifiutato con %i: sconosciuta, mai «non gestibile», e nessuna ripetizione', async (code, outcome) => {
    tw.onRewards = (_q, res) => error(res, code);
    expect(await ops().manageability('rw-1')).toMatchObject({ state: 'unknown', cause: { outcome, httpStatus: code } });
    expect(of(REWARDS)).toHaveLength(1);
  });

  it.each<[string, unknown]>([
    ['corpo vuoto', ''],
    ['HTML', '<html></html>'],
    ['senza elenco', {}],
    ['elenco non valido', { data: { id: 'rw-1' } }],
    ['elemento non valido', { data: [null] }],
    ['elemento senza id', { data: [{ broadcaster_id: '1001' }] }],
    ['altro canale', { data: [{ id: 'rw-1', broadcaster_id: '2002' }] }],
    ['canale non indicato', { data: [{ id: 'rw-1' }] }],
    ['id ripetuti', { data: [{ id: 'rw-1', broadcaster_id: '1001' }, { id: 'rw-1', broadcaster_id: '1001' }] }],
    ['elenco parziale', { data: [], pagination: { cursor: 'altro' } }],
  ])('risposta 200 non utilizzabile (%s): sconosciuta', async (_n, body) => {
    tw.onRewards = (_q, res) => json(res, 200, body);
    expect(await ops().manageability('rw-1')).toEqual({ state: 'unknown', cause: { outcome: 'incoherent', certainty: 'uncertain', httpStatus: 200, ...sent } });
  });

  it('timeout e rete: sconosciuta', async () => {
    shortTimeouts();
    once('onRewards', hang);
    expect(await ops().manageability('rw-1')).toMatchObject({ state: 'unknown', cause: { outcome: 'timeout' } });
    once('onRewards', cut);
    expect(await ops().manageability('rw-1')).toMatchObject({ state: 'unknown', cause: { outcome: 'network' } });
    expect(of(REWARDS)).toHaveLength(2);
  });

  it('account o sessione cambiati: sconosciuta, anche se la risposta era valida', async () => {
    once('onRewards', async () => void (await connect('1001')));
    expect(await ops().manageability('rw-1')).toMatchObject({ state: 'unknown', cause: { outcome: 'session_changed' } });
    const o = ops();
    await connect('2002');
    tw.log = [];
    expect(await o.manageability('rw-1')).toEqual({ state: 'unknown', cause: { outcome: 'session_changed', certainty: 'not_sent', reason: 'session_changed' } });
    expect(await ops('1001').manageability('rw-1')).toEqual({ state: 'unknown', cause: { outcome: 'unauthorized', certainty: 'not_sent', reason: 'account_mismatch' } });
    expect(tw.log).toEqual([]);
  });
});

describe('Lettura esatta', () => {
  it.each<Status>(['UNFULFILLED', 'FULFILLED', 'CANCELED'])('stato %s osservato, con una sola richiesta per id', async (status) => {
    tw.status = status;
    expect(await read()).toEqual({ outcome: 'observed', certainty: 'observed', redemption: { broadcasterId: '1001', rewardId: 'rw-1', redemptionId: 'red-1', status } });
    expect(of(REDEMPTIONS)).toEqual([expect.objectContaining({ method: 'GET', body: null, query: { broadcaster_id: '1001', reward_id: 'rw-1', id: 'red-1' } })]);
  });

  it.each<[string, () => unknown]>([
    ['vuota', () => ({ data: [] })],
    ['senza corpo', () => ''],
    ['JSON non valido', () => '{"data":['],
    ['struttura non valida', () => [item()]],
    ['elementi duplicati', () => ({ data: [item(), item()] })],
    ['altro riscatto', () => ({ data: [item({ id: 'red-2' })] })],
    ['altro canale', () => ({ data: [item({ broadcaster_id: '2002' })] })],
    ['altra ricompensa', () => ({ data: [item({ reward: { id: 'rw-2' } })] })],
    ['senza ricompensa', () => ({ data: [item({ reward: null })] })],
    ['senza stato', () => ({ data: [item({ status: undefined })] })],
    ['stato sconosciuto', () => ({ data: [item({ status: 'UNKNOWN' })] })],
    ['stato in minuscolo', () => ({ data: [item({ status: 'fulfilled' })] })],
  ])('risposta %s: nessuna osservazione', async (_n, body) => {
    tw.onRead = (_q, res) => json(res, 200, body());
    expect(await read()).toEqual({ outcome: 'incoherent', certainty: 'uncertain', httpStatus: 200, ...sent });
    expect(of(REDEMPTIONS)).toHaveLength(1);
  });

  it.each([
    [400, 'invalid_request'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'rate_limited'],
  ])('%i: rifiuto riconosciuto, senza dedurre lo stato né ripetere', async (code, outcome) => {
    tw.onRead = (_q, res) => error(res, code, 'motivo di Twitch');
    expect(await read()).toEqual({ outcome, certainty: 'refused', httpStatus: code, message: 'motivo di Twitch', heldBack: null, ...sent });
    expect(of(REDEMPTIONS)).toHaveLength(1);
  });

  it('timeout e rete: esito incerto, una sola richiesta ciascuno', async () => {
    shortTimeouts();
    once('onRead', hang);
    expect(await read()).toEqual({ outcome: 'timeout', certainty: 'uncertain', httpStatus: null, ...sent });
    once('onRead', cut);
    expect(await read()).toEqual({ outcome: 'network', certainty: 'uncertain', httpStatus: null, ...sent });
    expect(of(REDEMPTIONS)).toHaveLength(2);
  });

  it('dopo un 401 un solo rinnovo e un solo secondo invio', async () => {
    once('onRead', (_q, res) => error(res, 401));
    expect(await read()).toMatchObject({ outcome: 'observed' });
    expect(of(REDEMPTIONS)).toHaveLength(2);
    expect(refreshes()).toHaveLength(1);
    tw.onRead = (_q, res) => error(res, 401);
    expect(await read()).toMatchObject({ outcome: 'unauthorized', certainty: 'refused', requests: 2 });
    expect(of(REDEMPTIONS)).toHaveLength(4);
  });

  it('sessione cambiata durante la lettura: la risposta si scarta', async () => {
    once('onRead', async () => void (await connect('1001')));
    expect(await read()).toEqual({ outcome: 'session_changed', certainty: 'uncertain', httpStatus: 200, requests: 1, sessionChanged: true });
  });

  it('confronto con lo stato voluto', () => {
    const seen = (status: Status) => ({ broadcasterId: '1001', rewardId: 'rw-1', redemptionId: 'red-1', status });
    expect((['FULFILLED', 'CANCELED', 'UNFULFILLED'] as const).map((x) => compareStatus(seen(x), 'FULFILLED'))).toEqual(['already_matching', 'opposite', 'unfulfilled']);
    expect((['FULFILLED', 'CANCELED', 'UNFULFILLED'] as const).map((x) => compareStatus(seen(x), 'CANCELED'))).toEqual(['opposite', 'already_matching', 'unfulfilled']);
  });
});

describe('Aggiornamento', () => {
  it.each<FinalStatus>(['FULFILLED', 'CANCELED'])('%s confermato: una verifica, un consenso, un invio con il token verificato', async (status) => {
    const check = vi.fn(yes);
    expect(await update(status, check)).toEqual({ outcome: 'confirmed', certainty: 'confirmed', redemption: { broadcasterId: '1001', rewardId: 'rw-1', redemptionId: 'red-1', status }, ...sent });
    expect(patches()).toEqual([{ method: 'PATCH', path: REDEMPTIONS, query: { broadcaster_id: '1001', reward_id: 'rw-1', id: 'red-1' }, token: validations()[0]!.token, body: { status } }]);
    expect(validations()).toHaveLength(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(of(REDEMPTIONS, 'GET')).toEqual([]);
  });

  it('stato o identificativi non validi: nessuna richiesta, nessun predefinito e nessuna conversione', async () => {
    const check = vi.fn(yes);
    const bad = { outcome: 'invalid_request', certainty: 'not_sent', reason: 'invalid_input' };
    for (const v of ['fulfilled', ' FULFILLED', 'UNFULFILLED', '', undefined, null, true, ['FULFILLED']]) expect(await ops().update('rw-1', 'red-1', v as FinalStatus, check)).toEqual(bad);
    for (const v of ['', ' ', 'a b', 'a&id=b', undefined, null, 5, ['red-1']]) {
      expect(await ops().update('rw-1', v as string, 'FULFILLED', check)).toEqual(bad);
      expect(await ops().update(v as string, 'red-1', 'FULFILLED', check)).toEqual(bad);
      expect(await connector().redemptions(v as string).update('rw-1', 'red-1', 'FULFILLED', check)).toEqual(bad);
      expect(await ops().read('rw-1', v as string)).toEqual(bad);
      expect(await ops().manageability(v as string)).toEqual({ state: 'unknown', cause: bad });
    }
    expect(check).not.toHaveBeenCalled();
    expect(tw.log).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ['senza corpo', () => ''],
    ['elenco vuoto', () => ({ data: [] })],
    ['solo lo stato', () => ({ data: [{ status: 'FULFILLED' }] })],
    ['più elementi', () => ({ data: [item({ status: 'FULFILLED' }), item({ id: 'red-2', status: 'FULFILLED' })] })],
    ['altro riscatto', () => ({ data: [item({ id: 'red-2', status: 'FULFILLED' })] })],
    ['altro canale', () => ({ data: [item({ broadcaster_id: '2002', status: 'FULFILLED' })] })],
    ['altra ricompensa', () => ({ data: [item({ reward: { id: 'rw-2' }, status: 'FULFILLED' })] })],
    ['stato opposto', () => ({ data: [item({ status: 'CANCELED' })] })],
    ['ancora in sospeso', () => ({ data: [item({ status: 'UNFULFILLED' })] })],
    ['JSON non valido', () => '{"data":[{'],
    ['HTML', () => '<html>ok</html>'],
  ])('2xx non coerente (%s): incerto, mai confermato né ripetuto', async (_n, body) => {
    tw.onPatch = (_q, res) => json(res, 200, body());
    expect(await update()).toEqual({ outcome: 'incoherent', certainty: 'uncertain', httpStatus: 200, ...sent });
    expect(patches()).toHaveLength(1);
    expect(of(REDEMPTIONS)).toHaveLength(1);
  });

  it.each([
    [400, 'invalid_request'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'rate_limited'],
  ])('%i di Twitch: rifiuto riconosciuto, un solo PATCH e nessuna lettura nascosta', async (code, outcome) => {
    tw.onPatch = (_q, res) => error(res, code, 'motivo di Twitch');
    expect(await update()).toEqual({ outcome, certainty: 'refused', httpStatus: code, message: 'motivo di Twitch', heldBack: null, ...sent });
    expect(of(REDEMPTIONS)).toHaveLength(1);
    expect(refreshes()).toEqual([]);
  });

  it.each<[string, number, unknown, string]>([
    ['500', 500, { status: 500, message: 'errore' }, 'server_uncertain'],
    ['503', 503, '<html></html>', 'server_uncertain'],
    ['403 di un intermediario', 403, '<html></html>', 'incoherent'],
    ['401 senza corpo', 401, '', 'incoherent'],
    ['429 con un altro codice nel corpo', 429, { status: 200, message: 'x' }, 'incoherent'],
    ['409 non documentato', 409, { status: 409, message: 'x' }, 'incoherent'],
    ['302', 302, '', 'incoherent'],
  ])('%s: esito incerto, un solo PATCH e nessun rinnovo', async (_n, code, body, outcome) => {
    tw.onPatch = (_q, res) => json(res, code, body);
    expect(await update()).toEqual({ outcome, certainty: 'uncertain', httpStatus: code, ...sent });
    expect(patches()).toHaveLength(1);
    expect(refreshes()).toEqual([]);
  });

  it('404 perché già concluso: solo la lettura separata mostra lo stato', async () => {
    tw.status = 'CANCELED';
    expect(await update()).toMatchObject({ outcome: 'not_found', certainty: 'refused' });
    const r = await read();
    expect(r.outcome === 'observed' && compareStatus(r.redemption, 'FULFILLED')).toBe('opposite');
    expect(patches()).toHaveLength(1);
  });

  /** L'aggiornamento arriva a Twitch e viene applicato, ma la risposta si perde. */
  const applied = (h: Hook): Hook => (q, res, raw) => {
    tw.status = (q.body as { status: FinalStatus }).status;
    return h(q, res, raw);
  };
  it.each<[string, Hook, UpdateOutcome['outcome'], number]>([
    ['timeout, applicato', applied(hang), 'timeout', 1],
    ['timeout, non applicato', hang, 'timeout', 1],
    ['connessione chiusa, applicato', applied(cut), 'network', 1],
    ['connessione chiusa, non applicato', cut, 'network', 1],
    ['risposta interrotta a metà', applied((_q, res) => (res.writeHead(200, { 'content-length': '500' }), res.write('{"data":'), setTimeout(() => res.destroy(), 20), true)), 'network', 1],
    ['risposta oltre il limite', applied((_q, res) => json(res, 200, 'x'.repeat(3 * 1024 * 1024))), 'incoherent', 1],
  ])('%s: incerto e indistinguibile, nessun secondo PATCH', async (_n, hook, outcome, n) => {
    shortTimeouts();
    tw.onPatch = hook;
    expect(await update()).toEqual({ outcome, certainty: 'uncertain', httpStatus: null, ...sent });
    await new Promise((r) => setTimeout(r, 300));
    expect(patches()).toHaveLength(n);
    expect(of(REDEMPTIONS, 'GET')).toEqual([]);
  });
});

describe('Prima dell’invio: nessun PATCH parte', () => {
  const held = (outcome: string, reason: string) => ({ outcome, certainty: 'not_sent', reason });

  it('verifica del token non riuscita: timeout, rete, 5xx, 403, altro account, permesso mancante', async () => {
    shortTimeouts();
    const cases: [Hook | null, string, string][] = [
      [hang, 'not_sent', 'verification_timeout'],
      [cut, 'not_sent', 'verification_failed'],
      [(_q, res) => error(res, 500), 'not_sent', 'verification_failed'],
      [(_q, res) => json(res, 200, '<html>'), 'not_sent', 'verification_failed'],
      [(_q, res) => error(res, 403), 'unauthorized', 'verification_refused'],
      [(_q, res) => json(res, 200, { user_id: '2002', scopes: tw.scopes }), 'unauthorized', 'token_owner_mismatch'],
      [(_q, res) => json(res, 200, { user_id: '1001', scopes: ['channel:read:redemptions'] }), 'unauthorized', 'verification_refused'],
    ];
    for (const [hook, outcome, reason] of cases) {
      tw.onValidate = hook;
      expect(await update(), reason).toEqual(held(outcome, reason));
    }
    expect(patches()).toEqual([]);
    expect(validations()).toHaveLength(cases.length);
  });

  it('limite locale: si distingue dal 429 di Twitch, sia sulla verifica sia sull’invio', async () => {
    saturate();
    expect(await update()).toEqual(held('not_sent', 'local_rate_limit'));
    expect(tw.log).toEqual([]);
    windows().clear();
    once('onValidate', saturate);
    expect(await update()).toEqual(held('not_sent', 'local_rate_limit'));
    expect(validations()).toHaveLength(1);
    expect(patches()).toEqual([]);
  });

  it('il consenso deve essere esattamente `true`; un errore del controllo vale come un rifiuto', async () => {
    for (const v of [false, undefined, 1, 'true', Promise.resolve(true)]) expect(await update('FULFILLED', () => v as boolean)).toEqual(held('not_sent', 'withheld'));
    expect(await update('FULFILLED', () => { throw new Error('controllo rotto'); })).toEqual(held('not_sent', 'check_failed'));
    expect(patches()).toEqual([]);
  });

  it('account cambiato, stesso account ricollegato o scollegato: l’operazione nata prima non invia più nulla', async () => {
    for (const change of [() => connect('2002'), () => connect('1001'), async () => connector().disconnect()]) {
      const o = ops();
      await change();
      tw.log = [];
      expect(await o.update('rw-1', 'red-1', 'FULFILLED', yes)).toEqual(held('session_changed', 'session_changed'));
      expect(tw.log.filter((r) => r.path !== '/oauth2/revoke')).toEqual([]);
    }
    expect(await update()).toEqual(held('unauthorized', 'no_account'));
    await connect('2002');
    expect(await update()).toEqual(held('unauthorized', 'account_mismatch'));
    expect(patches()).toEqual([]);
  });

  it('sessione cambiata durante la verifica, o dal controllo stesso', async () => {
    once('onValidate', async () => void (await connect('1001')));
    expect(await update()).toEqual(held('session_changed', 'session_changed'));
    expect(await update('FULFILLED', () => {
      connector().disconnect();
      return true;
    })).toEqual(held('session_changed', 'session_changed'));
    expect(patches()).toEqual([]);
  });

  it('connettore fermo o credenziali illeggibili', async () => {
    const o = ops();
    vi.spyOn((connector() as unknown as { cfg: { secret(): unknown } }).cfg, 'secret').mockImplementation(() => { throw new Error('chiave persa'); });
    expect(await o.update('rw-1', 'red-1', 'FULFILLED', yes)).toEqual(held('not_sent', 'credentials_unreadable'));
    vi.restoreAllMocks();
    await connector().stop();
    expect(await o.update('rw-1', 'red-1', 'FULFILLED', yes)).toEqual(held('not_sent', 'connector_stopped'));
    expect(patches()).toEqual([]);
  });
});

describe('401 e sessioni durante l’aggiornamento', () => {
  const reject401: Hook = (_q, res) => error(res, 401, 'Invalid OAuth token');

  it('401 riconosciuto: un rinnovo, nuova verifica, nuovo consenso e un secondo invio con il token nuovo', async () => {
    once('onPatch', reject401);
    const check = vi.fn(yes);
    expect(await update('CANCELED', check)).toMatchObject({ outcome: 'confirmed', requests: 2, redemption: { status: 'CANCELED' } });
    expect(check).toHaveBeenCalledTimes(2);
    expect(refreshes()).toHaveLength(1);
    const used = patches().map((p) => p.token);
    expect(new Set(used).size).toBe(2);
    expect(validations().map((v) => v.token)).toEqual(used);
  });

  it('secondo 401: rifiuto finale, mai un terzo invio', async () => {
    tw.onPatch = reject401;
    expect(await update()).toEqual({ outcome: 'unauthorized', certainty: 'refused', httpStatus: 401, message: 'Invalid OAuth token', heldBack: null, requests: 2, sessionChanged: false });
    expect(patches()).toHaveLength(2);
    expect(refreshes()).toHaveLength(1);
  });

  it('dopo il secondo invio un esito incerto resta incerto', async () => {
    once('onPatch', (q, res, raw) => {
      tw.onPatch = cut;
      return reject401(q, res, raw);
    });
    // `once` azzera l'aggancio prima di chiamarlo, quindi quello impostato qui sopra vale per il secondo invio.
    expect(await update()).toMatchObject({ outcome: 'network', certainty: 'uncertain', requests: 2 });
    expect(patches()).toHaveLength(2);
  });

  it('secondo invio trattenuto: l’esito resta il rifiuto del primo, con il motivo', async () => {
    const cases: [string, () => boolean, () => void][] = [
      ['withheld', vi.fn(yes).mockReturnValueOnce(true).mockReturnValue(false), () => undefined],
      ['token_invalid', yes, () => void (tw.onRefresh = (_q, res) => error(res, 400))],
      ['renewal_failed', yes, () => void vi.spyOn((connector() as unknown as { cfg: { transaction(): unknown } }).cfg, 'transaction').mockImplementationOnce(() => { throw new Error('disco pieno'); })],
    ];
    for (const [reason, check, prepare] of cases) {
      await connect('1001');
      tw.log = [];
      tw.onRefresh = null;
      once('onPatch', reject401);
      prepare();
      expect(await update('FULFILLED', check), reason).toEqual({ outcome: 'unauthorized', certainty: 'refused', httpStatus: 401, message: 'Invalid OAuth token', heldBack: reason, ...sent });
      expect(patches(), reason).toHaveLength(1);
    }
  });

  it('sessione cambiata durante un 401 o durante il rinnovo: nessun secondo invio con l’altra sessione', async () => {
    const outcome = { outcome: 'unauthorized', certainty: 'refused', heldBack: 'session_changed', requests: 1, sessionChanged: true };
    once('onPatch', async (q, res, raw) => {
      await connect('1001');
      return reject401(q, res, raw);
    });
    expect(await update()).toMatchObject(outcome);
    once('onPatch', reject401);
    once('onRefresh', async () => void (await connect('1001')));
    expect(await update()).toMatchObject(outcome);
    expect(patches()).toHaveLength(2);
  });

  it('sessione cambiata durante un PATCH già partito: vale la risposta alla richiesta originale', async () => {
    once('onPatch', async () => void (await connect('2002')));
    expect(await update()).toMatchObject({ outcome: 'confirmed', redemption: { broadcasterId: '1001' }, requests: 1, sessionChanged: true });
    await connect('1001');
    once('onPatch', async (q, res, raw) => {
      await connect('2002');
      return cut(q, res, raw);
    });
    expect(await update()).toMatchObject({ outcome: 'network', certainty: 'uncertain', requests: 1, sessionChanged: true });
    expect(patches()).toHaveLength(2);
  });

  it('token scaduto e due operazioni insieme: un solo rinnovo condiviso, un PATCH ciascuna', async () => {
    tw.tokens.clear();
    const o = ops();
    const [a, b] = await Promise.all([o.update('rw-1', 'red-1', 'FULFILLED', yes), o.update('rw-1', 'red-1', 'FULFILLED', yes)]);
    expect([a.outcome, b.outcome].sort()).toEqual(['confirmed', 'not_found']);
    expect(refreshes()).toHaveLength(1);
    expect(patches()).toHaveLength(2);
  });

  it('token rinnovato da altri durante la verifica: si verifica e si usa quello nuovo', async () => {
    once('onValidate', async () => {
      const cfg = (connector() as unknown as { cfg: { setSecret(a: string, b: string, c: string): void } }).cfg;
      cfg.setSecret('twitch', 'access', issue('1001').access_token);
    });
    expect(await update()).toMatchObject({ outcome: 'confirmed', requests: 1 });
    expect(validations()).toHaveLength(2);
    expect(patches()[0]!.token).toBe(validations()[1]!.token);
  });
});

describe('Compatibilità', () => {
  it('nessuna nuova azione o capacità; `twitch.rewards` resta booleano anche quando la gestibilità è sconosciuta', async () => {
    const { capabilities } = connector().manifest;
    expect(capabilities.filter((c) => /redemption|reward/.test(c))).toEqual(['actions:twitch.redemption_status', 'actions:twitch.reward_state', 'actions:twitch.rewards', 'actions:twitch.create_reward']);
    tw.onRewards = (q, res) => (q.query.only_manageable_rewards ? error(res, 500) : false);
    expect(await connector().invoke('twitch.rewards', {})).toEqual([{ id: 'rw-1', title: 'Pozione', cost: 100, enabled: true, paused: false, userInput: false, manageable: false }]);
    expect(await ops().manageability('rw-1')).toMatchObject({ state: 'unknown' });
  });

  it('`twitch.redemption_status` restituisce ancora la risposta di Twitch così com’è', async () => {
    tw.onPatch = (_q, res) => json(res, 200, { data: [{ status: 'FULFILLED' }] });
    expect(await connector().invoke('twitch.redemption_status', { status: 'FULFILLED', rewardId: 'rw-1', redemptionId: 'red-1', broadcasterId: null })).toEqual({ data: [{ status: 'FULFILLED' }] });
  });
});
