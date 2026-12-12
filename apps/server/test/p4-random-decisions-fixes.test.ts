import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { decide, isDecisionValue, newRootFrame, parseDecisions, type RunCtx } from '../src/modules/automation/engine.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Correzioni R-1 e R-2 della review di 4.4.7 + 4.4.7d.
// R-1: `core.random_number` con estremi oltre Number.MAX_SAFE_INTEGER: il valore estratto entra nel
//      registro, sopravvive al JSON e a SQLite e viene ripetuto; NaN, ±Infinity e forme estranee no.
// R-2: un nuovo tentativo già in coda usa il registro anche se intanto maxAttempts è sceso a 1.
// Math.random è sempre forzato; gli esiti si verificano su saldi, registro e argomenti.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const store = () => srv.sf.modules.automation!.store;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledger = (user: string) => db().all<{ delta: number; idem_key: string | null }>("SELECT delta, idem_key FROM points_ledger WHERE user = ? AND currency = 'points' AND kind <> 'admin' ORDER BY created_at, id", [user]);
type Run = { id: string; status: string; attempt: number; source: string; args: string; error: string | null };
const runs = (actionId: string) => db().all<Run>('SELECT id, status, attempt, source, args, error FROM automation_runs WHERE action_id = ? ORDER BY queued_at, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
const argsOf = (r: Run) => JSON.parse(r.args) as Record<string, unknown>;
const globalValue = (name: string) => store().globals().find((g) => g.name === name)?.value;

const node = (id: string, type: string, params: Record<string, unknown>, children?: unknown[]) => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });
const boom = (id = 'boom') => node(id, 'core.fail', { message: 'errore dopo l’effetto' });
const add = (id: string, user: string, amount: number) => node(id, 'points.add', { user, amount: String(amount) });
const randomGroup = (id: string, kids: unknown[]) => node(id, 'logic.group', { random: true }, kids);

const created: string[] = [];
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { queueId: 'default', ...body });
  expect(r.status).toBe(201);
  created.push(r.body.id);
  return r.body.id;
}
async function manualRun(actionId: string, args: Record<string, unknown> = {}): Promise<void> {
  expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${actionId}/run`, { args })).status).toBe(202);
}
async function editAction(actionId: string, change: (a: Record<string, unknown>) => void): Promise<void> {
  const cur = await call<Record<string, unknown>>(srv.base, s, 'GET', `/api/v1/automation/actions/${actionId}`);
  expect(cur.status).toBe(200);
  change(cur.body);
  expect((await call(srv.base, s, 'PUT', `/api/v1/automation/actions/${actionId}`, cur.body)).status).toBe(200);
}

/** Rende eseguibile il nuovo tentativo in coda (ritardo 5 minuti) solo quando il test l'ha deciso: nessuna corsa con i timer. */
function releaseQueued(actionId: string): void {
  const q = runs(actionId).find((r) => r.status === 'queued');
  expect(q).toBeDefined();
  srv.sf.ctx.db.run('UPDATE automation_runs SET not_before = 0 WHERE id = ?', [q!.id]);
  srv.sf.modules.automation!.engine.pump();
}

const rnd = { fallback: 0.1 };
function forceRandom(fallback: number): void {
  rnd.fallback = fallback;
  vi.spyOn(Math, 'random').mockImplementation(() => rnd.fallback);
}

// Estremi oltre gli interi sicuri, accettati anche prima (nessun limite nuovo): stessa formula del nodo.
const BIG_MIN = '9007199254740993'; // MAX_SAFE_INTEGER + 2 (diventa 2^53 come numero)
const BIG_MAX = '90000000000000000000'; // 9e19, oltre anche l'intervallo di int64
const bigValue = (r: number) => {
  const lo = Math.ceil(Number(BIG_MIN));
  const hi = Math.floor(Number(BIG_MAX));
  return lo + Math.floor(r * (hi - lo + 1));
};

beforeAll(async () => {
  dir = tempDir('sf-decisions-fix-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of created.splice(0).reverse()) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('R-1 — valori del registro', () => {
  it('interi finiti di qualsiasi grandezza sono ammessi; NaN, ±Infinity e forme estranee no', () => {
    for (const v of [0, -5, 2 ** 53 + 2, 9e19, -(2 ** 60), 1e21, Number.MAX_VALUE, [0, 2], [3, 'nodo_1']]) expect(isDecisionValue(v)).toBe(true);
    const bad: unknown[] = [NaN, Infinity, -Infinity, 1.5, '5', null, true, {}, [], [1], [1, 2, 3], [-1, 'A'], [1.5, 2], [2 ** 53, 3], [0, 2 ** 53], [0, NaN], [0, 'x'.repeat(41)], [0, null]];
    for (const v of bad) expect(isDecisionValue(v), JSON.stringify(v) ?? String(v)).toBe(false);
    const key = 'AAAAAAAAAAAAAAAAAAAAAA';
    for (const v of bad) expect(parseDecisions({ [key]: v })).toBeNull();
    expect(parseDecisions({ [key]: 9e19 })?.get(key)).toBe(9e19);
  });

  it('decide: un intero oltre MAX_SAFE_INTEGER passa da JSON e torna identico; un valore non finito non viene registrato', () => {
    const saved: string[] = [];
    const ctx = (persist: (json: string) => boolean) =>
      ({ action: { id: 'act' }, idem: { runKey: 'r', counts: new Map(), decisions: new Map(), root: newRootFrame(), persist } }) as unknown as RunCtx;
    const big = bigValue(0.37);
    expect(Number.isSafeInteger(big)).toBe(false);
    const c1 = ctx((j) => (saved.push(j), true));
    expect(decide(c1, null, () => big, () => true)).toBe(big);
    // Round-trip: il JSON scritto, riletto, dà lo stesso numero e lo stesso registro.
    const back = parseDecisions((JSON.parse(saved[0]!) as Record<string, unknown>));
    expect(back).not.toBeNull();
    expect([...back!.values()]).toEqual([big]);
    // Un secondo contesto con il registro ricaricato riusa il valore senza calcolare né scrivere.
    const c2 = ctx(() => {
      throw new Error('nessuna scrittura attesa');
    });
    c2.idem.decisions = back!;
    const compute = vi.fn(() => 1);
    expect(decide(c2, null, compute, (v) => v === big)).toBe(big);
    expect(compute).not.toHaveBeenCalled();
    // NaN e ±Infinity: errore prima di scrivere e prima di restituire il valore.
    for (const v of [NaN, Infinity, -Infinity]) {
      const persist = vi.fn(() => true);
      expect(() => decide(ctx(persist), null, () => v, () => true)).toThrow(/non registrabile/);
      expect(persist).not.toHaveBeenCalled();
    }
    // Senza persistenza il calcolo resta quello di prima, qualunque valore produca.
    expect(decide(ctx(null as unknown as (j: string) => boolean), null, () => Infinity, () => true)).toBe(Infinity);
  });

  it('random_number oltre MAX_SAFE_INTEGER: primo tentativo regolare, il nuovo tentativo ripete lo stesso valore', async () => {
    const a = await action({ name: 'r1 grande', maxAttempts: 2, retryDelayMs: 300_000, subActions: [node('n', 'core.random_number', { name: 'n', min: BIG_MIN, max: BIG_MAX }), boom()] });
    const expected = bigValue(0.25);
    expect(Number.isSafeInteger(expected)).toBe(false);
    forceRandom(0.25);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    // Il primo tentativo fallisce solo per il nodo finale, non per la decisione.
    const [first, retryQueued] = runs(a);
    expect(first!.error).toBe('errore dopo l’effetto');
    expect(argsOf(first!).n).toBe(expected);
    expect(Object.values(argsOf(retryQueued!).__decisions as object)).toEqual([expected]);
    rnd.fallback = 0.75;
    releaseQueued(a);
    await waitUntil(settled(a, 2), 10_000);
    const r = runs(a);
    expect(r.map((x) => x.error)).toEqual(['errore dopo l’effetto', 'errore dopo l’effetto']);
    expect(argsOf(r[1]!).n).toBe(expected);
    expect(argsOf(r[1]!).n).not.toBe(bigValue(0.75));
  });
});

describe('R-2 — maxAttempts ridotto con un nuovo tentativo già in coda', () => {
  it('il nuovo tentativo ripete la decisione originale; poi un’esecuzione nuova con maxAttempts 1 non scrive nulla; debugger invariato', async () => {
    const a = await action({ name: 'r2 ridotto', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', 'twitch:r2', 10), add('B', 'twitch:r2', 50)]), boom()] });
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    // 1. Primo tentativo con maxAttempts 2: decisione salvata e passata al nuovo tentativo.
    expect(balance('twitch:r2')).toBe(10);
    const queued = runs(a)[1]!;
    expect(queued.status).toBe('queued');
    expect(Object.values(argsOf(queued).__decisions as object)).toEqual([[0, 'A']]);
    // 2. Configurazione ridotta prima del nuovo tentativo.
    await editAction(a, (x) => {
      x.maxAttempts = 1;
    });
    // 3. Il nuovo tentativo riusa A senza nuova estrazione (0.9 sceglierebbe B), senza scrivere.
    const spy = vi.spyOn(store(), 'saveDecisions');
    rnd.fallback = 0.9;
    releaseQueued(a);
    await waitUntil(settled(a, 2), 10_000);
    const r = runs(a);
    expect(r.map((x) => [x.status, x.attempt, x.error])).toEqual([
      ['failed', 1, 'errore dopo l’effetto'],
      ['failed', 2, 'errore dopo l’effetto'],
    ]);
    expect(balance('twitch:r2')).toBe(10);
    expect(ledger('twitch:r2')).toEqual([{ delta: 10, idem_key: `sa:${r[0]!.id}:${a}:A:1` }]);
    expect(spy).not.toHaveBeenCalled();
    // 4. Esecuzione nuova con maxAttempts 1: nessuna scrittura, scelta libera (B), nessun nuovo tentativo.
    await manualRun(a);
    await waitUntil(settled(a, 3), 10_000);
    expect(spy).not.toHaveBeenCalled();
    expect(balance('twitch:r2')).toBe(60);
    expect(runs(a)).toHaveLength(3);
    expect('__decisions' in argsOf(runs(a)[2]!)).toBe(false);
    // 5. Debugger (con e senza simulazione): nessuna scrittura, esecuzione completata.
    await editAction(a, (x) => {
      x.subActions = (x.subActions as unknown[]).slice(0, 1);
    });
    for (const simulate of [true, false]) {
      const d = await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a}/debug`, { simulate, args: {} });
      expect(d.status).toBeLessThan(300);
    }
    await waitUntil(settled(a, 5), 10_000);
    expect(runs(a).slice(3).map((x) => [x.source.startsWith('debug:'), x.status])).toEqual([
      [true, 'done'],
      [true, 'done'],
    ]);
    expect(spy).not.toHaveBeenCalled();
  });
});

// Ultimo: lascia il secondo tentativo in corso, lo interrompe la chiusura del server in afterAll.
describe('R-1 — ripresa dopo un arresto improvviso', () => {
  it('il registro con un intero oltre MAX_SAFE_INTEGER viene ricaricato dalla riga interrotta e ripetuto', async () => {
    const a = await action({
      name: 'r1 ripresa',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [node('n', 'core.random_number', { name: 'n', min: BIG_MIN, max: BIG_MAX }), node('gs', 'core.global_set', { name: 'r1_big_%attempt%', value: '%n%' }), node('wait', 'core.delay', { ms: '60000' }), boom()],
    });
    const expected = bigValue(0.4);
    forceRandom(0.4);
    await manualRun(a);
    await waitUntil(() => globalValue('r1_big_1') !== undefined, 10_000);
    const first = runs(a)[0]!;
    expect(first.status).toBe('running');
    expect(Object.values(argsOf(first).__decisions as object)).toEqual([expected]);
    // Arresto improvviso simulato: la riga resta "running" con il registro salvato.
    const persisted = first.args;
    await srv.close();
    const d = new Database(join(dir, 'streamforge.db'));
    d.run('DELETE FROM automation_runs WHERE action_id = ? AND id <> ?', [a, first.id]);
    d.run("UPDATE automation_runs SET status = 'running', args = ?, finished_at = NULL, error = NULL WHERE id = ?", [persisted, first.id]);
    d.close();
    forceRandom(0.9);
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await waitUntil(() => globalValue('r1_big_2') !== undefined, 10_000);
    expect(runs(a).map((x) => [x.status, x.attempt])).toEqual([
      ['interrupted', 1],
      ['running', 2],
    ]);
    expect(globalValue('r1_big_2')).toBe(globalValue('r1_big_1'));
    expect(Number(globalValue('r1_big_2'))).toBe(expected);
    expect(Number(globalValue('r1_big_2'))).not.toBe(bigValue(0.9));
  });
});
