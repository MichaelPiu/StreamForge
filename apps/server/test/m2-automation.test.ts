import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTOMATION_TEMPLATES, diffActions, isEmptyDiff, sameAction, stableJson, toGraph, toTree, type ActionDef, type ActionRunDto, type DebugSessionDto, type TriggerDef } from '@streamforge/shared';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// M2 — Automation Center, incremento 1: priorità, cooldown, Prova/Errore, macro, registro dei
// tipi esposti dai moduli, timer sullo Scheduler unico, traccia delle esecuzioni.

let s: TestServer;
let sess: Session;
let dir: string;

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ id: `n${++seq}x`, type, enabled: true, params, ...extra });
const setArg = (name: string, value: string) => node('core.set_argument', { name, value });

async function action(body: Record<string, unknown>) {
  const r = await call<{ id: string; triggers: unknown[] }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function runs(actionId: string): Promise<ActionRunDto[]> {
  return (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${actionId}&limit=50`)).body;
}
async function finished(actionId: string, n = 1, timeoutMs = 5000): Promise<ActionRunDto[]> {
  await waitUntil(async () => (await runs(actionId)).filter((r) => !['queued', 'running'].includes(r.status)).length >= n, timeoutMs);
  const list = (await runs(actionId)).filter((r) => !['queued', 'running'].includes(r.status));
  return Promise.all(list.map(async (r) => (await call<ActionRunDto>(s.base, sess, 'GET', `/api/v1/automation/runs/${r.id}`)).body));
}
const runNow = async (id: string, body: Record<string, unknown> = {}) => {
  const r = await call<{ runId: string }>(s.base, sess, 'POST', `/api/v1/automation/actions/${id}/run`, body);
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body.runId;
};
const follow = (login: string) => s.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: `f-${login}-${Math.random()}`, user: { id: login, login, displayName: login }, data: {} });

beforeAll(async () => {
  dir = tempDir();
  s = await startServer({ dataDir: dir });
  sess = await login(s.base);
});
afterAll(async () => {
  await s.close();
  cleanup(dir);
});

describe('priorità nelle code delle azioni', () => {
  it('coda in pausa: alla ripresa parte prima la priorità più alta, a parità l’ordine di arrivo; sopravvive al riavvio', async () => {
    const q = await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/queues/new', { name: 'prio', blocking: true, paused: true });
    // Un breve ritardo per azione: gli avvii hanno istanti distinti e l'ordine si legge da started_at.
    const wait = () => [node('core.delay', { ms: '15' })];
    const low = await action({ name: 'bassa', queueId: q.body.id, priority: 10, subActions: wait() });
    const high = await action({ name: 'alta', queueId: q.body.id, priority: 90, subActions: wait() });
    const mid = await action({ name: 'media', queueId: q.body.id, subActions: wait() });
    expect((await call<{ priority: number }>(s.base, sess, 'GET', `/api/v1/automation/actions/${mid.id}`)).body.priority).toBe(50);
    await runNow(low.id);
    await runNow(high.id);
    await runNow(mid.id);
    await runNow(low.id, { priority: 95 }); // priorità della singola esecuzione (manuale o API)
    await runNow(high.id);
    // Nessun timer di ripresa mentre la coda è in pausa (la 0.2.0 riarmava un timer da 50 ms).
    expect(s.sf.ctx.scheduler.list().some((t) => t.owner === 'automation' && t.name === 'due-runs')).toBe(false);

    // Riavvio con le esecuzioni in coda: ordine e priorità restano nel database.
    await s.close();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);
    await call(s.base, sess, 'PUT', `/api/v1/automation/queues/${q.body.id}`, { name: 'prio', blocking: true, paused: false });
    await waitUntil(() => s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE queue_id = ? AND status = 'done'", [q.body.id])!.n === 5, 5000);
    const order = s.sf.ctx.db.all<{ action_name: string; priority: number }>('SELECT action_name, priority FROM automation_runs WHERE queue_id = ? ORDER BY started_at, rowid', [q.body.id]);
    expect(order.map((r) => `${r.action_name}:${r.priority}`)).toEqual(['bassa:95', 'alta:90', 'alta:90', 'media:50', 'bassa:10']);
  });
});

describe('cooldown delle azioni', () => {
  it('globale: un solo avvio da trigger nel periodo, gli altri contati come saltati; il test manuale passa', async () => {
    const a = await action({ name: 'cd globale', cooldownSec: 60, subActions: [], triggers: [{ type: 'event.follow', criteria: {} }] });
    const before = s.sf.ctx.queues.stats().find((x) => x.name === 'automation:default')?.skipped ?? 0;
    follow('uno');
    follow('due');
    follow('tre');
    await finished(a.id, 1);
    await new Promise((r) => setTimeout(r, 200));
    expect((await runs(a.id)).length).toBe(1);
    expect(s.sf.ctx.queues.stats().find((x) => x.name === 'automation:default')!.skipped - before).toBe(2);
    await runNow(a.id);
    await finished(a.id, 2);
  });

  it('per utente: lo stesso utente è bloccato, un altro no', async () => {
    const a = await action({ name: 'cd utente', userCooldownSec: 60, subActions: [], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('anna');
    follow('anna');
    follow('bruno');
    await finished(a.id, 2);
    await new Promise((r) => setTimeout(r, 200));
    const list = await runs(a.id);
    expect(list.map((r) => r.args?.userLogin).sort()).toEqual(['anna', 'bruno']);
  });
});

describe('Prova / In caso di errore', () => {
  it('il primo errore interrompe il ramo "prova" e passa al ramo "errore" con %lastError%', async () => {
    const tryNode = node('logic.try', {}, { children: [node('core.fail', { message: 'esploso' }), setArg('dopo', 'non eseguito')], elseChildren: [setArg('preso', '%lastError%|%lastErrorType%')] });
    const a = await action({ name: 'try', subActions: [tryNode, setArg('fine', 'sì')] });
    await runNow(a.id);
    const [r] = await finished(a.id);
    expect(r!.status).toBe('done');
    expect(r!.args).toMatchObject({ preso: 'esploso|core.fail', fine: 'sì' });
    expect(r!.args!.dopo).toBeUndefined();
    const failed = r!.trace!.find((t) => t.type === 'core.fail')!;
    expect(failed.outcome).toBe('caught');
    expect(failed.error).toBe('esploso');
    expect(r!.trace!.map((t) => t.type)).toEqual(['logic.try', 'core.fail', 'core.set_argument', 'core.set_argument']);
  });

  it('senza errori il ramo "errore" non gira; con onError=continue il blocco intercetta comunque', async () => {
    const ok = await action({ name: 'try ok', subActions: [node('logic.try', {}, { children: [setArg('a', 'uno')], elseChildren: [setArg('preso', 'sì')] })] });
    await runNow(ok.id);
    const [r1] = await finished(ok.id);
    expect(r1!.args).toMatchObject({ a: 'uno' });
    expect(r1!.args!.preso).toBeUndefined();

    const cont = await action({ name: 'try continue', onError: 'continue', subActions: [node('logic.try', {}, { children: [node('core.fail', { message: 'x' }), setArg('dopo', 'sì')], elseChildren: [setArg('preso', 'sì')] }), node('core.fail', { message: 'fuori' }), setArg('fine', 'sì')] });
    await runNow(cont.id);
    const [r2] = await finished(cont.id);
    // Dentro il blocco l'errore va al ramo "errore"; fuori dal blocco onError=continue prosegue.
    expect(r2!.status).toBe('done');
    expect(r2!.args).toMatchObject({ preso: 'sì', fine: 'sì' });
    expect(r2!.args!.dopo).toBeUndefined();
    expect(r2!.trace!.filter((t) => t.outcome === 'error').map((t) => t.error)).toEqual(['fuori']);
  });

  it('il timeout dell’azione non viene intercettato', async () => {
    const a = await action({ name: 'try timeout', timeoutMs: 1000, subActions: [node('logic.try', {}, { children: [node('core.delay', { ms: '3000' })], elseChildren: [setArg('preso', 'sì')] })] });
    await runNow(a.id);
    const [r] = await finished(a.id, 1, 6000);
    expect(r!.status).toBe('failed');
    expect(r!.error).toMatch(/Timeout/);
  });
});

describe('macro', () => {
  it('argomenti isolati: la macro vede solo i suoi ingressi, il chiamante riceve solo le uscite', async () => {
    const m = await action({
      name: 'maiuscolo',
      kind: 'macro',
      inputs: [{ name: 'testo', required: true }, { name: 'suffisso', default: '!' }],
      outputs: ['risultato'],
      subActions: [setArg('risultato', '$upper(%testo%)$%suffisso%'), setArg('visto', '%segreto%'), setArg('interno', 'x')],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    expect(m.triggers).toEqual([]); // una macro non ha trigger
    const a = await action({ name: 'usa macro', subActions: [setArg('segreto', 'abc'), node('core.call_macro', { macroId: m.id, inputs: '{"testo": "%user%"}', prefix: 'm_' }), setArg('vistoDallaMacro', '%m_visto%')] });
    await runNow(a.id, { args: { user: 'nova' } });
    const [r] = await finished(a.id);
    expect(r!.status, r!.error ?? '').toBe('done');
    expect(r!.args).toMatchObject({ segreto: 'abc', m_risultato: 'NOVA!' });
    expect(r!.args!.interno).toBeUndefined();
    expect(r!.args!.m_interno).toBeUndefined();
    // La macro non ha letto %segreto% del chiamante: il segnaposto resta letterale e comunque non esce.
    expect(r!.args!.vistoDallaMacro).toBe('%m_visto%');
    // La traccia segue anche i passi della macro, a profondità 1.
    expect(r!.trace!.filter((t) => t.depth === 1).length).toBe(3);
  });

  it('ingresso obbligatorio mancante, ricorsione, "Esegui azione" su una macro: errori chiari', async () => {
    const m = await action({ name: 'richiede', kind: 'macro', inputs: [{ name: 'x', required: true }], subActions: [] });
    const a1 = await action({ name: 'manca ingresso', subActions: [node('core.call_macro', { macroId: m.id })] });
    await runNow(a1.id);
    expect((await finished(a1.id))[0]!.error).toMatch(/ingresso obbligatorio mancante «x»/);

    const rec = await action({ name: 'ricorsiva', kind: 'macro', subActions: [] });
    await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${rec.id}`, { name: 'ricorsiva', kind: 'macro', subActions: [node('core.call_macro', { macroId: rec.id })] });
    const a2 = await action({ name: 'chiama ricorsiva', subActions: [node('core.call_macro', { macroId: rec.id })] });
    await runNow(a2.id);
    expect((await finished(a2.id))[0]!.error).toMatch(/profondità massima/);

    const a3 = await action({ name: 'esegui macro', subActions: [node('core.run_action', { actionId: m.id })] });
    await runNow(a3.id);
    expect((await finished(a3.id))[0]!.error).toMatch(/è una macro/);
  });
});

describe('registro: le integrazioni espongono sub-action e trigger al motore', () => {
  it('un tipo registrato da un modulo compare nel catalogo, si valida e si esegue', async () => {
    const engine = s.sf.modules.automation.engine;
    expect((await call(s.base, sess, 'POST', '/api/v1/automation/actions', { name: 'x', subActions: [node('prova.eco', { testo: 'a' })] })).status).toBe(400);
    engine.register('prova.eco', (ctx, p) => void ctx.args.set('eco', ctx.sub(p.testo)), { category: 'Prova', label: 'Eco', params: [{ key: 'testo', label: 'Testo', kind: 'text' }] });
    engine.registerTrigger({ type: 'prova.evento', category: 'Prova', label: 'Evento di prova', match: { platform: 'plugin:prova', type: 'ping' }, params: [], source: 'api' });
    const cat = await call<{ subActions: { type: string }[]; triggers: { type: string }[]; available: string[] }>(s.base, sess, 'GET', '/api/v1/automation/catalog');
    expect(cat.body.subActions.some((d) => d.type === 'prova.eco')).toBe(true);
    expect(cat.body.triggers.some((d) => d.type === 'prova.evento')).toBe(true);
    expect(cat.body.available).toContain('prova.eco');
    expect(() => engine.register('prova.senza', () => {})).toThrow(/senza descrittore/);

    const a = await action({ name: 'eco', subActions: [node('prova.eco', { testo: '%user%' })], triggers: [{ type: 'prova.evento', criteria: {} }] });
    s.sf.ctx.bus.publish({ platform: 'plugin:prova', type: 'ping', sourceId: 'p1', user: { id: 'z', login: 'zeta', displayName: 'Zeta' }, data: {} });
    const [r] = await finished(a.id);
    expect(r!.args).toMatchObject({ eco: 'Zeta', triggerType: 'prova.evento' });
  });
});

describe('timer dell’automazione sullo Scheduler unico', () => {
  it('timer, cron e ripresa dei retry sono compiti dello Scheduler e spariscono quando non servono', async () => {
    const sched = () => s.sf.ctx.scheduler.list().filter((t) => t.owner === 'automation').map((t) => t.name);
    const t = await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/timers/new', { name: 'promo', enabled: true, repeat: true, intervalSec: 600, randomMaxSec: 0, lines: 0 });
    expect(t.status, JSON.stringify(t.body)).toBeLessThan(300);
    expect(sched()).toContain('timer:promo');
    await call(s.base, sess, 'DELETE', `/api/v1/automation/timers/${t.body.id}`);
    expect(sched()).not.toContain('timer:promo');

    // Retry ritardato: un solo compito "due-runs" finché c'è un'esecuzione futura.
    const a = await action({ name: 'retry', maxAttempts: 2, retryDelayMs: 400, subActions: [node('core.fail', { message: 'no' })] });
    await runNow(a.id);
    await waitUntil(() => sched().includes('due-runs'));
    await finished(a.id, 2, 5000);
    await waitUntil(() => !sched().includes('due-runs'));
  });
});

describe('traccia delle esecuzioni', () => {
  it('un passo per nodo con esito e tempi; l’elenco delle esecuzioni non la include', async () => {
    const a = await action({ name: 'traccia', subActions: [node('logic.if', { left: '1', op: 'eq', right: '1' }, { children: [node('core.delay', { ms: '30' })], elseChildren: [setArg('no', '1')] })] });
    await runNow(a.id);
    const [r] = await finished(a.id);
    expect(r!.trace!.map((t) => [t.type, t.outcome, t.depth])).toEqual([
      ['logic.if', 'ok', 0],
      ['core.delay', 'ok', 0],
    ]);
    const delay = r!.trace![1]!;
    expect(delay.ms).toBeGreaterThanOrEqual(25);
    expect(r!.trace![0]!.ms).toBeGreaterThanOrEqual(delay.ms);
    expect((await runs(a.id))[0]!.trace).toBeUndefined();
  });

  it('le ripetizioni nei cicli si sommano in una voce per nodo: 1000 giri non troncano la traccia', async () => {
    const body = setArg('i', '%loopIndex%');
    const loop = node('logic.repeat', { count: '1000' }, { children: [body] });
    const after = setArg('dopo', 'sì');
    const a = await action({ name: 'traccia ciclo', subActions: [loop, after] });
    await runNow(a.id);
    const [r] = await finished(a.id);
    expect(r!.status).toBe('done');
    expect(r!.trace!.map((t) => [t.nodeId, t.n])).toEqual([
      [loop.id, undefined],
      [body.id, 1000],
      [after.id, undefined],
    ]);
    expect(r!.steps).toBe(1002);
  });

  it('errore intercettato al secondo giro di un ciclo: la voce risulta "intercettato", il tipo arriva a %lastErrorType%', async () => {
    const fail = node('logic.if', { left: '%loopIndex%', op: 'eq', right: '1' }, { children: [node('core.fail', { message: 'secondo giro' })] });
    const tryNode = node('logic.try', {}, { children: [fail], elseChildren: [setArg('preso', '%lastError%|%lastErrorType%')] });
    const a = await action({ name: 'try nel ciclo', subActions: [node('logic.repeat', { count: '3' }, { children: [tryNode] })] });
    await runNow(a.id);
    const [r] = await finished(a.id);
    expect(r!.status).toBe('done');
    expect(r!.args).toMatchObject({ preso: 'secondo giro|core.fail' });
    const byType = new Map(r!.trace!.map((t) => [t.type, t]));
    expect(byType.get('core.fail')).toMatchObject({ outcome: 'caught', error: 'secondo giro' });
    expect(byType.get('logic.if')).toMatchObject({ outcome: 'caught', n: 3 });
    expect(byType.get('logic.try')).toMatchObject({ outcome: 'ok', n: 3 });
    expect(r!.trace!.some((t) => t.outcome === 'error')).toBe(false);
  });
});

describe('versioni, ripristino, bozze, duplicazione', () => {
  it('ogni salvataggio crea una versione (nessuna se nulla cambia); diff e ripristino', async () => {
    const a = await action({ name: 'versionata', subActions: [setArg('x', 'uno')], triggers: [{ type: 'event.follow', criteria: {} }] });
    const v1 = await call<{ n: number; reason: string }[]>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions`);
    expect(v1.body.map((v) => [v.n, v.reason])).toEqual([[1, 'creazione']]);
    const full = (await call<ActionDef & { triggers: TriggerDef[] }>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}`)).body;
    // Salvataggio identico: nessuna nuova versione.
    await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${a.id}`, full);
    expect((await call<unknown[]>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions`)).body.length).toBe(1);
    // Modifica: parametro cambiato, nodo aggiunto, priorità, trigger rimosso.
    const edited = { ...full, priority: 70, subActions: [{ ...full.subActions[0]!, params: { name: 'x', value: 'due' } }, setArg('y', 'nuovo')], triggers: [] };
    await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${a.id}`, edited);
    const list = (await call<{ n: number; reason: string }[]>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions`)).body;
    expect(list.map((v) => v.n)).toEqual([2, 1]);
    const old = (await call<{ def: ActionDef; triggers: TriggerDef[] }>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions/1`)).body;
    const cur = (await call<{ def: ActionDef; triggers: TriggerDef[] }>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions/2`)).body;
    const d = diffActions(old.def, cur.def, old.triggers, cur.triggers);
    expect(d.props).toEqual([{ key: 'priority', from: 50, to: 70 }]);
    expect(d.changed).toEqual([{ id: full.subActions[0]!.id, type: 'core.set_argument', fields: [{ key: 'params.value', from: 'uno', to: 'due' }] }]);
    expect(d.added.map((x) => x.type)).toEqual(['core.set_argument']);
    expect(d.triggers.removed.length).toBe(1);
    expect(isEmptyDiff(diffActions(old.def, old.def, old.triggers, old.triggers))).toBe(true);

    // Ripristino della v1: torna identica (trigger compreso) e crea la v3.
    const r = await call<ActionDef & { triggers: TriggerDef[] }>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/versions/1/restore`);
    expect(r.status).toBe(200);
    expect(r.body.priority).toBe(50);
    expect(r.body.triggers.map((t) => t.type)).toEqual(['event.follow']);
    const after = (await call<{ n: number; reason: string }[]>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions`)).body;
    expect(after[0]).toMatchObject({ n: 3, reason: 'ripristino v1' });
    const v3 = (await call<{ def: ActionDef }>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions/3`)).body;
    expect(isEmptyDiff(diffActions(old.def, v3.def))).toBe(true);
  });

  it('limite di 50 versioni per azione', async () => {
    const a = await action({ name: 'tante', subActions: [] });
    const full = (await call<ActionDef>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}`)).body;
    for (let i = 0; i < 55; i++) await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${a.id}`, { ...full, timeoutMs: 10_000 + i * 1000 });
    const list = (await call<{ n: number }[]>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions`)).body;
    expect(list.length).toBe(50);
    expect(list[0]!.n).toBe(56);
    expect(list.at(-1)!.n).toBe(7);
  });

  it('azione eliminata: resta nell’elenco delle eliminate e si ripristina', async () => {
    const a = await action({ name: 'da eliminare', subActions: [setArg('k', 'v')], triggers: [{ type: 'event.raid', criteria: {} }] });
    expect((await call(s.base, sess, 'DELETE', `/api/v1/automation/actions/${a.id}`)).status).toBe(200);
    const del = (await call<{ actionId: string; n: number; name: string }[]>(s.base, sess, 'GET', '/api/v1/automation/deleted')).body.find((x) => x.actionId === a.id)!;
    expect(del.name).toBe('da eliminare');
    const r = await call<ActionDef & { triggers: TriggerDef[] }>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/versions/${del.n}/restore`);
    expect(r.status).toBe(200);
    expect(r.body.subActions[0]!.params).toMatchObject({ name: 'k', value: 'v' });
    expect(r.body.triggers.map((t) => t.type)).toEqual(['event.raid']);
    expect((await call<{ actionId: string }[]>(s.base, sess, 'GET', '/api/v1/automation/deleted')).body.some((x) => x.actionId === a.id)).toBe(false);
  });

  it('azione nata prima delle versioni (0.2.0): il primo salvataggio conserva lo stato precedente', async () => {
    const a = await action({ name: 'vecchia', subActions: [setArg('v', 'originale')] });
    // Simula un'azione della 0.2.0: nessuna versione nel database.
    s.sf.ctx.db.run('DELETE FROM automation_action_versions WHERE action_id = ?', [a.id]);
    const full = (await call<ActionDef>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}`)).body;
    await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${a.id}`, { ...full, subActions: [setArg('v', 'nuovo')] });
    const list = (await call<{ n: number; reason: string }[]>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions`)).body;
    expect(list.map((v) => v.reason)).toEqual(['salvataggio', 'precedente']);
    const first = (await call<{ def: ActionDef }>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions/1`)).body;
    expect(first.def.subActions[0]!.params.value).toBe('originale');
  });

  it('la bozza non tocca l’azione attiva; il salvataggio la cancella', async () => {
    const a = await action({ name: 'con bozza', subActions: [setArg('v', 'attiva')] });
    const draft = { name: 'con bozza', subActions: [node('core.fail', { message: 'mezza modifica' })] };
    expect((await call(s.base, sess, 'PUT', `/api/v1/automation/drafts/${a.id}`, { def: draft })).status).toBe(200);
    expect((await call<{ def: unknown }>(s.base, sess, 'GET', `/api/v1/automation/drafts/${a.id}`)).body.def).toEqual(draft);
    await runNow(a.id);
    const [r] = await finished(a.id);
    expect(r!.status).toBe('done'); // gira la versione attiva, non la bozza
    const full = (await call<ActionDef>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}`)).body;
    await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${a.id}`, full);
    expect((await call(s.base, sess, 'GET', `/api/v1/automation/drafts/${a.id}`)).body).toBeNull();
    // Bozza di un'azione nuova: chiave libera, cancellata alla creazione.
    await call(s.base, sess, 'PUT', '/api/v1/automation/drafts/new-abc123', { def: { name: 'nuova' } });
    await action({ name: 'nuova', subActions: [], draftKey: 'new-abc123' });
    expect((await call(s.base, sess, 'GET', '/api/v1/automation/drafts/new-abc123')).body).toBeNull();
  });

  it('duplicazione: copia con trigger disattivati', async () => {
    const a = await action({ name: 'originale', subActions: [setArg('a', 'b')], triggers: [{ type: 'event.follow', criteria: {} }] });
    const d = await call<ActionDef & { triggers: TriggerDef[] }>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/duplicate`);
    expect(d.status).toBe(201);
    expect(d.body.name).toBe('originale (copia)');
    expect(d.body.id).not.toBe(a.id);
    expect(d.body.triggers.map((t) => [t.type, t.enabled])).toEqual([['event.follow', false]]);
  });
});

describe('template', () => {
  it('ogni template originale si applica, è valido e crea azioni con i riferimenti corretti', async () => {
    const list = (await call<{ builtin: { id: string; actions: number }[] }>(s.base, sess, 'GET', '/api/v1/automation/templates')).body.builtin;
    expect(list.length).toBe(AUTOMATION_TEMPLATES.length);
    for (const t of AUTOMATION_TEMPLATES) {
      const r = await call<{ actionIds: string[]; actions: number; commands: number; timers: number }>(s.base, sess, 'POST', `/api/v1/automation/templates/${t.id}/apply`);
      expect(r.status, `${t.id}: ${JSON.stringify(r.body)}`).toBe(201);
      expect(r.body.actionIds.length).toBe(t.bundle.actions.length);
      expect(r.body.commands).toBe(t.bundle.commands?.length ?? 0);
    }
    // Macro e azione di esempio: "Chiama macro" punta al nuovo id della macro, e funziona.
    const r = await call<{ actionIds: string[] }>(s.base, sess, 'POST', '/api/v1/automation/templates/tpl-announce-macro/apply');
    const [macroId, exampleId] = r.body.actionIds;
    const ex = (await call<ActionDef>(s.base, sess, 'GET', `/api/v1/automation/actions/${exampleId}`)).body;
    expect(ex.subActions[0]!.params.macroId).toBe(macroId);
    // Il dado: il trigger del comando punta al comando copiato.
    const dice = await call<{ actionIds: string[] }>(s.base, sess, 'POST', '/api/v1/automation/templates/tpl-dice/apply');
    const trig = (await call<{ triggers: TriggerDef[] }>(s.base, sess, 'GET', `/api/v1/automation/actions/${dice.body.actionIds[0]}`)).body.triggers[0]!;
    const cmds = (await call<{ id: string }[]>(s.base, sess, 'GET', '/api/v1/automation/commands')).body;
    expect(cmds.some((c) => c.id === trig.criteria.commandId)).toBe(true);
  });

  it('template dell’utente: include le macro chiamate e i comandi, si applica come copia', async () => {
    const m = await action({ name: 'macro del template', kind: 'macro', inputs: [{ name: 'x' }], outputs: ['y'], subActions: [setArg('y', '%x%')] });
    const a = await action({ name: 'usa la macro', subActions: [node('core.call_macro', { macroId: m.id, inputs: '{"x":"1"}' })] });
    const t = await call<{ id: string; actions: number }>(s.base, sess, 'POST', '/api/v1/automation/templates', { name: 'Mio template', actionIds: [a.id] });
    expect(t.status).toBe(201);
    expect(t.body.actions).toBe(2);
    const applied = await call<{ actionIds: string[] }>(s.base, sess, 'POST', `/api/v1/automation/templates/${t.body.id}/apply`);
    expect(applied.status).toBe(201);
    expect(applied.body.actionIds.every((x) => x !== a.id && x !== m.id)).toBe(true);
    expect((await call(s.base, sess, 'DELETE', `/api/v1/automation/templates/${t.body.id}`)).status).toBe(200);
  });
});

describe('debugger passo-passo', () => {
  const dbg = (runId: string) => call<DebugSessionDto>(s.base, sess, 'GET', `/api/v1/automation/debug/${runId}`);
  const cmd = (runId: string, command: string, extra: Record<string, unknown> = {}) => call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/debug/${runId}`, { command, ...extra });
  const pausedAt = async (runId: string, nodeId: string) => {
    await waitUntil(async () => (await dbg(runId)).body.pausedAt?.nodeId === nodeId);
    return (await dbg(runId)).body;
  };
  const ended = async (runId: string) => {
    await waitUntil(async () => !['running', 'paused'].includes((await dbg(runId)).body.status), 5000);
    return (await dbg(runId)).body;
  };

  it('punto di interruzione: pausa prima del nodo con gli argomenti di quel momento, poi continua', async () => {
    const n1 = setArg('primo', 'A');
    const n2 = setArg('secondo', '%primo%B');
    const n3 = setArg('terzo', 'C');
    const a = await action({ name: 'debug bp', subActions: [n1, n2, n3] });
    const st = await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/debug`, { breakpoints: [n2.id], args: { extra: 'x' } });
    expect(st.status).toBe(202);
    const p = await pausedAt(st.body.runId, n2.id);
    expect(p.status).toBe('paused');
    expect(p.args).toMatchObject({ primo: 'A', extra: 'x' });
    expect(p.args.secondo).toBeUndefined();
    expect(p.trace.map((t) => t.nodeId)).toEqual([n1.id]);
    await new Promise((r) => setTimeout(r, 400)); // tempo in pausa: non deve finire nella traccia
    await cmd(st.body.runId, 'continue');
    const end = await ended(st.body.runId);
    expect(end.status).toBe('done');
    expect(end.trace.every((t) => t.ms < 300)).toBe(true);
    expect(end.args).toMatchObject({ secondo: 'AB', terzo: 'C' });
    // Nella cronologia come le altre esecuzioni, con la traccia.
    const run = (await call<ActionRunDto>(s.base, sess, 'GET', `/api/v1/automation/runs/${st.body.runId}`)).body;
    expect(run.source).toBe('debug:admin');
    expect(run.trace!.length).toBe(3);
  });

  it('passo-passo dentro i contenitori; "ferma" annulla e il nodo successivo non parte', async () => {
    const inner = setArg('dentro', '1x');
    const iff = node('logic.if', { left: '1', op: 'eq', right: '1' }, { children: [inner] });
    const last = setArg('ultimo', 'no');
    const a = await action({ name: 'debug step', subActions: [iff, last] });
    const st = (await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/debug`, { step: true })).body;
    await pausedAt(st.runId, iff.id);
    await cmd(st.runId, 'step');
    const p2 = await pausedAt(st.runId, inner.id);
    expect(p2.pausedAt!.type).toBe('core.set_argument');
    await cmd(st.runId, 'step');
    await pausedAt(st.runId, last.id);
    await cmd(st.runId, 'stop');
    const end = await ended(st.runId);
    expect(end.status).toBe('cancelled');
    expect(end.args.dentro).toBe('1x');
    expect(end.args.ultimo).toBeUndefined();
  });

  it('una sessione in pausa non blocca le code delle azioni', async () => {
    const q = await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/queues/new', { name: 'bloccante debug', blocking: true, paused: false });
    const n1 = setArg('a', 'b');
    const slow = await action({ name: 'in debug', queueId: q.body.id, subActions: [n1] });
    const other = await action({ name: 'altra', queueId: q.body.id, subActions: [setArg('ok', 'sì')] });
    const st = (await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${slow.id}/debug`, { breakpoints: [n1.id] })).body;
    await pausedAt(st.runId, n1.id);
    await runNow(other.id);
    const [r] = await finished(other.id);
    expect(r!.status).toBe('done');
    await cmd(st.runId, 'stop');
    await ended(st.runId);
  });

  it('pausa troppo lunga: sessione fermata; massimo 3 sessioni aperte', async () => {
    const d = s.sf.modules.automation.debug;
    const n1 = setArg('a', 'b');
    const a = await action({ name: 'debug limiti', subActions: [n1] });
    const open: string[] = [];
    for (let i = 0; i < 3; i++) {
      const st = (await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/debug`, { breakpoints: [n1.id] })).body;
      await pausedAt(st.runId, n1.id);
      open.push(st.runId);
    }
    const fourth = await call<{ error: { code: string } }>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/debug`, {});
    expect(fourth.status).toBe(409);
    for (const id of open.slice(1)) await cmd(id, 'stop');
    d.pauseLimitMs = 200;
    try {
      const st = (await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/debug`, { breakpoints: [n1.id] })).body;
      const end = await ended(st.runId);
      expect(end.status).toBe('cancelled');
      expect(end.error).toMatch(/Pausa troppo lunga/);
    } finally {
      d.pauseLimitMs = 10 * 60_000;
      await cmd(open[0]!, 'stop');
    }
  });

  it('permessi: un moderatore può fare debug e test, non ripristinare versioni né salvare', async () => {
    await call(s.base, sess, 'POST', '/api/v1/auth/users', { username: 'mod-debug', password: 'password-moderatore-9', role: 'moderator' });
    const mod = await login(s.base, 'mod-debug', 'password-moderatore-9');
    const a = await action({ name: 'per il moderatore', subActions: [setArg('x', 'y')] });
    const st = await call<DebugSessionDto>(s.base, mod, 'POST', `/api/v1/automation/actions/${a.id}/debug`, {});
    expect(st.status).toBe(202);
    expect((await call(s.base, mod, 'POST', `/api/v1/automation/actions/${a.id}/versions/1/restore`)).status).toBe(403);
    expect((await call(s.base, mod, 'PUT', `/api/v1/automation/drafts/${a.id}`, { def: {} })).status).toBe(403);
    expect((await call(s.base, mod, 'POST', `/api/v1/automation/templates/tpl-dice/apply`)).status).toBe(403);
  });

  it('riavvio durante una pausa: l’esecuzione risulta interrotta e non viene ripetuta', async () => {
    const n1 = setArg('a', 'b');
    const a = await action({ name: 'debug riavvio', maxAttempts: 3, subActions: [n1] });
    const st = (await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/debug`, { breakpoints: [n1.id] })).body;
    await pausedAt(st.runId, n1.id);
    await s.close();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);
    await new Promise((r) => setTimeout(r, 300));
    const list = await runs(a.id);
    expect(list.length).toBe(1);
    expect(['interrupted', 'cancelled']).toContain(list[0]!.status);
  });
});

describe('isolamento di prova e debug dalla live', () => {
  const dbg = (runId: string) => call<DebugSessionDto>(s.base, sess, 'GET', `/api/v1/automation/debug/${runId}`);
  const cmd = (runId: string, command: string) => call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/debug/${runId}`, { command });
  const startDbg = async (actionId: string, body: Record<string, unknown>) => {
    const r = await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${actionId}/debug`, body);
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    return r.body;
  };
  const ended = async (runId: string) => {
    await waitUntil(async () => !['running', 'paused'].includes((await dbg(runId)).body.status), 8000);
    return (await dbg(runId)).body;
  };
  const global = async (name: string) => (await call<{ persisted: { name: string; value: unknown }[] }>(s.base, sess, 'GET', '/api/v1/automation/globals')).body.persisted.find((g) => g.name === name)?.value;
  const queue = async (id: string) => (await call<{ id: string; paused: boolean; pending: number }[]>(s.base, sess, 'GET', '/api/v1/automation/queues')).body.find((q) => q.id === id)!;
  const counter = async (name: string) => (await call<{ name: string; value: number }[]>(s.base, sess, 'GET', '/api/v1/automation/counters')).body.find((c) => c.name === name)?.value;
  const eventCount = () => s.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n;
  const calls = { esterno: 0, stato: 0, puro: 0 };
  let fixture: { a: string; b: string; q: string; ids: Record<string, string> };

  beforeAll(async () => {
    const engine = s.sf.modules.automation.engine;
    // Tipi di un'integrazione: uno senza dichiarazione (trattato come esterno), uno di stato, uno puro.
    engine.register('isol.esterno', () => void calls.esterno++, { category: 'Isolamento', label: 'Esterno', params: [] });
    engine.register('isol.stato', () => void calls.stato++, { category: 'Isolamento', label: 'Stato', params: [], effect: 'state' });
    engine.register('isol.puro', (ctx) => void (calls.puro++, ctx.args.set('puro', 'sì')), { category: 'Isolamento', label: 'Puro', params: [], effect: 'none' });
    const q = (await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/queues/new', { name: 'live isolamento', blocking: true, paused: false })).body.id;
    const b = await action({ name: 'accodata dal debug', queueId: q, subActions: [setArg('x', 'y')] });
    const inlineChild = await action({ name: 'in linea isolamento', subActions: [node('core.global_set', { name: 'isol_inline', value: 'modificata', persisted: true, operation: 'set' }), setArg('dalInline', 'ok')] });
    const macro = await action({ name: 'macro isolamento', kind: 'macro', inputs: [{ name: 'v' }], outputs: ['out'], subActions: [node('counter.update', { name: 'isol_cnt', operation: 'add', value: '5' }), setArg('out', '%v%!')] });
    await call(s.base, sess, 'PUT', '/api/v1/automation/globals/isol_g', { value: 'prima', persisted: true });
    await call(s.base, sess, 'PUT', '/api/v1/automation/globals/isol_inline', { value: 'prima', persisted: true });
    await call(s.base, sess, 'PUT', '/api/v1/automation/counters/isol_cnt', { value: 1 });
    const ids: Record<string, string> = {};
    const n = (k: string, type: string, params: Record<string, unknown> = {}) => {
      const x = node(type, params);
      ids[k] = x.id;
      return x;
    };
    const a = await action({
      name: 'sotto prova',
      onError: 'continue',
      subActions: [
        n('arg', 'core.set_argument', { name: 'calcolo', value: '$math(2 + 3)$' }),
        n('if', 'logic.if', { left: '%calcolo%', op: 'eq', right: '5' }),
        n('globalGet', 'core.global_get', { name: 'isol_g', into: 'letta' }),
        n('globalSet', 'core.global_set', { name: 'isol_g', value: 'dopo', persisted: true, operation: 'set' }),
        n('counter', 'counter.update', { name: 'isol_cnt', operation: 'add', value: '1' }),
        n('pause', 'queue.pause', { queueId: q, paused: true }),
        n('enqueue', 'core.run_action', { actionId: b.id, wait: false }),
        n('inline', 'core.run_action', { actionId: inlineChild.id, wait: true }),
        n('macro', 'core.call_macro', { macroId: macro.id, inputs: '{"v":"m"}', prefix: '' }),
        n('custom', 'core.trigger_custom_event', { name: 'isolamento.prova', data: '{}' }),
        n('fetch', 'net.fetch', { url: 'http://127.0.0.1:9/', method: 'GET', into: 'r' }),
        n('chat', 'chat.send', { platform: 'twitch', message: 'non deve partire' }),
        n('obs', 'obs.set_scene', { scene: 'Scena live' }),
        n('fileWrite', 'file.write', { path: 'isolamento.txt', text: 'x' }),
        n('esterno', 'isol.esterno'),
        n('stato', 'isol.stato'),
        n('puro', 'isol.puro'),
      ],
    });
    fixture = { a: a.id, b: b.id, q, ids };
  });

  it('simulata (predefinita, anche per la Prova): nessun effetto su globali, contatori, code, eventi, file, chat, OBS, rete e integrazioni; logica e letture sì', async () => {
    const events0 = eventCount();
    const st = await startDbg(fixture.a, { breakpoints: [], step: false });
    expect(st.simulate).toBe(true);
    const end = await ended(st.runId);
    expect(end.status, end.error ?? '').toBe('done');
    // Stato di StreamForge invariato.
    expect(await global('isol_g')).toBe('prima');
    expect(await global('isol_inline')).toBe('prima');
    expect(await counter('isol_cnt')).toBe(1);
    expect((await queue(fixture.q)).paused).toBe(false);
    expect(await runs(fixture.b)).toHaveLength(0);
    expect(eventCount()).toBe(events0);
    expect(existsSync(join(dir, 'files', 'isolamento.txt'))).toBe(false);
    // Integrazioni: solo il tipo dichiarato "puro" è stato eseguito.
    expect(calls).toEqual({ esterno: 0, stato: 0, puro: 1 });
    // Esiti nella traccia: effetti simulati (anche dentro "in linea" e macro), il resto eseguito.
    const byId = new Map(end.trace.map((t) => [t.nodeId, t]));
    for (const k of ['globalSet', 'counter', 'pause', 'enqueue', 'custom', 'fetch', 'chat', 'obs', 'fileWrite', 'esterno', 'stato']) expect(byId.get(fixture.ids[k]!)?.outcome, k).toBe('simulated');
    for (const k of ['arg', 'if', 'globalGet', 'inline', 'macro', 'puro']) expect(byId.get(fixture.ids[k]!)?.outcome, k).toBe('ok');
    expect(end.trace.filter((t) => t.depth === 1 && t.outcome === 'simulated').map((t) => t.type).sort()).toEqual(['core.global_set', 'counter.update']);
    expect(end.args).toMatchObject({ calcolo: 5, letta: 'prima', dalInline: 'ok', out: 'm!', puro: 'sì' });
    expect(end.trace.some((t) => t.outcome === 'error')).toBe(false);
  });

  it('effetti reali solo su richiesta esplicita (simulate: false), registrati nell’audit', async () => {
    const st = await startDbg(fixture.a, { simulate: false });
    expect(st.simulate).toBe(false);
    const end = await ended(st.runId);
    expect(end.status).toBe('done'); // onError=continue: rete bloccata e chat/OBS non collegati falliscono senza fermare l'azione
    expect(await global('isol_g')).toBe('dopo');
    expect(await global('isol_inline')).toBe('modificata');
    expect(await counter('isol_cnt')).toBe(1 + 1 + 5);
    expect((await queue(fixture.q)).paused).toBe(true);
    expect(calls).toEqual({ esterno: 1, stato: 1, puro: 2 });
    expect(end.trace.some((t) => t.outcome === 'simulated')).toBe(false);
    const audit = s.sf.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'automation.debug_started%' ORDER BY at DESC, rowid DESC LIMIT 2");
    expect(audit.map((r) => r.action)).toEqual(['automation.debug_started_real_effects', 'automation.debug_started']);
    // Ripristino per i test successivi.
    await call(s.base, sess, 'PUT', `/api/v1/automation/queues/${fixture.q}`, { name: 'live isolamento', blocking: true, paused: false });
    await waitUntil(async () => (await queue(fixture.q)).pending === 0, 5000);
  });

  it('nessuna interferenza con le code live: la coda bloccante smaltisce gli eventi mentre il debug è in pausa; pausa, svuotamento e stop non si toccano a vicenda', async () => {
    const q = fixture.q;
    const first = setArg('dbg', 'uno');
    const inQueue = await action({ name: 'debug nella coda live', queueId: q, subActions: [first, setArg('dbg2', 'due')] });
    const live = await action({ name: 'live dalla coda', queueId: q, subActions: [node('core.delay', { ms: '5' })], triggers: [{ type: 'event.follow', criteria: {} }] });
    const st = await startDbg(inQueue.id, { breakpoints: [first.id] });
    await waitUntil(async () => (await dbg(st.runId)).body.status === 'paused');
    const lane = () => s.sf.ctx.queues.stats().find((x) => x.name === `automation:${q}`);
    // 20 eventi live nella stessa coda bloccante, con il debug fermo: tutti eseguiti, in ordine, nessuno saltato.
    for (let i = 0; i < 20; i++) follow(`isol${i}`);
    await waitUntil(async () => (await runs(live.id)).filter((r) => r.status === 'done').length === 20, 8000);
    expect((await runs(live.id)).every((r) => r.status === 'done')).toBe(true);
    // Il debug non compare tra le esecuzioni della lane né tra quelle in attesa della coda.
    expect(lane()?.running ?? 0).toBe(0);
    expect((await queue(q)).pending).toBe(0);
    expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE id = ? AND queue_id = '__debug'", [st.runId])!.n).toBe(1);
    // Pausa e svuotamento della coda live non toccano la sessione di debug.
    await call(s.base, sess, 'PUT', `/api/v1/automation/queues/${q}`, { name: 'live isolamento', blocking: true, paused: true });
    expect((await call<{ cancelled: number }>(s.base, sess, 'POST', `/api/v1/automation/queues/${q}/clear`)).body.cancelled).toBe(0);
    expect((await dbg(st.runId)).body.status).toBe('paused');
    await cmd(st.runId, 'continue');
    const end = await ended(st.runId);
    expect(end.status).toBe('done');
    expect(end.args).toMatchObject({ dbg: 'uno', dbg2: 'due' });
    // Fermare una sessione non annulla le esecuzioni live in attesa.
    await runNow(live.id);
    const st2 = await startDbg(inQueue.id, { breakpoints: [first.id] });
    await waitUntil(async () => (await dbg(st2.runId)).body.status === 'paused');
    await cmd(st2.runId, 'stop');
    expect((await ended(st2.runId)).status).toBe('cancelled');
    expect((await runs(live.id)).filter((r) => r.status === 'queued')).toHaveLength(1);
    await call(s.base, sess, 'PUT', `/api/v1/automation/queues/${q}`, { name: 'live isolamento', blocking: true, paused: false });
    await waitUntil(async () => (await runs(live.id)).filter((r) => r.status === 'done').length === 21, 5000);
  });
});

describe('editor visuale: round-trip attraverso l’API', () => {
  it('ogni azione salvata nel database (create da questi test e dai template) si apre come grafo e, salvata dal grafo, torna identica', async () => {
    const all = (await call<(ActionDef & { triggers: TriggerDef[] })[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body;
    expect(all.length).toBeGreaterThan(30);
    for (const a of all) {
      const r = toTree(toGraph(a, a.triggers));
      expect(r.ok, a.name).toBe(true);
      if (!r.ok) continue;
      expect(sameAction(r.action, a), a.name).toBe(true);
      // Salvato dall'editor (con le posizioni): il motore riceve lo stesso albero.
      const put = await call<ActionDef & { triggers: TriggerDef[] }>(s.base, sess, 'PUT', `/api/v1/automation/actions/${a.id}`, { ...r.action, triggers: r.triggers });
      expect(put.status, `${a.name}: ${JSON.stringify(put.body)}`).toBe(200);
      expect(sameAction(put.body, a), a.name).toBe(true);
      expect(put.body.layout && Object.keys(put.body.layout).length).toBe(toGraph(a, a.triggers).nodes.length);
      expect(stableJson(put.body.triggers.map(({ actionId: _x, ...t }) => t))).toBe(stableJson(a.triggers.map(({ actionId: _x, ...t }) => t)));
    }
  });
});
