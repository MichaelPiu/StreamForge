import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionDef, ActionRunDto, AutomationCompatReport, DebugSessionDto } from '@streamforge/shared';
import { resolveScriptTimeoutMs } from '../src/modules/automation/script.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Platform Completion, fase 1: sub-action «Esegui script» attraverso l'API HTTP e il motore reale
// (sandbox vera, nessuna simulazione del processo figlio).

let s: TestServer;
let sess: Session;
let dir: string;
let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}) => ({ id: `s${++seq}x`, type, enabled: true, params });
const script = (code: string, extra: Record<string, unknown> = {}) => node('core.script', { code, ...extra });

async function action(body: Record<string, unknown>) {
  const r = await call<ActionDef>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function runAndWait(id: string, args: Record<string, unknown> = {}): Promise<ActionRunDto> {
  const r = await call<{ runId: string }>(s.base, sess, 'POST', `/api/v1/automation/actions/${id}/run`, { args });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  const get = () => call<ActionRunDto>(s.base, sess, 'GET', `/api/v1/automation/runs/${r.body.runId}`);
  await waitUntil(async () => !['queued', 'running'].includes((await get()).body.status), 10_000);
  return (await get()).body;
}
const global = async (name: string) => (await call<{ persisted: { name: string; value: unknown }[] }>(s.base, sess, 'GET', '/api/v1/automation/globals')).body.persisted.find((g) => g.name === name)?.value;

beforeAll(async () => {
  dir = tempDir();
  s = await startServer({ dataDir: dir });
  sess = await login(s.base);
});
afterAll(async () => {
  await s.close();
  cleanup(dir);
});

describe('core.script nel motore delle automazioni', () => {
  it('legge argomenti e globali dichiarate, scrive argomenti, globali ammesse e il risultato', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/automation/globals/punteggio', { value: 10, persisted: true });
    await call(s.base, sess, 'PUT', '/api/v1/automation/globals/segreta', { value: 'no', persisted: true });
    const a = await action({
      name: 'script completo',
      subActions: [
        script('console.log("utente", args.user); sf.setArg("saluto", "ciao " + args.user); sf.setGlobal("punteggio", Number(globals.punteggio) + 5); return { visto: typeof globals.segreta, az: action.name };', {
          readGlobals: 'punteggio',
          writeGlobals: 'punteggio',
          into: 'out',
        }),
        node('core.set_argument', { name: 'dopo', value: '%saluto%/%out.az%' }),
      ],
    });
    const run = await runAndWait(a.id, { user: 'mario' });
    expect(run.status, run.error ?? '').toBe('done');
    expect(run.args).toMatchObject({ saluto: 'ciao mario', out: { visto: 'undefined', az: 'script completo' }, dopo: 'ciao mario/script completo' });
    expect(run.log?.some((l) => l.includes('script: utente mario'))).toBe(true);
    expect(await global('punteggio')).toBe(15);
  });

  it('i tipi JSON delle globali arrivano allo script senza conversioni', async () => {
    // L'API HTTP delle globali converte i numeri in testo (comportamento della 0.3.0, invariato);
    // qui il valore è scritto dal motore, come fanno le altre sub-action.
    s.sf.modules.automation.engine.setGlobal('tipi', { n: 2, b: true, l: [1, 'a'], z: null }, true);
    const a = await action({ name: 'tipi', subActions: [script('const g = globals.tipi; return [typeof g.n, typeof g.b, Array.isArray(g.l), g.z, g.n * 21];', { readGlobals: 'tipi', into: 't' })] });
    const run = await runAndWait(a.id);
    expect(run.status, run.error ?? '').toBe('done');
    expect(run.args?.t).toEqual(['number', 'boolean', true, null, 42]);
  });

  it('una globale non ammessa: errore, nessuna scrittura applicata (né globali né argomenti)', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/automation/globals/ammessa', { value: 'prima', persisted: true });
    const a = await action({ name: 'script negato', subActions: [script('sf.setArg("x", 1); sf.setGlobal("ammessa", "dopo"); sf.setGlobal("altra", 1);', { writeGlobals: 'ammessa' })] });
    const run = await runAndWait(a.id);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/"altra" non è tra le "Globali scrivibili"/);
    expect(await global('ammessa')).toBe('prima');
    expect(await global('altra')).toBeUndefined();
    expect(run.args?.x).toBeUndefined();
  });

  it('variabili interne (__) non leggibili né scrivibili; errori con numero di riga; tempo massimo', async () => {
    const bad = await call(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', name: 'interne', subActions: [script('return 1;', { readGlobals: '__segreto' })] });
    // Il nome è validato all'esecuzione: l'azione si salva ma lo script fallisce senza leggere nulla.
    if (bad.status === 201) {
      const run = await runAndWait((bad.body as ActionDef).id);
      expect(run.status).toBe('failed');
      expect(run.error).toMatch(/nome di variabile globale non valido/);
    } else expect(bad.status).toBe(400);
    const err = await action({ name: 'riga', subActions: [script('const a = 1;\n\nnull.x;')] });
    expect((await runAndWait(err.id)).error).toMatch(/^Script, riga 3: /);
    const slow = await action({ name: 'lento', subActions: [script('while (true) {}', { timeoutMs: 200 })] });
    const r = await runAndWait(slow.id);
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/Tempo massimo superato \(200 ms\)/);
  });

  it('senza timeoutMs usa il default (1000 ms, non 10 ms); con timeoutMs esplicito interrompe i cicli infiniti senza interrompere il prologo', async () => {
    // Lavoro sincrono > 30 ms dentro QuickJS: se il default venisse schiacciato a 10 ms fallirebbe.
    const workCode = 'let s = 0; const end = Date.now() + 35; while (Date.now() < end) { s += 1; } return s > 0;';
    const defRun = await action({ name: 'default timeout', subActions: [script(workCode, { into: 'ok' })] });
    const rDef = await runAndWait(defRun.id);
    expect(rDef.status, rDef.error ?? '').toBe('done');
    expect(rDef.args?.ok).toBe(true);

    const emptyTimeout = await action({ name: 'empty timeout', subActions: [script(workCode, { timeoutMs: '', into: 'ok' })] });
    const rEmpty = await runAndWait(emptyTimeout.id);
    expect(rEmpty.status, rEmpty.error ?? '').toBe('done');
    expect(rEmpty.args?.ok).toBe(true);

    // Con timeoutMs molto breve (20 ms), uno script valido completa (prologo non interrotto) e un ciclo infinito va in timeout.
    const fast = await action({ name: 'fast 20ms', subActions: [script('return Number(args.n) + 1;', { timeoutMs: 20, into: 'v' })] });
    const rFast = await runAndWait(fast.id, { n: 41 });
    expect(rFast.status, rFast.error ?? '').toBe('done');
    expect(rFast.args?.v).toBe(42);

    const inf = await action({ name: 'inf 20ms', subActions: [script('while (true) {}', { timeoutMs: 20 })] });
    const rInf = await runAndWait(inf.id);
    expect(rInf.status).toBe('failed');
    expect(rInf.error).toMatch(/Tempo massimo superato \(20 ms\)/);
  });

  it('limiti e casi limite di timeoutMs: 0, negativo, oltre 10000 e non numerico', async () => {
    // Verifica deterministica del parser (default 1000 ms, clamp [10, 10000]).
    expect(resolveScriptTimeoutMs('')).toBe(1000);
    expect(resolveScriptTimeoutMs('   ')).toBe(1000);
    expect(resolveScriptTimeoutMs('abc')).toBe(1000);
    expect(resolveScriptTimeoutMs('Infinity')).toBe(1000);
    expect(resolveScriptTimeoutMs('0')).toBe(10);
    expect(resolveScriptTimeoutMs('-50')).toBe(10);
    expect(resolveScriptTimeoutMs('99999')).toBe(10_000);
    expect(resolveScriptTimeoutMs('250')).toBe(250);

    // End-to-end: 0 e negativo vengono clampati a 10 ms (verificato dal messaggio di timeout effettivo).
    const zeroInf = await action({ name: 'timeout 0', subActions: [script('while (true) {}', { timeoutMs: 0 })] });
    const rZero = await runAndWait(zeroInf.id);
    expect(rZero.status).toBe('failed');
    expect(rZero.error).toMatch(/Tempo massimo superato \(10 ms\)/);

    const negInf = await action({ name: 'timeout negativo', subActions: [script('while (true) {}', { timeoutMs: -50 })] });
    const rNeg = await runAndWait(negInf.id);
    expect(rNeg.status).toBe('failed');
    expect(rNeg.error).toMatch(/Tempo massimo superato \(10 ms\)/);

    // End-to-end: valore non numerico usa il default (1000 ms, non 10 ms) e completa lavoro > 30 ms.
    const workCode = 'let s = 0; const end = Date.now() + 35; while (Date.now() < end) { s += 1; } return s > 0;';
    const nonNum = await action({ name: 'timeout non numerico', subActions: [script(workCode, { timeoutMs: 'abc', into: 'ok' })] });
    const rNonNum = await runAndWait(nonNum.id);
    expect(rNonNum.status, rNonNum.error ?? '').toBe('done');
    expect(rNonNum.args?.ok).toBe(true);

    // End-to-end: valore > 10000 viene clampato a 10000 ms senza errori di validazione o esecuzione.
    const overMax = await action({ name: 'timeout oltre massimo', subActions: [script('return 7;', { timeoutMs: 99_999, into: 'v' })] });
    const rOver = await runAndWait(overMax.id);
    expect(rOver.status, rOver.error ?? '').toBe('done');
    expect(rOver.args?.v).toBe(7);
  });

  it('in simulazione: senza globali scrivibili lo script gira; con globali scrivibili è simulato', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/automation/globals/simul', { value: 'prima', persisted: true });
    const pure = script('sf.setArg("calc", Number(args.n) * 3);');
    const eff = script('sf.setGlobal("simul", "dopo");', { writeGlobals: 'simul' });
    const a = await action({ name: 'script in prova', subActions: [pure, eff] });
    const st = await call<DebugSessionDto>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.id}/debug`, { args: { n: 7 }, breakpoints: [], step: false });
    expect(st.status, JSON.stringify(st.body)).toBe(202);
    expect(st.body.simulate).toBe(true);
    const dbg = () => call<DebugSessionDto>(s.base, sess, 'GET', `/api/v1/automation/debug/${st.body.runId}`);
    await waitUntil(async () => !['running', 'paused'].includes((await dbg()).body.status), 8000);
    const end = (await dbg()).body;
    expect(end.status, end.error ?? '').toBe('done');
    const by = new Map(end.trace.map((t) => [t.nodeId, t.outcome]));
    expect(by.get(pure.id)).toBe('ok');
    expect(by.get(eff.id)).toBe('simulated');
    expect(end.args).toMatchObject({ calc: 21 });
    expect(await global('simul')).toBe('prima');
  });

  it('codice oltre 64 KB rifiutato al salvataggio', async () => {
    const r = await call<{ error?: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', name: 'enorme', subActions: [script(`// ${'x'.repeat(64 * 1024)}`)] });
    expect(r.status).toBe(400);
  });

  it('versioni, esportazione e importazione conservano lo script; l’esportazione per la 0.2.0 lo esclude', async () => {
    const code = 'return Number(args.a) + 1; // versione 1';
    const a = await action({ name: 'script versionato', subActions: [script(code, { into: 'r' })] });
    const upd = await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${a.id}`, { ...a, subActions: [script(code.replace('1;', '2;'), { into: 'r' })] });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const versions = await call<{ version: number }[]>(s.base, sess, 'GET', `/api/v1/automation/actions/${a.id}/versions`);
    expect(versions.status).toBe(200);
    expect(versions.body.length).toBeGreaterThanOrEqual(2);

    const exp = await call<{ version: number; actions: ActionDef[] }>(s.base, sess, 'POST', '/api/v1/automation/export', { actionIds: [a.id] });
    expect(exp.status).toBe(200);
    expect(exp.body.actions[0]!.subActions[0]!.params.code).toBe('return Number(args.a) + 2; // versione 1');
    const imp = await call<{ actions: number; scriptsDisabled?: string[] }>(s.base, sess, 'POST', '/api/v1/automation/import', { bundle: exp.body, mode: 'copy' });
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    // Da file: l'azione con uno script arriva disattivata e il risultato lo dice.
    expect(imp.body.scriptsDisabled).toEqual(['script versionato']);
    const copy = (await call<ActionDef[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body.find((x) => x.name === 'script versionato' && x.id !== a.id)!;
    expect(copy.enabled).toBe(false);
    expect(copy.subActions[0]!.params.code).toBe('return Number(args.a) + 2; // versione 1');
    // Attivata dopo la lettura del codice: gira come l'originale.
    expect((await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${copy.id}`, { ...copy, enabled: true })).status).toBe(200);
    expect((await runAndWait(copy.id, { a: 40 })).args?.r).toBe(42);

    const chk = await call<AutomationCompatReport>(s.base, sess, 'POST', '/api/v1/automation/export/check', { actionIds: [a.id] });
    expect(chk.status).toBe(200);
    expect(chk.body.compatible).toBe(false);
    expect(chk.body.includedActions).toEqual([]);
    expect(chk.body.entries.find((e) => e.id === a.id)?.issues.length).toBeGreaterThan(0);
  });
});

describe('API di verifica e stato della sandbox', () => {
  it('verifica della sintassi: riga dell’errore; autenticazione e CSRF obbligatori', async () => {
    const ok = await call<{ ok: boolean }>(s.base, sess, 'POST', '/api/v1/automation/script/check', { code: 'return 1;' });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    const bad = await call<{ ok: boolean; error: { kind: string; line: number } }>(s.base, sess, 'POST', '/api/v1/automation/script/check', { code: 'let a = 1;\nlet = ;' });
    expect(bad.body.ok).toBe(false);
    expect(bad.body.error).toMatchObject({ kind: 'syntax', line: 2 });
    expect((await call(s.base, null, 'POST', '/api/v1/automation/script/check', { code: 'return 1;' })).status).toBe(401);
    expect((await call(s.base, { ...sess, csrf: 'sbagliato' }, 'POST', '/api/v1/automation/script/check', { code: 'return 1;' })).status).toBe(403);
    expect((await call(s.base, sess, 'POST', '/api/v1/automation/script/check', { code: 'x'.repeat(70_000) })).status).toBe(400);
    // La verifica compila soltanto: nessuna esecuzione.
    const noRun = await call<{ ok: boolean }>(s.base, sess, 'POST', '/api/v1/automation/script/check', { code: 'while (true) {}' });
    expect(noRun.body.ok).toBe(true);
  });

  it('stato: processo, avvii, esecuzioni; solo con autenticazione', async () => {
    const st = await call<{ running: boolean; starts: number; runs: number; memoryMb: number }>(s.base, sess, 'GET', '/api/v1/automation/script/status');
    expect(st.status).toBe(200);
    expect(st.body.starts).toBeGreaterThanOrEqual(1);
    expect(st.body.runs).toBeGreaterThan(0);
    expect(st.body.memoryMb).toBe(64);
    expect((await call(s.base, null, 'GET', '/api/v1/automation/script/status')).status).toBe(401);
  });
});
