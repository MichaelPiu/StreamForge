import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Fase 4 — Step 4.1: verifica di partenza della loyalty sui percorsi reali esistenti.
// Solo test: nessuna funzionalità nuova. Criteri dell'inventario § 2.4:
//  1. riscatti paralleli sullo stesso stock e saldo → nessun saldo negativo né doppia spesa;
//  2. lo stesso evento consegnato due volte accredita una sola volta.
// Le richieste HTTP passano da Fastify inject; gli eventi delle piattaforme sono pubblicati
// sull'Event Bus come farebbe l'adattatore (nessuna API esterna).

let srv: TestServer;
let s: Session;
let dir: string;

async function boot(): Promise<void> {
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}

/** Richiesta autenticata tramite Fastify inject (sessione della dashboard). */
async function inject<T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
}

const db = () => srv.sf.ctx.db;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledgerRows = (where: string, p: (string | number)[] = []) => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM points_ledger WHERE ${where}`, p)!.n;
const activeRedemptions = (itemId: string) => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM community_redemptions WHERE item_id = ? AND status IN ('pending','fulfilled')", [itemId])!.n;

/** Invarianti controllate dopo ogni scenario. */
async function invariants(): Promise<void> {
  // verify() del registro, tramite l'API.
  const stats = await inject<{ verify: { ok: boolean; mismatches: unknown[] } }>('GET', '/api/v1/community/stats');
  expect(stats.status).toBe(200);
  expect(stats.body.verify).toMatchObject({ ok: true, mismatches: [] });
  // Nessun saldo materializzato negativo.
  expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_points WHERE points < 0')!.n).toBe(0);
  // SUM(delta) = saldo materializzato, per ogni utente (controllo indipendente da verify()).
  const diff = db().all<{ user: string }>(
    `SELECT p.user FROM automation_points p
       LEFT JOIN (SELECT user, SUM(delta) AS s FROM points_ledger WHERE currency = 'points' GROUP BY user) l ON l.user = p.user
      WHERE COALESCE(l.s, 0) <> p.points`,
  );
  expect(diff).toEqual([]);
  // Nessun saldo intermedio negativo registrato.
  expect(ledgerRows("currency = 'points' AND balance_after < 0")).toBe(0);
  // Ogni riscatto con costo ha esattamente un addebito; ogni rimborso esattamente un accredito.
  expect(db().all("SELECT r.id FROM community_redemptions r WHERE r.cost > 0 AND (r.ledger_id IS NULL OR NOT EXISTS (SELECT 1 FROM points_ledger l WHERE l.id = r.ledger_id AND l.delta = -r.cost))")).toEqual([]);
  expect(db().all("SELECT r.id FROM community_redemptions r WHERE r.cost > 0 AND r.status = 'refunded' AND (SELECT COUNT(*) FROM points_ledger l WHERE l.idem_key = 'refund:' || r.id) <> 1")).toEqual([]);
  // Le scorte non sono mai superate.
  expect(db().all("SELECT i.id FROM community_shop_items i WHERE json_extract(i.def, '$.stock') IS NOT NULL AND (SELECT COUNT(*) FROM community_redemptions r WHERE r.item_id = i.id AND r.status IN ('pending','fulfilled')) > json_extract(i.def, '$.stock')")).toEqual([]);
}

async function settings(patch: unknown): Promise<void> {
  expect((await inject('PUT', '/api/v1/community/settings', patch)).status).toBe(200);
}
async function item(body: Record<string, unknown>): Promise<string> {
  const r = await inject<{ id: string }>('PUT', '/api/v1/community/items/new', body);
  expect(r.status).toBe(200);
  return r.body.id;
}
async function give(user: string, delta: number): Promise<void> {
  expect((await inject('POST', '/api/v1/automation/points', { user, delta, reason: 'saldo di prova' })).status).toBe(200);
}
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { queueId: 'default', ...body });
  expect(r.status).toBe(201);
  return r.body.id;
}
const buyNode = (item: string) => ({ id: 'n1', type: 'community.buy', enabled: true, params: { user: '%userLogin%', item } });
const finished = (actionId: string) => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ? AND status NOT IN ('queued','running')", [actionId])!.n;
const failedRuns = (actionId: string) => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ? AND status = 'failed'", [actionId])!.n;

let seq = 0;
const publish = (type: string, login: string, o: { sourceId?: string; message?: string; data?: Record<string, unknown> } = {}) =>
  srv.sf.ctx.bus.publish({ platform: 'twitch', type, sourceId: o.sourceId ?? `p4-${type}-${++seq}`, user: { id: login, login, displayName: login }, message: o.message ?? null, data: o.data ?? {} });
const pendingDeliveries = () => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM event_deliveries WHERE status IN ('pending','processing')")!.n;

beforeAll(async () => {
  dir = tempDir('sf-p4-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  await boot();
  // Gli scenari di acquisto non devono essere alterati dai punti guadagnati in chat.
  await settings({ earning: { enabled: false } });
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('riscatti paralleli via HTTP (Fastify inject → azione → community.buy)', () => {
  it('stesso saldo: 30 esecuzioni concorrenti, saldo 55 e costo 10 → esattamente 5 acquisti', async () => {
    const it1 = await item({ name: 'Saldo condiviso', cost: 10 });
    await give('twitch:anna', 55);
    const a = await action({ name: 'compra saldo', subActions: [buyNode(it1)] });
    const res = await Promise.all(Array.from({ length: 30 }, () => inject('POST', `/api/v1/automation/actions/${a}/run`, { args: { userLogin: 'anna', user: 'anna' } })));
    expect(res.every((r) => r.status === 202)).toBe(true);
    await waitUntil(() => finished(a) === 30, 10_000);
    expect(failedRuns(a)).toBe(0);
    expect(activeRedemptions(it1)).toBe(5);
    expect(balance('twitch:anna')).toBe(5);
    expect(ledgerRows("user = 'twitch:anna' AND kind = 'spend'")).toBe(5);
    await invariants();
  });

  it('stesso stock: 12 utenti con saldo, stock 4 → esattamente 4 riscatti e 4 addebiti', async () => {
    const it2 = await item({ name: 'Stock HTTP', cost: 5, stock: 4 });
    const users = Array.from({ length: 12 }, (_, i) => `h${i}`);
    for (const u of users) await give(`twitch:${u}`, 20);
    const a = await action({ name: 'compra stock', subActions: [buyNode(it2)] });
    await Promise.all(users.map((u) => inject('POST', `/api/v1/automation/actions/${a}/run`, { args: { userLogin: u, user: u } })));
    await waitUntil(() => finished(a) === users.length, 10_000);
    expect(activeRedemptions(it2)).toBe(4);
    const charged = users.filter((u) => balance(`twitch:${u}`) === 15);
    expect(charged).toHaveLength(4);
    expect(users.filter((u) => balance(`twitch:${u}`) === 20)).toHaveLength(8);
    await invariants();
  });

  it('API esterna (Bearer, scope actions:run): esecuzioni concorrenti sullo stesso saldo', async () => {
    const it3 = await item({ name: 'Saldo API', cost: 10 });
    await give('twitch:ext', 35);
    const a = await action({ name: 'compra api', subActions: [buyNode(it3)] });
    const key = await inject<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'p4-baseline', scopes: ['actions:run'] });
    expect(key.status).toBe(201);
    const res = await Promise.all(
      Array.from({ length: 10 }, () =>
        srv.sf.app.inject({ method: 'POST', url: `/api/ext/v1/actions/${a}/run`, headers: { authorization: `Bearer ${key.body.key}` }, payload: { args: { userLogin: 'ext', user: 'ext' } } }),
      ),
    );
    const accepted = res.filter((r) => r.statusCode === 202).length;
    expect(accepted).toBe(10);
    await waitUntil(() => finished(a) === accepted, 10_000);
    expect(activeRedemptions(it3)).toBe(3);
    expect(balance('twitch:ext')).toBe(5);
    await invariants();
  });

  it('rimborso concorrente dalla dashboard: 10 richieste parallele → un solo accredito', async () => {
    const it4 = await item({ name: 'Da rimborsare', cost: 25 });
    await give('twitch:rimb', 25);
    const a = await action({ name: 'compra rimborso', subActions: [buyNode(it4)] });
    await inject('POST', `/api/v1/automation/actions/${a}/run`, { args: { userLogin: 'rimb', user: 'rimb' } });
    await waitUntil(() => finished(a) === 1, 5000);
    const red = db().get<{ id: string }>('SELECT id FROM community_redemptions WHERE item_id = ?', [it4])!;
    expect(balance('twitch:rimb')).toBe(0);
    const res = await Promise.all(Array.from({ length: 10 }, () => inject('POST', `/api/v1/community/redemptions/${red.id}/refund`, { note: 'prova' })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    expect(res.filter((r) => r.status === 409)).toHaveLength(9);
    expect(balance('twitch:rimb')).toBe(25);
    expect(ledgerRows("user = 'twitch:rimb' AND kind = 'refund'")).toBe(1);
    await invariants();
  });
});

describe('riscatti paralleli via sotto-azione community.buy da eventi', () => {
  it('40 eventi distinti in raffica (coda parallela): stock 6 e saldo condiviso rispettati', async () => {
    const it5 = await item({ name: 'Stock eventi', cost: 10, stock: 6 });
    await give('twitch:ev', 45); // basta per 4 acquisti
    const users = Array.from({ length: 10 }, (_, i) => `ev${i}`);
    for (const u of users) await give(`twitch:${u}`, 10);
    const a = await action({ name: 'compra da evento', subActions: [buyNode(it5)], triggers: [{ type: 'event.follow', criteria: {} }] });
    for (let i = 0; i < 20; i++) publish('follow', 'ev');
    for (const u of users) for (let i = 0; i < 2; i++) publish('follow', u);
    await waitUntil(() => finished(a) === 40, 15_000);
    expect(failedRuns(a)).toBe(0);
    expect(activeRedemptions(it5)).toBe(6);
    expect(balance('twitch:ev')).toBeGreaterThanOrEqual(5);
    const spent = db().get<{ s: number }>("SELECT COALESCE(-SUM(delta), 0) AS s FROM points_ledger WHERE kind = 'spend' AND ref = ?", [it5])!.s;
    expect(spent).toBe(60);
    await invariants();
  });
});

describe('riscatti paralleli via comando in chat (!buy)', () => {
  let buy: CommandDef;
  beforeAll(async () => {
    expect((await inject('POST', '/api/v1/community/commands/install')).status).toBe(200);
    const cmds = (await inject<CommandDef[]>('GET', '/api/v1/automation/commands')).body;
    buy = cmds.find((c) => c.aliases.includes('!buy'))!;
    expect((await inject('PUT', `/api/v1/automation/commands/${buy.id}`, { ...buy, enabled: true, userCooldownSec: 0, globalCooldownSec: 0 })).status).toBe(200);
  });
  const buyRuns = () => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE action_name LIKE '%buy%' AND status NOT IN ('queued','running')")!.n;

  it('stesso stock: 25 spettatori scrivono !buy insieme, stock 7 → 7 riscatti', async () => {
    const itemId = await item({ name: 'Cappello', cost: 10, stock: 7 });
    const users = Array.from({ length: 25 }, (_, i) => `cv${i}`);
    for (const u of users) await give(`twitch:${u}`, 10);
    const before = buyRuns();
    for (const u of users) publish('chat_message', u, { message: '!buy cappello', data: { roles: ['viewer'] } });
    await waitUntil(() => buyRuns() - before === users.length, 15_000);
    expect(activeRedemptions(itemId)).toBe(7);
    expect(users.filter((u) => balance(`twitch:${u}`) === 0)).toHaveLength(7);
    expect(users.filter((u) => balance(`twitch:${u}`) === 10)).toHaveLength(18);
    await invariants();
  });

  it('stesso saldo: 12 messaggi !buy dello stesso spettatore, saldo 35 e costo 10 → 3 acquisti', async () => {
    const itemId = await item({ name: 'Sciarpa', cost: 10 });
    await give('twitch:cs', 35);
    const before = buyRuns();
    for (let i = 0; i < 12; i++) publish('chat_message', 'cs', { message: '!buy sciarpa', data: { roles: ['viewer'] } });
    await waitUntil(() => buyRuns() - before === 12, 15_000);
    expect(activeRedemptions(itemId)).toBe(3);
    expect(balance('twitch:cs')).toBe(5);
    await invariants();
  });

  it('costo del comando: 10 messaggi concorrenti con saldo per 4 → 4 addebiti, mai sotto zero', async () => {
    const c = await inject<CommandDef>('PUT', '/api/v1/automation/commands/p4costoso', { name: 'costoso', aliases: ['!costoso'], cost: 30, enabled: true });
    expect(c.status).toBe(200);
    await give('twitch:cc', 125);
    for (let i = 0; i < 10; i++) publish('chat_message', 'cc', { message: '!costoso', data: { roles: ['viewer'] } });
    await waitUntil(() => pendingDeliveries() === 0, 10_000);
    expect(ledgerRows("user = 'twitch:cc' AND kind = 'command'")).toBe(4);
    expect(balance('twitch:cc')).toBe(5);
    await invariants();
  });
});

describe('consegna duplicata degli eventi: un solo accredito', () => {
  const ids: Record<string, string> = {};
  let rewardItem = '';
  let rewardAction = '';
  beforeAll(async () => {
    await settings({ earning: { enabled: true, minIntervalSec: 0, ignoreRepeats: false, bonuses: { channelPoints: 15 } } });
    rewardItem = await item({ name: 'Riscatto CP', cost: 20 });
    await give('twitch:dup-cp', 100);
    // Riscatto con punti virtuali collegato a una ricompensa Twitch tramite trigger (percorso esistente).
    rewardAction = await action({ name: 'riscatto da ricompensa', maxAttempts: 2, subActions: [buyNode(rewardItem)], triggers: [{ type: 'event.channel_points', criteria: { platform: 'twitch', rewardId: 'rw-p4' } }] });
  });

  const events = () => [
    publish('chat_message', 'dup-chat', { sourceId: 'msg-dup-1', message: 'ciao a tutti quanti', data: { roles: ['viewer'], messageId: 'msg-dup-1' } }),
    publish('follow', 'dup-follow', { sourceId: 'evs-follow-1' }),
    publish('sub', 'dup-sub', { sourceId: 'evs-sub-1', data: { tier: '1000', isGift: false, months: 1 } }),
    publish('raid', 'dup-raid', { sourceId: 'evs-raid-1', data: { viewers: 42 } }),
    publish('channel_points', 'dup-cp', { sourceId: 'evs-cp-1', data: { rewardId: 'rw-p4', rewardTitle: 'P4', rewardCost: 500, redemptionId: 'red-p4-1' } }),
  ];
  const expected = { 'dup-chat': 5, 'dup-follow': 50, 'dup-sub': 200, 'dup-raid': 100 };
  const snapshot = () => ({
    balances: Object.fromEntries(['dup-chat', 'dup-follow', 'dup-sub', 'dup-raid', 'dup-cp'].map((u) => [u, balance(`twitch:${u}`)])),
    ledger: db().get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n,
    redemptions: activeRedemptions(rewardItem),
    runs: db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ?', [rewardAction])!.n,
  });

  it('prima consegna: chat, follow, sub, raid, Channel Points (bonus) e riscatto collegato', async () => {
    for (const e of events()) {
      expect(e.duplicate).toBe(false);
      ids[e.event.type] = e.event.id;
    }
    await waitUntil(() => pendingDeliveries() === 0 && finished(rewardAction) === 1, 10_000);
    for (const [u, pts] of Object.entries(expected)) expect(balance(`twitch:${u}`)).toBe(pts);
    expect(balance('twitch:dup-cp')).toBe(100 + 15 - 20); // bonus fisso + addebito del riscatto
    expect(activeRedemptions(rewardItem)).toBe(1);
    await invariants();
  });

  it('il provider rimanda gli stessi eventi (stesso sourceId): deduplicati dall’Event Bus', async () => {
    const before = snapshot();
    for (const e of events()) expect(e.duplicate).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(snapshot()).toEqual(before);
    await invariants();
  });

  it('riconsegna at-least-once ai sottoscrittori dopo un riavvio a metà: nessun doppio accredito', async () => {
    const before = snapshot();
    const evIds = Object.values(ids);
    // Stato lasciato da un processo terminato durante la consegna: il bus le rimette in coda all'avvio.
    db().run(`UPDATE event_deliveries SET status = 'processing' WHERE event_id IN (${evIds.map(() => '?').join(',')})`, evIds);
    const n = db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM event_deliveries WHERE status = 'processing' AND event_id IN (${evIds.map(() => '?').join(',')})`, evIds)!.n;
    expect(n).toBeGreaterThanOrEqual(evIds.length * 2); // almeno automation + community per evento
    await srv.close();
    await boot();
    await waitUntil(() => pendingDeliveries() === 0, 10_000);
    const done = db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM event_deliveries WHERE status = 'done' AND attempts = 2 AND event_id IN (${evIds.map(() => '?').join(',')})`, evIds)!.n;
    expect(done).toBe(n);
    expect(snapshot()).toEqual(before); // anche nessuna nuova esecuzione dell'azione (dedup evento+trigger)
    await invariants();
  });

  it('esecuzione dell’azione interrotta e ripetuta (maxAttempts 2): il riscatto non si ripete', async () => {
    const before = snapshot();
    db().run("UPDATE automation_runs SET status = 'running' WHERE action_id = ?", [rewardAction]);
    await srv.close();
    await boot();
    await waitUntil(() => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ? AND source LIKE 'retry:%' AND status NOT IN ('queued','running')", [rewardAction])!.n === 1, 10_000);
    expect(db().get<{ status: string }>("SELECT status FROM automation_runs WHERE action_id = ? AND source LIKE 'retry:%'", [rewardAction])!.status).toBe('done');
    const after = snapshot();
    expect(after.runs).toBe(before.runs + 1); // la ripetizione è avvenuta davvero
    expect({ ...after, runs: before.runs }).toEqual(before); // ma senza secondo addebito né riscatto
    await invariants();
  });
});
