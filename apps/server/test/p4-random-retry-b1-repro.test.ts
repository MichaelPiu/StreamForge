import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// B-1 (riprodotto nello Step 4.4.7b, corretto nella 4.4.7d): le scelte casuali del motore erano
// rifatte a ogni tentativo, quindi un ramo diverso con una chiave diversa produceva due effetti per
// un'unica esecuzione logica. Ora le decisioni sono registrate per esecuzione (`__decisions`) e
// riusate nei nuovi tentativi e nella ripresa. Stessi scenari, attese corrette («CORRETTO (era DIFETTO)»).
// Scelte deterministiche: Math.random è forzato con vi.spyOn (gli id ULID usano crypto, non Math.random).

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledger = (user: string) => db().all<{ delta: number; idem_key: string | null }>("SELECT delta, idem_key FROM points_ledger WHERE user = ? AND currency = 'points' AND kind <> 'admin' ORDER BY created_at, id", [user]);
const store = () => srv.sf.modules.automation!.store;
const runs = (actionId: string) => db().all<{ id: string; status: string; attempt: number; source: string; args: string }>('SELECT id, status, attempt, source, args FROM automation_runs WHERE action_id = ? ORDER BY attempt, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
const finalArgs = (actionId: string) => runs(actionId).map((r) => JSON.parse(r.args) as Record<string, unknown>);

const node = (id: string, type: string, params: Record<string, unknown>, children?: unknown[]) => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });
const boom = (id = 'boom') => node(id, 'core.fail', { message: 'errore dopo l’effetto' });

const created: string[] = [];
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { queueId: 'default', ...body });
  expect(r.status).toBe(201);
  created.push(r.body.id);
  return r.body.id;
}
async function manualRun(actionId: string): Promise<void> {
  expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${actionId}/run`, { args: {} })).status).toBe(202);
}
async function restart(): Promise<void> {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}

/** Valore restituito da Math.random: con due rami di peso 1, < 0.5 sceglie il primo, ≥ 0.5 il secondo. */
let forced = 0.1;
afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of created.splice(0)) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});

beforeAll(async () => {
  dir = tempDir('sf-b1-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  expect((await call(srv.base, s, 'PUT', '/api/v1/community/settings', { earning: { enabled: false } })).status).toBe(200);
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

/**
 * Primo tentativo con `first`; poi, a decisioni già persistite e nuovo tentativo in coda (ritardo 5 minuti, quindi fermo),
 * il generatore passa a `second` e il test rilascia il nuovo tentativo (`not_before = 0` + `pump`). Nessuna attesa temporale:
 * se il nuovo tentativo estraesse di nuovo, con `second` sceglierebbe altro e `saveDecisions` sarebbe chiamata.
 */
async function twoAttempts(a: string, first: number, second: number): Promise<void> {
  forced = first;
  vi.spyOn(Math, 'random').mockImplementation(() => forced);
  await manualRun(a);
  await waitUntil(() => runs(a).length === 2, 10_000);
  const [done, queued] = runs(a) as [ReturnType<typeof runs>[number], ReturnType<typeof runs>[number]];
  expect(done.status).toBe('failed');
  expect(queued.status).toBe('queued');
  // Il registro è già nella riga del nuovo tentativo: la scrittura è avvenuta prima del rilascio.
  expect(Object.keys((JSON.parse(queued.args) as { __decisions?: object }).__decisions ?? {}).length).toBeGreaterThan(0);
  const spy = vi.spyOn(store(), 'saveDecisions');
  forced = second;
  db().run('UPDATE automation_runs SET not_before = 0 WHERE id = ?', [queued.id]);
  srv.sf.modules.automation!.engine.pump();
  await waitUntil(settled(a, 2), 10_000);
  expect(spy).not.toHaveBeenCalled(); // nessuna nuova scelta registrata dal nuovo tentativo
  expect(runs(a).map((x) => [x.status, x.attempt])).toEqual([['failed', 1], ['failed', 2]]);
  expect((JSON.parse(runs(a)[1]!.args) as Record<string, unknown>).__runKey).toBe(runs(a)[0]!.id);
}

describe('B-1 — logic.group con random: true', () => {
  it('CORRETTO (era DIFETTO): points.add — tentativo 1 sceglie A (+10), il tentativo 2 forzato su B ripete A → saldo 10', async () => {
    const a = await action({
      name: 'b1 gruppo points',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [node('g', 'logic.group', { random: true }, [node('A', 'points.add', { user: 'twitch:b1p', amount: '10' }), node('B', 'points.add', { user: 'twitch:b1p', amount: '50' })]), boom()],
    });
    await twoAttempts(a, 0.1, 0.9);
    const run0 = runs(a)[0]!.id;
    expect(balance('twitch:b1p')).toBe(10);
    expect(ledger('twitch:b1p')).toEqual([{ delta: 10, idem_key: `sa:${run0}:${a}:A:1` }]);
    // Il registro resta interno: non compare negli argomenti finali.
    expect(finalArgs(a).every((x) => !('__decisions' in x))).toBe(true);
  });

  it('CORRETTO (era DIFETTO): community.add_points — stesso scenario, saldo 10 e secondo esito «duplicato»', async () => {
    const a = await action({
      name: 'b1 gruppo community',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [node('g', 'logic.group', { random: true }, [node('A', 'community.add_points', { user: 'twitch:b1c', amount: '10' }), node('B', 'community.add_points', { user: 'twitch:b1c', amount: '50' })]), boom()],
    });
    await twoAttempts(a, 0.1, 0.9);
    const run0 = runs(a)[0]!.id;
    expect(balance('twitch:b1c')).toBe(10);
    expect(ledger('twitch:b1c')).toEqual([{ delta: 10, idem_key: `auto:sa:${run0}:${a}:A:1` }]);
    expect(finalArgs(a).map((x) => [x.pointsOk, x.pointsDuplicate])).toEqual([
      [true, false],
      [true, true],
    ]);
  });

  it('controllo: stessa scelta in entrambi i tentativi → un solo effetto (la chiave per nodo protegge)', async () => {
    const a = await action({
      name: 'b1 gruppo stessa scelta',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [node('g', 'logic.group', { random: true }, [node('A', 'community.add_points', { user: 'twitch:b1s', amount: '10' }), node('B', 'points.add', { user: 'twitch:b1s', amount: '50' })]), boom()],
    });
    await twoAttempts(a, 0.1, 0.1);
    expect(balance('twitch:b1s')).toBe(10);
    expect(finalArgs(a).map((x) => x.pointsDuplicate)).toEqual([false, true]);
  });
});

describe('B-1 — azione con random (scelta al livello principale)', () => {
  it('CORRETTO (era DIFETTO): due gruppi, ciascuno con il proprio accredito e l’errore → saldo 10', async () => {
    const a = await action({
      name: 'b1 top-level',
      random: true,
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [
        node('gA', 'logic.group', {}, [node('A', 'points.add', { user: 'twitch:b1t', amount: '10' }), boom('boomA')]),
        node('gB', 'logic.group', {}, [node('B', 'community.add_points', { user: 'twitch:b1t', amount: '50' }), boom('boomB')]),
      ],
    });
    await twoAttempts(a, 0.1, 0.9);
    const run0 = runs(a)[0]!.id;
    expect(balance('twitch:b1t')).toBe(10);
    expect(ledger('twitch:b1t').map((x) => x.idem_key)).toEqual([`sa:${run0}:${a}:A:1`]);
  });
});

describe('B-1 — macro con gruppo casuale', () => {
  it('CORRETTO (era DIFETTO): la scelta dentro la macro resta la stessa tra i tentativi del chiamante → saldo 10', async () => {
    const m = await action({
      name: 'b1 macro',
      kind: 'macro',
      subActions: [node('g', 'logic.group', { random: true }, [node('A', 'points.add', { user: 'twitch:b1m', amount: '10' }), node('B', 'points.add', { user: 'twitch:b1m', amount: '50' })])],
    });
    const a = await action({ name: 'b1 chiama macro', maxAttempts: 2, retryDelayMs: 300_000, subActions: [node('c', 'core.call_macro', { macroId: m }), boom()] });
    await twoAttempts(a, 0.1, 0.9);
    const run0 = runs(a)[0]!.id;
    expect(balance('twitch:b1m')).toBe(10);
    // Le chiavi portano l'id della macro e il runKey del chiamante (formato 4.4.7 invariato).
    expect(ledger('twitch:b1m').map((x) => x.idem_key)).toEqual([`sa:${run0}:${m}:A:1`]);
  });
});

describe('B-1 — ripresa dopo un riavvio', () => {
  it('CORRETTO (era DIFETTO): tentativo interrotto e ripreso dopo il riavvio con generatore diverso → stessa scelta, saldo 10', async () => {
    const a = await action({
      name: 'b1 riavvio',
      maxAttempts: 3,
      retryDelayMs: 300_000,
      subActions: [node('g', 'logic.group', { random: true }, [node('A', 'points.add', { user: 'twitch:b1r', amount: '10' }), node('B', 'points.add', { user: 'twitch:b1r', amount: '50' })]), boom()],
    });
    forced = 0.1;
    vi.spyOn(Math, 'random').mockImplementation(() => forced);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000); // il secondo tentativo attende 5 minuti
    expect(balance('twitch:b1r')).toBe(10);
    // Stato lasciato da un processo terminato mentre il secondo tentativo era in esecuzione.
    db().run("UPDATE automation_runs SET status = 'running' WHERE id = ?", [runs(a)[1]!.id]);
    forced = 0.9;
    await restart();
    await waitUntil(settled(a, 3), 10_000);
    const r = runs(a);
    expect(r.map((x) => [x.status, x.attempt, x.source.split(':')[0]])).toEqual([
      ['failed', 1, 'manual'],
      ['interrupted', 2, 'retry'],
      ['failed', 3, 'retry'],
    ]);
    expect((JSON.parse(r[2]!.args) as Record<string, unknown>).__runKey).toBe(r[0]!.id);
    expect(balance('twitch:b1r')).toBe(10);
    expect(ledger('twitch:b1r').map((x) => x.idem_key)).toEqual([`sa:${r[0]!.id}:${a}:A:1`]);
  });
});

describe('I-1 — valori casuali usati come argomento', () => {
  it('CORRETTO (era I-1): core.random_number come importo è ripetuto nel nuovo tentativo, nessun falso conflitto', async () => {
    const a = await action({
      name: 'b1 numero casuale',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [
        node('rn', 'core.random_number', { name: 'n', min: '1', max: '100' }),
        node('P', 'points.add', { user: 'twitch:b1n', amount: '%n%' }),
        node('C', 'community.add_points', { user: 'twitch:b1n', amount: '%n%' }),
        boom(),
      ],
    });
    // 0.1 → n = 11; il secondo tentativo (forzato a 0.9, che darebbe 91) ripete 11.
    await twoAttempts(a, 0.1, 0.9);
    expect(finalArgs(a).map((x) => x.n)).toEqual([11, 11]);
    expect(balance('twitch:b1n')).toBe(22);
    expect(ledger('twitch:b1n').map((x) => x.delta)).toEqual([11, 11]);
    expect(finalArgs(a).map((x) => [x.pointsOk, x.pointsDuplicate, x.pointsError])).toEqual([
      [true, false, ''],
      [true, true, ''],
    ]);
  });
});
