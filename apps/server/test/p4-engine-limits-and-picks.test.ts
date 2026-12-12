import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AutomationEngine } from '../src/modules/automation/engine.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Correzioni di 4.4.7e (R-3, MAX_STEPS, R-4) e relativo hardening (4.4.7f).
//
// Determinismo:
// - nessun ritardo di nuovo tentativo reale: i nuovi tentativi hanno retryDelayMs 300000 e restano in coda
//   finché il test non li rilascia (`release`), dopo aver modificato l'azione;
// - la sorgente casuale è una costante (0.5 durante il primo tentativo, 0.99 dopo): una nuova estrazione
//   nel nuovo tentativo sceglierebbe un figlio diverso, e `saveDecisions` non deve essere chiamata;
// - nessun conteggio delle chiamate a Math.random e nessun timer per la sincronizzazione: attese solo su
//   stati della base dati, con una barriera registrata dal test per sovrapporre le esecuzioni.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const store = () => srv.sf.modules.automation!.store;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledgerKeys = (user: string) => db().all<{ idem_key: string | null }>("SELECT idem_key FROM points_ledger WHERE user = ? AND currency = 'points' AND kind <> 'admin' ORDER BY created_at, id", [user]).map((x) => x.idem_key).sort();
type Run = { id: string; status: string; attempt: number; source: string; args: string; error: string | null; steps: number };
const runs = (actionId: string) => db().all<Run>('SELECT id, status, attempt, source, args, error, steps FROM automation_runs WHERE action_id = ? ORDER BY queued_at, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
const argsOf = (r: Run) => JSON.parse(r.args) as Record<string, unknown>;
const decisionsOf = (r: Run) => (argsOf(r).__decisions ?? {}) as Record<string, unknown>;

type N = { id: string; type: string; enabled: boolean; params: Record<string, unknown>; children?: N[] };
const node = (id: string, type: string, params: Record<string, unknown>, children?: N[]): N => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });
const boom = (id = 'boom') => node(id, 'core.fail', { message: 'errore dopo l’effetto' });
const add = (id: string, user: string, amount: number) => node(id, 'points.add', { user, amount: String(amount) });
const setArg = (id: string) => node(id, 'core.set_argument', { name: 'x', value: '1' });
const group = (id: string, kids: N[], params: Record<string, unknown> = {}) => node(id, 'logic.group', params, kids);
const randomGroup = (id: string, kids: N[]) => group(id, kids, { random: true });
const repeat = (id: string, count: number, kids: N[]) => node(id, 'logic.repeat', { count: String(count) }, kids);
const callMacro = (id: string, macroId: string) => node(id, 'core.call_macro', { macroId });
const barrier = (id: string, name: string) => node(id, 'test.barrier', { name });
const pad = (p: string) => (p + '_'.repeat(40)).slice(0, 40);
const nest = (prefix: string, depth: number, inner: N): N => {
  let n = inner;
  for (let i = depth; i >= 1; i--) n = group(pad(`${prefix}g${i}`), [n]);
  return n;
};

const created: string[] = [];
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { queueId: 'default', timeoutMs: 120_000, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  created.push(r.body.id);
  return r.body.id;
}
async function manualRun(actionId: string): Promise<void> {
  expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${actionId}/run`, { args: {} })).status).toBe(202);
}
async function editAction(actionId: string, change: (a: Record<string, unknown>) => void): Promise<void> {
  const cur = await call<Record<string, unknown>>(srv.base, s, 'GET', `/api/v1/automation/actions/${actionId}`);
  expect(cur.status).toBe(200);
  change(cur.body);
  expect((await call(srv.base, s, 'PUT', `/api/v1/automation/actions/${actionId}`, cur.body)).status).toBe(200);
}

/** Sorgente casuale costante: nessuna dipendenza dal numero o dall'ordine delle chiamate. */
const rnd = { value: 0.5 };
function forceRandom(v: number): void {
  rnd.value = v;
  vi.spyOn(Math, 'random').mockImplementation(() => rnd.value);
}

/** Primo tentativo concluso e nuovo tentativo in coda (ritardo 5 minuti): decisioni già persistite, nulla in esecuzione. */
async function hold(actionId: string): Promise<{ first: Run; queued: Run }> {
  await manualRun(actionId);
  await waitUntil(() => runs(actionId).length === 2, 10_000);
  const [first, queued] = runs(actionId) as [Run, Run];
  expect(first.status).toBe('failed');
  expect(queued).toMatchObject({ status: 'queued', attempt: 2 });
  return { first, queued };
}
/** Rende eseguibile il nuovo tentativo in coda e attende che le esecuzioni dell'azione siano concluse. */
async function release(actionId: string, total: number): Promise<void> {
  const q = runs(actionId).find((r) => r.status === 'queued');
  expect(q).toBeDefined();
  db().run('UPDATE automation_runs SET not_before = 0 WHERE id = ?', [q!.id]);
  srv.sf.modules.automation!.engine.pump();
  await waitUntil(settled(actionId, total), 20_000);
}

/** Barriera di prova: ogni esecuzione che arriva attende finché ne sono arrivate `need` (sovrapposizione garantita, senza timer). */
const barriers = new Map<string, { need: number; waiting: (() => void)[] }>();
const waitingAt = (name: string) => barriers.get(name)?.waiting.length ?? 0;
function openBarrier(name: string, need: number): void {
  barriers.set(name, { need, waiting: [] });
}

/** Contesti di esecuzione visti dal motore (solo quelli con registro attivo). */
const seen: object[] = [];
function watchIdem(): void {
  const orig = AutomationEngine.prototype.execNode;
  vi.spyOn(AutomationEngine.prototype, 'execNode').mockImplementation(function (this: AutomationEngine, ctx, n) {
    if (ctx.idem.persist && !seen.includes(ctx.idem)) seen.push(ctx.idem);
    return orig.call(this, ctx, n);
  });
}

/** Raggiungibilità da un oggetto: quanti oggetti e Map si trattengono e se compare un percorso (stringa con «/»). */
function reach(root: unknown): { objects: number; maps: number; pathStrings: number; maxString: number } {
  const visited = new Set<object>();
  const stack: unknown[] = [root];
  let maps = 0;
  let pathStrings = 0;
  let maxString = 0;
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === 'string') {
      maxString = Math.max(maxString, v.length);
      if (v.includes('/')) pathStrings++;
      continue;
    }
    if (!v || typeof v !== 'object' || visited.has(v)) continue;
    visited.add(v);
    if (v instanceof Map) {
      maps++;
      for (const [k, x] of v) stack.push(k, x);
    } else if (v instanceof Set) {
      for (const x of v) stack.push(x);
    } else for (const x of Object.values(v)) stack.push(x);
  }
  return { objects: visited.size, maps, pathStrings, maxString };
}

beforeAll(async () => {
  dir = tempDir('sf-limits-picks-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  srv.sf.modules.automation!.engine.register(
    'test.barrier',
    async (_ctx, p) => {
      const b = barriers.get(String(p.name));
      if (!b) throw new Error('barriera non aperta');
      await new Promise<void>((res) => {
        b.waiting.push(res);
        if (b.waiting.length >= b.need) for (const r of b.waiting.splice(0)) r();
      });
    },
    { category: 'Prova', label: 'Barriera', params: [{ key: 'name', label: 'Nome', kind: 'text' }] },
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  seen.length = 0;
  barriers.clear();
  for (const id of created.splice(0).reverse()) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

const key = (path: string) => createHash('sha256').update(path).digest('base64url').slice(0, 22);

// ───────────────────────────── R-3 ─────────────────────────────

describe('R-3 — percorsi delle decisioni (comportamento osservabile)', () => {
  it('chiavi e valori delle decisioni identici al formato precedente (cicli, macro, azioni in linea, rami paralleli); il nuovo tentativo non scrive né estrae', async () => {
    const macro = await action({ name: 'r3 macro', kind: 'macro', subActions: [randomGroup('MG', [add('MA', 'twitch:r3k', 1), add('MB', 'twitch:r3k', 2), add('MC', 'twitch:r3k', 3)])] });
    const inner = await action({ name: 'r3 in linea', subActions: [randomGroup('IG', [add('IA', 'twitch:r3k', 4), add('IB', 'twitch:r3k', 5), add('IC', 'twitch:r3k', 6)])] });
    const act = await action({
      name: 'r3 chiavi',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [
        group('G', [repeat('R', 2, [randomGroup('RG', [add('RA', 'twitch:r3k', 10), add('RB', 'twitch:r3k', 20), add('RC', 'twitch:r3k', 30)])])]),
        callMacro('C', macro),
        node('I', 'core.run_action', { actionId: inner }),
        group('P', [randomGroup('P1', [add('P1A', 'twitch:r3k', 100), add('P1B', 'twitch:r3k', 200), add('P1C', 'twitch:r3k', 300)]), randomGroup('P2', [add('P2A', 'twitch:r3k', 1000), add('P2B', 'twitch:r3k', 2000), add('P2C', 'twitch:r3k', 3000)])], { concurrent: true }),
        boom(),
      ],
    });
    forceRandom(0.5); // sceglie sempre il figlio centrale
    const { first, queued } = await hold(act);
    const p = `/${act}:`;
    const expected: Record<string, [number, string]> = {
      [key(`${p}G#1/${act}:R#1/${act}:RG#1`)]: [1, 'RB'],
      [key(`${p}G#1/${act}:R#1/${act}:RG#2`)]: [1, 'RB'],
      [key(`${p}C#1/${macro}:MG#1`)]: [1, 'MB'],
      [key(`${p}I#1/${inner}:IG#1`)]: [1, 'IB'],
      [key(`${p}P#1/${act}:P1#1`)]: [1, 'P1B'],
      [key(`${p}P#1/${act}:P2#1`)]: [1, 'P2B'],
    };
    expect(decisionsOf(queued)).toEqual(expected);
    const keysAfter1 = ledgerKeys('twitch:r3k');
    expect(keysAfter1).toHaveLength(6);
    const spy = vi.spyOn(store(), 'saveDecisions');
    rnd.value = 0.99; // una nuova estrazione sceglierebbe l'ultimo figlio di ogni gruppo
    await release(act, 2);
    expect(spy).not.toHaveBeenCalled();
    expect(ledgerKeys('twitch:r3k')).toEqual(keysAfter1);
    expect(balance('twitch:r3k')).toBe(20 + 20 + 2 + 5 + 200 + 2000);
    const r = runs(act);
    expect(r.map((x) => [x.status, x.error])).toEqual([['failed', 'errore dopo l’effetto'], ['failed', 'errore dopo l’effetto']]);
    expect(first.id).toBe(r[0]!.id);
  });

  it('esecuzioni concorrenti della stessa azione: stesse chiavi, registri e scelte indipendenti', async () => {
    const act = await action({ name: 'r3 concorrenti', maxAttempts: 2, retryDelayMs: 300_000, subActions: [randomGroup('g', [add('A', 'twitch:r3c', 10), add('B', 'twitch:r3c', 50)]), barrier('b', 'conc'), boom()] });
    openBarrier('conc', 2);
    forceRandom(0.1); // prima esecuzione: A
    await manualRun(act);
    await waitUntil(() => waitingAt('conc') === 1, 10_000); // la prima ha già deciso e attende alla barriera
    rnd.value = 0.9; // seconda esecuzione: B
    await manualRun(act);
    await waitUntil(() => runs(act).length === 4, 15_000); // entrambe fallite, due nuovi tentativi in coda
    const queued = runs(act).filter((r) => r.status === 'queued');
    expect(queued).toHaveLength(2);
    const [d1, d2] = queued.map((q) => decisionsOf(q));
    expect(Object.keys(d1!)).toEqual(Object.keys(d2!)); // stesso percorso, quindi stessa chiave
    expect([Object.values(d1!)[0], Object.values(d2!)[0]].sort()).toEqual([[0, 'A'], [1, 'B']]);
    expect(balance('twitch:r3c')).toBe(60);
    // Ognuno dei nuovi tentativi ripete la propria scelta, non quella dell'altra esecuzione.
    const spy = vi.spyOn(store(), 'saveDecisions');
    rnd.value = 0.5;
    for (const q of queued) db().run('UPDATE automation_runs SET not_before = 0 WHERE id = ?', [q.id]);
    srv.sf.modules.automation!.engine.pump();
    await waitUntil(settled(act, 4), 20_000);
    expect(spy).not.toHaveBeenCalled();
    expect(balance('twitch:r3c')).toBe(60);
    // Ogni esecuzione ha applicato solo la propria scelta, con il proprio runKey.
    const own = queued.map((q) => `sa:${argsOf(q).__runKey as string}:${act}:${(Object.values(decisionsOf(q))[0] as [number, string])[1]}:1`).sort();
    expect(ledgerKeys('twitch:r3c')).toEqual(own);
  });

  it('nodo ripetuto in un ciclo, dopo un ramo parallelo e dopo un errore: nessuna falsa ambiguità e occorrenze distinte', async () => {
    const act = await action({
      name: 'r3 ripetizioni',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [repeat('R', 3, [group('P', [randomGroup('X', [add('XA', 'twitch:r3r', 1), add('XB', 'twitch:r3r', 2), add('XC', 'twitch:r3r', 4)]), setArg('S')], { concurrent: true })]), boom()],
    });
    forceRandom(0.5);
    const { queued } = await hold(act);
    // Tre iterazioni dello stesso ramo parallelo: tre decisioni con chiavi diverse, nessun errore di ambiguità.
    expect(Object.keys(decisionsOf(queued))).toEqual([1, 2, 3].map((n) => key(`/${act}:R#1/${act}:P#${n}/${act}:X#1`)));
    expect(runs(act)[0]!.error).toBe('errore dopo l’effetto');
    expect(balance('twitch:r3r')).toBe(6);
  });

  it('con maxAttempts 1 nessun registro: non si scrive nulla e non c’è __decisions', async () => {
    const act = await action({ name: 'r3 senza tentativi', subActions: [repeat('R', 50, [randomGroup('g', [setArg('A'), setArg('B')])])] });
    const spy = vi.spyOn(store(), 'saveDecisions');
    await manualRun(act);
    await waitUntil(settled(act, 1), 10_000);
    expect(runs(act)[0]).toMatchObject({ status: 'done', steps: 1 + 50 * 2 });
    expect(spy).not.toHaveBeenCalled();
    expect('__decisions' in argsOf(runs(act)[0]!)).toBe(false);
  });
});

describe('R-3 — memoria: lo stato dell’esecuzione non cresce con iterazioni, profondità, rami paralleli ed errori', () => {
  // Misura per raggiungibilità degli oggetti a fine esecuzione, non soglie di memoria del processo: lo stato
  // trattenuto dall'esecuzione (`idem`) deve avere la stessa forma per uno scenario piccolo e per uno 100 volte
  // più grande, e non contenere percorsi (stringhe con «/»). Con le vecchie mappe a percorso completo il numero di
  // oggetti e le stringhe-percorso crescevano con i passi eseguiti. La misura del consumo reale di memoria
  // richiede un benchmark con --expose-gc, fuori dalla suite.
  async function measure(subActions: N[], setup?: () => Promise<void>): Promise<{ reached: ReturnType<typeof reach>; steps: number; status: string }> {
    await setup?.();
    seen.length = 0;
    const act = await action({ name: `mem ${created.length}`, maxAttempts: 2, retryDelayMs: 300_000, subActions });
    await manualRun(act);
    await waitUntil(() => runs(act).length >= 1 && runs(act).every((r) => r.status !== 'running'), 30_000);
    const first = runs(act)[0]!;
    expect(seen).toHaveLength(1);
    expect(Object.keys(decisionsOf(first))).toHaveLength(0);
    return { reached: reach(seen[0]), steps: first.steps, status: first.status };
  }
  const loop = (n: number): N[] => [group('A1', [group('A2', [repeat('A3', n, [group('A4', [setArg('A5'), setArg('A6'), setArg('A7')])])])])];

  it('molte iterazioni: 5 contro 500 iterazioni, stessa forma, nessun percorso', async () => {
    const spy = vi.spyOn(store(), 'saveDecisions');
    watchIdem();
    const small = await measure(loop(5));
    const large = await measure(loop(500));
    expect(small).toMatchObject({ status: 'done', steps: 3 + 5 * 4 });
    expect(large).toMatchObject({ status: 'done', steps: 3 + 500 * 4 });
    expect(large.reached).toEqual(small.reached);
    expect(large.reached.pathStrings).toBe(0);
    expect(large.reached.maxString).toBeLessThan(100);
    expect(spy).not.toHaveBeenCalled();
  });

  it('scenario profondo: gruppi annidati e macro in catena, id da 40 caratteri', async () => {
    watchIdem();
    const build = async (groups: number, macros: number, iterations: number): Promise<N[]> => {
      let next: string | null = null;
      for (let lvl = macros; lvl >= 1; lvl--) {
        const inner: N = next ? callMacro(pad(`m${lvl}c`), next) : repeat(pad('rep'), iterations, [group(pad('par'), [setArg(pad('p1')), setArg(pad('p2'))], { concurrent: true })]);
        next = await action({ name: `mem macro ${groups}-${macros}-${lvl}-${created.length}`, kind: 'macro', subActions: [nest(`m${lvl}`, groups, inner)] });
      }
      return [nest('top', groups, next ? callMacro(pad('topc'), next) : repeat(pad('rep'), iterations, [setArg(pad('p1'))]))];
    };
    const small = await measure(await build(2, 1, 3));
    const large = await measure(await build(15, 4, 150));
    expect(small.status).toBe('done');
    expect(large.status).toBe('done');
    expect(large.steps).toBeGreaterThan(small.steps * 20);
    expect(large.reached).toEqual(small.reached);
    expect(large.reached.pathStrings).toBe(0);
    expect(large.reached.maxString).toBeLessThan(100);
  });

  it('dopo un errore in un ramo parallelo lo stato trattenuto ha la stessa forma di un’esecuzione riuscita', async () => {
    watchIdem();
    const ok = await measure([repeat('R', 200, [group('P', [setArg('S1'), setArg('S2'), group('Q', [setArg('S3')])], { concurrent: true })])]);
    const failing = await measure([repeat('R', 200, [group('P', [setArg('S1'), setArg('S2'), group('Q', [setArg('S3')])], { concurrent: true })]), group('E', [boom('b1'), setArg('S4')], { concurrent: true })]);
    expect(ok.status).toBe('done');
    expect(failing.status).toBe('failed');
    expect(failing.reached.objects).toBeGreaterThanOrEqual(ok.reached.objects);
    expect(failing.reached.pathStrings).toBe(0);
    // Un nodo in più al livello principale: un solo oggetto di contatore in più, non uno per iterazione.
    expect(failing.reached.objects - ok.reached.objects).toBeLessThanOrEqual(2);
  });
});

// ─────────────────────────── MAX_STEPS ───────────────────────────

describe('MAX_STEPS — contatore condiviso dall’esecuzione', () => {
  // repeat 1000 × (group + set_argument) = 1 + 2000 passi; il macro la ripete 3 volte: 1 + 3×2001 = 6004 passi.
  const leaf = (p: string) => repeat(pad(`${p}rep`), 1000, [group(pad(`${p}lg`), [setArg(pad(`${p}set`))])]);
  const bigMacro = (name: string) => action({ name, kind: 'macro', subActions: [repeat('r3', 3, [leaf('c')])] });
  const smallMacro = (name: string) => action({ name, kind: 'macro', subActions: [leaf('s')] }); // 2001 passi
  const lastRun = (a: string) => runs(a)[runs(a).length - 1]!;

  it('due macro parallele che sommate superano 10000: l’esecuzione fallisce e non supera il limite', async () => {
    const m = await bigMacro('ms macro grande');
    const act = await action({ name: 'ms parallele', subActions: [group('par', [callMacro('c1', m), callMacro('c2', m)], { concurrent: true })] });
    await manualRun(act);
    await waitUntil(settled(act, 1), 20_000);
    expect(lastRun(act)).toMatchObject({ status: 'failed', error: 'Limite di 10000 passi superato', steps: 10_000 });
  });

  it('le stesse macro in sequenza raggiungono il limite allo stesso modo', async () => {
    const m = await bigMacro('ms seq macro');
    const act = await action({ name: 'ms sequenza', subActions: [callMacro('c1', m), callMacro('c2', m)] });
    await manualRun(act);
    await waitUntil(settled(act, 1), 20_000);
    expect(lastRun(act)).toMatchObject({ status: 'failed', error: 'Limite di 10000 passi superato', steps: 10_000 });
  });

  it('macro parallele sotto il limite: stesso numero di passi in parallelo e in sequenza (nessun aggiornamento perso né doppio)', async () => {
    const m = await smallMacro('ms piccola');
    const par = await action({ name: 'ms par ok', subActions: [group('par', [callMacro('c1', m), callMacro('c2', m), callMacro('c3', m)], { concurrent: true })] });
    const seq = await action({ name: 'ms seq ok', subActions: [group('seq', [callMacro('c1', m), callMacro('c2', m), callMacro('c3', m)])] });
    await manualRun(par);
    await waitUntil(settled(par, 1), 20_000);
    await manualRun(seq);
    await waitUntil(settled(seq, 1), 20_000);
    // gruppo + 3 × (chiamata + 2001 passi della macro): stesso totale in parallelo e in sequenza.
    expect(lastRun(par).status).toBe('done');
    expect(lastRun(seq).status).toBe('done');
    expect(lastRun(par).steps).toBe(lastRun(seq).steps);
    expect(lastRun(par).steps).toBe(1 + 3 * (1 + 2001));
  });

  it('gruppi paralleli annidati con macro: oltre il limite fallisce, entro il limite conta esattamente', async () => {
    const m = await smallMacro('ms annidata');
    const mk = (n: number, name: string) =>
      action({
        name,
        subActions: [group('outer', [group('in1', Array.from({ length: n }, (_, i) => callMacro(`a${i}`, m)), { concurrent: true }), group('in2', Array.from({ length: n }, (_, i) => callMacro(`b${i}`, m)), { concurrent: true })], { concurrent: true })],
      });
    const over = await mk(3, 'ms annidati 3'); // 6 × 2002 + 3 > 10000
    const ok = await mk(2, 'ms annidati 2'); // 3 gruppi + 4 × (chiamata + 2001) = 8011
    await manualRun(over);
    await waitUntil(settled(over, 1), 20_000);
    expect(lastRun(over)).toMatchObject({ status: 'failed', error: 'Limite di 10000 passi superato', steps: 10_000 });
    await manualRun(ok);
    await waitUntil(settled(ok, 1), 20_000);
    expect(lastRun(ok)).toMatchObject({ status: 'done', steps: 3 + 4 * (1 + 2001) });
  });

  it('azioni in linea in rami paralleli contano nello stesso contatore', async () => {
    const inner = await action({ name: 'ms in linea', subActions: [leaf('i'), leaf('j'), leaf('k')] }); // 6003 passi
    const act = await action({ name: 'ms linea par', subActions: [group('par', [node('i1', 'core.run_action', { actionId: inner, wait: true }), node('i2', 'core.run_action', { actionId: inner, wait: true })], { concurrent: true })] });
    await manualRun(act);
    await waitUntil(() => runs(act).length >= 1 && runs(act).every((r) => r.status !== 'queued' && r.status !== 'running'), 20_000);
    expect(lastRun(act)).toMatchObject({ status: 'failed', error: 'Limite di 10000 passi superato', steps: 10_000 });
  });

  it('esecuzioni concorrenti (sovrapposte da una barriera): i contatori non si contaminano', async () => {
    const m = await bigMacro('ms conc macro'); // 6004 passi
    const mk = (name: string) => action({ name, subActions: [callMacro('c1', m), barrier('wait', 'steps')] });
    const a = await mk('ms conc A');
    const b = await mk('ms conc B');
    openBarrier('steps', 2);
    await manualRun(a);
    await waitUntil(() => waitingAt('steps') === 1, 15_000); // A ha eseguito la sua macro ed è ferma alla barriera
    await manualRun(b); // B parte mentre A è ancora in corso: sommati sarebbero oltre il limite
    await waitUntil(() => settled(a, 1)() && settled(b, 1)(), 20_000);
    // Ognuna da sola è entro il limite, e la barriera ha richiesto entrambe nello stesso momento.
    expect(lastRun(a)).toMatchObject({ status: 'done', steps: 6004 + 2 });
    expect(lastRun(b)).toMatchObject({ status: 'done', steps: 6004 + 2 });
  });

  it('con maxAttempts 2 (registro attivo) il limite vale ugualmente per i rami paralleli', async () => {
    const m = await bigMacro('ms reg macro');
    const act = await action({ name: 'ms registro', maxAttempts: 2, retryDelayMs: 300_000, subActions: [group('par', [callMacro('c1', m), callMacro('c2', m)], { concurrent: true })] });
    await manualRun(act);
    await waitUntil(() => runs(act).length === 2, 20_000);
    expect(runs(act)[0]).toMatchObject({ status: 'failed', error: 'Limite di 10000 passi superato', steps: 10_000 });
    // Il nuovo tentativo ha un contatore proprio: riparte da zero e arriva allo stesso limite.
    await release(act, 2);
    expect(runs(act)[1]).toMatchObject({ attempt: 2, error: 'Limite di 10000 passi superato', steps: 10_000 });
  });
});

// ───────────────────────────── R-4 ─────────────────────────────

describe('R-4 — retry con modifiche ai figli (scelta nel gruppo casuale e al livello principale)', () => {
  const user = (tag: string) => `twitch:r4${tag}`;
  type Mut = (kids: N[]) => N[];
  type Kids = (u: string) => N[];
  // B (indice 1 con la sorgente a 0.5) è scelto e, dopo l'effetto, fallisce: il nuovo tentativo è sempre necessario.
  const kidsFor: Kids = (u) => [add('A', u, 10), group('B', [add('Bp', u, 50), boom('Bf')]), add('C', u, 30)];
  const dupKids: Kids = (u) => [add('A', u, 10), group('B', [add('Bp1', u, 50), boom('Bf1')]), group('B', [add('Bp2', u, 70), boom('Bf2')])];

  /**
   * Primo tentativo con scelta registrata → modifica dell'azione mentre il nuovo tentativo è in coda → rilascio.
   * Con la sorgente a 0.99 una nuova estrazione sceglierebbe l'ultimo figlio: l'esito cambierebbe, e `saveDecisions`
   * (scrittura del registro) sarebbe chiamata. Il registro del nuovo tentativo deve restare quello registrato.
   */
  async function scenario(top: boolean, tag: string, kids: Kids, mutate: Mut, expectedPick: [number, string] = [1, 'B']): Promise<{ id: string; u: string; first: Run }> {
    const u = user(tag);
    const subActions = top ? kids(u) : [randomGroup('g', kids(u))];
    const id = await action({ name: `r4 ${top ? 'top' : 'gruppo'} ${tag}`, maxAttempts: 2, retryDelayMs: 300_000, ...(top ? { random: true } : {}), subActions });
    forceRandom(0.5);
    const { first, queued } = await hold(id);
    const snapshot = decisionsOf(queued);
    expect(Object.values(snapshot)).toEqual([expectedPick]);
    expect(balance(u)).toBe(50);
    await editAction(id, (x) => {
      if (top) x.subActions = mutate(x.subActions as N[]);
      else (x.subActions as N[])[0]!.children = mutate((x.subActions as N[])[0]!.children!);
    });
    rnd.value = 0.99;
    const spy = vi.spyOn(store(), 'saveDecisions');
    await release(id, 2);
    // Il registro non è stato riscritto (a fine esecuzione `__decisions` viene tolto dagli argomenti, per riservatezza).
    expect(spy).not.toHaveBeenCalled();
    return { id, u, first };
  }
  const disable = (kids: N[], id: string) => kids.map((k) => (k.id === id ? { ...k, enabled: false } : k));
  const bp = (a: string, first: Run, node: string) => `sa:${first.id}:${a}:${node}:1`;

  const same = 'errore dopo l’effetto'; // lo stesso figlio è stato rieseguito: fallisce come la prima volta
  const cases: [string, Kids, Mut, { error: string | RegExp; balance: number; effects: string[] }][] = [
    ['invariato', kidsFor, (k) => k, { error: same, balance: 50, effects: ['Bp'] }],
    ['riordino degli altri figli (B in testa)', kidsFor, (k) => [k[1]!, k[2]!, k[0]!], { error: same, balance: 50, effects: ['Bp'] }],
    ['A disattivato', kidsFor, (k) => disable(k, 'A'), { error: same, balance: 50, effects: ['Bp'] }],
    ['A rimosso', kidsFor, (k) => k.slice(1), { error: same, balance: 50, effects: ['Bp'] }],
    ['nuovo figlio in testa', kidsFor, (k) => [add('N', 'twitch:r4new', 7), ...k], { error: same, balance: 50, effects: ['Bp'] }],
    ['nuovo figlio in coda', kidsFor, (k) => [...k, add('N', 'twitch:r4new', 7)], { error: same, balance: 50, effects: ['Bp'] }],
    ['peso di un altro figlio cambiato', kidsFor, (k) => [{ ...k[0]!, weight: 9 } as N, ...k.slice(1)], { error: same, balance: 50, effects: ['Bp'] }],
    ['resta solo B come figlio attivo', kidsFor, (k) => disable(disable(k, 'A'), 'C'), { error: same, balance: 50, effects: ['Bp'] }],
    ['B rimosso: errore, nessun altro figlio eseguito', kidsFor, (k) => k.filter((x) => x.id !== 'B'), { error: /non più valida/, balance: 50, effects: ['Bp'] }],
    ['id duplicati, nessuna modifica', dupKids, (k) => k, { error: same, balance: 50, effects: ['Bp1'] }],
    ['id duplicati, figlio aggiunto in coda (stessa posizione)', dupKids, (k) => [...k, add('N', 'twitch:r4new', 7)], { error: same, balance: 50, effects: ['Bp1'] }],
    ['id duplicati, il secondo B rimosso: l’id torna unico', dupKids, (k) => [k[0]!, k[1]!], { error: same, balance: 50, effects: ['Bp1'] }],
    ['id duplicati, il primo B rimosso: l’id unico è il B rimasto, con il suo contenuto', dupKids, (k) => [k[0]!, k[2]!], { error: same, balance: 120, effects: ['Bp1', 'Bp2'] }],
    ['id duplicati, posizione cambiata: ambiguo, errore', dupKids, (k) => [k[1]!, k[0]!, k[2]!], { error: /non più valida/, balance: 50, effects: ['Bp1'] }],
  ];
  for (const top of [false, true]) {
    for (const [i, [label, kids, mut, want]] of cases.entries()) {
      it(`${top ? 'livello principale' : 'gruppo casuale'}: ${label}`, async () => {
        const { id, u, first } = await scenario(top, `${top ? 't' : 'g'}${i}`, kids, mut);
        const r = runs(id);
        expect(r.map((x) => x.status)).toEqual(['failed', 'failed']);
        if (typeof want.error === 'string') expect(r[1]!.error).toBe(want.error);
        else expect(r[1]!.error).toMatch(want.error);
        expect(balance(u)).toBe(want.balance);
        expect(ledgerKeys(u)).toEqual(want.effects.map((e) => bp(id, first, e)).sort());
        expect(balance('twitch:r4new')).toBe(0); // un figlio aggiunto non viene mai scelto al posto di quello registrato
      });
    }
  }

  describe('figlio scelto modificato con lo stesso id', () => {
    // Comportamento documentato (D-62): si esegue il nuovo contenuto del figlio registrato, mai un altro figlio;
    // gli effetti già eseguiti non si ripetono (stessa chiave di idempotenza).
    for (const top of [false, true]) {
      it(`${top ? 'livello principale' : 'gruppo casuale'}: contenuto esteso (stesso effetto più uno nuovo)`, async () => {
        const tag = `${top ? 't' : 'g'}mod1`;
        const u = user(tag);
        const { id, first } = await scenario(top, tag, kidsFor, (k) => [k[0]!, group('B', [add('Bp', u, 50), add('Bq', u, 7), boom('Bf')]), k[2]!]);
        const r = runs(id);
        expect(r.map((x) => [x.status, x.error])).toEqual([['failed', same], ['failed', same]]);
        expect(balance(u)).toBe(57); // 50 già applicato, 7 nuovo; A e C mai eseguiti
        expect(ledgerKeys(u)).toEqual([bp(id, first, 'Bp'), bp(id, first, 'Bq')].sort());
      });
      it(`${top ? 'livello principale' : 'gruppo casuale'}: nodo sostituito da un altro tipo con lo stesso id`, async () => {
        const tag = `${top ? 't' : 'g'}mod2`;
        const u = user(tag);
        const { id, first } = await scenario(top, tag, kidsFor, (k) => [k[0]!, add('B', u, 7), k[2]!]);
        expect(runs(id).map((x) => x.status)).toEqual(['failed', 'done']);
        expect(balance(u)).toBe(57);
        expect(ledgerKeys(u)).toEqual([bp(id, first, 'Bp'), bp(id, first, 'B')].sort());
      });
    }
  });
});

describe('R-4 — il gruppo cambia tra deterministico e casuale tra due tentativi', () => {
  it('deterministico → casuale: nuova decisione registrata sul proprio percorso, nessuna decisione altrui riusata, effetti già fatti non ripetuti', async () => {
    const u = 'twitch:r4dc';
    const act = await action({
      name: 'r4 det→random',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [randomGroup('g0', [add('X', u, 1), add('Y', u, 2), add('Z', u, 4)]), group('g', [add('A', u, 10), add('B', u, 50)]), boom()],
    });
    forceRandom(0.5);
    const { first, queued } = await hold(act);
    const k0 = key(`/${act}:g0#1`);
    const kg = key(`/${act}:g#1`);
    expect(decisionsOf(queued)).toEqual({ [k0]: [1, 'Y'] }); // il gruppo deterministico non ha registrato nulla
    expect(balance(u)).toBe(2 + 10 + 50);
    await editAction(act, (x) => {
      ((x.subActions as N[])[1]!.params as Record<string, unknown>).random = true;
    });
    rnd.value = 0.99; // nuova estrazione per g: l'ultimo figlio, B
    const spy = vi.spyOn(store(), 'saveDecisions');
    await release(act, 2);
    // Una sola scrittura, che contiene la decisione di g0 invariata più la nuova di g.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spy.mock.calls[0]![1] as string)).toEqual({ [k0]: [1, 'Y'], [kg]: [1, 'B'] });
    const r = runs(act);
    expect(r[1]!.error).toBe('errore dopo l’effetto'); // non «decisione non più valida»: il valore di g0 non è stato applicato a g
    // L'effetto di B era già stato applicato nel primo tentativo: nessun nuovo effetto.
    expect(balance(u)).toBe(62);
    expect(ledgerKeys(u)).toEqual([`sa:${first.id}:${act}:Y:1`, `sa:${first.id}:${act}:A:1`, `sa:${first.id}:${act}:B:1`].sort());
  });

  it('casuale → deterministico: nessuna lettura del registro, si eseguono solo i figli attivi (quelli già eseguiti non si ripetono)', async () => {
    const u = 'twitch:r4cd';
    const act = await action({
      name: 'r4 random→det',
      maxAttempts: 2,
      retryDelayMs: 300_000,
      subActions: [randomGroup('g', [add('A', u, 10), add('B', u, 50), add('C', u, 30)]), boom()],
    });
    forceRandom(0.5);
    const { first, queued } = await hold(act);
    expect(Object.values(decisionsOf(queued))).toEqual([[1, 'B']]);
    expect(balance(u)).toBe(50);
    await editAction(act, (x) => {
      const g = (x.subActions as N[])[0]!;
      g.params.random = false;
      g.children = g.children!.map((c) => (c.id === 'A' ? { ...c, enabled: false } : c));
    });
    rnd.value = 0.99;
    const spy = vi.spyOn(store(), 'saveDecisions');
    await release(act, 2);
    expect(spy).not.toHaveBeenCalled();
    expect(runs(act)[1]!.error).toBe('errore dopo l’effetto');
    // B già applicato (stessa chiave), C nuovo, A disattivato: mai eseguito.
    expect(balance(u)).toBe(80);
    expect(ledgerKeys(u)).toEqual([`sa:${first.id}:${act}:B:1`, `sa:${first.id}:${act}:C:1`].sort());
  });
});
