import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Fase 4 — Step 4.4.7: idempotenza delle sotto-azioni community.* (add_points, add_xp, buy, game)
// con la chiave per nodo e occorrenza `<op>:sa:<runKey>:<azione>:<nodo>:<n>` (K-1), gli esiti
// espliciti (K-4) e la protezione G-1 dei giochi (K-3). Server reale su database temporaneo.
// I giochi usano il generatore di produzione: i test non dipendono dall'esito del lancio, ma
// verificano che puntata ed eventuale vincita siano registrate una sola volta e riportate uguali.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
type Row = { id: string; delta: number; kind: string; currency: string; idem_key: string | null; balance_after: number };
const ledger = (user: string, currency = 'points') => db().all<Row>("SELECT id, delta, kind, currency, idem_key, balance_after FROM points_ledger WHERE user = ? AND currency = ? AND kind <> 'admin' ORDER BY created_at, id", [user, currency]);
const xp = (user: string) => db().get<{ xp: number }>('SELECT xp FROM community_profiles WHERE user = ?', [user])?.xp ?? 0;
const redemptions = (itemId: string) => db().all<{ id: string; user: string; idem_key: string | null }>('SELECT id, user, idem_key FROM community_redemptions WHERE item_id = ? ORDER BY created_at, rowid', [itemId]);
const runs = (actionId: string) => db().all<{ id: string; status: string; attempt: number; source: string; args: string }>('SELECT id, status, attempt, source, args FROM automation_runs WHERE action_id = ? ORDER BY attempt, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
const finalArgs = (actionId: string) => runs(actionId).map((r) => JSON.parse(r.args) as Record<string, unknown>);
const col = (actionId: string, name: string) => finalArgs(actionId).map((x) => x[name]);
/** Chiave attesa: runKey = id del primo tentativo dell'esecuzione. */
const key = (op: string, actionId: string, nodeId: string, n = 1, run = runs(actionId)[0]!.id) => `${op}:sa:${run}:${actionId}:${nodeId}:${n}`;

const node = (id: string, type: string, params: Record<string, unknown>, children?: unknown[]) => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });
/** Sotto-azione che fallisce sempre in modo deterministico (importo non valido): provoca i nuovi tentativi. */
const failing = node('boom', 'points.transfer', { from: 'nessuno', to: 'altro', amount: '0' });

async function inject<T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
}
const created: string[] = [];
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { queueId: 'default', retryDelayMs: 100, ...body });
  expect(r.status).toBe(201);
  created.push(r.body.id);
  return r.body.id;
}
async function item(name: string, cost: number): Promise<string> {
  const r = await inject<{ id: string }>('PUT', '/api/v1/community/items/new', { name, cost });
  expect(r.status).toBe(200);
  return r.body.id;
}
async function give(user: string, delta: number): Promise<void> {
  expect((await inject('POST', '/api/v1/automation/points', { user, delta, reason: 'saldo di prova' })).status).toBe(200);
}
async function manualRun(actionId: string, args: Record<string, string> = {}): Promise<void> {
  expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${actionId}/run`, { args })).status).toBe(202);
}
let extKey = '';
/** Stesso endpoint del plugin Stream Deck (api-client.ts → POST /api/ext/v1/actions/:id/run). */
async function extRun(actionId: string): Promise<void> {
  const r = await srv.sf.app.inject({ method: 'POST', url: `/api/ext/v1/actions/${actionId}/run`, headers: { authorization: `Bearer ${extKey}` }, payload: { args: {} } });
  expect(r.statusCode).toBe(202);
}
let seq = 0;
const follow = (login: string) => srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: `p447-${++seq}`, user: { id: login, login, displayName: login }, data: {} });
const timerFire = (timerId: string) => srv.sf.ctx.bus.publish({ platform: 'system', type: 'timer', sourceId: `timer:${timerId}:${++seq}`, data: { timerId, timerName: timerId } });
async function restart(): Promise<void> {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}

async function invariants(): Promise<void> {
  const v = await inject<{ ok: boolean; mismatches: unknown[] }>('GET', '/api/v1/automation/points/verify');
  expect(v.body).toMatchObject({ ok: true, mismatches: [] });
  expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_points WHERE points < 0')!.n).toBe(0);
  expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM points_ledger WHERE currency = 'points' AND balance_after < 0")!.n).toBe(0);
  // Nessuna vincita senza la propria puntata.
  expect(db().all("SELECT w.idem_key FROM points_ledger w WHERE w.idem_key LIKE 'game:%:win' AND NOT EXISTS (SELECT 1 FROM points_ledger b WHERE b.idem_key = substr(w.idem_key, 1, length(w.idem_key) - 3) || 'bet')")).toEqual([]);
}

beforeAll(async () => {
  dir = tempDir('sf-p447-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  // Nessun punto o XP dalla chat; giochi attivi senza cooldown (più giochi nella stessa esecuzione).
  expect((await inject('PUT', '/api/v1/community/settings', { earning: { enabled: false }, games: { enabled: true, cooldownSec: 0 } })).status).toBe(200);
  const k = await inject<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'p447', scopes: ['actions:run'] });
  expect(k.status).toBe(201);
  extKey = k.body.key;
});

afterEach(async () => {
  for (const id of created.splice(0)) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

/** Le quattro sotto-azioni sullo stesso utente, seguite da un errore. */
const four = (user: string, itemName: string) => [
  node('n1', 'community.add_points', { user, amount: '10' }),
  node('n2', 'community.add_points', { user, amount: '-3' }),
  node('n3', 'community.add_xp', { user, amount: '7' }),
  node('n4', 'community.buy', { user, item: itemName }),
  node('n5', 'community.game', { user, game: 'dice', bet: '10', choice: '3' }),
];

/** Un solo effetto per nodo; gli esiti dei tentativi successivi sono duplicati idempotenti. */
async function expectOnce(a: string, user: string, itemId: string, attempts: number): Promise<void> {
  const red = redemptions(itemId);
  expect(red.map((x) => x.idem_key)).toEqual([key('buy', a, 'n4')]);
  const rows = ledger(user);
  const win = rows.find((x) => x.idem_key === `${key('game', a, 'n5')}:win`);
  expect(rows.map((x) => x.idem_key)).toEqual([key('auto', a, 'n1'), key('auto', a, 'n2'), `buy:${red[0]!.id}`, `${key('game', a, 'n5')}:bet`, ...(win ? [win.idem_key] : [])]);
  expect(rows.map((x) => x.delta)).toEqual([10, -3, -10, -10, ...(win ? [60] : [])]);
  expect(balance(user)).toBe(100 + 10 - 3 - 10 - 10 + (win ? 60 : 0));
  expect(ledger(user, 'xp').map((x) => [x.delta, x.idem_key])).toEqual([[7, key('autoxp', a, 'n3')]]);
  expect(xp(user)).toBe(7);
  const dup = [false, ...Array<boolean>(attempts - 1).fill(true)];
  expect(col(a, 'pointsDuplicate')).toEqual(dup);
  expect(col(a, 'xpDuplicate')).toEqual(dup);
  expect(col(a, 'buyDuplicate')).toEqual(dup);
  expect(col(a, 'gameDuplicate')).toEqual(dup);
  for (const name of ['pointsOk', 'xpOk', 'buyOk', 'gameOk']) expect(col(a, name)).toEqual(Array<boolean>(attempts).fill(true));
  expect(col(a, 'pointsError')).toEqual(Array<string>(attempts).fill(''));
  // L'esito della giocata è lo stesso a ogni tentativo: nessun nuovo lancio, nessuna nuova vincita.
  expect(new Set(col(a, 'gameWin'))).toEqual(new Set([!!win]));
  expect(new Set(col(a, 'gamePayout'))).toEqual(new Set([win ? 60 : 0]));
  expect(new Set(col(a, 'redemptionId'))).toEqual(new Set([red[0]!.id]));
  await invariants();
}

describe('origini dell’esecuzione: maxAttempts 3 con errore dopo le sotto-azioni', () => {
  it.each(['manuale', 'api', 'timer', 'evento'] as const)('%s → un solo effetto per nodo, chiave stabile tra i tentativi', async (origin) => {
    const user = `twitch:o-${origin}`;
    const name = `Premio ${origin}`;
    const it1 = await item(name, 10);
    await give(user, 100);
    const triggers = origin === 'timer' ? [{ type: 'timer', criteria: { timerId: 'p447-t' } }] : origin === 'evento' ? [{ type: 'event.follow', criteria: {} }] : [];
    const a = await action({ name: `origine ${origin}`, maxAttempts: 3, subActions: [...four(user, name), failing], triggers });
    if (origin === 'manuale') await manualRun(a);
    else if (origin === 'api') await extRun(a);
    else if (origin === 'timer') timerFire('p447-t');
    else follow(`f-${origin}`);
    await waitUntil(settled(a, 3), 10_000);
    const r = runs(a);
    expect(r.map((x) => [x.status, x.attempt])).toEqual([['failed', 1], ['failed', 2], ['failed', 3]]);
    expect(r.slice(1).map((x) => (JSON.parse(x.args) as Record<string, unknown>).__runKey)).toEqual([r[0]!.id, r[0]!.id]);
    await expectOnce(a, user, it1, 3);
  });
});

describe('ripresa dopo un riavvio', () => {
  it('esecuzione interrotta dopo gli effetti: ripetuta con lo stesso runKey, nessun secondo effetto', async () => {
    const user = 'twitch:r1';
    const it1 = await item('Premio r1', 10);
    await give(user, 100);
    const a = await action({ name: 'interrotta', maxAttempts: 2, subActions: four(user, 'Premio r1'), triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('r1');
    await waitUntil(settled(a, 1), 10_000);
    db().run("UPDATE automation_runs SET status = 'running' WHERE action_id = ?", [a]);
    await restart();
    await waitUntil(settled(a, 2), 10_000);
    expect(runs(a).map((x) => [x.status, x.source.split(':')[0]])).toEqual([['interrupted', 'event'], ['done', 'retry']]);
    await expectOnce(a, user, it1, 2);
  });

  it('interrotta al secondo tentativo: conserva la chiave del primo', async () => {
    const user = 'twitch:r2';
    const it1 = await item('Premio r2', 10);
    await give(user, 100);
    const a = await action({ name: 'interrotta al secondo', maxAttempts: 3, retryDelayMs: 300_000, subActions: [...four(user, 'Premio r2'), failing] });
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000); // il secondo tentativo attende 5 minuti
    db().run("UPDATE automation_runs SET status = 'running' WHERE id = ?", [runs(a)[1]!.id]);
    await restart();
    await waitUntil(settled(a, 3), 10_000);
    expect(runs(a).map((x) => [x.status, x.attempt])).toEqual([['failed', 1], ['interrupted', 2], ['failed', 3]]);
    // Il tentativo interrotto non ha eseguito i nodi: gli esiti registrati sono del primo e del terzo.
    const red = redemptions(it1);
    expect(red.map((x) => x.idem_key)).toEqual([key('buy', a, 'n4')]);
    expect(ledger(user).filter((x) => x.idem_key?.startsWith('auto:'))).toHaveLength(2);
    expect(ledger(user, 'xp')).toHaveLength(1);
    expect(ledger(user).filter((x) => x.idem_key?.endsWith(':bet'))).toHaveLength(1);
    expect(finalArgs(a)[2]).toMatchObject({ pointsDuplicate: true, xpDuplicate: true, buyDuplicate: true, gameDuplicate: true });
    await invariants();
  });
});

describe('più nodi, cicli e macro nella stessa esecuzione', () => {
  it('due add_xp, due giochi e un ciclo: ogni nodo e occorrenza agisce una volta, anche con i nuovi tentativi', async () => {
    const user = 'twitch:m1';
    await give(user, 1000);
    const a = await action({
      name: 'più nodi',
      maxAttempts: 2,
      subActions: [
        node('x1', 'community.add_xp', { user, amount: '5' }),
        node('x2', 'community.add_xp', { user, amount: '7' }),
        node('g1', 'community.game', { user, game: 'dice', bet: '10', choice: '3' }),
        node('g2', 'community.game', { user, game: 'roulette', bet: '10', choice: 'rosso' }),
        node('rep', 'logic.repeat', { count: '3' }, [
          node('rp', 'community.add_points', { user, amount: '1' }),
          node('rx', 'community.add_xp', { user, amount: '1' }),
          node('rg', 'community.game', { user, game: 'dice', bet: '10', choice: '6' }),
        ]),
        failing,
      ],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('m1');
    await waitUntil(settled(a, 2), 10_000);
    expect(xp(user)).toBe(5 + 7 + 3);
    expect(ledger(user, 'xp').map((x) => x.idem_key)).toEqual([key('autoxp', a, 'x1'), key('autoxp', a, 'x2'), key('autoxp', a, 'rx', 1), key('autoxp', a, 'rx', 2), key('autoxp', a, 'rx', 3)]);
    expect(ledger(user).filter((x) => x.idem_key?.startsWith('auto:')).map((x) => x.idem_key)).toEqual([1, 2, 3].map((n) => key('auto', a, 'rp', n)));
    const bets = ledger(user).filter((x) => x.idem_key?.endsWith(':bet'));
    expect(bets.map((x) => x.idem_key)).toEqual([`${key('game', a, 'g1')}:bet`, `${key('game', a, 'g2')}:bet`, ...[1, 2, 3].map((n) => `${key('game', a, 'rg', n)}:bet`)]);
    const wins = ledger(user).filter((x) => x.idem_key?.endsWith(':win')).reduce((t, x) => t + x.delta, 0);
    expect(balance(user)).toBe(1000 + 3 - 50 + wins);
    expect(col(a, 'xpDuplicate')).toEqual([false, true]);
    await invariants();
  });

  it('la stessa macro chiamata due volte accredita due volte (intenzionale, come points.*), una sola con i nuovi tentativi', async () => {
    const m = await action({ name: 'macro community', kind: 'macro', inputs: [{ name: 'chi', required: true }], subActions: [node('m1', 'community.add_points', { user: '%chi%', amount: '4' }), node('m2', 'community.add_xp', { user: '%chi%', amount: '2' })] });
    const a = await action({
      name: 'chiama due volte',
      maxAttempts: 2,
      subActions: [node('c1', 'core.call_macro', { macroId: m, inputs: '{"chi": "%userLogin%"}' }), node('c2', 'core.call_macro', { macroId: m, inputs: '{"chi": "%userLogin%"}' }), failing],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('m2');
    await waitUntil(settled(a, 2), 10_000);
    expect(balance('twitch:m2')).toBe(8);
    expect(xp('twitch:m2')).toBe(4);
    expect(ledger('twitch:m2')).toHaveLength(2);
    expect(new Set(ledger('twitch:m2').map((x) => x.idem_key)).size).toBe(2);
    await invariants();
  });

  it('rimessa in coda manuale: nuova esecuzione, nuovo effetto (come points.*, K-1)', async () => {
    const a = await action({ name: 'requeue', subActions: [node('n1', 'community.add_points', { user: '%userLogin%', amount: '3' })], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('q1');
    await waitUntil(settled(a, 1), 10_000);
    const rq = await call<{ runId: string }>(srv.base, s, 'POST', `/api/v1/automation/runs/${runs(a)[0]!.id}/requeue`);
    expect(rq.status).toBe(200);
    await waitUntil(settled(a, 2), 10_000);
    expect(balance('twitch:q1')).toBe(6);
    expect(new Set(ledger('twitch:q1').map((x) => x.idem_key)).size).toBe(2);
    await invariants();
  });
});

describe('conflitto: stessa chiave con dati diversi', () => {
  it('ripresa con argomenti cambiati: ogni sotto-azione riporta il conflitto senza alcun effetto', async () => {
    const user = 'twitch:c1';
    const p1 = await item('Premio c1 uno', 10);
    const p2 = await item('Premio c1 due', 10);
    await give(user, 100);
    const a = await action({
      name: 'conflitto',
      maxAttempts: 3,
      retryDelayMs: 300_000,
      subActions: [
        node('n1', 'community.add_points', { user, amount: '%amt%' }),
        node('n2', 'community.add_xp', { user, amount: '%amt%' }),
        node('n3', 'community.buy', { user, item: '%item%' }),
        node('n4', 'community.game', { user, game: 'dice', bet: '%bet%', choice: '3' }),
        failing,
      ],
    });
    await manualRun(a, { amt: '10', item: 'Premio c1 uno', bet: '10' });
    await waitUntil(() => runs(a).length === 2, 10_000);
    const snapshot = db().all('SELECT * FROM points_ledger ORDER BY id');
    const redsBefore = db().all('SELECT * FROM community_redemptions ORDER BY id');
    // Stessa esecuzione (stesso runKey), dati diversi: simula una ripresa con argomenti alterati.
    db().run("UPDATE automation_runs SET status = 'running', args = json_set(args, '$.amt', '11', '$.item', 'Premio c1 due', '$.bet', '20') WHERE id = ?", [runs(a)[1]!.id]);
    await restart();
    await waitUntil(settled(a, 3), 10_000);
    expect(finalArgs(a)[2]).toMatchObject({ pointsOk: false, pointsDuplicate: false, pointsError: 'conflict', xpOk: false, xpDuplicate: false, xpError: 'conflict', buyOk: false, buyDuplicate: false, gameOk: false, gameDuplicate: false });
    expect(String(finalArgs(a)[2]!.buyError)).toMatch(/Conflitto/);
    expect(String(finalArgs(a)[2]!.gameError)).toMatch(/Conflitto/);
    expect(db().all('SELECT * FROM points_ledger ORDER BY id')).toEqual(snapshot);
    expect(db().all('SELECT * FROM community_redemptions ORDER BY id')).toEqual(redsBefore);
    expect(redemptions(p1)).toHaveLength(1);
    expect(redemptions(p2)).toHaveLength(0);
    await invariants();
  });
});

describe('compatibilità con il registro storico', () => {
  it('chiavi storiche `<op>:<eventId>:<azione>`: nessuna collisione, righe storiche invariate, verify() senza discrepanze', async () => {
    const user = 'twitch:h1';
    const it1 = await item('Premio h1', 10);
    await give(user, 100);
    const a = await action({ name: 'storico', subActions: four(user, 'Premio h1'), triggers: [{ type: 'event.follow', criteria: {} }] });
    // Righe come le avrebbe scritte la versione precedente per un evento di questa stessa azione.
    const ev = '01KC0000000000000000000000';
    const ledgerApi = srv.sf.modules.automation!.store.ledger;
    expect(ledgerApi.post({ user, displayName: 'h1', delta: 5, kind: 'reward', idemKey: `auto:${ev}:${a}` })).toMatchObject({ ok: true, duplicate: false });
    expect(ledgerApi.post({ user, displayName: 'h1', delta: 2, kind: 'earn', currency: 'xp', idemKey: `autoxp:${ev}:${a}` })).toMatchObject({ ok: true, duplicate: false });
    expect(ledgerApi.post({ user, displayName: 'h1', delta: -10, kind: 'game', idemKey: `game:game:${ev}:${a}:bet` })).toMatchObject({ ok: true, duplicate: false });
    db().run("INSERT INTO community_redemptions (id, item_id, item_name, user, display_name, cost, status, input, note, ledger_id, idem_key, created_at, updated_at) VALUES ('01KC0000000000000000000001', ?, 'Premio h1', ?, 'h1', 10, 'pending', '', '', NULL, ?, 0, 0)", [it1, user, `buy:${ev}:${a}`]);
    const historic = db().all('SELECT * FROM points_ledger WHERE idem_key LIKE ? ORDER BY id', [`%${ev}%`]);
    expect(historic).toHaveLength(3);
    const histRed = db().all('SELECT * FROM community_redemptions WHERE idem_key = ?', [`buy:${ev}:${a}`]);
    const before = balance(user);
    follow('h1');
    await waitUntil(settled(a, 1), 10_000);
    // Le nuove chiavi hanno il segmento fisso `sa`: le righe storiche restano intatte e non vengono riusate.
    expect(db().all('SELECT * FROM points_ledger WHERE idem_key LIKE ? ORDER BY id', [`%${ev}%`])).toEqual(historic);
    expect(db().all('SELECT * FROM community_redemptions WHERE idem_key = ?', [`buy:${ev}:${a}`])).toEqual(histRed);
    expect(col(a, 'pointsDuplicate')).toEqual([false]);
    expect(col(a, 'xpDuplicate')).toEqual([false]);
    expect(col(a, 'buyDuplicate')).toEqual([false]);
    expect(col(a, 'gameDuplicate')).toEqual([false]);
    expect(redemptions(it1).map((x) => x.idem_key)).toEqual([`buy:${ev}:${a}`, key('buy', a, 'n4')]);
    const win = ledger(user).some((x) => x.idem_key === `${key('game', a, 'n5')}:win`);
    expect(balance(user)).toBe(before + 10 - 3 - 10 - 10 + (win ? 60 : 0));
    await invariants();
  });
});
