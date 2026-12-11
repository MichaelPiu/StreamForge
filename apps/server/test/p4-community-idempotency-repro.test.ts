import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Fase 4 — Step 4.4.5: riproduzione dei difetti L-a sulle chiavi di idempotenza delle sotto-azioni
// community.* (solo test, nessuna modifica al codice di produzione).
//
// La chiave delle sotto-azioni community.* è `op:<eventId>:<actionId>` (module.ts, eventKey), nulla
// quando l'esecuzione non nasce da un evento. Le sotto-azioni points.* usano invece subActionKey
// (Step 4.1.1): id del primo tentativo + azione + nodo + occorrenza.
//
// Questi test fissavano il comportamento difettoso. Step 4.4.7: le sotto-azioni community.* usano
// ora `<op>:` + subActionKey (`<op>:sa:<runKey>:<azione>:<nodo>:<n>`); i casi marcati «CORRETTO (era
// DIFETTO)» sono diventati test di regressione con gli stessi scenari di riproduzione.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledger = (user: string) =>
  db().all<{ delta: number; kind: string; idem_key: string | null }>("SELECT delta, kind, idem_key FROM points_ledger WHERE user = ? AND currency = 'points' AND kind NOT IN ('adjust', 'admin') ORDER BY created_at, rowid", [user]);
const redemptions = (itemId: string) => db().all<{ id: string; user: string; idem_key: string | null }>('SELECT id, user, idem_key FROM community_redemptions WHERE item_id = ? ORDER BY created_at, rowid', [itemId]);
const runs = (actionId: string) =>
  db().all<{ id: string; status: string; attempt: number; source: string; args: string }>('SELECT id, status, attempt, source, args FROM automation_runs WHERE action_id = ? ORDER BY attempt, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
const finalArgs = (actionId: string) => runs(actionId).map((r) => JSON.parse(r.args) as Record<string, unknown>);
/** Chiave attesa del nodo: runKey = id del primo tentativo (gli altri lo ereditano in `__runKey`). */
const saKey = (op: string, actionId: string, nodeId: string, n = 1) => `${op}:sa:${runs(actionId)[0]!.id}:${actionId}:${nodeId}:${n}`;

const node = (id: string, type: string, params: Record<string, unknown>) => ({ id, type, enabled: true, params });
/** Sotto-azione che fallisce sempre in modo deterministico (importo non valido): provoca i nuovi tentativi. */
const failing = node('boom', 'points.transfer', { from: 'nessuno', to: 'altro', amount: '0' });
/** Copia un argomento dell'esecuzione in un altro, per leggere l'esito di un nodo prima che il successivo lo sovrascriva. */
const keep = (id: string, name: string, value: string) => node(id, 'core.set_argument', { name, value });

async function inject<T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
}
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { queueId: 'default', retryDelayMs: 100, ...body });
  expect(r.status).toBe(201);
  created.push(r.body.id);
  return r.body.id;
}
/** Azioni del test in corso: eliminate alla fine, così un follow successivo non le riattiva. */
const created: string[] = [];
async function item(body: Record<string, unknown>): Promise<string> {
  const r = await inject<{ id: string }>('PUT', '/api/v1/community/items/new', body);
  expect(r.status).toBe(200);
  return r.body.id;
}
async function give(user: string, delta: number): Promise<void> {
  expect((await inject('POST', '/api/v1/automation/points', { user, delta, reason: 'saldo di prova' })).status).toBe(200);
}
async function manualRun(actionId: string, args: Record<string, string>): Promise<void> {
  expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${actionId}/run`, { args })).status).toBe(202);
}
let extKey = '';
/** Stesso endpoint usato dal plugin Stream Deck (api-client.ts → POST /api/ext/v1/actions/:id/run). */
async function extRun(actionId: string, args: Record<string, string>): Promise<void> {
  const r = await srv.sf.app.inject({ method: 'POST', url: `/api/ext/v1/actions/${actionId}/run`, headers: { authorization: `Bearer ${extKey}` }, payload: { args } });
  expect(r.statusCode).toBe(202);
}
let seq = 0;
const follow = (login: string) => srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: `p445-${++seq}`, user: { id: login, login, displayName: login }, data: {} });
/** Come lo scheduler (automation/module.ts, fire): evento system/timer sul bus, con id proprio. */
const timerFire = (timerId: string) => srv.sf.ctx.bus.publish({ platform: 'system', type: 'timer', sourceId: `timer:${timerId}:${++seq}`, data: { timerId, timerName: timerId } });

async function invariants(): Promise<void> {
  const v = await inject<{ ok: boolean; mismatches: unknown[] }>('GET', '/api/v1/automation/points/verify');
  expect(v.body).toMatchObject({ ok: true, mismatches: [] });
  expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_points WHERE points < 0')!.n).toBe(0);
}

beforeAll(async () => {
  dir = tempDir('sf-p445-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  // Nessun punto guadagnato in chat o con i bonus: contano solo le sotto-azioni sotto esame.
  expect((await inject('PUT', '/api/v1/community/settings', { earning: { enabled: false } })).status).toBe(200);
  const k = await inject<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'p445', scopes: ['actions:run'] });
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

describe('Caso A — esecuzioni senza eventId, maxAttempts 3', () => {
  it('CORRETTO (era DIFETTO): avvio manuale, community.add_points 10 → un solo accredito tra i tentativi', async () => {
    const a = await action({ name: 'A1 manuale add', maxAttempts: 3, subActions: [node('n1', 'community.add_points', { user: 'a1', amount: '10' }), failing] });
    await manualRun(a, {});
    await waitUntil(settled(a, 3), 10_000);
    expect(runs(a).map((r) => [r.status, r.attempt])).toEqual([['failed', 1], ['failed', 2], ['failed', 3]]);
    expect(runs(a).every((r) => !('eventId' in (JSON.parse(r.args) as object)))).toBe(true);
    // Prima: 30 (tre righe con chiave nulla). Ora una riga, chiave stabile tra i tentativi.
    expect(balance('twitch:a1')).toBe(10);
    expect(ledger('twitch:a1')).toEqual([{ delta: 10, kind: 'reward', idem_key: saKey('auto', a, 'n1') }]);
    expect(finalArgs(a).map((x) => x.pointsDuplicate)).toEqual([false, true, true]);
    expect(finalArgs(a).every((x) => x.pointsOk === true && x.pointsError === '')).toBe(true);
    await invariants();
  });

  it('CORRETTO (era DIFETTO): avvio manuale, community.buy (costo 10) → un solo riscatto e un solo addebito', async () => {
    const it1 = await item({ name: 'Premio A2', cost: 10 });
    await give('twitch:a2', 100);
    const a = await action({ name: 'A2 manuale buy', maxAttempts: 3, subActions: [node('n1', 'community.buy', { user: 'a2', item: 'Premio A2' }), failing] });
    await manualRun(a, {});
    await waitUntil(settled(a, 3), 10_000);
    // Prima: tre riscatti e saldo 70. Ora un riscatto, ritrovato dai tentativi successivi.
    const r = redemptions(it1);
    expect(r).toEqual([{ id: r[0]!.id, user: 'twitch:a2', idem_key: saKey('buy', a, 'n1') }]);
    expect(balance('twitch:a2')).toBe(90);
    expect(ledger('twitch:a2').map((x) => [x.delta, x.kind, x.idem_key])).toEqual([[-10, 'spend', `buy:${r[0]!.id}`]]);
    expect(finalArgs(a).map((x) => [x.buyOk, x.buyDuplicate, x.redemptionId])).toEqual([
      [true, false, r[0]!.id],
      [true, true, r[0]!.id],
      [true, true, r[0]!.id],
    ]);
    await invariants();
  });

  it('CORRETTO (era DIFETTO): API esterna (percorso del plugin Stream Deck), community.add_points 7 → 7', async () => {
    const a = await action({ name: 'A3 ext add', maxAttempts: 3, subActions: [node('n1', 'community.add_points', { user: 'a3', amount: '7' }), failing] });
    await extRun(a, {});
    await waitUntil(settled(a, 3), 10_000);
    expect(balance('twitch:a3')).toBe(7);
    expect(ledger('twitch:a3').map((x) => x.idem_key)).toEqual([saKey('auto', a, 'n1')]);
    await invariants();
  });

  it('CORRETTO (era DIFETTO): API esterna, community.buy → un solo riscatto con un solo avvio', async () => {
    const it4 = await item({ name: 'Premio A4', cost: 5 });
    await give('twitch:a4', 50);
    const a = await action({ name: 'A4 ext buy', maxAttempts: 3, subActions: [node('n1', 'community.buy', { user: 'a4', item: 'Premio A4' }), failing] });
    await extRun(a, {});
    await waitUntil(settled(a, 3), 10_000);
    expect(redemptions(it4).map((x) => x.idem_key)).toEqual([saKey('buy', a, 'n1')]);
    expect(balance('twitch:a4')).toBe(45);
    await invariants();
  });

  it('timer (evento system/timer con id) → un solo accredito tra i tentativi, ora con chiave per nodo', async () => {
    const a = await action({
      name: 'A5 timer add',
      maxAttempts: 3,
      subActions: [node('n1', 'community.add_points', { user: 'a5', amount: '10' }), failing],
      triggers: [{ type: 'timer', criteria: { timerId: 'p445-timer' } }],
    });
    timerFire('p445-timer');
    await waitUntil(settled(a, 3), 10_000);
    const ev = String(finalArgs(a)[0]!.eventId);
    expect(ev).not.toBe('');
    expect(balance('twitch:a5')).toBe(10);
    // Prima: `auto:<eventId>:<azione>`. Ora la chiave non dipende più dall'eventId.
    expect(ledger('twitch:a5')).toEqual([{ delta: 10, kind: 'reward', idem_key: saKey('auto', a, 'n1') }]);
    await invariants();
  });

  it('confronto: points.add (Step 4.1.1) con avvio manuale e API esterna → un solo accredito ciascuno', async () => {
    // Utente con piattaforma esplicita: dall'API esterna l'esecuzione ha platform 'api' e points.add,
    // con un login semplice, accrediterebbe `api:a6` (comportamento esistente, fuori da questo step).
    const a = await action({ name: 'A6 points.add', maxAttempts: 3, subActions: [node('n1', 'points.add', { user: 'twitch:a6', amount: '10' }), failing] });
    await manualRun(a, {});
    await waitUntil(settled(a, 3), 10_000);
    await extRun(a, {});
    await waitUntil(settled(a, 6), 10_000);
    // Due avvii distinti → due accrediti; nessun doppio accredito tra i tentativi dello stesso avvio.
    expect(balance('twitch:a6')).toBe(20);
    const keys = ledger('twitch:a6').map((x) => x.idem_key!);
    expect(keys).toHaveLength(2);
    expect(keys.every((k) => k.startsWith('sa:') && k.endsWith(`:${a}:n1:1`))).toBe(true);
    await invariants();
  });

  it('atteso e corretto oggi: due avvii manuali distinti senza errori accreditano due volte', async () => {
    const a = await action({ name: 'A7 due avvii', subActions: [node('n1', 'community.add_points', { user: 'a7', amount: '4' })] });
    await manualRun(a, {});
    await waitUntil(settled(a, 1), 10_000);
    await manualRun(a, {});
    await waitUntil(settled(a, 2), 10_000);
    expect(balance('twitch:a7')).toBe(8);
    await invariants();
  });
});

describe('Caso B — due nodi community.* nella stessa azione e nello stesso evento', () => {
  it('CORRETTO (era DIFETTO): due community.add_points (10 e 5) → chiavi distinte, entrambi accreditati', async () => {
    const a = await action({
      name: 'B1 due add',
      subActions: [
        node('n1', 'community.add_points', { user: '%userLogin%', amount: '10' }),
        keep('k1', 'ok1', '%pointsOk%'),
        node('n2', 'community.add_points', { user: '%userLogin%', amount: '5' }),
        keep('k2', 'ok2', '%pointsOk%'),
      ],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('b1');
    await waitUntil(settled(a, 1), 10_000);
    const [args] = finalArgs(a);
    expect(runs(a)[0]!.status).toBe('done');
    // Prima: saldo 10, il secondo nodo scartato con pointsOk = true (falso successo).
    expect([args!.ok1, args!.ok2]).toEqual([true, true]);
    expect(args!.pointsDuplicate).toBe(false);
    expect(balance('twitch:b1')).toBe(15);
    expect(ledger('twitch:b1')).toEqual([
      { delta: 10, kind: 'reward', idem_key: saKey('auto', a, 'n1') },
      { delta: 5, kind: 'reward', idem_key: saKey('auto', a, 'n2') },
    ]);
    await invariants();
  });

  it('CORRETTO (era DIFETTO): accredito +10 e addebito −5 nella stessa azione → saldo 5', async () => {
    const a = await action({
      name: 'B2 add e spend',
      subActions: [node('n1', 'community.add_points', { user: '%userLogin%', amount: '10' }), node('n2', 'community.add_points', { user: '%userLogin%', amount: '-5' }), keep('k2', 'ok2', '%pointsOk%')],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('b2');
    await waitUntil(settled(a, 1), 10_000);
    expect(finalArgs(a)[0]!.ok2).toBe(true);
    expect(balance('twitch:b2')).toBe(5);
    expect(ledger('twitch:b2').map((x) => [x.delta, x.kind])).toEqual([[10, 'reward'], [-5, 'spend']]);
    await invariants();
  });

  it('CORRETTO (era DIFETTO): due community.buy di premi diversi → due riscatti distinti', async () => {
    const p1 = await item({ name: 'Premio B3 uno', cost: 10 });
    const p2 = await item({ name: 'Premio B3 due', cost: 20 });
    await give('twitch:b3', 100);
    const a = await action({
      name: 'B3 due buy',
      subActions: [
        node('n1', 'community.buy', { user: '%userLogin%', item: 'Premio B3 uno' }),
        keep('k1', 'red1', '%redemptionId%'),
        node('n2', 'community.buy', { user: '%userLogin%', item: 'Premio B3 due' }),
        keep('k2', 'ok2', '%buyOk%'),
        keep('k3', 'red2', '%redemptionId%'),
        keep('k4', 'name2', '%itemName%'),
      ],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('b3');
    await waitUntil(settled(a, 1), 10_000);
    const [args] = finalArgs(a);
    expect(args!.ok2).toBe(true);
    // Prima: il secondo acquisto riportava id e nome del primo premio. Ora ciascuno ha il proprio riscatto.
    expect(args!.red2).not.toBe(args!.red1);
    expect(args!.name2).toBe('Premio B3 due');
    expect(args!.buyDuplicate).toBe(false);
    expect(redemptions(p1).map((x) => [x.id, x.idem_key])).toEqual([[args!.red1, saKey('buy', a, 'n1')]]);
    expect(redemptions(p2).map((x) => [x.id, x.idem_key])).toEqual([[args!.red2, saKey('buy', a, 'n2')]]);
    expect(balance('twitch:b3')).toBe(70);
    await invariants();
  });

  it('confronto: due points.add nella stessa azione e nello stesso evento → entrambi accreditati', async () => {
    const a = await action({
      name: 'B4 due points.add',
      subActions: [node('n1', 'points.add', { user: '%userLogin%', amount: '10' }), node('n2', 'points.add', { user: '%userLogin%', amount: '5' })],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('b4');
    await waitUntil(settled(a, 1), 10_000);
    expect(balance('twitch:b4')).toBe(15);
    await invariants();
  });

  it('controllo: con avvio manuale (senza eventId) i due nodi community.add_points accreditano entrambi', async () => {
    const a = await action({ name: 'B5 manuale due add', subActions: [node('n1', 'community.add_points', { user: 'b5', amount: '10' }), node('n2', 'community.add_points', { user: 'b5', amount: '5' })] });
    await manualRun(a, {});
    await waitUntil(settled(a, 1), 10_000);
    expect(balance('twitch:b5')).toBe(15);
    await invariants();
  });
});
