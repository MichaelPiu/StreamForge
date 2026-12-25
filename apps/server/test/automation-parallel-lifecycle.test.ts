import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ActionDef, ActionRunDto, SubActionNode } from '@streamforge/shared';
import { currentOrigin } from '../src/core/origin.ts';
import { mapNotification } from '../src/integrations/twitch/connector.ts';
import type { AutomationDebugger } from '../src/modules/automation/debugger.ts';
import { type AutomationEngine, type RunCtx, BranchStopped, BreakSignal } from '../src/modules/automation/engine.ts';
import { ChannelRewardExclusivity } from '../src/modules/community/channel-rewards-exclusivity.ts';
import type { RewardRedemptionRow } from '../src/modules/community/channel-rewards-store.ts';
import { call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.2d.2e — ciclo di vita dei rami paralleli (P1–P13): un'esecuzione è conclusa solo quando lo sono tutti i suoi rami.
// Server, Event Bus, motore, code e debugger veri; solo i trasporti esterni sono spie. Nessuna attesa a tempo decide un esito: i
// rami si fermano su cancelli aperti dal test. `core.delay` con «gate:x» è interrompibile come quello vero; `chat.send` con
// «gate:x» è una richiesta già partita, che come quelle reali verso le piattaforme non si interrompe.

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, o: Partial<SubActionNode> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params, ...o });
const par = (...children: SubActionNode[]) => node('logic.group', { concurrent: true }, { children });
const ser = (...children: SubActionNode[]) => node('logic.group', {}, { children });
const attempt = (children: SubActionNode[], elseChildren: SubActionNode[] = []) => node('logic.try', {}, { children, elseChildren });
const wait = (g: string) => node('core.delay', { ms: `gate:${g}` });
const say = (message: string) => node('chat.send', { message, platform: 'twitch' });
const net = (g: string) => say(`gate:${g}`);
const fail = (message = 'boom') => node('core.fail', { message });
const brk = () => node('logic.break');
const manage = () => node('twitch.redemption_status', { status: 'FULFILLED' });
const count = (name: string) => node('counter.update', { name, value: 1 });
const setArg = (name: string, value: string) => node('core.set_argument', { name, value });
const macro = (macroId: string, prefix = '') => node('core.call_macro', { macroId, prefix });
const inline = (actionId: string) => node('core.run_action', { actionId, wait: true });

interface Internals {
  controllers: Map<string, AbortController>;
  actors: Map<string, string>;
  inflight: Set<unknown>;
  cancelRequested?: Set<string>;
  debugRuns?: Set<string>;
  lanes: Map<string, { running: number }>;
  handlers: Map<string, (ctx: RunCtx, p: Record<string, unknown>, n: SubActionNode) => unknown>;
}
interface Pauses { resume: unknown; pauseTimer: unknown; waiting?: Set<unknown> }

async function world(dataDir = tempDir('sf-par-')) {
  const srv = await startServer({ dataDir });
  const ctx = srv.sf.ctx;
  const { engine, debug } = srv.sf.modules.automation as unknown as { engine: AutomationEngine; debug: AutomationDebugger };
  const inner = engine as unknown as Internals;
  const store = engine.store;
  const gates = new Map<string, { p: Promise<void>; open: () => void; reject: (e: Error) => void; hits: number }>();
  const gate = (name: string) => {
    let g = gates.get(name);
    if (!g) {
      let open!: () => void;
      let reject!: (e: Error) => void;
      const p = new Promise<void>((a, b) => ((open = a), (reject = b)));
      p.catch(() => undefined);
      gates.set(name, (g = { p, open, reject, hits: 0 }));
    }
    return g;
  };
  const status = (id: string) => store.run(id, false)?.status;
  /** Effetti esterni compiuti, con lo stato della riga nell'istante in cui avvengono. */
  const effects: { what: string; run: string; row: string | undefined }[] = [];
  /** Sostituisce il gestore di un nodo (il motore vieta una seconda registrazione). */
  const replace = (type: string, h: (ctx: RunCtx, p: Record<string, unknown>, n: SubActionNode) => unknown) => void inner.handlers.set(type, h);
  const realDelay = inner.handlers.get('core.delay')!;
  replace('core.delay', (c, p, n) => {
    const ms = String(p.ms ?? '');
    if (!ms.startsWith('gate:')) return realDelay(c, p, n);
    const g = gate(ms.slice(5));
    g.hits++;
    return new Promise<void>((ok, no) => {
      const stop = () => no(c.signal.reason as Error);
      c.signal.addEventListener('abort', stop, { once: true });
      void g.p.then(() => (c.signal.removeEventListener('abort', stop), ok()), no);
    });
  });
  (ctx.integrations as unknown as { invoke: unknown }).invoke = async (_id: string, action: string, p: Record<string, unknown>) => {
    const run = currentOrigin()?.runId ?? '';
    const msg = String(p.message ?? '');
    const [kind, name, emit] = msg.split(':');
    if (kind === 'gate') {
      gate(name!).hits++;
      await gate(name!).p;
      if (emit) engine.publish({ platform: 'custom', type: 'custom', data: { name: emit } });
    } else effects.push({ what: action === 'chat.send' ? msg : action, run, row: status(run) });
    return {};
  };
  // 100 ms è il minimo ammesso dall'API. Con 1 ms la scadenza può cadere dentro `pump()`, che allora non arma la sveglia (difetto del motore già noto).
  const save = (id: string, subActions: SubActionNode[], o: Partial<ActionDef> = {}) =>
    store.saveAction({ id, name: id, group: '', queueId: 'default', enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 100, onError: 'stop', timeoutMs: 60_000, subActions, ...o } as ActionDef);
  const start = (id: string) => engine.enqueue(id, {}, 'manual:prova')!;
  const rewards = new ChannelRewardExclusivity(store, { event: (id) => ctx.bus.getEvent(id) });
  /** Avvio da un riscatto autentico. Il trigger poi si spegne: D-86 vede solo ciò che è vivo, non le definizioni. */
  const redeem = async (actionId: string) => {
    const red = `red-${++seq}`;
    store.saveTrigger({ id: 'tr', actionId, type: 'event.channel_points', enabled: true, criteria: { rewardId: 'rw' } });
    const e = ctx.bus.publish({
      ...mapNotification('channel.channel_points_custom_reward_redemption.add', { id: red, user_id: '7', user_login: 'anna', user_name: 'Anna', user_input: '', status: 'unfulfilled', broadcaster_user_id: '1001', redeemed_at: '2026-12-20T10:00:00Z', reward: { id: 'rw', title: 'T', cost: 1 } }, `m-${red}`, '1001')!,
      platform: 'twitch',
    }).event;
    const find = () => ctx.db.get<{ id: string }>('SELECT id FROM automation_runs WHERE source = ?', [`event:${e.id}:tr`]);
    await waitUntil(() => !!find());
    store.setTriggerEnabled('tr', false);
    const row = { platform: 'twitch', broadcasterId: '1001', redemptionId: red, rewardId: 'rw', applied: { targetActionId: null } } as unknown as RewardRedemptionRow;
    return { id: find()!.id, eventId: e.id, d86: () => rewards.inspect(row, e.id).status };
  };
  const settle = async () => {
    for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  };
  const hit = (g: string, n = 1) => waitUntil(() => gate(g).hits >= n);
  const ended = async (id: string): Promise<ActionRunDto> => {
    await waitUntil(() => !['queued', 'running'].includes(status(id)!));
    await settle();
    return store.run(id)!;
  };
  const open = async (...names: string[]) => {
    for (const n of names) gate(n).open();
    await settle();
  };
  const rows = (actionId: string) => ctx.db.all<{ id: string; status: string; attempt: number }>('SELECT id, status, attempt FROM automation_runs WHERE action_id = ? ORDER BY attempt, id', [actionId]);
  const done = (run: string) => effects.filter((x) => x.run === run).map((x) => x.what);
  const running = (q = 'default') => inner.lanes.get(q)?.running ?? 0;
  const marked = (id: string) => (store as unknown as { order: { started: Map<string, unknown> } }).order.started.has(id);
  const session = (id: string) => (debug as unknown as { sessions: Map<string, Pauses> }).sessions.get(id)!;
  const trace = (id: string, n: SubActionNode) => store.run(id)!.trace!.find((t) => t.nodeId === n.id);
  const queue = (id: string, o: { blocking?: boolean; paused?: boolean } = {}) => {
    store.saveQueue({ id, name: id, blocking: false, paused: false, ...o });
    engine.pump();
  };
  return { srv, dataDir, ctx, engine, inner, debug, store, gate, gates, effects, save, start, redeem, settle, hit, ended, open, rows, done, running, marked, session, trace, queue, status, replace };
}
type World = Awaited<ReturnType<typeof world>>;

let w: World;
beforeAll(async () => {
  w = await world();
});
afterAll(async () => {
  await w.srv.close();
  cleanup(w.dataDir);
});
afterEach(async () => {
  // Dopo ogni prova non resta nulla in memoria: esecuzioni, identità, richieste di annullamento, promesse.
  for (const g of w.gates.values()) g.open();
  w.gates.clear();
  await waitUntil(() => w.inner.controllers.size === 0 && w.inner.inflight.size === 0);
  await w.settle();
  // Si svuota prima di verificare: un errore qui non deve far fallire anche le prove successive.
  const late = w.effects.splice(0).filter((x) => x.row !== 'running');
  w.store.clearQueue('default');
  expect([w.inner.controllers.size, w.inner.actors.size, w.inner.inflight.size, w.inner.cancelRequested?.size ?? 0, w.inner.debugRuns?.size ?? 0]).toEqual([0, 0, 0, 0, 0]);
  expect(late).toEqual([]);
});

/** Esecuzione ancora viva: riga, corsia, segnale, E10 e D-86 concordano. */
const alive = (r: { id: string; d86?: () => string }) => {
  expect(w.status(r.id)).toBe('running');
  expect(w.inner.controllers.has(r.id)).toBe(true);
  expect(w.marked(r.id)).toBe(true);
  if (r.d86) expect(r.d86()).toBe('conflict');
};
const closed = (r: { id: string; d86?: () => string }, status: string) => {
  expect(w.status(r.id)).toBe(status);
  expect(w.marked(r.id)).toBe(false);
  if (r.d86) expect(r.d86()).toBe('clear');
};

describe('la riga si chiude solo con l’ultimo ramo (P1, P2, P5, invariante D-86/E10)', () => {
  it('1. tutti i rami terminano: in corso fino all’ultimo', async () => {
    w.save('s1', [par(ser(net('a'), say('a')), ser(net('b'), manage()))]);
    const r = await w.redeem('s1');
    await w.hit('b');
    await w.open('a');
    alive(r);
    await w.open('b');
    closed(r, 'done');
    expect(w.done(r.id)).toEqual(['a', 'twitch.redemption_status']);
  });

  const enders = [
    ['fallimento', () => fail(), 'failed', 'boom'],
    ['logic.break', () => brk(), 'done', null],
  ] as const;
  for (const [name, end, status, error] of enders) {
    for (const concurrent of [true, false]) {
      it(`${name === 'fallimento' ? 2 : 3}. ${name} in ${concurrent ? 'un’azione parallela' : 'un gruppo parallelo'}`, async () => {
        const kids = [ser(net('g'), say('mai'), manage()), end()];
        w.save('s2', concurrent ? kids : [par(...kids), say('dopo il gruppo')], { concurrent });
        const r = await w.redeem('s2');
        await w.hit('g');
        await w.settle();
        alive(r);
        await w.open('g');
        closed(r, status);
        expect(w.store.run(r.id)!.error ?? null).toBe(error);
        expect(w.done(r.id)).toEqual([]);
      });
    }
  }

  it('un ramo in attesa interrompibile si ferma subito', async () => {
    w.save('s2b', [par(ser(wait('g'), manage()), fail())]);
    const r = await w.redeem('s2b');
    const run = await w.ended(r.id);
    expect(w.gate('g').hits).toBe(1);
    expect(run.error).toBe('boom');
    closed(r, 'failed');
    await w.open('g');
    expect(w.done(r.id)).toEqual([]);
  });

  it('5. gruppo annidato: il fallimento interno ferma e attende anche i rami esterni', async () => {
    w.save('s5', [par(par(fail(), ser(net('dentro'), manage())), ser(net('fuori'), say('mai')))]);
    const r = await w.redeem('s5');
    await w.hit('dentro');
    await w.hit('fuori');
    await w.open('dentro');
    alive(r);
    await w.open('fuori');
    closed(r, 'failed');
    expect(w.done(r.id)).toEqual([]);
  });

  it('gruppo esterno che fallisce: si fermano anche i rami del gruppo interno', async () => {
    w.save('s5b', [par(par(ser(net('x'), manage()), wait('y')), ser(wait('z'), fail()))]);
    const r = await w.redeem('s5b');
    for (const g of ['x', 'y', 'z']) await w.hit(g);
    await w.open('z');
    alive(r);
    await w.open('x');
    closed(r, 'failed');
    expect(w.store.run(r.id)!.error).toBe('boom');
    expect(w.done(r.id)).toEqual([]);
  });

  it('i nodi dopo un gruppo riuscito partono solo a rami conclusi', async () => {
    w.save('s5c', [par(net('a'), say('b')), say('dopo')]);
    const id = w.start('s5c');
    await w.hit('a');
    await w.settle();
    expect(w.done(id)).toEqual(['b']);
    await w.open('a');
    expect(w.done(id)).toEqual(['b', 'dopo']);
  });

  it('errore sincrono di un gestore: stesso trattamento, nessuna promessa non gestita', async () => {
    const lost: unknown[] = [];
    const on = (e: unknown) => void lost.push(e);
    process.on('unhandledRejection', on);
    try {
      w.replace('core.comment', () => {
        throw new Error('sincrono');
      });
      w.save('s5d', [par(node('core.comment'), ser(net('g'), say('mai')), fail('altro'))]);
      const id = w.start('s5d');
      await w.hit('g');
      await w.settle();
      expect(w.status(id)).toBe('running');
      await w.open('g');
      expect(w.store.run(id)!).toMatchObject({ status: 'failed', error: 'sincrono' });
      expect(lost).toEqual([]);
    } finally {
      process.off('unhandledRejection', on);
      w.replace('core.comment', () => undefined);
    }
  });
});

describe('errori, log e traccia (P3, P4)', () => {
  it('4. il primo errore decide; il secondo resta nel log e nella traccia; il ramo fermato non è un errore', async () => {
    const first = fail('primo');
    const second = net('g');
    const stopped = wait('h');
    w.save('s4', [par(first, second, stopped)]);
    const id = w.start('s4');
    await w.hit('g');
    await w.settle();
    w.gate('g').reject(new Error('secondo'));
    const run = await w.ended(id);
    expect(run).toMatchObject({ status: 'failed', error: 'primo' });
    expect(run.log).toContain('✗ core.fail: primo');
    expect(run.log).toContain('✗ chat.send: secondo');
    expect(run.log).toContain('■ core.delay: Ramo interrotto: un altro ramo parallelo è terminato');
    expect(w.trace(id, first)).toMatchObject({ outcome: 'error', error: 'primo' });
    expect(w.trace(id, second)).toMatchObject({ outcome: 'error', error: 'secondo' });
    expect(w.trace(id, stopped)!.outcome).toBe('flow');
  });

  it('vale l’ordine nel tempo, non la posizione', async () => {
    w.save('s4b', [par(net('tardi'), ser(net('presto'), fail('presto')))]);
    const id = w.start('s4b');
    await w.hit('presto');
    await w.open('presto');
    w.gate('tardi').reject(new Error('tardi'));
    expect((await w.ended(id)).error).toBe('presto');
  });

  it('un errore dopo logic.break non cambia l’esito ma resta nel log', async () => {
    w.save('s4c', [par(brk(), net('g'))]);
    const id = w.start('s4c');
    await w.hit('g');
    await w.settle();
    w.gate('g').reject(new Error('tardivo'));
    const run = await w.ended(id);
    expect(run.status).toBe('done');
    expect(run.log).toContain('✗ chat.send: tardivo');
  });

  it('fine e durata della riga comprendono l’ultimo ramo, con gli argomenti scritti da un nodo già avviato', async () => {
    w.replace('core.comment', async (c) => {
      await w.gate('arg').p;
      c.args.set('tardivo', 'sì');
    });
    try {
      w.save('s4d', [par(fail(), node('core.comment'))]);
      const id = w.start('s4d');
      await waitUntil(() => w.status(id) === 'running');
      await w.settle();
      expect(w.store.run(id)!.finishedAt).toBeNull();
      await w.open('arg');
      const run = await w.ended(id);
      expect(run.args!.tardivo).toBe('sì');
      expect(run.finishedAt).not.toBeNull();
    } finally {
      w.replace('core.comment', () => undefined);
    }
  });
});

describe('macro, figlie, «Prova» e «Continua» (P6)', () => {
  it('8. macro parallela che fallisce: il chiamante attende i rami e fallisce', async () => {
    w.save('m1', [ser(net('g'), manage()), fail()], { kind: 'macro', concurrent: true });
    w.save('s8', [macro('m1'), say('mai')]);
    const r = await w.redeem('s8');
    await w.hit('g');
    await w.settle();
    alive(r);
    await w.open('g');
    closed(r, 'failed');
    expect(w.done(r.id)).toEqual([]);
  });

  it('8. break in una macro parallela: ferma solo la macro, le uscite arrivano, il chiamante prosegue dopo i rami', async () => {
    w.save('m2', [ser(net('g'), say('mai')), ser(setArg('esito', 'ok'), brk())], { kind: 'macro', concurrent: true, outputs: ['esito'] });
    w.save('s8b', [macro('m2', 'm_'), node('chat.send', { message: 'dopo %m_esito%', platform: 'twitch' })]);
    const id = w.start('s8b');
    await w.hit('g');
    await w.settle();
    expect(w.done(id)).toEqual([]);
    await w.open('g');
    expect(w.done(id)).toEqual(['dopo ok']);
    expect(w.status(id)).toBe('done');
  });

  it('break in una figlia parallela con attesa: il chiamante prosegue, con gli argomenti condivisi', async () => {
    w.save('f1', [ser(net('g'), say('mai')), ser(setArg('condiviso', 'sì'), brk())], { concurrent: true });
    w.save('s8c', [inline('f1'), node('chat.send', { message: 'dopo %condiviso%', platform: 'twitch' })]);
    const id = w.start('s8c');
    await w.hit('g');
    await w.settle();
    expect(w.done(id)).toEqual([]);
    await w.open('g');
    expect(w.done(id)).toEqual(['dopo sì']);
  });

  it('break dentro una macro o una figlia in un ramo: i fratelli esterni proseguono', async () => {
    w.save('m3', [brk(), say('mai')], { kind: 'macro' });
    w.save('f3', [brk(), say('mai')]);
    w.save('s8d', [par(macro('m3'), inline('f3'), ser(wait('g'), say('fratello')))]);
    const id = w.start('s8d');
    await w.hit('g');
    await w.settle();
    await w.open('g');
    expect(w.done(id)).toEqual(['fratello']);
    expect(w.status(id)).toBe('done');
  });

  it('9. figlia con attesa ancora attiva quando un fratello fallisce', async () => {
    w.save('f9', [net('g'), manage()]);
    w.save('s9', [par(inline('f9'), fail())]);
    const r = await w.redeem('s9');
    await w.hit('g');
    await w.settle();
    alive(r);
    await w.open('g');
    closed(r, 'failed');
    expect(w.done(r.id)).toEqual([]);
  });

  it('10. figlia accodata senza attesa: esecuzione propria, non fermata dal genitore', async () => {
    w.save('f10', [net('g'), manage()]);
    w.save('s10', [par(node('core.run_action', { actionId: 'f10', wait: false }), fail())]);
    const r = await w.redeem('s10');
    await w.ended(r.id);
    await w.hit('g');
    const child = w.rows('f10')[0]!;
    expect([w.status(r.id), w.status(child.id), r.d86()]).toEqual(['failed', 'running', 'conflict']);
    await w.open('g');
    expect(w.done(child.id)).toEqual(['twitch.redemption_status']);
    closed({ id: child.id, d86: r.d86 }, 'done');
  });

  it('«Prova» intorno a un gruppo: il rimedio parte dopo i rami, e l’azione continua', async () => {
    w.save('s11', [attempt([par(fail(), ser(net('g'), say('mai')))], [say('rimedio')]), say('dopo')]);
    const id = w.start('s11');
    await w.hit('g');
    await w.settle();
    expect(w.done(id)).toEqual([]);
    await w.open('g');
    expect(w.done(id)).toEqual(['rimedio', 'dopo']);
    expect(w.store.run(id)!).toMatchObject({ status: 'done' });
    expect(w.store.run(id)!.args).toMatchObject({ lastError: 'boom', lastErrorType: 'core.fail' });
  });

  it('un errore gestito dentro un ramo non tocca i fratelli', async () => {
    w.save('s12', [par(attempt([fail()], [say('rimedio')]), ser(wait('g'), say('fratello')))]);
    const id = w.start('s12');
    await w.hit('g');
    await w.settle();
    await w.open('g');
    expect(w.done(id)).toEqual(['rimedio', 'fratello']);
    expect(w.status(id)).toBe('done');
  });

  it('un ramo fermato dentro «Prova» non fa partire il proprio rimedio', async () => {
    w.save('s13', [par(attempt([wait('g')], [say('mai')]), ser(net('h'), fail()))]);
    const id = w.start('s13');
    await w.hit('g');
    await w.hit('h');
    await w.open('h');
    expect((await w.ended(id)).error).toBe('boom');
    expect(w.done(id)).toEqual([]);
  });

  it('«Continua dopo un errore»: nessun ramo si ferma', async () => {
    w.save('s14', [par(fail(), ser(wait('g'), say('fratello')))], { onError: 'continue' });
    const id = w.start('s14');
    await w.hit('g');
    await w.settle();
    await w.open('g');
    expect(w.done(id)).toEqual(['fratello']);
    expect(w.status(id)).toBe('done');
  });

  it('i rami dentro «Prova» sanno di esserlo: l’errore arriva al rimedio anche con «Continua dopo un errore»', async () => {
    w.save('s16', [attempt([par(fail(), wait('g'))], [say('rimedio')]), say('dopo')], { onError: 'continue' });
    const r = await w.ended(w.start('s16'));
    expect([r.status, w.done(r.id)]).toEqual(['done', ['rimedio', 'dopo']]);
  });

  it('«Prova» in un ramo non toglie «Continua dopo un errore» agli altri', async () => {
    w.save('s15', [attempt([wait('g')]), fail(), say('terzo')], { concurrent: true, onError: 'continue' });
    const id = w.start('s15');
    await w.hit('g');
    await w.settle();
    expect(w.status(id)).toBe('running');
    await w.open('g');
    expect(w.status(id)).toBe('done');
  });
});

describe('annullamento, timeout e precedenze (P7, P13)', () => {
  it('6. annullata: gli interrompibili si fermano, la richiesta partita si attende, nessun nodo nuovo', async () => {
    w.save('s6', [par(ser(net('g'), manage()), ser(wait('h'), say('mai')))]);
    const r = await w.redeem('s6');
    await w.hit('g');
    await w.hit('h');
    expect(w.engine.cancel(r.id)).toBe(true);
    await w.settle();
    alive(r);
    await w.open('g', 'h');
    closed(r, 'cancelled');
    expect(w.done(r.id)).toEqual([]);
  });

  it('l’annullamento arriva ai gruppi annidati', async () => {
    w.save('s6b', [par(par(wait('g'), par(wait('h'))), wait('i'))]);
    const id = w.start('s6b');
    for (const g of ['g', 'h', 'i']) await w.hit(g);
    w.engine.cancel(id);
    expect((await w.ended(id)).status).toBe('cancelled');
  });

  it('7. timeout con rami interrompibili: chiusa subito, con il nuovo tentativo previsto', async () => {
    w.save('s7', [par(wait('g'), wait('h'))], { timeoutMs: 1000, maxAttempts: 2, retryDelayMs: 300_000 });
    const id = w.start('s7');
    expect(await w.ended(id)).toMatchObject({ status: 'failed', error: 'Timeout dopo 1000 ms' });
    expect(w.rows('s7').map((x) => `${x.attempt}:${x.status}`)).toEqual(['1:failed', '2:queued']);
    w.store.clearQueue('default');
  });

  it('7. timeout con una richiesta non interrompibile: in corso fino alla sua fine', async () => {
    w.save('s7b', [par(ser(net('g'), manage()), wait('h'))], { timeoutMs: 1000 });
    const r = await w.redeem('s7b');
    await waitUntil(() => w.inner.controllers.get(r.id)?.signal.aborted === true);
    await w.settle();
    alive(r);
    await w.open('g');
    closed(r, 'failed');
    expect(w.store.run(r.id)!.error).toBe('Timeout dopo 1000 ms');
    expect(w.done(r.id)).toEqual([]);
  });

  const retried = (id: string) => w.rows(id).length > 1;
  const policy = { maxAttempts: 2, retryDelayMs: 300_000 };
  for (const [name, end] of [['errore', () => fail()], ['break', () => brk()]] as const) {
    it(`${name}, poi annullamento dell’utente: annullata, nessun nuovo tentativo, errore ancora leggibile`, async () => {
      w.save(`p1${name}`, [par(end(), net('g'))], policy);
      const id = w.start(`p1${name}`);
      await w.hit('g');
      await w.settle();
      expect(w.engine.cancel(id)).toBe(true);
      await w.open('g');
      const run = await w.ended(id);
      expect(run).toMatchObject({ status: 'cancelled', error: 'Annullata dall’utente' });
      expect(run.log!.includes('✗ core.fail: boom')).toBe(name === 'errore');
      expect(retried(`p1${name}`)).toBe(false);
    });

    it(`${name}, poi timeout: vale il timeout, con i nuovi tentativi previsti`, async () => {
      w.save(`p2${name}`, [par(end(), net('g'))], { ...policy, timeoutMs: 1000 });
      const id = w.start(`p2${name}`);
      await waitUntil(() => w.inner.controllers.get(id)?.signal.aborted === true);
      await w.open('g');
      const run = await w.ended(id);
      expect(run).toMatchObject({ status: 'failed', error: 'Timeout dopo 1000 ms' });
      expect(run.log!.includes('✗ core.fail: boom')).toBe(name === 'errore');
      expect(retried(`p2${name}`)).toBe(true);
      w.store.clearQueue('default');
    });
  }

  it('timeout, poi annullamento dell’utente: resta il timeout, ma nessun nuovo tentativo', async () => {
    w.save('p3', [par(net('g'), wait('h'))], { ...policy, timeoutMs: 1000 });
    const id = w.start('p3');
    await waitUntil(() => w.inner.controllers.get(id)?.signal.aborted === true);
    expect(w.engine.cancel(id)).toBe(true);
    await w.open('g');
    expect(await w.ended(id)).toMatchObject({ status: 'failed', error: 'Timeout dopo 1000 ms' });
    expect(retried('p3')).toBe(false);
  });

  it('annullamento dell’utente, poi errore proprio della richiesta: annullata, nessun nuovo tentativo', async () => {
    w.save('p4', [par(net('g'), wait('h'))], policy);
    const id = w.start('p4');
    await w.hit('g');
    w.engine.cancel(id);
    w.gate('g').reject(new Error('HTTP 500'));
    const run = await w.ended(id);
    expect(run.status).toBe('cancelled');
    expect(run.log).toContain('✗ chat.send: HTTP 500');
    expect(retried('p4')).toBe(false);
  });

  it('il solo arresto interno non è un annullamento: l’errore conserva i nuovi tentativi', async () => {
    w.save('p5', [par(fail(), wait('g'))], policy);
    const id = w.start('p5');
    expect((await w.ended(id)).status).toBe('failed');
    expect(retried('p5')).toBe(true);
    w.store.clearQueue('default');
  });

  it('blocco annidato fermato mentre una sua richiesta fallisce: l’errore proprio resta leggibile sul gruppo', async () => {
    const group = par(net('g'));
    w.save('p7', [par(group, fail())]);
    const id = w.start('p7');
    await w.hit('g');
    await w.settle();
    w.gate('g').reject(new Error('HTTP 500'));
    expect((await w.ended(id)).error).toBe('boom');
    expect(w.trace(id, group)).toMatchObject({ outcome: 'error', error: 'HTTP 500' });
  });

  it('arresto interno di un blocco annidato, poi annullamento: il motivo è quello esterno', async () => {
    w.save('p6', [par(par(ser(net('g'), say('mai')), wait('h')), fail())], policy);
    const id = w.start('p6');
    await w.hit('g');
    await w.settle();
    w.engine.cancel(id);
    await w.open('g');
    expect((await w.ended(id)).error).toBe('Annullata dall’utente');
    expect(retried('p6')).toBe(false);
  });
});

describe('nuovi tentativi e code (P8, P9)', () => {
  it('nessuna sovrapposizione tra tentativi, punti accreditati una volta, stessa radice della catena', async () => {
    w.save('r1', [par(ser(node('points.add', { user: 'twitch:r1', amount: 5 }), net('g'), count('r1')), ser(wait('h'), fail()))], { maxAttempts: 2 });
    w.start('r1');
    await w.hit('g');
    await w.open('h');
    // Con il primo ramo ancora vivo il secondo tentativo non esiste nemmeno.
    expect(w.rows('r1').map((x) => `${x.attempt}:${x.status}`)).toEqual(['1:running']);
    expect(w.gate('g').hits).toBe(1);
    await w.open('g');
    await waitUntil(() => w.rows('r1').length === 2 && w.rows('r1')[1]!.status === 'failed');
    expect(w.store.points('twitch:r1')).toBe(5);
  });

  it('le decisioni casuali di un ramo restano del tentativo e passano al successivo', async () => {
    const seen: unknown[] = [];
    w.replace('core.comment', (c) => void seen.push(c.args.get('n')));
    try {
      w.save('r2', [par(ser(node('core.random_number', { min: 1, max: 1_000_000, name: 'n' }), node('core.comment'), net('g')), ser(wait('h'), fail()))], { maxAttempts: 2 });
      w.start('r2');
      await w.hit('g');
      await w.open('h', 'g');
      await waitUntil(() => w.rows('r2').length === 2 && w.rows('r2')[1]!.status === 'failed');
      expect(seen).toHaveLength(2);
      expect(seen[0]).toBeDefined();
      expect(seen[1]).toBe(seen[0]);
    } finally {
      w.replace('core.comment', () => undefined);
    }
  });

  it('coda bloccante: la seconda esecuzione attende l’ultimo ramo della prima', async () => {
    w.queue('q1', { blocking: true });
    w.save('qa', [par(fail(), net('g'))], { queueId: 'q1' });
    w.save('qb', [say('b')], { queueId: 'q1' });
    w.start('qa');
    const b = w.start('qb');
    await w.hit('g');
    await w.settle();
    expect([w.status(b), w.running('q1')]).toEqual(['queued', 1]);
    await w.open('g');
    expect((await w.ended(b)).status).toBe('done');
    expect(w.running('q1')).toBe(0);
  });

  it('coda parallela: mai più di 16 esecuzioni con rami vivi', async () => {
    w.save('q2', [par(fail(), net('g'))]);
    for (let i = 0; i < 40; i++) w.start('q2');
    await w.hit('g', 16);
    await w.settle();
    expect([w.gate('g').hits, w.running()]).toEqual([16, 16]);
    await w.open('g');
    await waitUntil(() => w.rows('q2').every((x) => x.status === 'failed'));
    expect([w.gate('g').hits, w.running()]).toEqual([40, 0]);
  });

  it('coda sospesa e poi eliminata con un ramo vivo: l’esecuzione resta in corso e annullabile', async () => {
    w.queue('q3');
    w.save('q3a', [par(fail(), ser(net('g'), say('mai')))], { queueId: 'q3' });
    const id = w.start('q3a');
    await w.hit('g');
    w.queue('q3', { paused: true });
    w.store.deleteQueue('q3');
    w.engine.pump();
    await w.settle();
    expect(w.status(id)).toBe('running');
    expect(w.engine.cancel(id)).toBe(true);
    await w.open('g');
    expect((await w.ended(id)).status).toBe('cancelled');
  });

  it('una simulazione non passa a effetti reali finché un suo ramo è vivo', async () => {
    w.replace('core.comment', async () => {
      await w.gate('g').p;
    });
    try {
      w.save('q4', [par(ser(wait('h'), fail()), node('core.comment'))]);
      const id = w.debug.start('q4', {}, { breakpoints: [], step: false, user: 'admin', simulate: true }).runId;
      await w.hit('h');
      await w.open('h');
      expect(() => w.engine.runReal(id, () => undefined)).toThrow(expect.objectContaining({ code: 'run_not_finished' }));
      await w.open('g');
      expect((await w.ended(id)).status).toBe('failed');
      expect(w.rows('q4')).toHaveLength(1);
    } finally {
      w.replace('core.comment', () => undefined);
    }
  });
});

describe('identità, catena e protezione dai cicli', () => {
  it('un evento prodotto da un ramo che sta finendo conserva attore, catena e radice', async () => {
    w.save('der', [node('core.log', { message: 'x' })]);
    w.store.saveTrigger({ id: 'tder', actionId: 'der', type: 'event.custom', enabled: true, criteria: { name: 'derivato' } });
    w.save('i1', [par(fail(), say('gate:g:derivato'))]);
    const r = await w.redeem('i1');
    await w.hit('g');
    await w.settle();
    await w.open('g');
    await waitUntil(() => w.rows('der').length === 1);
    const child = w.store.runRaw(w.rows('der')[0]!.id)!;
    expect(child.args).toMatchObject({ __actor: 'twitch:anna', __chain: 1, __root: `event:${r.eventId}` });
  });

  it('un’azione che si riattiva da un ramo viene fermata dalla protezione', async () => {
    w.save('ciclo', [par(fail(), ser(say('gate:g:giro')))]);
    w.store.saveTrigger({ id: 'tciclo', actionId: 'ciclo', type: 'event.custom', enabled: true, criteria: { name: 'giro' } });
    const before = w.engine.loopGuardStats().blocked.self_trigger;
    try {
      w.start('ciclo');
      await w.hit('g');
      await w.settle();
      await w.open('g');
      await waitUntil(() => w.engine.loopGuardStats().blocked.self_trigger > before);
      await w.settle();
      expect(w.rows('ciclo')).toHaveLength(1);
    } finally {
      w.store.setActionEnabled('ciclo', false);
    }
  });
});

describe('pulizia dei segnali', () => {
  it('nessun ascoltatore resta sull’esecuzione, qualunque sia l’esito del blocco e con l’attesa vera', async () => {
    const seen: number[] = [];
    let blocks: AbortSignal[] = [];
    w.replace('core.comment', (c) => {
      const run = w.inner.controllers.get(c.runId)!.signal;
      if (c.signal === run) seen.push(getEventListeners(run, 'abort').length);
      else blocks.push(c.signal);
    });
    try {
      const c = () => node('core.comment');
      const t = () => node('core.delay', { ms: '1' });
      w.save('l1', [node('logic.repeat', { count: 20 }, { children: [par(c(), t(), par(t())), attempt([par(fail(), t())]), t()] }), c()]);
      const id = w.start('l1');
      expect((await w.ended(id)).status).toBe('done');
      expect(seen).toEqual([0]);
      expect(blocks).toHaveLength(20);
      expect(blocks.map((s) => getEventListeners(s, 'abort').length).every((n) => n === 0)).toBe(true);
    } finally {
      blocks = [];
      w.replace('core.comment', () => undefined);
    }
  });

  it('i segnali interni sono riconoscibili: arresto di un ramo e break sono tipi distinti', () => {
    expect(new BranchStopped()).not.toBeInstanceOf(BreakSignal);
    expect(new BreakSignal()).not.toBeInstanceOf(BranchStopped);
  });
});

describe('debugger (P12)', () => {
  const debug = (id: string, o: { breakpoints?: SubActionNode[]; step?: boolean; simulate?: boolean } = {}) =>
    w.debug.start(id, {}, { breakpoints: (o.breakpoints ?? []).map((n) => n.id), step: o.step ?? false, user: 'admin', simulate: o.simulate ?? false }).runId;
  const at = (id: string) => w.debug.state(id).pausedAt?.nodeId ?? null;
  const clean = (id: string) => {
    const s = w.session(id);
    expect([s.resume, s.pauseTimer, s.waiting?.size ?? 0]).toEqual([null, null, 0]);
  };

  for (const simulate of [false, true]) {
    it(`${simulate ? 12 : 11}. sessione ${simulate ? 'simulata' : 'reale'}: non finisce prima dei rami`, async () => {
      w.replace('core.comment', async () => {
        await w.gate('dbg').p;
      });
      try {
        w.save('d1', [par(ser(wait('h'), fail()), ser(node('core.comment'), say('mai')))]);
        const id = debug('d1', { simulate });
        await w.hit('h');
        await w.open('h');
        expect([w.status(id), w.debug.state(id).status]).toEqual(['running', 'running']);
        await w.open('dbg');
        await waitUntil(() => w.debug.state(id).status === 'failed');
        expect(w.status(id)).toBe('failed');
        expect(w.done(id)).toEqual([]);
        clean(id);
      } finally {
        w.replace('core.comment', () => undefined);
      }
    });
  }

  it('passo-passo: una pausa alla volta, ogni comando libera quella visibile', async () => {
    const a = say('A');
    const b = say('B');
    const g = par(a, b);
    w.save('d2', [g]);
    const id = debug('d2', { step: true });
    await w.settle();
    expect(at(id)).toBe(g.id);
    w.debug.command(id, 'step');
    await w.settle();
    expect([at(id), w.done(id)]).toEqual([a.id, []]);
    w.debug.command(id, 'step');
    await w.settle();
    expect([at(id), w.done(id)]).toEqual([b.id, ['A']]);
    w.debug.command(id, 'step');
    await waitUntil(() => w.debug.state(id).status === 'done');
    expect(w.done(id)).toEqual(['A', 'B']);
    clean(id);
  });

  it('continua: chi attende il turno si ferma ancora solo se ha un punto di interruzione', async () => {
    const [a, b, c] = [say('A'), say('B'), say('C')];
    w.save('d3', [par(a, b, c)]);
    const id = debug('d3', { breakpoints: [a, b, c] });
    await w.settle();
    expect(at(id)).toBe(a.id);
    w.debug.command(id, 'continue', [c.id]);
    await w.settle();
    expect([at(id), w.done(id)]).toEqual([c.id, ['A', 'B']]);
    w.debug.command(id, 'continue');
    await waitUntil(() => w.debug.state(id).status === 'done');
    clean(id);
  });

  it('ferma con più rami in pausa: annullata, nessun nodo parte, nulla resta in attesa', async () => {
    const kids = [say('A'), say('B'), say('C')];
    w.save('d4', [par(...kids)]);
    const id = debug('d4', { breakpoints: kids });
    await w.settle();
    w.debug.command(id, 'stop');
    await waitUntil(() => w.debug.state(id).status === 'cancelled');
    expect([w.status(id), w.done(id)]).toEqual(['cancelled', []]);
    clean(id);
  });

  it('un ramo che fallisce libera le pause degli altri rami del blocco, non quelle esterne', async () => {
    const [a, b, out] = [say('A'), say('B'), say('esterno')];
    w.save('d5', [par(attempt([par(a, b, ser(wait('g'), fail()))], [say('rimedio')]), ser(wait('h'), out))]);
    const id = debug('d5', { breakpoints: [a, b, out] });
    await w.hit('g');
    await w.settle();
    expect(at(id)).toBe(a.id);
    await w.open('h');
    await w.open('g');
    expect([at(id), w.done(id)]).toEqual([out.id, ['rimedio']]);
    w.debug.command(id, 'continue');
    await waitUntil(() => w.debug.state(id).status === 'done');
    expect(w.done(id)).toEqual(['rimedio', 'esterno']);
    clean(id);
  });

  it('un ramo in attesa del turno si libera subito se il suo blocco termina, senza toccare la pausa visibile', async () => {
    const [out, b] = [say('esterno'), say('B')];
    w.save('d8', [par(out, attempt([par(b, ser(wait('g'), fail()))], [say('rimedio')]))]);
    const id = debug('d8', { breakpoints: [out, b] });
    await w.hit('g');
    await w.settle();
    expect(at(id)).toBe(out.id);
    await w.open('g');
    expect([at(id), w.done(id)]).toEqual([out.id, ['rimedio']]);
    w.debug.command(id, 'continue');
    await waitUntil(() => w.debug.state(id).status === 'done');
    expect(w.done(id)).toEqual(['rimedio', 'esterno']);
    clean(id);
  });

  it('limite di pausa con rami in attesa: la sessione si ferma per intero', async () => {
    const kids = [say('A'), say('B')];
    w.save('d6', [par(...kids)]);
    const limit = w.debug.pauseLimitMs;
    w.debug.pauseLimitMs = 30;
    try {
      const id = debug('d6', { breakpoints: kids });
      await waitUntil(() => w.debug.state(id).status === 'cancelled');
      expect(w.debug.state(id).error).toBe('Pausa troppo lunga: sessione fermata');
      expect(w.done(id)).toEqual([]);
      clean(id);
    } finally {
      w.debug.pauseLimitMs = limit;
    }
  });

  it('una simulazione resta simulata in ogni ramo; durate mai negative con pause sovrapposte', async () => {
    const kids = [say('A'), say('B')];
    const g = par(...kids);
    w.save('d7', [g]);
    const id = debug('d7', { breakpoints: kids, simulate: true });
    await w.settle();
    await new Promise((r) => setTimeout(r, 30));
    w.debug.command(id, 'continue');
    await w.settle();
    expect(at(id)).toBe(kids[1]!.id);
    await new Promise((r) => setTimeout(r, 30));
    w.debug.command(id, 'continue');
    await waitUntil(() => w.debug.state(id).status === 'done');
    expect(w.done(id)).toEqual([]);
    expect(kids.map((n) => w.trace(id, n)!.outcome)).toEqual(['simulated', 'simulated']);
    expect(w.store.run(id)!.trace!.every((t) => t.ms >= 0 && t.at >= 0)).toBe(true);
    expect(w.store.runRaw(id)!.args.__executionMode).toBe('simulated');
    clean(id);
  });
});

describe('arresto del server (P11)', () => {
  it('attesa breve sufficiente: il ramo già avviato finisce, nessun nodo nuovo, poi la riga si chiude', async () => {
    const x = await world();
    try {
      x.save('z1', [par(fail(), ser(net('g'), say('mai')))]);
      const id = x.start('z1');
      await x.hit('g');
      await x.settle();
      const stopping = x.engine.stop();
      await x.settle();
      expect(x.status(id)).toBe('running');
      await x.open('g');
      await stopping;
      expect(x.status(id)).toBe('failed');
      expect(x.effects).toEqual([]);
    } finally {
      await x.srv.close();
      cleanup(x.dataDir);
    }
  });

  it('oltre i cinque secondi: la riga non viene chiusa ad arte e al riavvio risulta interrotta', async () => {
    const x = await world();
    x.save('z2', [par(fail(), ser(net('g'), say('mai')))]);
    const id = x.start('z2');
    await x.hit('g');
    await x.settle();
    const t = Date.now();
    await x.srv.close();
    expect(Date.now() - t).toBeGreaterThan(4500);
    x.gate('g').open();
    await x.settle();
    expect(x.effects).toEqual([]);
    const again = await world(x.dataDir);
    try {
      expect(again.status(id)).toBe('interrupted');
    } finally {
      await again.srv.close();
      cleanup(x.dataDir);
    }
  });
});

describe('annullamento durevole (P14)', () => {
  const KEY = '__cancelRequested';
  const retry = { maxAttempts: 2, retryDelayMs: 300_000 };
  const shapes = [['in sequenza', () => [net('g'), say('mai')]], ['in parallelo', () => [par(ser(net('g'), say('mai')), wait('h'))]]] as const;
  const raw = (x: World, id: string) => JSON.parse(x.ctx.db.get<{ args: string }>('SELECT args FROM automation_runs WHERE id = ?', [id])!.args) as Record<string, unknown>;
  const list = (x: World, action: string) => x.rows(action).map((r) => `${r.attempt}:${r.status}`);
  const begin = async (x: World, name: string, subActions: SubActionNode[], o: Partial<ActionDef> = retry) => {
    x.save(name, subActions, o);
    const id = x.start(name);
    await x.hit('g');
    await x.settle();
    return id;
  };

  describe('registrazione', () => {
    for (const [how, nodes] of shapes) {
      it(`${how}: prima la riga, poi il segnale, poi la conferma; la riga resta in corso`, async () => {
        const id = await begin(w, `c1 ${how}`, nodes());
        const before = raw(w, id);
        const seen: unknown[] = [];
        w.inner.controllers.get(id)!.signal.addEventListener('abort', () => seen.push(raw(w, id)[KEY], w.status(id)));
        expect(before).not.toHaveProperty(KEY);
        expect(w.engine.cancel(id)).toBe(true);
        expect(seen).toEqual([true, 'running']);
        // Solo la chiave in più: identità, catena, evento e chiavi restano come erano.
        expect(raw(w, id)).toEqual({ ...before, [KEY]: true });
        await w.settle();
        alive({ id });
        await w.open('g');
        await w.ended(id);
        expect(list(w, `c1 ${how}`)).toHaveLength(1);
        expect([raw(w, id)[KEY], w.store.run(id)!.args![KEY]]).toEqual([true, undefined]);
      });
    }

    it('ripetuta: ancora accettata, mai persa; a esecuzione conclusa rifiutata', async () => {
      const id = await begin(w, 'c2', [net('g')]);
      expect([w.engine.cancel(id), w.engine.cancel(id)]).toEqual([true, true]);
      expect(raw(w, id)[KEY]).toBe(true);
      await w.open('g');
      expect((await w.ended(id)).status).toBe('done');
      expect(w.engine.cancel(id)).toBe(false);
      expect(raw(w, id)[KEY]).toBe(true);
    });

    it('decisioni casuali e argomenti scritti dopo la richiesta non la cancellano', async () => {
      const id = await begin(w, 'c3', [node('core.random_number', { name: 'n', min: 1, max: 9 }), net('g')]);
      const drawn = raw(w, id).__decisions;
      expect(drawn).toBeTruthy();
      w.engine.cancel(id);
      expect(raw(w, id)).toMatchObject({ [KEY]: true, __decisions: drawn });
      expect(w.store.saveDecisions(id, '{"x":1}')).toBe(true);
      expect(raw(w, id)).toMatchObject({ [KEY]: true, __decisions: { x: 1 } });
      w.gate('g').reject(new Error('HTTP 500'));
      expect((await w.ended(id)).error).toBe('HTTP 500');
      expect([raw(w, id)[KEY], list(w, 'c3')]).toEqual([true, ['1:failed']]);
    });

    it('timeout, poi annullamento: registrato; il solo timeout o il solo arresto dei fratelli no', async () => {
      const a = await begin(w, 'c4', [net('g')], { ...retry, timeoutMs: 1000 });
      await waitUntil(() => w.inner.controllers.get(a)!.signal.aborted);
      expect(raw(w, a)).not.toHaveProperty(KEY);
      expect(w.engine.cancel(a)).toBe(true);
      expect(raw(w, a)[KEY]).toBe(true);
      w.gate('g').reject(new Error('HTTP 500'));
      await w.ended(a);
      expect(list(w, 'c4')).toEqual(['1:failed']);
      w.gates.clear();
      const b = await begin(w, 'c4b', [par(net('g'), fail())]);
      expect(raw(w, b)).not.toHaveProperty(KEY);
      await w.open('g');
      await w.ended(b);
      expect(raw(w, b)).not.toHaveProperty(KEY);
      expect(list(w, 'c4b')).toEqual(['1:failed', '2:queued']);
      expect(raw(w, w.rows('c4b')[1]!.id)).not.toHaveProperty(KEY);
    });

    it('scrittura fallita: nessuna conferma (500 dall’API), esecuzione intatta; poi si può ripetere', async () => {
      const id = await begin(w, 'c5', [net('g'), say('prosegue')]);
      const { signal } = w.inner.controllers.get(id)!;
      const s = await login(w.srv.base);
      const url = `/api/v1/automation/runs/${id}/cancel`;
      // Errore vero di SQLite sulla sola scrittura della richiesta.
      w.ctx.db.exec("CREATE TEMP TRIGGER guasto BEFORE UPDATE OF args ON automation_runs BEGIN SELECT RAISE(ABORT, 'disco pieno'); END");
      try {
        expect(() => w.engine.cancel(id)).toThrow('disco pieno');
        expect((await call(w.srv.base, s, 'POST', url)).status).toBe(500);
      } finally {
        w.ctx.db.exec('DROP TRIGGER guasto');
      }
      expect([signal.aborted, w.inner.cancelRequested!.size, w.status(id)]).toEqual([false, 0, 'running']);
      expect(raw(w, id)).not.toHaveProperty(KEY);
      expect(w.ctx.db.get('PRAGMA synchronous')).toEqual({ synchronous: 1 });
      expect(await call(w.srv.base, s, 'POST', url)).toMatchObject({ status: 200, body: { ok: true } });
      expect(signal.aborted).toBe(true);
      await w.open('g');
      await w.ended(id);
      expect(w.done(id)).toEqual([]);
    });

    it('dentro una transazione: rifiutata, perché un rollback la toglierebbe; vale anche per chi è in coda', async () => {
      const id = await begin(w, 'c6', [net('g')]);
      const waiting = w.store.createRun({ actionId: 'c6', actionName: 'c6', queueId: 'default', source: 'manual:prova', args: {}, notBefore: Date.now() + 300_000 })!;
      for (const x of [id, waiting]) {
        expect(() => w.ctx.db.transaction(() => w.engine.cancel(x))).toThrow('transazione');
        // Anche se chi chiama ignora l'errore e poi annulla tutto.
        expect(() => w.ctx.db.transaction(() => {
          try { w.engine.cancel(x); } catch { /* ignorato */ }
          throw new Error('rollback');
        })).toThrow('rollback');
      }
      expect([w.inner.controllers.get(id)!.signal.aborted, w.status(id), w.status(waiting)]).toEqual([false, 'running', 'queued']);
      expect(raw(w, id)).not.toHaveProperty(KEY);
      expect(w.engine.cancel(waiting)).toBe(true);
      expect(w.status(waiting)).toBe('cancelled');
    });

    it('la conferma attende il disco, poi il database torna al livello normale', async () => {
      const id = await begin(w, 'c7', [net('g')]);
      const levels: unknown[] = [];
      const { db } = w.ctx;
      const run = db.run.bind(db);
      db.run = (sql, p) => {
        if (sql.includes(KEY)) levels.push(db.get('PRAGMA synchronous'));
        return run(sql, p);
      };
      try {
        w.engine.cancel(id);
      } finally {
        db.run = run;
      }
      expect([levels, db.get('PRAGMA synchronous')]).toEqual([[{ synchronous: 2 }], { synchronous: 1 }]);
    });

    it('D-86, E10 e definizioni: l’annullata ancora al lavoro resta in conflitto e la prova di stabilità resta', async () => {
      w.save('c8', [net('g'), manage()]);
      const r = await w.redeem('c8');
      await w.hit('g');
      const order = (w.store as unknown as { order: { revision: bigint; started: Map<string, bigint> } }).order;
      const before = [order.revision, order.started.get(r.id)];
      expect(w.engine.cancel(r.id)).toBe(true);
      expect([order.revision, order.started.get(r.id)]).toEqual(before);
      alive(r);
      await w.open('g');
      await w.ended(r.id);
      closed(r, 'cancelled');
      expect(w.done(r.id)).toEqual([]);
    });
  });

  describe('la registrazione decide, il ripristino di SQLite no (P15)', () => {
    type Fault = 'full' | 'write' | 'restore';
    const level = () => w.ctx.db.get<{ synchronous: number }>('PRAGMA synchronous')!.synchronous;
    /** Guasti sulla connessione vera, solo durante `fn`. Restituisce gli avvisi emessi. */
    const broken = async (faults: Fault[], fn: () => unknown) => {
      const { db } = w.ctx;
      const exec = db.exec.bind(db);
      const seen: { code: string; message: string }[] = [];
      const on = (e: Error & { code?: string }) => { if (e.code?.startsWith('SF_CANCEL_')) seen.push({ code: e.code.slice(10), message: e.message }); };
      process.on('warning', on);
      if (faults.includes('write')) exec("CREATE TEMP TRIGGER guasto BEFORE UPDATE OF args ON automation_runs BEGIN SELECT RAISE(ABORT, 'guasto della scrittura'); END");
      db.exec = (sql) => {
        if (faults.includes('full') && /synchronous = (FULL|2)$/.test(sql)) throw new Error('guasto di FULL');
        if (faults.includes('restore') && /synchronous = (NORMAL|1)$/.test(sql)) throw new Error('guasto del ripristino');
        exec(sql);
      };
      try {
        await fn();
        await new Promise((r) => setImmediate(r));
      } finally {
        db.exec = exec;
        if (faults.includes('write')) exec('DROP TRIGGER guasto');
        process.off('warning', on);
      }
      return seen;
    };
    const post = async (id: string) => call<{ ok?: boolean; error?: string; message?: string }>(w.srv.base, await login(w.srv.base), 'POST', `/api/v1/automation/runs/${id}/cancel`);
    const codes = (x: { code: string }[]) => x.map((y) => y.code);
    afterEach(() => w.ctx.db.exec('PRAGMA synchronous = NORMAL'));

    it.each<[string, Fault[], boolean, string[], number]>([
      ['tutto riesce', [], true, [], 1],
      ['FULL fallisce', ['full'], false, ['SYNC_FULL'], 1],
      ['FULL e ripristino falliscono', ['full', 'restore'], false, ['SYNC_FULL', 'RESTORE_AFTER_FAILURE'], 1],
      ['la scrittura fallisce', ['write'], false, ['WRITE'], 1],
      ['il ripristino fallisce', ['restore'], true, ['RESTORE_AFTER_WRITE'], 2],
      ['scrittura e ripristino falliscono', ['write', 'restore'], false, ['WRITE', 'RESTORE_AFTER_FAILURE'], 2],
    ])('%s, poi il nodo in corso fallisce', async (name, faults, accepted, warned, left) => {
      const k = `p15 ${name}`;
      w.save(k, [node('core.random_number', { name: 'n', min: 1, max: 9 }), net('g'), say('mai')], retry);
      const id = w.engine.enqueue(k, { nota: 'riservata-123' }, 'manual:prova')!;
      await w.hit('g');
      await w.settle();
      const before = raw(w, id);
      const { signal } = w.inner.controllers.get(id)!;
      let answer!: Awaited<ReturnType<typeof post>>;
      const seen = await broken(faults, async () => { answer = await post(id); });
      expect([answer.status, answer.body.ok, answer.body.error]).toEqual(accepted ? [200, true, undefined] : [500, undefined, 'internal_error']);
      expect([signal.aborted, w.status(id), level()]).toEqual([accepted, 'running', left]);
      // Nient'altro cambia nella riga: identità, evento, catena, chiavi e decisioni.
      expect(before.__decisions).toBeTruthy();
      expect(raw(w, id)).toEqual(accepted ? { ...before, [KEY]: true } : before);
      expect(codes(seen)).toEqual(warned);
      for (const x of seen) {
        expect(x.message).toContain(id);
        expect(x.message).not.toContain('riservata-123');
      }
      w.gate('g').reject(new Error('HTTP 500'));
      expect(await w.ended(id)).toMatchObject({ status: 'failed', error: 'HTTP 500' });
      expect(list(w, k)).toEqual(accepted ? ['1:failed'] : ['1:failed', '2:queued']);
      expect(raw(w, id)[KEY]).toBe(accepted ? true : undefined);
    });

    it('l’errore restituito è quello della scrittura, non quello del ripristino; per FULL vale lo stesso', async () => {
      const id = await begin(w, 'p15e', [net('g')]);
      await broken(['write', 'restore'], () => expect(() => w.engine.cancel(id)).toThrow('guasto della scrittura'));
      await broken(['full', 'restore'], () => {
        w.ctx.db.exec('PRAGMA synchronous = OFF');
        expect(() => w.engine.cancel(id)).toThrow('guasto di FULL');
      });
    });

    it('ripristino fallito, poi tempo scaduto: nessun nuovo tentativo', async () => {
      const id = await begin(w, 'p15t', [net('g')], { ...retry, timeoutMs: 1000 });
      const abort = w.inner.controllers.get(id)!;
      const started = Date.now();
      await broken(['restore'], () => expect(w.engine.cancel(id)).toBe(true));
      await waitUntil(() => Date.now() - started > 1100);
      expect([abort.signal.aborted, w.status(id)]).toEqual([true, 'running']);
      w.gate('g').reject(new Error('HTTP 500'));
      await w.ended(id);
      expect([list(w, 'p15t'), raw(w, id)[KEY]]).toEqual([['1:failed'], true]);
    });

    it('l’annullamento successivo, anche ripetuto, toglie il FULL rimasto; vale anche per chi è in coda', async () => {
      const id = await begin(w, 'p15n', [net('g')]);
      for (const again of [() => w.engine.cancel(id), () => w.engine.cancel(w.store.createRun({ actionId: 'p15n', actionName: 'p15n', queueId: 'default', source: 'manual:prova', args: {}, notBefore: Date.now() + 300_000 })!)]) {
        expect(codes(await broken(['restore'], () => expect(w.engine.cancel(id)).toBe(true)))).toEqual(['RESTORE_AFTER_WRITE']);
        // Un secondo guasto non fa dimenticare il livello da ripristinare.
        await broken(['restore'], () => expect(w.engine.cancel(id)).toBe(true));
        expect(level()).toBe(2);
        expect(await broken([], () => expect(again()).toBe(true))).toEqual([]);
        expect([level(), raw(w, id)[KEY]]).toEqual([1, true]);
      }
    });

    it('un livello scelto dall’applicazione non si abbassa; uno inferiore si alza e poi torna com’era', async () => {
      const id = await begin(w, 'p15l', [net('g')]);
      const { db } = w.ctx;
      const run = db.run.bind(db);
      const during: number[] = [];
      db.run = (sql, p) => {
        if (sql.includes(KEY)) during.push(level());
        return run(sql, p);
      };
      try {
        for (const l of [0, 1, 2, 3]) {
          db.exec(`PRAGMA synchronous = ${l}`);
          expect([w.engine.cancel(id), level()]).toEqual([true, l]);
        }
        // Residuo di un guasto, poi una scelta diversa dell'applicazione: vale la scelta.
        db.exec('PRAGMA synchronous = NORMAL');
        await broken(['restore'], () => w.engine.cancel(id));
        db.exec('PRAGMA synchronous = EXTRA');
        expect([w.engine.cancel(id), level()]).toEqual([true, 3]);
        db.exec('PRAGMA synchronous = FULL');
        expect([w.engine.cancel(id), level()]).toEqual([true, 2]);
      } finally {
        db.run = run;
      }
      expect(during).toEqual([2, 2, 2, 3, 2, 3, 2]);
    });

    it('un guasto della diagnostica non cambia l’esito', async () => {
      const id = await begin(w, 'p15d', [net('g')]);
      const emit = process.emitWarning;
      process.emitWarning = () => { throw new Error('guasto dei log'); };
      try {
        await broken(['restore'], () => expect(w.engine.cancel(id)).toBe(true));
        await broken(['write'], () => expect(() => w.engine.cancel(id)).toThrow('guasto della scrittura'));
      } finally {
        process.emitWarning = emit;
      }
      expect([w.inner.controllers.get(id)!.signal.aborted, raw(w, id)[KEY]]).toEqual([true, true]);
    });

    it('in una transazione aperta: rifiutata senza toccare la configurazione', async () => {
      const id = await begin(w, 'p15x', [net('g')]);
      const seen = await broken(['full', 'restore'], () => expect(() => w.ctx.db.transaction(() => w.engine.cancel(id))).toThrow('transazione'));
      expect([seen, level(), w.inner.controllers.get(id)!.signal.aborted]).toEqual([[], 1, false]);
      expect(raw(w, id)).not.toHaveProperty(KEY);
    });

    it('D-86 ed E10 dopo un ripristino fallito: ancora in conflitto fino alla fine vera', async () => {
      w.save('p15c', [net('g'), manage()]);
      const r = await w.redeem('p15c');
      await w.hit('g');
      const order = (w.store as unknown as { order: { revision: bigint; started: Map<string, bigint> } }).order;
      const before = [order.revision, order.started.get(r.id)];
      const args = raw(w, r.id);
      await broken(['restore'], () => expect(w.engine.cancel(r.id)).toBe(true));
      expect([order.revision, order.started.get(r.id)]).toEqual(before);
      expect(raw(w, r.id)).toEqual({ ...args, [KEY]: true });
      alive(r);
      await w.open('g');
      await w.ended(r.id);
      closed(r, 'cancelled');
      expect(w.done(r.id)).toEqual([]);
    });
  });

  describe('la chiave è solo del motore', () => {
    it('argomenti di avvio, eventi, nodi, macro e figlie non la scrivono; le figlie accodate non la ereditano', async () => {
      w.save('m1', [setArg(KEY, 'true')], { kind: 'macro', outputs: [KEY] } as Partial<ActionDef>);
      w.save('k1f', [say('figlia')]);
      // Come nascono le righe: a esecuzione conclusa il motore le ha già ripulite, ma un arresto prima le troverebbe così.
      const born: Record<string, boolean> = {};
      const create = w.store.createRun.bind(w.store);
      w.store.createRun = (r) => {
        born[r.actionId] = (born[r.actionId] ?? false) || KEY in r.args;
        return create(r);
      };
      w.save('k1', [setArg(KEY, 'true'), macro('m1'), node('core.run_action', { actionId: 'k1f', wait: false }), fail()], retry);
      const id = w.engine.enqueue('k1', { [KEY]: true }, 'manual:prova')!;
      expect(raw(w, id)).not.toHaveProperty(KEY);
      await w.ended(id);
      await waitUntil(() => w.rows('k1f')[0]?.status === 'done');
      expect(raw(w, id)).not.toHaveProperty(KEY);
      expect(raw(w, w.rows('k1f')[0]!.id)).not.toHaveProperty(KEY);
      // Falsificarla negli argomenti non toglie il nuovo tentativo previsto.
      expect(list(w, 'k1')).toEqual(['1:failed', '2:queued']);
      expect(raw(w, w.rows('k1')[1]!.id)).not.toHaveProperty(KEY);
      w.save('k2', [say('evento')]);
      w.store.saveTrigger({ id: 'tk', actionId: 'k2', type: 'event.custom', enabled: true, criteria: {} });
      w.engine.publish({ platform: 'custom', type: 'custom', data: { name: 'k', [KEY]: true } });
      await waitUntil(() => w.rows('k2')[0]?.status === 'done');
      w.store.setTriggerEnabled('tk', false);
      expect(raw(w, w.rows('k2')[0]!.id)).not.toHaveProperty(KEY);
      w.store.createRun = create;
      expect(born).toEqual({ k1: false, k1f: false, k2: false });
    });

    it('figlia accodata da un’esecuzione annullata: parte pulita', async () => {
      w.save('k3f', [say('figlia')]);
      w.replace('core.comment', async (c) => {
        w.gate('g').hits++;
        await w.gate('g').p;
        w.engine.enqueueChained(c, 'k3f');
      });
      const id = await begin(w, 'k3', [node('core.comment')]);
      w.engine.cancel(id);
      await w.open('g');
      await w.ended(id);
      await waitUntil(() => w.rows('k3f')[0]?.status === 'done');
      expect([raw(w, id)[KEY], raw(w, w.rows('k3f')[0]!.id)[KEY]]).toEqual([true, undefined]);
    });

    it('riga in coda di una versione precedente con quel nome tra gli argomenti: tentativi propri, senza la chiave', async () => {
      w.save('k6', [fail()], retry);
      const id = w.store.createRun({ actionId: 'k6', actionName: 'k6', queueId: 'default', source: 'manual:prova', args: { [KEY]: true } })!;
      w.engine.pump();
      await w.ended(id);
      expect(list(w, 'k6')).toEqual(['1:failed', '2:queued']);
      for (const r of w.rows('k6')) expect(raw(w, r.id)).not.toHaveProperty(KEY);
    });

    it('Riesegui di un’annullata: esecuzione nuova, senza la richiesta e con i propri tentativi', async () => {
      const id = await begin(w, 'k4', [net('g'), fail()]);
      w.engine.cancel(id);
      await w.open('g');
      expect((await w.ended(id)).status).toBe('cancelled');
      const again = w.engine.requeue(id)!;
      expect(raw(w, again)).not.toHaveProperty(KEY);
      expect((await w.ended(again)).status).toBe('failed');
      expect(raw(w, again)).not.toHaveProperty(KEY);
      expect(list(w, 'k4').sort()).toEqual(['1:cancelled', '1:failed', '2:queued']);
    });

    for (const simulate of [true, false]) {
      it(`debugger ${simulate ? 'simulato' : 'reale'}: annullata come prima, modalità conservata, niente nella riga`, async () => {
        w.save('k5', [node('core.comment'), say('mai')], retry);
        w.replace('core.comment', async () => {
          w.gate('g').hits++;
          await w.gate('g').p;
        });
        const { runId } = w.debug.start('k5', { [KEY]: true }, { breakpoints: [], step: false, user: 'admin', simulate });
        await w.hit('g');
        expect(w.debug.command(runId, 'stop').status).toBe('running');
        expect(raw(w, runId)).not.toHaveProperty(KEY);
        await w.open('g');
        const run = await w.ended(runId);
        expect([run.status, run.mode, w.done(runId)]).toEqual(['cancelled', simulate ? 'simulated' : 'real', []]);
        expect(raw(w, runId)).not.toHaveProperty(KEY);
        expect(w.rows('k5').filter((r) => r.attempt > 1)).toEqual([]);
      });
    }
  });

  describe('arresto ordinato e riavvio', () => {
    it('oltre i cinque secondi: annullate mai ripetute, in sequenza e in parallelo; le altre e il debugger come prima', async () => {
      const x = await world();
      try {
        const ids: Record<string, string> = {};
        for (const [how, nodes] of shapes) for (const cancelled of [true, false]) {
          const k = `${how}${cancelled ? ' annullata' : ''}`;
          x.save(k, nodes(), retry);
          ids[k] = x.start(k);
        }
        x.save('sessione', [net('g')], retry);
        const dbg = x.debug.start('sessione', {}, { breakpoints: [], step: false, user: 'admin', simulate: false }).runId;
        await x.hit('g', 5);
        await x.settle();
        for (const k of Object.keys(ids)) if (k.endsWith('annullata')) expect(x.engine.cancel(ids[k]!)).toBe(true);
        // Il debugger non è atteso all'arresto (difetto separato): qui si guarda solo che cosa resta scritto.
        const t = Date.now();
        await x.srv.close();
        expect(Date.now() - t).toBeGreaterThan(4500);
        const y = await world(x.dataDir);
        try {
          for (const [k, id] of Object.entries(ids)) {
            const cancelled = k.endsWith('annullata');
            expect([k, y.rows(k).length, y.status(id), raw(y, id)[KEY]]).toEqual([k, cancelled ? 1 : 2, 'interrupted', cancelled ? true : undefined]);
            expect(y.store.run(id)!.error).toBe(cancelled ? 'Interrotta dal riavvio del server e non ripresa: annullamento già richiesto dall’utente' : 'Interrotta dal riavvio del server');
          }
          expect([y.status(dbg), raw(y, dbg)[KEY], y.rows('sessione').length]).toEqual(['interrupted', undefined, 1]);
        } finally {
          await y.srv.close();
        }
      } finally {
        cleanup(x.dataDir);
      }
    }, 20_000);
  });

  describe('processo terminato davvero (SIGKILL), ripresa in un altro processo', () => {
    /** Processo figlio con server, motore e database veri. `point`: dove si uccide da solo; senza, riapre il database e stampa le righe. */
    const child = (dir: string, how: string, point: string | null) => {
      const href = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
      const file = join(dir, `figlio-${point ?? 'ripresa'}.mts`);
      const nodes = how === 'in sequenza' ? 'a' : `{ id: 'p', type: 'logic.group', enabled: true, params: { concurrent: true }, children: [a, { id: 'b', type: 'core.delay', enabled: true, params: { ms: '60000' } }] }`;
      writeFileSync(file, `
        import { startServer } from ${href('./helpers.ts')};
        const point = ${JSON.stringify(point)};
        const die = (p) => { if (p === point) process.kill(process.pid, 'SIGKILL'); };
        const srv = await startServer({ dataDir: ${JSON.stringify(dir)} });
        const { engine } = srv.sf.modules.automation;
        const say = (o) => process.stdout.write('@' + JSON.stringify(o) + '\\n');
        if (!point) {
          say(srv.sf.ctx.db.all("SELECT attempt, status, json_extract(args, '$.${KEY}') AS k FROM automation_runs ORDER BY attempt"));
          await srv.close();
          process.exit(0);
        }
        let open;
        const gate = new Promise((r) => (open = r));
        engine.handlers.set('chat.send', () => gate);
        const { store } = engine;
        const request = store.requestCancel.bind(store);
        store.requestCancel = (x) => { die('prima della registrazione'); const r = request(x); die('dopo la registrazione'); return r; };
        const exec = srv.sf.ctx.db.exec.bind(srv.sf.ctx.db);
        srv.sf.ctx.db.exec = (q) => { if (point === 'ripristino fallito' && /synchronous = (NORMAL|1)$/.test(q)) throw new Error('guasto del ripristino'); exec(q); };
        const finish = store.finishRun.bind(store);
        store.finishRun = (...a) => { die('durante la conclusione'); finish(...a); die('dopo la conclusione'); };
        const a = { id: 'a', type: 'chat.send', enabled: true, params: { message: 'x', platform: 'twitch' } };
        store.saveAction({ id: 'z', name: 'z', group: '', queueId: 'default', enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 2, retryDelayMs: 300000, onError: 'stop', timeoutMs: 60000, subActions: [${nodes}] });
        const id = engine.enqueue('z', {}, 'manual:prova');
        engine.controllers.get(id).signal.addEventListener('abort', () => { die('dopo il segnale'); if (/conclusione/.test(point)) setTimeout(open, 100); });
        say({ base: srv.base, id });
      `);
      const c = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      for (const s of [c.stdout, c.stderr]) s.on('data', (b) => (out += String(b)));
      const exit = new Promise<string | number | null>((r) => c.on('exit', (code, sig) => r(sig ?? code)));
      const said = async () => {
        await waitUntil(() => /^@.*$/m.test(out), 15_000).catch(() => { throw new Error(out.slice(-2000)); });
        return JSON.parse(/^@(.*)$/m.exec(out)![1]!) as unknown;
      };
      return { c, exit, said };
    };

    it.each<[string, string, boolean, string[]]>([
      ['prima della registrazione', 'in sequenza', false, ['1:interrupted:null', '2:queued:null']],
      ['dopo la registrazione', 'in sequenza', false, ['1:interrupted:1']],
      ['dopo il segnale', 'in parallelo', false, ['1:interrupted:1']],
      ['dopo la conferma', 'in sequenza', true, ['1:interrupted:1']],
      ['dopo la conferma', 'in parallelo', true, ['1:interrupted:1']],
      ['ripristino fallito', 'in sequenza', true, ['1:interrupted:1']],
      ['ripristino fallito', 'in parallelo', true, ['1:interrupted:1']],
      ['durante la conclusione', 'in parallelo', true, ['1:interrupted:1']],
      ['dopo la conclusione', 'in parallelo', true, ['1:cancelled:1']],
    ])('%s, %s', async (point, how, confirmed, expected) => {
      const dir = tempDir('sf-kill-');
      const first = child(dir, how, point);
      try {
        const { base, id } = (await first.said()) as { base: string; id: string };
        const s = await login(base);
        const answer = await call<{ ok: boolean }>(base, s, 'POST', `/api/v1/automation/runs/${id}/cancel`).then((r) => r.body.ok, () => false);
        expect(answer).toBe(confirmed);
        if (/^(dopo la conferma|ripristino fallito)$/.test(point)) first.c.kill('SIGKILL');
        expect(await first.exit).toBe('SIGKILL');
        const second = child(dir, how, null);
        const rows = (await second.said()) as { attempt: number; status: string; k: number | null }[];
        expect(await second.exit).toBe(0);
        // Senza richiesta registrata il nuovo tentativo è previsto e può già essere partito.
        expect(rows.map((r) => `${r.attempt}:${r.attempt > 1 ? 'queued' : r.status}:${r.k}`)).toEqual(expected);
      } finally {
        first.c.kill('SIGKILL');
        await first.exit;
        cleanup(dir);
      }
    }, 40_000);
  });
});
