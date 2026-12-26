import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { ActionDef, StreamEvent, SubActionNode } from '@streamforge/shared';
import { AuditLog } from '../src/core/audit.ts';
import { Database, type Params } from '../src/core/db/database.ts';
import { createLogger } from '../src/core/logger.ts';
import { finalizeRestore, type RestoreIdentity } from '../src/core/restore-safety.ts';
import { type TwitchConnector, mapNotification } from '../src/integrations/twitch/connector.ts';
import { eventActor } from '../src/modules/automation/engine.ts';
import { resolveProvenance } from '../src/modules/automation/provenance.ts';
import { ChannelRewardDelivery, FirstSend } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardRemote, type RemotePorts } from '../src/modules/community/channel-rewards-remote.ts';
import { holdChannelRewards } from '../src/modules/community/channel-rewards-restore.ts';
import { ChannelRewardsStore, type NewLink } from '../src/modules/community/channel-rewards-store.ts';
import { buildWrapper } from '../src/modules/community/channel-rewards.ts';
import { InventoryService } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { CommunityStore } from '../src/modules/community/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4d — consegna dei Channel Rewards, primo invio (E7) e rilettura (E8) rispettano le sospensioni dopo un ripristino (D-93).
// Server, motore, bus, Community, inventario, connettore e SQLite (file temporaneo) sono reali; Twitch è un server locale SIMULATO che
// registra ogni richiesta. Dati sintetici. L'assenza di effetti si prova confrontando le tabelle intere e le richieste arrivate a Twitch.
// Nel prodotto una sospensione nasce solo prima dell'avvio dei moduli: farla comparire durante un'attesa serve a provare i confini.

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
    return json(res, 200, { data: links().links().filter((l) => l.broadcasterId === q.query.broadcaster_id).slice(-50).map((l) => ({ id: l.rewardId, broadcaster_id: l.broadcasterId, title: 'x', cost: 1 })) });
  }
  if (url.pathname !== REDEMPTIONS) return error(res, 404);
  if (await (q.method === 'GET' ? tw.onRead : tw.onPatch)?.(q, res, raw)) return;
  if (q.method === 'PATCH') {
    if (remote(q.query.id!) !== 'UNFULFILLED') return error(res, 404);
    tw.status.set(q.query.id!, q.body!.status!);
  }
  return json(res, 200, { data: [{ broadcaster_id: q.query.broadcaster_id, id: q.query.id, reward: { id: q.query.reward_id }, status: remote(q.query.id!) }] });
}
const of = (path: string, method: string) => tw.log.filter((r) => r.path === path && r.method === method);
const patches = () => of(REDEMPTIONS, 'PATCH').map((r) => [r.query.id, r.body!.status]);
const reads = () => of(REDEMPTIONS, 'GET').map((r) => r.query.id);

let srv: TestServer;
let s: Session;
let dir: string;
let seq = 0;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const engine = () => srv.sf.modules.automation.engine;
const auto = () => engine().store;
const links = () => new ChannelRewardsStore(db());
const connector = () => srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
/** Un servizio reale per ogni avvio, con gli stessi componenti del modulo: serve a leggerne gli esiti. Il wrapper usa quello del modulo. */
let delivery: ChannelRewardDelivery;
const newDelivery = () => {
  const c = new CommunityStore(db());
  const inv = new InventoryService(new InventoryStore(db()), { now: Date.now, blocked: () => false, knownUser: () => true, ensureProfile: (u, name, at) => void c.touch(u, name, at) });
  return new ChannelRewardDelivery(links(), inv, { now: Date.now, event: (id) => bus().getEvent(id), blocked: () => false, report: () => undefined });
};
const SINCE = Date.UTC(2026, 0, 1);
const QUEUE = 'parallela';
const idOf = (e: StreamEvent) => String(e.data.redemptionId);
const keyOf = (id: string) => ({ platform: 'twitch' as const, broadcasterId: '1001', redemptionId: id });
const item = () => new InventoryStore(db()).createItem({ name: `Oggetto ${++seq}s`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
const node = (type: string, params: Record<string, unknown> = {}, id = 'channel-reward'): SubActionNode => ({ id, type, enabled: true, params });
type Link = ReturnType<ReturnType<typeof links>['insertLink']>;

/** Collegamento attivo, senza wrapper: nessuna API lo permette, si accende solo nel database di prova. */
function link(o: Partial<NewLink> = {}): Link {
  const n = ++seq;
  const l = links().insertLink({ id: `hl${n}`, actionId: `hw${n}`, broadcasterId: '1001', rewardId: `hr-${n}`, rewardTitle: 'Pozione', kind: 'inventory', itemId: item(), quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: true, autoCancel: true, createdAt: SINCE, ...o });
  enable(l);
  return l;
}
const enable = (l: Link) => db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [SINCE, l.id]);
/** Collegamento attivo con il suo wrapper operativo. */
function active(o: Partial<NewLink> = {}): Link {
  const l = link(o);
  const w = buildWrapper(l);
  auto().saveAction({ ...w.action, enabled: true, queueId: QUEUE, subActions: [node('community.channel_reward')] });
  auto().saveTrigger({ ...w.trigger, id: `t-${l.actionId}`, enabled: true });
  return l;
}
/** Azione dell'utente avviata dalla stessa ricompensa. */
function foreign(rewardId: string, subActions: SubActionNode[], o: Partial<ActionDef> = {}): string {
  const id = `ha${++seq}`;
  auto().saveAction({ ...buildWrapper({ actionId: id, rewardId, rewardTitle: 'x' }).action, name: id, enabled: true, queueId: QUEUE, subActions, ...o });
  auto().saveTrigger({ id: `t-${id}`, actionId: id, type: 'event.channel_points', enabled: true, criteria: { rewardId } });
  return id;
}
/** Riscatto passato dalla traduzione reale del connettore, poi pubblicato sul bus. */
function redeem(l: Pick<Link, 'rewardId'>, o: { redemption?: string; login?: string } = {}): StreamEvent {
  const n = ++seq;
  const user = o.login ?? 'anna';
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', { id: o.redemption ?? `hred-${n}`, user_id: '7', user_login: user, user_name: user, user_input: '', status: 'unfulfilled', broadcaster_user_id: '1001', redeemed_at: '2026-12-20T10:00:00.123Z', reward: { id: l.rewardId, title: 'Pozione', cost: 100 } }, `hmsg-${n}`, '1001')!;
  return bus().publish({ ...ev, platform: 'twitch' }).event;
}
/** Consegna dal servizio reale, senza Automation. */
const deliver = (e: StreamEvent) => {
  const saved = bus().getEvent(e.id);
  return delivery.deliver(resolveProvenance({ eventId: e.id, runId: `event:${e.id}` }, saved ? eventActor(saved) : null, (id) => bus().getEvent(id), eventActor));
};
const remote_ = (o: Partial<RemotePorts> = {}) => new ChannelRewardRemote(links(), delivery, { now: Date.now, redemptions: (b) => connector().redemptions(b), exclusivity: () => 'clear', warn: (w, e) => { throw new Error(w, { cause: e }); }, ...o });
interface Run { id: string; status: string; error: string | null; args: Record<string, unknown> }
const runs = (a: string): Run[] => db().all<Omit<Run, 'args'> & { args: string }>('SELECT id, status, error, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]).map((r) => ({ ...r, args: JSON.parse(r.args) as Record<string, unknown> }));
async function done(a: string, n = 1): Promise<Run> {
  await waitUntil(() => runs(a).length === n && runs(a).every((r) => r.status !== 'queued' && r.status !== 'running'), 10_000);
  return runs(a).at(-1)!;
}
/** Riesegui, come dalla Dashboard. */
async function again(a: string): Promise<Run> {
  const n = runs(a).length;
  expect(engine().requeue(runs(a)[0]!.id)).toBeTruthy();
  return done(a, n + 1);
}
const row = (e: StreamEvent) => links().redemption(keyOf(idOf(e)));
const force = (e: StreamEvent, set: string) => db().run(`UPDATE community_reward_redemptions SET ${set} WHERE redemption_id = ?`, [idOf(e)]);
const audits = (e: StreamEvent) => db().all<{ action: string; details: string }>('SELECT action, details FROM audit_log WHERE target = ? ORDER BY rowid', [`twitch:1001:${idOf(e)}`]).map((a) => [a.action.replace('community.channel_reward_', ''), (JSON.parse(a.details) as { reason?: string }).reason ?? null]);
const balance = (l: Link, user = 'anna') => db().get<{ n: number }>('SELECT COALESCE(SUM(quantity), 0) AS n FROM community_inventory WHERE item_id = ? AND user = ?', [l.itemId!, `twitch:${user}`])!.n;

const insert = (d: Database, table: string, r: Record<string, unknown>) => d.run(`INSERT INTO ${table} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, Object.values(r) as never);
function hold(kind: 'link' | 'redemption' | 'run' | 'delivery', ref: string, released = false) {
  const id = `m${++seq}`;
  db().run('INSERT INTO restore_finalizations VALUES (?, 3, ?, ?, ?, 0, 0)', [id, id, 'x', 'x']);
  insert(db(), 'restore_holds', { id: `h${id}`, restore_id: id, kind, ref, reason: 'received', previous: '{}', held_at: 'x', released_at: released ? 'y' : null, released_by: released ? 'admin' : null });
}
const holdRed = (e: StreamEvent, released = false) => hold('redemption', `twitch:1001:${idOf(e)}`, released);
const holdLink = (l: Link, released = false) => hold('link', l.id, released);
/** Solo nel database di prova: il prodotto non ha ancora un rilascio. */
const releaseAll = () => db().run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE released_at IS NULL");
const hide = () => db().exec('ALTER TABLE restore_holds RENAME TO altrove');
const show = () => db().exec('ALTER TABLE altrove RENAME TO restore_holds');
const table = (t: string) => db().all(`SELECT * FROM ${t}`);
/** Tutto ciò che una sospensione non deve cambiare, sospensioni comprese. */
const state = () => ['community_reward_links', 'community_reward_redemptions', 'community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'restore_holds'].map(table);
const auditCount = () => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'community.channel_reward%'")!.n;
const HELD = { status: 'not_applicable', error: 'restore_hold' } as const;
const HELD_RUN = { status: 'done', error: null, args: { channelRewardStatus: 'not_applicable', channelRewardError: 'restore_hold', channelRewardItem: '', channelRewardQuantity: 0 } };
const OK_RUN = { status: 'done', error: null, args: { channelRewardStatus: 'delivered', channelRewardError: '', channelRewardQuantity: 1 } };
const UNREADABLE = 'Consegna Channel Points: impossibile verificare le sospensioni dopo un ripristino (no such table';
type By = 'link' | 'redemption' | 'both';
const apply = (by: By, l: Link, e: StreamEvent) => {
  if (by !== 'redemption') holdLink(l);
  if (by !== 'link') holdRed(e);
};
const BY: By[] = ['link', 'redemption', 'both'];

async function connect(account = '1001') {
  tw.account = account;
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
  await connector().startDeviceFlow();
  expect((await connector().pollDeviceFlow()).status).toBe('authorized');
  await srv.sf.ctx.integrations.restart('twitch');
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
}
const openServer = async () => {
  srv = await startServer({ dataDir: dir });
  delivery = newDelivery();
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
  dir = tempDir('sf-crw-holds-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  delivery = newDelivery();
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
  releaseAll();
  Object.assign(tw, { onValidate: null, onRewards: null, onRead: null, onPatch: null, log: [] });
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
  for (const a of auto().actions()) auto().setActionEnabled(a.id, false);
});
afterEach(() => void vi.restoreAllMocks());

describe('Consegna', () => {
  it('riscatto nuovo: sospeso il collegamento, il riscatto o entrambi, nulla si acquisisce; il wrapper si conclude senza effetti', async () => {
    for (const by of BY) {
      const l = active();
      const id = `nuovo-${by}`;
      if (by !== 'redemption') holdLink(l);
      if (by !== 'link') hold('redemption', `twitch:1001:${id}`);
      const before = [state(), auditCount()];
      const e = redeem(l, { redemption: id });
      expect(await done(l.actionId), by).toMatchObject(HELD_RUN);
      expect(deliver(e), by).toEqual({ outcome: HELD, firstSend: null });
      expect([state(), auditCount()], by).toEqual(before);
    }
    expect(tw.log).toEqual([]);
  });

  it('ogni stato registrato, con ogni intenzione e stato remoto: riga, saldi, movimenti, audit e sospensioni non cambiano, nessuna richiesta', async () => {
    let n = 0;
    for (const local of ['received', 'delivered', 'rejected', 'started'] as const) {
      const l = link(local === 'rejected' ? { itemId: 'inesistente' } : {});
      for (const pending of ['NULL', "'FULFILLED'", "'CANCELED'"]) {
        for (const seen of ['unknown', 'unfulfilled', 'fulfilled', 'canceled']) {
          for (const by of BY) {
            const e = redeem(l);
            if (local === 'delivered' || local === 'rejected') expect(deliver(e).outcome.status).toBe(local);
            else links().acquire({ linkId: l.id, redemptionId: idOf(e), user: 'twitch:anna', redeemedAt: Date.parse('2026-12-20T10:00:00.123Z'), at: 1 });
            force(e, `local_status = '${local}', remote_pending = ${pending}, remote_status = '${seen}', remote_observed_at = ${seen === 'unknown' ? 'NULL' : 5}`);
            apply(by, l, e);
            const before = [state(), auditCount()];
            const at = `${local} ${pending} ${seen} ${by}`;
            expect(deliver(e), at).toEqual({ outcome: HELD, firstSend: null });
            const r = await remote_().reconcile(keyOf(idOf(e)));
            expect([r.status, r.code], at).toEqual(pending === 'NULL' ? ['no_intent', null] : ['withheld', 'restore_hold']);
            expect([state(), auditCount()], at).toEqual(before);
            releaseAll();
            n++;
          }
        }
      }
    }
    expect(n).toBe(144);
    expect(tw.log).toEqual([]);
  }, 30_000);

  it('dati incoerenti: sospesi non si annota e non si corregge nulla; rilasciati si segnala il conflitto come prima', () => {
    const l = link();
    const lost = redeem(l);
    deliver(lost);
    force(lost, "op_id = 'altra', remote_pending = NULL");
    const known = redeem(l); // consegna riconoscibile dall'inventario, riga ancora in attesa
    deliver(known);
    force(known, "local_status = 'received', op_id = NULL, remote_pending = NULL");
    const broken = redeem(l);
    deliver(broken);
    force(broken, "local_status = 'received', op_id = NULL, applied = '{}', remote_pending = NULL");
    for (const e of [lost, known, broken]) holdRed(e);
    const before = state();
    for (const e of [lost, known, broken]) expect(deliver(e).outcome).toEqual(HELD);
    expect(state()).toEqual(before);
    releaseAll();
    expect(deliver(lost).outcome).toEqual({ status: 'conflict', error: 'operation_mismatch' });
    expect(deliver(known).outcome.status).toBe('already_delivered');
    expect(deliver(broken).outcome).toEqual({ status: 'conflict', error: 'snapshot_invalid' });
    expect(balance(l)).toBe(3);
  });

  it('G5: consegna precedente dimostrabile ma sospesa, mai `already_delivered`; un nodo che dipende dall’esito non parte', async () => {
    const l = active();
    const user = foreign(l.rewardId, [node('community.channel_reward'), { ...node('logic.if', { left: '%channelRewardItem%', op: 'ne', right: '' }, 'se'), children: [node('core.set_argument', { name: 'effetto', value: 'sì' }, 'effetto')] }]);
    const e = redeem(l);
    await done(l.actionId);
    await done(user);
    expect((await again(user)).args).toMatchObject({ channelRewardStatus: 'already_delivered', effetto: 'sì' });
    holdRed(e);
    tw.log = [];
    const before = [state(), auditCount()];
    redeem(l, { redemption: idOf(e) }); // nuova notifica: Riesegui ripartirebbe dagli argomenti salvati
    const r = await done(user, 3);
    expect(r).toMatchObject(HELD_RUN);
    expect(r.args.effetto).toBeUndefined();
    expect(await done(l.actionId, 2)).toMatchObject(HELD_RUN);
    expect([state(), auditCount()]).toEqual(before);
    expect(tw.log).toEqual([]);
    expect(balance(l)).toBe(1);
  });

  it('rilasciate, doppie e miste: conta almeno una attiva; altri tipi e altre identità non bloccano', () => {
    const l = link();
    const free = redeem(l);
    holdRed(free, true);
    holdLink(l, true);
    hold('link', 'altro-collegamento');
    hold('redemption', `twitch:1002:${idOf(free)}`);
    hold('redemption', `twitch:1001:${idOf(free)}x`);
    hold('redemption', l.id);
    hold('link', `twitch:1001:${idOf(free)}`);
    hold('run', `twitch:1001:${idOf(free)}`);
    hold('delivery', l.id);
    expect(deliver(free).outcome.status).toBe('delivered');
    const twice = redeem(l);
    holdRed(twice, true);
    holdRed(twice);
    holdRed(twice);
    expect(deliver(twice).outcome).toEqual(HELD);
    db().run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE id = (SELECT id FROM restore_holds WHERE ref = ? AND released_at IS NULL LIMIT 1)", [`twitch:1001:${idOf(twice)}`]);
    expect(deliver(twice).outcome).toEqual(HELD);
    releaseAll();
    expect(deliver(twice).outcome.status).toBe('delivered');
    expect(balance(l)).toBe(2);
  });

  it('riaccendere il collegamento non equivale a rilasciarlo; la sospensione segue il collegamento del riscatto, non la ricompensa', () => {
    const l = link();
    const old = redeem(l);
    links().acquire({ linkId: l.id, redemptionId: idOf(old), user: 'twitch:anna', redeemedAt: Date.parse('2026-12-20T10:00:00.123Z'), at: 1 });
    holdLink(l);
    db().run('UPDATE community_reward_links SET enabled = 0, active_since = NULL WHERE id = ?', [l.id]);
    expect(deliver(old).outcome).toEqual(HELD);
    enable(l);
    expect(deliver(old).outcome).toEqual(HELD);
    expect(deliver(redeem(l)).outcome).toEqual(HELD);
    links().archiveLink(l.id, 2);
    const fresh = link({ rewardId: l.rewardId, itemId: l.itemId! });
    expect(deliver(old).outcome).toEqual(HELD);
    expect(deliver(redeem(fresh)).outcome.status).toBe('delivered');
    expect(balance(l)).toBe(1);
  });

  it('G4: collegamento sospeso, un’altra azione aggiorna con CP9 un riscatto libero della stessa ricompensa', async () => {
    const l = active();
    holdLink(l);
    const a = foreign(l.rewardId, [node('twitch.redemption_status', { status: 'FULFILLED' }, 'cp9')]);
    const e = redeem(l);
    expect((await done(a)).status).toBe('done');
    expect(await done(l.actionId)).toMatchObject(HELD_RUN);
    expect(patches()).toEqual([[idOf(e), 'FULFILLED']]);
    expect([row(e), balance(l)]).toEqual([null, 0]);
  });

  it('sospeso non è un errore del nodo: nessun tentativo consumato, i nodi successivi proseguono come per ogni esito negativo', async () => {
    const l = link();
    holdLink(l);
    const a = foreign(l.rewardId, [node('community.channel_reward'), node('core.set_argument', { name: 'dopo', value: 'sì' }, 'dopo')], { maxAttempts: 3, retryDelayMs: 100 });
    redeem(l);
    expect(await done(a)).toMatchObject({ ...HELD_RUN, args: { ...HELD_RUN.args, dopo: 'sì' } });
    expect(runs(a)).toHaveLength(1);
  });

  it('errore SQL vero: motivo diverso dalla sospensione, nulla resta scritto; tornata leggibile la tabella si riprende', () => {
    const l = link();
    const delivered = redeem(l);
    deliver(delivered);
    const next = redeem(l);
    const names = ['community_reward_redemptions', 'community_inventory', 'community_inventory_ops', 'community_inventory_moves'];
    const before = names.map(table);
    hide();
    try {
      expect(() => deliver(next)).toThrow(UNREADABLE);
      expect(() => deliver(delivered)).toThrow(UNREADABLE);
      expect(names.map(table)).toEqual(before);
      expect(db().health.depth).toBe(0);
    } finally {
      show();
    }
    expect(deliver(next).outcome.status).toBe('delivered');
    expect(balance(l)).toBe(2);
  });

  it('errore SQL nel motore: due tentativi previsti, due fallimenti; con «continua» il resto dell’azione prosegue senza consegna', async () => {
    const l = link();
    const original = Database.prototype.get;
    vi.spyOn(db(), 'get').mockImplementation(function (this: Database, sql: string, p?: Params) {
      // Solo la lettura del servizio di consegna: motore e bus devono poter partire.
      if (sql.includes('restore_holds') && Array.isArray(p) && (p[0] === 'redemption' || p[0] === 'link')) throw new Error('lettura non riuscita (prova)');
      return original.call(this, sql, p);
    });
    const stop = foreign(l.rewardId, [node('community.channel_reward')], { maxAttempts: 2, retryDelayMs: 100 });
    const go = foreign(l.rewardId, [node('community.channel_reward'), node('core.set_argument', { name: 'dopo', value: 'sì' }, 'dopo')], { onError: 'continue' });
    const e = redeem(l);
    await done(stop, 2);
    for (const r of runs(stop)) expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining('impossibile verificare le sospensioni') as string, args: { channelRewardStatus: '' } });
    expect((await done(go)).args).toMatchObject({ channelRewardStatus: '', channelRewardItem: '', dopo: 'sì' });
    expect([row(e), balance(l)]).toEqual([null, 0]);
    expect(tw.log).toEqual([]);
  });

  it('database occupato durante il controllo: esito temporaneo come prima, nessuna scrittura', () => {
    const l = link();
    const e = redeem(l);
    const original = Database.prototype.get;
    const spy = vi.spyOn(db(), 'get').mockImplementation(function (this: Database, sql: string, p?: Params) {
      if (sql.includes('restore_holds')) throw Object.assign(new Error('database is locked'), { errcode: 5 });
      return original.call(this, sql, p);
    });
    let result: unknown;
    expect(() => (result = deliver(e))).not.toThrow();
    expect(result).toEqual({ outcome: { status: 'temporary', error: 'database_busy' }, firstSend: null });
    spy.mockRestore();
    expect(row(e)).toBeNull();
    expect(deliver(e).outcome.status).toBe('delivered');
  });

  it('identità diversa o provenienza non valida restano rifiuti propri, anche con una sospensione', () => {
    const l = link();
    const e = redeem(l);
    deliver(e);
    holdRed(e);
    expect(deliver(redeem(l, { redemption: idOf(e), login: 'bruno' })).outcome).toEqual({ status: 'conflict', error: 'redemption_mismatch' });
    expect(delivery.fromEvent({ id: 'inesistente' })).toEqual({ status: 'unverified', error: 'unverified' });
    expect(balance(l, 'bruno')).toBe(0);
  });
});

describe('Primo invio (E7)', () => {
  /** Consegna libera, con la sua autorizzazione, prima che compaia una sospensione. */
  const started = () => {
    const l = link();
    const e = redeem(l);
    const { firstSend } = deliver(e);
    expect(FirstSend.is(firstSend)).toBe(true);
    return { l, e, token: firstSend! };
  };
  const WITHHELD = { status: 'withheld', code: 'restore_hold', intent: 'open', persisted: true, audited: true };

  it('sospeso prima dell’invio: nessuna richiesta, riga invariata, autorizzazione consumata', async () => {
    for (const by of BY) {
      const { l, e, token } = started();
      apply(by, l, e);
      const before = state();
      expect(await remote_().firstSend(token), by).toEqual(WITHHELD);
      expect(await remote_().firstSend(token), by).toMatchObject({ status: 'no_authority' });
      expect(state(), by).toEqual(before);
      expect(audits(e), by).toEqual([['intent_created', null], ['remote_withheld', 'restore_hold']]);
      releaseAll();
      expect(await remote_().firstSend(token), by).toMatchObject({ status: 'no_authority' });
    }
    expect(tw.log).toEqual([]);
  });

  it('sospeso durante la verifica della ricompensa o del token: l’aggiornamento non parte', async () => {
    for (const on of ['onRewards', 'onValidate'] as const) {
      for (const by of BY) {
        const { l, e, token } = started();
        let validations = 0;
        // Con `onValidate` conta la verifica dell'ultimo tratto, subito prima dell'invio.
        tw[on] = () => {
          if (on === 'onRewards' || ++validations === 2) apply(by, l, e);
        };
        expect(await remote_().firstSend(token), `${on} ${by}`).toEqual(WITHHELD);
        expect(row(e)).toMatchObject({ localStatus: 'delivered', remotePending: 'FULFILLED', remoteStatus: 'unknown', errorCode: null });
        tw[on] = null;
      }
    }
    expect(of(REWARDS, 'GET')).toHaveLength(6);
    expect(patches()).toEqual([]);
  });

  it('401 sul primo invio e sospensione nel frattempo: nessun secondo invio', async () => {
    const { e, token } = started();
    tw.onPatch = (_q, res) => (holdRed(e), error(res, 401));
    expect(await remote_().firstSend(token)).toMatchObject({ status: 'refused', code: 'unauthorized', intent: 'open' });
    expect(patches()).toEqual([[idOf(e), 'FULFILLED']]);
    expect(row(e)).toMatchObject({ remotePending: 'FULFILLED', remoteStatus: 'unknown' });
  });

  it('richiesta già partita: la risposta ricevuta si registra, la sospensione non cambia', async () => {
    const { e, token } = started();
    tw.onPatch = () => void holdRed(e);
    expect(await remote_().firstSend(token)).toMatchObject({ status: 'confirmed', intent: 'closed', persisted: true });
    expect(row(e)).toMatchObject({ remoteStatus: 'fulfilled', remotePending: null });
    expect(table('restore_holds').filter((h) => (h as { ref: string }).ref === `twitch:1001:${idOf(e)}`)).toMatchObject([{ released_at: null }]);
  });

  it('404 e sospensione nel frattempo, o illeggibile: si registra il rifiuto, senza la rilettura; libero, la rilettura resta', async () => {
    const held = started();
    tw.onPatch = (_q, res) => (holdRed(held.e), error(res, 404));
    expect(await remote_().firstSend(held.token)).toMatchObject({ status: 'refused', code: 'not_found', intent: 'open' });
    expect(reads()).toEqual([]);
    expect(row(held.e)).toMatchObject({ remotePending: 'FULFILLED', remoteStatus: 'unknown', errorCode: 'remote_not_found' });
    const unknown = started();
    tw.onPatch = (_q, res) => (hide(), error(res, 404));
    try {
      expect(await remote_().firstSend(unknown.token)).toMatchObject({ status: 'refused', code: 'not_found', intent: 'open' });
    } finally {
      show();
    }
    expect(reads()).toEqual([]);
    const free = started();
    tw.onPatch = (_q, res) => error(res, 404);
    await remote_().firstSend(free.token);
    expect(reads()).toEqual([idOf(free.e)]);
  });

  it('sospensioni illeggibili: nessun invio, motivo diverso, l’intenzione resta aperta', async () => {
    const { e, token } = started();
    hide();
    try {
      expect(await remote_().firstSend(token)).toMatchObject({ status: 'withheld', code: 'check_failed', intent: 'open' });
    } finally {
      show();
    }
    expect(tw.log).toEqual([]);
    expect(row(e)).toMatchObject({ remotePending: 'FULFILLED', remoteStatus: 'unknown' });
  });

  it('dal wrapper, libero con altri sospesi: una consegna e un aggiornamento; D-86 e account restano controlli propri', async () => {
    const l = active();
    hold('link', 'altro');
    hold('redemption', 'twitch:1001:altro');
    const e = redeem(l);
    expect(await done(l.actionId)).toMatchObject(OK_RUN);
    expect(patches()).toEqual([[idOf(e), 'FULFILLED']]);
    expect([row(e)!.remoteStatus, balance(l)]).toEqual(['fulfilled', 1]);
    const c = started();
    expect(await remote_({ exclusivity: () => 'conflict' }).firstSend(c.token)).toMatchObject({ code: 'exclusivity_conflict' });
    const o = started();
    expect(await remote_({ redemptions: () => null }).firstSend(o.token)).toMatchObject({ code: 'connector_unavailable' });
    expect(patches()).toHaveLength(1);
  });
});

describe('Rilettura (E8)', () => {
  const pending = async () => {
    const l = active({ autoFulfill: true });
    tw.onPatch = (_q, res) => error(res, 500);
    const e = redeem(l);
    expect(await done(l.actionId)).toMatchObject(OK_RUN);
    expect(row(e)!.remotePending).toBe('FULFILLED');
    Object.assign(tw, { onPatch: null, log: [] });
    return { l, e };
  };

  it('sospeso: Riesegui e servizio non leggono e non chiudono l’intenzione; rilasciato, una sola lettura', async () => {
    for (const by of BY) {
      const { l, e } = await pending();
      apply(by, l, e);
      const before = [state(), auditCount()];
      expect(await again(l.actionId), by).toMatchObject(HELD_RUN);
      expect(await remote_().reconcile(keyOf(idOf(e))), by).toEqual({ status: 'withheld', code: 'restore_hold', intent: 'open', persisted: true, audited: true });
      expect([state(), auditCount()], by).toEqual(before);
      expect(tw.log, by).toEqual([]);
      releaseAll();
      expect((await again(l.actionId)).args, by).toMatchObject({ channelRewardStatus: 'already_delivered' });
      expect([reads(), patches()], by).toEqual([[idOf(e)], []]);
    }
  });

  it('sospensioni illeggibili: nessuna lettura, stato e intenzione invariati', async () => {
    const { e } = await pending();
    const before = table('community_reward_redemptions');
    hide();
    try {
      expect(await remote_().reconcile(keyOf(idOf(e)))).toMatchObject({ status: 'unread', code: 'check_failed', intent: 'open' });
    } finally {
      show();
    }
    expect(table('community_reward_redemptions')).toEqual(before);
    expect(tw.log).toEqual([]);
  });
});

describe('Concorrenza, riavvio e percorso intero', () => {
  it('molti riscatti insieme e notifiche ripetute: solo i liberi si consegnano e si aggiornano, una volta', async () => {
    const l = active();
    const ids = Array.from({ length: 16 }, (_, i) => `insieme-${i}`);
    for (const [i, id] of ids.entries()) if (i % 2) hold('redemption', `twitch:1001:${id}`);
    for (const id of [...ids, ...ids]) redeem(l, { redemption: id });
    await done(l.actionId, 32);
    const free = ids.filter((_, i) => i % 2 === 0);
    expect(balance(l)).toBe(8);
    expect(patches().map(([id]) => id).sort()).toEqual([...free].sort());
    for (const [i, id] of ids.entries()) expect(links().redemption(keyOf(id))?.localStatus ?? null, id).toBe(i % 2 ? null : 'delivered');
  }, 20_000);

  it('finalizzazione vera e due avvii: ciò che è sospeso resta fermo anche a collegamento riacceso, il lavoro legittimo prosegue', async () => {
    const l = active();
    const open = redeem(l, { redemption: 'intero-aperto' });
    await done(l.actionId);
    db().run('DELETE FROM community_reward_redemptions WHERE redemption_id = ?', [idOf(open)]);
    db().run("DELETE FROM automation_runs WHERE action_id = ?", [l.actionId]);
    links().acquire({ linkId: l.id, redemptionId: 'intero-ricevuto', user: 'twitch:anna', redeemedAt: Date.parse('2026-12-20T10:00:00.123Z'), at: 1 });
    tw.onPatch = (_q, res) => error(res, 500);
    const intent = redeem(l, { redemption: 'intero-intenzione' });
    await done(l.actionId);
    expect(row(intent)).toMatchObject({ localStatus: 'delivered', remotePending: 'FULFILLED' });
    const had = balance(l);
    await srv.close();
    const d = new Database(join(dir, 'streamforge.db'));
    try {
      const tmp = join(dir, 'finalizzazione');
      mkdirSync(join(tmp, 'restore'), { recursive: true });
      writeFileSync(join(tmp, 'restore', 'finalize.json'), '{}');
      finalizeRestore(d, tmp, { restoreId: 'intero', stagedAt: '2026-01-02', backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', migrations: 1, binding: 'b-intero' } as RestoreIdentity, {
        log: createLogger({ level: 'silent' }), audit: new AuditLog(d), revokeSessions: () => 0, revokeBridgeDevices: () => 0, hold: (id, at) => holdChannelRewards(d, id, at),
      });
      expect(d.all<{ ref: string }>("SELECT ref FROM restore_holds WHERE restore_id = 'intero'").map((h) => h.ref)).toEqual(expect.arrayContaining([l.id, 'twitch:1001:intero-ricevuto', 'twitch:1001:intero-intenzione']));
    } finally {
      d.close();
    }
    for (const boot of [1, 2]) {
      await openServer();
      enable(l); // riaccenderlo non lo rilascia
      Object.assign(tw, { onPatch: null, log: [] });
      const before = [state(), auditCount()];
      expect(await again(l.actionId), `avvio ${boot}`).toMatchObject(HELD_RUN);
      const n = runs(l.actionId).length;
      redeem(l, { redemption: 'intero-ricevuto' });
      redeem(l, { redemption: 'intero-intenzione' });
      redeem(l);
      await done(l.actionId, n + 3);
      for (const r of runs(l.actionId).slice(-3)) expect(r, `avvio ${boot}`).toMatchObject(HELD_RUN);
      expect([state(), auditCount()], `avvio ${boot}`).toEqual(before);
      expect([patches(), reads(), balance(l)], `avvio ${boot}`).toEqual([[], [], had]);
      const ok = active();
      const e = redeem(ok);
      expect(await done(ok.actionId), `avvio ${boot}`).toMatchObject(OK_RUN);
      expect([patches(), balance(ok), row(e)!.remoteStatus], `avvio ${boot}`).toEqual([[[idOf(e), 'FULFILLED']], 1, 'fulfilled']);
      if (boot === 1) await srv.close();
    }
  }, 40_000);
});
