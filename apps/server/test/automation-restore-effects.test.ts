import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActionDef, SubActionNode } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { ulid } from '../src/core/ids.ts';
import { holdRun } from '../src/core/restore-holds.ts';
import { ACTOR_ADMIN, AutomationEngine, AUTOMATION_SUBSCRIBER, type RunCtx, type SubActionHandler } from '../src/modules/automation/engine.ts';
import { blockedAfterRestore, restoreEffect } from '../src/modules/automation/restore-effects.ts';
import { AutomationStore, readRestoreMark } from '../src/modules/automation/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4e.2 — un'esecuzione ripresa da un backup non esegue i nodi vietati (F4) e non riparte da sola se era in corso (E4-9).
// Server, motore, bus, debugger e SQLite reali su file temporanei; dati sintetici. I contrassegni sono scritti a mano: nessun codice di
// produzione li scrive ancora. I gestori con effetti sono sostituiti da spie che registrano se il motore li ha davvero chiamati; negli
// arresti improvvisi (processi figli uccisi con SIGKILL) i gestori sono quelli veri e contano solo gli effetti rimasti nel database.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [OLD, KNOWN, NEVER] = [uuid(1), uuid(2), uuid(3)] as const;
const MARK = { v: 1, ids: [OLD, KNOWN] };
const FORBIDDEN = [
  'bridge.app_launch', 'community.buy', 'community.channel_reward', 'core.script', 'core.trigger_custom_event',
  'net.fetch', 'obs.browser_url', 'obs.raw', 'twitch.redemption_status', 'twitch.reward_state',
];
const COMPOSITION = [
  'core.call_macro', 'core.run_action', 'logic.break', 'logic.case', 'logic.group', 'logic.if',
  'logic.loop_break', 'logic.loop_continue', 'logic.repeat', 'logic.switch', 'logic.try', 'logic.while',
];
const STOPPED = /^Fermata: un’esecuzione ripresa da un backup non può eseguire/;

let srv: TestServer;
let s: Session;
let dir: string;
let seq = 0;
const engine = () => srv.sf.modules.automation.engine;
const db = () => srv.sf.ctx.db;
const store = () => (engine() as unknown as { store: AutomationStore }).store;

let calls: string[] = [];
let gates: (() => void)[] = [];
let onGate: (c: RunCtx) => void = () => {};
const probe = (to: AutomationEngine) => {
  const spy = (type: string, h: SubActionHandler) => (to as unknown as { handlers: Map<string, SubActionHandler> }).handlers.set(type, h);
  for (const type of FORBIDDEN) spy(type, () => void calls.push(type));
  spy('core.comment', (_c, p) => void calls.push(String(p.tag)));
  spy('chat.announce', () => void calls.push('annuncio'));
  // Una richiesta già partita, che l'annullamento non può fermare.
  spy('quote.count', (c) => new Promise<void>((resolve, reject) => {
    gates.push(resolve);
    onGate(c);
    calls.push('partita');
    if (c.args.get('fallisce')) gates[gates.length - 1] = () => reject(new Error('errore proprio'));
  }));
  to.register('test.sconosciuto', () => void calls.push('test.sconosciuto'), { category: 'Prova', label: 'nuovo', params: [], effect: 'none' });
};
const node = (type: string, params: Record<string, unknown> = {}, o: Partial<SubActionNode> = {}): SubActionNode => ({ id: `e${++seq}`, type, enabled: true, params, ...o });
const say = (tag: string) => node('core.comment', { tag });
const wait = () => node('quote.count');
const bad = (type = 'net.fetch') => node(type);

/** Scritta nel deposito: la validazione dell'editor non è oggetto di queste prove, e i parametri delle spie sono vuoti. */
const action = (subActions: SubActionNode[], o: Partial<ActionDef> = {}, to: AutomationStore = store()): string => {
  const id = o.id ?? `ea${++seq}`;
  to.saveAction({
    id, name: id, group: '', queueId: 'parallela', enabled: true, random: false, concurrent: false, alwaysRun: false, priority: 0, maxAttempts: 3, retryDelayMs: 50, timeoutMs: 30_000,
    onError: 'stop', kind: 'action', subActions, ...o,
  } as unknown as ActionDef);
  return id;
};
type Row = { id: string; status: string; source: string; args: string; error: string | null; attempt: number; steps: number; started_at: number | null };
type Hold = { id: string; restore_id: string; ref: string; reason: string; previous: string; released_at: string | null };
const row = (id: string, d = db()) => d.get<Row>('SELECT id, status, source, args, error, attempt, steps, started_at FROM automation_runs WHERE id = ?', [id])!;
const runs = (a: string, d = db()) => d.all<Row>('SELECT id, status, source, args, error, attempt, steps, started_at FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const holds = (id: string, d = db()) => d.all<Hold>("SELECT id, restore_id, ref, reason, previous, released_at FROM restore_holds WHERE kind = 'run' AND ref = ?", [id]);
const argsOf = (id: string) => JSON.parse(row(id).args) as Record<string, unknown>;
const over = (r: Row) => !['queued', 'running'].includes(r.status);
const settled = (a: string, n = 1) => waitUntil(() => runs(a).length === n && runs(a).every(over), 5000);
const closed = (id: string) => waitUntil(() => over(row(id)), 5000);
/** Abbastanza perché un nuovo tentativo (50 ms) nasca e finisca, se qualcuno lo crea. */
const quiet = () => new Promise((r) => setTimeout(r, 250));

interface Seed { mark?: unknown; status?: string; source?: string; queue?: string; args?: Record<string, unknown>; attempt?: number }
const insert = (d: Database, a: string, o: Seed = { mark: MARK }): string => {
  const at = Date.now();
  const id = ulid(at);
  const status = o.status ?? 'queued';
  d.run('INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    id, a, a, o.queue ?? (o.source?.startsWith('debug:') ? '__debug' : 'parallela'), status, o.attempt ?? 1, o.source ?? 'manual:admin',
    JSON.stringify({ __actor: ACTOR_ADMIN, saluto: 'ciao', ...o.args, ...('mark' in o ? { __restored: o.mark } : {}) }), at, status === 'queued' ? null : at, status === 'queued' || status === 'running' ? null : at,
  ]);
  return id;
};
const start = (a: string, o?: Seed): string => {
  const id = insert(db(), a, o);
  engine().pump();
  return id;
};
const finalized = (d: Database) => {
  for (const id of [OLD, KNOWN]) d.run('INSERT OR IGNORE INTO restore_finalizations VALUES (?, 3, ?, ?, ?, 0, 0)', [id, id, 'x', 'x']);
};
const prepare = (d: Database) => {
  finalized(d);
  d.run("INSERT OR IGNORE INTO automation_queues (id, name, blocking, paused) VALUES ('parallela', 'parallela', 0, 0)");
};
const api = <T = { runId: string; mode: string; error?: string }>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, `/api/v1/automation/${path}`, body);
/** Né Riesegui, né simulazione, né effetti reali, e nessuna riga nuova. */
const refused = async (a: string, id: string) => {
  const before = runs(a).length;
  for (const [path, body] of [['requeue', undefined], ['requeue', { mode: 'simulated' }], ['run-real', { confirm: true }]] as const) {
    const r = await api('POST', `runs/${id}/${path}`, body);
    expect([path, r.status, r.body.error]).toEqual([path, 409, 'restore_hold']);
  }
  expect(runs(a)).toHaveLength(before);
};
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
/** Errore vero di SQLite su una scrittura. */
const NO_HOLDS = "CREATE TRIGGER no_holds BEFORE INSERT ON restore_holds BEGIN SELECT RAISE(ABORT, 'disco rifiutato'); END";
const NO_CLOSE = "CREATE TRIGGER no_close BEFORE UPDATE OF status ON automation_runs WHEN NEW.status = 'interrupted' BEGIN SELECT RAISE(ABORT, 'chiusura rifiutata'); END";
const heal = (d: Database) => d.exec('DROP TRIGGER IF EXISTS no_holds; DROP TRIGGER IF EXISTS no_close');

/** Le spie ci sono prima che il motore riprenda le esecuzioni in coda e il bus riconsegni gli eventi: dopo sarebbe tardi. */
const startEngine = AutomationEngine.prototype.start;
beforeAll(async () => {
  AutomationEngine.prototype.start = function () {
    probe(this);
    startEngine.call(this);
  };
  dir = tempDir('sf-restore-effects-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  prepare(db());
}, 30_000);
afterAll(async () => {
  AutomationEngine.prototype.start = startEngine;
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  calls = [];
  gates = [];
  onGate = () => {};
});
afterEach(async () => {
  for (const g of gates) g();
  heal(db());
  await waitUntil(() => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE status = 'running' AND queue_id <> '__debug'")!.n === 0, 5000).catch(() => undefined);
  db().run('UPDATE automation_actions SET enabled = 0');
});

describe('classificazione', () => {
  it('ogni tipo del catalogo e ogni tipo registrato dai moduli ha una classe esplicita', () => {
    const { subActions } = engine().catalog();
    const types = [...new Set([...subActions.map((d) => d.type), ...engine().registeredTypes()])].filter((t) => t !== 'test.sconosciuto').sort();
    expect(types.length).toBeGreaterThan(100);
    expect(types.filter((t) => restoreEffect(t) === 'unknown')).toEqual([]);
    expect(types.filter((t) => restoreEffect(t) === 'forbidden')).toEqual(FORBIDDEN);
    expect(types.filter((t) => restoreEffect(t) === 'composition')).toEqual(COMPOSITION);
  });

  it('un tipo che non conosce è bloccato, anche se somiglia a uno ammesso o è una proprietà di ogni oggetto', () => {
    for (const t of ['test.sconosciuto', 'chat.nuovo', 'core.commento', 'Core.comment', 'core.comment ', '', 'constructor', '__proto__', 'toString']) expect([t, restoreEffect(t), blockedAfterRestore(t)]).toEqual([t, 'unknown', true]);
    for (const t of FORBIDDEN) expect([t, blockedAfterRestore(t)]).toEqual([t, true]);
    for (const t of [...COMPOSITION, 'core.comment', 'chat.send', 'community.add_points']) expect([t, blockedAfterRestore(t)]).toEqual([t, false]);
  });
});

describe('nodo vietato', () => {
  it.each([...FORBIDDEN, 'test.sconosciuto', 'mai.registrato'])('%s: non parte, ferma l’esecuzione e resta sospesa; senza contrassegno nulla cambia', async (type) => {
    const a = action([say('prima'), bad(type), say('dopo')]);
    const id = start(a);
    await closed(id);
    await quiet();
    expect(calls).toEqual(['prima']);
    expect(runs(a)).toHaveLength(1);
    expect(row(id)).toMatchObject({ status: 'interrupted', attempt: 1, steps: 2 });
    expect(row(id).error).toMatch(STOPPED);
    expect(row(id).error).toContain(`«${type}»`);
    const [h, ...rest] = holds(id);
    expect(rest).toEqual([]);
    expect(h).toMatchObject({ restore_id: KNOWN, reason: 'run_blocked', released_at: null });
    expect(JSON.parse(h!.previous)).toEqual({ status: 'running', attempt: 1, startedAt: row(id).started_at, mode: 'real', cancelRequested: false });
    expect(argsOf(id)).toMatchObject({ __restored: MARK, __actor: ACTOR_ADMIN, saluto: 'ciao' });
    await refused(a, id);

    if (type === 'mai.registrato') return;
    calls = [];
    const plain = start(a, {});
    await closed(plain);
    expect([row(plain).status, calls, holds(plain)]).toEqual(['done', ['prima', type, 'dopo'], []]);
  });

  it('come primo nodo; un nodo vietato disattivato non conta', async () => {
    const a = action([bad(), say('dopo')]);
    const id = start(a);
    await closed(id);
    expect([row(id).status, calls]).toEqual(['interrupted', []]);
    const b = action([node('net.fetch', {}, { enabled: false }), say('dopo')]);
    const ok = start(b);
    await closed(ok);
    expect([row(ok).status, calls, holds(ok)]).toEqual(['done', ['dopo'], []]);
  });

  const marks: [string, unknown, string | null][] = [
    ['vale l’ultimo ripristino finalizzato', { v: 1, ids: [KNOWN, OLD] }, OLD],
    ['l’ultimo id non risulta: vale quello prima', { v: 1, ids: [OLD, NEVER] }, OLD],
    ['incompleto con un id noto', { v: 1, ids: [KNOWN], incomplete: true }, KNOWN],
    ['incompleto senza id', { v: 1, ids: [], incomplete: true }, null],
    ['nessun id finalizzato', { v: 1, ids: [NEVER] }, null],
    ['null', null, null],
    ['falso', false, null],
    ['malformato', { v: 1, ids: 'rotto' }, null],
    ['malformato con un id vero', { v: 1, ids: [KNOWN], altro: true }, null],
    ['formato sconosciuto', { v: 2, ids: [KNOWN] }, null],
  ];
  it.each(marks)('contrassegno — %s: basta la sua presenza, e la sospensione non si attribuisce a caso', async (_name, mark, restore) => {
    const a = action([say('prima'), bad()]);
    const id = start(a, { mark });
    await closed(id);
    await quiet();
    expect([calls, runs(a).length, row(id).status]).toEqual([['prima'], 1, 'interrupted']);
    expect(row(id).error).toMatch(STOPPED);
    expect(holds(id).map((h) => h.restore_id)).toEqual(restore ? [restore] : []);
    expect(argsOf(id).__restored).toEqual(mark);
    // Anche senza sospensione registrata: decide la riga.
    await refused(a, id);
  });

  it('il solo contrassegno non sospende: un’esecuzione conclusa si può ripetere, e la ripetizione si ferma sul nodo vietato', async () => {
    const a = action([say('prima')]);
    const id = start(a);
    await closed(id);
    expect([row(id).status, holds(id)]).toEqual(['done', []]);
    action([say('prima'), bad()], { id: a });
    const again = await api('POST', `runs/${id}/requeue`);
    expect(again.status).toBe(200);
    await settled(a, 2);
    expect([row(again.body.runId).status, holds(again.body.runId).length, calls]).toEqual(['interrupted', 1, ['prima', 'prima']]);
  });
});

describe('nessun modo di aggirarlo', () => {
  const macro = (list: SubActionNode[], o: Partial<ActionDef> = {}) => action(list, { kind: 'macro', ...o });
  const shapes: [string, () => { nodes: SubActionNode[]; o?: Partial<ActionDef>; seen?: string[] }][] = [
    ['«Continua dopo un errore»', () => ({ nodes: [bad()], o: { onError: 'continue' } })],
    ['«Prova» con rimedio', () => ({ nodes: [node('logic.try', {}, { children: [bad()], elseChildren: [say('rimedio')] })] })],
    ['«Prova» annidati e «Continua»', () => ({ nodes: [node('logic.try', {}, { children: [node('logic.try', {}, { children: [bad()], elseChildren: [say('rimedio')] })], elseChildren: [say('rimedio')] })], o: { onError: 'continue' } })],
    ['nel rimedio di «Prova»', () => ({ nodes: [node('logic.try', {}, { children: [node('core.fail', { message: 'no' })], elseChildren: [bad(), say('rimedio')] })] })],
    ['macro', () => ({ nodes: [node('core.call_macro', { macroId: macro([say('macro'), bad(), say('dopo macro')]) })], seen: ['macro'] })],
    ['macro con «Continua», dentro «Prova»', () => ({ nodes: [node('logic.try', {}, { children: [node('core.call_macro', { macroId: macro([bad(), say('dopo macro')], { onError: 'continue' }) })], elseChildren: [say('rimedio')] })] })],
    ['azione in linea', () => ({ nodes: [node('core.run_action', { actionId: action([say('in linea'), bad(), say('dopo in linea')], { onError: 'continue' }), wait: true })], seen: ['in linea'] })],
    ['azione in linea con riferimento dinamico', () => {
      const child = action([bad()]);
      return { nodes: [node('core.set_argument', { name: 'quale', value: child }), node('core.run_action', { actionId: '%quale%', wait: true })] };
    }],
    ['ciclo', () => ({ nodes: [node('logic.repeat', { count: 5 }, { children: [say('giro'), bad()] })], seen: ['giro'] })],
    ['ciclo «finché»', () => ({ nodes: [node('logic.while', { left: '1', op: 'eq', right: '1' }, { children: [say('giro'), bad()] })], seen: ['giro'] })],
    ['condizione', () => ({ nodes: [node('logic.if', { left: '1', op: 'eq', right: '2' }, { children: [say('no')], elseChildren: [bad()] })] })],
    ['scelta per valore', () => ({ nodes: [node('logic.switch', { value: 'x' }, { children: [node('logic.case', { match: 'x' }, { children: [bad()] })] })] })],
    ['gruppo a caso', () => ({ nodes: [node('logic.group', { random: true }, { children: [bad()] })] })],
    ['gruppo parallelo', () => ({ nodes: [node('logic.group', { concurrent: true }, { children: [bad(), node('core.delay', { ms: 20_000 })] })] })],
    ['azione parallela in linea, «Continua» ovunque', () => ({ nodes: [node('core.run_action', { actionId: action([node('core.delay', { ms: 20_000 }), bad()], { concurrent: true, onError: 'continue' }), wait: true })], o: { onError: 'continue' } })],
  ];
  it.each(shapes)('%s', async (_name, make) => {
    const { nodes, o, seen = [] } = make();
    const a = action([say('prima'), ...nodes, say('dopo')], o);
    const id = start(a);
    await closed(id);
    await quiet();
    expect(calls).toEqual(['prima', ...seen]);
    expect(row(id).status).toBe('interrupted');
    expect(row(id).error).toMatch(STOPPED);
    expect([runs(a).length, holds(id).map((h) => h.reason)]).toEqual([1, ['run_blocked']]);
    // Nella cronologia non risulta mai un errore gestito.
    const trace = (await api<{ trace: { type: string; outcome: string; error?: string }[] }>('GET', `runs/${id}`)).body.trace;
    expect(trace.find((t) => t.type === 'net.fetch')).toMatchObject({ outcome: 'error', error: expect.stringMatching(STOPPED) });
  });

  it('azione accodata: si ferma lei, con il proprio contrassegno; il genitore e un’esecuzione indipendente no', async () => {
    const child = action([say('figlia'), bad()]);
    const a = action([node('core.run_action', { actionId: child, wait: false }), say('genitore')]);
    const id = start(a);
    await settled(child);
    await closed(id);
    expect([row(id).status, holds(id)]).toEqual(['done', []]);
    const kid = runs(child)[0]!;
    expect([kid.status, kid.source, holds(kid.id).length, argsOf(kid.id).__restored]).toEqual(['interrupted', `action:${id}`, 1, MARK]);
    engine().enqueue(child, {}, 'manual:admin');
    await settled(child, 2);
    expect([runs(child)[1]!.status, calls.filter((x) => x === 'net.fetch').length]).toEqual(['done', 1]);
    await refused(child, kid.id);
  });
});

describe('definizione al momento dell’esecuzione', () => {
  const pause = (on: boolean) => {
    db().run("UPDATE automation_queues SET paused = ? WHERE id = 'parallela'", [on ? 1 : 0]);
    engine().pump();
  };
  afterEach(() => pause(false));

  it('azione cambiata, o eliminata e ricreata con lo stesso id, mentre l’esecuzione era in coda', async () => {
    pause(true);
    const worse = action([say('innocua')]);
    const better = action([bad()]);
    const again = action([say('innocua')]);
    const [x, y, z] = [start(worse), start(better), start(again)];
    action([say('prima'), bad()], { id: worse });
    action([say('ora innocua')], { id: better });
    db().run('DELETE FROM automation_actions WHERE id = ?', [again]);
    action([bad('core.script')], { id: again });
    pause(false);
    await Promise.all([x, y, z].map(closed));
    expect([x, y, z].map((id) => [row(id).status, holds(id).length])).toEqual([['interrupted', 1], ['done', 0], ['interrupted', 1]]);
    expect(calls.sort()).toEqual(['ora innocua', 'prima']);
  });

  it.each(['core.call_macro', 'core.run_action'])('%s: la dipendenza cambia mentre chi la chiama è in corso', async (type) => {
    const dep = action([say('innocua')], { kind: type === 'core.call_macro' ? 'macro' : 'action' });
    const a = action([wait(), node(type, { macroId: dep, actionId: dep, wait: true }), say('dopo')]);
    const id = start(a);
    await waitUntil(() => gates.length === 1);
    action([bad()], { id: dep, kind: type === 'core.call_macro' ? 'macro' : 'action' });
    gates[0]!();
    await closed(id);
    expect([row(id).status, calls, holds(id).length]).toEqual(['interrupted', ['partita'], 1]);
  });
});

describe('rami paralleli e precedenze', () => {
  const both = (o: Partial<ActionDef> = {}) => action([node('logic.group', { concurrent: true }, { children: [node('logic.group', {}, { children: [wait(), say('dopo la richiesta')] }), node('logic.group', {}, { children: [node('core.delay', { ms: 30 }), bad(), say('dopo il blocco')] })] }), say('fine')], o);
  const blocked = async (a: string, o: Seed = { mark: MARK }) => {
    const id = start(a, o);
    await waitUntil(() => gates.length === 1 && holds(id).length === 1, 5000);
    return id;
  };

  it('attende la richiesta già partita: la sospensione c’è già, la riga resta in corso, nessun nodo nuovo parte', async () => {
    const a = both();
    const id = await blocked(a);
    await quiet();
    expect([row(id).status, calls]).toEqual(['running', ['partita']]);
    // Già non ripetibile, prima ancora di essere chiusa.
    expect((await api('POST', `runs/${id}/requeue`)).body.error).toBe('restore_hold');
    gates[0]!();
    await closed(id);
    await quiet();
    expect([row(id).status, calls, runs(a).length, holds(id).length]).toEqual(['interrupted', ['partita'], 1, 1]);
  });

  it('poi errore della richiesta, annullamento, o entrambi: resta un blocco, senza nuovi tentativi', async () => {
    for (const [fallisce, cancel] of [[true, false], [false, true], [true, true]]) {
      calls = [];
      gates = [];
      const a = both();
      const id = await blocked(a, { mark: MARK, args: { fallisce } });
      if (cancel) expect(engine().cancel(id)).toBe(true);
      gates[0]!();
      await closed(id);
      await quiet();
      expect([row(id).status, runs(a).length, calls]).toEqual(['interrupted', 1, ['partita']]);
      expect(row(id).error).toMatch(STOPPED);
      // La richiesta di annullamento accettata resta registrata.
      expect(argsOf(id).__cancelRequested).toBe(cancel ? true : undefined);
      expect(holds(id).map((h) => h.reason)).toEqual(['run_blocked']);
    }
  });

  it('poi timeout: resta un blocco', async () => {
    const a = both({ timeoutMs: 1000 });
    const id = await blocked(a);
    await new Promise((r) => setTimeout(r, 1200));
    gates[0]!();
    await closed(id);
    await quiet();
    expect([row(id).status, runs(a).length]).toEqual(['interrupted', 1]);
    expect(row(id).error).toMatch(STOPPED);
  });

  it('annullamento o timeout prima del nodo vietato: non è un blocco e non si sospende', async () => {
    const a = action([node('core.delay', { ms: 20_000 }), bad()], { maxAttempts: 1 });
    const id = start(a);
    await waitUntil(() => row(id).status === 'running');
    expect(engine().cancel(id)).toBe(true);
    await closed(id);
    expect([row(id).status, holds(id)]).toEqual(['cancelled', []]);
    const b = action([wait(), bad()], { maxAttempts: 1, timeoutMs: 1000 });
    const late = start(b);
    await waitUntil(() => gates.length === 1);
    await new Promise((r) => setTimeout(r, 1200));
    gates[0]!();
    await closed(late);
    expect([row(late).status, holds(late)]).toEqual(['failed', []]);
    expect(row(late).error).toMatch(/Timeout/);
    expect(calls).toEqual(['partita']);
  });

  it('un ramo che fallisce prima del nodo vietato è un errore ordinario: il nuovo tentativo nasce, contrassegnato', async () => {
    const a = action([node('logic.group', { concurrent: true }, { children: [node('core.fail', { message: 'ordinario' }), node('logic.group', {}, { children: [node('core.delay', { ms: 5000 }), bad()] })] })], { maxAttempts: 2 });
    const id = start(a);
    await settled(a, 2);
    expect(runs(a).map((r) => [r.status, r.error, holds(r.id).length, argsOf(r.id).__restored])).toEqual([['failed', 'ordinario', 0, MARK], ['failed', 'ordinario', 0, MARK]]);
    expect(runs(a)[1]!.source).toBe(`retry:${id}`);
    expect(calls).toEqual([]);
  });

  it('due rami vietati insieme: un blocco solo e una sola sospensione', async () => {
    const a = action([bad('net.fetch'), bad('core.script'), bad('community.buy')], { concurrent: true });
    const id = start(a);
    await closed(id);
    await quiet();
    expect([row(id).status, calls, holds(id).length, runs(a).length]).toEqual(['interrupted', [], 1, 1]);
    expect(row(id).error).toContain('«net.fetch»');
  });

  it('arresto ordinato del server mentre si attende: si chiude come blocco e al riavvio non riparte', async () => {
    const a = both();
    const id = await blocked(a);
    const stop = srv.close();
    setTimeout(() => gates[0]!(), 100);
    await stop;
    await restart0();
    await quiet();
    expect([row(id).status, runs(a).length, holds(id).map((h) => h.reason)]).toEqual(['interrupted', 1, ['run_blocked']]);
    expect(row(id).error).toMatch(STOPPED);
    await refused(a, id);
  }, 30_000);

  it.each(['finisce', 'non finisce'])('arresto ordinato con la sospensione rifiutata, e la richiesta già partita che %s: nessun nuovo tentativo', async (how) => {
    db().exec(NO_HOLDS);
    const a = both();
    const id = start(a);
    await waitUntil(() => gates.length === 1);
    await quiet();
    expect([row(id).status, holds(id)]).toEqual(['running', []]);
    const stop = srv.close();
    if (how === 'finisce') setTimeout(() => gates[0]!(), 100);
    else gates = [];
    await stop;
    const d = new Database(join(dir, 'streamforge.db'));
    // Accertato, la riga lo dice da sola; altrimenti è rimasta in corso, e all'avvio l'interruzione è indeterminata.
    expect(row(id, d).status).toBe(how === 'finisce' ? 'interrupted' : 'running');
    heal(d);
    const other = insert(d, action([say('indipendente')], {}, new AutomationStore(d)), {});
    d.close();
    await restart0();
    await closed(other);
    await quiet();
    expect([row(id).status, runs(a).length, row(other).status]).toEqual(['interrupted', 1, 'done']);
    expect(row(id).error).toMatch(how === 'finisce' ? STOPPED : /non si può stabilire/);
    expect(holds(id).map((h) => h.reason)).toEqual(how === 'finisce' ? [] : ['run_interrupted']);
    expect(calls.filter((c) => c === 'net.fetch')).toEqual([]);
    await refused(a, id);
  }, 30_000);
  const restart0 = async () => {
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
  };
});

describe('persistenza', () => {
  it('già sospesa: la sospensione che c’è resta com’è, senza doppioni', async () => {
    const a = action([wait(), bad()]);
    const id = start(a);
    await waitUntil(() => gates.length === 1);
    db().run("INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at) VALUES (?, ?, 'run', ?, 'precedente', '{}', 'x')", [`gia-${id}`, OLD, id]);
    const before = holds(id);
    gates[0]!();
    await closed(id);
    expect([row(id).status, holds(id)]).toEqual(['interrupted', before]);
  });

  it('la sospensione si scrive con FULL e il livello di prima torna; senza transazioni aperte', async () => {
    const d = db();
    const levels: [number, number][] = [];
    const original = d.run.bind(d);
    d.run = (sql, params) => {
      if (sql.includes('INSERT INTO restore_holds')) levels.push([d.get<{ synchronous: number }>('PRAGMA synchronous')!.synchronous, d.health.depth]);
      return original(sql, params);
    };
    try {
      const id = start(action([bad()]));
      await closed(id);
      expect(levels).toEqual([[2, 0]]);
      expect(d.get('PRAGMA synchronous')).toEqual({ synchronous: 1 });
    } finally {
      delete (d as { run?: unknown }).run;
    }
  });

  it('durevole dentro una transazione: rifiutata, nulla di scritto', () => {
    const h = { runId: 'dentro', restoreIds: [KNOWN], reason: 'run_blocked' as const, previous: {} };
    expect(() => db().transaction(() => holdRun(db(), h, true))).toThrow('dentro una transazione');
    expect(holds('dentro')).toEqual([]);
  });

  it('SQLite rifiuta la sospensione: si ferma comunque, non riparte, e la riga da sola la protegge anche dopo un riavvio', async () => {
    db().exec(NO_HOLDS);
    const a = action([say('prima'), bad(), say('dopo')]);
    const id = start(a);
    await closed(id);
    await quiet();
    expect([row(id).status, calls, runs(a).length, holds(id)]).toEqual(['interrupted', ['prima'], 1, []]);
    expect(srv.logs.text).toContain('nemmeno alla chiusura');
    await refused(a, id);
    await restart((d) => heal(d));
    await quiet();
    expect([row(id).status, runs(a).length, holds(id)]).toEqual(['interrupted', 1, []]);
    await refused(a, id);
  }, 30_000);

  it('rifiuto passeggero: la sospensione si registra insieme alla chiusura', async () => {
    db().exec(NO_HOLDS);
    const a = action([node('logic.group', { concurrent: true }, { children: [wait(), bad()] })]);
    const id = start(a);
    await waitUntil(() => gates.length === 1);
    await quiet();
    expect([row(id).status, holds(id)]).toEqual(['running', []]);
    // Senza sospensione e con la riga ancora in corso, protegge la memoria.
    expect(() => engine().requeue(id)).toThrow(/ripristino/);
    expect(engine().cancel(id)).toBe(true);
    heal(db());
    gates[0]!();
    await closed(id);
    expect([row(id).status, holds(id).map((h) => h.reason)]).toEqual(['interrupted', ['run_blocked']]);
    expect(JSON.parse(holds(id)[0]!.previous)).toMatchObject({ status: 'running', cancelRequested: true });
  });

  it('il COMMIT della chiusura fallisce: la riga si chiude lo stesso, ferma e protetta', async () => {
    const a = action([bad()]);
    db().exec(NO_HOLDS);
    const raw = (db() as unknown as { db: { exec(sql: string): void } }).db;
    const exec = raw.exec.bind(raw);
    let failed = 0;
    const holdsBefore = db().run.bind(db());
    // La prima scrittura è rifiutata da SQLite; la seconda riesce, ma il suo COMMIT no.
    db().run = (sql, params) => {
      if (sql.includes('INSERT INTO restore_holds') && db().health.depth === 1) {
        raw.exec = (q) => {
          if (q !== 'COMMIT') return exec(q);
          raw.exec = exec;
          failed++;
          throw new Error('COMMIT rifiutato');
        };
        exec('DROP TRIGGER no_holds');
      }
      return holdsBefore(sql, params);
    };
    try {
      const id = start(a);
      await closed(id);
      await quiet();
      expect([failed, row(id).status, holds(id), runs(a).length]).toEqual([1, 'interrupted', [], 1]);
      await refused(a, id);
    } finally {
      raw.exec = exec;
      delete (db() as { run?: unknown }).run;
    }
  });

  it('la lettura delle sospensioni fallisce: il blocco vale comunque', async () => {
    const a = action([wait(), bad()]);
    const id = start(a);
    await waitUntil(() => gates.length === 1);
    db().exec('ALTER TABLE restore_holds RENAME TO nascosta');
    try {
      gates[0]!();
      await closed(id);
      await quiet();
      expect([row(id).status, calls, runs(a).length]).toEqual(['interrupted', ['partita'], 1]);
    } finally {
      db().exec('ALTER TABLE nascosta RENAME TO restore_holds');
    }
    expect(holds(id)).toEqual([]);
    await refused(a, id);
  });

  it.each(['rifiutato', 'ignorato'])('FULL %s: nulla si dichiara durevole, e la sospensione arriva con la chiusura', async (how) => {
    const d = db();
    const exec = d.exec.bind(d);
    const inserts: number[] = [];
    const run = d.run.bind(d);
    d.exec = (sql) => {
      if (sql !== 'PRAGMA synchronous = FULL') exec(sql);
      else if (how === 'rifiutato') throw new Error('PRAGMA rifiutato');
    };
    d.run = (sql, params) => {
      if (sql.includes('INSERT INTO restore_holds')) inserts.push(d.health.depth);
      return run(sql, params);
    };
    try {
      const id = start(action([bad()]));
      await closed(id);
      // Una sola scrittura, nella transazione che chiude la riga.
      expect([inserts, row(id).status, holds(id).length]).toEqual([[1], 'interrupted', 1]);
      expect(d.get('PRAGMA synchronous')).toEqual({ synchronous: 1 });
    } finally {
      delete (d as { exec?: unknown }).exec;
      delete (d as { run?: unknown }).run;
    }
  });

  it('scritta, ma il livello di prima non torna: la sospensione vale, resta FULL e ci riprova la successiva', async () => {
    const d = db();
    const exec = d.exec.bind(d);
    const warned: string[] = [];
    const onWarn = (w: Error & { code?: string }) => void (w.code === 'SF_RESTORE_HOLD_SYNC' && warned.push(w.message));
    process.on('warning', onWarn);
    d.exec = (sql) => {
      if (sql === 'PRAGMA synchronous = 1') throw new Error('ripristino rifiutato');
      exec(sql);
    };
    const from = srv.logs.text.length;
    try {
      const id = start(action([bad()]));
      await closed(id);
      expect([row(id).status, holds(id).length, d.get('PRAGMA synchronous')]).toEqual(['interrupted', 1, { synchronous: 2 }]);
      // L'esito è quello della scrittura, riuscita: non risulta come sospensione mancata.
      expect(srv.logs.text.slice(from)).not.toContain('non registrata');
      delete (d as { exec?: unknown }).exec;
      await waitUntil(() => warned.length === 1);
      const next = start(action([bad()]));
      await closed(next);
      expect([holds(next).length, d.get('PRAGMA synchronous')]).toEqual([1, { synchronous: 1 }]);
    } finally {
      delete (d as { exec?: unknown }).exec;
      process.off('warning', onWarn);
      exec('PRAGMA synchronous = NORMAL');
    }
  });

  it('la riga non si chiude: resta sospesa e non riparte; il riavvio la chiude conservando il motivo', async () => {
    db().exec(NO_CLOSE);
    const a = action([say('prima'), bad()]);
    const id = start(a);
    await waitUntil(() => srv.logs.text.includes('la riga non è stata chiusa'), 5000);
    await quiet();
    expect([row(id).status, holds(id).map((h) => h.reason), runs(a).length]).toEqual(['running', ['run_blocked'], 1]);
    expect((await api('POST', `runs/${id}/requeue`)).body.error).toBe('restore_hold');
    // Il resto del lavoro continua.
    const other = start(action([say('altra')]), {});
    await closed(other);
    expect(row(other).status).toBe('done');
    await restart((d) => heal(d));
    await quiet();
    expect([row(id).status, holds(id).map((h) => h.reason), runs(a).length, calls]).toEqual(['interrupted', ['run_blocked'], 1, ['prima', 'altra']]);
    await refused(a, id);
  }, 30_000);

  it('né sospensione né chiusura: protegge la memoria, e il riavvio la sospende senza farla ripartire', async () => {
    db().exec(`${NO_HOLDS}; ${NO_CLOSE}`);
    const a = action([bad()]);
    const id = start(a);
    await quiet();
    expect([row(id).status, holds(id), runs(a).length]).toEqual(['running', [], 1]);
    expect(() => engine().requeue(id)).toThrow(/ripristino/);
    await restart((d) => heal(d));
    await quiet();
    expect([row(id).status, holds(id).map((h) => h.reason), runs(a).length, calls]).toEqual(['interrupted', ['run_interrupted'], 1, []]);
  }, 30_000);

  it('interrotta senza essere mai partita: il solo contrassegno non la sospende', async () => {
    const a = action([say('prima')]);
    const id = insert(db(), a, { mark: MARK, status: 'interrupted' });
    expect((await api('POST', `runs/${id}/requeue`)).body.error).toBe('restore_hold');
    db().run('UPDATE automation_runs SET started_at = NULL WHERE id = ?', [id]);
    expect((await api('POST', `runs/${id}/requeue`, { mode: 'simulated' })).status).toBe(200);
    await settled(a, 2);
  });

  it('protetta dalla sola riga: rimessa in coda, o con un nuovo tentativo o una riesecuzione già in coda, non parte nulla', async () => {
    const a = action([say('lavoro'), bad()]);
    const id = start(a, { mark: null });
    await closed(id);
    expect([holds(id), calls]).toEqual([[], ['lavoro']]);
    const derived = ['retry', 'requeue', 'run_real'].map((k) => insert(db(), a, { mark: null, source: `${k}:${id}` }));
    db().run("UPDATE automation_runs SET status = 'queued', finished_at = NULL WHERE id = ?", [id]);
    expect(() => engine().requeue(id)).toThrow(/ripristino/);
    engine().pump();
    await settled(a, 4);
    await quiet();
    expect([calls, runs(a).map((r) => r.status)]).toEqual([['lavoro'], Array(4).fill('interrupted')]);
    for (const x of [id, ...derived]) await refused(a, x);
    // Senza contrassegno una riga nello stesso stato segue le regole di sempre.
    const plain = insert(db(), action([say('ordinaria')]), {});
    db().run('UPDATE automation_runs SET started_at = 1 WHERE id = ?', [plain]);
    engine().pump();
    await closed(plain);
    expect(row(plain).status).toBe('done');
  });

  it('chiusura: la sospensione mancata si ritenta su disco prima di chiudere; se il disco non conferma, il log lo dice', async () => {
    const d = db();
    const seen: string[] = [];
    const run = d.run.bind(d);
    const exec = d.exec.bind(d);
    d.run = (sql, params) => {
      const what = sql.includes('INSERT INTO restore_holds') ? 'sospensione' : sql.startsWith('UPDATE automation_runs SET status = ?') ? 'chiusura' : null;
      if (what) seen.push(`${what} ${d.get<{ synchronous: number }>('PRAGMA synchronous')!.synchronous}/${d.health.depth}`);
      return run(sql, params);
    };
    const blockedAfterRefusal = async (then: () => void) => {
      exec(NO_HOLDS);
      const id = start(both());
      await waitUntil(() => gates.length > 0);
      await quiet();
      heal(d);
      then();
      seen.length = 0;
      const from = srv.logs.text.length;
      gates.pop()!();
      await closed(id);
      expect([row(id).status, holds(id).map((h) => h.reason)]).toEqual(['interrupted', ['run_blocked']]);
      return srv.logs.text.slice(from).includes('senza la conferma del disco');
    };
    const both = () => action([node('logic.group', { concurrent: true }, { children: [wait(), bad()] })]);
    try {
      expect([await blockedAfterRefusal(() => {}), seen]).toEqual([false, ['sospensione 2/0', 'chiusura 1/0']]);
      const refuse = () => {
        d.exec = (sql) => {
          if (sql === 'PRAGMA synchronous = FULL') throw new Error('PRAGMA rifiutato');
          exec(sql);
        };
      };
      expect([await blockedAfterRefusal(refuse), seen]).toEqual([true, ['sospensione 1/1', 'chiusura 1/1']]);
    } finally {
      delete (d as { run?: unknown }).run;
      delete (d as { exec?: unknown }).exec;
    }
  });

  it('qualunque parte delle scritture sia rimasta dopo un arresto, il nodo vietato non parte e non nasce un nuovo tentativo', async () => {
    const a = action([bad()]);
    const states = ['queued', 'running', 'interrupted'].flatMap((status) => [true, false].map((held) => ({ status, held, id: '' })));
    await restart((d) => {
      d.run('UPDATE automation_actions SET enabled = 1 WHERE id = ?', [a]);
      for (const x of states) {
        x.id = insert(d, a, { mark: MARK, status: x.status });
        if (x.held) holdRun(d, { runId: x.id, restoreIds: [KNOWN], reason: 'run_blocked', previous: {} }, true);
      }
    });
    await settled(a, 6);
    await quiet();
    expect([calls, runs(a).length]).toEqual([[], 6]);
    const reasons = states.map((x) => [x.status, x.held, row(x.id).status, holds(x.id).map((h) => h.reason).join()]);
    expect(reasons).toEqual([
      ['queued', true, 'interrupted', 'run_blocked'], ['queued', false, 'interrupted', 'run_blocked'],
      ['running', true, 'interrupted', 'run_blocked'], ['running', false, 'interrupted', 'run_interrupted'],
      ['interrupted', true, 'interrupted', 'run_blocked'], ['interrupted', false, 'interrupted', ''],
    ]);
    for (const x of states) await refused(a, x.id);
  }, 30_000);
});

describe('pulizia della cronologia (E4-17)', () => {
  const DAY = 86_400_000;
  const kept = (ids: Record<string, string>) => Object.keys(ids).filter((k) => db().get('SELECT 1 AS x FROM automation_runs WHERE id = ?', [ids[k]!]));
  const old = (a: string, o: Seed & { raw?: string; started?: boolean; age?: number }) => {
    const id = insert(db(), a, o);
    db().run('UPDATE automation_runs SET started_at = ?, finished_at = ?, args = COALESCE(?, args) WHERE id = ?', [o.started === false ? null : 1, Date.now() - (o.age ?? 8 * DAY), o.raw ?? null, id]);
    return id;
  };

  it('resta solo ciò che è una restrizione: interrotta, già partita e contrassegnata; la stessa condizione del motore', async () => {
    const a = action([say('lavoro')], { maxAttempts: 1 });
    const status = 'interrupted';
    const own = {
      valido: old(a, { status, mark: MARK }), nullo: old(a, { status, mark: null }), malformato: old(a, { status, mark: 'x' }), falso: old(a, { status, mark: false }),
      incompleto: old(a, { status, mark: { v: 1, ids: [], incomplete: true } }), 'id sconosciuto': old(a, { status, mark: { v: 1, ids: [NEVER] } }), 'altra versione': old(a, { status, mark: { v: 9 } }),
      'scritto con escape': old(a, { status, raw: '{"\\u005f_restored":null}' }),
    };
    const gone = {
      'mai partita': old(a, { status, mark: MARK, started: false }), conclusa: old(a, { status: 'done', mark: MARK }), fallita: old(a, { status: 'failed', mark: MARK }), annullata: old(a, { status: 'cancelled', mark: MARK }),
      ordinaria: old(a, { status }), 'solo nominato': old(a, { status, args: { nota: '__restored', dentro: { __restored: MARK } } }),
    };
    const held = { sospesa: old(a, { status: 'done', mark: MARK }) };
    holdRun(db(), { runId: held.sospesa, restoreIds: [KNOWN], reason: 'run_blocked', previous: {} }, true);
    // Il confine è quello di sempre, e vale per le righe ordinarie.
    const edge = { 'appena dentro': old(a, { status, age: 7 * DAY - 60_000 }) };
    const child = { discendente: old(a, { status: 'done', source: `requeue:${own.nullo}`, age: 0 }) };
    const free = (id: string) => { try { engine().refuseHeld(id); return true; } catch { return false; } };
    for (const [k, id] of Object.entries({ ...own, ...held, ...child })) expect([k, free(id)]).toEqual([k, false]);
    for (const [k, id] of Object.entries({ ...gone, ...edge })) expect([k, free(id)]).toEqual([k, true]);
    expect(store().pruneRuns(7 * DAY, AUTOMATION_SUBSCRIBER)).toBe(Object.keys(gone).length);
    const all = { ...own, ...gone, ...held, ...edge, ...child };
    const left = Object.keys({ ...own, ...held, ...edge, ...child });
    expect(kept(all)).toEqual(left);
    // Anche la pulizia dell'avvio: la riga c'è ancora, quindi il discendente resta fermo.
    await restart();
    expect(kept(all)).toEqual(left);
    await refused(a, child.discendente);
    await refused(a, own.malformato);
    expect(calls).toEqual([]);
  }, 30_000);

  it('argomenti che non sono JSON la tabella non li accetta: la condizione della pulizia non può incontrarli', () => {
    const id = insert(db(), action([say('x')]), { status: 'done', mark: MARK });
    expect(() => db().run('UPDATE automation_runs SET args = ? WHERE id = ?', ['{"__restored":{"v":1', id])).toThrow(/CHECK constraint/);
    expect(argsOf(id).__restored).toEqual(MARK);
  });
});

describe('eventi prodotti da un’esecuzione ripresa da un backup (E4-15)', () => {
  type Ev = { id: string; data: string };
  const set = (name: string) => node('core.global_set', { name, value: '%n%' });
  const evs = (name: string) => db().all<Ev>("SELECT id, data FROM events WHERE type = 'global_changed' AND json_extract(data, '$.name') = ? ORDER BY rowid", [name]);
  const listen = (name: string, subs: SubActionNode[], o: Partial<ActionDef> = {}) => {
    const a = action(subs, o);
    store().saveTrigger({ id: `t${++seq}`, actionId: a, type: 'global_changed', enabled: true, criteria: { name } } as never);
    return a;
  };
  const LOST = { v: 1, ids: [], incomplete: true };
  const again = (d: Database, id: string) => d.run("UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE event_id = ? AND subscriber = ?", [id, AUTOMATION_SUBSCRIBER]);

  it('ogni azione che ascolta fa il lavoro ordinario e si ferma sul nodo vietato; la stessa consegna ripetuta non crea altro', async () => {
    const [x, y] = [listen('e1', [say('x'), bad()]), listen('e1', [say('y'), bad('core.script')])];
    const id = start(action([set('e1')]), { mark: MARK, args: { n: 1 } });
    await closed(id);
    await Promise.all([settled(x), settled(y)]);
    expect([row(id).status, holds(id)]).toEqual(['done', []]);
    expect([...calls].sort()).toEqual(['x', 'y']);
    for (const a of [x, y]) {
      const [c] = runs(a);
      expect([c!.status, holds(c!.id).map((h) => [h.reason, h.restore_id]), argsOf(c!.id).__restored]).toEqual(['interrupted', [['run_blocked', KNOWN]], MARK]);
      // Il contrassegno è suo: non dipende più dalla riga d'origine.
      db().run('DELETE FROM automation_runs WHERE id = ?', [id]);
      await refused(a, c!.id);
    }
    again(db(), evs('e1')[0]!.id);
    engine().publish({ platform: 'system', type: 'global_changed', data: { name: 'sveglia' } });
    await waitUntil(() => db().get<{ status: string }>('SELECT status FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [evs('e1')[0]!.id, AUTOMATION_SUBSCRIBER])!.status === 'done', 8000);
    await quiet();
    expect([runs(x).length, runs(y).length]).toEqual([1, 1]);
  }, 20_000);

  it('una catena di eventi lo porta fino in fondo; identità, evento di avvio, catena e provenienza sono quelli di sempre', async () => {
    const seen: { mark: boolean; prov: unknown; actor: unknown; chain: unknown }[] = [];
    const roots: string[] = [];
    const origins: string[] = [];
    listen('c1', [node('core.global_set', { name: 'c2', value: '%value%' })]);
    const last = listen('c2', [wait(), bad()], { maxAttempts: 1 });
    onGate = (c) => {
      const { eventId: _e, ...prov } = engine().provenance(c) as unknown as Record<string, unknown>;
      seen.push({ mark: c.idem.restored !== null, prov: JSON.parse(JSON.stringify(prov, (k, v: unknown) => (/id$|^root$|At$/i.test(k) ? typeof v : v))), actor: c.idem.actor, chain: c.idem.chain });
      roots.push(c.idem.chainRoot);
      setTimeout(() => gates.at(-1)!(), 0);
    };
    for (const [i, o] of [{ mark: MARK }, {}].entries()) {
      origins.push(start(action([set('c1')]), { ...o, args: { n: i + 1 } }));
      await closed(origins.at(-1)!);
      await settled(last, i + 1);
    }
    expect(runs(last).map((r) => [r.status, argsOf(r.id).__restored])).toEqual([['interrupted', MARK], ['done', undefined]]);
    expect(calls).toEqual(['partita', 'partita', 'net.fetch']);
    expect(seen.map((x) => x.mark)).toEqual([true, false]);
    expect({ ...seen[0], mark: 0 }).toEqual({ ...seen[1], mark: 0 });
    expect(seen[0]!.chain).toBe(2);
    expect(roots).toEqual(origins.map((x) => `run:${x}`));
  });

  it('insieme, un’esecuzione contrassegnata e lavoro indipendente: si ferma solo ciò che viene dalla prima', async () => {
    const l = listen('m1', [bad()], { maxAttempts: 1 });
    const from = action([wait(), set('m1')]);
    const [marked, plain] = [start(from, { mark: MARK, args: { n: 'a' } }), start(from, { args: { n: 'b' } })];
    await waitUntil(() => gates.length === 2);
    // Nello stesso momento un evento esterno, che dichiara un'origine e un contrassegno non suoi.
    engine().publish({ platform: 'system', type: 'global_changed', data: { name: 'm1', value: 'c', __restored: MARK, __origin: { kind: 'streamforge', source: 'action', runId: marked, chain: 0, root: 'x' } } });
    for (const g of gates) g();
    await Promise.all([closed(marked), closed(plain)]);
    await settled(l, 3);
    const by = Object.fromEntries(runs(l).map((r) => [String(argsOf(r.id).value), [r.status, '__restored' in argsOf(r.id)]]));
    expect(by).toEqual({ a: ['interrupted', true], b: ['done', false], c: ['done', false] });
  });

  it('dopo un riavvio: con la riga d’origine vale il suo contrassegno, senza la riga è incompleto; l’origine ordinaria resta libera', async () => {
    const l = listen('r1', [say('ordinario'), bad()], { maxAttempts: 1 });
    db().run('UPDATE automation_actions SET enabled = 0 WHERE id = ?', [l]);
    const from = action([set('r1')]);
    const cases: [string, Seed, boolean, unknown][] = [
      ['contrassegnata', { mark: MARK }, true, MARK], ['nulla', { mark: null }, true, null], ['incompleta', { mark: LOST }, true, LOST],
      ['eliminata', { mark: MARK }, false, LOST], ['ordinaria', {}, true, undefined], ['ordinaria eliminata', {}, false, LOST],
    ];
    const ids: string[] = [];
    for (const [n, o] of cases) {
      ids.push(start(from, { ...o, args: { n } }));
      await closed(ids.at(-1)!);
    }
    const events = evs('r1');
    expect([events.length, runs(l).length]).toEqual([cases.length, 0]);
    await waitUntil(() => events.every((e) => db().get<{ status: string }>('SELECT status FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [e.id, AUTOMATION_SUBSCRIBER])!.status === 'done'));
    await restart((d) => {
      d.run('UPDATE automation_actions SET enabled = 1 WHERE id = ?', [l]);
      cases.forEach(([, , present], i) => void (present || d.run('DELETE FROM automation_runs WHERE id = ?', [ids[i]!])));
      for (const e of events) again(d, e.id);
    });
    await waitUntil(() => runs(l).length === cases.length && runs(l).every(over), 10_000);
    const got = Object.fromEntries(runs(l).map((r) => [String(argsOf(r.id).value), [r.status, argsOf(r.id).__restored]]));
    expect(got).toEqual(Object.fromEntries(cases.map(([n, , , m]) => [n, [m === undefined ? 'done' : 'interrupted', m]])));
    expect([calls.filter((c) => c === 'ordinario').length, calls.filter((c) => c === 'net.fetch').length]).toEqual([cases.length, 1]);
  }, 40_000);

  it('se la riga d’origine non si può leggere non parte nulla e nulla si consuma; il bus riprova e allora vale il contrassegno', async () => {
    const [x, y] = [listen('q1', [bad()], { cooldownSec: 60 }), listen('q1', [bad('community.buy')])];
    const from = action([wait(), set('q1')]);
    const id = start(from, { mark: MARK, args: { n: 1 } });
    await waitUntil(() => gates.length === 1);
    const d = db();
    const get = d.get.bind(d);
    let failures = 0;
    d.get = ((sql: string, p?: never) => {
      if (/^SELECT source, args FROM automation_runs/.test(sql) && (p as unknown as string[])[0] === id && row0(id) !== 'running') {
        failures++;
        throw new Error('disk I/O error');
      }
      return get(sql, p);
    }) as typeof d.get;
    const row0 = (r: string) => get<{ status: string }>('SELECT status FROM automation_runs WHERE id = ?', [r] as never)!.status;
    const delivery = () => get<{ status: string; attempts: number; last_error: string | null }>('SELECT status, attempts, last_error FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [evs('q1')[0]!.id, AUTOMATION_SUBSCRIBER] as never)!;
    try {
      gates[0]!();
      await waitUntil(() => evs('q1').length === 1 && delivery().attempts > 0, 5000);
      expect(delivery()).toMatchObject({ status: 'pending', last_error: 'disk I/O error' });
      expect([failures > 0, runs(x).length, runs(y).length]).toEqual([true, 0, 0]);
    } finally {
      delete (d as { get?: unknown }).get;
    }
    // Il cooldown di `x` non è stato consumato dal tentativo fallito: altrimenti qui mancherebbe la sua esecuzione.
    await waitUntil(() => runs(x).length === 1 && runs(y).length === 1 && [...runs(x), ...runs(y)].every(over), 15_000).catch(() => undefined);
    expect([runs(x).length, runs(y).length]).toEqual([1, 1]);
    expect([...runs(x), ...runs(y)].map((r) => [r.status, argsOf(r.id).__restored])).toEqual([['interrupted', MARK], ['interrupted', MARK]]);
    expect([row(id).status, calls]).toEqual(['done', ['partita']]);
  }, 30_000);
});

describe('arresto ordinato (E4-16)', () => {
  const SHUT = /^Interrotta dall’arresto del server e non ripresa/;
  /** Chiude il server con le richieste ancora in corso, le lascia finire e guarda il database. */
  const shutdown = async <T>(during: () => void, look: (d: Database) => T): Promise<T> => {
    const stop = srv.close();
    await new Promise((r) => setTimeout(r, 100));
    during();
    for (const g of gates) g();
    await stop;
    const d = new Database(join(dir, 'streamforge.db'));
    try {
      return look(d);
    } finally {
      d.close();
    }
  };
  const boot = async () => {
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
  };

  it('ciò che l’arresto interrompe resta fermo; ciò che era già deciso, finito o in coda segue le regole di sempre', async () => {
    const far = { retryDelayMs: 200_000 };
    const after = () => action([wait(), bad()], far);
    const parallel = (first: SubActionNode) => action([node('logic.group', { concurrent: true }, { children: [wait(), first] }), say('mai')], far);
    const [prima, dopoF4, errore, ultimo, libera, ramo, annullata, dopoAnnullata, nonAttribuibile] = [after(), parallel(bad()), after(), action([wait()], far), after(), parallel(node('core.fail', { message: 'ramo' })), after(), after(), after()];
    const scaduta = action([wait(), bad()], { ...far, timeoutMs: 1000 });
    const ordinaria = action([node('core.fail', { message: 'ordinario' })], far);
    const [inCoda, simulata, manuale] = [action([say('ripresa')]), action([wait(), say('mai')]), action([wait(), say('mai')])];
    const id: Record<string, string> = {
      prima: start(prima), dopoF4: start(dopoF4), errore: start(errore, { mark: MARK, args: { fallisce: true } }), ultimo: start(ultimo), libera: start(libera, {}), ramo: start(ramo),
      annullata: start(annullata), dopoAnnullata: start(dopoAnnullata), nonAttribuibile: start(nonAttribuibile, { mark: null }), scaduta: start(scaduta), ordinaria: start(ordinaria),
    };
    id.inCoda = insert(db(), inCoda);
    db().run('UPDATE automation_runs SET not_before = ? WHERE id = ?', [Date.now() + 200_000, id.inCoda]);
    const session = async (a: string, o: Seed) => {
      const r = await api('POST', `runs/${insert(db(), a, { ...o, status: 'done', source: 'debug:admin', args: { __executionMode: 'simulated' } })}/requeue`, { mode: 'simulated' });
      expect(r.status).toBe(200);
      return r.body.runId;
    };
    id.simulata = await session(simulata, { mark: MARK });
    id.manuale = await session(manuale, {});
    await waitUntil(() => gates.length === 12 && over(row(id.ordinaria!)), 5000);
    expect(engine().cancel(id.annullata!)).toBe(true);
    await new Promise((r) => setTimeout(r, 1100));
    calls = [];
    const live = engine();
    const got = await shutdown(
      () => {
        // Le richieste già partite sono ancora in corso: nessuna riga è chiusa.
        for (const k of ['prima', 'dopoF4', 'errore', 'ultimo', 'libera', 'ramo', 'annullata', 'dopoAnnullata', 'nonAttribuibile', 'scaduta', 'simulata', 'manuale']) expect([k, row(id[k]!).status]).toEqual([k, 'running']);
        expect(live.cancel(id.dopoAnnullata!)).toBe(true);
      },
      (d) => Object.fromEntries(Object.entries(id).map(([k, x]) => {
        const r = row(x, d);
        return [k, [r.status, holds(x, d).map((h) => h.reason).join(), d.get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE source = ?', [`retry:${x}`])!.n]];
      })),
    );
    expect(got).toEqual({
      prima: ['interrupted', 'run_interrupted', 0], dopoF4: ['interrupted', 'run_blocked', 0], errore: ['interrupted', 'run_interrupted', 0], ramo: ['interrupted', 'run_interrupted', 0],
      dopoAnnullata: ['interrupted', 'run_interrupted', 0], nonAttribuibile: ['interrupted', '', 0], simulata: ['interrupted', 'run_interrupted', 0],
      ultimo: ['done', '', 0], annullata: ['cancelled', '', 0], manuale: ['cancelled', '', 0], inCoda: ['queued', '', 0],
      libera: ['failed', '', 1], scaduta: ['failed', '', 1], ordinaria: ['failed', '', 1],
    });
    expect(calls).toEqual([]);
    gates = [];
    await boot();
    expect([row(id.prima!).error, row(id.dopoF4!).error]).toEqual([expect.stringMatching(SHUT), expect.stringMatching(STOPPED)]);
    const { __restored, __actor, saluto } = argsOf(id.prima!);
    expect({ __restored, __actor, saluto, attempt: row(id.prima!).attempt }).toEqual({ __restored: MARK, __actor: ACTOR_ADMIN, saluto: 'ciao', attempt: 1 });
    expect(JSON.parse(holds(id.prima!)[0]!.previous)).toMatchObject({ status: 'running', attempt: 1, cancelRequested: false });
    expect([argsOf(id.dopoAnnullata!).__cancelRequested, JSON.parse(holds(id.dopoAnnullata!)[0]!.previous)]).toMatchObject([true, { cancelRequested: true }]);
    for (const [k, a] of Object.entries({ prima, dopoF4, errore, ramo, dopoAnnullata, nonAttribuibile, simulata })) await refused(a, id[k]!);
    db().run('UPDATE automation_runs SET not_before = 0 WHERE id = ?', [id.inCoda]);
    engine().pump();
    await closed(id.inCoda);
    expect([row(id.inCoda).status, calls]).toEqual(['done', ['ripresa']]);
    db().run("UPDATE automation_runs SET status = 'cancelled' WHERE status = 'queued'");
  }, 40_000);

  it.each([
    ['sospensione rifiutata', NO_HOLDS, 'interrupted', ''],
    ['sospensione e chiusura rifiutate', `${NO_HOLDS}; ${NO_CLOSE}`, 'running', ''],
    ['chiusura rifiutata', NO_CLOSE, 'running', 'run_interrupted'],
  ])('%s: nessun nuovo tentativo, e dopo il riavvio resta protetta mentre il resto lavora', async (_name, fault, status, reason) => {
    const a = action([wait(), bad()]);
    const id = start(a);
    await waitUntil(() => gates.length === 1);
    db().exec(fault);
    const got = await shutdown(() => {}, (d) => {
      const x = [row(id, d).status, holds(id, d).map((h) => h.reason).join(), runs(a, d).length];
      heal(d);
      return x;
    });
    expect(got).toEqual([status, reason, 1]);
    await boot();
    const other = start(action([say('indipendente')]), {});
    await closed(other);
    await quiet();
    expect([row(id).status, runs(a).length, row(other).status, calls]).toEqual(['interrupted', 1, 'done', ['partita', 'indipendente']]);
    await refused(a, id);
  }, 30_000);
});

describe('recupero all’avvio (E4-9)', () => {
  it('in corso e contrassegnata: ferma e sospesa; senza contrassegno riprende; in coda e lavoro indipendente partono', async () => {
    const a = action([node('core.log', { message: 'x' })]);
    const ids: Record<string, string> = {};
    await restart((d) => {
      d.run('UPDATE automation_actions SET enabled = 1 WHERE id = ?', [a]);
      ids.marked = insert(d, a, { mark: MARK, status: 'running', args: { __cancelRequested: undefined, __runKey: 'chiave' }, attempt: 2 });
      ids.cancelled = insert(d, a, { mark: MARK, status: 'running', args: { __cancelRequested: true } });
      ids.broken = insert(d, a, { mark: { v: 9 }, status: 'running' });
      ids.simulated = insert(d, a, { mark: MARK, status: 'running', source: 'debug:admin', args: { __executionMode: 'simulated' } });
      ids.held = insert(d, a, { mark: MARK, status: 'running' });
      holdRun(d, { runId: ids.held, restoreIds: [KNOWN], reason: 'run_blocked', previous: {} }, true);
      ids.queued = insert(d, a, { mark: MARK });
      ids.plain = insert(d, a, { status: 'running' });
      ids.other = insert(d, a, {});
    });
    await settled(a, 9);
    const retry = runs(a).filter((r) => r.source.startsWith('retry:'));
    expect(retry.map((r) => [r.source, r.status])).toEqual([[`retry:${ids.plain}`, 'done']]);
    const seen = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, [row(id).status, holds(id).map((h) => h.reason).join()]]));
    expect(seen).toEqual({
      marked: ['interrupted', 'run_interrupted'], cancelled: ['interrupted', 'run_interrupted'], broken: ['interrupted', ''], simulated: ['interrupted', 'run_interrupted'],
      held: ['interrupted', 'run_blocked'], queued: ['done', ''], plain: ['interrupted', ''], other: ['done', ''],
    });
    expect([row(ids.marked!).attempt, argsOf(ids.marked!)]).toEqual([2, { __actor: ACTOR_ADMIN, saluto: 'ciao', __runKey: 'chiave', __restored: MARK }]);
    expect(argsOf(ids.cancelled!).__cancelRequested).toBe(true);
    expect(Object.fromEntries(['marked', 'cancelled'].map((k) => [k, (JSON.parse(holds(ids[k]!)[0]!.previous) as { cancelRequested: boolean }).cancelRequested]))).toEqual({ marked: false, cancelled: true });
    // Tre motivi diversi: indeterminata, blocco già accertato, interruzione ordinaria.
    for (const k of ['marked', 'broken']) expect(row(ids[k]!).error, k).toMatch(/non si può stabilire/);
    expect(row(ids.held!).error).toMatch(/^Sospesa dopo il ripristino/);
    expect(row(ids.plain!).error).toBe('Interrotta dal riavvio del server');
    for (const k of ['marked', 'cancelled', 'broken', 'simulated', 'held']) await refused(a, ids[k]!);
    // Un secondo riavvio non aggiunge nulla.
    const before = [runs(a), Object.values(ids).map((id) => holds(id))];
    await restart((d) => d.run('UPDATE automation_actions SET enabled = 1 WHERE id = ?', [a]));
    await quiet();
    expect([runs(a), Object.values(ids).map((id) => holds(id))]).toEqual(before);
  }, 40_000);

  it('la sospensione non si può scrivere: il server parte, l’esecuzione resta ferma e protetta, il resto riprende', async () => {
    const a = action([node('core.log', { message: 'x' })]);
    let [marked, plain] = ['', ''];
    await restart((d) => {
      d.run('UPDATE automation_actions SET enabled = 1 WHERE id = ?', [a]);
      marked = insert(d, a, { mark: MARK, status: 'running' });
      plain = insert(d, a, { status: 'running' });
      d.exec(NO_HOLDS);
    });
    await settled(a, 3);
    expect(runs(a).at(-1)).toMatchObject({ source: `retry:${plain}`, status: 'done' });
    expect([row(marked).status, holds(marked)]).toEqual(['interrupted', []]);
    expect(srv.logs.text).toContain('non registrata: resta ferma');
    await refused(a, marked);
  }, 30_000);

  it('la transazione di recupero si annulla: si ripete senza sospensioni, e nessuna contrassegnata riparte', async () => {
    const a = action([node('core.log', { message: 'x' })]);
    const [marked, plain] = [insert(db(), a, { mark: MARK, status: 'running' }), insert(db(), a, { status: 'running' })];
    const st = store();
    const fail = Object.assign(Object.create(Object.getPrototypeOf(st)) as AutomationStore, st, { transaction: (fn: () => unknown) => db().transaction(() => (fn(), (() => { throw new Error('COMMIT rifiutato'); })())) });
    const e = engine() as unknown as { store: AutomationStore; recoverRunning(): { id: string }[] };
    e.store = fail;
    try {
      expect(e.recoverRunning().map((r) => r.id)).toEqual([plain]);
    } finally {
      e.store = st;
    }
    expect([row(marked).status, holds(marked)]).toEqual(['interrupted', []]);
    await refused(a, marked);
  });
});

describe('debugger', () => {
  const debug = (a: string, replayOf: string, simulate: boolean) => srv.sf.modules.automation.debug.start(a, {}, { breakpoints: [], step: false, user: 'admin', simulate, replayOf }).runId;

  it('simulazione: i nodi con effetti restano simulati e non sospendono nulla; la simulazione resta contrassegnata', async () => {
    const a = action([say('prima'), ...FORBIDDEN.filter((t) => t !== 'core.script').map((t) => bad(t)), say('dopo')]);
    const from = insert(db(), a, { mark: MARK, status: 'done' });
    const id = debug(a, from, true);
    await closed(id);
    expect([row(id).status, calls, holds(id), argsOf(id).__restored]).toEqual(['done', ['prima', 'dopo'], [], MARK]);
    // «Esegui davvero» la riporta al motore, che la ferma.
    const real = await api('POST', `runs/${id}/run-real`, { confirm: true });
    expect(real.status).toBe(200);
    await closed(real.body.runId);
    expect([row(real.body.runId).status, holds(real.body.runId).length, calls]).toEqual(['interrupted', 1, ['prima', 'dopo', 'prima']]);
  });

  it('uno script gira davvero anche in simulazione, quindi si ferma: la sessione risulta non riuscita e non passa a effetti reali', async () => {
    const a = action([bad('core.script'), say('dopo')]);
    const id = debug(a, insert(db(), a, { mark: MARK, status: 'done' }), true);
    await closed(id);
    expect([row(id).status, calls, holds(id).map((h) => [h.reason, (JSON.parse(h.previous) as { mode: string }).mode])]).toEqual(['interrupted', [], [['run_blocked', 'simulated']]]);
    expect(srv.sf.modules.automation.debug.state(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(STOPPED) });
    await refused(a, id);
    calls = [];
    const plain = debug(a, insert(db(), a, { status: 'done' }), true);
    await closed(plain);
    expect([row(plain).status, calls]).toEqual(['done', ['core.script', 'dopo']]);
  });

  it('in simulazione decide se il gestore girerebbe: uno script che scrive variabili è simulato, un tipo sconosciuto senza effetti dichiarati si ferma', async () => {
    const a = action([node('core.script', { writeGlobals: 'x' }), say('dopo')]);
    const id = debug(a, insert(db(), a, { mark: MARK, status: 'done' }), true);
    await closed(id);
    expect([row(id).status, calls, holds(id)]).toEqual(['done', ['dopo'], []]);
    calls = [];
    const b = action([bad('test.sconosciuto'), say('dopo')]);
    const blocked = debug(b, insert(db(), b, { mark: MARK, status: 'done' }), true);
    await closed(blocked);
    expect([row(blocked).status, calls, holds(blocked).length]).toEqual(['interrupted', [], 1]);
  });

  it('sessione con effetti reali: stesso blocco delle altre', async () => {
    const a = action([say('prima'), bad()]);
    const id = debug(a, insert(db(), a, { mark: MARK, status: 'done' }), false);
    await closed(id);
    expect([row(id).status, calls, holds(id).length]).toEqual(['interrupted', ['prima'], 1]);
  });
});

describe('arresto improvviso (SIGKILL in un processo figlio)', () => {
  // Gestori veri: il lavoro ordinario è un contatore, l'effetto vietato un evento personalizzato. Entrambi restano nel database, quindi si
  // contano anche dopo la morte del processo. SIGKILL non equivale a un'interruzione dell'alimentazione.
  type Point = 'before hold' | 'after hold' | 'before retry' | 'after retry' | 'before child' | 'after child' | 'finish' | null;
  const children = new Set<ChildProcess>();
  let root = '';
  let script = '';
  const SOURCE = `
    import { writeSync } from 'node:fs';
    import { startServer } from ${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)};
    import { Database } from ${JSON.stringify(new URL('../src/core/db/database.ts', import.meta.url).href)};
    import { readRestoreMark } from ${JSON.stringify(new URL('../src/modules/automation/store.ts', import.meta.url).href)};
    process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
    const point = process.argv[3];
    const die = () => { writeSync(1, '#confine ' + point + '\\n'); process.kill(process.pid, 'SIGKILL'); for (;;); };
    let tries = 0;
    const run = Database.prototype.run;
    Database.prototype.run = function (sql, params) {
      const hold = sql.includes('INSERT INTO restore_holds');
      const child = sql.includes('INTO automation_runs') && params.some((x) => typeof x === 'string' && x.startsWith('event:'));
      const second = hold && ++tries === 2;
      // La prima scrittura della sospensione è rifiutata: conta la seconda, prima della chiusura.
      if (hold && tries === 1 && point?.endsWith('retry')) throw new Error('disco rifiutato');
      if ((hold && point === 'before hold') || (second && point === 'before retry') || (child && point === 'before child')) die();
      const r = run.call(this, sql, params);
      if ((hold && point === 'after hold') || (second && point === 'after retry') || (child && point === 'after child')) die();
      return r;
    };
    const srv = await startServer({ dataDir: process.argv[2] });
    const { engine } = srv.sf.modules.automation;
    if (point === 'finish') engine.store.finishRun = die;
    const ops = {
      // Una richiesta partita che non finisce più: vale solo nel processo che verrà ucciso.
      hang: () => void engine.handlers.set('quote.count', () => new Promise(() => {})),
      go: (action, mark) => engine.enqueue(action, { saluto: 'ciao' }, 'manual:admin', undefined, undefined, undefined, mark === undefined ? null : readRestoreMark({ __restored: mark })),
      all: (sql) => srv.sf.ctx.db.all(sql),
      replay: (id) => ['requeue', 'refuseHeld'].map((op) => { try { engine[op](id); return 'ok'; } catch (e) { return e.code; } }),
      close: () => srv.close(),
    };
    process.on('message', async ({ id, op, a }) => {
      let m;
      try { m = { id, ok: await ops[op](...a) }; } catch (e) { m = { id, error: String(e?.stack ?? e) }; }
      process.send(m, () => { if (op === 'close') process.exit(0); });
    });
    process.send({ ready: true });
  `;
  const launch = async (data: string, point: Point = null) => {
    const c = spawn(process.execPath, [script, data, String(point)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.add(c);
    let out = '';
    for (const x of [c.stdout!, c.stderr!]) x.on('data', (b) => (out += String(b)));
    const exit = new Promise<string | number | null>((r) => c.on('close', (code, sig) => (children.delete(c), r(sig ?? code))));
    const waiting = new Map<number, { ok(v: unknown): void; no(e: Error): void }>();
    let ready = false;
    let n = 0;
    c.on('message', (m: { ready?: boolean; id: number; ok?: unknown; error?: string }) => {
      if (m.ready) return void (ready = true);
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.no(new Error(m.error));
      else w?.ok(m.ok);
    });
    void exit.then((x) => waiting.forEach((w) => w.no(new Error(`Processo finito (${x})\n${out.slice(-1500)}`))));
    await waitUntil(() => {
      if (c.exitCode !== null || c.signalCode !== null) throw new Error(`Processo finito prima dell'avvio\n${out.slice(-3000)}`);
      return ready;
    }, 20_000);
    const ask = <T = unknown>(op: string, ...a: unknown[]) => new Promise<T>((ok, no) => {
      waiting.set(++n, { ok: ok as (v: unknown) => void, no });
      c.send({ id: n, op, a }, (e) => void (e && no(e)));
    });
    return {
      ask,
      /** Avvia l'esecuzione che porterà alla morte del processo: la risposta può non arrivare. */
      fatal: (a: string, mark: unknown) => void ask('go', a, mark).catch(() => undefined),
      kill: async () => {
        expect(c.exitCode ?? c.signalCode, out.slice(-1500)).toBeNull();
        c.kill('SIGKILL');
        expect(await exit).toBe('SIGKILL');
      },
      died: async () => {
        await waitUntil(() => c.exitCode !== null || c.signalCode !== null, 10_000).catch(() => { throw new Error(`Confine «${point}» non raggiunto\n${out.slice(-1500)}`); });
        expect(await exit, out.slice(-1500)).toBe('SIGKILL');
        expect(out).toContain(`#confine ${point}`);
      },
      close: async () => {
        await ask('close').catch(() => undefined);
        expect(await exit, out.slice(-1500)).toBe(0);
      },
    };
  };
  const count = () => node('counter.update', { name: 'lavoro', operation: 'add', value: '1' });
  const event = () => node('core.trigger_custom_event', { name: 'vietato', data: '{}' });
  const opened = <T>(data: string, fn: (d: Database) => T): T => {
    const d = new Database(join(data, 'streamforge.db'));
    try {
      return fn(d);
    } finally {
      d.close();
    }
  };
  const world = async (nodes: SubActionNode[], extra = '') => {
    const data = join(root, `m${++seq}`);
    mkdirSync(data);
    copyFileSync(join(root, 'modello.db'), join(data, 'streamforge.db'));
    const a = opened(data, (d) => {
      if (extra) d.exec(extra);
      return action(nodes, {}, new AutomationStore(d));
    });
    return { data, a };
  };
  const EFFECTS = "SELECT (SELECT COALESCE(SUM(value), 0) FROM automation_counters WHERE name = 'lavoro') AS lavoro, (SELECT COUNT(*) FROM events WHERE type = 'custom') AS vietati";
  const view = (d: Database, a: string) => {
    expect(d.all('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(d.all('PRAGMA foreign_key_check')).toEqual([]);
    return { ...d.get<{ lavoro: number; vietati: number }>(EFFECTS)!, runs: runs(a, d).map((r) => [r.status, holds(r.id, d).map((h) => h.reason).join()]) };
  };
  /** Copia dei file lasciati dal processo morto: gli originali, WAL compreso, li recupera StreamForge. */
  const frozen = (data: string, a: string) => {
    const copy = join(root, `c${++seq}`);
    mkdirSync(copy);
    for (const f of ['streamforge.db', 'streamforge.db-wal']) if (existsSync(join(data, f))) copyFileSync(join(data, f), join(copy, f));
    return opened(copy, (d) => view(d, a));
  };
  /** Riapre lo stesso database con un nuovo processo, gli lascia il tempo di ripetere, lo chiude e guarda. */
  const reopened = async (w: { data: string; a: string }, codes: unknown = ['restore_hold', 'restore_hold']) => {
    const c = await launch(w.data);
    await waitUntil(async () => (await c.ask<unknown[]>('all', "SELECT id FROM automation_runs WHERE status IN ('queued', 'running')")).length === 0, 8000);
    await new Promise((r) => setTimeout(r, 400));
    const [first] = await c.ask<{ id: string }[]>('all', `SELECT id FROM automation_runs WHERE action_id = '${w.a}' ORDER BY rowid LIMIT 1`);
    if (codes) expect(await c.ask('replay', first!.id)).toEqual(codes);
    await c.close();
    return opened(w.data, (d) => ({ ...view(d, w.a), mark: readRestoreMark(JSON.parse(runs(w.a, d)[0]!.args) as Record<string, unknown>)?.stored }));
  };

  beforeAll(async () => {
    root = tempDir('sf-restore-kill-');
    script = join(root, 'figlio.mjs');
    writeFileSync(script, SOURCE);
    const data = join(root, 'modello');
    const t = await startServer({ dataDir: data });
    prepare(t.sf.ctx.db);
    t.sf.ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await t.close();
    copyFileSync(join(data, 'streamforge.db'), join(root, 'modello.db'));
  }, 30_000);
  afterAll(async () => {
    for (const c of children) c.kill('SIGKILL');
    await waitUntil(() => children.size === 0, 5000);
    cleanup(root);
  });

  it('riconosciuto il blocco, prima di scriverlo: al riavvio è un’interruzione indeterminata, e non riparte', async () => {
    const w = await world([count(), event()]);
    const c = await launch(w.data, 'before hold');
    c.fatal(w.a, MARK);
    await c.died();
    expect(frozen(w.data, w.a)).toEqual({ lavoro: 1, vietati: 0, runs: [['running', '']] });
    expect(await reopened(w)).toEqual({ lavoro: 1, vietati: 0, runs: [['interrupted', 'run_interrupted']], mark: MARK });
  }, 60_000);

  it.each(['after hold', 'finish'] as const)('blocco registrato, riga non ancora chiusa (%s): il motivo resta quello', async (point) => {
    const w = await world([count(), event()]);
    const c = await launch(w.data, point);
    c.fatal(w.a, MARK);
    await c.died();
    expect(frozen(w.data, w.a)).toEqual({ lavoro: 1, vietati: 0, runs: [['running', 'run_blocked']] });
    expect(await reopened(w)).toEqual({ lavoro: 1, vietati: 0, runs: [['interrupted', 'run_blocked']], mark: MARK });
  }, 60_000);

  it.each([['before retry', '', 'run_interrupted'], ['after retry', 'run_blocked', 'run_blocked']] as const)('prima scrittura rifiutata, ucciso alla seconda (%s): nessuno stato intermedio la libera', async (point, left, end) => {
    const w = await world([count(), event()]);
    const c = await launch(w.data, point);
    c.fatal(w.a, MARK);
    await c.died();
    expect(frozen(w.data, w.a)).toEqual({ lavoro: 1, vietati: 0, runs: [['running', left]] });
    expect(await reopened(w)).toEqual({ lavoro: 1, vietati: 0, runs: [['interrupted', end]], mark: MARK });
  }, 60_000);

  it('durante l’arresto ordinato, tra la sospensione e la chiusura: resta un’interruzione, senza nuovi tentativi', async () => {
    const w = await world([count(), node('core.delay', { ms: 20_000 }), event()]);
    const c = await launch(w.data, 'finish');
    await c.ask('go', w.a, MARK);
    await waitUntil(async () => (await c.ask<{ lavoro: number }[]>('all', EFFECTS))[0]!.lavoro === 1, 5000);
    void c.ask('close').catch(() => undefined);
    await c.died();
    expect(frozen(w.data, w.a)).toEqual({ lavoro: 1, vietati: 0, runs: [['running', 'run_interrupted']] });
    expect(await reopened(w)).toEqual({ lavoro: 1, vietati: 0, runs: [['interrupted', 'run_interrupted']], mark: MARK });
  }, 60_000);

  it.each([
    ['before child', 'presente', MARK], ['after child', 'presente', MARK], ['before child', 'eliminata', { v: 1, ids: [], incomplete: true }], ['after child', 'eliminata', MARK],
  ] as const)('evento salvato, ucciso alla consegna (%s), riga d’origine %s: l’azione che ascolta nasce una volta sola, e contrassegnata', async (point, origin, mark) => {
    const w = await world([node('core.global_set', { name: 'ponte', value: '1' })]);
    const l = opened(w.data, (d) => {
      const to = new AutomationStore(d);
      const x = action([count(), event()], {}, to);
      to.saveTrigger({ id: `t${++seq}`, actionId: x, type: 'global_changed', enabled: true, criteria: { name: 'ponte' } } as never);
      return x;
    });
    const c = await launch(w.data, point);
    c.fatal(w.a, MARK);
    await c.died();
    expect(frozen(w.data, l)).toEqual({ lavoro: 0, vietati: 0, runs: point === 'after child' ? [['queued', '']] : [] });
    if (origin === 'eliminata') opened(w.data, (d) => d.run('DELETE FROM automation_runs WHERE action_id = ?', [w.a]));
    // La consegna interrotta si ripete dopo l'avvio: si aspetta l'azione, non solo che le code siano vuote.
    const again = await launch(w.data);
    await waitUntil(async () => (await again.ask<unknown[]>('all', `SELECT id FROM automation_runs WHERE action_id = '${l}' AND status NOT IN ('queued', 'running')`)).length === 1, 20_000);
    await again.close();
    const held = mark === MARK ? 'run_blocked' : '';
    expect(await reopened({ data: w.data, a: l })).toEqual({ lavoro: 1, vietati: 0, runs: [['interrupted', held]], mark });
  }, 90_000);

  it('mentre attende un ramo già partito', async () => {
    const w = await world([count(), node('logic.group', { concurrent: true }, { children: [node('quote.count', { into: 'x' }), event()] }), count()]);
    const c = await launch(w.data);
    await c.ask('hang');
    await c.ask('go', w.a, MARK);
    await waitUntil(async () => (await c.ask<unknown[]>('all', 'SELECT id FROM restore_holds')).length === 1, 5000);
    await c.kill();
    expect(frozen(w.data, w.a)).toEqual({ lavoro: 1, vietati: 0, runs: [['running', 'run_blocked']] });
    expect(await reopened(w)).toEqual({ lavoro: 1, vietati: 0, runs: [['interrupted', 'run_blocked']], mark: MARK });
  }, 60_000);

  it('in corso prima del nodo vietato: contrassegnata si ferma, senza contrassegno riprende e finisce', async () => {
    for (const mark of [MARK, undefined]) {
      const w = await world([count(), node('quote.count', { into: 'x' }), event()]);
      const c = await launch(w.data);
      await c.ask('hang');
      // Omesso, non `undefined`: nel messaggio diventerebbe `null`, che è un contrassegno malformato.
      await c.ask('go', w.a, ...(mark ? [mark] : []));
      await waitUntil(async () => (await c.ask<{ lavoro: number }[]>('all', EFFECTS))[0]!.lavoro === 1, 5000);
      await c.kill();
      expect(frozen(w.data, w.a)).toEqual({ lavoro: 1, vietati: 0, runs: [['running', '']] });
      if (mark) expect(await reopened(w)).toEqual({ lavoro: 1, vietati: 0, runs: [['interrupted', 'run_interrupted']], mark: MARK });
      else expect(await reopened(w, null)).toEqual({ lavoro: 2, vietati: 1, runs: [['interrupted', ''], ['done', '']], mark: undefined });
    }
  }, 90_000);

  it('sospensione rifiutata da SQLite, poi arresto; al riavvio è ancora rifiutata: ferma lo stesso', async () => {
    const w = await world([count(), event()], NO_HOLDS);
    const c = await launch(w.data, 'finish');
    c.fatal(w.a, MARK);
    await c.died();
    expect(frozen(w.data, w.a)).toEqual({ lavoro: 1, vietati: 0, runs: [['running', '']] });
    const still = { lavoro: 1, vietati: 0, runs: [['interrupted', '']], mark: MARK };
    expect(await reopened(w)).toEqual(still);
    // Il guasto passa: la riga, già interrotta, resta protetta dal proprio contrassegno.
    opened(w.data, heal);
    expect(await reopened(w)).toEqual(still);
  }, 90_000);
});
