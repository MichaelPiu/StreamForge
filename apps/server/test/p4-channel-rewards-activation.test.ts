import { spawn } from 'node:child_process';
import { cpSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { ActionDef, ChannelRewardState, StreamEvent, SubActionNode } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { type TwitchConnector, mapNotification } from '../src/integrations/twitch/connector.ts';
import { ChannelRewardDelivery, redemptionIdemKey } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardsStore } from '../src/modules/community/channel-rewards-store.ts';
import { buildWrapper } from '../src/modules/community/channel-rewards.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2d — Channel Rewards operativi: creazione, attivazione, disattivazione e riparazione passano solo dalle API, i riscatti dall'Event
// Bus, le consegne dai wrapper generati. Server, motore, inventario, connettore, backup e SQLite sono quelli reali; Twitch è un server HTTP
// SIMULATO che conta le richieste. Nulla di questo dimostra il comportamento di Twitch vero. L'ultimo gruppo uccide un processo con SIGKILL.

const API = '/api/v1/community/channel-rewards';
const REWARDS = '/helix/channel_points/custom_rewards';
const REDEMPTIONS = `${REWARDS}/redemptions`;
type Status = 'UNFULFILLED' | 'FULFILLED' | 'CANCELED';
interface Req { method: string; path: string; query: Record<string, string>; body: { status?: Status } | null }
/** Vero se ha già risposto; altrimenti risponde il server simulato. */
type Hook = (q: Req, res: ServerResponse, raw: IncomingMessage) => unknown;
const tw = {
  http: null as unknown as Server, wss: null as unknown as WebSocketServer, port: 0, n: 0, account: '1001',
  tokens: new Map<string, string>(), refresh: new Map<string, string>(), status: new Map<string, Status>(), rewards: new Set<string>(), /** Il WebSocket si apre ma non arriva il benvenuto. */ silent: false, log: [] as Req[],
  onValidate: null as Hook | null, onRewards: null as Hook | null, onRead: null as Hook | null, onPatch: null as Hook | null,
};
const json = (res: ServerResponse, code: number, o: unknown) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(o)), true);
const error = (res: ServerResponse, status: number) => json(res, status, { status, message: 'motivo di Twitch' });
const issue = (account: string) => {
  const k = ++tw.n;
  tw.tokens.set(`tok-${k}`, account);
  tw.refresh.set(`ref-${k}`, account);
  return { access_token: `tok-${k}`, refresh_token: `ref-${k}`, scope: ['channel:manage:redemptions'] };
};
const remote = (id: string) => tw.status.get(id) ?? 'UNFULFILLED';
async function handle(raw: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of raw) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  const url = new URL(raw.url!, 'http://x');
  const q: Req = { method: raw.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw.headers['content-type'] === 'application/json' && text ? JSON.parse(text) : null };
  tw.log.push(q);
  const owner = tw.tokens.get((raw.headers.authorization ?? '').replace(/^\w+ /, ''));
  switch (url.pathname) {
    case '/oauth2/device':
      return json(res, 200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800 });
    case '/oauth2/token': {
      const form = new URLSearchParams(text);
      const of = form.get('grant_type') === 'refresh_token' ? tw.refresh.get(form.get('refresh_token')!) : tw.account;
      return of ? json(res, 200, issue(of)) : error(res, 400);
    }
    case '/oauth2/revoke':
      return json(res, 200, {});
    case '/oauth2/validate':
      if (await tw.onValidate?.(q, res, raw)) return;
      return owner ? json(res, 200, { user_id: owner, scopes: ['channel:manage:redemptions'] }) : error(res, 401);
  }
  if (!owner) return error(res, 401);
  if (url.pathname === '/helix/users') return json(res, 200, { data: [{ id: owner, login: `c${owner}`, display_name: `C${owner}` }] });
  if (url.pathname === '/helix/eventsub/subscriptions') return json(res, 202, { data: [{ id: 's' }] });
  if (url.pathname === REWARDS) {
    if (await tw.onRewards?.(q, res, raw)) return;
    return json(res, 200, { data: [...tw.rewards].slice(-50).map((id) => ({ id, broadcaster_id: q.query.broadcaster_id, title: `Titolo ${id}`, cost: 1 })) });
  }
  if (url.pathname !== REDEMPTIONS) return error(res, 404);
  if (await (q.method === 'GET' ? tw.onRead : tw.onPatch)?.(q, res, raw)) return;
  if (q.method === 'PATCH') {
    if (remote(q.query.id!) !== 'UNFULFILLED') return error(res, 404);
    tw.status.set(q.query.id!, q.body!.status!);
  }
  return json(res, 200, { data: [{ broadcaster_id: q.query.broadcaster_id, id: q.query.id, reward: { id: q.query.reward_id }, status: remote(q.query.id!) }] });
}
const of = (path: string, method: string, e?: StreamEvent) => tw.log.filter((r) => r.path === path && r.method === method && (!e || r.query.id === redemptionId(e)));
const patches = (e?: StreamEvent) => of(REDEMPTIONS, 'PATCH', e);
const reads = (e?: StreamEvent) => of(REDEMPTIONS, 'GET', e);

const welcome = (ws: { send(x: string): void }) => ws.send(JSON.stringify({ metadata: { message_id: `w${++tw.n}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 60 } } }));

let srv: TestServer;
let s: Session;
let dir: string;
let seq = 0;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const engine = () => srv.sf.modules.automation.engine;
const auto = () => engine().store;
const links = () => new ChannelRewardsStore(db());
const istore = () => new InventoryStore(db());
const connector = () => srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
const redemptionId = (e: StreamEvent) => String(e.data.redemptionId);
const keyOf = (e: StreamEvent) => ({ platform: 'twitch' as const, broadcasterId: String(e.data.broadcasterId ?? '1001'), redemptionId: redemptionId(e) });
const item = () => istore().createItem({ name: `Oggetto ${++seq}o`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
const QUEUE = 'parallela';
const delivery = (o: Partial<SubActionNode> = {}): SubActionNode => ({ id: 'channel-reward', type: 'community.channel_reward', enabled: true, params: {}, ...o });
type Link = ReturnType<ReturnType<typeof links>['insertLink']>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- i corpi delle risposte si ispezionano in modo dinamico
const api = <T = any>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, path, body);
const code = (r: { body: unknown }) => { const b = r.body as { code?: string; error?: string }; return b.code ?? b.error; };
/** Collegamento creato dalle API, spento. */
async function create(o: Record<string, unknown> = {}): Promise<Link> {
  const rewardId = `pr-${++seq}`;
  tw.rewards.add(rewardId);
  const r = await api<ChannelRewardState>('POST', API, { rewardId, kind: 'inventory', ...(o.kind === 'action' ? {} : { itemId: item(), quantity: 1 }), ...o });
  expect([r.status, code(r)]).toEqual([201, undefined]);
  expect(r.body.link).toMatchObject({ enabled: false, activeSince: null });
  return r.body.link;
}
const activate = (l: Link, body: unknown = {}) => api<ChannelRewardState>('POST', `${API}/${l.id}/activate`, body);
const deactivate = (l: Link) => api<ChannelRewardState>('POST', `${API}/${l.id}/deactivate`, {});
const repair = (l: Link, body: unknown = {}) => api<ChannelRewardState>('POST', `${API}/${l.id}/repair`, body);
async function active(o: Record<string, unknown> = {}): Promise<Link> {
  const l = await create(o);
  const r = await activate(l);
  expect([r.status, code(r)]).toEqual([200, undefined]);
  tw.log = [];
  return r.body.link;
}
const stateOf = async (l: Link) => (await api<{ links: ChannelRewardState[] }>('GET', API)).body.links.find((x) => x.link.id === l.id)!;
const auto2 = { autoFulfill: true, autoCancel: true };
const linkAudits = (l: Link) => db().all<{ action: string }>("SELECT action FROM audit_log WHERE target = ? ORDER BY rowid", [l.id]).map((a) => a.action.replace('community.channel_reward_', ''));
/** Azione dell'utente che lascia un segno a ogni esecuzione. */
const target = (o: Partial<ActionDef> = {}) => foreign(null, [{ id: 'n', type: 'core.log', enabled: true, params: { message: 'fatto' } }], o);

/** Azione dell'utente avviata dalla stessa ricompensa. */
function foreign(rewardId: string | null, subActions: SubActionNode[] = [delivery()], o: Partial<ActionDef> = {}) {
  const id = `oa${++seq}`;
  auto().saveAction({ ...buildWrapper({ actionId: id, rewardId: rewardId ?? '', rewardTitle: 'x' }).action, name: id, enabled: true, queueId: QUEUE, subActions, ...o });
  if (rewardId) auto().saveTrigger({ id: `t-${id}`, actionId: id, type: 'event.channel_points', enabled: true, criteria: { rewardId } });
  return id;
}
const redeem = (l: Pick<Link, 'rewardId'>, o: { redemption?: string; channel?: string; title?: string; login?: string; test?: boolean; at?: string } = {}): StreamEvent => {
  const n = ++seq;
  const channel = o.channel ?? '1001';
  const login = o.login ?? 'anna';
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', { id: o.redemption ?? `ored-${n}`, user_id: '7', user_login: login, user_name: login, user_input: '', status: 'unfulfilled', broadcaster_user_id: channel, redeemed_at: o.at ?? new Date().toISOString(), reward: { id: l.rewardId, title: o.title ?? 'Pozione', cost: 100 } }, `omsg-${n}`, channel)!;
  return bus().publish({ ...ev, platform: 'twitch', ...(o.test ? { test: true } : {}) }).event;
};
interface Run { id: string; status: string; error: string | null; source: string; args: Record<string, unknown> }
const runs = (actionId: string): Run[] => db().all<Omit<Run, 'args'> & { args: string }>('SELECT id, status, error, source, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [actionId]).map((r) => ({ ...r, args: JSON.parse(r.args) as Record<string, unknown> }));
const ended = (r?: Run) => !!r && r.status !== 'queued' && r.status !== 'running';
async function done(actionId: string, n = 1): Promise<Run> {
  await waitUntil(() => runs(actionId).filter(ended).length >= n, 9000);
  return runs(actionId)[n - 1]!;
}
/** Riesegui, come dalla Dashboard. */
async function again(actionId: string): Promise<Run> {
  const all = runs(actionId);
  expect(engine().requeue(all[0]!.id)).toBeTruthy();
  return done(actionId, all.length + 1);
}
const row = (e: StreamEvent) => links().redemption(keyOf(e));
const audits = (e: StreamEvent) =>
  db().all<{ action: string; details: string }>("SELECT action, details FROM audit_log WHERE target = ? ORDER BY rowid", [`twitch:${keyOf(e).broadcasterId}:${redemptionId(e)}`]).map((a) => [a.action.replace('community.channel_reward_', ''), (JSON.parse(a.details) as { reason?: string }).reason ?? null]);

interface Expected { local?: string | null; balance?: number; pending?: Status | null; remote?: string; error?: string | null; patches?: number; reads?: number }
/** Stato locale, saldo, numero di operazioni, intenzione, stato remoto e richieste: sempre tutti insieme. */
function check(l: Link, e: StreamEvent, x: Expected) {
  const r = row(e);
  const user = String((e.user as { login?: string } | undefined)?.login ?? 'anna');
  const balance = db().get<{ n: number }>('SELECT COALESCE(SUM(quantity), 0) AS n FROM community_inventory WHERE item_id = ? AND user = ?', [l.itemId!, `twitch:${user}`])!.n;
  const ops = db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_ops WHERE idem_key = ?', [redemptionIdemKey(keyOf(e))])!.n;
  const local = x.local === undefined ? 'delivered' : x.local;
  const delivered = local === 'delivered' ? 1 : 0;
  expect({ local: r?.localStatus ?? null, balance, ops, pending: r?.remotePending ?? null, remote: r?.remoteStatus ?? 'unknown', error: r?.errorCode ?? null, patches: patches(e).length, reads: reads(e).length }).toEqual({
    local, balance: x.balance ?? delivered, ops: delivered, pending: x.pending ?? null, remote: x.remote ?? 'unknown', error: x.error ?? null, patches: x.patches ?? 0, reads: x.reads ?? 0,
  });
  if (r) expect([r.redemptionId, r.broadcasterId, r.rewardId, r.linkId]).toEqual([redemptionId(e), '1001', l.rewardId, l.id]);
  for (const q of [...patches(e), ...reads(e)]) expect(q.query).toEqual({ broadcaster_id: '1001', reward_id: l.rewardId, id: redemptionId(e) });
}
const OK = { status: 'done', error: null, args: { channelRewardStatus: 'delivered', channelRewardError: '', channelRewardQuantity: 1 } };

async function connect(account = '1001') {
  tw.account = account;
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
  await connector().startDeviceFlow();
  expect((await connector().pollDeviceFlow()).status).toBe('authorized');
  await srv.sf.ctx.integrations.restart('twitch');
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
}
const open = async () => {
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  await waitUntil(() => ['connected', 'disabled'].includes(srv.sf.ctx.integrations.status('twitch') ?? ''), 8000);
};

beforeAll(async () => {
  tw.http = createServer((q, r) => void handle(q, r));
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.port = (tw.http.address() as { port: number }).port;
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => !tw.silent && welcome(ws));
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
  dir = tempDir('sf-p462c2d3-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  expect((await call(srv.base, s, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
  await connect();
  auto().saveQueue({ id: QUEUE, name: QUEUE, blocking: false, paused: false });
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
  Object.assign(tw, { onValidate: null, onRewards: null, onRead: null, onPatch: null, log: [] });
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
});
afterEach(async () => {
  await waitUntil(() => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE status = 'running'")!.n === 0, 9000);
});

describe('creazione e attivazione esplicita', () => {
  it('nasce spento e provvisorio: nessun riscatto si elabora; salvare non attiva', async () => {
    const l = await create(auto2);
    expect(auto().action(l.actionId)).toMatchObject({ enabled: false, subActions: [{ type: 'core.fail' }] });
    expect(code(await api('PATCH', `${API}/${l.id}`, { enabled: true }))).toBe('activation_unavailable');
    expect(code(await api('POST', API, { rewardId: l.rewardId, kind: 'inventory', itemId: l.itemId, quantity: 1, enabled: true }))).toBe('activation_unavailable');
    const e = redeem(l);
    await new Promise((r) => setTimeout(r, 100));
    expect([runs(l.actionId), row(e)]).toEqual([[], null]);
  });

  it('attivazione: wrapper operativo, inizio attività adesso, audit; ripetuta non cambia nulla; i riscatti precedenti restano fuori', async () => {
    const l = await create();
    const old = redeem(l, { redemption: `vecchio-${l.id}` });
    const before = Date.now();
    const r = await activate(l);
    expect(r).toMatchObject({ status: 200, body: { wrapper: 'ok', configuration: 'valid', issues: [], link: { enabled: true } } });
    const since = r.body.link.activeSince!;
    expect(since).toBeGreaterThanOrEqual(before);
    expect(auto().action(l.actionId)).toMatchObject({ enabled: true, maxAttempts: 5, retryDelayMs: 5000, subActions: [{ type: 'community.channel_reward' }, { type: 'logic.if', children: [{ type: 'core.fail' }] }] });
    expect((await activate(l)).body.link.activeSince).toBe(since);
    expect(linkAudits(l)).toEqual(['created', 'activated']);
    redeem(l, { redemption: redemptionId(old), at: new Date(since - 1000).toISOString() });
    expect((await done(l.actionId)).args).toMatchObject({ channelRewardStatus: 'not_applicable', channelRewardError: 'before_activation' });
    expect(row(old)).toBeNull();
    const e = redeem(l);
    expect(await done(l.actionId, 2)).toMatchObject(OK);
    check(l, e, {});
    expect(tw.log.filter((q) => q.path === REDEMPTIONS)).toEqual([]);
  });

  it('disattivazione e nuova attivazione: spento non consegna, `activeSince` è nuovo', async () => {
    const l = await active();
    const off = await deactivate(l);
    expect(off.body).toMatchObject({ wrapper: 'ok', link: { enabled: false, activeSince: null } });
    expect([auto().action(l.actionId)!.enabled, auto().triggers(l.actionId)[0]!.enabled]).toEqual([false, false]);
    await deactivate(l);
    const e = redeem(l);
    await new Promise((r) => setTimeout(r, 100));
    expect([runs(l.actionId), row(e)]).toEqual([[], null]);
    const on = await activate(l);
    expect(on.body.link.activeSince!).toBeGreaterThan(l.activeSince!);
    expect(linkAudits(l)).toEqual(['created', 'activated', 'deactivated', 'activated']);
    const f = redeem(l);
    await done(l.actionId);
    check(l, f, {});
  });

  it('modifica di un collegamento attivo: vale dal riscatto successivo e resta attivo', async () => {
    const l = await active();
    const r = await api<ChannelRewardState>('PATCH', `${API}/${l.id}`, { quantity: 3 });
    expect(r.body).toMatchObject({ wrapper: 'ok', link: { enabled: true, activeSince: l.activeSince, quantity: 3 } });
    expect(code(await api('PATCH', `${API}/${l.id}`, { enabled: false }))).toBe('use_deactivate');
    const e = redeem(l);
    await done(l.actionId);
    check(l, e, { balance: 3 });
  });

  it('oggetto spento, ricompensa sparita, Twitch illeggibile, collegamento sospeso o archiviato: rifiutata senza scrivere', async () => {
    const l = await create();
    const refused = async (want: string) => {
      const was = [links().link(l.id), auto().action(l.actionId)];
      expect(code(await activate(l))).toBe(want);
      expect([links().link(l.id), auto().action(l.actionId)]).toEqual(was);
    };
    const it0 = istore().item(l.itemId!)!;
    istore().updateItem(l.itemId!, { ...it0, enabled: false });
    await refused('item_disabled');
    istore().updateItem(l.itemId!, { ...it0, enabled: true });
    tw.rewards.delete(l.rewardId);
    await refused('reward_unavailable');
    tw.rewards.add(l.rewardId);
    tw.onRewards = (_q, res) => error(res, 500);
    await refused('reward_unverifiable');
    tw.onRewards = null;
    db().run("INSERT INTO restore_finalizations VALUES ('00000000-0000-4000-8000-0000000000aa', 5, 'b-aa', '2026-06-05', '2026-06-10', 0, 0)");
    db().run("INSERT INTO restore_holds VALUES (?, '00000000-0000-4000-8000-0000000000aa', 'link', ?, 'link_active', NULL, '2026-06-10', NULL, NULL)", [`hold-${l.id}`, l.id]);
    await refused('restore_hold');
    expect((await stateOf(l)).issues).toContain('restore_hold');
    db().run('UPDATE restore_holds SET released_at = ?, released_by = ? WHERE ref = ?', ['2026-06-11', 'x', l.id]);
    expect((await stateOf(l)).link.enabled).toBe(false);
    expect((await activate(l)).status).toBe(200);
    await api('DELETE', `${API}/${l.id}`);
    expect((await activate(l)).status).toBe(409);
  });
});

describe('richieste non valide', () => {
  it('senza sessione, corpo estraneo o collegamento inesistente: rifiutate senza scrivere', async () => {
    const l = await create();
    const was = [links().link(l.id), auto().action(l.actionId)];
    for (const what of ['activate', 'deactivate', 'repair']) {
      expect((await call(srv.base, null, 'POST', `${API}/${l.id}/${what}`, {})).status, what).toBe(401);
      expect((await api('POST', `${API}/${l.id}/${what}`, { enabled: true })).status, what).toBe(400);
      expect((await api('POST', `${API}/nessuno/${what}`, {})).status, what).toBe(404);
    }
    expect((await activate(l, { confirmConflicts: 'si' })).status).toBe(400);
    expect((await repair(l, { replaceModified: 1 })).status).toBe(400);
    expect([links().link(l.id), auto().action(l.actionId)]).toEqual(was);
    expect(linkAudits(l)).toEqual(['created']);
  });
});

describe('conflitti e convivenza', () => {
  it('automazione che gestisce lo stesso riscatto: conferma aggiornata obbligatoria; con aggiornamenti automatici, mai', async () => {
    const l = await create();
    const manager = foreign(l.rewardId, [{ id: 'r', type: 'twitch.redemption_status', enabled: true, params: { status: 'FULFILLED' } }]);
    expect(code(await activate(l))).toBe('coexistence_confirmation_required');
    const { conflictsKey } = await stateOf(l);
    expect(conflictsKey).toMatch(/^[0-9a-f]{16}$/);
    const second = foreign(l.rewardId, [{ id: 'r', type: 'twitch.redemption_status', enabled: true, params: { status: 'CANCELED' } }]);
    expect(code(await activate(l, { confirmConflicts: conflictsKey }))).toBe('coexistence_confirmation_required');
    auto().setActionEnabled(second, false);
    expect((await activate(l, { confirmConflicts: conflictsKey })).status).toBe(200);
    auto().setActionEnabled(manager, false);
    const a = await create(auto2);
    foreign(a.rewardId, [{ id: 'r', type: 'twitch.redemption_status', enabled: true, params: { status: 'FULFILLED' } }]);
    const key = (await stateOf(a)).conflictsKey;
    expect((await activate(a, { confirmConflicts: key })).status).toBe(409);
    expect(links().link(a.id)!.enabled).toBe(false);
  });

  it('consegna chiamata da un’altra automazione: la lascia al wrapper, che conserva l’unica autorità remota', async () => {
    const l = await active(auto2);
    const other = foreign(l.rewardId);
    // L'altra parte per prima: la coda del wrapper è ferma.
    const queue = (paused: boolean) => auto().saveQueue({ id: 'lenta', name: 'lenta', blocking: false, paused });
    queue(true);
    auto().saveAction({ ...auto().action(l.actionId)!, queueId: 'lenta' });
    const e = redeem(l);
    expect((await done(other)).args).toMatchObject({ channelRewardStatus: 'not_applicable', channelRewardError: 'wrapper_reserved', channelRewardQuantity: 0 });
    check(l, e, { local: null });
    queue(false);
    (engine() as unknown as { pump(): void }).pump();
    expect(await done(l.actionId)).toMatchObject(OK);
    await waitUntil(() => patches(e).length === 1, 5000);
    await waitUntil(() => row(e)?.remoteStatus === 'fulfilled', 5000);
    check(l, e, { remote: 'fulfilled', patches: 1 });
    auto().setActionEnabled(other, false);
    // Il wrapper non può consegnare (spento a mano): l'altra automazione consegna, senza toccare Twitch.
    auto().setActionEnabled(l.actionId, false);
    auto().setActionEnabled(other, true);
    const f = redeem(l);
    await done(other, 2);
    check(l, f, { balance: 2, pending: 'FULFILLED' });
  });
});

describe('aggiornamenti remoti', () => {
  it('consegna → FULFILLED, rifiuto certo → CANCELED, duplicato → niente', async () => {
    const l = await active(auto2);
    const e = redeem(l);
    await done(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1 });
    redeem(l, { redemption: redemptionId(e), at: String(e.data.redeemedAt) });
    expect((await done(l.actionId, 2)).args.channelRewardStatus).toBe('already_delivered');
    check(l, e, { remote: 'fulfilled', patches: 1 });
    istore().updateItem(l.itemId!, { ...istore().item(l.itemId!)!, enabled: false });
    const f = redeem(l);
    expect(await done(l.actionId, 3)).toMatchObject({ status: 'done', args: { channelRewardStatus: 'rejected' } });
    expect(patches(f).map((p) => p.body)).toEqual([{ status: 'CANCELED' }]);
    expect(row(f)).toMatchObject({ localStatus: 'rejected', remoteStatus: 'canceled', remotePending: null });
  });

  it('dieci riscatti insieme, ognuno ripetuto: dieci consegne e dieci aggiornamenti', async () => {
    const l = await active(auto2);
    const es = Array.from({ length: 10 }, (_, i) => redeem(l, { login: `u${i}` }));
    for (const e of es) redeem(l, { redemption: redemptionId(e), at: String(e.data.redeemedAt), login: String((e.user as { login: string }).login) });
    await done(l.actionId, 20);
    // Il duplicato può rileggere una volta (E8) mentre il primo aggiorna: mai inviare.
    for (const e of es) check(l, e, { remote: 'fulfilled', patches: 1, reads: Math.min(reads(e).length, 1) });
  });

  it('esito remoto incerto: consegna intatta, intenzione aperta, nessun secondo invio', async () => {
    const l = await active(auto2);
    tw.onPatch = (_q, _res, raw) => (raw.socket.destroy(), true);
    const e = redeem(l);
    await done(l.actionId);
    tw.onPatch = null;
    expect(patches(e)).toHaveLength(1);
    expect(row(e)).toMatchObject({ localStatus: 'delivered', remotePending: 'FULFILLED' });
    await again(l.actionId);
    expect(patches(e)).toHaveLength(1);
  });

  it('sessione OAuth rinnovata: funziona ancora; altro account: attivazione rifiutata e nessun invio con quel token', async () => {
    const l = await active(auto2);
    await connect();
    const e = redeem(l);
    await done(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1 });
    await connect('2002');
    try {
      expect(code(await activate(l))).toBe('account_mismatch');
      const f = redeem(l);
      await done(l.actionId, 2);
      expect(patches(f)).toEqual([]);
      expect(row(f)).toMatchObject({ localStatus: 'delivered', remotePending: 'FULFILLED' });
      expect((await deactivate(l)).body.link.enabled).toBe(false);
    } finally {
      await connect();
    }
  });
});

describe('errori temporanei', () => {
  it('Twitch non ancora collegato: aspetta senza consegnare, poi consegna e aggiorna una volta', async () => {
    const l = await active(auto2);
    await srv.close();
    tw.silent = true;
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    expect(srv.sf.ctx.integrations.status('twitch')).not.toBe('connected');
    const e = redeem(l);
    expect(await done(l.actionId)).toMatchObject({ status: 'failed', args: { channelRewardStatus: 'temporary', channelRewardError: 'twitch_unavailable' } });
    check(l, e, { local: 'received', error: 'twitch_unavailable' });
    tw.silent = false;
    for (const c of tw.wss.clients) welcome(c);
    await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
    expect(await done(l.actionId, 2)).toMatchObject(OK);
    check(l, e, { remote: 'fulfilled', patches: 1 });
    expect(runs(l.actionId)).toHaveLength(2);
  }, 30_000);

  it('Twitch mai disponibile: all’ultimo tentativo l’oggetto si consegna, l’intenzione resta da verificare', async () => {
    const l = await active(auto2);
    const status = srv.sf.ctx.integrations.status;
    srv.sf.ctx.integrations.status = () => 'error';
    try {
      const e = redeem(l);
      for (let i = 1; i < 5; i++) {
        expect(await done(l.actionId, i)).toMatchObject({ status: 'failed' });
        check(l, e, { local: 'received', error: 'twitch_unavailable' });
        await waitUntil(() => runs(l.actionId).length === i + 1, 3000);
        db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [l.actionId]);
        (engine() as unknown as { pump(): void }).pump();
      }
      expect(await done(l.actionId, 5)).toMatchObject(OK);
      expect(row(e)!.localStatus).toBe('delivered');
      expect(runs(l.actionId)).toHaveLength(5);
    } finally {
      srv.sf.ctx.integrations.status = status;
    }
  }, 20_000);
});

describe('database occupato', () => {
  /** Un'altra connessione tiene davvero il blocco di scrittura, ma solo durante la consegna: il motore registra le proprie esecuzioni. */
  function lockDelivery(times: number) {
    const d = ChannelRewardDelivery.prototype;
    const original = d.deliver;
    const seen: string[] = [];
    d.deliver = function (this: ChannelRewardDelivery, ...a: Parameters<typeof original>) {
      if (seen.length >= times) return original.apply(this, a);
      const other = new Database(join(dir, 'streamforge.db'));
      db().exec('PRAGMA busy_timeout = 20');
      other.exec('BEGIN IMMEDIATE');
      try {
        const r = original.apply(this, a);
        seen.push('error' in r.outcome ? r.outcome.error : r.outcome.status);
        return r;
      } finally {
        other.exec('ROLLBACK');
        other.close();
        db().exec('PRAGMA busy_timeout = 3000');
      }
    };
    return { seen, restore: () => { d.deliver = original; } };
  }

  it('il wrapper riprova da solo: nulla si scrive finché è occupato, poi una consegna e un aggiornamento', async () => {
    const l = await active(auto2);
    const lock = lockDelivery(2);
    try {
      const e = redeem(l);
      for (let i = 1; i <= 2; i++) {
        expect(await done(l.actionId, i)).toMatchObject({ status: 'failed', args: { channelRewardStatus: 'temporary', channelRewardError: 'database_busy' } });
        check(l, e, { local: null });
        // Il nuovo tentativo è in coda da solo: qui si toglie soltanto l'attesa.
        await waitUntil(() => runs(l.actionId).length === i + 1, 3000);
        db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [l.actionId]);
        (engine() as unknown as { pump(): void }).pump();
      }
      expect(await done(l.actionId, 3)).toMatchObject(OK);
      check(l, e, { remote: 'fulfilled', patches: 1 });
      expect(lock.seen).toEqual(['database_busy', 'database_busy']);
      expect(runs(l.actionId)).toHaveLength(3);
    } finally {
      lock.restore();
    }
  }, 20_000);

  it('occupato fino all’ultimo tentativo: l’esecuzione fallisce senza consegna; «Riesegui» consegna una volta', async () => {
    const l = await active(auto2);
    const lock = lockDelivery(5);
    try {
      const e = redeem(l);
      for (let i = 1; i <= 5; i++) {
        expect(await done(l.actionId, i)).toMatchObject({ status: 'failed' });
        if (i === 5) break;
        await waitUntil(() => runs(l.actionId).length === i + 1, 3000);
        db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [l.actionId]);
        (engine() as unknown as { pump(): void }).pump();
      }
      check(l, e, { local: null });
      expect(runs(l.actionId)).toHaveLength(5);
      expect(await again(l.actionId)).toMatchObject({ args: { channelRewardStatus: 'delivered' } });
      expect(row(e)!.localStatus).toBe('delivered');
      expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_ops WHERE idem_key = ?', [redemptionIdemKey(keyOf(e))])!.n).toBe(1);
    } finally {
      lock.restore();
    }
  }, 20_000);
});

describe('importazione di automazioni', () => {
  const exported = async (l: Link) => (await api<{ actions: ActionDef[]; triggers: { id: string; actionId: string }[] }>('POST', '/api/v1/automation/export', { actionIds: [l.actionId] })).body;
  const load = (bundle: unknown, mode: 'merge' | 'copy' = 'merge') => api<{ actions: number; triggers: number; managedSkipped?: string[] }>('POST', '/api/v1/automation/import', { bundle, mode });
  const kept = (l: Link) => JSON.stringify([auto().action(l.actionId), auto().triggers(l.actionId), links().link(l.id), auto().versions(l.actionId).length]);

  it('unisci: il wrapper di un collegamento, acceso o spento, non si sovrascrive; il resto del file entra', async () => {
    const on = await active(auto2);
    const off = await create();
    const b = await exported(on);
    const other = await exported(off);
    const mine = target();
    const bundle = {
      ...b,
      actions: [
        ...b.actions.map((a) => ({ ...a, name: 'Dal file', enabled: false, subActions: [] })),
        ...other.actions.map((a) => ({ ...a, enabled: true, subActions: [delivery()] })),
        { ...auto().action(mine)!, name: 'Rinominata' },
      ],
      triggers: [
        ...b.triggers.map((t) => ({ ...t, enabled: false })),
        ...other.triggers.map((t) => ({ ...t, enabled: true })),
        // Trigger in più sul wrapper, e trigger del wrapper ceduto a un'altra azione.
        { ...b.triggers[0]!, id: `extra-${on.id}` },
        { ...b.triggers[0]!, actionId: mine },
      ],
    };
    const before = [kept(on), kept(off)];
    const r = await load(bundle);
    expect([r.status, r.body.actions, r.body.triggers, r.body.managedSkipped]).toEqual([200, 1, 0, ['Dal file', other.actions[0]!.name]]);
    expect([kept(on), kept(off)]).toEqual(before);
    expect(auto().action(mine)!.name).toBe('Rinominata');
    const e = redeem(on);
    await done(on.actionId);
    check(on, e, { remote: 'fulfilled', patches: 1 });
    const f = redeem(off);
    check(off, f, { local: null });
  });

  it('wrapper eliminato con il collegamento acceso: un file non lo ricrea e non restituisce l’autorità su Twitch', async () => {
    const l = await active(auto2);
    const b = await exported(l);
    auto().deleteAction(l.actionId);
    expect((await load(b)).body).toMatchObject({ actions: 0, triggers: 0, managedSkipped: [b.actions[0]!.name] });
    expect(auto().action(l.actionId)).toBeNull();
    expect(await stateOf(l)).toMatchObject({ wrapper: 'missing' });
    const e = redeem(l);
    check(l, e, { local: null });
    await deactivate(l);
  });

  it('copia: è un’azione qualunque; non attiva il collegamento e non aggiorna Twitch', async () => {
    const l = await create(auto2);
    expect((await activate(l)).status).toBe(200);
    const b = await exported(l);
    await deactivate(l);
    const was = kept(l);
    const known = new Set(auto().actions().map((a) => a.id));
    const r = await load(b, 'copy');
    expect([r.body.actions, r.body.triggers, Object.hasOwn(r.body, 'managedSkipped')]).toEqual([1, 1, false]);
    expect(kept(l)).toBe(was);
    const copy = auto().actions().find((a) => !known.has(a.id))!.id;
    const e = redeem(l);
    await done(copy);
    expect(row(e)?.localStatus ?? null).not.toBe('delivered');
    expect(patches(e)).toEqual([]);
    auto().deleteAction(copy);
  });

  it('collegamento sospeso dopo un ripristino: l’importazione non tocca né lui né la sospensione', async () => {
    const l = await active(auto2);
    const b = await exported(l);
    await deactivate(l);
    db().run("INSERT INTO restore_finalizations VALUES ('00000000-0000-4000-8000-0000000000bb', 5, 'b-bb', '2026-06-05', '2026-06-10', 0, 0)");
    db().run("INSERT INTO restore_holds VALUES (?, '00000000-0000-4000-8000-0000000000bb', 'link', ?, 'link_active', NULL, '2026-06-10', NULL, NULL)", [`hold-${l.id}`, l.id]);
    const holds = () => JSON.stringify(db().all('SELECT * FROM restore_holds WHERE ref = ?', [l.id]));
    const was = [kept(l), holds()];
    await load(b);
    expect([kept(l), holds()]).toEqual(was);
    expect(code(await activate(l))).toBe('restore_hold');
  });
});

describe('wrapper alterati o eliminati', () => {
  it('modificato: mai sovrascritto, nessuna autorità; la riparazione va confermata, spegne e conserva la versione', async () => {
    const l = await active(auto2);
    const mine = { ...auto().action(l.actionId)!, name: 'Il mio', subActions: [delivery(), { id: 'x', type: 'core.log', enabled: true, params: { message: 'mio' } }] };
    auto().saveAction(mine);
    expect(await stateOf(l)).toMatchObject({ wrapper: 'modified', issues: ['wrapper_modified'] });
    expect(code(await activate(l))).toBe('wrapper_modified');
    const e = redeem(l);
    await done(l.actionId);
    check(l, e, { pending: 'FULFILLED' });
    expect(code(await repair(l))).toBe('repair_confirmation_required');
    expect(auto().action(l.actionId)!.subActions).toEqual(mine.subActions);
    const r = await repair(l, { replaceModified: true });
    expect(r.body).toMatchObject({ wrapper: 'ok', link: { enabled: false, activeSince: null } });
    expect(auto().action(l.actionId)).toMatchObject({ name: 'Il mio', enabled: false });
    expect(auto().versions(l.actionId).length).toBeGreaterThanOrEqual(2);
    expect(linkAudits(l).at(-1)).toBe('repaired');
    expect((await activate(l)).status).toBe(200);
    const f = redeem(l);
    await done(l.actionId, 2);
    check(l, f, { balance: 2, remote: 'fulfilled', patches: 1 });
  });

  it('eliminato: non si ricrea da solo; dopo la riparazione serve una nuova attivazione. Intatto: non si tocca', async () => {
    const l = await active();
    auto().deleteAction(l.actionId);
    expect(await stateOf(l)).toMatchObject({ wrapper: 'missing' });
    expect(code(await activate(l))).toBe('wrapper_missing');
    expect(auto().action(l.actionId)).toBeNull();
    expect((await repair(l)).body).toMatchObject({ wrapper: 'ok', link: { enabled: false } });
    const was = auto().action(l.actionId);
    await repair(l, { replaceModified: true });
    expect(auto().action(l.actionId)).toEqual(was);
    expect((await activate(l)).status).toBe(200);
    const e = redeem(l);
    await done(l.actionId);
    check(l, e, {});
  });
});

describe('collegamenti a un’azione (D-84)', () => {
  const started = (e: StreamEvent) => row(e)!;
  it('un solo avvio per riscatto, registrato con la sua esecuzione; azione originale intatta; niente su Twitch', async () => {
    const t = target();
    const was = auto().action(t);
    const l = await active({ kind: 'action', targetActionId: t });
    const e = redeem(l);
    expect((await done(l.actionId)).args).toMatchObject({ channelRewardStatus: 'started', channelRewardError: '' });
    const run = await done(t);
    expect(run).toMatchObject({ status: 'done', source: `action:${runs(l.actionId)[0]!.id}` });
    expect(started(e)).toMatchObject({ localStatus: 'started', runId: run.id, opId: null, remotePending: null });
    redeem(l, { redemption: redemptionId(e), at: String(e.data.redeemedAt) });
    expect((await done(l.actionId, 2)).args.channelRewardStatus).toBe('already_started');
    expect((await again(l.actionId)).args.channelRewardStatus).toBe('already_started');
    expect(runs(t)).toHaveLength(1);
    expect(auto().action(t)).toEqual(was);
    expect(tw.log).toEqual([]);
    expect(audits(e).map(([a]) => a)).toEqual(['action_started']);
    expect((await api('GET', `${API}/redemptions`)).body.redemptions[0]).toMatchObject({ status: 'started', runId: run.id });
  });

  it('azione che fallisce: resta «avviata», nessun nuovo avvio', async () => {
    const t = foreign(null, [{ id: 'f', type: 'core.fail', enabled: true, params: { message: 'no' } }]);
    const l = await active({ kind: 'action', targetActionId: t });
    const e = redeem(l);
    expect((await done(t)).status).toBe('failed');
    await again(l.actionId);
    expect([runs(t).length, started(e).localStatus]).toEqual([1, 'started']);
  });

  it('azione spenta o eliminata dopo l’attivazione: rifiuto definitivo; altra automazione: non avvia', async () => {
    const t = target();
    const l = await active({ kind: 'action', targetActionId: t });
    const other = foreign(l.rewardId);
    const e = redeem(l);
    expect((await done(other)).args).toMatchObject({ channelRewardStatus: 'not_applicable', channelRewardError: 'action_link' });
    await done(t);
    expect(started(e).localStatus).toBe('started');
    auto().setActionEnabled(t, false);
    const f = redeem(l);
    expect((await done(l.actionId, 2)).args).toMatchObject({ channelRewardStatus: 'rejected', channelRewardError: 'action_unavailable' });
    auto().setActionEnabled(t, true);
    await again(l.actionId);
    expect([runs(t).length, started(f).localStatus]).toEqual([1, 'rejected']);
  });

  it('avvii simultanei dello stesso riscatto: uno solo', async () => {
    const t = target();
    const l = await active({ kind: 'action', targetActionId: t });
    const e = redeem(l);
    for (let i = 0; i < 7; i++) redeem(l, { redemption: redemptionId(e), at: String(e.data.redeemedAt) });
    await done(l.actionId, 8);
    await done(t);
    expect(runs(t)).toHaveLength(1);
  });

  it('errore vero di SQLite sulla registrazione: né avvio né riga', async () => {
    const t = target();
    const l = await active({ kind: 'action', targetActionId: t });
    db().exec("CREATE TRIGGER no_start BEFORE UPDATE ON community_reward_redemptions WHEN NEW.local_status = 'started' BEGIN SELECT RAISE(ABORT, 'prova'); END");
    const e = redeem(l);
    try {
      expect((await done(l.actionId)).status).toBe('failed');
      expect([row(e), runs(t)]).toEqual([null, []]);
    } finally {
      db().exec('DROP TRIGGER no_start');
    }
    expect((await done(l.actionId, 2)).args.channelRewardStatus).toBe('started');
    await done(t);
    expect(runs(t)).toHaveLength(1);
  }, 20_000);
});

describe('arresti reali (SIGKILL)', () => {
  const SOURCE = `
    import { writeSync } from 'node:fs';
    process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
    const [, , dir, json] = process.argv;
    const { match, commit, path, publish } = JSON.parse(json);
    const { Database } = await import(${JSON.stringify(new URL('../src/core/db/database.ts', import.meta.url).href)});
    const { startServer, login, call } = await import(${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)});
    const s = await startServer({ dataDir: dir });
    const session = await login(s.base);
    for (let i = 0; i < 400 && s.sf.ctx.integrations.status('twitch') !== 'connected'; i++) await new Promise((r) => setTimeout(r, 25));
    const die = () => { writeSync(1, '#confine\\n'); process.kill(process.pid, 'SIGKILL'); for (;;); };
    const db = Database.prototype;
    const { run, transaction } = db;
    let mine = false;
    db.run = function (sql, p) { const r = run.call(this, sql, p); if (new RegExp(match).test(sql + ' ' + JSON.stringify(p ?? ''))) { if (commit) mine = true; else die(); } return r; };
    db.transaction = function (fn) { const r = transaction.call(this, fn); if (mine && this.health.depth === 0) die(); return r; };
    if (publish) s.sf.ctx.bus.publish(publish);
    else writeSync(1, '#risposta ' + JSON.stringify(await call(s.base, session, 'POST', path, {})) + '\\n');
    await new Promise((r) => setTimeout(r, 5000));
    process.exit(0);
  `;
  let n = 0;
  let source: string;
  let off: Link;
  let on: Link;
  let t: string;
  beforeAll(async () => {
    off = await create();
    t = target();
    on = await active({ kind: 'action', targetActionId: t });
    await srv.close();
    source = tempDir('sf-p462d-kill-');
    cpSync(dir, join(source, 'data'), { recursive: true });
    writeFileSync(join(source, 'child.mts'), SOURCE);
    await open();
  }, 30_000);
  afterAll(() => cleanup(source));

  async function kill(o: { match: string; commit: boolean; path?: string; publish?: unknown }): Promise<string> {
    const copy = join(source, `k${++n}`);
    cpSync(join(source, 'data'), copy, { recursive: true });
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(source, 'child.mts'), copy, JSON.stringify(o)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: process.env });
    let out = '';
    for (const x of [c.stdout!, c.stderr!]) x.on('data', (y) => (out += String(y)));
    const late = setTimeout(() => c.kill('SIGKILL'), 20_000);
    const signal = await new Promise((r) => c.on('close', (_c, sig) => r(sig)));
    clearTimeout(late);
    expect(out).toContain('#confine');
    expect(signal).toBe('SIGKILL');
    return copy;
  }
  const read = <T>(at: string, look: (d: Database) => T): T => {
    const d = new Database(join(at, 'streamforge.db'));
    try {
      expect(d.get('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' });
      return look(d);
    } finally {
      d.close();
    }
  };

  for (const [name, match, commit, want] of [
    ['wrapper sostituito', '^INSERT INTO automation_actions', false, [0, 0, 'core.fail']],
    ['collegamento acceso', '^UPDATE community_reward_links SET enabled = 1', false, [0, 0, 'core.fail']],
    ['dopo il commit', '^UPDATE community_reward_links SET enabled = 1', true, [1, 1, 'community.channel_reward']],
  ] as const) {
    it(`attivazione — ${name}: tutto o niente`, async () => {
      const at = await kill({ match, commit, path: `${API}/${off.id}/activate` });
      expect(read(at, (d) => {
        const l = d.get<{ enabled: number }>('SELECT enabled FROM community_reward_links WHERE id = ?', [off.id])!;
        const a = d.get<{ enabled: number; def: string }>('SELECT enabled, def FROM automation_actions WHERE id = ?', [off.actionId])!;
        return [l.enabled, a.enabled, (JSON.parse(a.def) as ActionDef).subActions[0]!.type];
      })).toEqual(want);
    }, 30_000);
  }

  for (const [name, match, commit, rowsBefore] of [
    ['esecuzione accodata', `^INSERT OR IGNORE INTO automation_runs[^]*"action:`, false, [0, 0]],
    ['avvio registrato', "^UPDATE community_reward_redemptions SET local_status = 'started'", false, [0, 0]],
    ['dopo il commit', "UPDATE community_reward_redemptions SET local_status = 'started'", true, [1, 1]],
  ] as const) {
    it(`avvio di un’azione — ${name}: insieme o niente; dopo il riavvio un solo avvio`, async () => {
      const id = `kred-${++seq}`;
      const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', { id, user_id: '7', user_login: 'anna', user_name: 'anna', user_input: '', status: 'unfulfilled', broadcaster_user_id: '1001', redeemed_at: new Date().toISOString(), reward: { id: on.rewardId, title: 'x', cost: 1 } }, `kmsg-${id}`, '1001')!;
      const at = await kill({ match, commit, publish: { ...ev, platform: 'twitch' } });
      const look = (d: Database) => [
        d.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_reward_redemptions WHERE redemption_id = ? AND local_status = 'started'", [id])!.n,
        d.get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ?', [t])!.n,
      ];
      expect(read(at, look)).toEqual(rowsBefore);
      const again = await startServer({ dataDir: at });
      try {
        await waitUntil(() => look(again.sf.ctx.db).join() === '1,1' && again.sf.ctx.db.get<{ status: string }>('SELECT status FROM automation_runs WHERE action_id = ?', [t])!.status === 'done', 9000);
      } finally {
        await again.close();
      }
      expect(read(at, look)).toEqual([1, 1]);
    }, 40_000);
  }
});

describe('ripristino di un backup', () => {
  it('collegamenti spenti e sospesi, avvii in corso fermi, nessun effetto; dopo rilascio e attivazione si riparte solo dai nuovi riscatti', async () => {
    const t = target();
    const inv = await active(auto2);
    const act = await active({ kind: 'action', targetActionId: t });
    // Nel backup l'azione è avviata ma ancora in coda; subito dopo viene eseguita davvero.
    auto().saveQueue({ id: 'ferma', name: 'ferma', blocking: false, paused: true });
    auto().saveAction({ ...auto().action(t)!, queueId: 'ferma' });
    const e = redeem(act);
    await done(act.actionId);
    const before = redeem(inv);
    await done(inv.actionId);
    const h = { cookie: s.cookie, 'x-csrf-token': s.csrf };
    const password = 'password-di-test-1234';
    const res = await fetch(`${srv.base}/api/v1/backup`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    expect(res.status).toBe(200);
    const file = new Uint8Array(await res.arrayBuffer());
    const late = redeem(inv);
    await done(inv.actionId, 2);
    expect((await fetch(`${srv.base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { ...h, 'content-type': 'application/octet-stream' }, body: file })).status).toBe(200);
    expect((await api('POST', '/api/v1/backup/restore/apply', { password })).status).toBeLessThan(300);
    await srv.close();
    tw.log = [];
    await open();
    for (const l of [inv, act]) expect(links().link(l.id)).toMatchObject({ enabled: false, activeSince: null });
    auto().saveQueue({ id: 'ferma', name: 'ferma', blocking: false, paused: false });
    redeem(inv, { redemption: redemptionId(late), at: String(late.data.redeemedAt) });
    redeem(act, { redemption: redemptionId(e), at: String(e.data.redeemedAt) });
    await done(act.actionId, 2);
    expect(runs(t)).toMatchObject([{ status: 'interrupted' }]);
    expect(row(late)).toBeNull();
    expect(patches()).toEqual([]);
    const holds = db().all<{ id: string; kind: string; ref: string }>('SELECT id, kind, ref FROM restore_holds WHERE released_at IS NULL');
    expect(holds.map((x) => x.ref)).toEqual(expect.arrayContaining([inv.id, act.id, runs(t)[0]!.id]));
    expect(code(await activate(inv))).toBe('restore_hold');
    for (const x of holds.filter((y) => y.kind === 'link')) expect((await api('POST', `/api/v1/recovery/links/${x.id}/release`, { reason: 'Verificato a mano' })).status).toBe(200);
    expect(links().link(inv.id)!.enabled).toBe(false);
    for (const l of [inv, act]) expect(code(await activate(l))).toBeUndefined();
    redeem(inv, { redemption: redemptionId(late), at: String(late.data.redeemedAt) });
    const f = redeem(inv);
    await waitUntil(() => row(f)?.remoteStatus === 'fulfilled', 9000);
    expect(row(late)).toBeNull();
    expect(row(before)).toMatchObject({ localStatus: 'delivered' });
    expect([patches(f).length, patches().length, runs(t).length]).toEqual([1, 1, 1]);
  }, 40_000);
});
