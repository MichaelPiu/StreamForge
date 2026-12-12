import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { MAX_DECISIONS } from '../src/modules/automation/engine.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.4.7d — Decisioni casuali ripetibili nei nuovi tentativi (`__decisions`).
// Math.random è sempre forzato (coda di valori, poi un valore di riserva): nessun test si affida al caso.
// Con due figli di peso 1: valore < 0.5 → primo figlio, ≥ 0.5 → secondo.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const store = () => srv.sf.modules.automation!.store;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledger = (user: string) => db().all<{ delta: number; idem_key: string | null }>("SELECT delta, idem_key FROM points_ledger WHERE user = ? AND currency = 'points' AND kind <> 'admin' ORDER BY created_at, id", [user]);
type Run = { id: string; status: string; attempt: number; source: string; args: string; error: string | null; started_at: number | null; finished_at: number | null };
const runs = (actionId: string) => db().all<Run>('SELECT id, status, attempt, source, args, error, started_at, finished_at FROM automation_runs WHERE action_id = ? ORDER BY queued_at, rowid', [actionId]);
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

/**
 * Generatore forzato: prima i valori in coda, poi `rnd.fallback`. Gli esiti si verificano sugli effetti
 * (saldo, registro, variabili), non sul numero di chiamate: anche altro codice usa Math.random.
 */
/** Rende eseguibili i nuovi tentativi in coda (ritardo 5 minuti, quindi fermi) solo quando il test lo decide. */
function release(...actionIds: string[]): void {
  for (const id of actionIds) db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [id]);
  srv.sf.modules.automation!.engine.pump();
}

/** Cancello di prova: i rami che lo raggiungono attendono finché il test non lo apre (ordine di arrivo deciso dal test, senza timer). */
const gates = new Map<string, { open: boolean; waiters: (() => void)[] }>();
const gateWaiting = (name: string) => gates.get(name)?.waiters.length ?? 0;
function armGate(name: string): void {
  gates.set(name, { open: false, waiters: [] });
}
function openGate(name: string): void {
  const g = gates.get(name)!;
  g.open = true;
  for (const r of g.waiters.splice(0)) r();
}

const rnd = { queue: [] as number[], fallback: 0.1 };
function forceRandom(fallback: number, queue: number[] = []): void {
  rnd.fallback = fallback;
  rnd.queue = queue;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    return rnd.queue.length ? rnd.queue.shift()! : rnd.fallback;
  });
}

beforeAll(async () => {
  dir = tempDir('sf-decisions-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  srv.sf.modules.automation!.engine.register(
    'test.gate',
    async (_ctx, p) => {
      const g = gates.get(String(p.name));
      if (!g) throw new Error('cancello non armato');
      if (!g.open) await new Promise<void>((res) => g.waiters.push(res));
    },
    { category: 'Prova', label: 'Cancello', params: [{ key: 'name', label: 'Nome', kind: 'text' }] },
  );
  expect((await call(srv.base, s, 'PUT', '/api/v1/community/settings', { earning: { enabled: false } })).status).toBe(200);
});

afterEach(async () => {
  vi.restoreAllMocks();
  gates.clear();
  for (const id of created.splice(0).reverse()) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

/**
 * Primo tentativo con il generatore `first`; a decisioni persistite e nuovo tentativo in coda, generatore `second` e
 * rilascio del nuovo tentativo. Una nuova estrazione nel nuovo tentativo chiamerebbe `saveDecisions`: non deve accadere.
 */
async function twoAttempts(a: string, first: number | number[], second: number, total = 2): Promise<void> {
  forceRandom(Array.isArray(first) ? 0.5 : first, Array.isArray(first) ? [...first] : []);
  await manualRun(a);
  await waitUntil(() => runs(a).length === 2, 10_000);
  expect(runs(a)[1]).toMatchObject({ status: 'queued', attempt: 2 });
  expect(Object.keys((argsOf(runs(a)[1]!).__decisions ?? {}) as object).length).toBeGreaterThan(0);
  const spy = vi.spyOn(store(), 'saveDecisions');
  rnd.queue = [];
  rnd.fallback = second;
  release(a);
  await waitUntil(settled(a, total), 15_000);
  expect(spy).not.toHaveBeenCalled();
}

describe('Strutture: gruppi annidati, cicli, nuovi tentativi multipli', () => {
  it('gruppi casuali annidati: entrambe le decisioni sono ripetute', async () => {
    const a = await action({
      name: 'dec annidati',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [randomGroup('outer', [randomGroup('inner', [add('A', 'twitch:dn', 10), add('B', 'twitch:dn', 50)]), add('C', 'twitch:dn', 1000)]), boom()],
    });
    // Tentativo 1: esterno → inner (0.1), interno → B (0.9). Al nuovo tentativo 0.9 sceglierebbe C all'esterno.
    await twoAttempts(a, [0.1, 0.9], 0.9);
    expect(runs(a).map((x) => x.status)).toEqual(['failed', 'failed']);
    expect(balance('twitch:dn')).toBe(50);
    expect(ledger('twitch:dn')).toHaveLength(1);
  });

  it('ciclo: una decisione per iterazione, ripetute nell’ordine', async () => {
    const a = await action({
      name: 'dec ciclo',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [node('loop', 'logic.repeat', { count: '3' }, [randomGroup('g', [add('A', 'twitch:dl', 1), add('B', 'twitch:dl', 100)])]), boom()],
    });
    await twoAttempts(a, [0.1, 0.9, 0.1], 0.9);
    expect(balance('twitch:dl')).toBe(1 + 100 + 1);
    const run0 = runs(a)[0]!.id;
    expect(ledger('twitch:dl').map((x) => x.idem_key)).toEqual([`sa:${run0}:${a}:A:1`, `sa:${run0}:${a}:B:1`, `sa:${run0}:${a}:A:2`]);
  });

  it('tre tentativi: decisione presa nel secondo, ripetuta nel terzo insieme a quella del primo', async () => {
    const failOn = (id: string, n: number) => node(id, 'logic.if', { left: '%attempt%', op: 'eq', right: String(n) }, [boom(`${id}x`)]);
    const a = await action({
      name: 'dec tre tentativi',
      maxAttempts: 3,
      retryDelayMs: 300_000,
      subActions: [randomGroup('g1', [add('A1', 'twitch:d3', 10), add('B1', 'twitch:d3', 50)]), failOn('f1', 1), randomGroup('g2', [add('C', 'twitch:d3', 1), add('D', 'twitch:d3', 5)]), failOn('f2', 2)],
    });
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    rnd.fallback = 0.9; // tentativo 2: g1 ripetuto (A1), g2 nuovo → D
    release(a);
    await waitUntil(() => runs(a).length === 3, 10_000);
    expect(Object.keys(argsOf(runs(a)[2]!).__decisions as object)).toHaveLength(2); // g1 e g2 registrate prima del terzo
    rnd.fallback = 0.1; // tentativo 3: g1 e g2 ripetuti
    const spy3 = vi.spyOn(store(), 'saveDecisions');
    release(a);
    await waitUntil(settled(a, 3), 15_000);
    expect(spy3).not.toHaveBeenCalled();
    expect(runs(a).map((x) => x.status)).toEqual(['failed', 'failed', 'done']);
    expect(balance('twitch:d3')).toBe(15);
    expect(ledger('twitch:d3').map((x) => x.delta)).toEqual([10, 5]);
  });
});

describe('Valori casuali', () => {
  it('core.random_choice e file.read_lines casuale sono ripetuti nel nuovo tentativo', async () => {
    mkdirSync(join(dir, 'files'), { recursive: true });
    writeFileSync(join(dir, 'files', 'righe.txt'), 'l1\nl2\nl3\nl4\n');
    const a = await action({
      name: 'dec valori',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [node('c', 'core.random_choice', { name: 'scelta', options: 'x\ny\nz' }), node('f', 'file.read_lines', { path: 'righe.txt', mode: 'random', into: 'riga' }), boom()],
    });
    await twoAttempts(a, 0.1, 0.9);
    expect(runs(a).map((x) => [argsOf(x).scelta, argsOf(x).riga])).toEqual([
      ['x', 'l1'],
      ['x', 'l1'],
    ]);
  });
});

describe('Errori: decisione non più valida, salvataggio non riuscito, limite', () => {
  it('figlio scelto rimosso tra i tentativi: errore esplicito, nessuna nuova estrazione, nessun effetto', async () => {
    const a = await action({ name: 'dec non valida', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', 'twitch:dv', 10), add('B', 'twitch:dv', 50)]), boom()] });
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    await editAction(a, (x) => {
      const g = (x.subActions as { children: { id: string }[] }[])[0]!;
      g.children = g.children.filter((c) => c.id !== 'A');
    });
    release(a);
    await waitUntil(settled(a, 2), 10_000);
    expect(runs(a)[1]!.error).toMatch(/non più valida/);
    expect(balance('twitch:dv')).toBe(10);
    expect(ledger('twitch:dv')).toHaveLength(1);
  });

  it.each([
    ['eccezione', () => { throw new Error('disco pieno'); }],
    ['nessuna riga aggiornata', () => false],
  ])('saveDecisions non riuscito (%s): il ramo non parte, il nuovo tentativo sceglie e produce un solo effetto', async (_label, impl) => {
    const a = await action({ name: 'dec salvataggio', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', 'twitch:ds', 10), add('B', 'twitch:ds', 50)])] });
    const user = 'twitch:ds';
    const before = balance(user);
    const spy = vi.spyOn(store(), 'saveDecisions').mockImplementationOnce(impl as () => boolean);
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    expect(runs(a)[0]!.error).toMatch(/non salvata/);
    expect(balance(user)).toBe(before);
    rnd.fallback = 0.9;
    release(a);
    await waitUntil(settled(a, 2), 10_000);
    expect(runs(a).map((x) => x.status)).toEqual(['failed', 'done']);
    expect(balance(user)).toBe(before + 50);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it(`limite di ${MAX_DECISIONS} decisioni: la successiva fallisce prima di eseguire il nodo`, async () => {
    const a = await action({
      name: 'dec limite',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      timeoutMs: 120_000,
      subActions: [node('loop', 'logic.repeat', { count: String(MAX_DECISIONS + 1) }, [randomGroup('g', [add('A', 'twitch:dmax', 1), add('B', 'twitch:dmax', 1)])])],
    });
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 60_000);
    release(a);
    await waitUntil(settled(a, 2), 60_000);
    const r = runs(a);
    expect(r.map((x) => x.status)).toEqual(['failed', 'failed']);
    for (const x of r) expect(x.error).toMatch(new RegExp(`Limite di ${MAX_DECISIONS} decisioni`));
    // Primo tentativo: 500 effetti; il secondo ripete le 500 decisioni (duplicati) e si ferma di nuovo.
    expect(balance('twitch:dmax')).toBe(MAX_DECISIONS);
    expect(ledger('twitch:dmax')).toHaveLength(MAX_DECISIONS);
    if (process.env.SF_PERF) console.info(`[perf] ${MAX_DECISIONS} decisioni: tentativo 1 ${r[0]!.finished_at! - r[0]!.started_at!} ms, tentativo 2 (ripetute) ${r[1]!.finished_at! - r[1]!.started_at!} ms`);
  }, 90_000);
});

describe('Ambito della persistenza', () => {
  it('maxAttempts 1: nessuna scrittura, comportamento invariato', async () => {
    const a = await action({ name: 'dec un tentativo', maxAttempts: 1, subActions: [randomGroup('g', [add('A', 'twitch:d1', 10), add('B', 'twitch:d1', 50)]), node('n', 'core.random_number', { name: 'n', min: '1', max: '6' })] });
    const spy = vi.spyOn(store(), 'saveDecisions');
    forceRandom(0.9);
    await manualRun(a);
    await waitUntil(settled(a, 1), 10_000);
    expect(spy).not.toHaveBeenCalled();
    expect(balance('twitch:d1')).toBe(50);
    expect(argsOf(runs(a)[0]!).n).toBe(6);
  });

  it.each([true, false])('debugger (simulate %s): nessuna scrittura', async (simulate) => {
    const a = await action({ name: `dec debug ${simulate}`, maxAttempts: 3, subActions: [randomGroup('g', [add('A', 'twitch:ddbg', 10), add('B', 'twitch:ddbg', 50)])] });
    const spy = vi.spyOn(store(), 'saveDecisions');
    forceRandom(0.1);
    const r = await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a}/debug`, { simulate, args: { __decisions: '{"x":[0,"B"]}' } });
    expect(r.status).toBeLessThan(300);
    await waitUntil(settled(a, 1), 10_000);
    expect(runs(a)[0]!.source).toMatch(/^debug:/);
    expect(runs(a)[0]!.status).toBe('done');
    expect(spy).not.toHaveBeenCalled();
  });

  it('argomenti riservati: __decisions da API e da core.set_argument non influiscono; le API non lo mostrano', async () => {
    const a = await action({
      name: 'dec riservati',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [node('s', 'core.set_argument', { name: '__decisions', value: '{"AAAAAAAAAAAAAAAAAAAAAA":[1,"B"]}' }), randomGroup('g', [add('A', 'twitch:dr', 10), add('B', 'twitch:dr', 50)]), boom()],
    });
    forceRandom(0.1);
    await manualRun(a, { __decisions: '{"AAAAAAAAAAAAAAAAAAAAAA":[1,"B"]}' });
    await waitUntil(() => runs(a).length === 2, 10_000);
    const retry = runs(a)[1]!;
    // Nella riga del nuovo tentativo c'è il registro vero (una decisione, non quello iniettato)…
    expect(Object.values(argsOf(retry).__decisions as object)).toEqual([[0, 'A']]);
    // …ma le API non lo espongono.
    const dto = await call<{ args: Record<string, unknown> }>(srv.base, s, 'GET', `/api/v1/automation/runs/${retry.id}`);
    expect(dto.status).toBe(200);
    expect('__decisions' in dto.body.args).toBe(false);
    expect(dto.body.args.__runKey).toBe(runs(a)[0]!.id);
    rnd.fallback = 0.9;
    const spyR = vi.spyOn(store(), 'saveDecisions');
    release(a);
    await waitUntil(settled(a, 2), 10_000);
    expect(spyR).not.toHaveBeenCalled();
    expect(balance('twitch:dr')).toBe(10);
  });

  it('azione concatenata: decide da sé, anche quando parte dal nuovo tentativo del chiamante', async () => {
    const q = await action({ name: 'dec concatenata', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('C', 'twitch:dc', 1), add('D', 'twitch:dc', 5)]), boom()] });
    const p = await action({ name: 'dec chiamante', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', 'twitch:dc', 10), add('B', 'twitch:dc', 50)]), node('q', 'core.run_action', { actionId: q, wait: false }), boom()] });
    forceRandom(0.1);
    await manualRun(p);
    await waitUntil(() => runs(p).length === 2 && runs(q).length === 2, 10_000);
    rnd.fallback = 0.9;
    release(p, q); // il nuovo tentativo di P avvia una nuova esecuzione di Q, che a sua volta mette in coda il proprio nuovo tentativo
    await waitUntil(() => runs(q).length === 4 && runs(q).some((x) => x.status === 'queued'), 10_000);
    release(q);
    await waitUntil(() => settled(p, 2)() && settled(q, 4)(), 20_000);
    // P: A una volta. Q del primo tentativo: C (ripetuto nel suo nuovo tentativo).
    // Q avviata dal nuovo tentativo di P: esecuzione nuova, sceglie D (0.9), ripetuto.
    expect(balance('twitch:dc')).toBe(10 + 1 + 5);
    expect(ledger('twitch:dc')).toHaveLength(3);
  });

  it('rimessa in coda: esecuzione nuova, decisioni nuove', async () => {
    const a = await action({ name: 'dec rimessa', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', 'twitch:dq', 10), add('B', 'twitch:dq', 50)]), boom()] });
    await twoAttempts(a, 0.1, 0.1);
    expect(balance('twitch:dq')).toBe(10);
    rnd.fallback = 0.9;
    expect((await call(srv.base, s, 'POST', `/api/v1/automation/runs/${runs(a)[0]!.id}/requeue`)).status).toBe(200);
    await waitUntil(() => runs(a).length === 4 && runs(a).some((x) => x.status === 'queued'), 10_000);
    release(a);
    await waitUntil(settled(a, 4), 15_000);
    expect(balance('twitch:dq')).toBe(60);
    expect(ledger('twitch:dq')).toHaveLength(2);
  });

  it('isolamento: due esecuzioni della stessa azione tengono ciascuna le proprie decisioni', async () => {
    const a = await action({ name: 'dec isolamento', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', '%who%', 10), add('B', '%who%', 50)]), boom()] });
    forceRandom(0.1);
    await manualRun(a, { who: 'twitch:iso1' });
    await waitUntil(() => runs(a).length === 2, 10_000);
    rnd.fallback = 0.9;
    await manualRun(a, { who: 'twitch:iso2' });
    await waitUntil(() => runs(a).length === 4, 10_000);
    // Ritiro il generatore su 0.1: un nuovo tentativo di iso2 che estraesse di nuovo sceglierebbe A, uno di iso1 con 0.9 sceglierebbe B.
    const spyI = vi.spyOn(store(), 'saveDecisions');
    release(a);
    await waitUntil(settled(a, 4), 15_000);
    expect(spyI).not.toHaveBeenCalled();
    expect(balance('twitch:iso1')).toBe(10);
    expect(balance('twitch:iso2')).toBe(50);
  });
});

describe('Rami paralleli', () => {
  it('stessa macro in due rami paralleli con ordine di arrivo invertito al nuovo tentativo: ogni ramo ritrova la propria decisione', async () => {
    const m = await action({
      name: 'dec macro parallela',
      kind: 'macro',
      inputs: [{ name: 'who', required: true }],
      subActions: [randomGroup('g', [node('A', 'core.global_set', { name: 'dec_par_%who%', value: 'A' }), node('B', 'core.global_set', { name: 'dec_par_%who%', value: 'B' })])],
    });
    // Ogni ramo attende un cancello aperto dal test, chiama la macro e segna il tentativo in cui ha finito.
    const branch = (who: string) => node(`b${who}`, 'logic.group', {}, [node(`g${who}`, 'test.gate', { name: who }), node(`c${who}`, 'core.call_macro', { macroId: m, inputs: `{"who": "${who}"}` }), node(`d${who}`, 'core.global_set', { name: `dec_done_${who}`, value: '%attempt%' })]);
    const a = await action({ name: 'dec parallelo', maxAttempts: 2, retryDelayMs: 300_000, subActions: [node('par', 'logic.group', { concurrent: true }, [branch('x'), branch('y')]), boom()] });
    const done = (who: string) => String(globalValue(`dec_done_${who}`)); // il valore è salvato come numero
    armGate('x');
    armGate('y');
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => gateWaiting('x') === 1 && gateWaiting('y') === 1, 10_000);
    // Tentativo 1: x arriva per primo e decide A (0.1); poi y decide B (0.9).
    openGate('x');
    await waitUntil(() => done('x') === '1', 10_000);
    rnd.fallback = 0.9;
    openGate('y');
    await waitUntil(() => runs(a).length === 2, 10_000);
    expect([globalValue('dec_par_x'), globalValue('dec_par_y')]).toEqual(['A', 'B']);
    // Nuovo tentativo con ordine invertito: y raggiunge la macro per primo. Un'estrazione nuova darebbe 0.1 a y (A).
    armGate('x');
    armGate('y');
    rnd.fallback = 0.1;
    const spy = vi.spyOn(store(), 'saveDecisions');
    release(a);
    await waitUntil(() => gateWaiting('x') === 1 && gateWaiting('y') === 1, 10_000);
    openGate('y');
    await waitUntil(() => done('y') === '2', 10_000);
    openGate('x');
    await waitUntil(settled(a, 2), 10_000);
    expect(done('x')).toBe('2');
    expect([globalValue('dec_par_x'), globalValue('dec_par_y')]).toEqual(['A', 'B']);
    expect(spy).not.toHaveBeenCalled();
  });

  it('id duplicati tra rami paralleli: la scelta ambigua fallisce prima dell’effetto (anche al nuovo tentativo)', async () => {
    const dup = () => randomGroup('dup', [add('dA', 'twitch:damb', 10), add('dB', 'twitch:damb', 50)]);
    const a = await action({ name: 'dec ambigua', maxAttempts: 2, retryDelayMs: 300_000, subActions: [node('par', 'logic.group', { concurrent: true }, [dup(), dup()])] });
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    release(a);
    await waitUntil(settled(a, 2), 10_000);
    const r = runs(a);
    expect(r.map((x) => x.status)).toEqual(['failed', 'failed']);
    for (const x of r) expect(x.error).toMatch(/rami paralleli/);
    // Solo il primo ramo (non ambiguo) ha deciso ed eseguito; il secondo non produce effetti.
    expect(balance('twitch:damb')).toBe(10);
    expect(ledger('twitch:damb')).toHaveLength(1);
  });
});

describe('Persistenza immediata e ripresa dopo un arresto improvviso', () => {
  it('la decisione è nella riga in corso; dopo l’arresto la ripresa la ripete', async () => {
    const a = await action({ name: 'dec arresto', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', 'twitch:dcr', 10), add('B', 'twitch:dcr', 50)]), node('wait', 'core.delay', { ms: '60000' }), boom()] });
    forceRandom(0.1);
    await manualRun(a);
    await waitUntil(() => balance('twitch:dcr') === 10, 10_000);
    const first = runs(a)[0]!;
    expect(first.status).toBe('running');
    const persisted = first.args;
    expect(Object.values(argsOf(first).__decisions as object)).toEqual([[0, 'A']]);
    // Arresto improvviso simulato: la riga resta "running" con gli argomenti salvati, nessun nuovo tentativo.
    await srv.close();
    const d = new Database(join(dir, 'streamforge.db'));
    d.run('DELETE FROM automation_runs WHERE action_id = ? AND id <> ?', [a, first.id]);
    d.run("UPDATE automation_runs SET status = 'running', args = ?, finished_at = NULL, error = NULL WHERE id = ?", [persisted, first.id]);
    d.close();
    forceRandom(0.9);
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await waitUntil(() => runs(a).length === 2 && runs(a)[1]!.status === 'running', 10_000);
    expect(runs(a).map((x) => [x.status, x.attempt])).toEqual([['interrupted', 1], ['running', 2]]);
    expect(balance('twitch:dcr')).toBe(10);
    expect(ledger('twitch:dcr')).toHaveLength(1);
    // Il secondo tentativo (ultimo) resta in attesa: lo interrompe la chiusura del server in afterAll.
  });
});
