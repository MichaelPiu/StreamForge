import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { mapNotification, type TwitchConnector } from '../src/integrations/twitch/connector.ts';
import type { EventProvenance } from '../src/modules/automation/provenance.ts';
import { cleanNodes } from '../src/modules/automation/validate.ts';
import { redemptionTarget } from '../src/modules/integrations/module.ts';
import { ChannelRewardsStore } from '../src/modules/community/channel-rewards-store.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.1 (CP9) — `twitch.redemption_status` con motore Automation, Event Bus e SQLite reali e un server Twitch SIMULATO che
// attribuisce ogni token a un account e registra le richieste ricevute. Non dimostra nulla su Twitch vero.

interface Patch { broadcaster: string | null; reward: string | null; id: string | null; status: string; owner: string }
const REDEMPTIONS = '/helix/channel_points/custom_rewards/redemptions';
const tw = {
  http: null as unknown as Server,
  wss: null as unknown as WebSocketServer,
  port: 0,
  sockets: [] as WebSocket[],
  /** Account che completa il prossimo collegamento. */
  account: '1001',
  /** Token validi → account. I token di rinnovo valgono una volta sola, come per i client pubblici. */
  tokens: new Map<string, string>(),
  refreshTokens: new Map<string, string>(),
  n: 0,
  validations: 0,
  refreshes: 0,
  patches: [] as Patch[],
  /** Ogni richiesta HTTP ricevuta, di qualunque tipo. */
  requests: [] as string[],
  /** Token usati, nell'ordine, per le verifiche e per gli aggiornamenti. */
  validated: [] as string[],
  used: [] as string[],
  scopes: ['channel:manage:redemptions'],
  /** Agganci per far accadere qualcosa mentre una richiesta è in corso. */
  onValidate: null as null | (() => Promise<unknown> | unknown),
  onUsers: null as null | (() => Promise<unknown> | unknown),
  onRefresh: null as null | (() => Promise<unknown> | unknown),
  validateReply: null as null | { code: number; body: unknown },
  patchReply: null as null | { code: number; body: unknown },
};
const issue = (account: string) => {
  const t = `tok-${++tw.n}`;
  tw.tokens.set(t, account);
  tw.refreshTokens.set(`ref-${tw.n}`, account);
  return { access_token: t, refresh_token: `ref-${tw.n}`, scope: ['channel:manage:redemptions'] };
};
async function startTwitch(): Promise<void> {
  tw.http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString();
      const url = new URL(req.url!, 'http://x');
      tw.requests.push(url.pathname);
      const json = (code: number, o: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      const form = new URLSearchParams(raw);
      if (url.pathname === '/oauth2/device') return json(200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
      if (url.pathname === '/oauth2/token') {
        if (form.get('grant_type') !== 'refresh_token') return json(200, issue(tw.account));
        tw.refreshes++;
        const owner = tw.refreshTokens.get(form.get('refresh_token')!);
        tw.refreshTokens.delete(form.get('refresh_token')!);
        const reply = owner ? issue(owner) : null;
        const hook = tw.onRefresh;
        tw.onRefresh = null;
        await hook?.();
        return reply ? json(200, reply) : json(400, { message: 'Invalid refresh token' });
      }
      if (url.pathname === '/oauth2/revoke') {
        tw.tokens.delete(form.get('token')!);
        return json(200, {});
      }
      if (url.pathname === '/oauth2/validate') {
        tw.validations++;
        const hook = tw.onValidate;
        tw.onValidate = null;
        const token = (req.headers.authorization ?? '').replace('OAuth ', '');
        tw.validated.push(token);
        const owner = tw.tokens.get(token);
        await hook?.();
        if (tw.validateReply) return json(tw.validateReply.code, tw.validateReply.body);
        return owner ? json(200, { client_id: 'c', login: 'x', user_id: owner, scopes: tw.scopes }) : json(401, { message: 'invalid access token' });
      }
      const owner = tw.tokens.get((req.headers.authorization ?? '').replace('Bearer ', ''));
      if (url.pathname === REDEMPTIONS) {
        const q = url.searchParams;
        tw.used.push((req.headers.authorization ?? '').replace('Bearer ', ''));
        tw.patches.push({ broadcaster: q.get('broadcaster_id'), reward: q.get('reward_id'), id: q.get('id'), status: (JSON.parse(raw) as { status: string }).status, owner: owner ?? 'nessuno' });
        if (tw.patchReply) return json(tw.patchReply.code, tw.patchReply.body);
      }
      if (!owner) return json(401, { message: 'invalid token' });
      if (url.pathname === '/helix/users') {
        try {
          await tw.onUsers?.();
        } catch {
          return json(500, { message: 'errore simulato' });
        }
        return json(200, { data: [{ id: owner, login: `canale${owner}`, display_name: `Canale${owner}` }] });
      }
      if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
      if (url.pathname === REDEMPTIONS) return json(200, { data: [{ status: (JSON.parse(raw) as { status: string }).status }] });
      return json(404, { message: 'not found' });
    })();
  });
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.port = (tw.http.address() as { port: number }).port;
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => {
    tw.sockets.push(ws);
    ws.send(JSON.stringify({ metadata: { message_id: `w${tw.sockets.length}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 60 } } }));
  });
}

let srv: TestServer;
let s: Session;
let dir: string;
const engine = () => srv.sf.modules.automation.engine;
const bus = () => srv.sf.ctx.bus;
const db = () => srv.sf.ctx.db;
const connector = () => srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
const api = <T = unknown>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, path, body);

const online = () => waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
async function connect(account: string): Promise<void> {
  tw.account = account;
  await api('POST', '/api/v1/integrations/twitch/device');
  expect((await api<{ status: string }>('POST', '/api/v1/integrations/twitch/device/poll')).body.status).toBe('authorized');
  await online();
}
const disconnect = async () => expect((await api('POST', '/api/v1/integrations/twitch/disconnect')).status).toBe(200);

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, o: Record<string, unknown> = {}) => ({ id: `n${++seq}`, type, enabled: true, params, ...o });
const complete = (status = 'FULFILLED') => node('twitch.redemption_status', { status });
const set = (name: string, value: string) => node('core.set_argument', { name, value });
const fail = () => node('core.fail', { message: 'fallisce' });
/** Riscrittura di ogni argomento che descrive il riscatto. */
const forge = () => [set('rewardId', 'rw-falso'), set('redemptionId', 'red-falso'), set('broadcasterId', '2002'), set('platform', 'kick'), set('eventId', 'ev-falso'), set('userLogin', 'vittima')];
const event = (type: string, criteria: Record<string, unknown> = {}) => ({ triggers: [{ type, criteria }] });
const action = async (subActions: unknown[], o: Record<string, unknown> = {}) => {
  const r = await api<{ id: string }>('POST', '/api/v1/automation/actions', { name: `cp9 ${++seq}`, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
type Run = { id: string; status: string; error: string | null; args: string };
const runs = (a: string) => db().all<Run>('SELECT id, status, error, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const settled = async (a: string, n = 1) => {
  await waitUntil(() => runs(a).length === n && runs(a).every((x) => x.status !== 'queued' && x.status !== 'running'), 10_000);
  return runs(a);
};
const manual = async (a: string, args: Record<string, unknown>) => expect((await api('POST', `/api/v1/automation/actions/${a}/run`, { args })).status).toBeLessThan(300);

interface Redeem { login?: string; reward?: string; broadcaster?: string | null; test?: boolean; redemption?: string; platform?: 'twitch' | 'kick' }
/** Riscatto passato dalla traduzione reale del connettore, poi pubblicato sul bus. */
function redeem(o: Redeem = {}): StreamEvent {
  const n = ++seq;
  const l = o.login ?? 'anna';
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', {
    id: o.redemption ?? `red-${n}`, user_id: `id-${l}`, user_login: l, user_name: l, user_input: '', status: 'unfulfilled', redeemed_at: '2026-12-20T10:00:00Z',
    ...(o.broadcaster === null ? {} : { broadcaster_user_id: o.broadcaster ?? '1001' }), reward: { id: o.reward ?? 'rw-1', title: 'Pozione', cost: 100 },
  }, `msg-${n}`, '1001')!;
  return bus().publish({ ...ev, platform: o.platform ?? 'twitch', ...(o.test ? { test: true } : {}) }).event;
}
const REDEEM = event('event.channel_points');
const sent = (e: StreamEvent, status = 'FULFILLED', channel = '1001'): Patch => ({ broadcaster: channel, reward: String(e.data.rewardId), id: String(e.data.redemptionId), status, owner: channel });

beforeAll(async () => {
  await startTwitch();
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
  dir = tempDir('sf-cp9-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  for (const m of ['community', 'effects', 'soundboard']) d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', [m, '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  expect((await api('PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
  await connect('1001');
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
  tw.wss.close();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
beforeEach(async () => {
  db().run('UPDATE automation_actions SET enabled = 0');
  // Ogni collegamento crea 16 sottoscrizioni sullo stesso host locale: il limite di 120 richieste al minuto riparte a ogni prova.
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
  Object.assign(tw, { onValidate: null, onUsers: null, onRefresh: null, validateReply: null, patchReply: null, scopes: ['channel:manage:redemptions'] });
  if (connector().config().userId !== '1001') await connect('1001');
  await online();
  Object.assign(tw, { patches: [], requests: [], validated: [], used: [], validations: 0, refreshes: 0 });
});

describe('Riscatto autentico: identificativi dell’evento, mai degli argomenti', () => {
  it('completa e annulla il riscatto originale', async () => {
    const a = await action([complete(), complete('CANCELED')], REDEEM);
    const e = redeem();
    expect((await settled(a))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e), sent(e, 'CANCELED')]);
  });

  it('argomenti riscritti o eliminati: nessun effetto', async () => {
    const a = await action([...forge(), complete(), set('rewardId', ''), set('redemptionId', ''), complete()], REDEEM);
    const e = redeem();
    expect((await settled(a))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e), sent(e)]);
  });

  it('community.buy prima dell’aggiornamento: Twitch riceve il riscatto Twitch, l’argomento resta quello dello Shop', async () => {
    expect((await api('PUT', '/api/v1/community/items/new', { name: 'Premio CP9', cost: 10 })).status).toBe(200);
    expect((await api('POST', '/api/v1/automation/points', { user: 'twitch:anna', delta: 100, reason: 'saldo' })).status).toBe(200);
    const a = await action([node('community.buy', { user: '%userLogin%', item: 'Premio CP9' }), complete()], REDEEM);
    const e = redeem();
    const [r] = await settled(a);
    const shop = db().get<{ id: string }>("SELECT id FROM community_redemptions WHERE item_name = 'Premio CP9'")!.id;
    expect(JSON.parse(r!.args)).toMatchObject({ buyOk: true, redemptionId: shop });
    expect(tw.patches).toEqual([sent(e)]);
  });

  it('azione in linea, macro e azione accodata, con argomenti riscritti', async () => {
    const child = await action([...forge(), complete()]);
    const macro = await action([complete()], { kind: 'macro' });
    const a = await action([...forge(), node('core.run_action', { actionId: child, wait: true }), node('core.call_macro', { macroId: macro }), node('core.run_action', { actionId: child, wait: false })], REDEEM);
    const e = redeem();
    expect((await settled(a))[0]!.status).toBe('done');
    await settled(child, 1);
    expect(tw.patches).toEqual([sent(e), sent(e), sent(e)]);
  });

  it('nuovi tentativi e Riesegui: sempre lo stesso riscatto (senza promettere una sola richiesta)', async () => {
    const a = await action([complete(), ...forge(), fail()], { ...REDEEM, maxAttempts: 2 });
    const e = redeem();
    const first = await settled(a, 2);
    expect((await api('POST', `/api/v1/automation/runs/${first[1]!.id}/requeue`)).status).toBe(200);
    await settled(a, 4);
    expect(tw.patches).toEqual(Array(4).fill(sent(e)));
  });

  it('riavvio con l’esecuzione in coda', async () => {
    const q = (await api<{ id: string }>('PUT', '/api/v1/automation/queues/cp9', { name: 'cp9', blocking: true, paused: true })).body.id;
    const a = await action([...forge(), complete()], { ...REDEEM, queueId: q });
    const e = redeem();
    await waitUntil(() => runs(a).length === 1);
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await online();
    expect(tw.patches).toEqual([]);
    await api('PUT', `/api/v1/automation/queues/${q}`, { name: 'cp9', blocking: true, paused: false });
    expect((await settled(a))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e)]);
  }, 20_000);
});

describe('Account autorizzato e coerenza del token', () => {
  it('riscatto di un altro canale: nessuna richiesta, nemmeno di verifica', async () => {
    const a = await action([complete()], REDEEM);
    redeem({ broadcaster: '2002' });
    const [r] = await settled(a);
    expect([r!.status, r!.error]).toEqual(['failed', expect.stringContaining('non è quello del canale')]);
    expect([tw.patches, tw.validations]).toEqual([[], 0]);
  });

  it('cambio account dopo il riscatto: Riesegui non aggiorna; i riscatti del nuovo canale sì', async () => {
    const a = await action([complete()], REDEEM);
    redeem();
    const [first] = await settled(a);
    await disconnect();
    await connect('2002');
    tw.patches = [];
    engine().requeue(first!.id);
    expect((await settled(a, 2))[1]!.status).toBe('failed');
    expect(tw.patches).toEqual([]);
    const e = redeem({ broadcaster: '2002' });
    expect((await settled(a, 3))[2]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e, 'FULFILLED', '2002')]);
  });

  it('account scollegato, prima o durante la verifica: nessun aggiornamento', async () => {
    const a = await action([complete()], REDEEM);
    tw.onValidate = () => connector().disconnect();
    redeem();
    expect((await settled(a))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('nessun account collegato') });
    await disconnect();
    redeem();
    expect((await settled(a, 2))[1]!.status).toBe('failed');
    // anche chiamando il connettore senza passare dal registro
    await expect(connector().invoke('twitch.redemption_status', { status: 'FULFILLED', broadcasterId: '1001', rewardId: 'r', redemptionId: 'x' })).rejects.toThrow('nessun account collegato');
    await expect(connector().invoke('twitch.redemption_status', { status: 'FULFILLED', broadcasterId: null, rewardId: 'r', redemptionId: 'x' })).rejects.toThrow('nessun account collegato');
    expect(tw.patches).toEqual([]);
  });

  it('cambio account completo mentre il token è in verifica: la richiesta non parte', async () => {
    const a = await action([complete()], REDEEM);
    tw.account = '2002';
    tw.onValidate = async () => {
      await connector().startDeviceFlow();
      await connector().pollDeviceFlow();
    };
    redeem();
    expect((await settled(a))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('non è quello del canale') });
    expect(tw.patches).toEqual([]);
  });

  it('collegamento di un altro account in corso: si aggiorna ancora con il token e il canale della sessione attiva', async () => {
    const a = await action([complete()], REDEEM);
    const manualAction = await action([complete()]);
    let resume = () => {};
    const reached = new Promise<void>((r) => {
      tw.onUsers = () => {
        r();
        return new Promise<void>((go) => (resume = go));
      };
    });
    tw.account = '2002';
    await connector().startDeviceFlow();
    const poll = connector().pollDeviceFlow();
    await reached;
    tw.onUsers = null;
    expect(connector().config().userId).toBe('1001');
    const e = redeem();
    expect((await settled(a))[0]!.status).toBe('done');
    await manual(manualAction, { rewardId: 'rw-m', redemptionId: 'red-m' });
    expect((await settled(manualAction))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e), { broadcaster: '1001', reward: 'rw-m', id: 'red-m', status: 'FULFILLED', owner: '1001' }]);
    resume();
    expect((await poll).status).toBe('authorized');
    redeem();
    expect((await settled(a, 2))[1]!.status).toBe('failed');
    expect(tw.patches).toHaveLength(2);
  });

  it('account e token incoerenti già salvati da una versione precedente: nessuna richiesta né correzione dedotta, finché non si ricollega', async () => {
    const a = await action([complete()], REDEEM);
    const cfg = srv.sf.modules.integrations.config;
    const other = issue('2002');
    cfg.setSecret('twitch', 'access', other.access_token);
    cfg.setSecret('twitch', 'refresh', other.refresh_token);
    redeem();
    redeem({ broadcaster: '2002' });
    expect((await settled(a, 2)).map((r) => r.error)).toEqual([expect.stringContaining('appartiene a un altro account'), expect.stringContaining('non è quello del canale')]);
    expect(tw.patches).toEqual([]);
    expect([connector().config().userId, cfg.secret('twitch', 'access')]).toEqual(['1001', other.access_token]);
    await connect('1001');
    const e = redeem();
    expect((await settled(a, 3))[2]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e)]);
  });

  it('token scaduto: un rinnovo, nuova verifica e una sola richiesta', async () => {
    const a = await action([complete()], REDEEM);
    tw.tokens.clear();
    const e = redeem();
    expect((await settled(a))[0]!.status).toBe('done');
    expect([tw.patches, tw.refreshes, tw.validations]).toEqual([[sent(e)], 1, 2]);
    // si usa il token rinnovato e verificato, non quello scaduto
    expect(tw.used).toEqual([tw.validated[1]]);
    expect(tw.validated[1]).not.toBe(tw.validated[0]);
  });

  it('due riscatti insieme con il token scaduto: entrambi aggiornati, sempre con il token giusto', async () => {
    const q = (await api<{ id: string }>('PUT', '/api/v1/automation/queues/cp9par', { name: 'cp9par', blocking: false, paused: false })).body.id;
    const a = await action([complete()], { ...REDEEM, queueId: q });
    tw.tokens.clear();
    const evs = [redeem(), redeem({ login: 'bruno' })];
    expect((await settled(a, 2)).map((r) => r.status)).toEqual(['done', 'done']);
    expect(tw.patches).toHaveLength(2);
    expect(tw.patches).toEqual(expect.arrayContaining(evs.map((e) => sent(e))));
  });

  it('401 dall’aggiornamento: un solo rinnovo con nuova verifica, poi errore', async () => {
    const a = await action([complete()], REDEEM);
    tw.patchReply = { code: 401, body: { message: 'unauthorized' } };
    redeem();
    expect((await settled(a))[0]!.status).toBe('failed');
    expect([tw.patches.length, tw.refreshes, tw.validations]).toEqual([2, 1, 2]);
    // ogni invio usa esattamente il token verificato subito prima; il secondo è un token nuovo, verificato a sua volta
    expect(tw.used).toEqual(tw.validated);
    expect(new Set(tw.used).size).toBe(2);
  });

  it('401 e cambio account durante il rinnovo: nessun secondo invio; una risposta tardiva non fa mai partire credenziali incoerenti', async () => {
    const a = await action([complete()], REDEEM);
    tw.patchReply = { code: 401, body: { message: 'unauthorized' } };
    tw.account = '2002';
    tw.onRefresh = async () => {
      connector().disconnect();
      await connector().startDeviceFlow();
      await connector().pollDeviceFlow();
    };
    const e = redeem();
    expect((await settled(a))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('non è quello del canale') });
    expect(tw.patches).toEqual([sent(e)]);
    // Il rinnovo del vecchio account è arrivato dopo il collegamento del nuovo: scartato, il nuovo account funziona.
    tw.patchReply = null;
    tw.patches = [];
    await srv.sf.ctx.integrations.restart('twitch'); // come fa la rotta dopo un collegamento
    await online();
    const b = redeem({ broadcaster: '2002' });
    redeem();
    expect((await settled(a, 3)).map((r) => r.status)).toEqual(['failed', 'done', 'failed']);
    expect(tw.patches).toEqual([sent(b, 'FULFILLED', '2002')]);
  });

  it('collegamento interrotto (profilo non letto): resta valido l’account precedente, nessun aggiornamento per l’altro', async () => {
    const a = await action([complete()], REDEEM);
    tw.account = '2002';
    tw.onUsers = () => Promise.reject(new Error('x'));
    await connector().startDeviceFlow();
    await expect(connector().pollDeviceFlow()).rejects.toThrow();
    tw.onUsers = null;
    const e = redeem();
    redeem({ broadcaster: '2002' });
    expect((await settled(a, 2)).map((r) => r.status)).toEqual(['done', 'failed']);
    expect(tw.patches).toEqual([sent(e)]);
  });

  it('autorizzazione non rinnovabile, risposta incompleta, errore di Twitch o permesso mancante: nessun aggiornamento', async () => {
    const a = await action([complete()], REDEEM);
    let n = 0;
    for (const reply of [{ code: 200, body: {} }, { code: 200, body: { user_id: 1001 } }, { code: 503, body: { message: 'x' } }]) {
      tw.validateReply = reply;
      redeem();
      expect((await settled(a, ++n))[n - 1]!.error, JSON.stringify(reply)).toContain('non ha confermato');
    }
    tw.validateReply = null;
    tw.scopes = ['user:read:chat'];
    redeem();
    expect((await settled(a, ++n))[n - 1]!.error).toContain('gestione dei riscatti');
    tw.scopes = ['channel:manage:redemptions'];
    tw.tokens.clear();
    tw.refreshTokens.clear();
    redeem();
    expect((await settled(a, ++n))[n - 1]!.error).toContain('ricollega Twitch');
    expect(tw.patches).toEqual([]);
    await connect('1001');
  });

  it('errori diversi dal 401: una sola richiesta, senza ripetizioni; nessun token negli errori o nei log', async () => {
    const a = await action([complete()], REDEEM);
    let n = 0;
    for (const code of [400, 403, 404, 429, 500]) {
      tw.patchReply = { code, body: { message: 'rifiutato' } };
      tw.patches = [];
      redeem();
      expect((await settled(a, ++n))[n - 1]!.status, String(code)).toBe('failed');
      expect(tw.patches, String(code)).toHaveLength(1);
    }
    for (const t of [...tw.tokens.keys(), ...tw.refreshTokens.keys()]) expect(JSON.stringify(runs(a)) + srv.logs.text).not.toContain(`"${t}"`);
    expect(srv.logs.text).not.toMatch(/Bearer tok-|OAuth tok-/);
  });

  it('il connettore non sceglie da sé il canale', async () => {
    for (const broadcasterId of [undefined, '', 1001]) await expect(connector().invoke('twitch.redemption_status', { status: 'FULFILLED', broadcasterId, rewardId: 'r', redemptionId: 'x' })).rejects.toThrow('Canale del riscatto non indicato');
    expect(tw.patches).toEqual([]);
  });
});

describe('Senza un riscatto autentico completo', () => {
  it('senza canale, senza identificativi, di prova o di un’altra piattaforma: rifiuto anche con argomenti completi', async () => {
    const a = await action([set('rewardId', 'rw-x'), set('redemptionId', 'red-x'), set('broadcasterId', '1001'), complete()], REDEEM);
    const cases: [Redeem, string][] = [[{ broadcaster: null }, 'non indica il canale'], [{ redemption: '' }, 'riscatto Twitch completo'], [{ test: true }, 'evento di prova'], [{ platform: 'kick' }, 'riscatto Twitch completo']];
    for (const [i, [o, why]] of cases.entries()) {
      redeem(o);
      expect((await settled(a, i + 1))[i], why).toMatchObject({ status: 'failed', error: expect.stringContaining(why) });
    }
    expect([tw.patches, tw.validations]).toEqual([[], 0]);
  });

  it('evento derivato dal riscatto, con gli id nel contenuto: nessuna autorità ereditata', async () => {
    const child = await action([complete()], event('event.custom', { name: 'cp9.derivato' }));
    await action([node('core.trigger_custom_event', { name: 'cp9.derivato', data: '{"rewardId":"%rewardId%","redemptionId":"%redemptionId%","broadcasterId":"1001"}' })], REDEEM);
    redeem();
    expect((await settled(child))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('evento prodotto da StreamForge') });
    expect(tw.patches).toEqual([]);
  });

  it('esecuzione storica senza riferimento, evento mancante o identità diversa: nessun aggiornamento, anche rieseguita', async () => {
    const a = await action([complete()], REDEEM);
    redeem();
    const [r] = await settled(a);
    tw.patches = [];
    const edits = ["json_remove(args, '$.__eventRef')", "json_set(args, '$.__eventRef', json('{\"eventId\":\"inesistente\"}'))", "json_set(args, '$.__actor', 'twitch:altro')"];
    const original = r!.args;
    for (const [i, sql] of edits.entries()) {
      db().run('UPDATE automation_runs SET args = ? WHERE id = ?', [db().get<{ a: string }>(`SELECT ${sql} AS a FROM (SELECT ? AS args)`, [original])!.a, r!.id]);
      engine().requeue(r!.id);
      expect((await settled(a, i + 2))[i + 1], sql).toMatchObject({ status: 'failed', error: expect.stringContaining('non è verificabile') });
    }
    expect(tw.patches).toEqual([]);
  });

  it('premio dello Shop: avvio diretto ma dello spettatore, quindi rifiutato', async () => {
    const reward = await action([set('rewardId', 'rw-x'), set('redemptionId', 'red-x'), complete()]);
    expect((await api('PUT', '/api/v1/community/items/new', { name: 'Azione CP9', cost: 1, fulfil: { kind: 'action', actionId: reward } })).status).toBe(200);
    await api('POST', '/api/v1/automation/points', { user: 'twitch:anna', delta: 10, reason: 'saldo' });
    await action([node('community.buy', { user: '%userLogin%', item: 'Azione CP9' })], REDEEM);
    redeem();
    expect((await settled(reward))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('non è amministrativa') });
    expect(tw.patches).toEqual([]);
  });
});

describe('Evento autentico ma non autorizzato (decisione B)', () => {
  /** Automazione che imposta da sé identificativi plausibili: è ciò che nella 0.3.0 bastava. */
  const ids = () => [set('rewardId', 'rw-x'), set('redemptionId', 'red-x'), complete()];
  const refused = async (a: string, n = 1) => {
    const rs = await settled(a, n);
    for (const r of rs) expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining('non è partita da un riscatto né da un amministratore') });
    expect([tw.patches, tw.validations]).toEqual([[], 0]);
    return rs;
  };

  it('comando di chat, anche di un moderatore o del proprietario del canale', async () => {
    expect((await api('PUT', '/api/v1/automation/commands/cp9', { name: 'approva', aliases: ['!approva'], mode: 'exact', roles: ['moderator', 'broadcaster'] })).status).toBeLessThan(300);
    const a = await action(ids(), event('command', { commandId: 'cp9' }));
    for (const role of ['moderator', 'broadcaster']) bus().publish({ platform: 'twitch', type: 'chat_message', user: { id: role, login: role, displayName: role }, message: '!approva', data: { roles: [role], messageId: `m-${++seq}` } });
    await refused(a, 2);
  });

  it('timer, follow e webhook con gli identificativi nel contenuto', async () => {
    const timer = await action(ids(), event('timer', { timerId: 't-cp9' }));
    bus().publish({ platform: 'system', type: 'timer', sourceId: `timer:${++seq}`, user: null, data: { timerId: 't-cp9', timerName: 'cp9' } });
    await refused(timer);
    const follow = await action(ids(), event('event.follow'));
    bus().publish({ platform: 'twitch', type: 'follow', sourceId: `f-${++seq}`, user: { id: '5', login: 'mod', displayName: 'Mod' }, data: {} });
    await refused(follow);
    const hook = await action([complete()], event('webhook'));
    const { path } = (await api<{ path: string }>('POST', '/api/v1/extapi/webhooks', { name: 'cp9' })).body;
    expect((await fetch(`${srv.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rewardId: 'rw-x', redemptionId: 'red-x', broadcasterId: '1001' }) })).status).toBe(202);
    await refused(hook);
  });

  it('stessa chiave API: avviare l’azione è amministrativo, pubblicare un evento che la avvia no', async () => {
    const a = await action([complete()], event('event.custom', { name: 'cp9.api' }));
    const key = (await api<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'cp9-due', scopes: ['actions:run', 'events:write'] })).body.key;
    const post = async (path: string, body: unknown) => expect((await fetch(`${srv.base}/api/ext/v1/${path}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBeLessThan(300);
    const data = { rewardId: 'rw-x', redemptionId: 'red-x', broadcasterId: '1001' };
    await post('events', { name: 'cp9.api', data });
    await refused(a);
    await post(`actions/${a}/run`, { args: data });
    expect((await settled(a, 2))[1]!.status).toBe('done');
    expect(tw.patches).toEqual([{ broadcaster: '1001', reward: 'rw-x', id: 'red-x', status: 'FULFILLED', owner: '1001' }]);
  });

  it('azioni figlie, macro, nuovi tentativi e Riesegui da amministratore: nessuna autorità acquisita', async () => {
    const child = await action(ids());
    const macro = await action(ids(), { kind: 'macro' });
    const inline = await action([node('core.run_action', { actionId: child, wait: true })], { ...event('event.follow'), maxAttempts: 2 });
    const viaMacro = await action([node('core.call_macro', { macroId: macro })], event('event.follow'));
    const queued = await action([node('core.run_action', { actionId: child, wait: false })], event('event.follow'));
    bus().publish({ platform: 'twitch', type: 'follow', sourceId: `f-${++seq}`, user: { id: '5', login: 'mod', displayName: 'Mod' }, data: {} });
    await refused(inline, 2);
    await refused(viaMacro);
    await settled(queued);
    const [r] = await refused(child);
    expect((await api('POST', `/api/v1/automation/runs/${r!.id}/requeue`)).status).toBe(200);
    await refused(child, 2);
  });
});

describe('Operazioni amministrative dirette (D-91)', () => {
  const ids = { rewardId: 'rw-adm', redemptionId: 'red-adm' };
  const expected: Patch = { broadcaster: '1001', reward: 'rw-adm', id: 'red-adm', status: 'FULFILLED', owner: '1001' };

  it('dashboard, API autenticata, azione accodata e Riesegui: come nella 0.3.0, sull’account collegato', async () => {
    const child = await action([complete()]);
    const a = await action([complete(), node('core.run_action', { actionId: child, wait: false })]);
    await manual(a, { ...ids, broadcasterId: '2002' });
    const [r] = await settled(a);
    await settled(child);
    expect((await api('POST', `/api/v1/automation/runs/${r!.id}/requeue`)).status).toBe(200);
    await settled(a, 2);
    await settled(child, 2);
    const key = (await api<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'cp9', scopes: ['actions:run'] })).body.key;
    const ext = await fetch(`${srv.base}/api/ext/v1/actions/${child}/run`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ args: ids }) });
    expect(ext.status).toBe(202);
    await settled(child, 3);
    expect(tw.patches).toEqual(Array(5).fill(expected));
  });

  it('debugger: senza effetti reali nessuna richiesta, con effetti reali come un avvio amministrativo', async () => {
    const a = await action([complete()]);
    const debug = async (body: Record<string, unknown>, n: number) => {
      const r = await api<{ runId: string }>('POST', `/api/v1/automation/actions/${a}/debug`, body);
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return (await settled(a, n))[n - 1]!;
    };
    // la simulazione è il comportamento predefinito
    for (const [i, body] of [{ args: ids }, { args: ids, simulate: true }].entries()) {
      const run = await debug(body, i + 1);
      expect(run.status).toBe('done');
      expect((await api<{ trace: { type: string; outcome: string }[] }>('GET', `/api/v1/automation/runs/${run.id}`)).body.trace).toEqual([expect.objectContaining({ type: 'twitch.redemption_status', outcome: 'simulated' })]);
    }
    expect([tw.patches, tw.validations]).toEqual([[], 0]);
    // un riferimento a un evento inviato dal client non vale: resta un avvio diretto con gli identificativi degli argomenti
    const e = redeem();
    expect((await debug({ args: { ...ids, eventId: e.id, __eventRef: e.id }, simulate: false }, 3)).status).toBe('done');
    expect(tw.patches).toEqual([expected]);
  });

  it('macro, azione in linea, nuovi tentativi e riavvio conservano l’autorità amministrativa', async () => {
    const child = await action([complete()]);
    const macro = await action([set('rewardId', 'rw-adm'), set('redemptionId', 'red-adm'), complete()], { kind: 'macro' });
    const a = await action([node('core.run_action', { actionId: child, wait: true }), node('core.call_macro', { macroId: macro }), fail()], { maxAttempts: 2 });
    await manual(a, ids);
    await settled(a, 2);
    expect(tw.patches).toEqual(Array(4).fill(expected));
    tw.patches = [];
    const q = (await api<{ id: string }>('PUT', '/api/v1/automation/queues/cp9adm', { name: 'cp9adm', blocking: true, paused: true })).body.id;
    const waiting = await action([complete()], { queueId: q });
    await manual(waiting, ids);
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await online();
    await api('PUT', `/api/v1/automation/queues/${q}`, { name: 'cp9adm', blocking: true, paused: false });
    expect((await settled(waiting))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([expected]);
  }, 20_000);

  it('senza permesso l’avvio è rifiutato: sessione assente, chiave senza `actions:run`; il Moderatore della dashboard ha già il permesso', async () => {
    const a = await action([complete()]);
    const path = `/api/v1/automation/actions/${a}`;
    expect((await call(srv.base, null, 'POST', `${path}/run`, { args: ids })).status).toBe(401);
    const key = (await api<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'cp9-eventi', scopes: ['events:write'] })).body.key;
    const ext = await fetch(`${srv.base}/api/ext/v1/actions/${a}/run`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ args: ids }) });
    expect(ext.status).toBe(403);
    expect(runs(a)).toEqual([]);
    expect(tw.patches).toEqual([]);
    // ruolo della dashboard (permesso `automation:run`), non il moderatore della chat
    expect((await api('POST', '/api/v1/auth/users', { username: 'modcp9', password: 'password-moderatore-cp9', role: 'moderator' })).status).toBeLessThan(300);
    const mod = await login(srv.base, 'modcp9', 'password-moderatore-cp9');
    expect((await call(srv.base, mod, 'POST', `${path}/run`, { args: ids })).status).toBe(202);
    expect((await settled(a))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([expected]);
  });

  it('identificativi assenti: errore, nessuna richiesta', async () => {
    const a = await action([complete()]);
    await manual(a, {});
    expect((await settled(a))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('Riscatto non identificato') });
    expect(tw.patches).toEqual([]);
  });

  it('argomenti di identità forniti dal chiamante non cambiano la classificazione', () => {
    const args = new Map<string, unknown>([['rewardId', 'r'], ['redemptionId', 'x'], ['actor', 'admin'], ['__actor', '@admin'], ['platform', 'api'], ['userLogin', 'admin']]);
    const ev = (type: string, test = false) => ({ id: 'e', platform: 'twitch', type, sourceId: 's', occurredAt: '', test });
    const no: [EventProvenance, string | null][] = [
      [{ status: 'none', runId: 'r' }, 'twitch:anna'],
      [{ status: 'none', runId: 'r' }, 'system:unverified'],
      [{ status: 'unverified', reason: 'no_reference' }, null],
      [{ status: 'derived', runId: 'r', event: ev('custom'), chain: 1, root: 'x' }, null],
      [{ status: 'event', runId: 'r', event: ev('channel_points'), redemption: null }, null],
      // evento autentico ma non riscatto, anche con identità amministrativa (timer, evento personalizzato) o di uno spettatore
      [{ status: 'event', runId: 'r', event: ev('timer'), redemption: null }, null],
      [{ status: 'event', runId: 'r', event: ev('command'), redemption: null }, 'twitch:mod'],
    ];
    for (const [p, actor] of no) expect(() => redemptionTarget(p, actor, args), JSON.stringify(p)).toThrow('Riscatto non aggiornato');
    expect(redemptionTarget({ status: 'none', runId: 'r' }, null, args)).toEqual({ broadcasterId: null, rewardId: 'r', redemptionId: 'x' });
  });
});

describe('Parametro status', () => {
  const withStatus = (status?: unknown) => node('twitch.redemption_status', status === undefined ? {} : { status });
  const INVALID: unknown[] = ['canceled', 'fulfilled', 'Canceled', 'CANCELLED', 'UNFULFILLED', '', ' ', ' CANCELED', 'CANCELED ', 'FULFILLED\n', '%stato%', 'null', null, 0, 1, true, false];
  const session = () => [connector().config(), srv.sf.modules.integrations.config.secret('twitch', 'access'), srv.sf.modules.integrations.config.secret('twitch', 'refresh')];
  const trace = async (run: string) => (await api<{ trace: { type: string; outcome: string; error?: string }[] }>('GET', `/api/v1/automation/runs/${run}`)).body.trace;

  it('omesso o FULFILLED completa, CANCELED annulla', async () => {
    const a = await action([withStatus(), withStatus('FULFILLED'), withStatus('CANCELED')], REDEEM);
    const e = redeem();
    expect((await settled(a))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e), sent(e), sent(e, 'CANCELED')]);
  });

  it.each(INVALID.map((v) => [JSON.stringify(v), v]))('%s: errore con riscatto autentico, nessuna richiesta a Twitch, collegamento invariato', async (text, value) => {
    const before = session();
    const a = await action([withStatus(value)], REDEEM);
    redeem();
    const [r] = await settled(a);
    expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining(`stato non valido ${text}.`) });
    expect(await trace(r!.id)).toEqual([expect.objectContaining({ type: 'twitch.redemption_status', outcome: 'error', error: expect.stringContaining('FULFILLED (completa) o CANCELED (annulla') })]);
    expect(tw.requests).toEqual([]);
    expect(session()).toEqual(before);
  });

  it('variabili: non si sostituiscono in questo parametro, neanche se valgono uno stato valido', async () => {
    for (const value of ['FULFILLED', 'CANCELED', 'altro']) {
      const a = await action([set('stato', value), withStatus('%stato%')], REDEEM);
      redeem();
      expect((await settled(a))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('stato non valido "%stato%"') });
      db().run('UPDATE automation_actions SET enabled = 0');
    }
    expect(tw.requests).toEqual([]);
    // per scegliere lo stato durante l'esecuzione si usa una condizione, come fanno Effects e Soundboard
    const branch = await action([set('stato', 'no'), node('logic.if', { left: '%stato%', op: 'eq', right: 'ok' }, { children: [complete()], elseChildren: [complete('CANCELED')] })], REDEEM);
    const e = redeem();
    expect((await settled(branch))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e, 'CANCELED')]);
  });

  const COMPOSITE: unknown[] = [{}, { value: 'CANCELED' }, [], ['CANCELED']];
  const REFUSED = { status: 400, body: { message: expect.stringContaining('Stato non valido in «Completa/rimborsa riscatto»') } };
  /** Contenuto di tutte le tabelle che un salvataggio o un import può toccare. */
  const tables = () => ['automation_actions', 'automation_triggers', 'automation_action_versions', 'automation_queues', 'automation_commands', 'automation_timers', 'automation_schedules', 'automation_action_drafts', 'automation_templates'].map((t) => db().all(`SELECT * FROM ${t} ORDER BY rowid`));
  /** Definizione come la può contenere un database storico, senza passare dalla validazione. */
  const historical = (id: string, value: unknown) => {
    const def = JSON.parse(db().get<{ def: string }>('SELECT def FROM automation_actions WHERE id = ?', [id])!.def) as { subActions: { params: Record<string, unknown> }[] };
    def.subActions[0]!.params.status = value;
    db().run('UPDATE automation_actions SET def = ? WHERE id = ?', [JSON.stringify(def), id]);
  };
  /** Il nodo da solo e in ogni posizione annidata. */
  const places = (n: unknown): unknown[][] => [
    [n],
    [node('logic.if', { left: 'a', op: 'eq', right: 'a' }, { children: [n] })],
    [node('logic.if', { left: 'a', op: 'eq', right: 'a' }, { children: [], elseChildren: [node('logic.while', { left: 'a', op: 'eq', right: 'b' }, { children: [n] })] })],
  ];

  it('oggetti e liste, vuoti o no: creazione e modifica rifiutate a ogni livello, anche nelle macro; nulla viene scritto', async () => {
    const existing = await action([complete('CANCELED')], REDEEM);
    const before = tables();
    for (const value of COMPOSITE) {
      for (const subActions of places(withStatus(value))) {
        for (const kind of [undefined, 'macro']) {
          const body = { name: 'non valida', queueId: 'default', kind, subActions: [complete(), ...subActions], triggers: [] };
          expect(await api('POST', '/api/v1/automation/actions', body), JSON.stringify(value)).toMatchObject(REFUSED);
          expect(await api('PUT', `/api/v1/automation/actions/${existing}`, body), JSON.stringify(value)).toMatchObject(REFUSED);
        }
      }
    }
    expect(tables()).toEqual(before);
    const e = redeem();
    expect((await settled(existing))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent(e, 'CANCELED')]);
  });

  it('import, copia e unione: un solo nodo non valido annulla tutto il file, comprese le parti valide', async () => {
    const existing = await action([complete('CANCELED')]);
    const before = tables();
    const good = { id: existing, name: 'sovrascritta', queueId: 'nuova-coda', subActions: [complete()] };
    for (const mode of ['copy', 'merge']) {
      for (const [i, subActions] of COMPOSITE.flatMap((v) => places(withStatus(v))).entries()) {
        const bundle = { format: 'streamforge.automation', version: 1, queues: [{ id: 'nuova-coda', name: 'Nuova' }], commands: [{ id: 'cmd-x', name: 'x', aliases: ['!x'] }], actions: [good, { id: `bad-${i}`, name: 'non valida', subActions }] };
        expect(await api('POST', '/api/v1/automation/import', { bundle, mode }), mode).toMatchObject(REFUSED);
      }
    }
    expect(tables()).toEqual(before);
  });

  it('configurazioni storiche: in esecuzione danno errore senza contattare Twitch; duplicare, ripristinare e applicare un template non le ripuliscono in silenzio', async () => {
    for (const value of COMPOSITE) {
      const a = await action([withStatus('CANCELED')], REDEEM);
      historical(a, value);
      redeem();
      expect((await settled(a))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining(`stato non valido ${JSON.stringify(value)}`) });
      const template = await api<{ id: string }>('POST', '/api/v1/automation/templates', { name: 'storico', actionIds: [a] });
      expect(template.status, JSON.stringify(template.body)).toBeLessThan(300);
      const n = db().get<{ n: number }>('SELECT MAX(n) AS n FROM automation_action_versions WHERE action_id = ?', [a])!.n;
      const v = JSON.parse(db().get<{ def: string }>('SELECT def FROM automation_action_versions WHERE action_id = ? AND n = ?', [a, n])!.def) as { subActions: { params: Record<string, unknown> }[] };
      v.subActions[0]!.params.status = value;
      db().run('UPDATE automation_action_versions SET def = ? WHERE action_id = ? AND n = ?', [JSON.stringify(v), a, n]);
      const before = tables();
      for (const path of [`actions/${a}/duplicate`, `actions/${a}/versions/${n}/restore`, `templates/${template.body.id}/apply`]) expect(await api('POST', `/api/v1/automation/${path}`), path).toMatchObject(REFUSED);
      expect(tables()).toEqual(before);
      // si corregge salvando un valore valido
      expect((await api('PUT', `/api/v1/automation/actions/${a}`, { name: 'corretta', queueId: 'default', subActions: [complete('CANCELED')] })).status).toBe(200);
      db().run('UPDATE automation_actions SET enabled = 0');
    }
    expect(tw.requests).toEqual([]);
  });

  it('pulizia dei parametri: per questa sotto-azione nessuno stato scritto diventa «omesso»; per le altre non cambia nulla', () => {
    const type = 'twitch.redemption_status';
    const clean = (t: string, params: unknown) => cleanNodes([{ id: 'n', type: t, params }])[0]!.params;
    for (const value of [...COMPOSITE, Infinity, NaN]) expect(() => clean(type, { status: value })).toThrow('Stato non valido');
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, i]));
    expect(() => clean(type, { ...many, status: 'CANCELED' })).toThrow('Stato non valido');
    // omesso, e valori semplici anche errati: come prima, li giudica la sotto-azione quando parte
    for (const params of [{}, undefined, null, 'x', { altro: {} }]) expect(clean(type, params)).toEqual({});
    for (const value of ['FULFILLED', 'CANCELED', ...INVALID]) expect(clean(type, { status: value })).toEqual({ status: value });
    for (const t of ['twitch.reward_state', 'core.log', 'chat.send']) expect(clean(t, { status: { a: 1 }, lista: [1], infinito: Infinity, testo: 'x', n: 1, vero: true, nullo: null }), t).toEqual({ testo: 'x', n: 1, vero: true, nullo: null });
  });

  it('connettore chiamato direttamente: solo i due valori esatti; ogni altro, anche mancante, è un errore prima di ogni richiesta', async () => {
    const direct = (params: Record<string, unknown>) => connector().invoke('twitch.redemption_status', { broadcasterId: '1001', rewardId: 'r', redemptionId: 'x', ...params });
    const before = session();
    for (const status of [undefined, ...INVALID, ...COMPOSITE]) await expect(direct({ status }), JSON.stringify(status)).rejects.toThrow('Stato del riscatto non valido');
    await expect(direct({})).rejects.toThrow('Stato del riscatto non valido');
    expect(tw.requests).toEqual([]);
    expect(session()).toEqual(before);
    for (const status of ['FULFILLED', 'CANCELED']) await direct({ status });
    expect(tw.patches.map((p) => p.status)).toEqual(['FULFILLED', 'CANCELED']);
  });

  it('uno stato valido non dà autorità; uno non valido fallisce anche in un avvio amministrativo', async () => {
    const a = await action([withStatus('CANCELED')], event('event.follow'));
    bus().publish({ platform: 'twitch', type: 'follow', data: { rewardId: 'rw-1', redemptionId: 'red-1', status: 'CANCELED' } });
    expect((await settled(a))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('non è partita da un riscatto né da un amministratore') });
    const m = await action([withStatus('canceled')]);
    await manual(m, { rewardId: 'rw-1', redemptionId: 'red-1', status: 'CANCELED' });
    expect((await settled(m))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('stato non valido "canceled"') });
    expect(tw.requests).toEqual([]);
  });

  it('nodi falliti come sempre: tentativi, Riesegui, azione figlia, macro, «continua» e debugger', async () => {
    const ids = { rewardId: 'rw-1', redemptionId: 'red-1' };
    const retried = await action([withStatus('canceled')], { ...REDEEM, maxAttempts: 2 });
    redeem();
    const failed = await settled(retried, 2);
    expect((await api('POST', `/api/v1/automation/runs/${failed[1]!.id}/requeue`)).status).toBe(200);
    // Riesegui parte con gli stessi tentativi dell'azione
    expect((await settled(retried, 4)).every((r) => r.status === 'failed' && r.error!.includes('stato non valido'))).toBe(true);
    const child = await action([withStatus('canceled')]);
    const macro = await action([withStatus('canceled')], { kind: 'macro' });
    for (const n of [node('core.run_action', { actionId: child, wait: true }), node('core.call_macro', { macroId: macro })]) {
      const parent = await action([n]);
      await manual(parent, ids);
      expect((await settled(parent))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('stato non valido') });
    }
    const debug = await action([withStatus('canceled')]);
    for (const [i, [simulate, status]] of ([[true, 'done'], [false, 'failed']] as const).entries()) {
      expect((await api('POST', `/api/v1/automation/actions/${debug}/debug`, { args: ids, simulate })).status).toBeLessThan(300);
      expect((await settled(debug, i + 1))[i]!.status, String(simulate)).toBe(status);
    }
    expect(tw.requests).toEqual([]);
    const go = await action([withStatus('canceled'), withStatus('CANCELED')], { onError: 'continue' });
    await manual(go, ids);
    const [r] = await settled(go);
    expect((await trace(r!.id)).map((t) => t.outcome)).toEqual(['error', 'ok']);
    expect(tw.patches.map((p) => p.status)).toEqual(['CANCELED']);
  });

  it('export e import conservano omesso, valido e non valido: nessuna correzione automatica', async () => {
    const a = await action([withStatus(), withStatus('CANCELED'), withStatus('canceled'), withStatus(null)]);
    const out = await api<{ actions: unknown[] }>('POST', '/api/v1/automation/export', { actionIds: [a] });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    const res = await api('POST', '/api/v1/automation/import', { bundle: out.body, mode: 'copy' });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    const copy = db().get<{ def: string }>('SELECT def FROM automation_actions WHERE id <> ? ORDER BY rowid DESC LIMIT 1', [a])!;
    expect((JSON.parse(copy.def) as { subActions: { params: unknown }[] }).subActions.map((n) => n.params)).toEqual([{}, { status: 'CANCELED' }, { status: 'canceled' }, { status: null }]);
  });
});

describe('Compatibilità', () => {
  it('Effects e Soundboard con «gestisci riscatto»: azioni generate invariate, riscatto originale aggiornato', async () => {
    const effect = (await api<{ effects: { id: string }[] }>('GET', '/api/v1/effects')).body.effects[0]!;
    expect((await api('POST', '/api/v1/effects/bindings', { kind: 'reward', name: 'CP9', rewardId: 'rw-fx', effectId: effect.id, manageRedemption: true })).status).toBeLessThan(300);
    const sound = (await api<{ sounds: { soundId: string }[] }>('GET', '/api/v1/soundboard')).body.sounds[0]!;
    expect((await api('POST', '/api/v1/soundboard/rewards', { soundId: sound.soundId, rewardId: 'rw-sb', manageRedemption: true })).status).toBe(201);
    for (const [reward, flag] of [['rw-fx', 'effectQueued'], ['rw-sb', 'soundQueued']] as const) {
      tw.patches = [];
      const e = redeem({ reward, login: 'zoe' });
      const own = () => db().get<Run>('SELECT id, status, error, args FROM automation_runs WHERE source LIKE ?', [`event:${e.id}:%`]);
      await waitUntil(() => own()?.status === 'done', 5000);
      expect(tw.patches, reward).toEqual([sent(e, JSON.parse(own()!.args)[flag] === true ? 'FULFILLED' : 'CANCELED')]);
    }
  });

  it('consegna dell’inventario nella stessa azione: una consegna, un aggiornamento chiesto dall’automazione, nessuno da Community', async () => {
    const item = new InventoryStore(db()).createItem({ name: 'Oggetto CP9', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
    new ChannelRewardsStore(db()).insertLink({ id: 'l-cp9', actionId: 'w-cp9', broadcasterId: '1001', rewardId: 'rw-inv', rewardTitle: 'Pozione', kind: 'inventory', itemId: item, quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: false, autoCancel: false, createdAt: 1 });
    db().run("UPDATE community_reward_links SET enabled = 1, active_since = 1 WHERE id = 'l-cp9'");
    const invoke = vi.spyOn(srv.sf.ctx.integrations, 'invoke');
    const only = await action([node('community.channel_reward')], event('event.channel_points', { rewardId: 'rw-inv' }));
    redeem({ reward: 'rw-inv' });
    expect(JSON.parse((await settled(only))[0]!.args)).toMatchObject({ channelRewardStatus: 'delivered' });
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockRestore();
    db().run('UPDATE automation_actions SET enabled = 0');
    const both = await action([node('community.channel_reward'), complete(), node('community.channel_reward')], event('event.channel_points', { rewardId: 'rw-inv' }));
    const e = redeem({ reward: 'rw-inv' });
    expect(JSON.parse((await settled(both))[0]!.args)).toMatchObject({ channelRewardStatus: 'already_delivered' });
    expect(tw.patches).toEqual([sent(e)]);
    expect(db().get<{ q: number }>("SELECT SUM(quantity) AS q FROM community_inventory WHERE user = 'twitch:anna' AND item_id = ?", [item])!.q).toBe(2);
    expect(db().all("SELECT DISTINCT remote_status AS s FROM community_reward_redemptions")).toEqual([{ s: 'unknown' }]);
    expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
  });
});
