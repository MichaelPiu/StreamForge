import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AutomationEngine, decidePick, newRootFrame, parseDecisions, type Frame, type RunCtx } from '../src/modules/automation/engine.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Correzioni di 4.4.7e: R-3 (contatori locali ai frame invece di mappe a percorso completo),
// MAX_STEPS (contatore condiviso da tutta l'esecuzione, anche nei rami paralleli) e
// R-4 (scelta casuale registrata riconosciuta per id del figlio, non per posizione).
// Math.random è sempre forzato; gli esiti si verificano su saldi, registro, passi e stato dei frame.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledger = (user: string) => db().all<{ delta: number; idem_key: string | null }>("SELECT delta, idem_key FROM points_ledger WHERE user = ? AND currency = 'points' AND kind <> 'admin' ORDER BY created_at, id", [user]);
type Run = { id: string; status: string; attempt: number; source: string; args: string; error: string | null; steps: number; started_at: number | null; finished_at: number | null };
const runs = (actionId: string) => db().all<Run>('SELECT id, status, attempt, source, args, error, steps, started_at, finished_at FROM automation_runs WHERE action_id = ? ORDER BY queued_at, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
const argsOf = (r: Run) => JSON.parse(r.args) as Record<string, unknown>;

type N = { id: string; type: string; enabled: boolean; params: Record<string, unknown>; children?: N[] };
const node = (id: string, type: string, params: Record<string, unknown>, children?: N[]): N => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });
const boom = (id = 'boom') => node(id, 'core.fail', { message: 'errore dopo l’effetto' });
const add = (id: string, user: string, amount: number) => node(id, 'points.add', { user, amount: String(amount) });
const setArg = (id: string) => node(id, 'core.set_argument', { name: 'x', value: '1' });
const group = (id: string, kids: N[], params: Record<string, unknown> = {}) => node(id, 'logic.group', params, kids);
const randomGroup = (id: string, kids: N[]) => group(id, kids, { random: true });
const repeat = (id: string, count: number, kids: N[]) => node(id, 'logic.repeat', { count: String(count) }, kids);
const callMacro = (id: string, macroId: string) => node(id, 'core.call_macro', { macroId });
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
const rnd = { fallback: 0.5 };
function forceRandom(v: number): void {
  rnd.fallback = v;
  vi.spyOn(Math, 'random').mockImplementation(() => rnd.fallback);
}

/** Contesti di esecuzione visti dal motore (solo quelli con registro attivo), per ispezionare lo stato dei frame. */
const seen: RunCtx['idem'][] = [];
function watchIdem(): void {
  const orig = AutomationEngine.prototype.execNode;
  vi.spyOn(AutomationEngine.prototype, 'execNode').mockImplementation(function (this: AutomationEngine, ctx, n) {
    if (ctx.idem.persist && !seen.includes(ctx.idem)) seen.push(ctx.idem);
    return orig.call(this, ctx, n);
  });
}

beforeAll(async () => {
  dir = tempDir('sf-limits-picks-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
});
afterEach(async () => {
  vi.restoreAllMocks();
  seen.length = 0;
  for (const id of created.splice(0).reverse()) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

const key = (path: string) => createHash('sha256').update(path).digest('base64url').slice(0, 22);
const fakeCtx = (persist: ((json: string) => boolean) | null, id = 'act') => ({ action: { id }, idem: { runKey: 'r', counts: new Map(), decisions: new Map(), root: newRootFrame(), persist } }) as unknown as RunCtx;

// ───────────────────────────── R-3 ─────────────────────────────

describe('R-3 — contatori locali ai frame', () => {
  it('una nuova radice per ogni esecuzione: stato mai condiviso', () => {
    const a = newRootFrame();
    const b = newRootFrame();
    expect(a).not.toBe(b);
    expect(a.kids).not.toBe(b.kids);
    // Le occorrenze della scelta al livello principale sono indipendenti tra due esecuzioni in parallelo.
    const sa: string[] = [];
    const sb: string[] = [];
    const ca = fakeCtx((j) => (sa.push(j), true));
    const cb = fakeCtx((j) => (sb.push(j), true));
    const list = [node('A', 'x', {}), node('B', 'x', {})];
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    decidePick(ca, null, list);
    decidePick(ca, null, list);
    decidePick(cb, null, list);
    expect(Object.keys(JSON.parse(sa[0]!) as object)).toEqual([key('/act@top#1')]);
    expect(Object.keys(JSON.parse(sa[1]!) as object)).toEqual([key('/act@top#1'), key('/act@top#2')]);
    expect(Object.keys(JSON.parse(sb[0]!) as object)).toEqual([key('/act@top#1')]);
  });

  it('chiavi delle decisioni identiche al formato precedente (cicli, macro, gruppi paralleli) e registro riusato dal nuovo tentativo', async () => {
    const macro = await action({ name: 'r3 macro', kind: 'macro', subActions: [randomGroup('MG', [add('MA', 'twitch:r3k', 1), add('MB', 'twitch:r3k', 2)])] });
    const act = await action({
      name: 'r3 chiavi',
      maxAttempts: 2,
      retryDelayMs: 1500,
      subActions: [
        group('G', [repeat('R', 2, [randomGroup('RG', [add('RA', 'twitch:r3k', 10), add('RB', 'twitch:r3k', 20)])])]),
        callMacro('C', macro),
        group('P', [randomGroup('P1', [add('P1A', 'twitch:r3k', 100), add('P1B', 'twitch:r3k', 200)]), randomGroup('P2', [add('P2A', 'twitch:r3k', 1000), add('P2B', 'twitch:r3k', 2000)])], { concurrent: true }),
        boom(),
      ],
    });
    // Estrazioni diverse a ogni chiamata: la prima esecuzione sceglie, il nuovo tentativo non deve estrarre.
    const seq = [0.1, 0.9, 0.9, 0.1, 0.9];
    let i = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => seq[i++ % seq.length]!);
    await manualRun(act);
    await waitUntil(() => runs(act).length === 2, 10_000);
    const queued = runs(act)[1]!;
    const dec = argsOf(queued).__decisions as Record<string, unknown>;
    const p = `/${act}:`;
    const expected = [
      `${p}G#1/${act}:R#1/${act}:RG#1`,
      `${p}G#1/${act}:R#1/${act}:RG#2`,
      `${p}C#1/${macro}:MG#1`,
      `${p}P#1/${act}:P1#1`,
      `${p}P#1/${act}:P2#1`,
    ].map(key);
    expect(Object.keys(dec).sort()).toEqual([...expected].sort());
    const balanceAfter1 = balance('twitch:r3k');
    const ledgerAfter1 = ledger('twitch:r3k');
    expect(ledgerAfter1).toHaveLength(5);
    const calls = vi.mocked(Math.random).mock.calls.length;
    rnd.fallback = 0.5;
    await waitUntil(settled(act, 2), 15_000);
    // Stesse decisioni, stesse chiavi di idempotenza, nessun effetto in più, nessuna nuova estrazione.
    expect(balance('twitch:r3k')).toBe(balanceAfter1);
    expect(ledger('twitch:r3k')).toEqual(ledgerAfter1);
    expect(runs(act).map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(runs(act)[1]!.error).toBe('errore dopo l’effetto');
    expect(vi.mocked(Math.random).mock.calls.length - calls).toBe(0);
  });

  it('senza decisioni casuali non si accumulano percorsi: la radice conta solo i nodi distinti e nessun occupato resta', async () => {
    watchIdem();
    const act = await action({ name: 'r3 realistico', maxAttempts: 2, subActions: [group('A1', [group('A2', [repeat('A3', 1000, [group('A4', [setArg('A5'), setArg('A6'), setArg('A7')])])])])] });
    await manualRun(act);
    await waitUntil(settled(act, 1), 20_000);
    expect(runs(act)[0]).toMatchObject({ status: 'done', steps: 4003 });
    expect(seen).toHaveLength(1);
    const idem = seen[0]! as unknown as Record<string, unknown> & { root: Frame; decisions: Map<string, unknown> };
    expect('occ' in idem || 'busy' in idem).toBe(false);
    expect(idem.decisions.size).toBe(0);
    // L'unico stato che sopravvive all'esecuzione: un contatore per ogni nodo del livello principale.
    expect([...idem.root.kids.keys()]).toEqual([`${act}:A1`]);
    expect(idem.root.kids.get(`${act}:A1`)).toEqual({ n: 1, busy: 0 });
    expect(idem.root.parent).toBeNull();
  });

  it('con maxAttempts 1 non c’è registro né frame', async () => {
    watchIdem();
    const act = await action({ name: 'r3 senza tentativi', subActions: [repeat('R', 50, [setArg('S')])] });
    await manualRun(act);
    await waitUntil(settled(act, 1), 10_000);
    expect(runs(act)[0]).toMatchObject({ status: 'done', steps: 51 });
    expect(seen).toHaveLength(0);
  });

  it('scenario avverso (macro in catena, id da 40 caratteri, rami paralleli): completa e dopo l’esecuzione resta solo un contatore, tutti occupati a zero', async () => {
    watchIdem();
    let next: string | null = null;
    for (let lvl = 4; lvl >= 1; lvl--) {
      const inner: N = next ? callMacro(pad(`m${lvl}c`), next) : repeat(pad('rep'), 20, [group(pad('par'), [setArg(pad('p1')), setArg(pad('p2'))], { concurrent: true })]);
      next = await action({ name: `r3 macro ${lvl}`, kind: 'macro', subActions: [nest(`m${lvl}`, 15, inner)] });
    }
    const act = await action({ name: 'r3 avverso', maxAttempts: 2, subActions: [nest('top', 15, callMacro(pad('topc'), next!))] });
    await manualRun(act);
    await waitUntil(settled(act, 1), 20_000);
    expect(runs(act)[0]!.status).toBe('done');
    const idem = seen[0]! as unknown as { root: Frame };
    expect(idem.root.kids.size).toBe(1);
    expect([...idem.root.kids.values()].every((k) => k.busy === 0)).toBe(true);
  });

  it('un nodo fallito o interrotto libera comunque il proprio contatore di nodi in corso', async () => {
    watchIdem();
    const act = await action({ name: 'r3 errore', maxAttempts: 2, retryDelayMs: 300_000, subActions: [group('P', [group('Q', [boom('b1')]), setArg('ok')], { concurrent: true })] });
    await manualRun(act);
    await waitUntil(() => runs(act).length === 2, 10_000);
    const idem = seen[0]! as unknown as { root: Frame };
    expect([...idem.root.kids.values()].every((k) => k.busy === 0)).toBe(true);
  });

  it('esecuzioni concorrenti della stessa azione: ognuna ha la propria radice e il proprio registro', async () => {
    const act = await action({ name: 'r3 concorrenti', maxAttempts: 2, retryDelayMs: 1500, subActions: [node('d', 'core.delay', { ms: '300' }), randomGroup('g', [add('A', 'twitch:r3c', 10), add('B', 'twitch:r3c', 50)]), boom()] });
    watchIdem();
    const seq = [0.1, 0.9];
    let i = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => seq[i++ % seq.length]!);
    await manualRun(act);
    await manualRun(act);
    await waitUntil(() => runs(act).length === 4, 15_000);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.root).not.toBe(seen[1]!.root);
    const retries = runs(act).filter((r) => r.attempt === 2);
    expect(retries).toHaveLength(2);
    const picks = retries.map((r) => Object.values(argsOf(r).__decisions as Record<string, [number, string]>)[0]![1]).sort();
    expect(picks).toEqual(['A', 'B']);
    rnd.fallback = 0.5;
    await waitUntil(settled(act, 4), 15_000);
    expect(ledger('twitch:r3c')).toHaveLength(2);
    expect(balance('twitch:r3c')).toBe(60);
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

  it('esecuzioni concorrenti: i contatori non si contaminano (ognuna entro il limite da sola, oltre sommate)', async () => {
    const m = await bigMacro('ms conc macro'); // 6004 passi
    const mk = (name: string) => action({ name, subActions: [callMacro('c1', m), node('wait', 'core.delay', { ms: '400' })] });
    const a = await mk('ms conc A');
    const b = await mk('ms conc B');
    await manualRun(a);
    await manualRun(b);
    await waitUntil(() => settled(a, 1)() && settled(b, 1)(), 20_000);
    const [ra, rb] = [lastRun(a), lastRun(b)];
    expect(ra).toMatchObject({ status: 'done', steps: 6004 + 2 });
    expect(rb).toMatchObject({ status: 'done', steps: 6004 + 2 });
    // Le due esecuzioni si sono davvero sovrapposte.
    expect(ra.started_at! < rb.finished_at! && rb.started_at! < ra.finished_at!).toBe(true);
  });

  it('con maxAttempts 2 (registro attivo) il limite vale ugualmente per i rami paralleli', async () => {
    const m = await bigMacro('ms reg macro');
    const act = await action({ name: 'ms registro', maxAttempts: 2, retryDelayMs: 300_000, subActions: [group('par', [callMacro('c1', m), callMacro('c2', m)], { concurrent: true })] });
    await manualRun(act);
    await waitUntil(() => runs(act).length === 2, 20_000);
    expect(runs(act)[0]).toMatchObject({ status: 'failed', error: 'Limite di 10000 passi superato', steps: 10_000 });
  });
});

// ───────────────────────────── R-4 ─────────────────────────────

describe('R-4 — scelta registrata riconosciuta per id (decidePick)', () => {
  const ids = (list: N[]) => list.map((n) => n.id);
  const A = () => node('A', 'x', {});
  const B = () => node('B', 'x', {});
  const C = () => node('C', 'x', {});
  /** Prima scelta: B (indice 1 di [A, B, C], 0.5 con pesi uguali); poi riusa il registro su `later`. */
  function pickLater(first: N[], later: N[], randomLater = 0.99): { picked: string | undefined; error: string | null; draws: number } {
    const saved: string[] = [];
    const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(decidePick(fakeCtx((j) => (saved.push(j), true)), null, first)?.id).toBe('B');
    rand.mockReset();
    rand.mockReturnValue(randomLater);
    const c2 = fakeCtx(() => {
      throw new Error('nessuna scrittura attesa');
    });
    c2.idem.decisions = parseDecisions(JSON.parse(saved[0]!))!;
    try {
      const picked = decidePick(c2, null, later)?.id;
      return { picked, error: null, draws: rand.mock.calls.length };
    } catch (e) {
      return { picked: undefined, error: (e as Error).message, draws: rand.mock.calls.length };
    }
  }

  it.each<[string, () => N[], string]>([
    ['invariato', () => [A(), B(), C()], 'B'],
    ['altri figli riordinati, B in testa', () => [B(), C(), A()], 'B'],
    ['figlio aggiunto in coda', () => [A(), B(), C(), node('N', 'x', {})], 'B'],
    ['figlio nuovo in testa', () => [node('N', 'x', {}), A(), B(), C()], 'B'],
    ['A rimosso', () => [B(), C()], 'B'],
    ['A e C rimossi: resta solo B', () => [B()], 'B'],
    ['peso cambiato', () => [{ ...A(), weight: 5 } as N, B(), C()], 'B'],
  ])('%s: stesso figlio, nessuna nuova estrazione', (_n, later, expected) => {
    const r = pickLater([A(), B(), C()], later());
    expect(r).toEqual({ picked: expected, error: null, draws: 0 });
  });

  it('figlio scelto rimosso: errore senza nuova estrazione', () => {
    const r = pickLater([A(), B(), C()], [A(), C()]);
    expect(r.picked).toBeUndefined();
    expect(r.error).toMatch(/non più valida/);
    expect(r.draws).toBe(0);
  });

  it('id duplicati: posizione e id insieme; se la posizione non coincide più, errore', () => {
    const dup = () => [A(), B(), B()];
    expect(pickLater(dup(), dup())).toEqual({ picked: 'B', error: null, draws: 0 });
    // Stessa posizione registrata (1), figlio in coda aggiunto: ancora valido.
    expect(pickLater(dup(), [...dup(), C()])).toEqual({ picked: 'B', error: null, draws: 0 });
    // Con due B la posizione 1 non contiene più B: ambiguo, errore.
    const r = pickLater(dup(), [B(), A(), B()]);
    expect(r.picked).toBeUndefined();
    expect(r.error).toMatch(/non più valida/);
    expect(r.draws).toBe(0);
    // Uno dei due B rimosso: l'id è di nuovo unico, si usa quel figlio.
    expect(pickLater(dup(), [A(), B()])).toEqual({ picked: 'B', error: null, draws: 0 });
  });

  it('il figlio eseguito è sempre quello registrato, mai un altro con id diverso', () => {
    const first = [A(), B(), C()];
    for (const later of [[C(), A(), B()], [B(), A()], [A(), C(), B()], [node('Z', 'x', {}), B()]]) {
      const r = pickLater(first, later);
      expect(r.picked).toBe('B');
      expect(ids(later)).toContain(r.picked);
    }
  });

  it('un gruppo non più casuale ignora la decisione registrata (semantica invariata)', async () => {
    // Il gruppo normale non chiama decidePick: niente da validare, tutti i figli attivi si eseguono.
    const act = await action({ name: 'r4 non casuale', maxAttempts: 2, retryDelayMs: 1500, subActions: [randomGroup('g', [add('A', 'twitch:r4n', 10), add('B', 'twitch:r4n', 50)]), boom()] });
    forceRandom(0.9);
    await manualRun(act);
    await waitUntil(() => runs(act).length === 2, 10_000);
    expect(balance('twitch:r4n')).toBe(50);
    await editAction(act, (x) => {
      ((x.subActions as N[])[0]!.params as Record<string, unknown>).random = false;
    });
    await waitUntil(settled(act, 2), 15_000);
    expect(balance('twitch:r4n')).toBe(60); // A (nuovo) + B già applicato (stessa chiave di idempotenza)
  });
});

describe('R-4 — retry con modifiche ai figli (scelta nel gruppo e al livello principale)', () => {
  type Mut = (kids: N[]) => N[];
  const user = (tag: string) => `twitch:r4${tag}`;
  const kidsFor = (u: string): N[] => [add('A', u, 10), group('B', [add('Bp', u, 50), boom('Bf')]), add('C', u, 30)];
  // B (indice 1) è scelto con 0.5; dopo la modifica il generatore darebbe l'ultimo figlio (0.99).
  async function scenario(top: boolean, tag: string, mutate: Mut): Promise<{ id: string; u: string }> {
    const u = user(tag);
    const subActions = top ? kidsFor(u) : [randomGroup('g', kidsFor(u))];
    const id = await action({ name: `r4 ${top ? 'top' : 'gruppo'} ${tag}`, maxAttempts: 2, retryDelayMs: 1500, ...(top ? { random: true } : {}), subActions });
    forceRandom(0.5);
    await manualRun(id);
    await waitUntil(() => runs(id).length === 2, 10_000);
    expect(balance(u)).toBe(50);
    await editAction(id, (x) => {
      if (top) x.subActions = mutate(x.subActions as N[]);
      else (x.subActions as N[])[0]!.children = mutate((x.subActions as N[])[0]!.children!);
    });
    rnd.fallback = 0.99;
    await waitUntil(settled(id, 2), 15_000);
    return { id, u };
  }
  const disable = (kids: N[], id: string) => kids.map((k) => (k.id === id ? { ...k, enabled: false } : k));
  const moved: Mut = (k) => [k[1]!, k[2]!, k[0]!];
  const cases: [string, Mut][] = [
    ['riordino degli altri figli (B in testa)', moved],
    ['A disattivato', (k) => disable(k, 'A')],
    ['A rimosso', (k) => k.slice(1)],
    ['nuovo figlio in testa', (k) => [add('N', 'twitch:r4n2', 7), ...k]],
    ['resta solo B', (k) => disable(disable(k, 'A'), 'C')],
  ];
  for (const top of [false, true]) {
    for (const [i, [label, mut]] of cases.entries()) {
      it(`${top ? 'livello principale' : 'gruppo casuale'}: ${label} → stesso figlio, un solo effetto, nessuna nuova estrazione`, async () => {
        const { id, u } = await scenario(top, `${top ? 't' : 'g'}${i}`, mut);
        const r = runs(id);
        expect(r.map((x) => x.status)).toEqual(['failed', 'failed']);
        expect(r[1]!.error).toBe('errore dopo l’effetto'); // B rieseguito (fallisce come la prima volta), non un errore di validità
        expect(balance(u)).toBe(50);
        expect(ledger(u)).toEqual([{ delta: 50, idem_key: `sa:${r[0]!.id}:${id}:Bp:1` }]);
        expect(balance('twitch:r4n2')).toBe(0);
      });
    }
    it(`${top ? 'livello principale' : 'gruppo casuale'}: figlio scelto rimosso → errore senza eseguire altri figli né nuova estrazione`, async () => {
      const { id, u } = await scenario(top, `${top ? 't' : 'g'}rm`, (k) => k.filter((x) => x.id !== 'B'));
      const r = runs(id);
      expect(r[1]!.status).toBe('failed');
      expect(r[1]!.error).toMatch(/non più valida/);
      expect(balance(u)).toBe(50); // né C (0.99 lo avrebbe scelto) né una nuova estrazione
    });
  }
  it('id duplicati: stessa posizione, ok; posizione cambiata, errore (livello principale)', async () => {
    // [A, B, B'] con lo stesso id: registrata la posizione 1.
    const mkDup = (u: string): N[] => [add('A', u, 10), group('B', [add('Bp1', u, 50), boom('Bf1')]), group('B', [add('Bp2', u, 70), boom('Bf2')])];
    for (const [tag, mut, ok] of [
      ['dup-ok', (k: N[]) => [...k, add('C', 'twitch:r4dupn', 1)], true],
      ['dup-ko', (k: N[]) => [k[1]!, k[0]!, k[2]!], false],
    ] as const) {
      const u = user(tag);
      const id = await action({ name: `r4 ${tag}`, maxAttempts: 2, retryDelayMs: 1500, random: true, subActions: mkDup(u) });
      forceRandom(0.5);
      await manualRun(id);
      await waitUntil(() => runs(id).length === 2, 10_000);
      expect(balance(u)).toBe(50);
      await editAction(id, (x) => {
        x.subActions = mut(x.subActions as N[]);
      });
      rnd.fallback = 0.99;
      await waitUntil(settled(id, 2), 15_000);
      const r = runs(id)[1]!;
      if (ok) expect(r.error).toBe('errore dopo l’effetto');
      else expect(r.error).toMatch(/non più valida/);
      expect(balance(u)).toBe(50);
    }
  });
});
