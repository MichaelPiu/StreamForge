import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionRunDto } from '@streamforge/shared';
import { ApiError } from '../src/lib/api-error.ts';
import { api } from '../src/lib/api.ts';
import { AutomationsPage } from '../src/pages/AutomationsPage.tsx';
import { ModeBadge, RealEffectsDialog, RunReplay, askReal, cancelReal, confirmReal, failureOf, leaveReplay, onReplayChange, outcomeOf, replay, replayOps, replayRequest, replayState, runMode, type ReplayOp, type ReplayOutcome } from '../src/pages/automation/RunReplay.tsx';

// Step 4.6.2c.1d.3d — logica delle richieste con API simulate e rendering STATICO (react-dom/server).
// Non è un test di interazione: clic, focus, Esc e layout si verificano nel browser.

let n = 0;
/** Ogni esecuzione ha un id suo: lo stato delle richieste è per id e sopravvive ai componenti. */
const mk = (o: Record<string, unknown> = {}) => ({ id: `run-${++n}`, actionId: 'a1', actionName: 'Saluto', queueId: 'default', status: 'done', attempt: 1, source: 'debug:capo', mode: 'simulated', queuedAt: 1, startedAt: 1, finishedAt: 5, error: null, steps: 2, args: { segreto: 'valore-riservato' }, log: [], ...o }) as unknown as ActionRunDto;
const render = (el: ReactElement, qc = new QueryClient()) => renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, el));
const deferred = () => {
  let ok!: (v: unknown) => void;
  let ko!: (e: unknown) => void;
  const p = new Promise<unknown>((a, b) => ((ok = a), (ko = b)));
  return { p, ok, ko };
};
const buttons = (h: string) => [...h.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ''));

afterEach(() => vi.restoreAllMocks());

describe('modalità', () => {
  it('è quella del server; mancante o non riconosciuta vale sconosciuta, mai reale', () => {
    expect(runMode({ mode: 'simulated' })).toBe('simulated');
    expect(runMode({ mode: 'real' })).toBe('real');
    for (const mode of ['unknown', undefined, null, '', 'REAL', 'live', true, 1, {}]) expect(runMode({ mode })).toBe('unknown');
  });
  it('etichette scritte; nell’elenco «Reale» solo per le sessioni del debugger, nel dettaglio sempre', () => {
    const b = (o: object, compact: boolean) => render(createElement(ModeBadge, { run: mk(o), compact }));
    expect(b({}, true)).toContain('Simulata');
    expect(b({ mode: undefined, source: 'manual:capo' }, true)).toContain('Modalità sconosciuta');
    expect(b({ mode: 'real' }, true)).toContain('Reale');
    expect(b({ mode: 'real', source: 'manual:capo' }, true)).toBe('');
    expect(b({ mode: 'real', source: 'manual:capo' }, false)).toContain('Reale');
  });
  it('non si deduce da sorgente, stato, argomenti o traccia', () => {
    const r = mk({ mode: 'real', status: 'interrupted', args: { __executionMode: 'simulated' }, trace: [{ outcome: 'simulated' }] });
    expect(render(createElement(ModeBadge, { run: r }))).toContain('Reale');
    expect(replayOps(r)).toEqual(['requeue']);
  });
});

describe('azioni disponibili', () => {
  it('per modalità e stato: effetti reali solo a esecuzione conclusa', () => {
    for (const status of ['queued', 'running', 'done', 'failed', 'cancelled', 'interrupted']) {
      const over = status !== 'queued' && status !== 'running';
      expect(replayOps(mk({ status, mode: 'real' }))).toEqual(['requeue']);
      for (const mode of ['simulated', 'unknown', undefined, 'altro']) expect(replayOps(mk({ status, mode }))).toEqual(over ? ['simulate', 'run-real'] : ['simulate']);
    }
  });
  it('pulsanti e spiegazioni del dettaglio', () => {
    const b = (o: object) => buttons(render(createElement(RunReplay, { run: mk(o) })));
    expect(b({ mode: 'real' })).toEqual(['Riesegui']);
    expect(b({})).toEqual(['Riesegui la simulazione', 'Esegui con effetti reali…']);
    expect(b({ mode: 'unknown' })).toEqual(['Avvia una simulazione', 'Esegui con effetti reali…']);
    expect(b({ status: 'running' })).toEqual(['Riesegui la simulazione']);
    expect(render(createElement(RunReplay, { run: mk({ mode: undefined }) }))).toContain('non può stabilire');
    expect(render(createElement(RunReplay, { run: mk({ status: 'running' }) }))).toContain('solo a esecuzione conclusa');
  });
});

describe('richieste', () => {
  it('percorso e corpo di ogni operazione', () => {
    expect(replayRequest('r1', 'requeue')).toEqual({ path: '/api/v1/automation/runs/r1/requeue' });
    expect(replayRequest('r1', 'simulate')).toEqual({ path: '/api/v1/automation/runs/r1/requeue', body: { mode: 'simulated' } });
    expect(replayRequest('r1', 'run-real')).toEqual({ path: '/api/v1/automation/runs/r1/run-real', body: { confirm: true } });
  });
  it('Riesegui reale, simulazione da simulata e da sconosciuta: una richiesta ciascuna, esito dalla modalità restituita', async () => {
    const post = vi.fn(async (_p: string, body?: unknown) => ({ runId: 'x', mode: body ? 'simulated' : 'real' }));
    const real = mk({ mode: 'real' });
    expect(await replay(real, 'requeue', post)).toMatchObject({ kind: 'real', title: 'Esecuzione con effetti reali accodata' });
    expect(post.mock.calls).toEqual([[`/api/v1/automation/runs/${real.id}/requeue`, undefined]]);
    for (const mode of ['simulated', 'unknown']) {
      post.mockClear();
      const r = mk({ mode });
      expect(await replay(r, 'simulate', post)).toMatchObject({ kind: 'simulated', title: 'Simulazione avviata' });
      expect(post.mock.calls).toEqual([[`/api/v1/automation/runs/${r.id}/requeue`, { mode: 'simulated' }]]);
      expect(replayState(r.id)).toEqual({ confirming: false, busy: null, problem: null });
    }
  });
  it('un’operazione non ammessa per la riga non parte', async () => {
    const post = vi.fn(async () => ({}));
    expect(await replay(mk({}), 'requeue', post)).toBeNull();
    expect(await replay(mk({ mode: undefined }), 'requeue', post)).toBeNull();
    expect(await replay(mk({ mode: 'real' }), 'simulate', post)).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
  it('passa dal client esistente: sessione, CSRF e corpo JSON', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ runId: 'x', mode: 'real' })));
    const r = mk({});
    askReal(r);
    expect(await confirmReal(r, api.post)).toMatchObject({ kind: 'real' });
    expect(f).toHaveBeenCalledOnce();
    expect(f.mock.calls[0]).toEqual([`/api/v1/automation/runs/${r.id}/run-real`, expect.objectContaining({ method: 'POST', credentials: 'same-origin', body: '{"confirm":true}' })]);
  });
});

describe('conferma degli effetti reali', () => {
  it('nessuna richiesta all’apertura e all’annullamento; dopo l’annullamento la conferma non vale più', async () => {
    const post = vi.fn(async () => ({ runId: 'x', mode: 'real' }));
    const r = mk({});
    expect(await confirmReal(r, post)).toBeNull();
    askReal(r);
    expect(replayState(r.id).confirming).toBe(true);
    cancelReal(r.id);
    expect(replayState(r.id).confirming).toBe(false);
    expect(await confirmReal(r, post)).toBeNull();
    expect(post).not.toHaveBeenCalled();
    askReal(r);
    expect(await confirmReal(r, post)).toMatchObject({ kind: 'real' });
    expect(post.mock.calls).toEqual([[`/api/v1/automation/runs/${r.id}/run-real`, { confirm: true }]]);
  });
  it('non si apre per esecuzioni reali o non concluse; mentre è aperta non parte altro', async () => {
    for (const r of [mk({ mode: 'real' }), mk({ status: 'running' }), mk({ status: 'queued', mode: 'unknown' })]) {
      askReal(r);
      expect(replayState(r.id).confirming).toBe(false);
    }
    const post = vi.fn(async () => ({}));
    const r = mk({});
    askReal(r);
    expect(await replay(r, 'simulate', post)).toBeNull();
    expect(post).not.toHaveBeenCalled();
    leaveReplay(r.id);
    expect(replayState(r.id).confirming).toBe(false);
  });
  it('contenuto: automazione, originale, modalità, effetti, argomenti finali, versione attuale, differenze; nessun argomento', () => {
    const r = mk({ mode: 'unknown' });
    expect(render(createElement(RealEffectsDialog, { run: r }))).toBe('');
    askReal(r);
    const h = render(createElement(RealEffectsDialog, { run: r }));
    for (const t of ['role="dialog"', 'Saluto', r.id, 'Modalità sconosciuta', 'può agire davvero', 'argomenti finali', 'versione attuale', 'diverso dalla simulazione', 'scelte casuali']) expect(h).toContain(t);
    expect(h).not.toContain('valore-riservato');
    expect(buttons(h).filter(Boolean)).toEqual(['Annulla', 'Esegui con effetti reali']);
    cancelReal(r.id);
  });
});

describe('richieste duplicate', () => {
  it('due interazioni ravvicinate: una sola richiesta, anche prima di un nuovo rendering', async () => {
    const d = deferred();
    const post = vi.fn(() => d.p);
    const r = mk({});
    askReal(r);
    const first = confirmReal(r, post);
    expect(await confirmReal(r, post)).toBeNull();
    expect(await replay(r, 'simulate', post)).toBeNull();
    askReal(r);
    expect(replayState(r.id)).toEqual({ confirming: false, busy: 'run-real', problem: null });
    // Una copia nuova della riga (cronologia aggiornata) e la chiusura del dettaglio non sbloccano l'invio.
    leaveReplay(r.id);
    expect(await replay({ ...r }, 'simulate', post)).toBeNull();
    expect(post).toHaveBeenCalledOnce();
    const h = render(createElement(RunReplay, { run: { ...r } }));
    expect(h).toContain('Invio della richiesta con effetti reali');
    expect(h.match(/aria-disabled="true"/g)).toHaveLength(2);
    d.ok({ runId: 'x', mode: 'real' });
    expect(await first).toMatchObject({ kind: 'real' });
    expect(replayState(r.id).busy).toBeNull();
  });
  it('il blocco è per esecuzione e chi osserva viene avvisato', async () => {
    const d = deferred();
    const seen = vi.fn();
    const off = onReplayChange(seen);
    const a = mk({});
    const p = replay(a, 'simulate', () => d.p);
    expect(seen).toHaveBeenCalled();
    expect(await replay(mk({}), 'simulate', async () => ({ runId: 'y', mode: 'simulated' }))).toMatchObject({ kind: 'simulated' });
    d.ok({ runId: 'x', mode: 'simulated' });
    await p;
    off();
    seen.mockClear();
    askReal(a);
    cancelReal(a.id);
    expect(seen).not.toHaveBeenCalled();
  });
});

const OPS: ReplayOp[] = ['requeue', 'simulate', 'run-real'];
/** Rifiuti che il server dà prima di avviare: stato, codice, operazioni da cui possono arrivare, parte del testo mostrato. */
const REFUSALS: [number, string, ReplayOp[], string][] = [
  [400, 'invalid_input', OPS, 'non ha accettato'],
  [401, 'unauthenticated', OPS, 'accedi di nuovo'],
  [403, 'bad_origin', OPS, 'non è ammesso'],
  [403, 'csrf', OPS, 'ricarica la pagina'],
  [403, 'forbidden', OPS, 'permessi'],
  [404, 'not_found', OPS, 'non esiste più'],
  [404, 'module_disabled', OPS, 'disattivato'],
  [404, 'action_missing', ['run-real'], 'automazione non esiste'],
  [409, 'real_run', ['simulate'], 'non viene convertita'],
  [409, 'unknown_mode', ['requeue'], 'scegli esplicitamente'],
  [409, 'simulated_run', ['requeue'], 'è una simulazione'],
  [409, 'too_many', ['requeue', 'simulate'], 'troppe sessioni'],
  [409, 'already_real', ['run-real'], 'già effetti reali'],
  [409, 'run_not_finished', ['run-real'], 'non è ancora conclusa'],
  [429, 'rate_limited', OPS, 'attendi qualche secondo'],
];
const expectUncertain = (o: ReplayOutcome, why?: string) => {
  expect(o.kind, why).toBe('uncertain');
  expect(o.text, why).toContain('potrebbe essere partita');
  expect(o.text, why).toContain('Controlla la cronologia');
  expect(o.text, why).not.toMatch(/Non è stato avviato|fallita/);
};

describe('esiti', () => {
  it('conta la modalità restituita; una risposta poco chiara è incerta, non un successo', () => {
    expect(outcomeOf({ runId: 'x', mode: 'real' }).kind).toBe('real');
    expect(outcomeOf({ runId: 'x', mode: 'simulated' }).kind).toBe('simulated');
    for (const r of [null, undefined, {}, 'ok', { runId: 'x' }, { runId: 'x', mode: 'unknown' }, { runId: 'x', mode: 'live' }, { mode: 'real' }, { runId: '', mode: 'real' }]) expect(outcomeOf(r).kind).toBe('uncertain');
  });
  it('rifiuti confermati: coppia esatta di stato e codice, solo per le operazioni da cui può arrivare', () => {
    for (const [status, code, ops, text] of REFUSALS) {
      for (const op of OPS) {
        const o = failureOf(op, new ApiError(status, code, 'messaggio'));
        if (ops.includes(op)) {
          expect(o, `${op} ${code}`).toMatchObject({ kind: 'refused', title: 'Richiesta rifiutata' });
          expect(o.text).toContain(text);
          expect(o.text).toContain('Non è stato avviato nulla');
        } else expectUncertain(o, `${op} ${code}`);
      }
    }
  });
  it('codice riconosciuto con lo stato sbagliato: incerto', () => {
    for (const [status, code] of REFUSALS) for (const other of [200, 400, 401, 403, 404, 408, 409, 423, 429, 500, 502, 503]) if (other !== status) for (const op of OPS) expectUncertain(failureOf(op, new ApiError(other, code, 'messaggio')), `${other} ${code}`);
  });
  it('codice sconosciuto, simile, assente o di tipo non valido: incerto', () => {
    const codes = ['x', 'error', '', 'Forbidden', ' forbidden', 'forbidden ', 'forbidden_x', 'real_run,csrf', 'constructor', '__proto__', 'toString', undefined, null, 0, 409, true, {}, ['csrf'], ['real_run'], { toString: () => 'forbidden' }];
    for (const s of [400, 401, 403, 404, 409, 429]) for (const c of codes) for (const op of OPS) expectUncertain(failureOf(op, new ApiError(s, c as string, 'messaggio')), `${s} ${String(JSON.stringify(c))}`);
  });
  it('errore 5xx, stato inatteso, rete o risposta illeggibile: incerto, mai «non partita»', () => {
    for (const e of [new ApiError(500, 'internal_error', 'Errore interno'), new ApiError(502, 'x', 'x'), new ApiError(408, 'x', 'x'), new ApiError(423, 'keys_locked', 'x'), new ApiError(418, 'forbidden', 'x'), new TypeError('Failed to fetch'), new SyntaxError('JSON'), 'boh', null, { status: 403, code: 'forbidden', message: 'x' }]) for (const op of OPS) expectUncertain(failureOf(op, e));
  });
  it('risposte vere del client: rifiuto completo confermato; corpo vuoto, HTML, JSON estraneo o incompleto incerti, una sola richiesta', async () => {
    const ask = async (status: number, body: string | null) => {
      const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status }));
      const o = await replay(mk({}), 'simulate', api.post);
      expect(f).toHaveBeenCalledOnce();
      f.mockRestore();
      return o!;
    };
    const full = (statusCode: number, error: string) => JSON.stringify({ statusCode, error, message: 'Motivo' });
    expect(await ask(409, full(409, 'too_many'))).toMatchObject({ kind: 'refused' });
    expect(await ask(403, full(403, 'csrf'))).toMatchObject({ kind: 'refused' });
    for (const status of [403, 409]) for (const body of [null, '', '<html></html>', '{', 'null', '"csrf"', '[]', '{}', '{"message":"Motivo"}', '{"error":"altro","message":"Motivo"}', '{"error":["csrf"],"message":"Motivo"}', '{"error":"csrf"}', '{"error":"too_many"}', '{"error":"too_many","message":""}', '{"error":"too_many","message":null}']) expectUncertain(await ask(status, body), `${status} ${body}`);
    expectUncertain(await ask(500, full(500, 'internal_error')));
    expectUncertain(await ask(200, '{"mode":"simulated"}'));
  });
  it('409 sconosciuto: nessun nuovo tentativo né conversione; l’avviso resta dopo la chiusura, fino a una nuova richiesta', async () => {
    for (const op of ['simulate', 'run-real'] as const) {
      const post = vi.fn(async (_p: string, _b?: unknown) => Promise.reject(new ApiError(409, 'altro', 'x')));
      const r = mk({});
      if (op === 'run-real') askReal(r);
      expectUncertain((await (op === 'run-real' ? confirmReal(r, post) : replay(r, op, post)))!);
      const { path, body } = replayRequest(r.id, op);
      expect(post.mock.calls).toEqual([[path, body]]);
      leaveReplay(r.id);
      const h = render(createElement(RunReplay, { run: r }));
      expect(h).toContain('Esito incerto');
      expect(h).not.toContain('Non è stato avviato');
      expect(await replay(r, 'simulate', async () => ({ runId: 'x', mode: 'simulated' }))).toMatchObject({ kind: 'simulated' });
      expect(replayState(r.id).problem).toBeNull();
    }
  });
  it('dopo un 409 nessuna conversione né richiesta alternativa; il rifiuto si vede e sparisce chiudendo', async () => {
    const post = vi.fn(async () => Promise.reject(new ApiError(409, 'real_run', 'x')));
    const r = mk({ mode: 'unknown' });
    expect(await replay(r, 'simulate', post)).toMatchObject({ kind: 'refused' });
    expect(post).toHaveBeenCalledOnce();
    expect(render(createElement(RunReplay, { run: r }))).toContain('Richiesta rifiutata');
    leaveReplay(r.id);
    expect(replayState(r.id).problem).toBeNull();
  });
  it('run-real incerta: nessun nuovo tentativo, avviso conservato e ripetuto nella conferma, nuova richiesta solo esplicita', async () => {
    const post = vi.fn(async () => Promise.reject(new TypeError('rete')));
    const r = mk({});
    askReal(r);
    expect(await confirmReal(r, post)).toMatchObject({ kind: 'uncertain' });
    expect(post).toHaveBeenCalledOnce();
    leaveReplay(r.id);
    expect(render(createElement(RunReplay, { run: r }))).toContain('Esito incerto');
    expect(await confirmReal(r, post)).toBeNull();
    askReal(r);
    expect(render(createElement(RealEffectsDialog, { run: r }))).toContain('potresti ottenere due esecuzioni');
    expect(await confirmReal(r, async () => ({ runId: 'x', mode: 'real' }))).toMatchObject({ kind: 'real' });
    expect(replayState(r.id).problem).toBeNull();
  });
});

describe('pagina Automazioni', () => {
  it('si apre con le schede esistenti e senza richieste', () => {
    const f = vi.spyOn(globalThis, 'fetch');
    const h = render(createElement(AutomationsPage));
    for (const t of ['Azioni', 'Cronologia', 'Code', 'Eliminate']) expect(h).toContain(t);
    expect(f).not.toHaveBeenCalled();
  });
});
