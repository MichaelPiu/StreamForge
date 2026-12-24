import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { type TwitchConnector, mapNotification } from '../src/integrations/twitch/connector.ts';
import { eventActor } from '../src/modules/automation/engine.ts';
import { type EventProvenance, resolveProvenance } from '../src/modules/automation/provenance.ts';
import { ChannelRewardDelivery, FirstSend, redemptionIdemKey } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardRemote, type ExclusivityCheck, type RemotePorts } from '../src/modules/community/channel-rewards-remote.ts';
import { ChannelRewardsStore, type NewLink, type RewardRedemptionRow } from '../src/modules/community/channel-rewards-store.ts';
import { InventoryService } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { CommunityStore } from '../src/modules/community/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.2c — intenzione remota persistente, autorizzazione al primo invio e riconciliazione. Server, connettore, trasporto, Event Bus,
// motore Automation, inventario e SQLite reali su file temporaneo; Twitch è un server SIMULATO che conta le richieste ricevute. I
// collegamenti si attivano solo scrivendo nel database di prova. Tre livelli distinti: guasti simulati, database chiuso e riaperto, e un
// processo figlio terminato davvero con SIGKILL. Nulla di tutto questo dimostra il comportamento di Twitch vero.

const RED = 'community_reward_redemptions';
const REWARDS = '/helix/channel_points/custom_rewards';
const REDEMPTIONS = `${REWARDS}/redemptions`;
type Status = 'UNFULFILLED' | 'FULFILLED' | 'CANCELED';
interface Req { method: string; path: string; query: Record<string, string>; body: { status?: Status } | null }
/** Risposta forzata; `undefined` lascia rispondere il server simulato. */
type Hook = (q: Req, res: ServerResponse, raw: IncomingMessage) => unknown;
const tw = {
  http: null as unknown as Server, wss: null as unknown as WebSocketServer, port: 0, n: 0, account: '1001',
  tokens: new Map<string, string>(), refresh: new Map<string, string>(), status: new Map<string, Status>(), log: [] as Req[],
  onRewards: null as Hook | null, onRead: null as Hook | null, onPatch: null as Hook | null,
};
const json = (res: ServerResponse, code: number, o: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(typeof o === 'string' ? o : JSON.stringify(o));
  return true;
};
const error = (res: ServerResponse, status: number) => json(res, status, { status, message: 'motivo di Twitch' });
const issue = (account: string) => {
  const k = ++tw.n;
  tw.tokens.set(`tok-${k}`, account);
  tw.refresh.set(`ref-${k}`, account);
  return { access_token: `tok-${k}`, refresh_token: `ref-${k}`, scope: ['channel:manage:redemptions'] };
};
const remote = (id: string) => tw.status.get(id) ?? 'UNFULFILLED';
const item200 = (q: Req, status = remote(q.query.id!)) => ({ data: [{ broadcaster_id: q.query.broadcaster_id, id: q.query.id, reward: { id: q.query.reward_id }, status }] });
async function handle(raw: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of raw) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  const url = new URL(raw.url!, 'http://x');
  const token = (raw.headers.authorization ?? '').replace(/^\w+ /, '');
  const q: Req = { method: raw.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw.headers['content-type'] === 'application/json' && text ? JSON.parse(text) : null };
  tw.log.push(q);
  const form = new URLSearchParams(text);
  // Il processo figlio usa un token fisso: qui conta solo che cosa arriva.
  const owner = token === 'figlio' ? '1001' : tw.tokens.get(token);
  switch (url.pathname) {
    case '/oauth2/device':
      return json(res, 200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800 });
    case '/oauth2/token': {
      const of = form.get('grant_type') === 'refresh_token' ? tw.refresh.get(form.get('refresh_token')!) : tw.account;
      return of ? json(res, 200, issue(of)) : error(res, 400);
    }
    case '/oauth2/revoke':
      return json(res, 200, {});
    case '/oauth2/validate':
      return owner ? json(res, 200, { user_id: owner, scopes: ['channel:manage:redemptions'] }) : error(res, 401);
  }
  if (!owner) return error(res, 401);
  if (url.pathname === '/helix/users') return json(res, 200, { data: [{ id: owner, login: `c${owner}`, display_name: `C${owner}` }] });
  if (url.pathname === '/helix/eventsub/subscriptions') return json(res, 202, { data: [{ id: 's' }] });
  if (url.pathname === REWARDS) {
    if (await tw.onRewards?.(q, res, raw)) return;
    return json(res, 200, { data: links().links().filter((l) => l.broadcasterId === q.query.broadcaster_id).slice(-50).map((l) => ({ id: l.rewardId, broadcaster_id: l.broadcasterId, title: 'x', cost: 1 })) });
  }
  if (url.pathname !== REDEMPTIONS) return error(res, 404);
  if (await (q.method === 'GET' ? tw.onRead : tw.onPatch)?.(q, res, raw)) return;
  if (q.method === 'PATCH') {
    if (remote(q.query.id!) !== 'UNFULFILLED') return error(res, 404);
    tw.status.set(q.query.id!, q.body!.status!);
  }
  return json(res, 200, item200(q));
}
const of = (path: string, method: string) => tw.log.filter((r) => r.path === path && r.method === method);
const patches = () => of(REDEMPTIONS, 'PATCH');
const reads = () => of(REDEMPTIONS, 'GET');
const cut: Hook = (_q, _r, raw) => (raw.socket.destroy(), true);
const applied = (h: Hook): Hook => (q, res, raw) => (tw.status.set(q.query.id!, q.body!.status!), h(q, res, raw));

let srv: TestServer;
let s: Session;
let dir: string;
let seq = 0;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const links = () => new ChannelRewardsStore(db());
const istore = () => new InventoryStore(db());
const connector = () => srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
const now = () => Date.now();
const warnings: string[] = [];
const blockedUsers = new Set<string>();
const clear: ExclusivityCheck = () => 'clear';

const makeDelivery = (o: { lazyMaxBlocks?: number } = {}) => {
  const c = new CommunityStore(db());
  const inv = new InventoryService(istore(), { now, blocked: (p, l) => blockedUsers.has(`${p}:${l}`), knownUser: () => true, ensureProfile: (u, name, at) => void c.touch(u, name, at) }, o);
  return new ChannelRewardDelivery(links(), inv, { now, event: (id) => bus().getEvent(id), blocked: (p, l) => blockedUsers.has(`${p}:${l}`), report: () => undefined, auditFailed: () => void warnings.push('intent_audit') });
};
const makeRemote = (d: ChannelRewardDelivery, o: Partial<RemotePorts> = {}) =>
  new ChannelRewardRemote(links(), d, { now, redemptions: (b) => connector().redemptions(b), exclusivity: clear, warn: (w) => void warnings.push(w), ...o });
const prov = (e: StreamEvent): EventProvenance => {
  const saved = bus().getEvent(e.id);
  return resolveProvenance({ eventId: e.id, runId: `event:${e.id}` }, saved ? eventActor(saved) : null, (id) => bus().getEvent(id), eventActor);
};
const SINCE = Date.UTC(2026, 0, 1);
const T0 = '2026-12-20T10:00:00.123Z';
const item = () => istore().createItem({ name: `Oggetto ${++seq}r`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
function link(o: Partial<NewLink> = {}) {
  const n = ++seq;
  const l = links().insertLink({ id: `rl${n}`, actionId: `rw${n}`, broadcasterId: '1001', rewardId: `rr-${n}`, rewardTitle: 'Pozione', kind: 'inventory', itemId: item(), quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: true, autoCancel: true, createdAt: SINCE, ...o });
  db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [SINCE, l.id]);
  return l;
}
const redeem = (reward: string, o: { status?: string; redemption?: string; test?: boolean; login?: string } = {}): StreamEvent => {
  const n = ++seq;
  const l = o.login ?? 'anna';
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', { id: o.redemption ?? `rred-${n}`, user_id: '7', user_login: l, user_name: l, user_input: '', status: o.status ?? 'unfulfilled', broadcaster_user_id: '1001', redeemed_at: T0, reward: { id: reward, title: 'Pozione', cost: 100 } }, `rmsg-${n}`, '1001')!;
  return bus().publish({ ...ev, platform: 'twitch', ...(o.test ? { test: true } : {}) }).event;
};
const keyOf = (e: StreamEvent) => ({ platform: 'twitch' as const, broadcasterId: '1001', redemptionId: String(e.data.redemptionId) });
const row = (e: StreamEvent) => links().redemption(keyOf(e))!;
const force = (e: StreamEvent, set: string) => db().run(`UPDATE ${RED} SET ${set} WHERE redemption_id = ?`, [String(e.data.redemptionId)]);
const setLink = (id: string, set: string) => db().run(`UPDATE community_reward_links SET ${set} WHERE id = ?`, [id]);
const audits = (e: StreamEvent) =>
  db().all<{ action: string; details: string }>('SELECT action, details FROM audit_log WHERE target = ? ORDER BY rowid', [`twitch:1001:${String(e.data.redemptionId)}`]).map((a) => ({ action: a.action.replace('community.channel_reward_', ''), ...(JSON.parse(a.details) as Record<string, unknown>) }));
const ops = (e: StreamEvent) => db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_ops WHERE idem_key = ?', [redemptionIdemKey(keyOf(e))])!.n;
/** Un riscatto concluso con la sua autorizzazione. `reject`: l'oggetto non esiste, quindi rifiuto certo. */
function started(kind: 'delivered' | 'rejected' = 'delivered', o: Partial<NewLink> = {}) {
  const l = link({ ...(kind === 'rejected' ? { itemId: 'inesistente' } : {}), ...o });
  const e = redeem(l.rewardId);
  const d = makeDelivery();
  const r = d.deliver(prov(e));
  expect(r.outcome.status).toBe(kind);
  return { l, e, d, token: r.firstSend };
}
const failAudit = (fn: () => unknown) => failWrites('audit_log', 'INSERT', fn);
/** Guasto SQL circoscritto: la scrittura indicata fallisce finché `fn` non termina. */
async function failWrites(table: string, op: string, fn: () => unknown) {
  db().exec(`CREATE TEMP TRIGGER guasto BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'guasto di prova'); END`);
  try {
    return await fn();
  } finally {
    db().exec('DROP TRIGGER guasto');
  }
}
async function connect(account: string) {
  tw.account = account;
  await connector().startDeviceFlow();
  expect((await connector().pollDeviceFlow()).status).toBe('authorized');
  await srv.sf.ctx.integrations.restart('twitch');
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
}
const openServer = async () => {
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
};
const reopen = async () => {
  await srv.close();
  await openServer();
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
};

beforeAll(async () => {
  tw.http = createServer((q, r) => void handle(q, r));
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.port = (tw.http.address() as { port: number }).port;
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => ws.send(JSON.stringify({ metadata: { message_id: `w${++tw.n}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 60 } } })));
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
  dir = tempDir('sf-p462c2c-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', ['community', '']);
  d.close();
  await openServer();
  expect((await call(srv.base, s, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
  await connect('1001');
}, 40_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
  tw.wss.close();
  tw.http.closeAllConnections();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
beforeEach(() => {
  Object.assign(tw, { onRewards: null, onRead: null, onPatch: null, log: [] });
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
  db().run('UPDATE automation_actions SET enabled = 0');
  warnings.length = 0;
  blockedUsers.clear();
});
afterEach(() => void vi.restoreAllMocks());

describe('Creazione atomica dell’intenzione (S1)', () => {
  it('consegna: intenzione FULFILLED nella stessa scrittura dell’esito, prima di ogni rete', () => {
    const l = link();
    const e = redeem(l.rewardId);
    db().exec('CREATE TEMP TABLE passaggi (stato TEXT, attesa TEXT)');
    db().exec(`CREATE TEMP TRIGGER spia AFTER UPDATE ON ${RED} BEGIN INSERT INTO passaggi VALUES (new.local_status, new.remote_pending); END`);
    const r = makeDelivery().deliver(prov(e));
    db().exec('DROP TRIGGER spia');
    expect(db().all('SELECT * FROM passaggi')).toEqual([{ stato: 'delivered', attesa: 'FULFILLED' }]);
    db().exec('DROP TABLE passaggi');
    expect(r).toMatchObject({ outcome: { status: 'delivered' }, firstSend: expect.any(FirstSend) });
    expect(row(e)).toMatchObject({ localStatus: 'delivered', remotePending: 'FULFILLED', remoteStatus: 'unknown', remoteObservedAt: null, errorCode: null });
    expect(audits(e)).toEqual([{ action: 'intent_created', wanted: 'FULFILLED' }]);
    expect(tw.log).toEqual([]);
  });

  it('rifiuto certo: intenzione CANCELED e motivo locale, per ogni motivo ammesso', () => {
    const off = item();
    istore().updateItem(off, { ...istore().item(off)!, enabled: false });
    const cap = item();
    istore().updateItem(cap, { ...istore().item(cap)!, maxPerUser: 1 });
    for (const [o, code, login] of [[{ itemId: 'inesistente' }, 'not_found', 'a'], [{ itemId: off }, 'disabled', 'b'], [{ itemId: cap, quantity: 2 }, 'limit', 'c'], [{}, 'blocked', 'bloccata']] as const) {
      if (code === 'blocked') blockedUsers.add('twitch:bloccata');
      const l = link(o);
      const e = redeem(l.rewardId, { login });
      const r = makeDelivery().deliver(prov(e));
      expect(r, code).toMatchObject({ outcome: { status: 'rejected', error: code }, firstSend: expect.any(FirstSend) });
      expect(row(e)).toMatchObject({ localStatus: 'rejected', remotePending: 'CANCELED', errorCode: code, opId: null });
      expect(ops(e)).toBe(0);
    }
  });

  it('opzione spenta nello snapshot o adesso: esito locale normale, nessuna intenzione', () => {
    const cases: [Partial<NewLink>, string | null, 'delivered' | 'rejected'][] = [
      [{ autoFulfill: false }, null, 'delivered'],
      [{ autoCancel: false, itemId: 'inesistente' }, null, 'rejected'],
      [{}, 'auto_fulfill = 0', 'delivered'],
      [{ itemId: 'inesistente' }, 'auto_cancel = 0', 'rejected'],
      [{ autoFulfill: false }, 'auto_fulfill = 1', 'delivered'],
    ];
    for (const [o, later, status] of cases) {
      const l = link(o);
      const e = redeem(l.rewardId);
      links().acquire({ linkId: l.id, redemptionId: String(e.data.redemptionId), user: 'twitch:anna', redeemedAt: Date.parse(T0), at: now() });
      if (later) setLink(l.id, later);
      expect(makeDelivery().deliver(prov(e))).toMatchObject({ outcome: { status }, firstSend: null });
      expect(row(e).remotePending).toBeNull();
      expect(audits(e)).toEqual([]);
    }
  });

  it('esiti non definitivi: nessuna intenzione; quando poi si conclude, una sola', () => {
    const l = link();
    const user = 'twitch:folla';
    const old = now() - 1_000_000;
    istore().record({ id: 'folla', idemKey: 'folla', fingerprint: '0'.repeat(64), kind: 'grant', ref: null, actor: null, reason: '', result: {}, createdAt: old }, Array.from({ length: 501 }, (_, i) => ({ user, itemId: l.itemId!, itemName: 'x', expiresAt: old + 1 + i, delta: 1 })));
    const e = redeem(l.rewardId, { login: 'folla' });
    expect(makeDelivery({ lazyMaxBlocks: 1 }).deliver(prov(e))).toEqual({ outcome: { status: 'temporary', error: 'busy' }, firstSend: null });
    expect(row(e)).toMatchObject({ localStatus: 'received', remotePending: null });
    expect(makeDelivery().deliver(prov(e))).toMatchObject({ outcome: { status: 'delivered' }, firstSend: expect.any(FirstSend) });

    const far = link({ expiresInSec: 8_640_000_000_000 });
    const bad = redeem(far.rewardId);
    expect(makeDelivery().deliver(prov(bad))).toEqual({ outcome: { status: 'configuration_error', error: 'invalid' }, firstSend: null });
    expect(row(bad).remotePending).toBeNull();

    const again = redeem(link().rewardId, { redemption: String(e.data.redemptionId) });
    expect(makeDelivery().deliver(prov(again))).toEqual({ outcome: { status: 'conflict', error: 'redemption_mismatch' }, firstSend: null });
    const test = redeem(l.rewardId, { test: true });
    expect(makeDelivery().deliver(prov(test))).toEqual({ outcome: { status: 'unverified', error: 'test_event' }, firstSend: null });
    const act = link({ kind: 'action', itemId: null, quantity: null, targetActionId: 'x', autoFulfill: false, autoCancel: false });
    const ea = redeem(act.rewardId);
    expect(makeDelivery().deliver(prov(ea))).toEqual({ outcome: { status: 'not_applicable', error: 'action_link' }, firstSend: null });
    expect([links().redemption(keyOf(test)), links().redemption(keyOf(ea))]).toEqual([null, null]);
  });

  it('stato finale già nella notifica: registrato e senza intenzione; annullato blocca la consegna, completato no', () => {
    const l = link();
    const done = redeem(l.rewardId, { status: 'fulfilled' });
    expect(makeDelivery().deliver(prov(done))).toMatchObject({ outcome: { status: 'delivered' }, firstSend: null });
    expect(row(done)).toMatchObject({ localStatus: 'delivered', remoteStatus: 'fulfilled', remoteObservedAt: expect.any(Number), remotePending: null });
    const canceled = redeem(l.rewardId, { status: 'canceled' });
    for (let i = 0; i < 2; i++) expect(makeDelivery().deliver(prov(canceled))).toEqual({ outcome: { status: 'not_applicable', error: 'remote_canceled' }, firstSend: null });
    expect(row(canceled)).toMatchObject({ localStatus: 'received', remoteStatus: 'canceled', remotePending: null });
    expect(ops(canceled)).toBe(0);
    // Un valore sconosciuto non è un'osservazione.
    const odd = redeem(l.rewardId, { status: 'FULFILLED' });
    makeDelivery().deliver(prov(odd));
    expect(row(odd)).toMatchObject({ remoteStatus: 'unknown', remotePending: 'FULFILLED' });
  });

  it('annullamento osservato o voluto su un riscatto in attesa: nessuna consegna; completamento osservato: consegna senza aggiornamento', () => {
    for (const [set, status] of [["remote_status = 'canceled', remote_observed_at = 1", 'not_applicable'], ["remote_pending = 'CANCELED'", 'not_applicable'], ["remote_status = 'fulfilled', remote_observed_at = 1", 'delivered']] as const) {
      const l = link();
      const e = redeem(l.rewardId);
      links().acquire({ linkId: l.id, redemptionId: String(e.data.redemptionId), user: 'twitch:anna', redeemedAt: Date.parse(T0), at: now() });
      force(e, set);
      expect(makeDelivery().deliver(prov(e)), set).toMatchObject({ outcome: { status }, firstSend: null });
      expect(ops(e)).toBe(status === 'delivered' ? 1 : 0);
    }
  });
});

describe('Autorizzazione al primo invio', () => {
  it('vale una volta sola, solo per chi l’ha rilasciata, e non si copia né si serializza', async () => {
    const { e, d, token } = started();
    expect(JSON.stringify(token)).toBe('{}');
    const none = { status: 'no_authority' };
    for (const fake of [{ ...token }, structuredClone(token), new FirstSend(), {}, null, JSON.parse(JSON.stringify(token))]) expect(await makeRemote(d).firstSend(fake as FirstSend)).toMatchObject(none);
    expect(await makeRemote(makeDelivery()).firstSend(token!)).toMatchObject(none);
    expect(patches()).toEqual([]);
    const r = makeRemote(d);
    const both = await Promise.all([r.firstSend(token!), makeRemote(d).firstSend(token!)]);
    expect(both.map((x) => x.status)).toEqual(['confirmed', 'no_authority']);
    expect(await r.firstSend(token!)).toMatchObject(none);
    expect(patches()).toHaveLength(1);
    expect(row(e)).toMatchObject({ remoteStatus: 'fulfilled', remotePending: null, errorCode: null });
  });

  it('dentro una transazione altrui: mai rilasciata, né prima del commit né dopo; annullata, non resta nulla', () => {
    const l = link();
    const lost = redeem(l.rewardId);
    let inner: ReturnType<ChannelRewardDelivery['deliver']> | null = null;
    expect(() => db().transaction(() => {
      inner = makeDelivery().deliver(prov(lost));
      throw new Error('annulla');
    })).toThrow('annulla');
    expect(inner).toMatchObject({ outcome: { status: 'delivered' }, firstSend: null });
    expect([links().redemption(keyOf(lost)), ops(lost), audits(lost)]).toEqual([null, 0, []]);
    // Senza traccia del primo tentativo, il successivo è davvero il primo.
    expect(makeDelivery().deliver(prov(lost)).firstSend).toBeInstanceOf(FirstSend);

    const kept = redeem(l.rewardId);
    expect(db().transaction(() => makeDelivery().deliver(prov(kept))).firstSend).toBeNull();
    expect(row(kept).remotePending).toBe('FULFILLED');
    expect(makeDelivery().deliver(prov(kept)).firstSend).toBeNull();
  });

  it('commit fallito: nessuna autorizzazione e nessuna riga', () => {
    const l = link();
    const e = redeem(l.rewardId);
    const raw = (db() as unknown as { db: { exec(q: string): void } }).db;
    const exec = raw.exec.bind(raw);
    const spy = vi.spyOn(raw, 'exec').mockImplementation((q) => {
      if (q === 'COMMIT') throw new Error('disco pieno');
      exec(q);
    });
    expect(() => makeDelivery().deliver(prov(e))).toThrow('disco pieno');
    spy.mockRestore();
    expect([links().redemption(keyOf(e)), ops(e)]).toEqual([null, 0]);
  });

  it('due elaborazioni dello stesso riscatto: una consegna, un’intenzione, un’autorizzazione, un PATCH', async () => {
    const l = link();
    const e = redeem(l.rewardId, { redemption: 'gemello' });
    const twin = redeem(l.rewardId, { redemption: 'gemello' });
    const d = makeDelivery();
    const got = await Promise.all([e, twin, e].map(async (x) => d.deliver(prov(x))));
    expect(got.map((x) => x.outcome.status)).toEqual(['delivered', 'already_delivered', 'already_delivered']);
    const tokens = got.flatMap((x) => (x.firstSend ? [x.firstSend] : []));
    expect(tokens).toHaveLength(1);
    await makeRemote(d).firstSend(tokens[0]!);
    expect([ops(e), patches().length]).toEqual([1, 1]);
  });

  it('percorso Automation esistente: esito invariato, intenzione salvata, nessuna autorizzazione negli argomenti e nessuna richiesta', async () => {
    const l = link();
    const a = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { name: `remoto ${++seq}`, queueId: 'default', subActions: [{ id: 'n1', type: 'community.channel_reward', enabled: true, params: {} }], triggers: [{ type: 'event.channel_points', criteria: { rewardId: l.rewardId } }] });
    const e = redeem(l.rewardId);
    const runs = () => db().all<{ id: string; status: string; args: string }>('SELECT id, status, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a.body.id]);
    await waitUntil(() => runs()[0]?.status === 'done', 8000);
    expect(JSON.parse(runs()[0]!.args)).toMatchObject({ channelRewardStatus: 'delivered' });
    expect(runs()[0]!.args).not.toMatch(/firstSend|FULFILLED|remotePending|remoteStatus/);
    expect(row(e).remotePending).toBe('FULFILLED');
    links().closeIntent(keyOf(e), 'FULFILLED', now());
    expect((await call(srv.base, s, 'POST', `/api/v1/automation/runs/${runs()[0]!.id}/requeue`)).status).toBe(200);
    await waitUntil(() => runs().length === 2 && runs()[1]!.status === 'done', 8000);
    expect(JSON.parse(runs()[1]!.args)).toMatchObject({ channelRewardStatus: 'already_delivered' });
    expect(row(e).remotePending).toBeNull();
    expect([...patches(), ...reads()]).toEqual([]);
  }, 20_000);
});

describe('Dopo la conclusione: nessuna nuova intenzione', () => {
  it.each(['delivered', 'rejected'] as const)('%s con intenzione chiusa: duplicati, modifiche, spegnimento, riaccensione e riapertura del database', async (kind) => {
    const { l, e, d, token } = started(kind);
    tw.onPatch = (_q, res) => error(res, 403);
    expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status: 'refused', intent: 'closed' });
    tw.onPatch = null;
    const again = () => {
      for (const x of [e, redeem(l.rewardId, { redemption: String(e.data.redemptionId) })]) expect(makeDelivery().deliver(prov(x))).toMatchObject({ outcome: { status: kind === 'delivered' ? 'already_delivered' : 'rejected' }, firstSend: null });
      expect(row(e)).toMatchObject({ localStatus: kind, remotePending: null, remoteStatus: 'unknown' });
    };
    const frozen = row(e);
    again();
    links().updateLink(l.id, { itemId: item(), quantity: 3, expiresInSec: null, targetActionId: null, autoFulfill: true, autoCancel: true }, now());
    again();
    setLink(l.id, 'enabled = 0');
    again();
    setLink(l.id, 'enabled = 1');
    again();
    await reopen();
    again();
    expect(row(e)).toEqual(frozen);
    // La primitiva stessa non lo permette.
    for (const to of [{ status: 'delivered', opId: 'x' }, { status: 'rejected', errorCode: 'x' }] as const) expect(() => links().settle(keyOf(e), to, now(), true)).toThrow(/non più in attesa/);
    expect(patches()).toHaveLength(1);
    expect(ops(e)).toBe(kind === 'delivered' ? 1 : 0);
  }, 30_000);

  it('consegna riconosciuta da un’operazione precedente (riga persa o tornata in attesa): nessuna intenzione', () => {
    const { e } = started();
    force(e, "local_status = 'received', op_id = NULL, remote_pending = NULL");
    expect(makeDelivery().deliver(prov(e))).toMatchObject({ outcome: { status: 'already_delivered' }, firstSend: null });
    expect(row(e).remotePending).toBeNull();
    db().run(`DELETE FROM ${RED} WHERE redemption_id = ?`, [String(e.data.redemptionId)]);
    expect(makeDelivery().deliver(prov(e))).toMatchObject({ outcome: { status: 'already_delivered' }, firstSend: null });
    expect([row(e).remotePending, ops(e)]).toEqual([null, 1]);
    // Stato anomalo: in attesa ma con un'intenzione già salvata. Resta, e non diventa un'autorizzazione.
    force(e, "local_status = 'received', op_id = NULL, remote_pending = 'FULFILLED'");
    expect(makeDelivery().deliver(prov(e))).toMatchObject({ outcome: { status: 'already_delivered' }, firstSend: null });
    expect([row(e).remotePending, ops(e)]).toEqual(['FULFILLED', 1]);
  });
});

describe('Controlli prima dell’invio: nessun PATCH parte e l’intenzione resta', () => {
  it.each<[string, (x: ReturnType<typeof started>) => void, string]>([
    ['collegamento spento', ({ l }) => setLink(l.id, 'enabled = 0'), 'link_unavailable'],
    ['collegamento archiviato', ({ l }) => links().archiveLink(l.id, now()), 'link_unavailable'],
    ['riattivato più tardi del riscatto', ({ l }) => setLink(l.id, `active_since = ${Date.parse(T0) + 1}`), 'link_unavailable'],
    ['opzione spenta', ({ l }) => setLink(l.id, 'auto_fulfill = 0'), 'option_disabled'],
    ['altra ricompensa', ({ l }) => setLink(l.id, "reward_id = 'altra-' || id"), 'link_mismatch'],
    ['altro canale', ({ l }) => setLink(l.id, "broadcaster_id = '2002'"), 'link_mismatch'],
    ['snapshot non autorizzato', ({ e }) => force(e, "applied = json_set(applied, '$.autoFulfill', json('false'))"), 'snapshot_not_authorized'],
    ['snapshot di un’azione', ({ e }) => force(e, "applied = json_set(applied, '$.kind', 'action')"), 'local_mismatch'],
    ['operazione incoerente', ({ e }) => db().run("UPDATE community_inventory_ops SET ref = 'altro' WHERE idem_key = ?", [redemptionIdemKey(keyOf(e))]), 'local_mismatch'],
  ])('%s', async (_n, change, reason) => {
    const x = started();
    change(x);
    expect(await makeRemote(x.d).firstSend(x.token!)).toMatchObject({ status: 'withheld', code: reason, intent: 'open' });
    expect(tw.log).toEqual([]);
    expect(row(x.e)).toMatchObject({ remotePending: 'FULFILLED', remoteStatus: 'unknown', remoteObservedAt: null, errorCode: 'remote_not_sent' });
    expect(audits(x.e)[1]).toMatchObject({ action: 'remote_withheld', reason, intent: 'open' });
    // L'autorizzazione è consumata: togliere la causa non la restituisce.
    expect(await makeRemote(x.d).firstSend(x.token!)).toMatchObject({ status: 'no_authority' });
  });

  it('controllo D-86 assente, incerto, in conflitto, in errore o con un altro valore: non si invia', async () => {
    const cases: [ExclusivityCheck | null, string][] = [
      [null, 'exclusivity_unchecked'], [() => 'unknown', 'exclusivity_unknown'], [() => 'conflict', 'exclusivity_conflict'], [() => { throw new Error('x'); }, 'check_failed'],
      [(() => true) as unknown as ExclusivityCheck, 'exclusivity_unknown'], [(() => Promise.resolve('clear')) as unknown as ExclusivityCheck, 'exclusivity_unknown'],
    ];
    for (const [exclusivity, code] of cases) {
      const { e, d, token } = started();
      expect(await makeRemote(d, { exclusivity }).firstSend(token!)).toMatchObject({ status: 'withheld', code });
      expect(row(e).remotePending).toBe('FULFILLED');
    }
    expect(tw.log).toEqual([]);
  });

  it('gestibilità: assente dall’elenco, elenco in errore o non valido', async () => {
    for (const [hook, code] of [[(_q, res) => json(res, 200, { data: [] }), 'not_manageable'], [(_q, res) => error(res, 500), 'manageability_unknown'], [(_q, res) => json(res, 200, '<html>'), 'manageability_unknown']] as [Hook, string][]) {
      const { e, d, token } = started();
      tw.onRewards = hook;
      expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status: 'withheld', code, intent: 'open' });
      expect(row(e).remotePending).toBe('FULFILLED');
    }
    expect(patches()).toEqual([]);
  });

  it('cambiamenti durante la gestibilità: opzione, conflitto D-86, stato finale, sessione', async () => {
    const during = async (change: (x: ReturnType<typeof started>) => unknown) => {
      const x = started();
      let alone: 'clear' | 'conflict' = 'clear';
      tw.onRewards = async () => {
        if ((await change(x)) === 'conflict') alone = 'conflict';
        return false;
      };
      return { x, r: await makeRemote(x.d, { exclusivity: () => alone }).firstSend(x.token!) };
    };
    expect((await during(({ l }) => void setLink(l.id, 'auto_fulfill = 0'))).r).toMatchObject({ status: 'withheld', code: 'option_disabled' });
    expect((await during(() => 'conflict')).r).toMatchObject({ status: 'withheld', code: 'exclusivity_conflict' });
    const final = await during(({ e }) => void links().observeRemote(keyOf(e), 'canceled', now()));
    expect(final.r).toMatchObject({ status: 'withheld', code: 'remote_final', intent: 'closed' });
    expect(row(final.x.e)).toMatchObject({ localStatus: 'delivered', remoteStatus: 'canceled', errorCode: null });
    expect((await during(() => connect('1001'))).r).toMatchObject({ status: 'withheld', code: 'manageability_unknown' });
    expect(patches()).toEqual([]);
  }, 20_000);

  it('cambiamenti durante la verifica del token: li ferma il controllo immediatamente prima dell’invio', async () => {
    const { l, e, d, token } = started();
    const c = connector() as unknown as { tokenOwner(t: string): Promise<string | null> };
    const real = c.tokenOwner.bind(c);
    let n = 0;
    vi.spyOn(c, 'tokenOwner').mockImplementation(async (t) => {
      const o = await real(t);
      if (++n === 2) setLink(l.id, 'enabled = 0');
      return o;
    });
    expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status: 'withheld', code: 'link_unavailable' });
    expect(n).toBe(2);
    expect(patches()).toEqual([]);
    expect(row(e).remotePending).toBe('FULFILLED');
  });

  it('altro account collegato o Twitch non disponibile: non inviato, mai un rifiuto remoto', async () => {
    const a = started();
    await connect('2002');
    expect(await makeRemote(a.d).firstSend(a.token!)).toMatchObject({ status: 'withheld', intent: 'open' });
    expect(await makeRemote(a.d).reconcile(keyOf(a.e))).toMatchObject({ status: 'unread', code: 'unauthorized', intent: 'open' });
    await connect('1001');
    for (const redemptions of [() => null, () => { throw new Error('x'); }]) {
      const b = started();
      const r = makeRemote(b.d, { redemptions });
      expect(await r.firstSend(b.token!)).toMatchObject({ status: 'withheld', intent: 'open' });
      expect(await r.reconcile(keyOf(b.e))).toMatchObject({ status: 'unread', code: 'connector_unavailable', intent: 'open' });
    }
    expect([...patches(), ...reads()]).toEqual([]);
  }, 20_000);
});

describe('Esiti dell’aggiornamento (S2, S3)', () => {
  it.each(['delivered', 'rejected'] as const)('confermato (%s): stato registrato, intenzione chiusa, un solo PATCH e nessuna lettura', async (kind) => {
    const { e, d, token } = started(kind);
    const wanted = kind === 'delivered' ? 'FULFILLED' : 'CANCELED';
    expect(await makeRemote(d).firstSend(token!)).toEqual({ status: 'confirmed', code: null, intent: 'closed', persisted: true, audited: true });
    expect(row(e)).toMatchObject({ localStatus: kind, remoteStatus: wanted.toLowerCase(), remoteObservedAt: expect.any(Number), remotePending: null, errorCode: kind === 'delivered' ? null : 'not_found' });
    expect(patches().map((p) => p.body)).toEqual([{ status: wanted }]);
    expect(reads()).toEqual([]);
    expect(audits(e).map((a) => a.action)).toEqual(['intent_created', 'remote_confirmed']);
  });

  const matrix: [string, Hook, string, string, 'open' | 'closed', number][] = [
    ['400', (_q, res) => error(res, 400), 'refused', 'invalid_request', 'closed', 1],
    ['403', (_q, res) => error(res, 403), 'refused', 'forbidden', 'closed', 1],
    ['401 finale', (_q, res) => error(res, 401), 'refused', 'unauthorized', 'open', 2],
    ['429', (_q, res) => error(res, 429), 'refused', 'rate_limited', 'open', 1],
    ['500', (_q, res) => error(res, 500), 'uncertain', 'server_uncertain', 'open', 1],
    ['rete', cut, 'uncertain', 'network', 'open', 1],
    ['2xx incoerente', (_q, res) => json(res, 200, { data: [] }), 'uncertain', 'incoherent', 'open', 1],
    ['403 di un intermediario', (_q, res) => json(res, 403, '<html>'), 'uncertain', 'incoherent', 'open', 1],
  ];
  it.each(matrix)('%s: intenzione e codice secondo la politica, nessuno stato remoto inventato, nessuna lettura', async (_n, hook, status, code, intent, sent) => {
    for (const kind of ['delivered', 'rejected'] as const) {
      const { e, d, token } = started(kind);
      tw.log = [];
      tw.onPatch = hook;
      expect(await makeRemote(d).firstSend(token!)).toEqual({ status, code, intent, persisted: true, audited: true });
      expect(row(e)).toMatchObject({ remoteStatus: 'unknown', remoteObservedAt: null, remotePending: intent === 'open' ? (kind === 'delivered' ? 'FULFILLED' : 'CANCELED') : null, errorCode: kind === 'delivered' ? `remote_${code}` : 'not_found' });
      expect(patches()).toHaveLength(sent);
      expect(reads()).toEqual([]);
      expect(audits(e)[1]).toMatchObject({ action: `remote_${status}`, code, intent, persisted: true });
      expect(JSON.stringify(audits(e))).not.toMatch(/tok-|motivo di Twitch/);
    }
  });

  it('secondo invio trattenuto dopo un 401: resta il rifiuto del primo, con il motivo locale nell’audit', async () => {
    const { l, e, d, token } = started();
    tw.onPatch = (_q, res) => (setLink(l.id, 'auto_fulfill = 0'), error(res, 401));
    expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status: 'refused', code: 'unauthorized', intent: 'open' });
    expect(patches()).toHaveLength(1);
    expect(audits(e)[1]).toMatchObject({ httpStatus: 401, heldBack: 'option_disabled' });
  });

  it.each<[string, Status, string, 'open' | 'closed', string | null]>([
    ['già nello stato voluto', 'FULFILLED', 'matching', 'closed', null],
    ['nello stato opposto', 'CANCELED', 'opposite', 'closed', 'remote_opposite'],
    ['ancora in sospeso', 'UNFULFILLED', 'unfulfilled', 'open', 'remote_not_found'],
  ])('404, riscatto %s: una sola lettura e nessun altro PATCH', async (_n, seen, status, intent, errorCode) => {
    const { e, d, token } = started();
    tw.onPatch = (q, res) => (tw.status.set(q.query.id!, seen), error(res, 404));
    expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status, intent });
    expect([patches().length, reads().length]).toEqual([1, 1]);
    expect(row(e)).toMatchObject({ localStatus: 'delivered', remoteStatus: seen.toLowerCase(), remoteObservedAt: expect.any(Number), errorCode });
    expect(ops(e)).toBe(1);
  });

  it('404 anche in lettura, o lettura non valida: nulla si deduce e l’intenzione resta', async () => {
    for (const hook of [(_q, res) => error(res, 404), (_q, res) => json(res, 200, { data: [] })] as Hook[]) {
      const { e, d, token } = started();
      tw.log = [];
      tw.onPatch = (_q, res) => error(res, 404);
      tw.onRead = hook;
      expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status: 'unread', code: 'not_found', intent: 'open' });
      expect([patches().length, reads().length]).toEqual([1, 1]);
      expect(row(e)).toMatchObject({ remoteStatus: 'unknown', remoteObservedAt: null, remotePending: 'FULFILLED', errorCode: 'remote_not_found' });
    }
  });

  it('timeout, applicato o no: incerto; la riconciliazione legge soltanto', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => real(ms === 10_000 ? 200 : ms));
    const hang: Hook = () => true;
    for (const [hook, status, intent] of [[applied(hang), 'matching', 'closed'], [hang, 'unfulfilled', 'open']] as const) {
      const { e, d, token } = started();
      tw.log = [];
      tw.onPatch = hook;
      expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status: 'uncertain', code: 'timeout', intent: 'open' });
      expect(row(e)).toMatchObject({ remoteStatus: 'unknown', remotePending: 'FULFILLED', errorCode: 'remote_timeout' });
      expect(await makeRemote(d).reconcile(keyOf(e))).toMatchObject({ status, intent });
      expect(row(e).errorCode).toBe(status === 'matching' ? null : 'remote_timeout');
      expect([patches().length, reads().length]).toEqual([1, 1]);
    }
  });
});

describe('Riconciliazione e osservazioni concorrenti', () => {
  it('solo su un’intenzione aperta; stato opposto registrato senza toccare inventario ed esito locale', async () => {
    const x = started('rejected');
    tw.status.set(String(x.e.data.redemptionId), 'FULFILLED');
    const r = makeRemote(x.d);
    expect(await r.reconcile(keyOf(x.e))).toMatchObject({ status: 'opposite', intent: 'closed' });
    expect(row(x.e)).toMatchObject({ localStatus: 'rejected', errorCode: 'not_found', remoteStatus: 'fulfilled', remotePending: null });
    expect(await r.reconcile(keyOf(x.e))).toMatchObject({ status: 'no_intent' });
    expect(await r.reconcile({ platform: 'twitch', broadcasterId: '1001', redemptionId: 'mai-visto' })).toMatchObject({ status: 'no_intent' });
    expect([patches().length, reads().length]).toEqual([0, 1]);
    // L'autorizzazione non usata non vale più: l'intenzione è chiusa.
    expect(await r.firstSend(x.token!)).toMatchObject({ status: 'withheld', code: 'remote_final' });
    expect(patches()).toEqual([]);
    expect(ops(x.e)).toBe(0);
  });

  it('collegamento spento o D-86 assente: la lettura resta possibile', async () => {
    const { l, e, d } = started();
    setLink(l.id, 'enabled = 0');
    expect(await makeRemote(d, { exclusivity: null }).reconcile(keyOf(e))).toMatchObject({ status: 'unfulfilled', intent: 'open' });
    expect(row(e)).toMatchObject({ remoteStatus: 'unfulfilled', remotePending: 'FULFILLED' });
    expect(patches()).toEqual([]);
  });

  it('«in sospeso» letto prima e arrivato dopo la conferma: ignorato', async () => {
    const { e, d, token } = started();
    const r = makeRemote(d);
    tw.onRead = async (q, res) => {
      expect(await r.firstSend(token!)).toMatchObject({ status: 'confirmed' });
      return json(res, 200, item200(q, 'UNFULFILLED'));
    };
    expect(await r.reconcile(keyOf(e))).toMatchObject({ status: 'stale', intent: 'closed' });
    expect(row(e)).toMatchObject({ remoteStatus: 'fulfilled', remotePending: null, errorCode: null });
  });

  it('lettura finale arrivata mentre l’aggiornamento è in corso: concorde si riconosce, opposta è un’anomalia', async () => {
    for (const [seen, status, code] of [['FULFILLED', 'confirmed', null], ['CANCELED', 'contradiction', 'remote_contradiction']] as const) {
      const { e, d, token } = started();
      const r = makeRemote(d);
      tw.onRead = (q, res) => json(res, 200, item200(q, seen));
      tw.onPatch = async () => (await r.reconcile(keyOf(e)), false);
      expect(await r.firstSend(token!)).toMatchObject({ status, intent: 'closed' });
      expect(row(e)).toMatchObject({ remoteStatus: seen.toLowerCase(), remotePending: null, errorCode: code });
    }
  });

  it('rifiuto o esito incerto arrivati dopo una lettura finale: non la cancellano e non aggiungono errori', async () => {
    for (const hook of [(_q, res) => error(res, 403), cut] as Hook[]) {
      const { e, d, token } = started();
      const r = makeRemote(d);
      tw.onRead = (q, res) => json(res, 200, item200(q, 'FULFILLED'));
      tw.onPatch = async (q, res, raw) => (await r.reconcile(keyOf(e)), hook(q, res, raw));
      expect(await r.firstSend(token!)).toMatchObject({ intent: 'closed' });
      expect(row(e)).toMatchObject({ remoteStatus: 'fulfilled', remotePending: null, errorCode: null });
    }
  });

  it('l’ordine non dipende dall’orologio: indietro nel tempo uno stato finale resta e l’istante non regredisce', () => {
    const { e } = started();
    const st = links();
    const k = keyOf(e);
    expect(st.observeRemote(k, 'unfulfilled', 5_000)).toBe('recorded');
    expect(st.observeRemote(k, 'fulfilled', 1_000)).toBe('recorded');
    expect(row(e)).toMatchObject({ remoteStatus: 'fulfilled', remoteObservedAt: 5_000 });
    expect((['unfulfilled', 'canceled', 'fulfilled'] as const).map((x) => st.observeRemote(k, x, 9e12))).toEqual(['stale', 'contradiction', 'known']);
    expect(row(e)).toMatchObject({ remoteStatus: 'fulfilled', remoteObservedAt: 5_000 });
  });

  it('sessione cambiata durante la lettura: osservazione scartata', async () => {
    const { e, d } = started();
    tw.onRead = async () => (await connect('1001'), false);
    expect(await makeRemote(d).reconcile(keyOf(e))).toMatchObject({ status: 'unread', code: 'session_changed', intent: 'open' });
    expect(row(e)).toMatchObject({ remoteStatus: 'unknown', remotePending: 'FULFILLED' });
  });

  it('un’incoerenza locale annotata non viene sostituita da un codice remoto', async () => {
    const { e, d, token } = started();
    links().note(keyOf(e), 'operation_mismatch', now());
    tw.onPatch = (_q, res) => error(res, 429);
    await makeRemote(d).firstSend(token!);
    expect(row(e)).toMatchObject({ errorCode: 'operation_mismatch', remotePending: 'FULFILLED' });
  });
});

describe('Guasti simulati', () => {
  it('guasto prima del commit dell’esito: nessuna consegna, riga o intenzione; il tentativo dopo riparte da zero', async () => {
    const l = link();
    const e = redeem(l.rewardId);
    await failWrites(RED, 'UPDATE', () => expect(() => makeDelivery().deliver(prov(e))).toThrow(/guasto di prova/));
    expect([links().redemption(keyOf(e)), ops(e)]).toEqual([null, 0]);
    expect(makeDelivery().deliver(prov(e)).firstSend).toBeInstanceOf(FirstSend);
  });

  it('aggiornamento confermato ma non salvato: intenzione aperta, nessun nuovo PATCH, riconciliabile', async () => {
    const { e, d, token } = started();
    expect(await failWrites(RED, 'UPDATE', () => makeRemote(d).firstSend(token!))).toEqual({ status: 'confirmed', code: null, intent: 'open', persisted: false, audited: true });
    expect(warnings).toEqual(['persist']);
    expect(row(e)).toMatchObject({ remoteStatus: 'unknown', remotePending: 'FULFILLED' });
    expect(audits(e)[1]).toMatchObject({ action: 'remote_confirmed', persisted: false, intent: 'open' });
    expect(await makeRemote(d).reconcile(keyOf(e))).toMatchObject({ status: 'matching', intent: 'closed' });
    expect(patches()).toHaveLength(1);
  });

  it('audit non scrivibile: consegna, intenzione, aggiornamento ed esito restano validi, senza ripetizioni', async () => {
    const l = link();
    const e = redeem(l.rewardId);
    const d = makeDelivery();
    const r = (await failAudit(() => d.deliver(prov(e)))) as ReturnType<typeof d.deliver>;
    expect(r).toMatchObject({ outcome: { status: 'delivered' }, firstSend: expect.any(FirstSend) });
    expect(row(e).remotePending).toBe('FULFILLED');
    expect(await failAudit(() => makeRemote(d).firstSend(r.firstSend!))).toEqual({ status: 'confirmed', code: null, intent: 'closed', persisted: true, audited: false });
    expect(warnings).toEqual(['intent_audit', 'audit']);
    expect(row(e)).toMatchObject({ remoteStatus: 'fulfilled', remotePending: null });
    expect([patches().length, audits(e).length]).toEqual([1, 0]);
  });
});

describe('Database chiuso e riaperto', () => {
  it('intenzione aperta: nessuna autorizzazione ricostruita, nessun PATCH; la lettura la chiude', async () => {
    const { e, d, token } = started();
    tw.onPatch = applied(cut);
    expect(await makeRemote(d).firstSend(token!)).toMatchObject({ status: 'uncertain' });
    const unused = started();
    await reopen();
    tw.log = [];
    tw.onPatch = null;
    const fresh = makeDelivery();
    for (const x of [e, unused.e]) expect(fresh.deliver(prov(x))).toMatchObject({ outcome: { status: 'already_delivered' }, firstSend: null });
    expect(await makeRemote(fresh).firstSend(unused.token!)).toMatchObject({ status: 'no_authority' });
    expect(await makeRemote(fresh).reconcile(keyOf(e))).toMatchObject({ status: 'matching', intent: 'closed' });
    expect(await makeRemote(fresh).reconcile(keyOf(unused.e))).toMatchObject({ status: 'unfulfilled', intent: 'open' });
    expect([ops(e), ops(unused.e), patches().length]).toEqual([1, 1, 0]);
  }, 20_000);
});

describe('Processo terminato davvero (SIGKILL)', () => {
  /** Il figlio usa consegna, servizio remoto e database veri; al posto del connettore ha un trasporto minimo verso il Twitch simulato. */
  const child = (point: string, eventId: string) => {
    const src = (p: string) => JSON.stringify(new URL(`../src/${p}`, import.meta.url).href);
    const file = join(dir, `figlio-${point}.mts`);
    writeFileSync(file, `
      import { Database } from ${src('core/db/database.ts')};
      import { TwitchRedemptions } from ${src('integrations/twitch/redemptions.ts')};
      import { ChannelRewardDelivery } from ${src('modules/community/channel-rewards-delivery.ts')};
      import { ChannelRewardRemote } from ${src('modules/community/channel-rewards-remote.ts')};
      import { ChannelRewardsStore } from ${src('modules/community/channel-rewards-store.ts')};
      import { InventoryService } from ${src('modules/community/inventory-service.ts')};
      import { InventoryStore } from ${src('modules/community/inventory-store.ts')};
      const die = (p) => { if (p === ${JSON.stringify(point)}) process.kill(process.pid, 'SIGKILL'); };
      const db = new Database(${JSON.stringify(join(dir, 'streamforge.db'))});
      const store = new ChannelRewardsStore(db);
      const settle = store.settle.bind(store);
      store.settle = (...a) => { settle(...a); die('before_commit'); };
      const observe = store.observeRemote.bind(store);
      store.observeRemote = (...a) => { die('before_persist'); return observe(...a); };
      const now = () => Date.now();
      const inv = new InventoryService(new InventoryStore(db), { now, blocked: () => false, knownUser: () => true, ensureProfile: () => undefined });
      const ev = JSON.parse(process.argv[2]);
      const d = new ChannelRewardDelivery(store, inv, { now, event: () => ev, blocked: () => false, report: () => undefined });
      const u = ev.user;
      const r = d.deliver({ status: 'event', runId: 'figlio', event: { id: ev.id, platform: 'twitch', type: 'channel_points', test: false }, redemption: { broadcasterId: ev.data.broadcasterId, rewardId: ev.data.rewardId, redemptionId: ev.data.redemptionId, viewer: u } });
      if (!r.firstSend) throw new Error('nessuna autorizzazione: ' + JSON.stringify(r.outcome));
      die('after_commit');
      const send = async (method, path, body, ok) => {
        if (!ok()) return { kind: 'held', reason: 'withheld' };
        const x = await fetch('http://127.0.0.1:${tw.port}/helix' + path, { method, headers: { authorization: 'Bearer figlio', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { kind: 'reply', reply: { status: x.status, body: await x.text() }, heldBack: null, requests: 1, sessionChanged: false };
      };
      await new ChannelRewardRemote(store, d, { now, redemptions: (b) => new TwitchRedemptions(b, send), exclusivity: () => 'clear', warn: () => undefined }).firstSend(r.firstSend);
      console.log('arrivato in fondo');
    `);
    return spawn(process.execPath, [file, JSON.stringify(bus().getEvent(eventId))], { stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const run = async (point: string, e: StreamEvent) => {
    const c = child(point, e.id);
    let out = '';
    for (const x of [c.stdout, c.stderr]) x.on('data', (b) => (out += String(b)));
    if (point === 'in_flight') tw.onPatch = applied(() => c.kill('SIGKILL'));
    const signal = await new Promise<string | null>((r) => c.on('exit', (_c, sig) => r(sig)));
    expect(signal, out).toBe('SIGKILL');
  };

  it.each<[string, number, number, 'matching' | 'unfulfilled' | null]>([
    ['before_commit', 0, 0, null],
    ['after_commit', 1, 0, 'unfulfilled'],
    ['in_flight', 1, 1, 'matching'],
    ['before_persist', 1, 1, 'matching'],
  ])('%s: consegna, intenzione e richieste coerenti; nessun nuovo PATCH', async (point, delivered, sent, seen) => {
    const l = link();
    const e = redeem(l.rewardId);
    await run(point, e);
    expect([ops(e), patches().length]).toEqual([delivered, sent]);
    tw.onPatch = null;
    if (seen === null) return expect(links().redemption(keyOf(e))).toBeNull();
    expect(row(e)).toMatchObject({ localStatus: 'delivered', remotePending: 'FULFILLED', remoteStatus: 'unknown' });
    const d = makeDelivery();
    expect(d.deliver(prov(e))).toMatchObject({ outcome: { status: 'already_delivered' }, firstSend: null });
    expect(await makeRemote(d).reconcile(keyOf(e))).toMatchObject({ status: seen, intent: seen === 'matching' ? 'closed' : 'open' });
    expect([ops(e), patches().length]).toEqual([1, sent]);
    expect(inventoryVerify(db())).toMatchObject({ ok: true });
  }, 20_000);
});

describe('Nessun collegamento operativo', () => {
  it('nessuna intenzione senza il proprio esito locale in tutto il registro di prova', () => {
    const bad = (r: RewardRedemptionRow) => r.remotePending !== null && r.remotePending !== (r.localStatus === 'delivered' ? 'FULFILLED' : 'CANCELED');
    expect(links().redemptions({ limit: 500 }).filter((r) => bad(r) && r.localStatus !== 'received')).toEqual([]);
  });
});
