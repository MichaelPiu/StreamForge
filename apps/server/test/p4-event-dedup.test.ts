import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database, type Params } from '../src/core/db/database.ts';
import { AUTOMATION_SUBSCRIBER } from '../src/modules/automation/module.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.4.7i e 4.4.7k (D-63) — Deduplicazione per evento dopo il passaggio delle chiavi community.* da
// `<op>:<eventId>:<azione>` a `<op>:sa:<runKey>:<azione>:<nodo>:<n>` (d4da609).
// Domanda: lo stesso evento può generare due esecuzioni con runKey diversi e quindi due effetti economici?
// Bus e motore reali, database temporaneo. Le riconsegne si provocano riportando la consegna a «pending»
// (o «processing», come la lascia un processo terminato) e svegliando il dispatcher: nessuna attesa temporale.
// I guasti sono iniettati solo qui (spy su handleEvent / createRun); ogni test dichiara se lo scenario è
// raggiungibile in produzione o se è una condizione artificiale.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const engine = () => srv.sf.modules.automation!.engine;
const store = () => srv.sf.modules.automation!.store;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const ledgerKeys = (user: string, currency = 'points') => db().all<{ idem_key: string | null }>("SELECT idem_key FROM points_ledger WHERE user = ? AND currency = ? AND kind <> 'admin' ORDER BY created_at, id", [user, currency]).map((x) => x.idem_key);
const xp = (user: string) => db().get<{ xp: number }>('SELECT xp FROM community_profiles WHERE user = ?', [user])?.xp ?? 0;
const redemptions = (itemId: string) => db().all<{ id: string }>('SELECT id FROM community_redemptions WHERE item_id = ?', [itemId]);
type Run = { id: string; status: string; attempt: number; source: string; args: string };
const runs = (actionId: string) => db().all<Run>('SELECT id, status, attempt, source, args FROM automation_runs WHERE action_id = ? ORDER BY queued_at, rowid', [actionId]);
const runKeyOf = (r: Run) => ((JSON.parse(r.args) as Record<string, unknown>).__runKey as string | undefined) ?? r.id;
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
type Delivery = { status: string; attempts: number };
const delivery = (eventId: string) => db().get<Delivery>('SELECT status, attempts FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [eventId, AUTOMATION_SUBSCRIBER]);
const deliveryIs = (eventId: string, status: string, attempts: number) => () => {
  const d = delivery(eventId);
  return d?.status === status && d.attempts === attempts;
};
/** Riconsegna immediata della stessa consegna (come dopo un errore, senza attendere il backoff). */
function redeliver(eventId: string): void {
  db().run("UPDATE event_deliveries SET status = 'pending', next_attempt_at = 0 WHERE event_id = ? AND subscriber = ?", [eventId, AUTOMATION_SUBSCRIBER]);
  (bus() as unknown as { wake(): void }).wake();
}
/**
 * Rinvia di un anno ogni nuovo tentativo automatico del bus verso il motore (istanza corrente): dopo un errore
 * la consegna resta «pending» con `next_attempt_at` lontano e il dispatcher non può intercalarsi con il test,
 * che la riconsegna solo con `redeliver`. Ripristinato in afterEach; un riavvio reale crea un bus nuovo.
 */
const HOLD_MS = 365 * 86_400_000;
const restoreBackoff: (() => void)[] = [];
function holdBusRetries(): void {
  const sub = (bus() as unknown as { subscribers: Map<string, { backoff: (attempt: number) => number }> }).subscribers.get(AUTOMATION_SUBSCRIBER)!;
  const orig = sub.backoff;
  sub.backoff = () => HOLD_MS;
  restoreBackoff.push(() => {
    sub.backoff = orig;
  });
}
/** Il nuovo tentativo automatico è rinviato: nessun dispatch possibile prima di `redeliver`. */
const expectHeld = (eventId: string) =>
  expect(db().get<{ t: number }>('SELECT next_attempt_at AS t FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [eventId, AUTOMATION_SUBSCRIBER])!.t).toBeGreaterThan(Date.now() + 86_400_000);

const node = (id: string, type: string, params: Record<string, unknown>, children?: unknown[]) => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });
const followTrigger = { type: 'event.follow', criteria: {} };

async function inject<T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
}
const created: string[] = [];
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { queueId: 'default', retryDelayMs: 300_000, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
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
let seq = 0;
/** Segue un evento follow; `sourceId` fisso per simulare lo stesso evento ricevuto due volte dalla piattaforma. */
const follow = (login: string, sourceId = `p447i-${++seq}`) => bus().publish({ platform: 'twitch', type: 'follow', sourceId, user: { id: login, login, displayName: login }, data: {} });
async function restart(): Promise<void> {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}

/** Effetti economici completi di un nodo per ciascun tipo: punti, XP, riscatto e gioco. */
const effects = (user: string, itemName: string) => [
  node('p', 'community.add_points', { user, amount: '10' }),
  node('x', 'community.add_xp', { user, amount: '7' }),
  node('b', 'community.buy', { user, item: itemName }),
  node('g', 'community.game', { user, game: 'dice', bet: '10', choice: '3' }),
  node('q', 'points.add', { user, amount: '3' }),
];
/** Un solo effetto per nodo, tutti con il runKey `rk`. */
function expectOnce(user: string, itemId: string, actionId: string, rk: string): void {
  expect(xp(user)).toBe(7);
  expect(redemptions(itemId)).toHaveLength(1);
  const k = ledgerKeys(user);
  // add_points, acquisto, puntata (più l'eventuale vincita) e points.add: una riga ciascuno, mai ripetute.
  expect(k.filter((x) => x === `auto:sa:${rk}:${actionId}:p:1`)).toHaveLength(1);
  expect(k.filter((x) => x === `game:sa:${rk}:${actionId}:g:1:bet`)).toHaveLength(1);
  expect(k.filter((x) => x === `sa:${rk}:${actionId}:q:1`)).toHaveLength(1);
  expect(new Set(k).size).toBe(k.length);
  expect(ledgerKeys(user, 'xp')).toEqual([`autoxp:sa:${rk}:${actionId}:x:1`]);
}

beforeAll(async () => {
  dir = tempDir('sf-p447i-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  expect((await inject('PUT', '/api/v1/community/settings', { earning: { enabled: false }, games: { enabled: true, cooldownSec: 0 } })).status).toBe(200);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const r of restoreBackoff.splice(0)) r();
  for (const id of created.splice(0)) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('identità dell’evento sul bus', () => {
  it('stesso sourceId ricevuto due volte: un solo evento, una sola consegna, una sola esecuzione', async () => {
    const u = 'twitch:e1';
    const a = await action({ name: 'e1', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] });
    const r1 = follow('e1', 'stesso-id');
    const r2 = follow('e1', 'stesso-id');
    expect(r1.duplicate).toBe(false);
    expect(r2).toMatchObject({ duplicate: true, event: { id: r1.event.id } });
    await waitUntil(() => deliveryIs(r1.event.id, 'done', 1)() && settled(a, 1)(), 10_000);
    expect(runs(a).map((r) => r.source)).toEqual([`event:${r1.event.id}:${store().triggers(a)[0]!.id}`]);
    expect(balance(u)).toBe(10);
  });

  it('due eventi distinti con payload identico (sourceId diversi): due esecuzioni e due effetti, come previsto', async () => {
    const u = 'twitch:e2';
    const a = await action({ name: 'e2', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] });
    follow('e2');
    follow('e2');
    await waitUntil(settled(a, 2), 10_000);
    expect(new Set(runs(a).map(runKeyOf)).size).toBe(2);
    expect(balance(u)).toBe(20);
  });
});

describe('riconsegna dello stesso evento (at-least-once del bus)', () => {
  it('dopo un’elaborazione riuscita: nessuna seconda esecuzione, nessun secondo effetto (punti, XP, riscatto, gioco)', async () => {
    const u = 'twitch:r1';
    const it1 = await item('Premio r1', 10);
    await give(u, 100);
    const a = await action({ name: 'r1', subActions: effects(u, 'Premio r1'), triggers: [followTrigger] });
    const ev = follow('r1').event.id;
    await waitUntil(() => deliveryIs(ev, 'done', 1)() && settled(a, 1)(), 10_000);
    const before = balance(u);
    redeliver(ev);
    await waitUntil(deliveryIs(ev, 'done', 2), 10_000);
    expect(runs(a)).toHaveLength(1);
    expect(balance(u)).toBe(before);
    expectOnce(u, it1, a, runs(a)[0]!.id);
  });

  it('dopo un errore prima della creazione dell’esecuzione: la riconsegna crea l’unica esecuzione', async () => {
    const u = 'twitch:r2';
    const a = await action({ name: 'r2', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] });
    holdBusRetries();
    vi.spyOn(engine(), 'handleEvent').mockImplementationOnce(() => {
      throw new Error('guasto prima della creazione');
    });
    const ev = follow('r2').event.id;
    await waitUntil(deliveryIs(ev, 'pending', 1), 10_000);
    expectHeld(ev);
    expect(runs(a)).toHaveLength(0);
    redeliver(ev);
    await waitUntil(() => deliveryIs(ev, 'done', 2)() && settled(a, 1)(), 10_000);
    expect(balance(u)).toBe(10);
  });

  it('dopo un errore successivo alla creazione dell’esecuzione: l’indice unico su event:<evento>:<trigger> blocca la seconda', async () => {
    const u = 'twitch:r3';
    const a = await action({ name: 'r3', subActions: [node('p', 'community.add_points', { user: u, amount: '10' }), node('q', 'points.add', { user: u, amount: '3' })], triggers: [followTrigger] });
    holdBusRetries();
    const eng = engine();
    const orig = eng.handleEvent.bind(eng);
    const spy = vi.spyOn(eng, 'handleEvent').mockImplementationOnce((e, x) => {
      orig(e, x);
      throw new Error('guasto dopo la creazione');
    });
    const ev = follow('r3').event.id;
    await waitUntil(() => deliveryIs(ev, 'pending', 1)() && settled(a, 1)(), 10_000);
    expectHeld(ev);
    redeliver(ev);
    await waitUntil(deliveryIs(ev, 'done', 2), 10_000);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.results[1]).toMatchObject({ type: 'return', value: 0 }); // nessuna esecuzione creata alla riconsegna
    expect(runs(a)).toHaveLength(1);
    expect(balance(u)).toBe(13);
  });

  it('errore tra due trigger dello stesso evento: la riconsegna crea solo l’esecuzione mancante', async () => {
    const u = 'twitch:r4';
    const a = await action({ name: 'r4 A', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] });
    const b = await action({ name: 'r4 B', subActions: [node('p', 'community.add_points', { user: u, amount: '50' })], triggers: [followTrigger] });
    holdBusRetries();
    const st = store();
    const origCreate = st.createRun.bind(st);
    // Il guasto colpisce il secondo trigger valutato (l'ordine dei trigger non è garantito dal test).
    let first: string | null = null;
    let fault = true;
    vi.spyOn(st, 'createRun').mockImplementation((r) => {
      if (r.source.startsWith('event:')) {
        first ??= r.actionId;
        if (fault && r.actionId !== first) {
          fault = false;
          throw new Error('guasto sul secondo trigger');
        }
      }
      return origCreate(r);
    });
    const ev = follow('r4').event.id;
    await waitUntil(deliveryIs(ev, 'pending', 1), 10_000);
    expectHeld(ev);
    // L'eccezione interrompe handleEvent prima del pump finale: l'esecuzione creata resta in coda.
    expect(runs(first!).map((r) => r.status)).toEqual(['queued']);
    expect(runs(first === a ? b : a)).toHaveLength(0);
    redeliver(ev);
    await waitUntil(() => deliveryIs(ev, 'done', 2)() && settled(a, 1)() && settled(b, 1)(), 10_000);
    expect(runs(a)).toHaveLength(1);
    expect(runs(b)).toHaveLength(1);
    expect(balance(u)).toBe(60);
  });
});

describe('riavvio nei punti critici', () => {
  it('processo terminato dopo la creazione dell’esecuzione e prima di segnare la consegna: nessun duplicato', async () => {
    const u = 'twitch:k1';
    const it1 = await item('Premio k1', 10);
    await give(u, 100);
    const a = await action({ name: 'k1', subActions: effects(u, 'Premio k1'), triggers: [followTrigger] });
    // Stato su disco al momento della terminazione: esecuzione in coda (mai partita), consegna «processing».
    vi.spyOn(engine(), 'pump').mockImplementation(() => undefined);
    const ev = follow('k1').event.id;
    await waitUntil(() => deliveryIs(ev, 'done', 1)() && runs(a).length === 1, 10_000);
    expect(runs(a)[0]!.status).toBe('queued');
    db().run("UPDATE event_deliveries SET status = 'processing' WHERE event_id = ? AND subscriber = ?", [ev, AUTOMATION_SUBSCRIBER]);
    vi.restoreAllMocks();
    await restart(); // il bus rimette la consegna in «pending» e la riconsegna; il motore riprende la coda
    await waitUntil(() => deliveryIs(ev, 'done', 2)() && settled(a, 1)(), 10_000);
    expect(runs(a).map((r) => [r.status, r.attempt])).toEqual([['done', 1]]);
    expectOnce(u, it1, a, runs(a)[0]!.id);
  });

  it('processo terminato durante l’esecuzione: ripresa con lo stesso runKey, riconsegna ignorata, un solo effetto', async () => {
    const u = 'twitch:k2';
    const it1 = await item('Premio k2', 10);
    await give(u, 100);
    const a = await action({ name: 'k2', maxAttempts: 2, subActions: effects(u, 'Premio k2'), triggers: [followTrigger] });
    const ev = follow('k2').event.id;
    await waitUntil(() => deliveryIs(ev, 'done', 1)() && settled(a, 1)(), 10_000);
    const before = balance(u);
    db().run("UPDATE automation_runs SET status = 'running' WHERE action_id = ?", [a]);
    db().run("UPDATE event_deliveries SET status = 'processing' WHERE event_id = ? AND subscriber = ?", [ev, AUTOMATION_SUBSCRIBER]);
    await restart();
    await waitUntil(() => deliveryIs(ev, 'done', 2)() && settled(a, 2)(), 10_000);
    const r = runs(a);
    expect(r.map((x) => [x.status, x.attempt, x.source.split(':')[0]])).toEqual([['interrupted', 1, 'event'], ['done', 2, 'retry']]);
    expect(runKeyOf(r[1]!)).toBe(r[0]!.id);
    expect(balance(u)).toBe(before);
    expectOnce(u, it1, a, r[0]!.id);
  });
});

describe('trigger, nodi e tentativi', () => {
  it('stesso evento su due azioni diverse (trigger distinti legittimi): una esecuzione e un effetto per azione', async () => {
    const u = 'twitch:t1';
    const a = await action({ name: 't1 A', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] });
    const b = await action({ name: 't1 B', subActions: [node('p', 'community.add_points', { user: u, amount: '50' })], triggers: [followTrigger] });
    follow('t1');
    await waitUntil(() => settled(a, 1)() && settled(b, 1)(), 10_000);
    expect(balance(u)).toBe(60);
  });

  it('stessa azione con due trigger che corrispondono allo stesso evento: due esecuzioni, due effetti (cambiamento rispetto alle chiavi per evento)', async () => {
    // Prima di d4da609 la chiave community era `auto:<eventId>:<azione>`: la seconda esecuzione era un duplicato
    // (un solo accredito), mentre points.* accreditava già due volte. Ora community.* si comporta come points.*.
    const u = 'twitch:t2';
    const a = await action({ name: 't2', subActions: [node('p', 'community.add_points', { user: u, amount: '10' }), node('q', 'points.add', { user: u, amount: '1' })], triggers: [followTrigger, { ...followTrigger }] });
    const ev = follow('t2').event.id;
    await waitUntil(settled(a, 2), 10_000);
    const trig = store().triggers(a).map((t) => t.id);
    expect(runs(a).map((r) => r.source).sort()).toEqual(trig.map((t) => `event:${ev}:${t}`).sort());
    expect(new Set(runs(a).map(runKeyOf)).size).toBe(2);
    expect(balance(u)).toBe(2 * (10 + 1));
  });

  it('due nodi community nella stessa azione e nello stesso evento: entrambi applicati una volta (K-1)', async () => {
    const u = 'twitch:t3';
    const a = await action({ name: 't3', subActions: [node('p1', 'community.add_points', { user: u, amount: '10' }), node('p2', 'community.add_points', { user: u, amount: '5' })], triggers: [followTrigger] });
    follow('t3');
    await waitUntil(settled(a, 1), 10_000);
    const rk = runs(a)[0]!.id;
    expect(ledgerKeys(u)).toEqual([`auto:sa:${rk}:${a}:p1:1`, `auto:sa:${rk}:${a}:p2:1`]);
    expect(balance(u)).toBe(15);
  });

  it('nuovo tentativo ordinario della stessa esecuzione nata da un evento: stesso runKey, nessun secondo effetto', async () => {
    const u = 'twitch:t4';
    const it1 = await item('Premio t4', 10);
    await give(u, 100);
    const a = await action({ name: 't4', maxAttempts: 2, subActions: [...effects(u, 'Premio t4'), node('boom', 'core.fail', { message: 'errore dopo gli effetti' })], triggers: [followTrigger] });
    follow('t4');
    await waitUntil(() => runs(a).length === 2, 10_000);
    const before = balance(u);
    const queued = runs(a)[1]!;
    expect(queued).toMatchObject({ status: 'queued', attempt: 2 });
    db().run('UPDATE automation_runs SET not_before = 0 WHERE id = ?', [queued.id]);
    engine().pump();
    await waitUntil(settled(a, 2), 10_000);
    const r = runs(a);
    expect(r.map((x) => x.source.split(':')[0])).toEqual(['event', 'retry']);
    expect(runKeyOf(r[1]!)).toBe(r[0]!.id);
    expect(balance(u)).toBe(before);
    expectOnce(u, it1, a, r[0]!.id);
  });
});

// --- Step 4.4.7k (D-63): la pulizia delle esecuzioni conserva quelle nate da eventi la cui consegna al
// motore non è «done». I «7 giorni» si ottengono portando `finished_at` all'epoca, nessuna attesa.
const HISTORY = 7 * 86_400_000;
const prune = () => store().pruneRuns(HISTORY, AUTOMATION_SUBSCRIBER);
const age = (...actionIds: string[]) => {
  for (const a of actionIds) db().run('UPDATE automation_runs SET finished_at = 1 WHERE action_id = ? AND finished_at IS NOT NULL', [a]);
};
/** Stato della consegna al motore; `next_attempt_at` 0 = scaduta (come dopo un lungo spegnimento). */
const setDelivery = (eventId: string, status: string, nextAttemptAt = 0) =>
  db().run('UPDATE event_deliveries SET status = ?, next_attempt_at = ? WHERE event_id = ? AND subscriber = ?', [status, nextAttemptAt, eventId, AUTOMATION_SUBSCRIBER]);
const ids = (actionId: string) => runs(actionId).map((r) => r.id);
const count = (actionId: string) => runs(actionId).length;
const FAR = Date.now() + 365 * 86_400_000;
/**
 * Guasto persistente sulla creazione delle esecuzioni da evento dopo il primo trigger valutato:
 * il primo crea la sua esecuzione, il successivo lancia (handleEvent si interrompe lì).
 * Vive solo sull'istanza corrente dello store: un riavvio reale lo rimuove.
 */
function faultAfterFirst(): { first: () => string } {
  const st = store();
  const orig = st.createRun.bind(st);
  let first: string | null = null;
  vi.spyOn(st, 'createRun').mockImplementation((r) => {
    if (r.source.startsWith('event:')) {
      first ??= r.actionId;
      if (r.actionId !== first) throw new Error('guasto persistente dopo il primo trigger');
    }
    return orig(r);
  });
  return { first: () => first! };
}
/** Esecuzione sintetica conclusa (o no) con l'origine data: per i casi di sola pulizia. */
function synthRun(source: string, status: 'queued' | 'running' | 'done' | 'failed' | 'interrupted', finishedAt: number | null): string {
  const id = store().createRun({ actionId: 'p447k-synth', actionName: 'synth', queueId: 'default', source, args: {}, status })!;
  db().run('UPDATE automation_runs SET finished_at = ? WHERE id = ?', [finishedAt, id]);
  return id;
}
const exists = (runId: string) => !!db().get('SELECT 1 FROM automation_runs WHERE id = ?', [runId]);
/** Evento reale senza trigger corrispondenti: consegne vere per tutti i sottoscrittori. */
async function bareEvent(): Promise<string> {
  const ev = bus().publish({ platform: 'twitch', type: 'raid', sourceId: `p447k-${++seq}`, user: { id: 'x', login: 'x', displayName: 'x' }, data: { viewers: 1 } }).event.id;
  await waitUntil(deliveryIs(ev, 'done', 1), 10_000);
  return ev;
}

describe('D-63: consegna parziale, poi pulizia e riconsegna (T1, T2, T3, T13)', () => {
  /**
   * Due azioni sullo stesso evento, ciascuna con tutti gli effetti economici su un utente distinto.
   * Primo tentativo di consegna: la prima azione crea ed esegue la sua esecuzione, la seconda fallisce.
   */
  async function partial(tag: string) {
    const uA = `twitch:${tag}a`;
    const uB = `twitch:${tag}b`;
    const iA = await item(`Premio ${tag}a`, 10);
    const iB = await item(`Premio ${tag}b`, 10);
    await give(uA, 100);
    await give(uB, 100);
    const a = await action({ name: `${tag} A`, subActions: effects(uA, `Premio ${tag}a`), triggers: [followTrigger] });
    const b = await action({ name: `${tag} B`, subActions: effects(uB, `Premio ${tag}b`), triggers: [followTrigger] });
    holdBusRetries();
    const f = faultAfterFirst();
    const ev = follow(tag).event.id;
    await waitUntil(deliveryIs(ev, 'pending', 1), 10_000);
    expectHeld(ev);
    // Nuovo tentativo del bus rinviato: nessuna riconsegna automatica durante la preparazione del test.
    setDelivery(ev, 'pending', FAR);
    const okId = f.first();
    const other = okId === a ? b : a;
    // handleEvent si è interrotto prima del pump: l'esecuzione creata parte al pump successivo.
    engine().pump();
    await waitUntil(settled(okId, 1), 10_000);
    expect(count(other)).toBe(0);
    const ok = { id: okId, user: okId === a ? uA : uB, item: okId === a ? iA : iB };
    const missing = { id: other, user: other === a ? uA : uB, item: other === a ? iA : iB };
    return { ev, ok, missing, okRun: ids(okId)[0]!, okBalance: balance(ok.user) };
  }
  async function expectRecovered(p: Awaited<ReturnType<typeof partial>>) {
    await waitUntil(() => delivery(p.ev)?.status === 'done' && settled(p.ok.id, 1)() && settled(p.missing.id, 1)(), 10_000);
    // T13: nessun effetto ripetuto (punti, XP, riscatto, puntata, points.add) per nessuno dei due.
    expect(balance(p.ok.user)).toBe(p.okBalance);
    expectOnce(p.ok.user, p.ok.item, p.ok.id, p.okRun);
    // Il trigger già elaborato non ha una seconda esecuzione; quello mancante ne ha una sola.
    expect(ids(p.ok.id)).toEqual([p.okRun]);
    expect(count(p.missing.id)).toBe(1);
    expectOnce(p.missing.user, p.missing.item, p.missing.id, ids(p.missing.id)[0]!);
  }

  it('T1 — consegna «dead», pulizia al riavvio, retry manuale: l’esecuzione resta, nessun secondo accredito', async () => {
    const p = await partial('k1d');
    setDelivery(p.ev, 'dead');
    age(p.ok.id);
    await restart(); // engine.start() pulisce prima che il bus riparta
    expect(ids(p.ok.id)).toEqual([p.okRun]);
    expect(delivery(p.ev)?.status).toBe('dead');
    expect((await inject('POST', '/api/v1/events/deliveries/retry', { eventId: p.ev, subscriber: AUTOMATION_SUBSCRIBER })).status).toBe(200);
    await expectRecovered(p);
  });

  it('T2 — consegna «pending» oltre la retention (server spento > 7 giorni): riconsegna automatica senza duplicati', async () => {
    const p = await partial('k2p');
    setDelivery(p.ev, 'pending', 0);
    age(p.ok.id);
    await restart(); // pulizia, poi bus.start() riconsegna da solo
    await expectRecovered(p);
  });

  it('T3 — consegna «processing» recuperata al riavvio: l’esecuzione conclusa associata resta', async () => {
    const p = await partial('k3r');
    setDelivery(p.ev, 'processing');
    age(p.ok.id);
    await restart(); // processing → pending, poi riconsegna
    await expectRecovered(p);
  });
});

describe('D-63: pulizia condizionata (T4–T12)', () => {
  it('T4 — tre trigger, guasto sul secondo, pulizia: la riconsegna crea solo le esecuzioni mancanti', async () => {
    const u = 'twitch:k4';
    const acts = [await action({ name: 'k4 A', subActions: [node('p', 'community.add_points', { user: u, amount: '1' })], triggers: [followTrigger] }), await action({ name: 'k4 B', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] }), await action({ name: 'k4 C', subActions: [node('p', 'community.add_points', { user: u, amount: '100' })], triggers: [followTrigger] })];
    const st = store();
    const orig = st.createRun.bind(st);
    let calls = 0;
    holdBusRetries();
    vi.spyOn(st, 'createRun').mockImplementation((r) => {
      if (r.source.startsWith('event:') && ++calls === 2) throw new Error('guasto sul secondo trigger');
      return orig(r);
    });
    const ev = follow('k4').event.id;
    await waitUntil(deliveryIs(ev, 'pending', 1), 10_000);
    expectHeld(ev);
    setDelivery(ev, 'pending', FAR);
    vi.restoreAllMocks();
    engine().pump();
    const done = acts.filter((x) => count(x) === 1);
    expect(done).toHaveLength(1);
    await waitUntil(settled(done[0]!, 1), 10_000);
    // Prima della riconsegna: solo l'esecuzione del primo trigger valutato, con il suo solo accredito.
    const amounts = new Map([[acts[0]!, 1], [acts[1]!, 10], [acts[2]!, 100]]);
    expect(balance(u)).toBe(amounts.get(done[0]!));
    expect(ledgerKeys(u)).toEqual([`auto:sa:${ids(done[0]!)[0]!}:${done[0]!}:p:1`]);
    const keep = ids(done[0]!)[0]!;
    age(done[0]!);
    prune();
    expect(ids(done[0]!)).toEqual([keep]);
    redeliver(ev);
    await waitUntil(() => deliveryIs(ev, 'done', 2)() && acts.every((x) => settled(x, 1)()), 10_000);
    expect(ids(done[0]!)).toEqual([keep]);
    expect(balance(u)).toBe(111);
  });

  it('T5 — consegna «done»: la pulizia ordinaria elimina l’esecuzione da evento', async () => {
    const u = 'twitch:k5';
    const a = await action({ name: 'k5', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] });
    const ev = follow('k5').event.id;
    await waitUntil(() => deliveryIs(ev, 'done', 1)() && settled(a, 1)(), 10_000);
    prune();
    expect(count(a)).toBe(1); // entro la retention: resta
    age(a);
    prune();
    expect(count(a)).toBe(0);
    expect(balance(u)).toBe(10);
  });

  it('T6 — consegna «done» già eliminata dal bus (retention 7 giorni): l’esecuzione viene eliminata', async () => {
    const a = await action({ name: 'k6', subActions: [node('p', 'community.add_points', { user: 'twitch:k6', amount: '10' })], triggers: [followTrigger] });
    const ev = follow('k6').event.id;
    await waitUntil(() => deliveryIs(ev, 'done', 1)() && settled(a, 1)(), 10_000);
    db().run('DELETE FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [ev, AUTOMATION_SUBSCRIBER]);
    age(a);
    prune();
    expect(count(a)).toBe(0);
  });

  it('T7 — esecuzioni manuali, API, requeue e retry: pulizia invariata anche con la consegna dell’evento non conclusa', async () => {
    const ev = await bareEvent();
    setDelivery(ev, 'dead');
    const protectedRun = synthRun(`event:${ev}:trig1`, 'done', 1);
    const others = [synthRun('manual:admin', 'done', 1), synthRun('api:p447k', 'failed', 1), synthRun(`retry:${protectedRun}`, 'interrupted', 1), synthRun(`requeue:${protectedRun}`, 'done', 1), synthRun('schedule:x', 'done', 1)];
    prune();
    expect(exists(protectedRun)).toBe(true);
    expect(others.map(exists)).toEqual(others.map(() => false));
    setDelivery(ev, 'done');
  });

  it('T8 — tre riavvii con consegna «dead»: l’esecuzione sopravvive; dopo la consegna riuscita torna eleggibile', async () => {
    const u = 'twitch:k8';
    const a = await action({ name: 'k8', subActions: [node('p', 'community.add_points', { user: u, amount: '10' })], triggers: [followTrigger] });
    const ev = follow('k8').event.id;
    await waitUntil(() => deliveryIs(ev, 'done', 1)() && settled(a, 1)(), 10_000);
    const keep = ids(a);
    setDelivery(ev, 'dead');
    age(a);
    for (let i = 0; i < 3; i++) {
      await restart();
      expect(ids(a)).toEqual(keep);
      expect(delivery(ev)?.status).toBe('dead');
    }
    expect((await inject('POST', '/api/v1/events/deliveries/retry', { eventId: ev, subscriber: AUTOMATION_SUBSCRIBER })).status).toBe(200);
    await waitUntil(() => delivery(ev)?.status === 'done', 10_000);
    expect(ids(a)).toEqual(keep); // la riconsegna non ha creato nulla
    await restart();
    expect(count(a)).toBe(0); // pulizia ordinaria
    expect(balance(u)).toBe(10);
  });

  it('T9 — isolamento: una consegna non conclusa di un altro sottoscrittore non trattiene l’esecuzione', async () => {
    const ev = await bareEvent();
    const others = db().all<{ subscriber: string }>('SELECT subscriber FROM event_deliveries WHERE event_id = ? AND subscriber <> ?', [ev, AUTOMATION_SUBSCRIBER]);
    expect(others.length).toBeGreaterThan(0);
    db().run("UPDATE event_deliveries SET status = 'dead' WHERE event_id = ? AND subscriber <> ?", [ev, AUTOMATION_SUBSCRIBER]);
    const r = synthRun(`event:${ev}:trig1`, 'done', 1);
    prune();
    expect(exists(r)).toBe(false);
    // Controprova: con la consegna del motore non conclusa la stessa esecuzione resta.
    setDelivery(ev, 'dead');
    const r2 = synthRun(`event:${ev}:trig2`, 'done', 1);
    prune();
    expect(exists(r2)).toBe(true);
    db().run("UPDATE event_deliveries SET status = 'done' WHERE event_id = ?", [ev]);
    prune();
    expect(exists(r2)).toBe(false);
  });

  it('T11 — più eventi e più trigger per evento: esecuzioni trattenute e poi eliminate (crescita misurata)', async () => {
    // 5 trigger per evento: tre azioni con un trigger e una con due. 4 eventi → 20 esecuzioni.
    const acts = [
      await action({ name: 'k11 A', subActions: [node('p', 'community.add_points', { user: 'twitch:k11', amount: '1' })], triggers: [followTrigger] }),
      await action({ name: 'k11 B', subActions: [node('p', 'community.add_points', { user: 'twitch:k11', amount: '1' })], triggers: [followTrigger] }),
      await action({ name: 'k11 C', subActions: [node('p', 'community.add_points', { user: 'twitch:k11', amount: '1' })], triggers: [followTrigger] }),
      await action({ name: 'k11 D', subActions: [node('p', 'community.add_points', { user: 'twitch:k11', amount: '1' })], triggers: [followTrigger, { ...followTrigger }] }),
    ];
    const evs = [follow('k11'), follow('k11'), follow('k11'), follow('k11')].map((r) => r.event.id);
    const total = () => acts.reduce((n, x) => n + count(x), 0);
    await waitUntil(() => evs.every((e) => delivery(e)?.status === 'done') && total() === 20 && acts.every((x) => runs(x).every((r) => r.status === 'done')), 10_000);
    const perEvent = (e: string) => db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE source LIKE ?', [`event:${e}:%`])!.n;
    expect(evs.map(perEvent)).toEqual([5, 5, 5, 5]);
    // Tre consegne non concluse in stati diversi, una conclusa.
    setDelivery(evs[0]!, 'dead');
    setDelivery(evs[1]!, 'processing');
    setDelivery(evs[2]!, 'pending', FAR); // in attesa di un nuovo tentativo lontano: il dispatcher non la tocca
    age(...acts);
    prune();
    const kept = evs.map(perEvent);
    expect(kept).toEqual([5, 5, 5, 0]); // 3 consegne non concluse trattengono 15 esecuzioni, non 3
    expect(total()).toBe(15);
    for (const e of evs.slice(0, 3)) setDelivery(e, 'done');
    prune();
    expect(total()).toBe(0);
    expect(balance('twitch:k11')).toBe(20);
  });

  it('T12 — esecuzioni non concluse o entro la retention non vengono eliminate', async () => {
    const ev = await bareEvent();
    const keep = [synthRun(`event:${ev}:q`, 'queued', null), synthRun(`event:${ev}:r`, 'running', null), synthRun(`event:${ev}:recent`, 'done', Date.now()), synthRun('manual:admin', 'done', Date.now()), synthRun('manual:admin', 'queued', null)];
    const control = synthRun('manual:admin', 'done', 1);
    prune();
    expect(keep.map(exists)).toEqual(keep.map(() => true));
    expect(exists(control)).toBe(false);
    db().run("DELETE FROM automation_runs WHERE action_id = 'p447k-synth'");
  });

  it('piano della query: ricerca per chiave primaria su event_deliveries e indice su finished_at', () => {
    let sql = '';
    let params: Params = [];
    const d = db();
    const orig = d.run.bind(d);
    vi.spyOn(d, 'run').mockImplementation((q: string, p?: Params) => {
      if (q.includes('DELETE FROM automation_runs')) {
        sql = q;
        params = p ?? [];
      }
      return orig(q, p);
    });
    prune();
    vi.restoreAllMocks();
    const plan = d.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params).map((r) => r.detail);
    expect(plan.some((x) => /SEARCH automation_runs USING INDEX automation_runs_finished \(finished_at<\?\)/.test(x))).toBe(true);
    // La chiave primaria (event_id, subscriber) di una tabella non rowid è l'indice automatico sqlite_autoindex_event_deliveries_1.
    expect(plan.some((x) => /SEARCH d USING (PRIMARY KEY|INDEX sqlite_autoindex_event_deliveries_1) \(event_id=\? AND subscriber=\?\)/.test(x))).toBe(true);
    expect(plan.some((x) => /SCAN (d|event_deliveries)\b/.test(x))).toBe(false);
  });
});

describe('D-63: compatibilità con un database esistente (T10)', () => {
  it('database popolato con lo schema già in uso: nessuna migrazione, pulizia condizionata al primo avvio', async () => {
    const dir2 = tempDir('sf-p447k-compat-');
    try {
      const first = await startServer({ dataDir: dir2 });
      await first.close();
      const raw = new Database(join(dir2, 'streamforge.db'));
      let migrations: number;
      try {
        migrations = raw.get<{ n: number }>('SELECT COUNT(*) AS n FROM schema_migrations')!.n;
        // Righe scritte come le scrive la versione precedente: evento, consegna «dead», esecuzioni concluse da tempo.
        const evDead = '01JAAAAAAAAAAAAAAAAAAAAAAA';
        const evDone = '01JBBBBBBBBBBBBBBBBBBBBBBB';
        for (const [ev, st] of [[evDead, 'dead'], [evDone, 'done']] as const) {
          raw.run("INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, data) VALUES (?, 'twitch', 'follow', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}')", [ev, `old-${ev}`]);
          raw.run('INSERT INTO event_deliveries (event_id, subscriber, status, attempts, next_attempt_at, updated_at) VALUES (?, ?, ?, 8, 0, ?)', [ev, AUTOMATION_SUBSCRIBER, st, Date.now()]);
        }
        const ins = (id: string, source: string) =>
          raw.run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at, not_before, finished_at) VALUES (?, 'old', 'old', 'default', 'done', 1, ?, '{}', 1, 0, 1)", [id, source]);
        ins('run-dead-1', `event:${evDead}:t1`);
        ins('run-dead-2', `event:${evDead}:t2`);
        ins('run-done-1', `event:${evDone}:t1`);
        ins('run-manual', 'manual:admin');
      } finally {
        raw.close();
      }
      const srv2 = await startServer({ dataDir: dir2 }); // engine.start() → pruneRuns
      try {
        const left = srv2.sf.ctx.db.all<{ id: string }>("SELECT id FROM automation_runs WHERE action_id = 'old' ORDER BY id").map((r) => r.id);
        expect(left).toEqual(['run-dead-1', 'run-dead-2']);
        expect(srv2.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM schema_migrations')!.n).toBe(migrations);
      } finally {
        await srv2.close();
      }
    } finally {
      cleanup(dir2);
    }
  });
});
