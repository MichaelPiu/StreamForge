import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionRunDto, ExecutionMode, StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { ulid } from '../src/core/ids.ts';
import { ACTOR_ADMIN, ACTOR_UNVERIFIED, RunReplayError } from '../src/modules/automation/engine.ts';
import type { EventProvenance } from '../src/modules/automation/provenance.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.1d.3b — una simulazione resta una simulazione. Server, motore Automation, audit e SQLite reali su file temporanei, dati
// sintetici. Le righe «storiche» sono scritte a mano nella forma della 0.3.0 (nessuna modalità negli argomenti). Le integrazioni
// sono una spia: nessuna richiesta esce.

let srv: TestServer;
let s: Session;
let dir: string;
const engine = () => srv.sf.modules.automation.engine;
const store = () => engine().store;
const db = () => srv.sf.ctx.db;

interface Seen { tag: string; runId: string; actor: string | null; runKey: string; eventId: string | null; chain: number; root: string; prov: EventProvenance; args: Record<string, unknown> }
let seen: Seen[] = [];
const byTag = (tag: string) => seen.filter((x) => x.tag === tag);
/** `test.effect` è un effetto esterno: se il suo gestore viene chiamato, l'esecuzione è reale. */
const effects = () => byTag('effetto').length;
const probe = () => {
  for (const [type, effect] of [['test.see', 'none'], ['test.effect', 'external']] as const)
    engine().register(type, (c, p) => {
      seen.push({ tag: String(p.tag), runId: c.runId, actor: c.idem.actor, runKey: c.idem.runKey, eventId: c.idem.eventId, chain: c.idem.chain, root: c.idem.chainRoot, prov: engine().provenance(c), args: Object.fromEntries(c.args) });
    }, { category: 'Prova', label: type, params: [{ key: 'tag', label: 'Tag', kind: 'text' }], effect });
};

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, o: Record<string, unknown> = {}) => ({ id: `m${++seq}`, type, enabled: true, params, ...o });
const see = (tag: string) => node('test.see', { tag });
const effect = () => node('test.effect', { tag: 'effetto' });
const set = (name: string, value: string) => node('core.set_argument', { name, value });
const api = <T = { runId: string; mode: ExecutionMode; error?: string }>(method: string, path: string, body?: unknown, as: Session = s) => call<T>(srv.base, as, method, path, body);
const requeue = (id: string, body?: unknown, as?: Session) => api('POST', `/api/v1/automation/runs/${id}/requeue`, body, as);
const runReal = (id: string, body: unknown = { confirm: true }, as?: Session) => api('POST', `/api/v1/automation/runs/${id}/run-real`, body, as);
const action = async (subActions: unknown[], o: Record<string, unknown> = {}) => {
  const r = await api<{ id: string }>('POST', '/api/v1/automation/actions', { name: `modo ${++seq}`, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
type Run = { id: string; status: string; source: string; args: string; error: string | null; queue_id: string; started_at: number | null };
const runs = (a: string) => db().all<Run>('SELECT id, status, source, args, error, queue_id, started_at FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const row = (id: string) => db().get<Run>('SELECT id, status, source, args, error, queue_id, started_at FROM automation_runs WHERE id = ?', [id])!;
const settled = async (a: string, n = 1) => {
  await waitUntil(() => runs(a).length === n && runs(a).every((x) => x.status !== 'queued' && x.status !== 'running'), 5000);
  return runs(a);
};
const argsOf = (id: string) => JSON.parse(row(id).args) as Record<string, unknown>;
const dto = async (id: string) => (await api<ActionRunDto>('GET', `/api/v1/automation/runs/${id}`)).body;
const modes = async (id: string) => {
  const listed = (await api<ActionRunDto[]>('GET', '/api/v1/automation/runs?limit=500')).body.find((r) => r.id === id)!;
  const one = await dto(id);
  expect(listed.mode).toBe(one.mode);
  return one.mode;
};
const debug = async (a: string, simulate: boolean, args: Record<string, unknown> = {}): Promise<string> => {
  const n = runs(a).length + 1;
  const r = await api('POST', `/api/v1/automation/actions/${a}/debug`, { args, simulate });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  await settled(a, n);
  return r.body.runId;
};
type Audit = { action: string; actor_id: string | null; actor_type: string; details: string | null };
const audits = (target: string) => db().all<Audit>('SELECT action, actor_id, actor_type, details FROM audit_log WHERE target = ? ORDER BY id', [target]);
const userId = (name: string) => db().get<{ id: string }>('SELECT id FROM users WHERE username = ?', [name])!.id;

const STARTED = 'automation.debug_started';
const STARTED_REAL = 'automation.debug_started_real_effects';
/** Riga come la scrivevano le versioni precedenti: nessuna modalità negli argomenti. */
const legacy = (d: Database, actionId: string, o: { source: string; status?: string; args?: Record<string, unknown>; trace?: unknown[]; at?: number; id?: string; started?: boolean; attempt?: number; queue?: string }): string => {
  const at = o.at ?? Date.now() - 60_000;
  const id = o.id ?? ulid(at);
  const status = o.status ?? 'done';
  const started = o.started ?? status !== 'queued';
  d.run('INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at, started_at, finished_at, trace) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    id, actionId, 'storica', o.queue ?? (o.source.startsWith('debug:') ? '__debug' : 'default'), status, o.attempt ?? 1, o.source, JSON.stringify(o.args ?? { saluto: 'ciao' }), at, started ? at : null, ['queued', 'running'].includes(status) ? null : at, o.trace ? JSON.stringify(o.trace) : null,
  ]);
  return id;
};
const auditRow = (d: Database, target: string, act: string, at = Date.now() - 60_000, type = 'user') => d.run('INSERT INTO audit_log (id, at, actor_type, actor_id, action, target) VALUES (?, ?, ?, NULL, ?, ?)', [ulid(), new Date(at).toISOString(), type, act, target]);
const SIMULATED_TRACE = [['n1', 'core.log', 0, 1, 'ok', 0], ['n2', 'test.effect', 1, 0, 'simulated', 0]];
const OK_TRACE = [['n1', 'core.log', 0, 1, 'ok', 0]];

/** Ferma il server, lascia modificare il database com'era prima dell'aggiornamento e lo riavvia. */
async function restart(edit: (d: Database) => void = () => {}): Promise<void> {
  await srv.close();
  const d = new Database(join(dir, 'streamforge.db'));
  edit(d);
  d.close();
  seen = [];
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}

beforeAll(async () => {
  dir = tempDir('sf-mode-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  for (const m of ['community', 'effects', 'soundboard']) d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', [m, '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
  expect((await api('PUT', '/api/v1/community/settings', { earning: { enabled: false }, games: { enabled: false } })).status).toBe(200);
  expect((await api('PUT', '/api/v1/automation/commands/modouse', { name: 'modouse', aliases: ['!modouse'], mode: 'start', userCooldownSec: 0, roles: [], cost: 0, enabled: true })).status).toBe(200);
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  db().run('UPDATE automation_actions SET enabled = 0');
  seen = [];
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Modalità autorevole', () => {
  it('è nella riga dalla creazione, mentre la sessione è in pausa, e l’API la espone solo come `mode`', async () => {
    const a = await action([see('x')]);
    for (const simulate of [true, false]) {
      const st = (await api('POST', `/api/v1/automation/actions/${a}/debug`, { simulate, step: true })).body.runId;
      await waitUntil(() => srv.sf.modules.automation.debug.state(st).status === 'paused', 5000);
      const mode = simulate ? 'simulated' : 'real';
      expect(row(st).status).toBe('running');
      expect(argsOf(st).__executionMode).toBe(mode);
      expect(await modes(st)).toBe(mode);
      expect((await dto(st)).args).not.toHaveProperty('__executionMode');
      expect((await runReal(st)).body.error).toBe(simulate ? 'run_not_finished' : 'already_real');
      await api('POST', `/api/v1/automation/debug/${st}`, { command: 'stop' });
      await waitUntil(() => row(st).status === 'cancelled', 5000);
      expect(await modes(st)).toBe(mode);
      expect((await dto(st)).args).not.toHaveProperty('__executionMode');
    }
  });

  it('resta dopo conclusione ed errore, e nessun argomento, variabile o nodo la cambia', async () => {
    const forge = [set('__executionMode', 'real'), set('mode', 'real'), set('simulate', 'false')];
    for (const [i, nodes] of [[...forge, effect(), see('x')], [...forge, effect(), see('x'), node('core.fail', { message: 'no' })]].entries()) {
      const a = await action(nodes);
      const id = await debug(a, true, { __executionMode: 'real', mode: 'real' });
      expect(row(id).status).toBe(i ? 'failed' : 'done');
      expect(argsOf(id)).toMatchObject({ __executionMode: 'simulated', mode: 'real', simulate: false });
      expect(await modes(id)).toBe('simulated');
    }
    expect([byTag('x').length, effects()]).toEqual([2, 0]);
  });

  it('un’esecuzione normale è reale, senza metadato in riga anche se un’automazione prova a scriverlo', async () => {
    const child = await action([see('figlia')]);
    const a = await action([set('__executionMode', 'simulated'), effect(), node('core.run_action', { actionId: child, wait: false })]);
    engine().enqueue(a, {}, 'manual:admin');
    for (const [r] of [await settled(a), await settled(child)]) {
      expect(argsOf(r!.id)).not.toHaveProperty('__executionMode');
      expect(await modes(r!.id)).toBe('real');
    }
    expect(effects()).toBe(1);
  });

  it('una sessione interrotta dal riavvio resta simulata e non riprende; da lì si può solo simulare o scegliere gli effetti reali', async () => {
    const a = await action([effect()], { maxAttempts: 3 });
    let id = '';
    await restart((d) => {
      id = legacy(d, a, { source: 'debug:admin', status: 'running', args: { __executionMode: 'simulated' } });
    });
    expect(row(id)).toMatchObject({ status: 'interrupted' });
    expect(runs(a)).toHaveLength(1);
    expect(await modes(id)).toBe('simulated');
    expect((await requeue(id)).body.mode).toBe('simulated');
    await settled(a, 2);
    expect(effects()).toBe(0);
  });
});

describe('Riesegui', () => {
  it('ripete una simulazione più volte come simulazione: mai nelle code, nessun effetto, audit con l’originale', async () => {
    const a = await action([effect(), see('x')], { maxAttempts: 3 });
    let last = await debug(a, true, { saluto: 'ciao' });
    for (const [i, body] of [undefined, { mode: 'simulated' }, {}].entries()) {
      const r = await requeue(last, body);
      expect([r.status, r.body.mode], JSON.stringify(r.body)).toEqual([200, 'simulated']);
      await settled(a, i + 2);
      expect(row(r.body.runId)).toMatchObject({ source: 'debug:admin', queue_id: '__debug', status: 'done' });
      expect(await modes(r.body.runId)).toBe('simulated');
      expect(audits(r.body.runId).map((x) => [x.action, x.actor_id, JSON.parse(x.details!)])).toEqual([[STARTED, userId('admin'), { actionId: a, replayOf: last, originalMode: 'simulated' }]]);
      last = r.body.runId;
    }
    expect(effects()).toBe(0);
    expect(byTag('x').map((x) => x.args.saluto)).toEqual(['ciao', 'ciao', 'ciao', 'ciao']);
    expect(new Set(byTag('x').map((x) => x.runKey)).size).toBe(4);
  });

  it('una simulazione fallita non viene ritentata nemmeno quando si ripete', async () => {
    const a = await action([effect(), node('core.fail', { message: 'no' })], { maxAttempts: 3 });
    const id = await debug(a, true);
    await requeue(id);
    const all = await settled(a, 2);
    await new Promise((r) => setTimeout(r, 400));
    expect(runs(a)).toHaveLength(2);
    expect([all.every((x) => x.status === 'failed'), effects()]).toEqual([true, 0]);
  });

  it('un’esecuzione reale si riesegue come prima, con i nuovi tentativi; chiederne una simulazione è 409', async () => {
    const a = await action([effect(), node('core.fail', { message: 'no' })], { maxAttempts: 2 });
    engine().enqueue(a, { saluto: 'ciao' }, 'manual:admin');
    const [first] = await settled(a, 2);
    const refused = await requeue(first!.id, { mode: 'simulated' });
    expect([refused.status, refused.body.error]).toEqual([409, 'real_run']);
    const r = await requeue(first!.id);
    expect([r.status, r.body.mode]).toEqual([200, 'real']);
    const all = await settled(a, 4);
    expect(all.map((x) => x.source)).toEqual(['manual:admin', `retry:${first!.id}`, `requeue:${first!.id}`, `retry:${r.body.runId}`]);
    expect(effects()).toBe(4);
    const real = await action([effect()]);
    const dbg = await debug(real, false);
    expect((await requeue(dbg)).body.mode).toBe('real');
    await settled(real, 2);
    expect(effects()).toBe(6);
  });

  it('un corpo non previsto è 400 e non avvia nulla, per nessuna modalità', async () => {
    const a = await action([effect()]);
    const sim = await debug(a, true);
    const real = await debug(a, false);
    seen = [];
    for (const id of [sim, real]) for (const body of [{ mode: 'real' }, { mode: true }, { mode: null }, { mode: ['simulated'] }, { mode: 'simulated', confirm: true }, { confirm: true }, [], 'simulated', 1]) {
      const r = await requeue(id, body);
      expect([r.status, r.body.error], JSON.stringify(body)).toEqual([400, 'invalid_input']);
    }
    expect((await requeue('inesistente')).status).toBe(404);
    expect([runs(a).length, effects()]).toEqual([2, 0]);
  });

  it('il motore rifiuta da solo una riga simulata o sconosciuta, senza passare dalla rotta', async () => {
    const a = await action([effect()]);
    const sim = await debug(a, true);
    const unknown = legacy(db(), a, { source: 'debug:admin' });
    for (const [id, code] of [[sim, 'simulated_run'], [unknown, 'unknown_mode']] as const) {
      let error: unknown;
      try {
        engine().requeue(id);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(RunReplayError);
      expect((error as RunReplayError).code).toBe(code);
    }
    expect([runs(a).length, effects()]).toEqual([2, 0]);
  });

  it('vale il limite di tre sessioni; un’azione eliminata è 404', async () => {
    const a = await action([see('x')]);
    const sim = await debug(a, true);
    const open: string[] = [];
    for (let i = 0; i < 3; i++) open.push((await api('POST', `/api/v1/automation/actions/${a}/debug`, { step: true })).body.runId);
    const r = await requeue(sim);
    expect([r.status, r.body.error]).toEqual([409, 'too_many']);
    expect(runs(a)).toHaveLength(4);
    for (const id of open) await api('POST', `/api/v1/automation/debug/${id}`, { command: 'stop' });
    await settled(a, 4);
    expect((await api('DELETE', `/api/v1/automation/actions/${a}`)).status).toBe(200);
    expect([(await requeue(sim)).status, (await runReal(sim)).body.error]).toEqual([404, 'action_missing']);
    expect(runs(a)).toHaveLength(4);
  });
});

describe('Righe storiche', () => {
  it('audit e traccia classificano; prove mancanti, in contrasto o non esatte restano sconosciute; nessuna riga cambia', async () => {
    const a = await action([effect()]);
    const T = Date.now() - 60_000;
    const forged = { __executionMode: 'real' };
    const cases: [string, ExecutionMode, { args?: Record<string, unknown>; trace?: unknown[] }, ((id: string) => void)[]][] = [
      ['audit simulata', 'simulated', { trace: OK_TRACE }, [(id) => auditRow(db(), id, STARTED)]],
      ['audit reale', 'real', { trace: OK_TRACE }, [(id) => auditRow(db(), id, STARTED_REAL)]],
      ['solo traccia', 'simulated', { trace: SIMULATED_TRACE }, []],
      ['traccia nel vecchio formato a oggetti', 'simulated', { trace: [{ nodeId: 'n', type: 't', at: 0, ms: 0, outcome: 'simulated', depth: 0 }] }, []],
      ['traccia senza nodi simulati', 'unknown', { trace: OK_TRACE }, []],
      ['nessuna prova', 'unknown', {}, []],
      ['due audit in contrasto', 'unknown', {}, [(id) => auditRow(db(), id, STARTED), (id) => auditRow(db(), id, STARTED_REAL)]],
      ['audit reale, traccia simulata', 'unknown', { trace: SIMULATED_TRACE }, [(id) => auditRow(db(), id, STARTED_REAL)]],
      ['audit di un’altra esecuzione, stesso istante', 'unknown', {}, [() => auditRow(db(), ulid(), STARTED_REAL, T)]],
      ['audit di altro tipo', 'unknown', {}, [(id) => auditRow(db(), id, 'automation.action_saved')]],
      ['audit non di un utente', 'unknown', {}, [(id) => auditRow(db(), id, STARTED_REAL, T, 'system')]],
      ['argomento scritto da un’automazione', 'unknown', { args: forged }, [(id) => auditRow(db(), id, STARTED)]],
      ['argomento con valore non valido', 'unknown', { args: { __executionMode: 'unknown' } }, []],
      // il testo «simulated» in un errore o in un argomento non è un esito
      ['testo simile a un esito', 'unknown', { args: { nota: 'simulated' }, trace: [['simulated', 'core.log', 0, 1, 'error', 0, '"outcome":"simulated"']] }, []],
    ];
    for (const [name, mode, o, evidence] of cases) {
      const id = legacy(db(), a, { source: 'debug:admin', at: T, ...o });
      evidence.forEach((f) => f(id));
      const before = JSON.stringify(row(id));
      const n = runs(a).length;
      expect(await modes(id), name).toBe(mode);
      expect((await dto(id)).args, name).not.toHaveProperty('__executionMode');
      if (mode !== 'real') {
        const r = await requeue(id);
        expect([r.status, r.body.mode ?? r.body.error], name).toEqual(mode === 'simulated' ? [200, 'simulated'] : [409, 'unknown_mode']);
        await settled(a, n + (mode === 'simulated' ? 1 : 0));
      }
      expect(JSON.stringify(row(id)), name).toBe(before);
    }
    expect(effects()).toBe(0);
  });

  it('una modalità sconosciuta parte solo a richiesta esplicita, come simulazione', async () => {
    const a = await action([effect(), see('x')]);
    const id = legacy(db(), a, { source: 'debug:admin' });
    expect((await requeue(id)).status).toBe(409);
    expect((await requeue(id, {})).status).toBe(409);
    expect(runs(a)).toHaveLength(1);
    const r = await requeue(id, { mode: 'simulated' });
    expect([r.status, r.body.mode]).toEqual([200, 'simulated']);
    await settled(a, 2);
    expect(JSON.parse(audits(r.body.runId)[0]!.details!)).toMatchObject({ replayOf: id, originalMode: 'unknown' });
    expect([effects(), byTag('x').length]).toEqual([0, 1]);
  });

  it('ogni avvio fuori dal debugger è reale, anche senza metadati e con un argomento che dice altro', async () => {
    const a = await action([effect()]);
    for (const source of ['manual:admin', 'api:chiave', 'community:premio', `requeue:${ulid()}`, `retry:${ulid()}`, `action:${ulid()}`, `event:${ulid()}:t`]) expect(await modes(legacy(db(), a, { source, args: { __executionMode: 'simulated' } })), source).toBe('real');
  });

  it('l’audit si cerca con l’indice sulla data, non scorrendo il registro', () => {
    const plan = db().all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT action FROM audit_log WHERE at BETWEEN ? AND ? AND target = ? AND actor_type = 'user' AND action IN ('a', 'b')", ['a', 'b', 'c']).map((x) => x.detail).join(' ');
    expect(plan).toContain('audit_log_at');
    expect(plan).not.toContain('SCAN audit_log');
  });
});

describe('Passaggio esplicito agli effetti reali', () => {
  it('crea un’esecuzione nuova e indipendente, con argomenti ordinari, azione attuale, nuovi tentativi e audit', async () => {
    const a = await action([effect()], { maxAttempts: 2 });
    const sim = await debug(a, true, { saluto: 'ciao', __runKey: 'altrui' });
    const before = JSON.stringify(row(sim));
    const def = (await api<Record<string, unknown>>('GET', `/api/v1/automation/actions/${a}`)).body;
    store().saveAction({ ...store().action(a)!, subActions: [effect(), see('nuova'), node('core.fail', { message: 'no' })] } as never);
    expect(def).toBeTruthy();
    const r = await runReal(sim);
    expect([r.status, r.body.mode], JSON.stringify(r.body)).toEqual([200, 'real']);
    const all = await settled(a, 3);
    expect(all.slice(1).map((x) => x.source)).toEqual([`run_real:${sim}`, `retry:${r.body.runId}`]);
    expect(all[1]!.queue_id).toBe('default');
    expect(effects()).toBe(2);
    expect(byTag('nuova')[0]).toMatchObject({ runId: r.body.runId, runKey: r.body.runId, actor: null, eventId: null, chain: 0, root: `run:${r.body.runId}`, prov: { status: 'none' }, args: { saluto: 'ciao' } });
    expect(byTag('nuova')[1]!.runKey).toBe(r.body.runId);
    expect([await modes(r.body.runId), await modes(sim)]).toEqual(['real', 'simulated']);
    expect(JSON.stringify(row(sim))).toBe(before);
    const [entry, ...others] = audits(r.body.runId);
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ action: 'automation.simulation_run_real', actor_type: 'user', actor_id: userId('admin') });
    // insieme esatto: nessun argomento dell'esecuzione finisce nell'audit
    expect(JSON.parse(entry!.details!)).toEqual({ actionId: a, originalRunId: sim, originalMode: 'simulated', confirmed: true });
    // ora è un'esecuzione reale come le altre
    expect((await runReal(r.body.runId)).body.error).toBe('already_real');
    expect((await requeue(r.body.runId)).body.mode).toBe('real');
    await settled(a, 5);
  });

  it('senza `confirm: true` esatto risponde 400 e non avvia nulla', async () => {
    const a = await action([effect()]);
    const sim = await debug(a, true);
    for (const body of [undefined, null, {}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }, { confirm: [true] }, { confirm: null }, { confirm: true, mode: 'real' }, [], [{ confirm: true }], true, 'true']) {
      const r = await call<{ error: string }>(srv.base, s, 'POST', `/api/v1/automation/runs/${sim}/run-real`, body);
      expect([r.status, r.body.error], JSON.stringify(body)).toEqual([400, 'invalid_input']);
    }
    expect((await runReal('inesistente')).status).toBe(404);
    expect([runs(a).length, effects()]).toEqual([1, 0]);
  });

  it('una modalità sconosciuta è ammessa e non acquisisce identità né evento dai metadati storici', async () => {
    const a = await action([effect()]);
    const ev = srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: `modo-${++seq}`, user: { id: 'anna', login: 'anna', displayName: 'Anna' }, data: {} }).event;
    const id = legacy(db(), a, { source: 'debug:admin', args: { saluto: 'ciao', eventId: ev.id, __eventRef: { eventId: ev.id, runId: 'altrui' }, __runKey: 'altrui', __chain: 9, __root: 'altrui', __decisions: {} } });
    const r = await runReal(id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await settled(a, 2);
    expect(byTag('effetto')[0]).toMatchObject({ runKey: r.body.runId, eventId: null, actor: null, chain: 0, root: `run:${r.body.runId}`, prov: { status: 'none' } });
    expect(JSON.parse(audits(r.body.runId)[0]!.details!)).toMatchObject({ originalMode: 'unknown' });
  });

  it('se l’audit non si scrive non resta alcuna riga e nulla parte', async () => {
    const a = await action([effect()]);
    const sim = await debug(a, true);
    vi.spyOn(srv.sf.ctx.audit, 'record').mockImplementationOnce(() => {
      throw new Error('disco pieno');
    });
    expect((await runReal(sim)).status).toBe(500);
    await new Promise((r) => setTimeout(r, 100));
    expect([runs(a).length, effects()]).toEqual([1, 0]);
    expect((await runReal(sim)).status).toBe(200);
    await settled(a, 2);
    expect(effects()).toBe(1);
  });

  it('sessione, CSRF, Origin e permessi restano quelli di Riesegui', async () => {
    const a = await action([effect()]);
    const sim = await debug(a, true);
    await api('POST', '/api/v1/auth/users', { username: 'mod-modo', password: 'password-moderatore-m', role: 'moderator' });
    const mod = await login(srv.base, 'mod-modo', 'password-moderatore-m');
    for (const [path, body] of [['requeue', undefined], ['run-real', { confirm: true }]] as const) {
      const url = `/api/v1/automation/runs/${sim}/${path}`;
      expect((await call(srv.base, null, 'POST', url, body)).status, path).toBe(401);
      expect((await call(srv.base, { ...s, csrf: 'errato' }, 'POST', url, body)).status, path).toBe(403);
      expect((await call(srv.base, s, 'POST', url, body, { origin: 'https://altrove.example' })).status, path).toBe(403);
    }
    expect([runs(a).length, effects()]).toEqual([1, 0]);
    // `automation:run`, che il moderatore ha già (può avviare azioni e sessioni con effetti reali); non può modificare le azioni
    const r = await runReal(sim, { confirm: true }, mod);
    expect(r.status).toBe(200);
    expect(audits(r.body.runId)[0]!.actor_id).toBe(userId('mod-modo'));
    await settled(a, 2);
    expect((await requeue(sim, undefined, mod)).body.mode).toBe('simulated');
    await settled(a, 3);
    expect(row(runs(a)[2]!.id).source).toBe('debug:mod-modo');
    expect((await api('DELETE', `/api/v1/automation/actions/${a}`, undefined, mod)).status).toBe(403);
  });
});

describe('Confini della simulazione ripetuta', () => {
  it('macro, azione in linea, condizione, ciclo e rami: nessun effetto su punti, Inventory, code, eventi, connettori', async () => {
    const invoke = vi.spyOn(srv.sf.ctx.integrations, 'invoke').mockResolvedValue({} as never);
    const item = new InventoryStore(db()).createItem({ name: 'Modo', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
    expect((await api('POST', '/api/v1/community/profiles/twitch:bob/inventory/adjust', { requestId: 'modo-req-000001', op: 'grant', item, quantity: 5, reason: 'prova' })).status).toBe(200);
    const child = await action([see('figlia')]);
    const all = () => [
      effect(), node('community.add_points', { user: 'twitch:bob', amount: 10 }), node('community.use_item', { user: 'twitch:bob', item }), node('core.run_action', { actionId: child, wait: false }),
      node('core.trigger_custom_event', { name: 'modo.evento', data: '{}' }), node('twitch.redemption_status', { status: 'FULFILLED' }), node('core.global_set', { name: 'modo', value: 'scritta', persisted: true }), see('passo'),
    ];
    const macro = await action(all(), { kind: 'macro' });
    const inline = await action(all());
    const a = await action([
      ...all(), node('core.call_macro', { macroId: macro }), node('core.run_action', { actionId: inline, wait: true }), node('logic.if', { left: '1', op: 'eq', right: '1' }, { children: all() }),
      node('logic.repeat', { count: 2 }, { children: all() }), node('logic.group', { concurrent: true }, { children: all() }),
    ]);
    const state = () => ({
      ledger: db().get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n, events: db().get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE platform IN ('custom', 'system')")!.n,
      held: db().get<{ q: number }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE item_id = ?', [item])!.q, ops: db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_ops')?.n,
      child: runs(child).length, queued: db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE queue_id <> '__debug'")!.n, global: engine().getGlobal('modo'), calls: invoke.mock.calls.length,
    });
    const before = state();
    const sim = await debug(a, true, { rewardId: 'rw', redemptionId: 'red' });
    expect((await requeue(sim)).body.mode).toBe('simulated');
    const [x, y] = await settled(a, 2);
    expect([x!.status, y!.status, x!.error, y!.error]).toEqual(['done', 'done', null, null]);
    // principale, macro, in linea, condizione, due giri del ciclo, gruppo: per due simulazioni
    expect(byTag('passo')).toHaveLength(14);
    expect(state()).toEqual(before);
    expect(effects()).toBe(0);
    expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
  });

  it('con effetti reali espliciti l’operazione è una sola per esecuzione e indipendente dalla simulazione', async () => {
    const a = await action([node('community.add_points', { user: 'twitch:modo', amount: 10 })]);
    const sim = await debug(a, true);
    const first = (await runReal(sim)).body.runId;
    await settled(a, 2);
    const second = (await runReal(sim)).body.runId;
    await settled(a, 3);
    expect(argsOf(first)).toMatchObject({ points: 10, pointsDuplicate: false });
    expect(argsOf(second)).toMatchObject({ points: 20, pointsDuplicate: false });
  });

  it('CP9 invariata: l’avvio esplicito è amministrativo diretto e non eredita un riscatto', async () => {
    const invoke = vi.spyOn(srv.sf.ctx.integrations, 'invoke').mockResolvedValue({} as never);
    const a = await action([node('twitch.redemption_status', { status: 'FULFILLED' }), see('x')]);
    const sim = await debug(a, true, { rewardId: 'rw', redemptionId: 'red' });
    expect(invoke).not.toHaveBeenCalled();
    await runReal(sim);
    await settled(a, 2);
    expect(byTag('x')[1]!.prov).toMatchObject({ status: 'none' });
    expect(invoke.mock.calls.map((c) => c[1])).toEqual(['twitch.redemption_status']);
  });
});

describe('Vecchie simulazioni già in coda', () => {
  const requeued = (d: Database, a: string, from: string, o: Partial<Parameters<typeof legacy>[2]> = {}) => legacy(d, a, { source: `requeue:${from}`, status: 'queued', ...o });

  it('non partono dopo l’aggiornamento: sospese, visibili, con argomenti e audit; le altre esecuzioni partono', async () => {
    const a = await action([effect()], { maxAttempts: 3 });
    // nodi del catalogo: la sonda si registra solo dopo l'avvio, quando queste sono già partite
    const normal = await action([set('fatto', 'si')]);
    let ids: Record<string, string> = {};
    let real: string[] = [];
    await restart((d) => {
      const sim = legacy(d, a, { source: 'debug:admin' });
      auditRow(d, sim, STARTED);
      const unknown = legacy(d, a, { source: 'debug:admin' });
      const traced = legacy(d, a, { source: 'debug:admin', trace: SIMULATED_TRACE });
      const gone = ulid(Date.now() - 8 * 86_400_000);
      auditRow(d, gone, STARTED, Date.now() - 8 * 86_400_000);
      const ran = requeued(d, a, sim, { status: 'failed' });
      const parent = requeued(d, a, sim, { status: 'done' });
      ids = {
        simulata: requeued(d, a, sim), sconosciuta: requeued(d, a, unknown), traccia: requeued(d, a, traced), originaleEliminata: requeued(d, a, gone),
        tentativo: legacy(d, a, { source: `retry:${ran}`, status: 'queued', attempt: 2 }), accodata: legacy(d, a, { source: `action:${parent}`, status: 'queued', args: { __chain: 1, __root: `run:${parent}` } }),
        evento: legacy(d, a, { source: `event:${ulid()}:t`, status: 'queued', args: { __chain: 1, __root: `run:${parent}` } }),
      };
      const dbgReal = legacy(d, normal, { source: 'debug:admin' });
      auditRow(d, dbgReal, STARTED_REAL);
      const manual = legacy(d, normal, { source: 'manual:admin' });
      real = [
        requeued(d, normal, dbgReal), requeued(d, normal, manual), requeued(d, normal, ulid()), legacy(d, normal, { source: `retry:${manual}`, status: 'queued' }), legacy(d, normal, { source: 'api:chiave', status: 'queued' }),
        // prodotte direttamente da una sessione: era con effetti reali, in simulazione non nasce nulla
        legacy(d, normal, { source: `action:${unknown}`, status: 'queued', args: { __chain: 1, __root: `run:${unknown}` } }), legacy(d, normal, { source: `event:${ulid()}:t`, status: 'queued', args: { __chain: 0, __root: `event:${ulid()}` } }),
        // rieseguire un'esecuzione già avviata è rieseguire un'esecuzione reale
        requeued(d, normal, ran),
      ];
    });
    await waitUntil(() => real.every((id) => row(id).status === 'done'), 5000);
    for (const [name, id] of Object.entries(ids)) {
      expect(row(id), name).toMatchObject({ status: 'interrupted', started_at: null, error: expect.stringContaining('Sospesa, mai avviata') });
      const mode = name === 'sconosciuta' ? 'unknown' : 'simulated';
      expect(await modes(id), name).toBe(mode);
      const [entry, ...others] = audits(id);
      expect(others, name).toEqual([]);
      expect(entry, name).toMatchObject({ action: 'automation.simulation_held', actor_type: 'system' });
      expect(JSON.parse(entry!.details!), name).toEqual({ actionId: a, originalRunId: expect.any(String), originalMode: mode, started: false });
    }
    expect(argsOf(ids.simulata!)).toEqual({ saluto: 'ciao' });
    expect([effects(), real.filter((id) => argsOf(id).fatto === 'si').length]).toEqual([0, real.length]);
    // nessuna ripresa a un secondo riavvio, nessun secondo audit
    await restart();
    expect(Object.values(ids).map((id) => [row(id).status, audits(id).length])).toEqual(Object.values(ids).map(() => ['interrupted', 1]));
    // decisione esplicita: simulare, oppure effetti reali con un'identità che non diventa amministrativa
    expect((await requeue(ids.simulata!)).body.mode).toBe('simulated');
    expect((await requeue(ids.sconosciuta!)).status).toBe(409);
    const r = await runReal(ids.simulata!);
    expect(r.status).toBe(200);
    await waitUntil(() => row(r.body.runId).status === 'done', 5000);
    expect(byTag('effetto')).toEqual([expect.objectContaining({ actor: ACTOR_UNVERIFIED, runKey: r.body.runId, args: expect.objectContaining({ saluto: 'ciao' }) })]);
  });

  it('una già in corso all’arresto non riprende; una normale sì', async () => {
    const a = await action([effect()], { maxAttempts: 3 });
    const b = await action([set('ripresa', 'si')], { maxAttempts: 3 });
    let held = '';
    await restart((d) => {
      const sim = legacy(d, a, { source: 'debug:admin' });
      auditRow(d, sim, STARTED);
      held = requeued(d, a, sim, { status: 'running' });
      legacy(d, b, { source: 'manual:admin', status: 'running' });
    });
    const [, resumed] = await settled(b, 2);
    expect(argsOf(resumed!.id).ripresa).toBe('si');
    expect(row(held)).toMatchObject({ status: 'interrupted', error: expect.stringContaining('non ripresa') });
    expect(runs(a)).toHaveLength(2);
    // era partita davvero: la cronologia non la presenta come una simulazione
    expect(await modes(held)).toBe('real');
    expect(JSON.parse(audits(held)[0]!.details!)).toMatchObject({ started: true, originalMode: 'simulated' });
    expect(effects()).toBe(0);
  });

  it('coda in pausa: sospesa all’avvio, e la riga resta non reale anche se l’originale sparisce', async () => {
    expect((await api('PUT', '/api/v1/automation/queues/modoq', { name: 'modoq', blocking: true, paused: true })).status).toBe(200);
    const a = await action([effect()], { queueId: 'modoq' });
    let held = '';
    let old = '';
    await restart((d) => {
      old = legacy(d, a, { source: 'debug:admin', at: Date.now() - 8 * 86_400_000, trace: SIMULATED_TRACE });
      held = requeued(d, a, old, { queue: 'modoq' });
    });
    // la pulizia dell'avvio ha eliminato l'originale (oltre 7 giorni) dopo il controllo
    expect(row(old)).toBeUndefined();
    expect(row(held).status).toBe('interrupted');
    expect(await modes(held)).toBe('unknown');
    expect((await requeue(held)).status).toBe(409);
    expect((await api('PUT', '/api/v1/automation/queues/modoq', { name: 'modoq', blocking: true, paused: false })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(effects()).toBe(0);
  });

  it('un evento prodotto prima dell’aggiornamento e consegnato dopo non avvia l’azione derivata', async () => {
    const a = await action([effect()], { triggers: [{ type: 'event.custom', criteria: { name: 'modo.tardi' } }] });
    const other = await action([see('x')]);
    const sim = legacy(db(), other, { source: 'debug:admin' });
    auditRow(db(), sim, STARTED);
    const parent = requeued(db(), other, sim, { status: 'done' });
    const publish = (root: string) => srv.sf.ctx.bus.publish({ platform: 'custom', type: 'custom', data: { name: 'modo.tardi', __actor: ACTOR_ADMIN, __origin: { kind: 'streamforge', source: 'action', runId: parent, actionId: other, chain: 0, root } } } as never) as { event: StreamEvent };
    publish(`run:${parent}`);
    const [held] = await settled(a);
    expect(held).toMatchObject({ status: 'interrupted', started_at: null });
    expect(effects()).toBe(0);
    publish(`run:${ulid()}`);
    await settled(a, 2);
    expect(effects()).toBe(1);
  });

  it('se l’audit della sospensione non si scrive l’esecuzione resta comunque sospesa', async () => {
    const a = await action([effect()]);
    const sim = legacy(db(), a, { source: 'debug:admin', trace: SIMULATED_TRACE });
    vi.spyOn(srv.sf.ctx.audit, 'record').mockImplementationOnce(() => {
      throw new Error('disco pieno');
    });
    const id = requeued(db(), a, sim);
    engine().pump();
    await waitUntil(() => row(id).status === 'interrupted', 5000);
    expect([effects(), audits(id).length]).toEqual([0, 0]);
  });
});
