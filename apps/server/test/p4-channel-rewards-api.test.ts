import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import type { ChannelRewardListResponse, ChannelRewardState, InventoryItem } from '@streamforge/shared';
import { registeredRoutes } from '../src/api/http.ts';
import { capabilityFor } from '../src/core/permissions.ts';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.1 — API interne dei collegamenti dei Channel Points. Server, autenticazione, ruoli e SQLite reali.
// Twitch è SIMULATO in locale (Device Code Flow, Helix, EventSub): nessun servizio reale è contattato.

const CR = '/api/v1/community/channel-rewards';
const PW = { admin: 'Amministratore-di-prova-1234', mod: 'Moderatore-di-prova-9876' };
const TOKENS = ['tok-segreto-1', 'ref-segreto-1'];

interface Reward { id: string; title: string; mine: boolean }
const tw = {
  http: null as unknown as Server,
  wss: null as unknown as WebSocketServer,
  sockets: [] as WebSocket[],
  requests: [] as { method: string; path: string }[],
  rewards: [] as Reward[],
  /** `all`: la lettura delle ricompense fallisce; `mine`: fallisce solo quella delle gestibili. */
  broken: null as 'all' | 'mine' | null,
};
const REWARDS: Reward[] = [{ id: 'rw-1', title: 'Pozione gratis', mine: true }, { id: 'rw-2', title: 'Suono', mine: false }, { id: 'rw-3', title: 'Effetto', mine: true }];

async function startTwitch(): Promise<number> {
  tw.http = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    tw.requests.push({ method: req.method!, path: url.pathname + url.search });
    const json = (code: number, o: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    req.resume();
    if (url.pathname === '/oauth2/device') return json(200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
    if (url.pathname === '/oauth2/token') return json(200, { access_token: TOKENS[0], refresh_token: TOKENS[1], scope: ['channel:manage:redemptions'] });
    if (url.pathname === '/oauth2/validate') return json(200, {});
    if (url.pathname === '/helix/users') return json(200, { data: [{ id: '1001', login: 'streamer', display_name: 'Streamer' }] });
    if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
    if (url.pathname === '/helix/channel_points/custom_rewards') {
      const only = url.searchParams.get('only_manageable_rewards') === 'true';
      if (tw.broken === 'all' || (tw.broken === 'mine' && only)) return json(500, { message: 'dettaglio-interno-di-twitch' });
      return json(200, { data: tw.rewards.filter((r) => !only || r.mine).map((r) => ({ id: r.id, title: r.title, cost: 100, is_enabled: true, is_paused: false, is_user_input_required: false })) });
    }
    return json(404, { message: 'not found' });
  });
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => {
    tw.sockets.push(ws);
    ws.send(JSON.stringify({ metadata: { message_id: 'w1', message_type: 'session_welcome' }, payload: { session: { id: 'sess1', keepalive_timeout_seconds: 600 } } }));
  });
  return (tw.http.address() as { port: number }).port;
}

let srv: TestServer;
let dir: string;
let owner: Session;
let adm: Session;
let mod: Session;
let item: InventoryItem;

const db = () => srv.sf.ctx.db;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- i corpi delle risposte si ispezionano in modo dinamico
const api = <T = any>(s: Session | null, method: string, path: string, body?: unknown, headers?: Record<string, string>) => call<T>(srv.base, s, method, path, body, headers);
const rows = (t: string) => JSON.stringify(db().all(`SELECT * FROM ${t} ORDER BY rowid`));
/** Tutto ciò che un collegamento potrebbe scrivere o che non deve cambiare. */
const TABLES = ['community_reward_links', 'automation_actions', 'automation_triggers', 'community_reward_redemptions', 'community_inventory', 'community_inventory_ops', 'automation_runs', 'points_ledger'];
const snap = () => TABLES.map(rows).join('\n');
const count = (t: string) => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
const inv = (o: Record<string, unknown> = {}) => ({ rewardId: 'rw-1', kind: 'inventory', itemId: item.id, quantity: 1, ...o });
const create = async (o: Record<string, unknown> = {}, s = adm): Promise<ChannelRewardState> => {
  const r = await api<ChannelRewardState>(s, 'POST', CR, inv(o));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
const mkAction = async (name: string, subActions: unknown[] = [], triggers: unknown[] = []): Promise<string> => {
  const r = await api<{ id: string }>(owner, 'POST', '/api/v1/automation/actions', { name, queueId: 'default', subActions, triggers });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body.id;
};

beforeAll(async () => {
  const port = await startTwitch();
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${port}/ws`;
  dir = tempDir('sf-p461-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  for (const m of ['community', 'soundboard', 'effects']) d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', [m, '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  owner = await login(srv.base);
  for (const [username, role, password] of [['cr-adm', 'admin', PW.admin], ['cr-mod', 'moderator', PW.mod]] as const) expect((await api(owner, 'POST', '/api/v1/auth/users', { username, role, password })).status).toBe(201);
  adm = await login(srv.base, 'cr-adm', PW.admin);
  mod = await login(srv.base, 'cr-mod', PW.mod);
  item = (await api<InventoryItem>(adm, 'PUT', '/api/v1/community/inventory-items/new', { name: 'Pozione' })).body;
  tw.rewards = REWARDS;
  await api(owner, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' });
  await api(owner, 'POST', '/api/v1/integrations/twitch/device');
  expect((await api(owner, 'POST', '/api/v1/integrations/twitch/device/poll')).body).toMatchObject({ status: 'authorized' });
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected' && tw.sockets.length > 0, 8000);
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
  tw.wss.close();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
// Ogni test parte senza collegamenti attivi e senza automazioni di altri test.
beforeEach(async () => {
  tw.rewards = REWARDS;
  tw.broken = null;
  for (const s of (await api<ChannelRewardListResponse>(adm, 'GET', CR)).body.links) await api(adm, 'DELETE', `${CR}/${s.link.id}`);
  db().run('DELETE FROM automation_actions');
});

describe('F — API e permessi', () => {
  const routes = (id: string): [string, string, () => unknown, string][] => [
    ['GET', CR, () => undefined, 'community:read'],
    ['GET', `${CR}/redemptions`, () => undefined, 'community:read'],
    ['POST', CR, () => inv({ rewardId: 'rw-3' }), 'community:write'],
    ['PATCH', `${CR}/${id}`, () => ({ quantity: 2 }), 'community:write'],
    ['DELETE', `${CR}/${id}`, () => undefined, 'community:write'],
  ];

  it('esistono solo le quattro rotte di configurazione, le tre di stato e la lettura del registro, con i permessi previsti', async () => {
    const reg = registeredRoutes(srv.sf.app).filter((r) => r.url.includes('channel-rewards') && r.method !== 'HEAD');
    expect(reg.map((r) => `${r.method} ${r.url} ${capabilityFor(r.method, r.url)}`).sort()).toEqual([
      `DELETE ${CR}/:id community:write`, `GET ${CR} community:read`, `GET ${CR}/redemptions community:read`, `PATCH ${CR}/:id community:write`, `POST ${CR} community:write`,
      // Step 4.6.2d: attivare, disattivare e riparare sono richieste a parte.
      `POST ${CR}/:id/activate community:write`, `POST ${CR}/:id/deactivate community:write`, `POST ${CR}/:id/repair community:write`,
    ]);
    const { link } = await create();
    for (const [m, p] of [['POST', '/redemptions'], ['GET', `/${link.id}/pending`], ['POST', `/${link.id}/redemptions/r/process`], ['POST', `/${link.id}/redemptions/r/status`]] as const) {
      expect((await api(owner, m, `${CR}${p}`, m === 'POST' ? {} : undefined)).status, p).toBe(404);
    }
  });

  it('senza sessione 401; il moderatore legge ma non scrive; nessuna scrittura rifiutata lascia tracce', async () => {
    const { link } = await create();
    const before = snap();
    for (const [m, p, b, cap] of routes(link.id)) {
      expect((await api(null, m, p, b())).status, `${m} ${p}`).toBe(401);
      expect((await api(mod, m, p, b())).status, `${m} ${p}`).toBe(cap === 'community:read' ? 200 : 403);
    }
    expect(snap()).toBe(before);
  });

  it('amministratore e proprietario: creano, modificano e archiviano; ogni scrittura è nell’audit', async () => {
    for (const s of [adm, owner]) {
      const c = await create({}, s);
      expect((await api(s, 'PATCH', `${CR}/${c.link.id}`, { quantity: 4 })).body).toMatchObject({ link: { quantity: 4, enabled: false }, activation: 'not_available' });
      expect((await api(s, 'DELETE', `${CR}/${c.link.id}`)).body).toMatchObject({ id: c.link.id, alreadyArchived: false });
      expect((await api(s, 'DELETE', `${CR}/${c.link.id}`)).body).toMatchObject({ alreadyArchived: true });
      expect(db().all<{ action: string }>('SELECT action FROM audit_log WHERE target = ? ORDER BY rowid', [c.link.id]).map((r) => r.action)).toEqual(['community.channel_reward_created', 'community.channel_reward_updated', 'community.channel_reward_archived']);
      expect((await api(s, 'PATCH', `${CR}/${c.link.id}`, { quantity: 1 }))).toMatchObject({ status: 409, body: { error: 'archived' } });
    }
  });

  it('token CSRF errato o origine estranea: 403 su ogni scrittura', async () => {
    const { link } = await create();
    const before = snap();
    for (const [m, p, b, cap] of routes(link.id)) {
      if (cap === 'community:read') continue;
      expect((await api({ ...adm, csrf: 'sbagliato' }, m, p, b())).status, `csrf ${m}`).toBe(403);
      expect((await api(adm, m, p, b(), { origin: 'https://altrove.example' })).status, `origine ${m}`).toBe(403);
    }
    expect(snap()).toBe(before);
  });

  it('corpi non validi, proprietà sconosciute e campi del server: 400 senza scritture', async () => {
    const { link } = await create();
    const before = snap();
    const bad = [
      null, [], 'x', {}, inv({ rewardId: 5 }), inv({ rewardId: 'a b' }), inv({ kind: 'points' }), inv({ quantity: '1' }), inv({ quantity: 1.5 }), inv({ quantity: 0 }), inv({ itemId: '../x' }), inv({ itemId: null }),
      inv({ expiresInSec: 0 }), inv({ expiresInSec: '60' }), inv({ autoFulfill: 1 }), inv({ enabled: 'false' }), inv({ boh: 1 }), inv({ manageable: true }), inv({ rewardTitle: 'finto' }), inv({ broadcasterId: '9' }), inv({ actionId: 'x' }),
      inv({ id: 'x' }), inv({ activeSince: 1 }), inv({ platform: 'youtube' }),
    ];
    for (const b of bad) expect((await api(adm, 'POST', CR, b)).status, JSON.stringify(b)).toBe(400);
    for (const b of [{}, { confirmCoexistence: true }, { rewardId: 'rw-2' }, { kind: 'action' }, { archivedAt: null }, { actionId: 'x' }, { activeSince: 1 }, { quantity: '2' }, { itemId: null }]) {
      expect((await api(adm, 'PATCH', `${CR}/${link.id}`, b)).status, JSON.stringify(b)).toBe(400);
    }
    expect((await api(adm, 'PATCH', `${CR}/a%20b`, { quantity: 1 })).status).toBe(400);
    expect((await api(adm, 'PATCH', `${CR}/nessuno`, { quantity: 1 })).status).toBe(404);
    expect((await api(adm, 'DELETE', `${CR}/nessuno`)).status).toBe(404);
    expect(snap()).toBe(before);
  });

  it('attivazione: rifiutata in modo esplicito in creazione e in modifica; `enabled: false` è ammesso', async () => {
    expect(await api(adm, 'POST', CR, inv({ enabled: true }))).toMatchObject({ status: 409, body: { error: 'activation_unavailable' } });
    const { link } = await create({ enabled: false });
    expect(await api(adm, 'PATCH', `${CR}/${link.id}`, { enabled: true, quantity: 9 })).toMatchObject({ status: 409, body: { error: 'activation_unavailable' } });
    expect(db().all('SELECT enabled, active_since, quantity FROM community_reward_links WHERE id = ?', [link.id])).toEqual([{ enabled: 0, active_since: null, quantity: 1 }]);
  });

  it('duplicato 409; l’elenco distingue attivi e archiviati', async () => {
    const { link } = await create();
    expect(await api(adm, 'POST', CR, inv())).toMatchObject({ status: 409, body: { error: 'duplicate' } });
    await api(adm, 'DELETE', `${CR}/${link.id}`);
    expect((await api<ChannelRewardListResponse>(mod, 'GET', CR)).body).toEqual({ links: [], max: 100 });
    expect((await api<ChannelRewardListResponse>(mod, 'GET', `${CR}?includeArchived=true`)).body.links.find((s) => s.link.id === link.id)).toMatchObject({ configuration: 'archived' });
    expect((await api(mod, 'GET', `${CR}?boh=1`)).status).toBe(400);
  });

  it('gestibilità: solo il sì di Twitch è una conferma; una lettura fallita è «unknown» e non espone dettagli', async () => {
    expect((await create()).manageability).toBe('manageable');
    expect((await create({ rewardId: 'rw-2' })).manageability).toBe('unknown');
    const get = async () => (await api<ChannelRewardListResponse>(adm, 'GET', CR)).body.links.map((s) => [s.link.rewardId, s.reward, s.manageability]);
    tw.broken = 'mine';
    expect(await get()).toEqual([['rw-1', 'available', 'unknown'], ['rw-2', 'available', 'unknown']]);
    tw.broken = 'all';
    expect(await get()).toEqual([['rw-1', 'unknown', 'unknown'], ['rw-2', 'unknown', 'unknown']]);
    const r = await api(adm, 'POST', CR, inv({ rewardId: 'rw-3' }));
    expect(r).toMatchObject({ status: 503, body: { error: 'reward_unverifiable' } });
    const out = JSON.stringify([r.body, (await api(adm, 'GET', CR)).body]) + srv.logs.text;
    expect(JSON.stringify(r.body)).not.toContain('dettaglio-interno');
    for (const t of TOKENS) expect(out).not.toContain(t);
    tw.broken = null;
    tw.rewards = [];
    expect(await get()).toEqual([['rw-1', 'unavailable', 'unknown'], ['rw-2', 'unavailable', 'unknown']]);
  });
});

describe('G — compatibilità e assenza di effetti', () => {
  it('i collegamenti creati da Effetti e Soundboard sono rilevati e restano identici', async () => {
    const sound = (await api(owner, 'GET', '/api/v1/soundboard')).body.sounds[0].soundId as string;
    const effect = (await api(owner, 'GET', '/api/v1/effects')).body.effects[0].id as string;
    const sb = (await api(owner, 'POST', '/api/v1/soundboard/rewards', { soundId: sound, rewardId: 'rw-1', manageRedemption: true })).body.actionId as string;
    const fx = (await api(owner, 'POST', '/api/v1/effects/bindings', { kind: 'reward', name: 'Boom', rewardTitle: 'Effetto', effectId: effect, manageRedemption: true })).body.actionId as string;
    const plain = (await api(owner, 'POST', '/api/v1/soundboard/rewards', { soundId: sound, rewardId: 'rw-2' })).body.actionId as string;
    const theirs = () => JSON.stringify([sb, fx, plain].map((id) => [db().all('SELECT * FROM automation_actions WHERE id = ?', [id]), db().all('SELECT * FROM automation_triggers WHERE action_id = ?', [id])]));
    const before = theirs();
    for (const [rewardId, by] of [['rw-1', sb], ['rw-3', fx]] as const) {
      expect(await api(adm, 'POST', CR, inv({ rewardId }))).toMatchObject({ status: 409, body: { error: 'coexistence_confirmation_required' } });
      const s = await create({ rewardId, confirmCoexistence: true });
      expect(s.conflicts).toMatchObject({ status: 'conflict' });
      expect(s.conflicts.findings).toContainEqual(expect.objectContaining({ code: 'manages_redemption', actionId: by }));
    }
    // Un suono senza gestione del riscatto convive senza conferma.
    expect((await create({ rewardId: 'rw-2' })).conflicts.status).toBe('coexisting');
    expect(theirs()).toBe(before);
  });

  it('riscatto EventSub: il bonus esistente e le automazioni dell’utente funzionano; i collegamenti non producono nulla', async () => {
    const chosen = await mkAction('Scelta', [{ id: 'x', type: 'points.add', enabled: true, params: { user: '%userName%', amount: '1000' } }]);
    const mine = await mkAction('Mia', [{ id: 'y', type: 'core.log', enabled: true, params: { message: 'ok' } }], [{ type: 'event.channel_points', criteria: { rewardId: 'rw-1' } }]);
    const a = await create({ rewardId: 'rw-1', autoFulfill: true, autoCancel: true });
    const b = await api<ChannelRewardState>(adm, 'POST', CR, { rewardId: 'rw-2', kind: 'action', targetActionId: chosen });
    expect(b.status).toBe(201);
    const settings = (await api(owner, 'GET', '/api/v1/community')).body.settings;
    expect((await api(owner, 'PUT', '/api/v1/community/settings', { ...settings, earning: { ...settings.earning, enabled: true, bonuses: { ...settings.earning.bonuses, channelPoints: 7 } } })).status).toBe(200);
    const runs = count('automation_runs');
    const inventory = ['community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_redemptions'].map(rows).join();
    tw.requests.length = 0;

    for (const [id, reward] of [['red-1', 'rw-1'], ['red-2', 'rw-2']] as const) {
      for (const ws of tw.sockets) {
        ws.send(JSON.stringify({ metadata: { message_id: `ev-${id}`, message_type: 'notification', subscription_type: 'channel.channel_points_custom_reward_redemption.add' }, payload: { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, event: { id, user_id: '9', user_login: 'ada', user_name: 'Ada', user_input: '', status: 'unfulfilled', reward: { id: reward, title: 'x', cost: 100 } } } }));
      }
    }
    const points = () => db().get<{ points: number }>("SELECT points FROM automation_points WHERE user = 'twitch:ada'")?.points ?? 0;
    await waitUntil(() => points() === 14 && count('automation_runs') === runs + 1 && db().get('SELECT 1 FROM automation_runs WHERE status IN (\'queued\', \'running\')') === undefined, 8000);
    await new Promise((r) => setTimeout(r, 300));

    // Solo il bonus Loyalty già esistente (7 × 2) e l'azione dell'utente.
    expect(points()).toBe(14);
    expect(db().all<{ action_id: string }>('SELECT action_id FROM automation_runs ORDER BY rowid').slice(runs).map((r) => r.action_id)).toEqual([mine]);
    expect(count('community_reward_redemptions')).toBe(0);
    expect(['community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_redemptions'].map(rows).join()).toBe(inventory);
    expect(tw.requests.filter((r) => r.path.includes('/redemptions') || r.method !== 'GET')).toEqual([]);
    expect(a.link.enabled || b.body.link.enabled).toBe(false);
  });

  it('collegamento attivato solo nel database di prova: consegna dalla notifica reale, accanto a bonus, Effetti e Soundboard, senza chiamate a Twitch', async () => {
    const sound = (await api(owner, 'GET', '/api/v1/soundboard')).body.sounds[0].soundId as string;
    const effect = (await api(owner, 'GET', '/api/v1/effects')).body.effects[0].id as string;
    const sb = (await api(owner, 'POST', '/api/v1/soundboard/rewards', { soundId: sound, rewardId: 'rw-1' })).body.actionId as string;
    const fx = (await api(owner, 'POST', '/api/v1/effects/bindings', { kind: 'reward', name: 'Boom', rewardTitle: 'Pozione gratis', effectId: effect })).body.actionId as string;
    const { link } = await create({ rewardId: 'rw-1', quantity: 2, autoFulfill: false, confirmCoexistence: true });
    const mine = await mkAction('Consegna', [{ id: 'd', type: 'community.channel_reward', enabled: true, params: {} }], [{ type: 'event.channel_points', criteria: { rewardId: 'rw-1' } }]);
    const settings = (await api(owner, 'GET', '/api/v1/community')).body.settings;
    await api(owner, 'PUT', '/api/v1/community/settings', { ...settings, earning: { ...settings.earning, enabled: true, bonuses: { ...settings.earning.bonuses, channelPoints: 7 } } });
    db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [Date.UTC(2026, 0, 1), link.id]);
    tw.requests.length = 0;
    // Due messaggi diversi per lo stesso riscatto.
    for (const m of ['a', 'b'])
      for (const ws of tw.sockets) ws.send(JSON.stringify({ metadata: { message_id: `ev-consegna-${m}`, message_type: 'notification', subscription_type: 'channel.channel_points_custom_reward_redemption.add' }, payload: { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, event: { id: 'red-consegna', broadcaster_user_id: '1001', user_id: '12', user_login: 'eva', user_name: 'Eva', user_input: '', status: 'unfulfilled', redeemed_at: '2026-12-20T10:00:00.5Z', reward: { id: 'rw-1', title: 'Pozione gratis', cost: 100 } } } }));
    const done = (a: string) => db().all<{ args: string }>("SELECT args FROM automation_runs WHERE action_id = ? AND status NOT IN ('queued', 'running') ORDER BY rowid", [a]);
    const points = () => db().get<{ points: number }>("SELECT points FROM automation_points WHERE user = 'twitch:eva'")?.points ?? 0;
    await waitUntil(() => [mine, sb, fx].every((a) => done(a).length === 2) && points() === 14, 8000);
    expect(done(mine).map((r) => (JSON.parse(r.args) as Record<string, unknown>).channelRewardStatus)).toEqual(['delivered', 'already_delivered']);
    const r = await api(mod, 'GET', `${CR}/redemptions?linkId=${link.id}`);
    expect(r.body).toMatchObject({ redemptions: [{ redemptionId: 'red-consegna', user: 'twitch:eva', status: 'delivered', redeemedAt: Date.UTC(2026, 11, 20, 10, 0, 0, 500), applied: { itemId: item.id, quantity: 2 } }], nextBefore: null });
    expect(db().get("SELECT SUM(quantity) AS q FROM community_inventory WHERE user = 'twitch:eva'")).toEqual({ q: 2 });
    expect(db().all('SELECT 1 FROM automation_runs WHERE action_id = ?', [link.actionId])).toEqual([]);
    expect(tw.requests).toEqual([]);
  });

  it('wrapper acceso e avviato a mano: l’esecuzione fallisce, senza consegne né avvio dell’azione scelta', async () => {
    const chosen = await mkAction('Scelta', [{ id: 'x', type: 'core.log', enabled: true, params: { message: 'non deve partire' } }]);
    const s = (await api<ChannelRewardState>(adm, 'POST', CR, { rewardId: 'rw-1', kind: 'action', targetActionId: chosen })).body;
    db().run('UPDATE automation_actions SET enabled = 1 WHERE id = ?', [s.link.actionId]);
    const ops = rows('community_inventory_ops');
    srv.sf.modules.automation.engine.enqueue(s.link.actionId, {}, 'test');
    await waitUntil(() => db().get("SELECT 1 FROM automation_runs WHERE action_id = ? AND status NOT IN ('queued', 'running')", [s.link.actionId]) !== undefined, 5000);
    expect(db().all<{ status: string; error: string }>('SELECT status, error FROM automation_runs WHERE action_id = ?', [s.link.actionId])).toMatchObject([{ status: 'failed', error: expect.stringContaining('non è ancora disponibile') as string }]);
    expect(db().all('SELECT 1 FROM automation_runs WHERE action_id = ?', [chosen])).toEqual([]);
    expect(rows('community_inventory_ops')).toBe(ops);
  });
});
