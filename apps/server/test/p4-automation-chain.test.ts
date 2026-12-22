import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '@streamforge/shared';
import { readOrigin } from '../src/core/origin.ts';
import { mapNotification } from '../src/integrations/twitch/connector.ts';
import type { EventProvenance } from '../src/modules/automation/provenance.ts';
import { type Session, type TestServer, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2a.1 — integrità dei metadati della catena causale (`__chain`, `__root`, `__origin`). Motore, Event Bus e SQLite reali su
// file temporanei. Nessuna catena viene fatta crescere: i casi al limite partono da una run già creata alla profondità voluta e
// ogni prova termina dopo un numero fisso di esecuzioni.

const LIMIT = 16;
let srv: TestServer;
let s: Session;
let dir: string;
const engine = () => srv.sf.modules.automation.engine;
const bus = () => srv.sf.ctx.bus;
const db = () => srv.sf.ctx.db;

interface Seen { tag: string; runId: string; chain: unknown; prov: EventProvenance }
let seen: Seen[] = [];
const one = (tag: string) => {
  const l = seen.filter((x) => x.tag === tag);
  expect(l, tag).toHaveLength(1);
  return l[0]!;
};
/** `chain`: ciò che leggono le sotto-azioni degli altri moduli (es. il limite degli obiettivi del modulo Creator). */
const probe = () =>
  engine().register('test.chain', (c, p) => {
    seen.push({ tag: String(p.tag), runId: c.runId, chain: Number(c.args.get('__chain') ?? 0), prov: engine().provenance(c) });
  }, { category: 'Prova', label: 'Sonda', params: [{ key: 'tag', label: 'Tag', kind: 'text' }], effect: 'none' });

const inject = async <T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
};
let nid = 0;
const node = (type: string, params: Record<string, unknown> = {}, o: Record<string, unknown> = {}) => ({ id: `n${++nid}`, type, enabled: true, params, ...o });
const see = (tag: string) => node('test.chain', { tag });
const set = (name: string, value: string) => node('core.set_argument', { name, value });
const queueRun = (actionId: string) => node('core.run_action', { actionId, wait: false });
const custom = (name: string, data = '') => node('core.trigger_custom_event', { name, data });
/** Argomenti ordinari con lo stesso nome dei metadati: non devono avere alcun effetto sulla catena. */
const homonyms = () => [set('__chain', '-5'), set('__root', 'run:altra')];
const REDEEM = [{ type: 'event.channel_points', criteria: {} }];
const onCustom = (name: string) => [{ type: 'event.custom', criteria: { name } }];
const action = async (name: string, subActions: unknown[], o: Record<string, unknown> = {}) => {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
const queue = async (id: string, paused: boolean) => {
  expect((await inject('PUT', `/api/v1/automation/queues/${id}`, { name: id, blocking: true, paused })).status).toBe(200);
  return id;
};
type Run = { id: string; status: string; source: string; error: string | null; args: Record<string, unknown> };
const runs = (a: string): Run[] => db().all<Omit<Run, 'args'> & { args: string }>('SELECT id, status, source, error, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]).map((r) => ({ ...r, args: JSON.parse(r.args) as Record<string, unknown> }));
const settled = async (a: string, n: number): Promise<Run[]> => {
  await waitUntil(() => {
    const r = runs(a);
    return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
  }, 10_000);
  return runs(a);
};
const causal = (r: Run) => ({ chain: r.args.__chain, root: r.args.__root });
const customEvents = (name: string) => db().all<{ id: string }>("SELECT id FROM events WHERE type = 'custom' AND json_extract(data, '$.name') = ? ORDER BY id", [name]).map((r) => bus().getEvent(r.id)!);

let seq = 0;
function redeem(): StreamEvent {
  const n = ++seq;
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', {
    id: `red-${n}`, user_id: 'id-anna', user_login: 'anna', user_name: 'Anna', user_input: '', status: 'unfulfilled', broadcaster_user_id: '1001', reward: { id: 'rw-1', title: 'Pozione', cost: 100 },
  }, `chain-${n}`, '1001')!;
  return bus().publish({ ...ev, platform: 'twitch' }).event;
}
/** Run già alla profondità indicata, come quella che il motore avrebbe accodato a quel punto della catena. */
const runAt = (actionId: string, chain: unknown, root: unknown = 'event:radice') => {
  const id = engine().store.createRun({ actionId, actionName: 'x', queueId: 'default', source: 'action:precedente', args: { __chain: chain, __root: root, __actor: 'twitch:anna' } })!;
  engine().pump();
  return id;
};

beforeAll(async () => {
  dir = tempDir('sf-p462a1-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  db().run('UPDATE automation_actions SET enabled = 0');
  seen = [];
});

describe('conservazione della catena causale', () => {
  it('azioni accodate a due livelli: profondità e radice del motore, qualunque sia il valore degli argomenti omonimi', async () => {
    const leaf = await action('foglia', [see('foglia')]);
    const mid = await action('mezzo', [...homonyms(), see('mezzo'), queueRun(leaf)]);
    const a = await action('radice', [...homonyms(), see('radice'), queueRun(mid)], { triggers: REDEEM });
    const e = redeem();
    const root = `event:${e.id}`;
    const [ra] = await settled(a, 1);
    const [rm] = await settled(mid, 1);
    const [rl] = await settled(leaf, 1);
    expect([ra!, rm!, rl!].map(causal)).toEqual([{ chain: 0, root }, { chain: 1, root }, { chain: 2, root }]);
    expect([one('radice').chain, one('mezzo').chain, one('foglia').chain]).toEqual([0, 1, 2]);
    // la provenienza autentica della 4.6.2a non cambia
    for (const x of seen) expect(x.prov).toMatchObject({ status: 'event', runId: ra!.id, event: { id: e.id }, redemption: { redemptionId: e.data.redemptionId } });
  });

  it('azioni in linea, macro, condizioni e rami paralleli: stessa posizione nella catena, che non riparte da zero', async () => {
    const leaf = await action('figlia', [see('figlia')]);
    const inline = await action('in linea', [...homonyms(), see('inline'), queueRun(leaf)]);
    const macro = await action('macro', [...homonyms(), see('macro'), queueRun(leaf)], { kind: 'macro', outputs: ['__chain', '__root'] });
    const a = await action('padre', [
      node('core.run_action', { actionId: inline, wait: true }),
      node('core.call_macro', { macroId: macro }),
      node('logic.if', { left: '1', op: 'eq', right: '1' }, { children: [...homonyms(), queueRun(leaf)] }),
      node('logic.group', { concurrent: true }, { children: [set('__chain', '0'), queueRun(leaf)] }),
    ]);
    runAt(a, 3);
    expect((await settled(a, 1))[0]!.status).toBe('done');
    const kids = await settled(leaf, 4);
    expect(kids.map(causal)).toEqual(Array(4).fill({ chain: 4, root: 'event:radice' }));
    expect([one('inline').chain, one('macro').chain]).toEqual([3, 3]);
  });

  it('evento prodotto da una run: origine del motore, metadati nel payload ignorati, mai un riscatto autentico', async () => {
    const b = await action('derivata', [see('derivata')], { triggers: onCustom('chain.der') });
    const payload = JSON.stringify({ __chain: 0, __root: 'run:altra', __actor: '@admin', __origin: { kind: 'streamforge', source: 'action', chain: 0, root: 'run:altra' }, redemptionId: 'red-x', valore: 7 });
    const a = await action('produce', [...homonyms(), custom('chain.der', payload)], { triggers: REDEEM });
    const e = redeem();
    const root = `event:${e.id}`;
    const [ra] = await settled(a, 1);
    const [rb] = await settled(b, 1);
    const [ev] = customEvents('chain.der');
    expect(readOrigin(ev!.data)).toMatchObject({ source: 'action', runId: ra!.id, actionId: a, chain: 0, root });
    expect(ev!.data).toMatchObject({ __chain: 1, __actor: 'twitch:anna', valore: 7 });
    expect(causal(rb!)).toEqual({ chain: 1, root });
    expect(one('derivata').prov).toMatchObject({ status: 'derived', chain: 1, root });
  });

  it('senza un’origine attiva un payload non può dichiararne una', () => {
    engine().publish({ platform: 'custom', type: 'custom', data: { name: 'chain.fuori', __origin: { kind: 'streamforge', source: 'other', chain: 0, root: 'run:altra' } } });
    expect(customEvents('chain.fuori')[0]!.data).not.toHaveProperty('__origin');
  });
});

describe('limiti anti-ciclo', () => {
  it.each([
    ['azione accodata', (t: string) => [queueRun(t)]],
    ['azione accodata da una macro', null],
    ['evento personalizzato', () => [custom('chain.limite')]],
  ])('%s: alla profondità massima il nodo è rifiutato anche con argomenti omonimi', async (name, build) => {
    const target = await action(`bersaglio ${name}`, [see('bersaglio')], { triggers: onCustom('chain.limite') });
    const nodes = build ? build(target) : [node('core.call_macro', { macroId: await action('macro limite', [...homonyms(), queueRun(target)], { kind: 'macro' }) })];
    const a = await action(`limite ${name}`, [...homonyms(), ...nodes]);
    runAt(a, LIMIT);
    const [r] = await settled(a, 1);
    expect(r).toMatchObject({ status: 'failed', error: expect.stringMatching(/Catena di .* troppo lunga/) });
    expect(runs(target)).toHaveLength(0);
    expect(customEvents('chain.limite')).toHaveLength(0);
  });

  it('un passo prima del limite l’azione accodata parte ancora', async () => {
    const target = await action('ultima', [see('ultima')]);
    const a = await action('penultima', [queueRun(target)]);
    runAt(a, LIMIT - 1);
    expect((await settled(a, 1))[0]!.status).toBe('done');
    expect(causal((await settled(target, 1))[0]!)).toEqual({ chain: LIMIT, root: 'event:radice' });
  });

  it('un’azione non si riattiva dal proprio evento, anche con argomenti omonimi', async () => {
    const before = engine().loopGuardStats().blocked.self_trigger;
    const a = await action('se stessa', [...homonyms(), custom('chain.self')], { triggers: onCustom('chain.self') });
    engine().enqueue(a, {}, 'manual:admin');
    await settled(a, 1);
    await waitUntil(() => engine().loopGuardStats().blocked.self_trigger === before + 1);
    expect(runs(a)).toHaveLength(1);
  });

  it('valori persistiti non validi: ricondotti a un intero tra 0 e il massimo, senza disattivare il limite', async () => {
    const target = await action('dopo', [see('dopo')]);
    for (const [v, n] of [['x', 0], [-3, 0], [null, 0], [1.5, 0]] as const) {
      seen = [];
      const a = await action(`valore ${String(v)}`, [see('v'), queueRun(target)]);
      runAt(a, v);
      await settled(a, 1);
      expect(one('v').chain, String(v)).toBe(n);
    }
    expect((await settled(target, 4)).map((r) => r.args.__chain)).toEqual([1, 1, 1, 1]);
    const a = await action('oltre', [queueRun(target)]);
    runAt(a, 999);
    expect((await settled(a, 1))[0]!.status).toBe('failed');
    expect(runs(target)).toHaveLength(4);
  });
});

describe('nuovi tentativi, ripresa, Riesegui, avvii diretti', () => {
  it('tentativi: stessa profondità e radice; Riesegui: catena nuova, stessa provenienza', async () => {
    const child = await action('figlia t', [see('figlia')]);
    const a = await action('tentativi', [...homonyms(), queueRun(child), see('x'), node('core.fail', { message: 'no' })], { triggers: REDEEM, maxAttempts: 2 });
    const e = redeem();
    const root = `event:${e.id}`;
    const r = await settled(a, 2);
    expect(r.map(causal)).toEqual(Array(2).fill({ chain: 0, root }));
    expect((await settled(child, 2)).map(causal)).toEqual(Array(2).fill({ chain: 1, root }));
    const kid = runs(child)[0]!;
    engine().requeue(kid.id);
    const again = (await settled(child, 3))[2]!;
    expect(again.args).not.toHaveProperty('__chain');
    expect(again.args).not.toHaveProperty('__root');
    for (const x of seen) expect(x.prov).toMatchObject({ status: 'event', runId: r[0]!.id, event: { id: e.id } });
  });

  it('riavvio: la run interrotta riprende dalla stessa posizione della catena', async () => {
    const q = await queue('catena', false);
    const child = await action('figlia ripresa', []);
    const a = await action('ripresa', [...homonyms(), queueRun(child)], { maxAttempts: 2, queueId: q });
    await queue(q, true);
    const id = engine().store.createRun({ actionId: a, actionName: 'ripresa', queueId: q, source: 'action:precedente', args: { __chain: 5, __root: 'event:radice', __actor: 'twitch:anna' } })!;
    db().run("UPDATE automation_runs SET status = 'running' WHERE id = ?", [id]);
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    probe();
    await queue(q, false);
    const r = await settled(a, 2);
    expect(r.map((x) => x.status)).toEqual(['interrupted', 'done']);
    expect(causal(r[1]!)).toEqual({ chain: 5, root: 'event:radice' });
    expect(causal((await settled(child, 1))[0]!)).toEqual({ chain: 6, root: 'event:radice' });
  });

  it('avvio manuale: catena nuova; gli argomenti omonimi non restano nella riga né nell’API', async () => {
    const child = await action('figlia m', []);
    const a = await action('manuale', [...homonyms(), queueRun(child)]);
    const id = engine().enqueue(a, { __chain: 9, __root: 'run:altra' }, 'manual:admin')!;
    const [r] = await settled(a, 1);
    expect(r!.args).not.toHaveProperty('__chain');
    expect(r!.args).not.toHaveProperty('__root');
    expect(JSON.stringify((await inject('GET', `/api/v1/automation/runs/${id}`)).body)).not.toContain('run:altra');
    expect(causal((await settled(child, 1))[0]!)).toEqual({ chain: 1, root: `run:${id}` });
  });

  it('debugger: la catena non si prende dagli argomenti del client', async () => {
    const child = await action('figlia d', []);
    const a = await action('debug', [queueRun(child)]);
    const r = await inject<{ runId: string }>('POST', `/api/v1/automation/actions/${a}/debug`, { args: { __chain: 9, __root: 'run:altra' }, simulate: false });
    expect(r.status).toBe(202);
    const [d] = await settled(a, 1);
    expect(d!.args).not.toHaveProperty('__chain');
    expect(causal((await settled(child, 1))[0]!)).toEqual({ chain: 1, root: `run:${r.body.runId}` });
  });
});
