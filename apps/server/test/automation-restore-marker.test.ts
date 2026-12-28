import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Database } from '../src/core/db/database.ts';
import { ulid } from '../src/core/ids.ts';
import { ACTOR_ADMIN, RunReplayError, type SubActionHandler } from '../src/modules/automation/engine.ts';
import { MAX_RESTORE_IDS, MAX_RESTORED_CHARS, type RestoreMark, readRestoreMark } from '../src/modules/automation/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4e.1 — il contrassegno di ripristino (`__restored`) accompagna un'esecuzione e ciò che ne deriva, e lo controlla solo il
// server. Qui si prova come si trasporta; che cosa impedisce è in `automation-restore-effects.test.ts`. Server, motore, bus, debugger e
// SQLite reali su file temporanei; dati sintetici. Nessun codice di produzione lo scrive ancora: le righe contrassegnate sono scritte a
// mano. `test.see` legge lo stato interno del motore.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = uuid(1);
const B = uuid(2);
const VALID = { v: 1, ids: [A, B] };
const INCOMPLETE = { v: 1, ids: [A], incomplete: true };
const UNKNOWN = { v: 2, restores: [A], nota: 'futuro' };
const OVERSIZED = { v: 1, ids: [], incomplete: true };
const read = (value: unknown) => readRestoreMark({ altro: 1, __restored: value });

describe('formato', () => {
  it('assente solo se manca la chiave, anche se l’oggetto ne eredita una', () => {
    expect(readRestoreMark({})).toBeNull();
    expect(readRestoreMark({ restored: VALID, __cancelRequested: true })).toBeNull();
    expect(readRestoreMark(Object.create({ __restored: VALID }) as Record<string, unknown>)).toBeNull();
  });

  it('valido: id distinti nell’ordine in cui sono stati aggiunti', () => {
    expect(read(VALID)).toEqual({ state: 'valid', ids: [A, B], stored: VALID });
    expect(read({ v: 1, ids: [B, A, B, B, A] })).toEqual({ state: 'valid', ids: [B, A], stored: { v: 1, ids: [B, A] } });
  });

  it('incompleto: resta dichiarato, anche senza alcun id noto', () => {
    expect(read(INCOMPLETE)).toEqual({ state: 'incomplete', ids: [A], stored: INCOMPLETE });
    expect(read(OVERSIZED)).toEqual({ state: 'incomplete', ids: [], stored: OVERSIZED });
  });

  it('limite: 16 id stanno tutti; oltre restano il primo e gli ultimi 15, e la perdita è dichiarata per sempre', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => uuid(i + 1));
    expect(MAX_RESTORE_IDS).toBe(16);
    expect(read({ v: 1, ids: ids(16) })).toMatchObject({ state: 'valid', ids: ids(16) });
    // I doppioni non contano per il limite.
    expect(read({ v: 1, ids: [...ids(16), ...ids(16)] })).toMatchObject({ state: 'valid', ids: ids(16) });
    for (const n of [17, 5000]) {
      const kept = [uuid(1), ...ids(n).slice(-15)];
      const mark = read({ v: 1, ids: ids(n) })!;
      expect(mark).toEqual({ state: 'incomplete', ids: kept, stored: { v: 1, ids: kept, incomplete: true } });
      expect(JSON.stringify(mark.stored).length).toBeLessThan(MAX_RESTORED_CHARS);
      expect(read(mark.stored)).toEqual(mark);
    }
  });

  const malformed: [string, unknown][] = [
    ['null', null], ['false', false], ['zero', 0], ['testo vuoto', ''], ['testo', A], ['lista vuota', []], ['lista di id', [A]], ['oggetto vuoto', {}],
    ['senza versione', { ids: [A] }], ['nessun id', { v: 1, ids: [] }], ['id mancanti', { v: 1 }], ['id non lista', { v: 1, ids: A }],
    ['id non testo', { v: 1, ids: [A, 7] }], ['id non UUID', { v: 1, ids: [A, 'altro'] }], ['UUID maiuscolo', { v: 1, ids: ['ABCDEF00-0000-4000-8000-000000000001'] }],
    ['incomplete falso', { v: 1, ids: [A], incomplete: false }], ['incomplete testo', { v: 1, ids: [A], incomplete: 'true' }], ['chiave in più', { v: 1, ids: [A], libero: true }],
  ];
  it.each(malformed)('malformato (%s): resta una restrizione e si conserva identico', (_name, value) => {
    expect(read(value)).toEqual({ state: 'malformed', ids: [], stored: value });
  });

  it('formato sconosciuto: distinto dal malformato e conservato identico', () => {
    for (const value of [UNKNOWN, { v: '1', ids: [A] }, { v: null, ids: [A] }, { v: 0 }]) expect(read(value)).toEqual({ state: 'unknown', ids: [], stored: value });
  });

  it('un valore non leggibile troppo lungo diventa un’incompletezza dichiarata, mai assenza; fino al limite resta identico', () => {
    const text = (n: number) => 'x'.repeat(n - 2);
    expect(read(text(MAX_RESTORED_CHARS))).toMatchObject({ state: 'malformed', stored: text(MAX_RESTORED_CHARS) });
    for (const value of [text(MAX_RESTORED_CHARS + 1), { v: 2, dati: text(5000) }, { v: 1, ids: [text(5000)] }]) expect(read(value)).toEqual({ state: 'incomplete', ids: [], stored: OVERSIZED });
  });
});

let srv: TestServer;
let s: Session;
let dir: string;
let seq = 0;
const engine = () => srv.sf.modules.automation.engine;
const db = () => srv.sf.ctx.db;

interface Seen { tag: string; runId: string; mark: RestoreMark | null; actor: string | null; eventId: string | null; args: Record<string, unknown> }
let seen: Seen[] = [];
let effects = 0;
const tags = (tag: string) => seen.filter((x) => x.tag === tag);
/** Le spie prendono il posto di tipi classificati: un tipo sconosciuto fermerebbe un'esecuzione contrassegnata (Step 4.6.2c.3.4e.2). */
const probe = () => {
  const spy = (type: string, h: SubActionHandler) => (engine() as unknown as { handlers: Map<string, SubActionHandler> }).handlers.set(type, h);
  spy('core.comment', (c, p) => {
    seen.push({ tag: String(p.tag), runId: c.runId, mark: c.idem.restored, actor: c.idem.actor, eventId: c.idem.eventId, args: Object.fromEntries(c.args) });
  });
  spy('chat.announce', () => void effects++);
  // Un gestore può scrivere negli argomenti senza passare da `core.set_argument`.
  spy('quote.count', (c) => {
    c.args.set('__restored', { v: 1, ids: [uuid(99)] });
    c.args.delete('__restored');
    c.args.set('__restored', null);
  });
};

const node = (type: string, params: Record<string, unknown> = {}, o: Record<string, unknown> = {}) => ({ id: `k${++seq}`, type, enabled: true, params, ...o });
const see = (tag: string) => node('core.comment', { tag });
const effect = () => node('chat.announce');
const fail = () => node('core.fail', { message: 'no' });
const api = <T = { runId: string; mode: string; error?: string }>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, path, body);
const action = async (subActions: unknown[], o: Record<string, unknown> = {}) => {
  const r = await api<{ id: string }>('POST', '/api/v1/automation/actions', { name: `contrassegno ${++seq}`, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
type Run = { id: string; status: string; source: string; args: string; error: string | null; attempt: number };
const row = (id: string) => db().get<Run>('SELECT id, status, source, args, error, attempt FROM automation_runs WHERE id = ?', [id])!;
const runs = (a: string) => db().all<Run>('SELECT id, status, source, args, error, attempt FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const argsOf = (id: string) => JSON.parse(row(id).args) as Record<string, unknown>;
const stored = (id: string) => argsOf(id).__restored;
const settled = async (a: string, n = 1) => {
  await waitUntil(() => runs(a).length === n && runs(a).every((x) => !['queued', 'running'].includes(x.status)), 5000);
  return runs(a);
};
/** Riga scritta come farà la finalizzazione: in coda, con il contrassegno. */
const insert = (d: Database, a: string, o: { mark?: unknown; status?: string; source?: string; args?: Record<string, unknown>; attempt?: number; at?: number } = {}): string => {
  const at = o.at ?? Date.now();
  const id = ulid(at);
  const status = o.status ?? 'queued';
  const live = status === 'queued' || status === 'running';
  d.run('INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    id, a, 'ripristinata', o.source?.startsWith('debug:') ? '__debug' : 'default', status, o.attempt ?? 1, o.source ?? 'manual:admin',
    JSON.stringify({ __actor: ACTOR_ADMIN, saluto: 'ciao', ...o.args, ...('mark' in o ? { __restored: o.mark } : {}) }), at, status === 'queued' ? null : at, live ? null : at,
  ]);
  return id;
};
const start = async (a: string, o: Parameters<typeof insert>[2] = {}, n = 1) => {
  const id = insert(db(), a, o);
  engine().pump();
  await settled(a, n);
  return id;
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
  probe();
}

beforeAll(async () => {
  dir = tempDir('sf-restore-marker-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  seen = [];
  effects = 0;
});
afterEach(() => {
  db().run('UPDATE automation_actions SET enabled = 0');
});

const STATES: [string, unknown, RestoreMark['state']][] = [
  ['valido', VALID, 'valid'],
  ['incompleto', INCOMPLETE, 'incomplete'],
  ['malformato', { v: 1, ids: 'rotto' }, 'malformed'],
  ['null', null, 'malformed'],
  ['sconosciuto', UNKNOWN, 'unknown'],
];

describe('riga e motore', () => {
  it.each(STATES)('%s: il motore lo legge a parte, gli argomenti non lo contengono e la riga conclusa lo conserva', async (_name, mark, state) => {
    const a = await action([see('x'), node('core.set_argument', { name: 'letto', value: '[%__restored%]' }), effect()]);
    const id = await start(a, { mark });
    expect(row(id)).toMatchObject({ status: 'done', error: null });
    expect(tags('x')[0]!.mark).toMatchObject({ state, stored: mark });
    expect(Object.keys(tags('x')[0]!.args)).not.toContain('__restored');
    // Per una sostituzione è una variabile inesistente.
    expect(argsOf(id).letto).toBe('[%__restored%]');
    expect(stored(id)).toEqual(mark);
    // Il lavoro ordinario resta permesso.
    expect(effects).toBe(1);
  });

  it('senza contrassegno non cambia nulla: nessuna chiave nuova nella riga', async () => {
    const a = await action([see('x'), effect()]);
    const r = await api('POST', `/api/v1/automation/actions/${a}/run`, { args: { saluto: 'ciao' } });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const [done] = await settled(a);
    expect(tags('x')[0]!.mark).toBeNull();
    expect(Object.keys(argsOf(done!.id))).not.toContain('__restored');
    expect(effects).toBe(1);
  });

  it('resta nella riga anche quando l’esecuzione fallisce, viene annullata in coda o l’azione non esiste più', async () => {
    const a = await action([fail()]);
    const failed = await start(a, { mark: VALID });
    expect([row(failed).status, stored(failed)]).toEqual(['failed', VALID]);
    const queued = insert(db(), a, { mark: VALID });
    expect(engine().cancel(queued)).toBe(true);
    expect([row(queued).status, stored(queued)]).toEqual(['cancelled', VALID]);
    const orphan = insert(db(), 'inesistente', { mark: VALID });
    engine().pump();
    await settled('inesistente');
    expect([row(orphan).status, stored(orphan)]).toEqual(['failed', VALID]);
  });

  it('resta insieme alla richiesta di annullamento di un’esecuzione in corso', async () => {
    const a = await action([see('x'), node('core.delay', { ms: 5000 })]);
    const id = insert(db(), a, { mark: VALID });
    engine().pump();
    await waitUntil(() => tags('x').length === 1, 5000);
    expect(engine().cancel(id)).toBe(true);
    expect(stored(id)).toEqual(VALID);
    await settled(a);
    expect(row(id).status).toBe('cancelled');
    expect(argsOf(id)).toMatchObject({ __restored: VALID, __cancelRequested: true });
  });
});

describe('autorità', () => {
  const FORGED = JSON.stringify({ v: 1, ids: [uuid(99)] });
  /** Uno script fermerebbe un'esecuzione contrassegnata: lì il confine è il blocco. */
  const forge = (script: boolean) => [
    node('core.set_argument', { name: '__restored', value: FORGED }),
    node('quote.count'),
    ...(script ? [node('logic.try', {}, { children: [node('core.script', { code: 'args.__restored = null; vars.x = 1;' })] })] : []),
  ];

  it.each([['con', { mark: VALID }], ['senza', {}]] as const)('nodi e script non lo creano, cambiano o tolgono: esecuzione %s contrassegno', async (_name, o) => {
    const child = await action([see('figlia')]);
    const a = await action([...forge(!('mark' in o)), see('x'), node('core.run_action', { actionId: child, wait: false })]);
    const id = await start(a, o);
    const [kid] = await settled(child);
    const mark = 'mark' in o ? VALID : undefined;
    expect(row(id).status).toBe('done');
    for (const x of [tags('x')[0]!, tags('figlia')[0]!]) {
      expect(x.mark?.stored).toEqual(mark);
      expect(Object.keys(x.args)).not.toContain('__restored');
    }
    for (const x of [id, kid!.id]) {
      expect(stored(x)).toEqual(mark);
      expect('__restored' in argsOf(x)).toBe(mark !== undefined);
    }
  });

  it('una macro non lo riceve come ingresso né lo restituisce come uscita', async () => {
    const macro = await action([see('macro'), node('quote.count')], { kind: 'macro', inputs: [{ name: '__restored' }], outputs: ['__restored'] });
    const a = await action([node('core.call_macro', { macroId: macro, inputs: JSON.stringify({ __restored: 'finto', libero: 'sì' }) }), see('x')]);
    const id = await start(a);
    expect([tags('macro')[0]!.mark, tags('x')[0]!.mark, '__restored' in argsOf(id)]).toEqual([null, null, false]);
  });

  it('avvio dall’API, debugger, chiamata interna ed evento non lo introducono', async () => {
    const a = await action([see('x')], { triggers: [{ type: 'event.follow', criteria: {} }] });
    await api('POST', `/api/v1/automation/actions/${a}/run`, { args: { __restored: 'finto' } });
    await api('POST', `/api/v1/automation/actions/${a}/debug`, { args: { __restored: 'finto' }, simulate: true });
    engine().enqueue(a, { __restored: VALID, saluto: 'ciao' }, 'api:prova');
    // `eventArgs` porta tra gli argomenti i campi semplici dell'evento, qualunque nome abbiano.
    engine().handleEvent({ id: ulid(), type: 'follow', platform: 'twitch', occurredAt: new Date().toISOString(), test: false, user: null, message: null, amount: null, data: { __restored: 'finto' } } as never);
    await waitUntil(() => runs(a).length === 4 && runs(a).every((x) => !['queued', 'running'].includes(x.status)), 5000);
    for (const r of runs(a)) expect(Object.keys(JSON.parse(r.args) as object), r.source).not.toContain('__restored');
    expect(runs(a).map((r) => r.source.split(':')[0]).sort()).toEqual(['api', 'debug', 'event', 'manual']);
    expect(seen.map((x) => x.mark)).toEqual([null, null, null, null]);
  });
});

describe('propagazione', () => {
  it('nuovi tentativi: ogni tentativo lo conserva', async () => {
    const a = await action([see('x'), fail()], { maxAttempts: 3 });
    const id = await start(a, { mark: VALID }, 3);
    const all = runs(a);
    expect(all.map((x) => [x.source.split(':')[0], x.attempt, stored(x.id)])).toEqual([['manual', 1, VALID], ['retry', 2, VALID], ['retry', 3, VALID]]);
    expect(all[1]!.source).toBe(`retry:${id}`);
    expect(tags('x').map((x) => x.mark?.stored)).toEqual([VALID, VALID, VALID]);
  });

  it.each(STATES)('Riesegui più volte (%s): nessuna perdita, anche se gli intermedi non sono più nella cronologia', async (_name, mark, state) => {
    const a = await action([see('x')]);
    let last = await start(a, { mark });
    for (let i = 0; i < 3; i++) {
      const r = await api('POST', `/api/v1/automation/runs/${last}/requeue`);
      expect([r.status, r.body.mode]).toEqual([200, 'real']);
      await settled(a, 2);
      expect(stored(r.body.runId)).toEqual(mark);
      expect(tags('x').at(-1)).toMatchObject({ runId: r.body.runId, actor: null, mark: { state, stored: mark } });
      db().run('DELETE FROM automation_runs WHERE id = ?', [last]);
      last = r.body.runId;
    }
  });

  it('una perdita di id dichiarata resta tale nelle copie successive', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => uuid(i + 1));
    const kept = { v: 1, ids: [ids[0], ...ids.slice(-15)], incomplete: true };
    const a = await action([see('x')]);
    let last = await start(a, { mark: { v: 1, ids } });
    for (let n = 2; n <= 4; n++) {
      expect(stored(last)).toEqual(kept);
      last = (await api('POST', `/api/v1/automation/runs/${last}/requeue`)).body.runId;
      await settled(a, n);
    }
    expect(stored(last)).toEqual(kept);
  });

  it('azioni accodate, anche in catena; un’azione avviata senza relazione non eredita nulla', async () => {
    const leaf = await action([see('foglia')]);
    const mid = await action([node('core.run_action', { actionId: leaf, wait: false })]);
    const a = await action([node('core.run_action', { actionId: mid, wait: false })]);
    const id = await start(a, { mark: VALID });
    const [m] = await settled(mid);
    const [l] = await settled(leaf);
    expect([m!.source, l!.source]).toEqual([`action:${id}`, `action:${m!.id}`]);
    expect([stored(m!.id), stored(l!.id), tags('foglia')[0]!.mark?.stored]).toEqual([VALID, VALID, VALID]);
    engine().enqueue(leaf, { saluto: 'ciao' }, 'manual:admin');
    const other = (await settled(leaf, 2))[1]!;
    expect(['__restored' in argsOf(other.id), tags('foglia')[1]!.mark]).toEqual([false, null]);
  });

  it('macro, azione in linea, «Prova», ciclo e gruppo parallelo vedono lo stesso contrassegno', async () => {
    const leaf = await action([see('accodata')]);
    const spawn = () => node('core.run_action', { actionId: leaf, wait: false });
    const macro = await action([see('macro'), spawn()], { kind: 'macro' });
    const inline = await action([see('in linea'), node('core.call_macro', { macroId: macro })]);
    const parallel = await action([see('ramo 1'), see('ramo 2'), node('core.call_macro', { macroId: macro })], { concurrent: true });
    const a = await action([
      node('core.call_macro', { macroId: macro }),
      node('core.run_action', { actionId: inline, wait: true }),
      node('logic.try', {}, { children: [fail()], elseChildren: [see('errore')] }),
      node('logic.repeat', { count: 2 }, { children: [see('ciclo')] }),
      node('core.run_action', { actionId: parallel, wait: true }),
      see('fine'),
    ]);
    const id = await start(a, { mark: INCOMPLETE });
    expect(row(id)).toMatchObject({ status: 'done', error: null });
    expect([...new Set(seen.map((x) => x.tag))]).toEqual(expect.arrayContaining(['macro', 'in linea', 'errore', 'ciclo', 'ramo 1', 'ramo 2', 'fine']));
    await settled(leaf, 3);
    expect(tags('ciclo')).toHaveLength(2);
    for (const x of seen) expect(x.mark, x.tag).toEqual({ state: 'incomplete', ids: [A], stored: INCOMPLETE });
    expect(runs(leaf).map((x) => stored(x.id))).toEqual([INCOMPLETE, INCOMPLETE, INCOMPLETE]);
  });

  it.each(STATES)('un evento prodotto da un’esecuzione contrassegnata (%s) lo trasferisce a ciò che avvia, dalla riga e mai dal contenuto', async (name, mark, state) => {
    const listener = await action([see('ascolta')], { triggers: [{ type: 'global_changed', criteria: { name: 'prova' } }] });
    const a = await action([node('core.global_set', { name: 'prova', value: `{"__restored":"finto ${name}"}` })]);
    const id = await start(a, { mark });
    expect(stored(id)).toEqual(mark);
    const [child] = await settled(listener);
    expect([stored(child!.id), tags('ascolta')[0]!.mark]).toMatchObject([mark, { state, stored: mark }]);
  });

  it('un evento indipendente, o prodotto da un’esecuzione senza contrassegno, non lo riceve nemmeno se il contenuto lo dichiara', async () => {
    const listener = await action([see('ascolta')], { triggers: [{ type: 'global_changed', criteria: { name: 'libera' } }] });
    const marked = await start(await action([see('altro')]), { mark: VALID });
    const plain = await start(await action([node('core.global_set', { name: 'libera', value: '1' })]), {});
    srv.sf.modules.automation.engine.publish({ platform: 'system', type: 'global_changed', data: { name: 'libera', __restored: VALID, __origin: { kind: 'streamforge', source: 'action', runId: marked, chain: 0, root: 'x' } } });
    const children = await settled(listener, 2);
    expect([stored(marked), '__restored' in argsOf(plain)]).toEqual([VALID, false]);
    expect(children.map((c) => '__restored' in argsOf(c.id))).toEqual([false, false]);
    expect(tags('ascolta').map((x) => x.mark)).toEqual([null, null]);
  });
});

describe('debugger e modalità', () => {
  const STARTED = 'automation.debug_started';
  const simulated = (mark: unknown, a: string) => insert(db(), a, { mark, status: 'done', source: 'debug:admin', args: { __executionMode: 'simulated' } });

  it.each(STATES)('simulazione ripetuta e poi eseguita davvero (%s): il contrassegno passa dalla riga, la modalità resta quella', async (_name, mark) => {
    const a = await action([see('x'), effect()]);
    const first = simulated(mark, a);
    const again = await api('POST', `/api/v1/automation/runs/${first}/requeue`, { mode: 'simulated' });
    expect([again.status, again.body.mode]).toEqual([200, 'simulated']);
    // Già nella riga alla creazione, non solo alla fine.
    expect(stored(again.body.runId)).toEqual(mark);
    await settled(a, 2);
    expect(argsOf(again.body.runId)).toMatchObject({ __restored: mark, __executionMode: 'simulated' });
    expect([effects, tags('x').map((x) => x.mark?.stored)]).toEqual([0, [mark]]);
    const audit = db().all<{ action: string; details: string }>('SELECT action, details FROM audit_log WHERE target = ?', [again.body.runId]);
    expect(audit.map((x) => [x.action, JSON.parse(x.details)])).toEqual([[STARTED, { actionId: a, replayOf: first, originalMode: 'simulated' }]]);

    const real = await api('POST', `/api/v1/automation/runs/${again.body.runId}/run-real`, { confirm: true });
    expect([real.status, real.body.mode]).toEqual([200, 'real']);
    await settled(a, 3);
    expect([effects, stored(real.body.runId), row(real.body.runId).source]).toEqual([1, mark, `run_real:${again.body.runId}`]);
    expect('__executionMode' in argsOf(real.body.runId)).toBe(false);
    expect(tags('x').at(-1)).toMatchObject({ runId: real.body.runId, actor: null, mark: { stored: mark } });
  });

  it('modalità sconosciuta: serve ancora una scelta esplicita, e la scelta conserva il contrassegno', async () => {
    const a = await action([see('x')]);
    const id = insert(db(), a, { mark: VALID, status: 'done', source: 'debug:admin' });
    expect((await api('POST', `/api/v1/automation/runs/${id}/requeue`)).body.error).toBe('unknown_mode');
    const sim = await api('POST', `/api/v1/automation/runs/${id}/requeue`, { mode: 'simulated' });
    await settled(a, 2);
    expect([sim.body.mode, stored(sim.body.runId)]).toEqual(['simulated', VALID]);
  });

  it('l’evento di avvio e l’identità restano quelli dell’esecuzione originale', async () => {
    const a = await action([see('x')]);
    const ref = { eventId: ulid(), runId: 'prima' };
    const id = await start(a, { mark: VALID, source: `event:${ref.eventId}:t`, args: { __actor: 'twitch:anna', __runKey: 'prima', __eventRef: ref } });
    const r = await api('POST', `/api/v1/automation/runs/${id}/requeue`);
    await settled(a, 2);
    expect(argsOf(r.body.runId)).toMatchObject({ __restored: VALID, __actor: 'twitch:anna', __eventRef: ref });
    expect(tags('x').map((x) => [x.actor, x.eventId])).toEqual([['twitch:anna', ref.eventId], ['twitch:anna', ref.eventId]]);
  });

  it('se l’esecuzione da ripetere non c’è più la sessione non nasce, invece di nascere senza contrassegno', async () => {
    const a = await action([see('x')]);
    const opts = { breakpoints: [], step: false, user: 'admin', simulate: true };
    expect(() => srv.sf.modules.automation.debug.start(a, {}, { ...opts, replayOf: 'sparita' })).toThrow('Esecuzione da ripetere non trovata');
    expect(runs(a)).toHaveLength(0);
  });
});

describe('interfacce pubbliche', () => {
  it('non compare nemmeno se è l’unica chiave riservata della riga, come in un avvio storico', async () => {
    const id = insert(db(), await action([see('x')]), { mark: VALID, status: 'done', args: { __actor: undefined } });
    expect(argsOf(id)).toEqual({ saluto: 'ciao', __restored: VALID });
    expect((await api<{ args: unknown }>('GET', `/api/v1/automation/runs/${id}`)).body.args).toEqual({ saluto: 'ciao' });
  });

  it('non compare in API, elenco, stato del debugger e WebSocket', async () => {
    const got: string[] = [];
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const w = new WebSocket(`${srv.wsBase}/ws/admin`, { headers: { cookie: s.cookie, origin: srv.base } });
      w.on('message', (d) => got.push(String(d)));
      w.once('open', () => resolve(w));
      w.once('error', reject);
    });
    try {
      const a = await action([see('x')]);
      const id = await start(a, { mark: VALID });
      // Una sessione ferma prima del primo nodo pubblica i propri argomenti.
      const st = srv.sf.modules.automation.debug.start(a, { saluto: 'ciao' }, { breakpoints: [], step: true, user: 'admin', simulate: true, replayOf: id });
      await waitUntil(() => srv.sf.modules.automation.debug.state(st.runId).status === 'paused', 5000);
      expect(stored(st.runId)).toEqual(VALID);
      const bodies = async () => Promise.all([`runs/${id}`, `runs/${st.runId}`, `runs?limit=500&actionId=${a}`, 'debug', `debug/${st.runId}`].map(async (p) => JSON.stringify((await api('GET', `/api/v1/automation/${p}`)).body)));
      const paused = await bodies();
      expect((await api('POST', `/api/v1/automation/debug/${st.runId}`, { command: 'continue' })).status).toBe(200);
      await settled(a, 2);
      await waitUntil(() => got.some((x) => x.includes('automation_debug') && x.includes('"done"')) && got.some((x) => x.includes('action_run') && x.includes(id)), 5000);
      for (const text of [...paused, ...(await bodies()), ...got]) {
        expect(text).not.toContain('__restored');
        expect(text).not.toContain(A);
      }
      expect(paused[0]).toContain('"saluto":"ciao"');
    } finally {
      ws.close();
    }
  });
});

describe('riavvio', () => {
  it('in coda: riprende con il contrassegno; trovata in corso: resta ferma (E4-9); le righe storiche riprendono e restano senza', async () => {
    const a = await action([node('core.log', { message: 'x' })], { maxAttempts: 2 });
    const ids: Record<string, string> = {};
    await restart((d) => {
      d.run('UPDATE automation_actions SET enabled = 1 WHERE id = ?', [a]);
      ids.queued = insert(d, a, { mark: VALID });
      ids.running = insert(d, a, { mark: UNKNOWN, status: 'running' });
      ids.plain = insert(d, a);
      ids.plainRunning = insert(d, a, { status: 'running' });
    });
    const all = await settled(a, 5);
    const by = (source: string) => all.find((x) => x.source === source)!;
    expect([row(ids.queued!).status, stored(ids.queued!)]).toEqual(['done', VALID]);
    expect([row(ids.running!).status, stored(ids.running!)]).toEqual(['interrupted', UNKNOWN]);
    expect(by(`retry:${ids.running}`)).toBeUndefined();
    for (const id of [ids.plain!, ids.plainRunning!, by(`retry:${ids.plainRunning}`).id]) expect('__restored' in argsOf(id)).toBe(false);
  }, 30_000);
});

describe('sospensioni complete', () => {
  it('restano distinte: una sospesa contrassegnata non si ripete, simula né esegue; una solo contrassegnata sì', async () => {
    const a = await action([see('x')]);
    const held = await start(a, { mark: VALID });
    const restore = uuid(50);
    db().run('INSERT INTO restore_finalizations VALUES (?, 3, ?, ?, ?, 0, 0)', [restore, restore, 'x', 'x']);
    db().run("INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at) VALUES ('hm', ?, 'run', ?, 'prova', '{}', 'x')", [restore, held]);
    for (const [path, body] of [['requeue', undefined], ['requeue', { mode: 'simulated' }], ['run-real', { confirm: true }]] as const) {
      const r = await api('POST', `/api/v1/automation/runs/${held}/${path}`, body);
      expect([r.status, r.body.error]).toEqual([409, 'restore_hold']);
    }
    expect(() => engine().requeue(held)).toThrow(RunReplayError);
    expect(runs(a)).toHaveLength(1);
    expect(stored(held)).toEqual(VALID);
    // Il solo contrassegno non crea sospensioni.
    const free = await start(a, { mark: VALID }, 2);
    expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM restore_holds WHERE ref = ?", [free])!.n).toBe(0);
    expect((await api('POST', `/api/v1/automation/runs/${free}/requeue`)).status).toBe(200);
    await settled(a, 3);
  });
});
