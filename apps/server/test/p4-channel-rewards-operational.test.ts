import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { ActionDef, StreamEvent, SubActionNode, TriggerDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { type TwitchConnector, mapNotification } from '../src/integrations/twitch/connector.ts';
import { eventActor } from '../src/modules/automation/engine.ts';
import { redemptionIdemKey } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardsStore, type NewLink } from '../src/modules/community/channel-rewards-store.ts';
import { buildWrapper } from '../src/modules/community/channel-rewards.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.2d.3 — E7 ed E8 nel percorso operativo di `community.channel_reward`. Server, motore Automation, code, Event Bus, Community,
// inventario, controllo D-86, connettore Twitch e SQLite (file temporaneo) sono quelli reali; Twitch è un server HTTP SIMULATO che conta le
// richieste. Nessun servizio centrale è sostituito. I collegamenti e i wrapper operativi si accendono solo scrivendo nel database di prova:
// nessuna API lo permette. Le attese si fermano con barriere, non con tempi. Nulla di questo dimostra il comportamento di Twitch vero.

const RED = 'community_reward_redemptions';
const REWARDS = '/helix/channel_points/custom_rewards';
const REDEMPTIONS = `${REWARDS}/redemptions`;
type Status = 'UNFULFILLED' | 'FULFILLED' | 'CANCELED';
interface Req { method: string; path: string; query: Record<string, string>; body: { status?: Status } | null }
/** Vero se ha già risposto; altrimenti risponde il server simulato. */
type Hook = (q: Req, res: ServerResponse, raw: IncomingMessage) => unknown;
const tw = {
  http: null as unknown as Server, wss: null as unknown as WebSocketServer, port: 0, n: 0, account: '1001',
  tokens: new Map<string, string>(), refresh: new Map<string, string>(), status: new Map<string, Status>(), log: [] as Req[],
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
    return json(res, 200, { data: links().links({ includeArchived: true }).filter((l) => l.broadcasterId === q.query.broadcaster_id).slice(-50).map((l) => ({ id: l.rewardId, broadcaster_id: l.broadcasterId, title: 'x', cost: 1 })) });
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

/** Barriera: la richiesta numero `nth` resta ferma finché non si chiama `open()`. */
const gates: (() => void)[] = [];
function gate(on: 'onValidate' | 'onRewards' | 'onRead' | 'onPatch', nth = 1, after?: Hook) {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  gates.push(open);
  let seen = 0;
  tw[on] = async (q, res, raw) => {
    if (++seen === nth) await opened;
    return after?.(q, res, raw);
  };
  return { open, reached: () => waitUntil(() => seen >= nth, 5000) };
}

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
const SINCE = Date.UTC(2026, 0, 1);
const redemptionId = (e: StreamEvent) => String(e.data.redemptionId);
const keyOf = (e: StreamEvent) => ({ platform: 'twitch' as const, broadcasterId: String(e.data.broadcasterId ?? '1001'), redemptionId: redemptionId(e) });
const item = () => istore().createItem({ name: `Oggetto ${++seq}o`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
const QUEUE = 'parallela';
const delivery = (o: Partial<SubActionNode> = {}): SubActionNode => ({ id: 'channel-reward', type: 'community.channel_reward', enabled: true, params: {}, ...o });
type Link = ReturnType<ReturnType<typeof links>['insertLink']>;

/** Collegamento attivo, senza wrapper. */
function link(o: Partial<NewLink> = {}): Link {
  const n = ++seq;
  const l = links().insertLink({ id: `ol${n}`, actionId: `ow${n}`, broadcasterId: '1001', rewardId: `or-${n}`, rewardTitle: 'Pozione', kind: 'inventory', itemId: item(), quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: true, autoCancel: true, createdAt: SINCE, ...o });
  db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [SINCE, l.id]);
  return l;
}
/** Wrapper operativo, scritto solo nel database di prova. */
function wrapper(l: Link, o: Partial<ActionDef> = {}, t: Partial<TriggerDef> = {}) {
  const w = buildWrapper(l);
  auto().saveAction({ ...w.action, enabled: true, queueId: QUEUE, subActions: [delivery()], ...o });
  auto().saveTrigger({ ...w.trigger, id: `t-${l.actionId}`, enabled: true, ...t });
}
const active = (o: Partial<NewLink> = {}, a: Partial<ActionDef> = {}) => {
  const l = link(o);
  wrapper(l, a);
  return l;
};
const rejecting = { itemId: 'inesistente' };
/** Azione dell'utente avviata dalla stessa ricompensa. */
function foreign(rewardId: string | null, subActions: SubActionNode[] = [delivery()], o: Partial<ActionDef> = {}) {
  const id = `oa${++seq}`;
  auto().saveAction({ ...buildWrapper({ actionId: id, rewardId: rewardId ?? '', rewardTitle: 'x' }).action, name: id, enabled: true, queueId: QUEUE, subActions, ...o });
  if (rewardId) auto().saveTrigger({ id: `t-${id}`, actionId: id, type: 'event.channel_points', enabled: true, criteria: { rewardId } });
  return id;
}
const redeem = (l: Pick<Link, 'rewardId'>, o: { redemption?: string; channel?: string; title?: string; login?: string; test?: boolean } = {}): StreamEvent => {
  const n = ++seq;
  const channel = o.channel ?? '1001';
  const login = o.login ?? 'anna';
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', { id: o.redemption ?? `ored-${n}`, user_id: '7', user_login: login, user_name: login, user_input: '', status: 'unfulfilled', broadcaster_user_id: channel, redeemed_at: '2026-12-20T10:00:00.123Z', reward: { id: l.rewardId, title: o.title ?? 'Pozione', cost: 100 } }, `omsg-${n}`, channel)!;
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
const setLink = (id: string, set: string) => db().run(`UPDATE community_reward_links SET ${set} WHERE id = ?`, [id]);
const audits = (e: StreamEvent) =>
  db().all<{ action: string; details: string }>("SELECT action, details FROM audit_log WHERE target = ? ORDER BY rowid", [`twitch:${keyOf(e).broadcasterId}:${redemptionId(e)}`]).map((a) => [a.action.replace('community.channel_reward_', ''), (JSON.parse(a.details) as { reason?: string }).reason ?? null]);
const denials = (e: StreamEvent) => srv.logs.text.split('\n').filter((x) => x.includes('nessuna modifica su Twitch') && x.includes(redemptionId(e))).map((x) => (JSON.parse(x) as { reason: string }).reason);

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
const HELD = { pending: 'FULFILLED', error: 'remote_not_sent' } as const;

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
  tw.wss.on('connection', (ws) => ws.send(JSON.stringify({ metadata: { message_id: `w${++tw.n}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 60 } } })));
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
  for (const a of auto().actions()) auto().setActionEnabled(a.id, false);
});
afterEach(async () => {
  for (const g of gates.splice(0)) g();
  await waitUntil(() => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE status = 'running'")!.n === 0, 9000);
});

describe('E7: primo invio dal wrapper legittimo', () => {
  it('consegna: un solo aggiornamento, FULFILLED, e nessun nuovo argomento', async () => {
    const l = active();
    const e = redeem(l);
    const r = await done(l.actionId);
    expect(r).toMatchObject(OK);
    expect(Object.keys(r.args).filter((k) => /channelReward|remote|firstSend/i.test(k)).sort()).toEqual(['channelRewardError', 'channelRewardItem', 'channelRewardQuantity', 'channelRewardStatus']);
    check(l, e, { remote: 'fulfilled', patches: 1 });
    expect(patches(e)[0]!.body).toEqual({ status: 'FULFILLED' });
    expect(audits(e)).toEqual([['intent_created', null], ['remote_confirmed', null]]);
    expect(denials(e)).toEqual([]);
  });

  it('rifiuto certo: un solo aggiornamento, CANCELED, e il motivo locale resta', async () => {
    const l = active(rejecting);
    const e = redeem(l);
    expect(await done(l.actionId)).toMatchObject({ status: 'done', args: { channelRewardStatus: 'rejected', channelRewardError: 'not_found', channelRewardQuantity: 0 } });
    check(l, e, { local: 'rejected', remote: 'canceled', error: 'not_found', patches: 1 });
    expect(patches(e)[0]!.body).toEqual({ status: 'CANCELED' });
  });

  it('opzioni spente: solo esito locale', async () => {
    for (const o of [{}, rejecting]) {
      const l = active({ autoFulfill: false, autoCancel: false, ...o });
      const e = redeem(l);
      await done(l.actionId);
      await again(l.actionId);
      check(l, e, o === rejecting ? { local: 'rejected', error: 'not_found' } : {});
      expect(audits(e)).toEqual([]);
    }
    expect(tw.log).toEqual([]);
  });

  it('nome, gruppo, coda e durata massima si possono cambiare', async () => {
    const l = active({}, { name: 'Il mio wrapper', group: 'altro', priority: 90, timeoutMs: 30_000 });
    const e = redeem(l);
    await done(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1 });
  });

  it('notifica ripetuta, stesso riscatto in un altro evento e Riesegui: una consegna e un aggiornamento', async () => {
    const l = active();
    const e = redeem(l);
    await done(l.actionId);
    redeem(l, { redemption: redemptionId(e) });
    expect((await done(l.actionId, 2)).args).toMatchObject({ channelRewardStatus: 'already_delivered', channelRewardQuantity: 1 });
    expect((await again(l.actionId)).args).toMatchObject({ channelRewardStatus: 'already_delivered' });
    check(l, e, { remote: 'fulfilled', patches: 1 });
    expect(audits(e).filter(([a]) => a === 'intent_created')).toHaveLength(1);
  });

  it('wrapper accodato da un’altra azione: conta l’azione eseguita, non chi l’ha chiesta', async () => {
    const l = link();
    wrapper(l);
    const e = redeem(l);
    await done(l.actionId);
    const caller = foreign(null, [{ id: 'c', type: 'core.run_action', enabled: true, params: { actionId: l.actionId, wait: false } }]);
    engine().enqueue(caller, {}, `requeue:${runs(l.actionId)[0]!.id}`, undefined, eventActor(e)!, { eventId: e.id, runId: `x${++seq}` });
    const second = await done(l.actionId, 2);
    expect(second.source).toMatch(/^action:/);
    expect(second.args).toMatchObject({ channelRewardStatus: 'already_delivered' });
    check(l, e, { remote: 'fulfilled', patches: 1 });
  });
});

describe('E7: percorsi senza autorità', () => {
  it('azione estranea con evento autentico: consegna invariata, autorità persa, intenzione aperta; il wrapper poi legge soltanto', async () => {
    const l = link();
    const a = foreign(l.rewardId);
    const e = redeem(l);
    expect(await done(a)).toMatchObject(OK);
    check(l, e, { pending: 'FULFILLED' });
    expect(denials(e)).toEqual(['foreign_action']);
    await again(a);
    check(l, e, { pending: 'FULFILLED' });
    expect(tw.log).toEqual([]);
    wrapper(l);
    redeem(l, { redemption: redemptionId(e) });
    expect((await done(l.actionId)).args).toMatchObject({ channelRewardStatus: 'already_delivered' });
    check(l, e, { pending: 'FULFILLED', remote: 'unfulfilled', reads: 1 });
  });

  it('azione estranea e wrapper avviati dallo stesso evento: l’ordine decide chi consegna, mai due consegne né due aggiornamenti', async () => {
    for (const first of ['estranea', 'wrapper']) {
      auto().saveQueue({ id: 'ordine', name: 'ordine', blocking: true, paused: false });
      const l = link();
      wrapper(l, { queueId: 'ordine', priority: first === 'wrapper' ? 90 : 10 });
      const a = foreign(l.rewardId, [delivery()], { queueId: 'ordine', priority: 50 });
      auto().saveQueue({ id: 'ordine', name: 'ordine', blocking: true, paused: true });
      const e = redeem(l);
      await waitUntil(() => runs(l.actionId).length === 1 && runs(a).length === 1, 5000);
      auto().saveQueue({ id: 'ordine', name: 'ordine', blocking: true, paused: false });
      engine().pump();
      const [w, x] = [await done(l.actionId), await done(a)];
      expect([w.args.channelRewardStatus, x.args.channelRewardStatus]).toEqual(first === 'wrapper' ? ['delivered', 'already_delivered'] : ['already_delivered', 'delivered']);
      check(l, e, first === 'wrapper' ? { remote: 'fulfilled', patches: 1 } : { pending: 'FULFILLED', remote: 'unfulfilled', reads: 1 });
    }
  });

  it('stesso nome, stesso contenuto e argomenti falsificati non bastano', async () => {
    const l = link();
    wrapper(l, { enabled: false });
    const w = auto().action(l.actionId)!;
    const a = foreign(l.rewardId, [{ id: 's', type: 'core.set_argument', enabled: true, params: { name: 'actionId', value: l.actionId } }, delivery()], { name: w.name, group: w.group });
    const e = redeem(l);
    await done(a);
    check(l, e, { pending: 'FULFILLED' });
    expect(denials(e)).toEqual(['foreign_action']);
  });

  it('wrapper eseguito in linea da un’altra azione: appartiene a quella esecuzione', async () => {
    // Wrapper intatto e acceso: la sua esecuzione resta in una coda in pausa, così la sola che lavora è quella estranea.
    auto().saveQueue({ id: 'attesa', name: 'attesa', blocking: true, paused: true });
    const l = active({}, { queueId: 'attesa' });
    const a = foreign(l.rewardId, [{ id: 'c', type: 'core.run_action', enabled: true, params: { actionId: l.actionId, wait: true } }]);
    const e = redeem(l);
    expect(await done(a)).toMatchObject(OK);
    check(l, e, { pending: 'FULFILLED' });
    expect(denials(e)).toEqual(['foreign_action']);
    expect(tw.log).toEqual([]);
    db().run("DELETE FROM automation_runs WHERE queue_id = 'attesa'");
  });

  const extra: SubActionNode = { id: 'x', type: 'core.log', enabled: true, params: { message: 'x' } };
  it.each<[string, Partial<ActionDef>, Partial<TriggerDef>]>([
    ['nodo aggiunto', { subActions: [delivery(), extra] }, {}],
    ['nodo aggiunto ma spento', { subActions: [delivery(), { ...extra, enabled: false }] }, {}],
    ['consegna ripetuta', { subActions: [delivery(), delivery({ id: 'due' })] }, {}],
    ['parametro aggiunto', { subActions: [delivery({ params: { a: 1 } })] }, {}],
    ['figli aggiunti', { subActions: [delivery({ children: [extra] })] }, {}],
    ['consegna dentro un gruppo', { subActions: [{ id: 'g', type: 'logic.group', enabled: true, params: {}, children: [delivery()] }] }, {}],
    ['nuovi tentativi', { maxAttempts: 2 }, {}],
    ['prosegue dopo un errore', { onError: 'continue' }, {}],
    ['scelta casuale', { random: true }, {}],
    ['rami paralleli', { concurrent: true }, {}],
    ['eseguita anche in pausa', { alwaysRun: true }, {}],
    ['trigger senza ricompensa', {}, { criteria: { platform: 'twitch' } }],
    ['trigger con un filtro in più', {}, { criteria: { platform: 'twitch', rewardTitle: 'Pozione' } }],
  ])('wrapper alterato: %s', async (_n, a, t) => {
    const l = link();
    wrapper(l, a, t);
    const e = redeem(l);
    expect((await done(l.actionId)).status).toBe('done');
    check(l, e, { pending: 'FULFILLED' });
    expect(new Set(denials(e))).toEqual(new Set(['wrapper_altered']));
    expect(tw.log).toEqual([]);
  });

  it('secondo trigger, trigger spento o wrapper generato oggi: nessun invio', async () => {
    const two = active();
    auto().saveTrigger({ ...buildWrapper(two).trigger, id: `t2-${two.actionId}`, type: 'event.follow', criteria: {} });
    const e = redeem(two);
    await done(two.actionId);
    check(two, e, { pending: 'FULFILLED' });
    expect(denials(e)).toEqual(['wrapper_altered']);
    // Il contenuto generato in produzione, acceso a mano, fallisce prima di consegnare.
    const l = link();
    wrapper(l, { subActions: buildWrapper(l).action.subActions });
    const f = redeem(l);
    expect((await done(l.actionId)).status).toBe('failed');
    check(l, f, { local: null });
    expect(tw.log).toEqual([]);
  });

  it('provenienza assente, di prova o di un altro canale: nulla si registra e nulla parte', async () => {
    const l = active();
    engine().enqueue(l.actionId, { rewardId: l.rewardId, redemptionId: 'finto', broadcasterId: '1001' }, 'manual:admin');
    expect((await done(l.actionId)).args).toMatchObject({ channelRewardStatus: 'unverified', channelRewardError: 'no_event' });
    const t = redeem(l, { test: true });
    expect((await done(l.actionId, 2)).args).toMatchObject({ channelRewardStatus: 'unverified', channelRewardError: 'test_event' });
    check(l, t, { local: null });
    const other = redeem(l, { channel: '2002' });
    expect((await done(l.actionId, 3)).args).toMatchObject({ channelRewardStatus: 'not_applicable', channelRewardError: 'no_link' });
    expect(row(other)).toBeNull();
    expect(db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${RED} WHERE link_id = ?`, [l.id])!.n).toBe(0);
    expect(tw.log).toEqual([]);
  });
});

describe('E8: una sola lettura, mai un aggiornamento', () => {
  /** Riscatto consegnato con l'intenzione ancora aperta dopo un esito incerto. */
  async function uncertain(applied: Status | null, o: Partial<NewLink> = {}) {
    const l = active(o);
    tw.onPatch = (q, _res, raw) => (applied && tw.status.set(q.query.id!, applied), raw.socket.destroy(), true);
    const e = redeem(l);
    const r = await done(l.actionId);
    tw.onPatch = null;
    return { l, e, r };
  }

  it('esito incerto: consegna e nodo restano riusciti; UNFULFILLED non autorizza un altro invio', async () => {
    const { l, e, r } = await uncertain(null);
    expect(r).toMatchObject(OK);
    check(l, e, { pending: 'FULFILLED', error: 'remote_network', patches: 1 });
    for (let i = 1; i <= 2; i++) {
      expect((await again(l.actionId)).args).toMatchObject({ channelRewardStatus: 'already_delivered', channelRewardError: '' });
      check(l, e, { pending: 'FULFILLED', remote: 'unfulfilled', error: 'remote_network', patches: 1, reads: i });
    }
    expect(audits(e).map(([a]) => a)).toEqual(['intent_created', 'remote_uncertain', 'remote_unfulfilled', 'remote_unfulfilled']);
  });

  it('stato voluto già presente: intenzione chiusa, e poi nessun’altra lettura', async () => {
    const { l, e } = await uncertain('FULFILLED');
    await again(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1, reads: 1 });
    await again(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1, reads: 1 });
  });

  it('stato finale opposto: registrato, nessuna correzione locale', async () => {
    const { l, e } = await uncertain('CANCELED');
    await again(l.actionId);
    check(l, e, { remote: 'canceled', error: 'remote_opposite', patches: 1, reads: 1 });
  });

  it('riscatto rifiutato con intenzione aperta: una lettura', async () => {
    const { l, e } = await uncertain('CANCELED', rejecting);
    expect((await again(l.actionId)).args).toMatchObject({ channelRewardStatus: 'rejected', channelRewardError: 'not_found' });
    check(l, e, { local: 'rejected', remote: 'canceled', error: 'not_found', patches: 1, reads: 1 });
  });

  it.each<[string, Hook]>([['404', (_q, res) => error(res, 404)], ['500', (_q, res) => error(res, 500)], ['altro riscatto', (q, res) => json(res, 200, { data: [{ broadcaster_id: '1001', id: 'altro', reward: { id: q.query.reward_id }, status: 'FULFILLED' }] })]])('lettura non conclusiva (%s): nulla si deduce', async (_n, hook) => {
    const { l, e } = await uncertain('FULFILLED');
    tw.onRead = hook;
    expect(await again(l.actionId)).toMatchObject({ status: 'done', args: { channelRewardStatus: 'already_delivered' } });
    check(l, e, { pending: 'FULFILLED', error: 'remote_network', patches: 1, reads: 1 });
  });

  it('un conflitto D-86 ferma gli aggiornamenti, non le letture; wrapper alterato o collegamento spento fermano anche queste', async () => {
    const { l, e } = await uncertain('FULFILLED');
    wrapper(l, { maxAttempts: 2 });
    await again(l.actionId);
    wrapper(l);
    setLink(l.id, 'enabled = 0');
    await again(l.actionId);
    setLink(l.id, 'enabled = 1');
    check(l, e, { pending: 'FULFILLED', error: 'remote_network', patches: 1 });
    expect(denials(e)).toEqual(['wrapper_altered', 'link_unavailable']);
    foreign(l.rewardId, [{ id: 'm', type: 'twitch.redemption_status', enabled: true, params: { status: 'CANCELED' } }]);
    await again(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1, reads: 1 });
  });

  it('spettatore bloccato dopo la consegna: esito nascosto e nessuna lettura', async () => {
    const { l, e } = await uncertain('FULFILLED');
    const before = srv.sf.ctx.chatPolicy;
    srv.sf.ctx.chatPolicy = { blocksCommands: () => true };
    try {
      expect((await again(l.actionId)).args).toMatchObject({ channelRewardStatus: 'not_applicable', channelRewardError: 'blocked' });
    } finally {
      if (before) srv.sf.ctx.chatPolicy = before;
      else delete srv.sf.ctx.chatPolicy;
    }
    check(l, e, { pending: 'FULFILLED', error: 'remote_network', patches: 1 });
  });
});

describe('D-86 per ogni elaborazione', () => {
  const manage = (rewardId: string) => foreign(rewardId, [{ id: 'm', type: 'twitch.redemption_status', enabled: true, params: { status: 'FULFILLED' } }], { queueId: 'ferma' });
  const script = (rewardId: string) => foreign(rewardId, [{ id: 'm', type: 'core.script', enabled: true, params: { code: '' } }], { queueId: 'ferma' });
  // Coda in pausa: l'automazione in conflitto esiste e resta in attesa, ma non aggiorna davvero il riscatto durante la prova.
  beforeEach(() => auto().saveQueue({ id: 'ferma', name: 'ferma', blocking: true, paused: true }));
  afterEach(() => void db().run("DELETE FROM automation_runs WHERE queue_id = 'ferma'"));

  it.each([['conflitto', manage, 'exclusivity_conflict'], ['incertezza', script, 'exclusivity_unknown']] as const)('%s già presente: consegna sì, nessuna richiesta', async (_n, add, reason) => {
    const l = active();
    add(l.rewardId);
    const e = redeem(l);
    expect(await done(l.actionId)).toMatchObject(OK);
    check(l, e, HELD);
    expect(audits(e)).toEqual([['intent_created', null], ['remote_withheld', reason]]);
    expect(tw.log).toEqual([]);
  });

  it('conflitto nato durante la verifica della gestibilità', async () => {
    const l = active();
    const g = gate('onRewards');
    const e = redeem(l);
    await g.reached();
    manage(l.rewardId);
    g.open();
    expect(await done(l.actionId)).toMatchObject(OK);
    check(l, e, HELD);
    expect(audits(e)[1]).toEqual(['remote_withheld', 'exclusivity_conflict']);
  });

  it('conflitto nato durante la verifica del token, subito prima dell’invio', async () => {
    const l = active();
    const g = gate('onValidate', 2);
    const e = redeem(l);
    await g.reached();
    expect(of(REWARDS, 'GET')).toHaveLength(1);
    manage(l.rewardId);
    g.open();
    await done(l.actionId);
    check(l, e, HELD);
    expect(audits(e)[1]).toEqual(['remote_withheld', 'exclusivity_conflict']);
  });

  it('conflitto nato prima del secondo invio dopo un 401', async () => {
    const l = active();
    tw.onPatch = (_q, res) => error(res, 401);
    const g = gate('onValidate', 3);
    const e = redeem(l);
    await g.reached();
    expect(patches(e)).toHaveLength(1);
    manage(l.rewardId);
    g.open();
    expect(await done(l.actionId)).toMatchObject(OK);
    check(l, e, { pending: 'FULFILLED', error: 'remote_unauthorized', patches: 1 });
  });

  it('401 senza altri impedimenti: un solo secondo invio, con il token rinnovato', async () => {
    const l = active();
    tw.onPatch = (_q, res) => patches().length === 1 && error(res, 401);
    const e = redeem(l);
    await done(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 2 });
  });

  it('ogni elaborazione usa il proprio evento: il conflitto per titolo riguarda un riscatto solo', async () => {
    const l = active();
    const id = foreign(null, [{ id: 'm', type: 'twitch.redemption_status', enabled: true, params: { status: 'FULFILLED' } }], { queueId: 'ferma' });
    auto().saveTrigger({ id: `t-${id}`, actionId: id, type: 'event.channel_points', enabled: true, criteria: { rewardTitle: 'Elisir' } });
    const g = gate('onRewards');
    const a = redeem(l, { title: 'Pozione' });
    await g.reached();
    const b = redeem(l, { title: 'Elisir', login: 'bruno' });
    await done(l.actionId);
    g.open();
    await done(l.actionId, 2);
    check(l, a, { remote: 'fulfilled', patches: 1 });
    check(l, b, HELD);
  });
});

describe('Concorrenza', () => {
  it('stesso riscatto in due esecuzioni insieme: una consegna, un aggiornamento, al massimo una lettura', async () => {
    const l = active();
    const g = gate('onPatch');
    const e = redeem(l);
    await g.reached();
    redeem(l, { redemption: redemptionId(e) });
    await waitUntil(() => runs(l.actionId).filter(ended).length === 1, 5000);
    // La seconda ha solo letto, mentre la prima è ancora in viaggio.
    check(l, e, { pending: 'FULFILLED', remote: 'unfulfilled', patches: 1, reads: 1 });
    g.open();
    await waitUntil(() => runs(l.actionId).every(ended), 5000);
    check(l, e, { remote: 'fulfilled', patches: 1, reads: 1 });
    expect(runs(l.actionId).map((r) => r.args.channelRewardStatus)).toEqual(['delivered', 'already_delivered']);
  });

  it('riscatti diversi insieme: ognuno il proprio stato, evento, collegamento e intenzione', async () => {
    const a = active();
    const b = active(rejecting);
    const c = active();
    const arrived = gate('onRewards', 3);
    const list = [a, b, c, a, b, c].map((l, i) => ({ l, e: redeem(l, { login: `u${i}` }) }));
    await arrived.reached();
    arrived.open();
    await Promise.all([a, b, c].map((l) => done(l.actionId, 2)));
    for (const { l, e } of list) check(l, e, l === b ? { local: 'rejected', remote: 'canceled', error: 'not_found', patches: 1 } : { remote: 'fulfilled', patches: 1 });
    expect(patches()).toHaveLength(6);
  });
});

describe('Errori remoti', () => {
  it.each<[string, Hook, Expected]>([
    ['400', (_q, res) => error(res, 400), { error: 'remote_invalid_request', patches: 1 }],
    ['403', (_q, res) => error(res, 403), { error: 'remote_forbidden', patches: 1 }],
    ['404', (_q, res) => error(res, 404), { pending: 'FULFILLED', remote: 'unfulfilled', error: 'remote_not_found', patches: 1, reads: 1 }],
    ['429', (_q, res) => error(res, 429), { pending: 'FULFILLED', error: 'remote_rate_limited', patches: 1 }],
    ['500', (_q, res) => error(res, 500), { pending: 'FULFILLED', error: 'remote_server_uncertain', patches: 1 }],
  ])('%s: esecuzione riuscita, consegna intatta, nessuna ripetizione', async (_n, hook, x) => {
    const l = active();
    tw.onPatch = hook;
    const e = redeem(l);
    expect(await done(l.actionId)).toMatchObject(OK);
    check(l, e, x);
    expect(runs(l.actionId)).toHaveLength(1);
  });

  it('registro o audit non scrivibili dopo la risposta: esito locale e nodo invariati, nessun altro invio', async () => {
    for (const [table, op] of [['audit_log', 'INSERT'], [RED, 'UPDATE']] as const) {
      const l = active();
      const g = gate('onPatch');
      const e = redeem(l);
      await g.reached();
      db().exec(`CREATE TEMP TRIGGER guasto BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'guasto di prova'); END`);
      try {
        g.open();
        expect(await done(l.actionId)).toMatchObject(OK);
      } finally {
        db().exec('DROP TRIGGER guasto');
      }
      check(l, e, table === RED ? { pending: 'FULFILLED', patches: 1 } : { remote: 'fulfilled', patches: 1 });
    }
  });
});

describe('Timeout e annullamento', () => {
  it('tempo scaduto prima dell’invio: nessun aggiornamento, consegna salva', async () => {
    const l = active({}, { timeoutMs: 1000 });
    const g = gate('onRewards');
    const e = redeem(l);
    await g.reached();
    const id = runs(l.actionId)[0]!.id;
    const ctl = (engine() as unknown as { controllers: Map<string, AbortController> }).controllers.get(id)!;
    await waitUntil(() => ctl.signal.aborted, 5000);
    g.open();
    await done(l.actionId);
    check(l, e, HELD);
    expect(denials(e)).toEqual(['run_aborted']);
    expect(runs(l.actionId)).toHaveLength(1);
  });

  it('tempo scaduto dopo l’invio: la risposta certa si registra lo stesso', async () => {
    const l = active({}, { timeoutMs: 1000 });
    const g = gate('onPatch');
    const e = redeem(l);
    await g.reached();
    const ctl = (engine() as unknown as { controllers: Map<string, AbortController> }).controllers.get(runs(l.actionId)[0]!.id)!;
    await waitUntil(() => ctl.signal.aborted, 5000);
    check(l, e, { pending: 'FULFILLED', patches: 1 });
    g.open();
    await done(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1 });
    expect(audits(e).at(-1)).toEqual(['remote_confirmed', null]);
  });

  it.each([
    ['durante la gestibilità', 'onRewards', 1],
    ['durante la verifica del token', 'onValidate', 2],
  ] as const)('annullamento %s: nessun aggiornamento', async (_n, on, nth) => {
    const l = active();
    const g = gate(on, nth);
    const e = redeem(l);
    await g.reached();
    expect(engine().cancel(runs(l.actionId)[0]!.id)).toBe(true);
    g.open();
    await done(l.actionId);
    check(l, e, HELD);
    expect(audits(e)[1]).toEqual(['remote_withheld', 'withheld']);
    expect(denials(e)).toEqual(['run_aborted']);
    // Rieseguire non restituisce l'autorità: una lettura e basta.
    await again(l.actionId);
    check(l, e, { ...HELD, remote: 'unfulfilled', reads: 1 });
  });

  it('annullamento prima del secondo invio dopo un 401: il primo resta l’unico', async () => {
    const l = active();
    tw.onPatch = (_q, res) => error(res, 401);
    const g = gate('onValidate', 3);
    const e = redeem(l);
    await g.reached();
    engine().cancel(runs(l.actionId)[0]!.id);
    g.open();
    await done(l.actionId);
    check(l, e, { pending: 'FULFILLED', error: 'remote_unauthorized', patches: 1 });
  });

  it('annullamento dopo l’invio: non si richiama, e la conferma tardiva non provoca altro', async () => {
    const l = active();
    const g = gate('onPatch');
    const e = redeem(l);
    await g.reached();
    engine().cancel(runs(l.actionId)[0]!.id);
    g.open();
    await done(l.actionId);
    check(l, e, { remote: 'fulfilled', patches: 1 });
    expect(audits(e).map(([a]) => a)).toEqual(['intent_created', 'remote_confirmed']);
  });

  it('annullata mentre è in coda: nulla è avvenuto', async () => {
    auto().saveQueue({ id: 'ferma', name: 'ferma', blocking: true, paused: true });
    const l = active({}, { queueId: 'ferma' });
    const e = redeem(l);
    await waitUntil(() => runs(l.actionId).length === 1, 5000);
    engine().cancel(runs(l.actionId)[0]!.id);
    expect((await done(l.actionId)).status).toBe('cancelled');
    check(l, e, { local: null });
  });
});

describe('Cambi durante le attese: nessuna nuova modifica', () => {
  const set = (sql: string) => (l: Link) => void setLink(l.id, sql);
  it.each<[string, (l: Link) => unknown, string | null, string]>([
    ['collegamento spento', set('enabled = 0'), null, 'link_unavailable'],
    ['collegamento archiviato', set('enabled = 0, archived_at = 1800000000000'), null, 'link_unavailable'],
    ['completamento automatico spento', set('auto_fulfill = 0'), null, 'option_disabled'],
    ['wrapper modificato', (l) => auto().saveAction({ ...auto().action(l.actionId)!, maxAttempts: 3 }), 'wrapper_altered', 'exclusivity_unknown'],
    ['wrapper spento', (l) => auto().setActionEnabled(l.actionId, false), 'wrapper_altered', 'exclusivity_unknown'],
    ['wrapper eliminato', (l) => auto().deleteAction(l.actionId), 'wrapper_altered', 'exclusivity_unknown'],
    ['trigger del wrapper modificato', (l) => auto().saveTrigger({ ...auto().triggers(l.actionId)[0]!, criteria: { platform: 'twitch', rewardId: l.rewardId, rewardTitle: 'Pozione' } }), 'wrapper_altered', 'withheld'],
  ])('%s', async (_n, change, denied, reason) => {
    for (const [on, nth] of [['onRewards', 1], ['onValidate', 2]] as const) {
      const l = active();
      const g = gate(on, nth);
      const e = redeem(l);
      await g.reached();
      change(l);
      g.open();
      expect(await done(l.actionId)).toMatchObject(OK);
      tw[on] = null;
      check(l, e, HELD);
      const [what, why] = audits(e)[1]!;
      expect(what).toBe('remote_withheld');
      expect([reason, 'withheld']).toContain(why);
      if (denied && why === 'withheld') expect(denials(e)).toEqual([denied]);
    }
  });

  it('annullamento automatico spento dopo un rifiuto', async () => {
    const l = active(rejecting);
    const g = gate('onRewards');
    const e = redeem(l);
    await g.reached();
    setLink(l.id, 'auto_cancel = 0');
    g.open();
    await done(l.actionId);
    check(l, e, { local: 'rejected', pending: 'CANCELED', error: 'not_found' });
  });

  it.each(['community', 'twitch'])('modulo «%s» disattivato, prima ancora del riavvio', async (id) => {
    for (const [on, nth] of [['onRewards', 1], ['onValidate', 2]] as const) {
      const l = active();
      const g = gate(on, nth);
      const e = redeem(l);
      await g.reached();
      srv.sf.ctx.modules.set(id, false);
      try {
        g.open();
        expect(await done(l.actionId)).toMatchObject(OK);
      } finally {
        srv.sf.ctx.modules.set(id, true);
      }
      tw[on] = null;
      check(l, e, HELD);
      expect(denials(e)).toEqual(['module_disabled']);
    }
  });

  it('nuova sessione OAuth dello stesso account, altro account, disconnessione', async () => {
    for (const [on, nth] of [['onRewards', 1], ['onValidate', 2]] as const) {
      for (const change of [() => connect('1001'), () => connect('2002'), async () => void connector().disconnect()]) {
        const l = active();
        const g = gate(on, nth);
        const e = redeem(l);
        await g.reached();
        await change();
        g.open();
        expect(await done(l.actionId)).toMatchObject(OK);
        tw[on] = null;
        check(l, e, HELD);
        await connect('1001');
        // Ricollegare lo stesso account permette di leggere, non di inviare.
        await again(l.actionId);
        check(l, e, { ...HELD, remote: 'unfulfilled', reads: 1 });
      }
    }
  }, 40_000);
});

describe('Arresto e riavvio', () => {
  const reopen = async (closing: Promise<void>) => {
    await closing;
    tw.log = [];
    await open();
  };

  it('arresto prima dell’invio: intenzione salvata, nessuna richiesta all’avvio, poi solo la lettura chiesta', async () => {
    const l = active();
    const g = gate('onRewards');
    const e = redeem(l);
    await g.reached();
    const closing = srv.close();
    await waitUntil(() => (connector() as unknown as { stopped: boolean }).stopped, 5000);
    g.open();
    await closing;
    expect(patches(e)).toEqual([]);
    await reopen(closing);
    check(l, e, HELD);
    expect(of(REWARDS, 'GET')).toEqual([]);
    await again(l.actionId);
    check(l, e, { ...HELD, remote: 'unfulfilled', reads: 1 });
  }, 30_000);

  it('risposta arrivata entro la finestra di arresto: registrata', async () => {
    const l = active();
    const g = gate('onPatch');
    const e = redeem(l);
    await g.reached();
    const closing = srv.close();
    await waitUntil(() => (connector() as unknown as { stopped: boolean }).stopped, 5000);
    g.open();
    await reopen(closing);
    check(l, e, { remote: 'fulfilled' });
    expect(runs(l.actionId)).toHaveLength(1);
  }, 30_000);

  it('esecuzione ancora in coda al riavvio: consegna una volta; parte prima di Twitch, quindi l’intenzione resta aperta', async () => {
    auto().saveQueue({ id: 'riavvio', name: 'riavvio', blocking: true, paused: true });
    const l = active({}, { queueId: 'riavvio' });
    const e = redeem(l);
    await waitUntil(() => runs(l.actionId).length === 1, 5000);
    db().run("UPDATE automation_queues SET paused = 0 WHERE id = 'riavvio'");
    await reopen(srv.close());
    expect(await done(l.actionId)).toMatchObject(OK);
    check(l, e, HELD);
    expect(audits(e)[1]).toEqual(['remote_withheld', 'manageability_unknown']);
  }, 30_000);

  it('risposta oltre la finestra: intenzione aperta, nessun nuovo invio; la lettura chiarisce', async () => {
    const l = active();
    const g = gate('onPatch');
    const e = redeem(l);
    await g.reached();
    await srv.close();
    g.open();
    await waitUntil(() => remote(redemptionId(e)) === 'FULFILLED', 5000);
    await reopen(Promise.resolve());
    check(l, e, { pending: 'FULFILLED' });
    expect(runs(l.actionId).map((r) => r.status)).toEqual(['interrupted']);
    await again(l.actionId);
    check(l, e, { remote: 'fulfilled', reads: 1 });
  }, 40_000);
});

describe('Nessuna attivazione', () => {
  it('le API continuano a rifiutarla e il wrapper generato resta quello provvisorio', async () => {
    const r = await call(srv.base, s, 'POST', '/api/v1/community/channel-rewards', { kind: 'inventory', rewardId: 'x', itemId: item(), quantity: 1, enabled: true });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const w = buildWrapper({ actionId: 'a', rewardId: 'r', rewardTitle: 't' });
    expect([w.action.enabled, w.trigger.enabled, w.action.subActions.map((n) => n.type)]).toEqual([false, false, ['core.fail']]);
  });
});
