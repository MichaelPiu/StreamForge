import WebSocket from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActionDef, StreamEvent, SubActionNode, TimerDef } from '@streamforge/shared';
import { join } from 'node:path';
import { Database } from '../src/core/db/database.ts';
import { ulid } from '../src/core/ids.ts';
import { currentOrigin, currentRestriction, withRestriction } from '../src/core/origin.ts';
import { ACTOR_ADMIN, AutomationEngine, eventActor, type RunCtx, type SubActionHandler } from '../src/modules/automation/engine.ts';
import { resolveProvenance } from '../src/modules/automation/provenance.ts';
import type { AutomationStore, RestoreMark } from '../src/modules/automation/store.ts';
import { ADMIN_PASSWORD, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4e.2c.3.1 — E4-22: un timer acceso da un'esecuzione soggetta a restrizioni di ripristino le conserva per tutto il ciclo di
// attivazione, anche quando la riga dell'esecuzione non c'è più. Server, bus, motore, Scheduler e SQLite reali su file temporanei; dati
// sintetici e contrassegni scritti a mano (nessun codice di produzione li crea ancora). Gli scatti partono dal setTimeout vero dello
// Scheduler, portato a scadenza. Le spie sostituiscono i gestori prima che i servizi partano e registrano se il motore li ha chiamati davvero.
// E4-39…E4-42: accendere un timer spento, importarlo e crearlo sono richieste distinte, e nessun salvataggio ordinario libera un timer.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const KNOWN = uuid(2);
const MARK = { v: 1, ids: [KNOWN] };
const M2 = { v: 1, ids: [uuid(3)] };
const LOST = { v: 1, ids: [], incomplete: true };

let srv: TestServer;
let s: Session;
let dir: string;
let seq = 0;
let calls: string[] = [];
let seen: Record<string, unknown>[] = [];
/** E4-29: eventi letti con un'origine e un contrassegno insieme. Deve restare vuoto. */
const both: string[] = [];

const engine = () => srv.sf.modules.automation.engine;
const inner = (e: AutomationEngine = engine()) => e as unknown as { store: AutomationStore; handlers: Map<string, SubActionHandler>; restrictionOf(e: StreamEvent, o: null): RestoreMark | null };
const store = () => inner().store;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;

const begin = AutomationEngine.prototype.start;
const readRestriction = AutomationEngine.prototype.restrictionOf;
beforeAll(async () => {
  AutomationEngine.prototype.start = function () {
    inner(this).handlers.set('core.comment', (c: RunCtx) => void (seen.push(Object.fromEntries(c.args)), calls.push(`ordinario:${c.action.id}`)));
    inner(this).handlers.set('net.fetch', (c: RunCtx) => void calls.push(`vietato:${c.action.id}`));
    begin.call(this);
  };
  AutomationEngine.prototype.restrictionOf = function (this: AutomationEngine, e, o) {
    if (Object.hasOwn(e.data, '__restored') && Object.hasOwn(e.data, '__origin')) both.push(`${e.platform}:${e.type}`);
    return readRestriction.call(this, e, o);
  };
  dir = tempDir('sf-restore-timers-');
  srv = await startServer({ dataDir: dir });
  await restart((d) => {
    d.run("INSERT INTO restore_finalizations VALUES (?, 3, ?, 'x', 'x', 0, 0)", [KNOWN, KNOWN]);
    d.run("INSERT INTO automation_queues (id, name, blocking, paused) VALUES ('parallela', 'parallela', 0, 0)");
  });
}, 60_000);
afterAll(async () => {
  AutomationEngine.prototype.start = begin;
  AutomationEngine.prototype.restrictionOf = readRestriction;
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  calls = [];
  seen = [];
});

async function restart(edit: (d: Database) => void = () => {}): Promise<void> {
  await srv.close();
  const d = new Database(join(dir, 'streamforge.db'));
  try {
    edit(d);
  } finally {
    d.close();
  }
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}

const node = (type: string, params: Record<string, unknown> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params });
const action = (subActions: SubActionNode[], id = `a${++seq}`): string => {
  store().saveAction({
    id, name: id, group: '', queueId: 'parallela', enabled: true, random: false, concurrent: false, alwaysRun: false, priority: 0, maxAttempts: 1, retryDelayMs: 50, timeoutMs: 30_000,
    onError: 'stop', kind: 'action', subActions,
  } as unknown as ActionDef);
  return id;
};
const hook = (id: string, actionId: string) => store().saveTrigger({ id: `t${++seq}`, actionId, type: 'timer', enabled: true, criteria: { timerId: id } } as never);

type Run = { id: string; status: string; args: string };
type Ev = { id: string; platform: string; data: string };
const idle = () =>
  waitUntil(
    () =>
      db().get("SELECT 1 AS x FROM event_deliveries WHERE status NOT IN ('done', 'dead') LIMIT 1") === undefined &&
      db().get("SELECT 1 AS x FROM automation_runs WHERE status IN ('queued', 'running') LIMIT 1") === undefined,
    15_000,
  );
const runsOf = (eventId: string) => db().all<Run>('SELECT id, status, args FROM automation_runs WHERE source LIKE ? ORDER BY rowid', [`event:${eventId}:%`]);
const evs = (id: string) => db().all<Ev>("SELECT id, platform, data FROM events WHERE type = 'timer' ORDER BY rowid").filter((e) => (JSON.parse(e.data) as { timerId: string }).timerId === id);
const markIn = (json: string) => (JSON.parse(json) as Record<string, unknown>).__restored ?? null;
const holds = (run: string) => db().all<{ reason: string }>("SELECT reason FROM restore_holds WHERE kind = 'run' AND ref = ?", [run]).map((h) => h.reason).join();
/** [contrassegno dell'evento, poi per ogni esecuzione: esito, contrassegno, sospensione]. */
const shape = (e: Ev) => [markIn(e.data), ...runsOf(e.id).map((r) => [r.status, markIn(r.args), holds(r.id)])];
const FREE = [null, ['done', null, '']];
/** Con un id di ripristino registrato la sospensione si scrive; con uno sconosciuto l'esecuzione si ferma lo stesso. */
const HELD = (m: unknown = MARK, h = 'run_blocked') => [m, ['interrupted', m, h]];
/** [gestore ordinario, gestore vietato] chiamati davvero. */
const hits = (l: string) => [calls.filter((c) => c === `ordinario:${l}`).length, calls.filter((c) => c === `vietato:${l}`).length];

const raw = (id: string) => {
  const r = db().get<{ def: string }>('SELECT def FROM automation_timers WHERE id = ?', [id]);
  return r ? (JSON.parse(r.def) as TimerDef & Record<string, unknown>) : null;
};
const state = (id: string) => {
  const r = raw(id);
  return r && [r.enabled, r.__restored];
};
const DEF = (id: string): TimerDef & Record<string, unknown> => {
  const { __restored: _m, ...d } = raw(id)!;
  return d as TimerDef & Record<string, unknown>;
};
type Reply = Record<string, unknown> & { id: string };
const put = (id: string, body: unknown) => call<Reply>(srv.base, s, 'PUT', `/api/v1/automation/timers/${id}`, body);
const save = (id: string, o: Record<string, unknown> = {}) => put(id, { ...DEF(id), ...o });
/** L'interruttore della Dashboard: tutta la definizione mostrata, il nuovo stato e quello visto. */
const turn = async (id: string, enabled = true) => expect((await save(id, { enabled, expectedEnabled: raw(id)!.enabled })).status).toBe(200);
const drop = (id: string) => call(srv.base, s, 'DELETE', `/api/v1/automation/timers/${id}`);
/** Timer nuovo creato dall'amministratore, con un'azione in ascolto: prima un nodo ordinario, poi uno vietato dopo un ripristino. */
const timer = async (o: Record<string, unknown> = {}) => {
  const r = await put('new', { name: `tm${++seq}.`, enabled: true, repeat: true, intervalSec: 600, randomMaxSec: 0, lines: 0, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const l = action([node('core.comment'), node('net.fetch')]);
  hook(r.body.id, l);
  return { id: r.body.id, l };
};
const on = (id: string, enabled = true) => node('core.set_timer_state', { timerId: id, enabled });
const start = (a: string, mark?: unknown) => {
  const id = ulid(Date.now());
  db().run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [
    id, a, a, JSON.stringify({ __actor: ACTOR_ADMIN, ...(mark === undefined ? {} : { __restored: mark }) }), Date.now(),
  ]);
  return id;
};
/** Esecuzione vera; poi la sua riga si elimina, come fa la conservazione: da lì in poi conta solo ciò che è salvato con il timer. */
const run = async (nodes: SubActionNode[], mark?: unknown): Promise<string> => {
  const r = start(action(nodes), mark);
  engine().pump();
  await idle();
  const { status } = db().get<{ status: string }>('SELECT status FROM automation_runs WHERE id = ?', [r])!;
  db().run('DELETE FROM automation_runs WHERE id = ?', [r]);
  return status;
};
/** Timer spento, acceso da un'esecuzione con quel contrassegno; `undefined` esplicito: da un'esecuzione libera. */
const limited = async (o: Record<string, unknown> = {}, ...mark: [unknown?]) => {
  const t = await timer({ ...o, enabled: false });
  expect(await run([on(t.id)], mark.length ? mark[0] : MARK)).toBe('done');
  return t;
};

type Task = { name: string; due: number; fn: () => void };
const tasks = () => srv.sf.ctx.scheduler as unknown as { tasks: Map<number, Task>; arm(): void };
const armed = (id: string, name = raw(id)?.name) => [...tasks().tasks.values()].filter((t) => t.name === `timer:${name}`);
/** Porta a scadenza il compito vero: scatta dal setTimeout dello Scheduler. */
const expire = (id: string) => {
  const t = armed(id);
  expect(t, `${id} armato`).toHaveLength(1);
  t[0]!.due = Date.now();
  tasks().arm();
};
const fire = async (id: string) => {
  const n = evs(id).length;
  expire(id);
  await waitUntil(() => evs(id).length === n + 1, 5000);
  await idle();
  return shape(evs(id).at(-1)!);
};
/** Impedisce ogni scrittura sui timer: una risposta diversa da 500 prova che non se ne è tentata nessuna. */
const readOnly = async <T>(fn: () => Promise<T>): Promise<T> => {
  for (const w of ['INSERT', 'UPDATE', 'DELETE']) db().exec(`CREATE TRIGGER prova_${w} BEFORE ${w} ON automation_timers BEGIN SELECT RAISE(ABORT, 'disco pieno'); END`);
  try {
    return await fn();
  } finally {
    for (const w of ['INSERT', 'UPDATE', 'DELETE']) db().exec(`DROP TRIGGER prova_${w}`);
  }
};
type Bundle = Record<'actions' | 'triggers' | 'queues' | 'commands' | 'schedules' | 'timers', unknown[]>;
const send = (b: Partial<Bundle>, mode: 'merge' | 'copy' = 'merge') =>
  call<Record<string, unknown>>(srv.base, s, 'POST', '/api/v1/automation/import', { mode, bundle: { format: 'streamforge.automation', version: 2, name: 'x', exportedAt: '', actions: [], triggers: [], queues: [], commands: [], schedules: [], timers: [], ...b } });
const listed = async (id: string) => (await call<TimerDef[]>(srv.base, s, 'GET', '/api/v1/automation/timers')).body.find((t) => t.id === id)!;

describe('ciclo di attivazione', () => {
  it('acceso da un’esecuzione limitata: ogni scatto resta limitato senza la riga d’origine, e il lavoro indipendente continua', async () => {
    const [a, b] = [await limited(), await timer()];
    expect([await fire(a.id), await fire(a.id), await fire(b.id)]).toEqual([HELD(), HELD(), FREE]);
    expect([hits(a.l), hits(b.l), state(a.id), state(b.id)]).toEqual([[2, 0], [1, 1], [true, MARK], [true, undefined]]);
  });

  it('acceso da un’esecuzione libera o dall’amministratore: libero', async () => {
    const [a, b] = [await timer({ enabled: false }), await timer({ enabled: false })];
    await run([on(a.id)]);
    await turn(b.id);
    expect([await fire(a.id), await fire(b.id), state(a.id), state(b.id)]).toEqual([FREE, FREE, [true, undefined], [true, undefined]]);
  });

  it('già acceso: nessuna richiesta cambia la restrizione né il conto alla rovescia', async () => {
    const [a, b] = [await limited(), await timer()];
    for (const [t, m] of [[a, MARK], [b, undefined]] as const) {
      const [task] = armed(t.id);
      for (const by of [undefined, MARK, M2]) {
        await run([on(t.id)], by);
        expect([state(t.id), armed(t.id)[0] === task]).toEqual([[true, m], true]);
      }
    }
    expect([await fire(a.id), await fire(b.id)]).toEqual([HELD(), FREE]);
  });

  it('spento e riacceso da un’attività indipendente: ciclo libero, chiunque l’abbia spento', async () => {
    for (const again of ['esecuzione', 'amministratore']) for (const off of ['limitata', 'amministratore']) {
      const a = await limited();
      await (off === 'limitata' ? run([on(a.id, false)], MARK) : turn(a.id, false));
      expect([again, off, state(a.id), armed(a.id)]).toEqual([again, off, [false, undefined], []]);
      await (again === 'esecuzione' ? run([on(a.id)]) : turn(a.id));
      expect([again, off, await fire(a.id)]).toEqual([again, off, FREE]);
    }
  }, 30_000);

  it('un’esecuzione limitata non ottiene un timer libero spegnendolo e riaccendendolo, in nessuna forma', async () => {
    const forms: Record<string, (id: string) => Promise<unknown>> = {
      'stessa azione': (id) => run([on(id, false), on(id)], M2),
      macro: (id) => {
        const m = action([on(id, false), on(id)]);
        store().saveAction({ ...store().action(m)!, kind: 'macro' });
        return run([node('core.call_macro', { macroId: m })], M2);
      },
      figlia: (id) => run([node('core.run_action', { actionId: action([on(id, false), on(id)]) })], M2),
      accodata: (id) => run([node('core.run_action', { actionId: action([on(id, false), on(id)]), wait: false })], M2),
      gruppo: (id) => run([{ ...node('logic.group'), children: [on(id, false), on(id)] }], M2),
      'due azioni': async (id) => (await run([on(id, false)], M2), await run([on(id)], M2)),
      'spento dall’amministratore': async (id) => (await turn(id, false), await run([on(id)], M2)),
    };
    for (const from of [undefined, MARK]) for (const [name, f] of Object.entries(forms)) {
      const a = await limited({}, from);
      await f(a.id);
      // Nessuna unione con il ciclo precedente: valgono gli id di chi l'ha riacceso.
      expect([name, state(a.id), await fire(a.id), hits(a.l)]).toEqual([name, [true, M2], HELD(M2, ''), [1, 0]]);
    }
  }, 60_000);

  it('una sola esecuzione: evento limitato, poi spento senza contrassegno; riacceso liberamente è libero', async () => {
    const a = await limited({ repeat: false });
    expect([await fire(a.id), state(a.id), armed(a.id)]).toEqual([HELD(), [false, undefined], []]);
    await run([on(a.id)]);
    expect([await fire(a.id), state(a.id)]).toEqual([FREE, [false, undefined]]);
  });

  it('riavvio: resta limitato anche senza più esecuzioni, e quello libero resta libero', async () => {
    const [a, b] = [await limited(), await timer()];
    await restart((d) => d.run('DELETE FROM automation_runs'));
    expect([state(a.id), await fire(a.id), await fire(b.id), hits(a.l), hits(b.l)]).toEqual([[true, MARK], HELD(), FREE, [1, 0], [1, 1]]);
  }, 30_000);

  const many = (n: number) => ({ v: 1, ids: Array.from({ length: n }, (_, i) => uuid(100 + i)) });
  it.each([
    ['incompleto', LOST, LOST],
    ['malformato', 'vero', 'vero'],
    ['nullo', null, null],
    ['di versione sconosciuta', { v: 2, ids: [KNOWN], altro: 1 }, { v: 2, ids: [KNOWN], altro: 1 }],
    ['oltre 2048 caratteri', 'x'.repeat(3000), LOST],
    ['con sedici id', many(16), many(16)],
    ['con quaranta id', many(40), { v: 1, ids: [uuid(100), ...many(40).ids.slice(-15)], incomplete: true }],
  ])('contrassegno %s: restrittivo dopo salvataggio, riavvio e scatto', async (_n, mark, stored) => {
    const a = await limited({}, mark);
    const kept = () => (Object.hasOwn(raw(a.id)!, '__restored') ? [raw(a.id)!.__restored] : 'manca');
    expect(kept()).toEqual([stored]);
    expect((await save(a.id, { intervalSec: 700 })).status).toBe(200);
    expect(kept()).toEqual([stored]);
    await restart();
    calls = [];
    await fire(a.id);
    const [e] = evs(a.id);
    expect([(JSON.parse(e!.data) as { __restored: unknown }).__restored, runsOf(e!.id).map((r) => r.status), hits(a.l)]).toEqual([stored, ['interrupted'], [1, 0]]);
    expect(e!.data.length).toBeLessThan(16 * 1024);
  }, 30_000);

  it('un contrassegno rimasto su un timer spento non passa al ciclo successivo', async () => {
    const a = await timer({ enabled: false });
    db().run("UPDATE automation_timers SET def = json_set(def, '$.__restored', json(?)) WHERE id = ?", [JSON.stringify(MARK), a.id]);
    await run([on(a.id)]);
    expect([state(a.id), await fire(a.id)]).toEqual([[true, undefined], FREE]);
  });
});

describe('richieste amministrative (E4-39, E4-42)', () => {
  it('accende un timer spento solo chi dichiara di averlo visto spento; ogni rifiuto non scrive e non arma nulla', async () => {
    const a = await limited();
    const old = await listed(a.id); // copia letta quando era acceso
    await run([on(a.id, false)], MARK);
    const before = raw(a.id);
    const { enabled: _e, ...silent } = old;
    await readOnly(async () => {
      for (const body of [old, { ...old, intervalSec: 900 }, { ...old, expectedEnabled: true }, { ...old, enabled: false, expectedEnabled: true }, silent, { ...silent, expectedEnabled: false }, { ...old, enabled: 'true', expectedEnabled: false }]) {
        const r = await put(a.id, body);
        expect([body, r.status, r.body.error ?? r.body.code]).toEqual([body, 409, expect.anything()]);
      }
      for (const wrong of ['false', 'true', 0, 1, null, [], {}]) expect([wrong, (await put(a.id, { ...old, expectedEnabled: wrong })).status]).toEqual([wrong, 400]);
    });
    expect([raw(a.id), armed(a.id)]).toEqual([before, []]);
    const ok = await put(a.id, { ...old, expectedEnabled: false });
    expect([ok.status, ok.body, raw(a.id)]).toEqual([200, old, old]);
    expect([await fire(a.id), hits(a.l)]).toEqual([FREE, [1, 1]]);
  });

  it('timer acceso: salvataggi ordinari e giri completi conservano la restrizione; una pagina che lo mostra spento riceve un conflitto', async () => {
    const [a, b] = [await limited(), await timer()];
    const mine = await listed(a.id);
    const [task] = armed(a.id);
    expect(Object.keys(mine).sort()).toEqual(['enabled', 'id', 'intervalSec', 'lines', 'name', 'randomMaxSec', 'repeat']);
    for (const change of [mine, { ...mine, intervalSec: 900 }, { ...mine, lines: 3 }, { ...mine, repeat: false }, { ...mine, __restored: M2 }, { ...mine, __restored: null }, { ...mine, expectedEnabled: true }, { ...mine, name: 'altro nome' }, mine]) {
      const r = await put(a.id, change);
      expect([r.status, Object.keys(r.body).sort(), state(a.id)]).toEqual([200, Object.keys(mine).sort(), [true, MARK]]);
    }
    expect([await readOnly(async () => (await put(a.id, { ...mine, expectedEnabled: false })).status), state(a.id), armed(a.id)[0] === task]).toEqual([409, [true, MARK], true]);
    await save(b.id, { __restored: MARK });
    expect(state(b.id)).toEqual([true, undefined]);
    expect([await fire(a.id), await fire(b.id)]).toEqual([HELD(), FREE]);
  });

  it('timer spento: la configurazione si salva e resta spento', async () => {
    const a = await timer({ enabled: false });
    for (const o of [{ intervalSec: 700 }, { intervalSec: 800, expectedEnabled: false }]) expect((await save(a.id, o)).status).toBe(200);
    expect([raw(a.id)!.intervalSec, Object.hasOwn(raw(a.id)!, 'expectedEnabled'), state(a.id), armed(a.id)]).toEqual([800, false, [false, undefined], []]);
  });

  it('richieste concorrenti e ripetute: una sola accende, la ripetizione è un conflitto e non cambia il ciclo', async () => {
    const a = await timer({ enabled: false });
    const body = { ...DEF(a.id), enabled: true, expectedEnabled: false };
    const got = await Promise.all([put(a.id, body), put(a.id, body), put(a.id, body)]);
    expect(got.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const [task] = armed(a.id);
    expect([(await put(a.id, body)).status, armed(a.id).length, armed(a.id)[0] === task]).toEqual([409, 1, true]);
    // Accese insieme, dall'amministratore e da un'esecuzione limitata: vale chi scrive per primo, l'altra non lo cambia.
    for (let i = 0; i < 4; i++) {
      const b = await timer({ enabled: false });
      start(action([node('core.delay', { ms: i }), on(b.id)]), MARK);
      engine().pump();
      const r = await put(b.id, { ...DEF(b.id), enabled: true, expectedEnabled: false });
      await idle();
      expect([r.status, state(b.id)]).toEqual(r.status === 200 ? [200, [true, undefined]] : [409, [true, MARK]]);
    }
  });

  it('non è una revisione: i cambi intermedi che tornano allo stesso stato non si vedono, ma nessuno di essi libera un timer acceso', async () => {
    const a = await timer({ enabled: false });
    const off = { ...DEF(a.id), expectedEnabled: false };
    // spento → acceso limitato → spento, con la configurazione cambiata nel mezzo: la richiesta vecchia vale, ed è comunque un'accensione esplicita.
    await run([on(a.id)], MARK);
    await save(a.id, { intervalSec: 900 });
    await run([on(a.id, false)], MARK);
    expect([(await put(a.id, { ...off, enabled: true })).status, raw(a.id)!.intervalSec, state(a.id)]).toEqual([200, 600, [true, undefined]]);
    // acceso libero → spento → acceso limitato: chi lo vedeva acceso salva, e la restrizione del nuovo ciclo resta.
    const page = { ...(await listed(a.id)), expectedEnabled: true };
    await run([on(a.id, false), on(a.id)], MARK);
    expect([(await put(a.id, page)).status, state(a.id)]).toEqual([200, [true, MARK]]);
  });

  it('un timer eliminato non torna con un salvataggio: `new` crea, con un id scelto dal server, tutto il resto aggiorna', async () => {
    const a = await limited();
    const old = await listed(a.id);
    await fire(a.id);
    await drop(a.id);
    expect([state(a.id), armed(a.id, old.name)]).toEqual([null, []]);
    const got = await readOnly(() => Promise.all([put(a.id, old), put(a.id, { ...old, expectedEnabled: true }), put(a.id, { ...old, expectedEnabled: false }), put('mai-visto', old), put('id non valido', old), put('new', { ...old, expectedEnabled: false })]));
    expect([got.map((r) => r.status), state(a.id), armed(a.id, old.name)]).toEqual([[404, 409, 409, 404, 404, 409], null, []]);
    expect(await run([on(a.id)], MARK)).toBe('failed');
    const made = [await put('new', old), await put('new', { ...old, __restored: MARK, create: true })];
    const ids = made.map((r) => r.body.id);
    expect([made.map((r) => r.status), new Set([a.id, 'new', ...ids]).size, ids.map(state)]).toEqual([[200, 200], 4, [[true, undefined], [true, undefined]]]);
    for (const id of ids) expect(Object.keys(raw(id)!).sort()).toEqual(['enabled', 'id', 'intervalSec', 'lines', 'name', 'randomMaxSec', 'repeat']);
    // L'evento già salvato non dipende dal timer.
    expect(shape(evs(a.id)[0]!)).toEqual(HELD());
    for (const id of ids) await drop(id);
  });

  it('un timer con id «new», creato da una versione precedente, si aggiorna dall’interruttore senza creare copie', async () => {
    store().saveTimer({ id: 'new', name: 'antico', enabled: true, repeat: true, intervalSec: 600, randomMaxSec: 0, lines: 0 });
    engine().onTimersChanged!();
    const n = store().timers().length;
    await turn('new', false);
    await turn('new');
    expect([state('new'), store().timers().length]).toEqual([[true, undefined], n]);
    await drop('new');
  });

  it('autenticazione e CSRF restano obbligatori', async () => {
    const a = await timer({ enabled: false });
    const body = { ...DEF(a.id), enabled: true, expectedEnabled: false };
    expect([(await call(srv.base, null, 'PUT', `/api/v1/automation/timers/${a.id}`, body)).status, (await call(srv.base, { ...s, csrf: 'falso' }, 'PUT', `/api/v1/automation/timers/${a.id}`, body)).status, state(a.id)]).toEqual([401, 403, [false, undefined]]);
  });
});

describe('importazione ed esportazione (E4-35, E4-40, E4-41)', () => {
  it('merge: un timer spento si aggiorna ma resta spento, e il conteggio riguarda solo quelli che il file avrebbe acceso', async () => {
    const [a, b, c, d] = [await limited(), await timer({ enabled: false }), await limited(), await timer({ enabled: false })];
    await run([on(a.id, false)], MARK);
    const file = [a, b, c].map(({ id }) => ({ ...DEF(id), enabled: true, intervalSec: 650, __restored: M2 }));
    const r = await send({ timers: [...file, { ...DEF(d.id), intervalSec: 650 }] });
    expect([r.status, r.body.timers, r.body.timersLeftOff]).toEqual([200, 4, 2]);
    expect([a, b, c, d].map(({ id }) => [state(id), raw(id)!.intervalSec, armed(id).length])).toEqual([
      [[false, undefined], 650, 0],
      [[false, undefined], 650, 0],
      [[true, MARK], 650, 1],
      [[false, undefined], 650, 0],
    ]);
    expect(await fire(c.id)).toEqual(HELD());
    const quiet = await send({ timers: [DEF(c.id), DEF(d.id)] });
    expect([quiet.status, Object.hasOwn(quiet.body, 'timersLeftOff')]).toEqual([200, false]);
    // Un file che lo spegne chiude il ciclo; per riaprirlo serve comunque la richiesta esplicita.
    await send({ timers: [{ ...DEF(c.id), enabled: false }] });
    expect([state(c.id), armed(c.id)]).toEqual([[false, undefined], []]);
  });

  it('giro completo: l’esportazione non contiene il contrassegno e importarla di nuovo non lo toglie; le copie sono timer nuovi e liberi', async () => {
    const a = await limited();
    const ex = await call<{ timers: TimerDef[] }>(srv.base, s, 'POST', '/api/v1/automation/export', {});
    const mine = ex.body.timers.find((t) => t.id === a.id)!;
    expect([ex.status, mine, JSON.stringify(ex.body.timers).includes('__restored')]).toEqual([200, DEF(a.id), false]);
    expect((await send({ timers: ex.body.timers })).status).toBe(200);
    expect(state(a.id)).toEqual([true, MARK]);
    const before = new Set(store().timers().map((t) => t.id));
    const r = await send({ timers: [{ ...mine, __restored: MARK, expectedEnabled: true }] }, 'copy');
    const copies = store().timers().map((t) => t.id).filter((id) => !before.has(id));
    expect([r.status, r.body.timersLeftOff, copies.map(state), copies.map((id) => Object.keys(raw(id)!).length)]).toEqual([200, undefined, [[true, undefined]], [7]]);
    await drop(copies[0]!);
  });

  it('merge di un timer che non esiste: è la creazione prevista dal file, e non riapre il ciclo eliminato', async () => {
    const a = await limited();
    const old = await listed(a.id);
    await fire(a.id);
    await drop(a.id);
    expect((await send({ timers: [old] })).body).toMatchObject({ timers: 1 });
    expect([state(a.id), shape(evs(a.id)[0]!), await fire(a.id)]).toEqual([[true, undefined], HELD(), FREE]);
  });

  it('id ripetuti: il file intero è rifiutato prima di ogni scrittura, in merge e in copia', async () => {
    const [a, b] = [await limited(), await timer()];
    const x = DEF(a.id);
    const off = { ...x, enabled: false };
    const [task] = armed(a.id);
    const tables = ['actions', 'triggers', 'queues', 'commands', 'timers', 'schedules', 'versions'].map((t) => (t === 'versions' ? 'automation_action_versions' : `automation_${t}`)).filter((t) => db().get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", [t]));
    const all = () => JSON.stringify([tables.map((t) => db().all(`SELECT * FROM ${t}`)), [...tasks().tasks.values()].filter((t) => t.name.startsWith('timer:')).map((t) => [t.name, t.due])]);
    const rest = {
      actions: [{ id: 'dal-file', name: 'dal file', subActions: [{ id: 'n1', type: 'core.script', enabled: true, params: { code: '1' } }] }],
      triggers: [{ id: 'g-file', actionId: 'dal-file', type: 'timer', criteria: {} }], queues: [{ id: 'q-file', name: 'q' }], commands: [{ id: 'c-file', name: 'c', aliases: ['!c'] }], schedules: [{ id: 's-file', name: 's', cron: '* * * * *' }],
    };
    const lists: Record<string, Record<string, unknown>[]> = {
      identici: [x, x], differenti: [x, { ...x, intervalSec: 900 }], 'spento poi acceso': [off, x], 'acceso poi spento': [x, off], 'non consecutivi': [off, DEF(b.id), x],
      'senza id': [{ ...x, id: undefined }, { ...x, id: undefined }], 'numero e testo': [{ ...x, id: 7 }, { ...x, id: '7' }],
    };
    const before = all();
    expect(tables.length).toBeGreaterThanOrEqual(6);
    for (const mode of ['merge', 'copy'] as const) for (const [name, timers] of Object.entries(lists)) {
      const r = await send({ ...rest, timers }, mode);
      expect([mode, name, r.status, all() === before]).toEqual([mode, name, 400, true]);
    }
    expect([armed(a.id)[0] === task, await fire(a.id)]).toEqual([true, HELD()]);
    // Lo stesso file senza ripetizioni passa: a fermarlo erano solo quelle.
    expect((await send({ ...rest, timers: [x, DEF(b.id)] })).status).toBe(200);
    store().deleteAction('dal-file');
    store().deleteSchedule('s-file');
    engine().onTimersChanged!();
  });
});

describe('concorrenza, attese vecchie ed errori', () => {
  it('più esecuzioni insieme: decide la prima scritta e il ciclo resta coerente; chi spegne e riaccende da limitata resta limitata', async () => {
    for (let i = 0; i < 12; i++) {
      const a = await timer({ enabled: false });
      const wrote: unknown[] = [];
      const st = store();
      const write = st.saveTimer.bind(st);
      st.saveTimer = (t, by) => {
        if (t.id === a.id) wrote.push([t.enabled, by?.stored]);
        write(t, by);
      };
      const list: [SubActionNode[], unknown][] = [[[node('core.delay', { ms: i % 3 }), on(a.id)], MARK], [[node('core.delay', { ms: (i + 1) % 3 }), on(a.id)], undefined], ...(i % 4 < 2 ? [[[on(a.id, false), on(a.id)], M2] as [SubActionNode[], unknown]] : [])];
      for (const [n, m] of i % 2 ? list : list.reverse()) start(action(n), m);
      engine().pump();
      await idle();
      Reflect.deleteProperty(st, 'saveTimer');
      // La restrizione attesa si ricava dall'ordine delle scritture: quella della prima accensione dopo l'ultimo spegnimento.
      const w = wrote as [boolean, unknown][];
      // Ogni accensione arriva con la restrizione della propria esecuzione, nessuna esclusa.
      expect(w.filter(([en, m]) => en && m !== undefined).map(([, m]) => JSON.stringify(m)).sort()).toEqual(list.filter(([, m]) => m).map(([, m]) => JSON.stringify(m)).sort());
      const want = w.slice(w.findLastIndex(([en]) => !en) + 1)[0]![1];
      expect([state(a.id), armed(a.id).length, await fire(a.id)]).toEqual([[true, want], 1, want ? HELD(want, want === undefined || (want as typeof MARK).ids[0] !== KNOWN ? '' : 'run_blocked') : FREE]);
    }
  }, 60_000);

  it('eventi di un ciclo precedente consegnati dopo il cambio: ognuno conserva il proprio contrassegno', async () => {
    const [a, b] = [await limited(), await timer()];
    await fire(a.id);
    await fire(b.id);
    await run([on(a.id, false), on(a.id)]);
    await run([on(b.id, false), on(b.id)], MARK);
    const ids = [evs(a.id)[0]!.id, evs(b.id)[0]!.id];
    await restart((d) => {
      d.run('DELETE FROM automation_runs');
      d.run("UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE event_id IN (?, ?)", ids);
    });
    await idle();
    expect([shape(evs(a.id)[0]!), shape(evs(b.id)[0]!), await fire(a.id), await fire(b.id)]).toEqual([HELD(), FREE, FREE, HELD()]);
  }, 30_000);

  it.each([['a intervallo', {}], ['una sola volta', { repeat: false }], ['con messaggi', { lines: 2 }]])('callback già partita di un ciclo chiuso (%s): non pubblica e non tocca il ciclo nuovo', async (_n, o) => {
    for (const [from, to] of [[MARK, undefined], [undefined, MARK], [MARK, M2]]) {
      const a = await limited(o, from);
      const stale = armed(a.id)[0]!.fn;
      await run([on(a.id, false)]);
      stale();
      expect([evs(a.id), armed(a.id)]).toEqual([[], []]);
      await run([on(a.id)], to);
      const [task] = armed(a.id);
      stale();
      await idle();
      expect([evs(a.id), state(a.id), armed(a.id)[0] === task]).toEqual([[], [true, to], true]);
      await drop(a.id);
      stale();
      // Ricreato con lo stesso id: solo un file può farlo.
      await send({ timers: [{ id: a.id, name: 'ricreato', enabled: true, repeat: true, intervalSec: 600, randomMaxSec: 0, lines: 0 }] });
      stale();
      await idle();
      expect([evs(a.id), await fire(a.id)]).toEqual([[], FREE]);
      await drop(a.id);
    }
  }, 30_000);

  it('attesa rimasta armata perché lo Scheduler non si è aggiornato: alla scadenza non scatta con la restrizione del ciclo nuovo, ricomincia', async () => {
    for (const [from, to] of [[MARK, undefined], [undefined, MARK], [MARK, M2]]) {
      const a = await limited({}, from);
      const [task] = armed(a.id);
      const reload = engine().onTimersChanged!;
      engine().onTimersChanged = () => {
        throw new Error('lettura non riuscita');
      };
      try {
        expect([await run([on(a.id, false)]), state(a.id), armed(a.id)[0] === task]).toEqual(['failed', [false, undefined], true]);
        expect([await run([on(a.id)], to), state(a.id), armed(a.id)[0] === task]).toEqual(['failed', [true, to], true]);
      } finally {
        engine().onTimersChanged = reload;
      }
      expire(a.id);
      await waitUntil(() => armed(a.id).length === 1 && armed(a.id)[0] !== task, 5000);
      await idle();
      expect([evs(a.id), armed(a.id)[0]!.due - Date.now() > 500_000]).toEqual([[], true]);
      expect(await fire(a.id)).toEqual(to ? HELD(to, to === M2 ? '' : 'run_blocked') : FREE);
    }
  });

  it('modificato mentre scatta: l’evento porta la restrizione letta con lo scatto, il ciclo nuovo la propria', async () => {
    const a = await limited();
    const publish = bus().publish;
    bus().publish = function (e) {
      if (e.type === 'timer') {
        bus().publish = publish;
        for (const enabled of [false, true]) {
          store().saveTimer({ ...DEF(a.id), enabled });
          engine().onTimersChanged!();
        }
      }
      return publish.call(bus(), e);
    };
    expect([await fire(a.id), state(a.id), hits(a.l)]).toEqual([HELD(), [true, undefined], [1, 0]]);
    const [task] = armed(a.id);
    expire(a.id);
    await waitUntil(() => evs(a.id).length === 2 || (armed(a.id).length === 1 && armed(a.id)[0] !== task), 5000);
    expect(evs(a.id).length === 2 ? shape(evs(a.id)[1]!)[0] : await fire(a.id).then((x) => x[0])).toBeNull();
  });

  it('requisito di messaggi: conta il ciclo del timer, non chi scrive il messaggio che lo fa scattare; il riarmo non eredita quel contesto', async () => {
    const [a, b] = [await limited({ intervalSec: 0, lines: 1 }), await timer({ intervalSec: 0, lines: 1 })];
    const c = await timer({ lines: 1 });
    const author = start(action([node('core.comment')]), MARK);
    engine().pump();
    await idle();
    calls = [];
    for (const origin of [undefined, { kind: 'streamforge', source: 'action', runId: author, actionId: 'x', chain: 0, root: `run:${author}` }]) {
      const n = evs(a.id).length;
      bus().publish({ platform: 'twitch', type: 'chat_message', sourceId: `c${++seq}`, user: { id: 'z', login: 'z', displayName: 'z' }, message: 'ciao', data: { messageId: `m${seq}`, roles: [], ...(origin ? { __origin: origin } : {}) } } as never);
      await waitUntil(() => evs(a.id).length === n + 1 && evs(b.id).length === n + 1, 5000);
      await idle();
      expect([shape(evs(a.id).at(-1)!), shape(evs(b.id).at(-1)!)]).toEqual([HELD(), FREE]);
    }
    expect([hits(a.l), hits(b.l)]).toEqual([[2, 0], [2, 2]]);
    // Già contati i messaggi: scatta alla scadenza, dal contesto dello Scheduler.
    expect(await fire(c.id)).toEqual(FREE);
    for (const t of [a, b, c]) await drop(t.id);
  });

  it('un timer che ne accende un altro: la restrizione passa oltre, senza unione', async () => {
    const [a, b] = [await timer({ enabled: false }), await timer({ enabled: false })];
    hook(a.id, action([on(b.id), on(a.id, false), on(a.id)]));
    await run([on(a.id)], MARK);
    await fire(a.id);
    db().run('DELETE FROM automation_runs');
    expect([state(a.id), state(b.id), await fire(b.id)]).toEqual([[true, MARK], [true, MARK], HELD()]);
  });

  it('errore SQL durante l’accensione o lo spegnimento: riga, contrassegno e Scheduler restano com’erano', async () => {
    const [a, b] = [await timer({ enabled: false }), await limited()];
    const [task] = armed(b.id);
    await readOnly(async () => {
      expect([await run([on(a.id)], MARK), await run([on(b.id, false)]), (await put(a.id, { ...DEF(a.id), enabled: true, expectedEnabled: false })).status, (await put(b.id, { ...DEF(b.id), enabled: false })).status]).toEqual(['failed', 'failed', 500, 500]);
      expect((await send({ timers: [{ ...DEF(b.id), enabled: false }] })).status).toBe(500);
    });
    expect([state(a.id), armed(a.id), state(b.id), armed(b.id)[0] === task]).toEqual([[false, undefined], [], [true, MARK], true]);
    await run([on(a.id)], MARK);
    expect([await fire(a.id), await fire(b.id)]).toEqual([HELD(), HELD()]);
  });

  it('errore di pubblicazione: l’evento si perde, mai libero; il timer ripetuto conserva la restrizione, quello di una sola volta si spegne', async () => {
    const [a, b] = [await limited(), await limited({ repeat: false })];
    db().exec("CREATE TRIGGER prova_ev BEFORE INSERT ON events WHEN NEW.type = 'timer' BEGIN SELECT RAISE(ABORT, 'disco pieno'); END");
    try {
      const [task] = armed(a.id);
      expire(a.id);
      expire(b.id);
      await waitUntil(() => state(b.id)![0] === false && armed(a.id)[0] !== task, 5000);
    } finally {
      db().exec('DROP TRIGGER prova_ev');
    }
    await idle();
    expect([evs(a.id), state(a.id), evs(b.id), state(b.id), await fire(a.id)]).toEqual([[], [true, MARK], [], [false, undefined], HELD()]);
  });
});

describe('autorità e visibilità', () => {
  it('nessun ingresso produce un evento timer limitato, e nessun payload toglie o aggiunge il contrassegno', async () => {
    const a = await timer();
    const fake = () => ({ platform: 'system', type: 'timer', sourceId: `falso:${++seq}`, data: { timerId: a.id, __restored: MARK, __origin: { kind: 'streamforge', source: 'action', runId: 'x', actionId: 'x', chain: 0, root: 'x' }, __actor: ACTOR_ADMIN } }) as never;
    engine().publish(fake());
    engine().publish(fake(), null);
    withRestriction({ stored: MARK }, () => engine().publish(fake()));
    await idle();
    expect(evs(a.id).map((e) => [e.data, shape(e)])).toEqual(Array.from({ length: 3 }, () => [JSON.stringify({ timerId: a.id }), FREE]));
    const n = evs(a.id).length;
    const h = await call<{ path: string }>(srv.base, s, 'POST', '/api/v1/extapi/webhooks', { name: 'timer' });
    await call(srv.base, null, 'POST', h.body.path, { timerId: a.id, __restored: MARK });
    expect((await call(srv.base, s, 'POST', '/api/v1/events/test', { type: 'timer', displayName: 'x', idempotencyKey: 'chiave-prova-1' })).status).toBe(400);
    expect((await call(srv.base, s, 'POST', '/api/v1/bridge/event', { type: 'timer', data: { timerId: a.id } })).status).toBe(400);
    store().saveTimer({ ...DEF(a.id), __restored: MARK } as never);
    await turn(a.id, false);
    store().saveTimer({ ...DEF(a.id), enabled: true, __restored: MARK } as never);
    await idle();
    expect([evs(a.id).slice(n).map((x) => [x.platform, markIn(x.data), runsOf(x.id).length]), state(a.id)]).toEqual([[['webhook', null, 0]], [true, undefined]]);
  });

  it('nessuna autorità in più: identità, catena e provenienza uguali a quelle di un timer libero, e nessuna origine', async () => {
    const [a, b] = [await limited(), await timer()];
    const at: unknown[] = [];
    const publish = bus().publish;
    bus().publish = function (e) {
      if (e.type === 'timer') at.push([currentOrigin() ?? null, currentRestriction() ?? null]);
      return publish.call(bus(), e);
    };
    try {
      await fire(a.id);
      await fire(b.id);
    } finally {
      bus().publish = publish;
    }
    const view = ({ id, l }: { id: string; l: string }) => {
      const [e] = evs(id);
      const [r] = runsOf(e!.id);
      expect(Object.keys(JSON.parse(e!.data) as object).filter((k) => k !== '__restored')).toEqual(['timerId', 'timerName']);
      const p = resolveProvenance({ eventId: e!.id, runId: r!.id }, ACTOR_ADMIN, (x) => bus().getEvent(x), eventActor);
      const { __restored: _m, occurredAt: _o, triggerId: _t, ...args } = JSON.parse(r!.args) as Record<string, unknown>;
      let x = JSON.stringify([args, p]).replace(/"(occurredAt|sourceId|receivedAt)":"[^"]*"/g, '');
      for (const [k, v] of [[e!.id, 'E'], [r!.id, 'R'], [id, 'T'], [raw(id)!.name, 'N'], [l, 'L']] as const) x = x.replaceAll(k, v);
      return x;
    };
    expect([view(a), at]).toEqual([view(b), [[null, null], [null, null]]]);
  });

  it('il contrassegno non compare in API, WebSocket, argomenti, debugger, template, esportazione, audit e log', async () => {
    const secret = uuid(777777);
    const a = await timer({ enabled: false });
    const k = await call<{ key: string }>(srv.base, s, 'POST', '/api/v1/extapi/keys', { name: 'lettura', scopes: ['events:read'] });
    const got: string[] = [];
    const open = (url: string, headers: Record<string, string>) =>
      new Promise<WebSocket>((ok, no) => {
        const ws = new WebSocket(url, { headers });
        ws.on('message', (d) => got.push(String(d)));
        ws.once('open', () => ok(ws));
        ws.once('error', no);
      });
    const sockets = [await open(`${srv.wsBase}/ws/admin`, { cookie: s.cookie, origin: srv.base }), await open(`${srv.wsBase}/ws/ext`, { authorization: `Bearer ${k.body.key}` })];
    const texts: string[] = [];
    const ask = async (method: string, path: string, body?: unknown, want = 200) => {
      const r = await call<Record<string, unknown>>(srv.base, s, method, `/api/v1/${path}`, body);
      expect([path, r.status]).toEqual([path, want]);
      texts.push(JSON.stringify(r.body));
      return r.body;
    };
    try {
      await waitUntil(() => got.some((x) => x.includes('welcome')), 3000);
      await run([on(a.id)], { v: 1, ids: [secret] });
      expect(await fire(a.id)).toEqual(HELD({ v: 1, ids: [secret] }, ''));
      const [e] = evs(a.id);
      const [r] = runsOf(e!.id);
      await waitUntil(() => got.filter((x) => x.includes(e!.id)).length >= 2, 5000);
      const mine = raw(a.id);
      // Sessione vera del debugger sugli argomenti di quell'evento: la modalità mancante è quella delle esecuzioni precedenti alla 0.4.0.
      db().run("UPDATE automation_runs SET args = json_remove(args, '$.__mode'), status = 'done' WHERE id = ?", [r!.id]);
      const mode = (await ask('GET', `automation/runs/${r!.id}`)).mode;
      const again = await call<{ runId?: string }>(srv.base, s, 'POST', `/api/v1/automation/runs/${r!.id}/requeue`, mode === 'real' ? undefined : { mode: 'simulated' });
      texts.push(JSON.stringify(again.body));
      const session = await ask('POST', `automation/actions/${a.l}/debug`, { args: Object.fromEntries(Object.entries(seen.at(-1)!).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))), step: true }, 202);
      expect(session.args).toMatchObject({ timerId: a.id, eventType: 'timer' });
      await ask('GET', 'automation/debug');
      await ask('GET', `automation/debug/${String(session.runId)}`);
      await ask('POST', `automation/debug/${String(session.runId)}`, { command: 'stop' });
      await idle();
      for (const p of ['automation/timers', 'automation/runs?limit=500', 'events?limit=50', 'events/deliveries', 'system/audit', 'automation/templates']) await ask('GET', p);
      expect(await ask('POST', 'automation/export', {})).toMatchObject({ timers: expect.arrayContaining([expect.objectContaining({ id: a.id })]) as unknown });
      const tpl = await ask('POST', 'automation/templates', { name: 'con timer', actionIds: [a.l] }, 201);
      texts.push(JSON.stringify(db().all('SELECT * FROM automation_templates')));
      expect(texts.at(-1)).toContain(a.id);
      await ask('DELETE', `automation/templates/${String(tpl.id)}`);
      expect(got.some((x) => x.includes('automation_debug'))).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      for (const t of [...texts, ...got, JSON.stringify(seen), srv.logs.text]) {
        expect(t).not.toContain('__restored');
        expect(t).not.toContain(secret);
      }
      // Le risposte sono copie: la riga non cambia.
      expect(raw(a.id)).toEqual(mine);
    } finally {
      for (const w of sockets) w.close();
    }
  }, 30_000);

  it('E4-29: in tutte le prove nessun evento ha insieme origine e contrassegno', () => {
    expect(both).toEqual([]);
  });
});

describe('backup e ripristino', () => {
  it('due ripristini di seguito: ogni timer torna com’era nel backup, contrassegno compreso, e un evento in attesa conserva il proprio', async () => {
    const [a, b, c, d] = [await limited(), await timer(), await limited(), await timer({ enabled: false })];
    await run([on(c.id, false)], MARK);
    await fire(a.id);
    const old = evs(a.id)[0]!.id;
    db().run('DELETE FROM automation_runs');
    db().run("UPDATE event_deliveries SET status = 'pending', attempts = 1, next_attempt_at = ? WHERE event_id = ?", [Date.now() + 9e8, old]);
    const auth = { cookie: s.cookie, 'x-csrf-token': s.csrf };
    const res = await fetch(`${srv.base}/api/v1/backup`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
    expect(res.status).toBe(200);
    const data = Buffer.from(await res.arrayBuffer());
    db().run("UPDATE event_deliveries SET status = 'done' WHERE event_id = ?", [old]);
    for (let i = 0; i < 2; i++) {
      const later = await timer({ enabled: false });
      await run([on(d.id), on(later.id)], M2);
      await run([on(a.id, false), on(a.id)]);
      expect([state(a.id), state(d.id), state(later.id)]).toEqual([[true, undefined], [true, M2], [true, M2]]);
      const up = await fetch(`${srv.base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { cookie: s.cookie, 'x-csrf-token': s.csrf, 'content-type': 'application/octet-stream' }, body: data });
      expect(up.status, await up.text()).toBe(200);
      const ap = await call(srv.base, s, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
      expect(ap.status, JSON.stringify(ap.body)).toBe(200);
      await srv.sf.restartRequested;
      await srv.close();
      srv = await startServer({ dataDir: dir });
      s = await login(srv.base);
      calls = [];
      expect([a, b, c, d, later].map((t) => state(t.id))).toEqual([[true, MARK], [true, undefined], [false, undefined], [false, undefined], null]);
      expect(db().all<{ status: string }>("SELECT DISTINCT status FROM event_deliveries WHERE event_id = ? AND status <> 'done'", [old]).length).toBe(1);
      // L'attesa dell'evento finisce: si consegna con il proprio contrassegno, senza la riga dell'esecuzione che accese il timer.
      if (i === 1) {
        await restart((x) => x.run("UPDATE event_deliveries SET next_attempt_at = 0 WHERE event_id = ?", [old]));
        await idle();
        expect(shape(evs(a.id)[0]!)).toEqual(HELD());
        calls = [];
      } else db().run("UPDATE event_deliveries SET status = 'done' WHERE event_id = ?", [old]);
      expect([await fire(a.id), await fire(b.id), hits(a.l), hits(b.l)]).toEqual([HELD(), FREE, [1, 0], [1, 1]]);
      expect([db().all('PRAGMA integrity_check'), db().all('PRAGMA foreign_key_check')]).toEqual([[{ integrity_check: 'ok' }], []]);
    }
  }, 60_000);
});
