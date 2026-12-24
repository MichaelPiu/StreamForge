import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { ACTOR_ADMIN, ACTOR_UNVERIFIED, eventActor } from '../src/modules/automation/engine.ts';
import type { EventProvenance } from '../src/modules/automation/provenance.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.1d.2b — identità, evento, idempotenza e catena sono del motore, mai degli argomenti ordinari. Server, motore
// Automation, Event Bus e SQLite reali su file temporanei; identità sintetiche. Le chiamate alle integrazioni sono intercettate
// da una spia: nessuna richiesta esce e nulla qui dimostra il comportamento di Twitch vero.

let srv: TestServer;
let s: Session;
let dir: string;
let extKey = '';
const engine = () => srv.sf.modules.automation.engine;
const bus = () => srv.sf.ctx.bus;
const db = () => srv.sf.ctx.db;

interface Seen { tag: string; runId: string; actor: string | null; runKey: string; eventId: string | null; chain: number; root: string; prov: EventProvenance; args: Record<string, unknown> }
let seen: Seen[] = [];
const byTag = (tag: string) => seen.filter((x) => x.tag === tag);
const one = (tag: string) => {
  expect(byTag(tag), tag).toHaveLength(1);
  return byTag(tag)[0]!;
};
const probe = () =>
  engine().register('test.identity', (c, p) => {
    seen.push({ tag: String(p.tag), runId: c.runId, actor: c.idem.actor, runKey: c.idem.runKey, eventId: c.idem.eventId, chain: c.idem.chain, root: c.idem.chainRoot, prov: engine().provenance(c), args: Object.fromEntries(c.args) });
  }, { category: 'Prova', label: 'Sonda', params: [{ key: 'tag', label: 'Tag', kind: 'text' }], effect: 'none' });

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, o: Record<string, unknown> = {}) => ({ id: `n${++seq}`, type, enabled: true, params, ...o });
const see = (tag: string) => node('test.identity', { tag });
const set = (name: string, value: string) => node('core.set_argument', { name, value });
const fail = () => node('core.fail', { message: 'fallisce' });
const api = <T = unknown>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, path, body);
const action = async (subActions: unknown[], o: Record<string, unknown> = {}) => {
  const r = await api<{ id: string }>('POST', '/api/v1/automation/actions', { name: `ident ${++seq}`, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
type Run = { id: string; status: string; source: string; args: string };
const runs = (a: string) => db().all<Run>('SELECT id, status, source, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const settled = async (a: string, n = 1) => {
  await waitUntil(() => runs(a).length === n && runs(a).every((x) => x.status !== 'queued' && x.status !== 'running'), 10_000);
  return runs(a);
};
const argsOf = (r: Run) => JSON.parse(r.args) as Record<string, unknown>;
/** Avvio dal debugger con la sua API reale. */
const debug = async (a: string, args: Record<string, unknown>, simulate: boolean, n = 1): Promise<Run> => {
  const r = await api<{ runId: string }>('POST', `/api/v1/automation/actions/${a}/debug`, { args, simulate });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return (await settled(a, n))[n - 1]!;
};
const COMMAND = { triggers: [{ type: 'command', criteria: { commandId: 'identuse' } }] };
/** Un messaggio di chat che il server riconosce come comando; ritorna l'evento di comando prodotto. */
const say = async (who: string, text: string): Promise<StreamEvent> => {
  const chat = bus().publish({ platform: 'twitch', type: 'chat_message', sourceId: `ident-${++seq}`, user: { id: who, login: who, displayName: who }, message: text, data: { roles: ['viewer'] } }).event;
  const find = () => db().get<{ id: string }>("SELECT id FROM events WHERE type = 'command' AND source_id LIKE ?", [`cmd:${chat.id}:%`]);
  await waitUntil(() => !!find(), 8000);
  return bus().getEvent(find()!.id)!;
};
const item = async (name: string, owner: string): Promise<string> => {
  const id = new InventoryStore(db()).createItem({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
  expect((await api('POST', `/api/v1/community/profiles/${owner}/inventory/adjust`, { requestId: `ident-req-${String(++seq).padStart(6, '0')}`, op: 'grant', item: id, quantity: 5, reason: 'prova' })).status).toBe(200);
  return id;
};
const held = (user: string, id: string) => db().get<{ q: number | null }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE user = ? AND item_id = ?', [user, id])!.q;
/** Valori che un argomento ordinario non deve poter imporre al motore. */
const reserved = { __actor: 'twitch:bob', __runKey: 'chiave-altrui', __eventRef: 'ev-altrui', __chain: 9, __root: 'radice-altrui', __decisions: 'x' };

async function restart(): Promise<void> {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}
const spyInvoke = () => vi.spyOn(srv.sf.ctx.integrations, 'invoke').mockResolvedValue({} as never);

beforeAll(async () => {
  dir = tempDir('sf-ident-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  for (const m of ['community', 'effects', 'soundboard']) d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', [m, '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
  expect((await api('PUT', '/api/v1/community/settings', { earning: { enabled: false }, games: { enabled: false } })).status).toBe(200);
  expect((await api('PUT', '/api/v1/automation/commands/identuse', { name: 'identuse', aliases: ['!identuse'], mode: 'start', userCooldownSec: 0, roles: [], cost: 0, enabled: true })).status).toBe(200);
  const k = await api<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'ident', scopes: ['actions:run', 'events:write'] });
  expect(k.status).toBe(201);
  extKey = k.body.key;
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

describe('A — debugger: argomenti ordinari e metadati del motore', () => {
  it('nelle due modalità identità, chiave, evento e catena sono del motore; gli argomenti ordinari restano', async () => {
    const a = await action([see('x')]);
    for (const [i, simulate] of [true, false].entries()) {
      seen = [];
      const r = await debug(a, { ...reserved, saluto: 'ciao', _mia: 'resta' }, simulate, i + 1);
      const x = one('x');
      expect(x, String(simulate)).toMatchObject({ runId: r.id, actor: null, runKey: r.id, eventId: null, chain: 0, root: `run:${r.id}`, prov: { status: 'none', runId: r.id }, args: { saluto: 'ciao', _mia: 'resta' } });
      for (const k of ['__actor', '__runKey', '__eventRef', '__decisions']) expect(x.args, k).not.toHaveProperty(k);
      expect(Object.fromEntries(Object.entries(argsOf(r)).filter(([k]) => k.startsWith('__')))).toEqual({ __actor: ACTOR_ADMIN, __executionMode: simulate ? 'simulated' : 'real' });
      expect(argsOf(r)).toMatchObject({ saluto: 'ciao', _mia: 'resta' });
    }
  });

  it('la riga iniziale del debugger non contiene chiavi riservate', async () => {
    const a = engine().store.action(await action([see('x')]))!;
    const id = engine().createDebugRun(a, { ...reserved, saluto: 'ciao' }, 'admin');
    expect(argsOf(runs(a.id)[0]!)).toEqual({ saluto: 'ciao' });
    engine().store.finishRun(id, 'done', { error: null, steps: 0, log: [] });
  });

  it('le variabili `__…` scritte dalle automazioni restano utilizzabili: il filtro è solo all’ingresso', async () => {
    const a = await action([set('__mia', 'interna'), see('x')]);
    await debug(a, {}, false);
    expect(one('x').args.__mia).toBe('interna');
  });

  it('condizione, ramo parallelo, azione in linea, macro, azione accodata ed evento derivato ereditano l’identità amministrativa, non quella del client', async () => {
    const inline = await action([see('inline')]);
    const macro = await action([see('macro')], { kind: 'macro' });
    const child = await action([see('figlia')]);
    const derived = await action([see('derivata')], { triggers: [{ type: 'event.custom', criteria: { name: 'ident.derivato' } }] });
    const a = await action([
      node('logic.if', { left: '1', op: 'eq', right: '1' }, { children: [see('condizione')] }), node('logic.group', { concurrent: true }, { children: [see('ramo1'), see('ramo2')] }),
      node('core.run_action', { actionId: inline, wait: true }), node('core.call_macro', { macroId: macro }),
      node('core.run_action', { actionId: child, wait: false }), node('core.trigger_custom_event', { name: 'ident.derivato', data: '{}' }),
    ]);
    const r = await debug(a, { ...reserved }, false);
    await settled(child);
    await settled(derived);
    for (const t of ['condizione', 'ramo1', 'ramo2', 'inline', 'macro']) expect(one(t), t).toMatchObject({ actor: null, runKey: r.id, chain: 0, root: `run:${r.id}` });
    for (const t of ['figlia', 'derivata']) expect(one(t), t).toMatchObject({ actor: null, chain: 1, root: `run:${r.id}` });
    expect(one('figlia').runKey).toBe(runs(child)[0]!.id);
    expect(one('derivata').prov.status).toBe('derived');
  });

  it('Riesegui di un’esecuzione reale del debugger: identità amministrativa, argomenti conservati, chiave nuova', async () => {
    const a = await action([see('x')]);
    const first = await debug(a, { ...reserved, saluto: 'ciao' }, false);
    engine().requeue(first.id);
    const [, again] = await settled(a, 2);
    expect(byTag('x')[1]).toMatchObject({ runId: again!.id, actor: null, runKey: again!.id, eventId: null, chain: 0, prov: { status: 'none' }, args: { saluto: 'ciao' } });
  });

  it('simulazione: nessun effetto su punti, inventario, azioni accodate, eventi o integrazioni', async () => {
    const invoke = spyInvoke();
    const it1 = await item('Simulato', 'twitch:bob');
    const child = await action([see('figlia')]);
    const a = await action([
      node('community.add_points', { user: 'twitch:bob', amount: 10 }), node('community.use_item', { user: 'twitch:bob', item: it1 }),
      node('core.run_action', { actionId: child, wait: false }), node('core.trigger_custom_event', { name: 'ident.simulato', data: '{}' }),
      node('twitch.redemption_status', { status: 'FULFILLED' }), see('fine'),
    ]);
    const ledger = () => db().get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n;
    const events = () => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE platform = 'custom'")!.n;
    const before = [ledger(), events()];
    const r = await debug(a, { ...reserved, rewardId: 'rw', redemptionId: 'red' }, true);
    expect(r.status).toBe('done');
    one('fine');
    const trace = (await api<{ trace: { outcome: string }[] }>('GET', `/api/v1/automation/runs/${r.id}`)).body.trace;
    expect(trace.map((t) => t.outcome)).toEqual([...Array(5).fill('simulated'), 'ok']);
    expect([ledger(), events()]).toEqual(before);
    expect([held('twitch:bob', it1), runs(child).length, invoke.mock.calls.length]).toEqual([5, 0, 0]);
  });
});

describe('Idempotenza', () => {
  it('un’esecuzione del debugger è indipendente dalle altre: nessuna operazione altrui risulta sua, in nessuno dei due versi', async () => {
    const a = await action([node('community.add_points', { user: 'twitch:idem', amount: 10 }), see('x')]);
    engine().enqueue(a, {}, 'manual:admin');
    const [first] = await settled(a);
    const second = await debug(a, { __runKey: first!.id }, false, 2);
    expect(argsOf(first!)).toMatchObject({ pointsOk: true, pointsDuplicate: false, points: 10 });
    expect(argsOf(second)).toMatchObject({ pointsOk: true, pointsDuplicate: false, points: 20 });
    engine().enqueue(a, {}, 'manual:admin');
    expect(argsOf((await settled(a, 3))[2]!)).toMatchObject({ pointsOk: true, pointsDuplicate: false, points: 30 });
    expect(new Set(byTag('x').map((x) => x.runKey)).size).toBe(3);
  });

  it('nuovo tentativo e ripresa dopo il riavvio conservano chiave, identità ed evento; l’operazione resta una sola', async () => {
    const q = (await api<{ id: string }>('PUT', '/api/v1/automation/queues/identq', { name: 'identq', blocking: true, paused: false })).body.id;
    const a = await action([node('community.add_points', { user: 'twitch:tenta', amount: 10 }), set('eventId', 'riscritto'), see('x'), fail()], { ...COMMAND, maxAttempts: 2, queueId: q });
    const e = await say('anna', '!identuse');
    const [first, retry] = await settled(a, 2);
    const same = { actor: 'twitch:anna', runKey: first!.id, eventId: e.id };
    expect(byTag('x')).toEqual([expect.objectContaining(same), expect.objectContaining(same)]);
    expect(argsOf(retry!)).toMatchObject({ points: 10, pointsDuplicate: true });
    // la riga del nuovo tentativo risulta interrotta a metà: al riavvio il motore la ripete
    expect((await api('PUT', '/api/v1/automation/queues/identq', { name: 'identq', blocking: true, paused: true })).status).toBe(200);
    const row = argsOf(retry!);
    db().run("UPDATE automation_runs SET status = 'running', attempt = 1, finished_at = NULL, args = ? WHERE id = ?", [JSON.stringify({ ...row, __runKey: first!.id }), retry!.id]);
    seen = [];
    await restart();
    expect((await api('PUT', '/api/v1/automation/queues/identq', { name: 'identq', blocking: true, paused: false })).status).toBe(200);
    await waitUntil(() => byTag('x').length >= 1, 10_000);
    expect(byTag('x')[0]).toMatchObject({ ...same, prov: { status: 'event' }, args: { points: 10, pointsDuplicate: true } });
  });
});

describe('B — evento autorevole e riferimento informativo', () => {
  it('nessun avvio diretto acquisisce un evento da `eventId`: `chat_use` e `chat_inv` rifiutano, l’argomento resta visibile', async () => {
    const it1 = await item('Diretto', 'twitch:anna');
    const e = await say('anna', '!identuse diretto 2');
    const child = await action([see('figlia'), node('community.chat_use')]);
    const a = await action([see('x'), node('community.chat_use'), node('core.run_action', { actionId: child, wait: false })]);
    const args = { eventId: e.id, userLogin: 'anna', platform: 'twitch', eventType: 'command' };
    await debug(a, { ...args, __actor: 'twitch:anna' }, false);
    await settled(child, 1);
    expect((await srv.sf.app.inject({ method: 'POST', url: `/api/ext/v1/actions/${a}/run`, headers: { authorization: `Bearer ${extKey}` }, payload: { args } })).statusCode).toBe(202);
    await settled(a, 2);
    await settled(child, 2);
    expect((await api('POST', `/api/v1/automation/actions/${a}/run`, { args })).status).toBe(202);
    await settled(a, 3);
    await settled(child, 3);
    // avvio diretto con l'identità dello spettatore scritta dal server (premio dello Shop): nemmeno questo ha un evento
    engine().enqueue(a, args, 'community:premio', undefined, 'twitch:anna');
    const all = await settled(a, 4);
    const children = await settled(child, 4);
    engine().requeue(all[3]!.id);
    all.push((await settled(a, 5))[4]!);
    children.push((await settled(child, 5))[4]!);
    for (const x of seen) expect(x).toMatchObject({ eventId: null, prov: { status: 'none' }, args: { eventId: e.id } });
    expect(byTag('x').map((x) => x.actor)).toEqual([null, null, null, 'twitch:anna', 'twitch:anna']);
    for (const r of [...all, ...children]) expect(argsOf(r)).toMatchObject({ eventId: e.id, chatUseOk: false });
    expect(held('twitch:anna', it1)).toBe(5);
    expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
  });

  it('un comando autentico conserva l’evento in macro, azione accodata e Riesegui, anche con `eventId` riscritto', async () => {
    const it1 = await item('Autentico', 'twitch:anna');
    const macro = await action([see('macro')], { kind: 'macro' });
    const child = await action([see('figlia')]);
    const a = await action([set('eventId', 'riscritto'), node('core.call_macro', { macroId: macro }), node('community.chat_use'), node('core.run_action', { actionId: child, wait: false })], COMMAND);
    const e = await say('anna', '!identuse autentico 2');
    const [r] = await settled(a);
    await settled(child);
    expect(argsOf(r!)).toMatchObject({ chatUseOk: true, eventId: e.id });
    engine().requeue(r!.id);
    await settled(a, 2);
    await settled(child, 2);
    expect(seen).toHaveLength(4);
    for (const x of seen) expect(x).toMatchObject({ actor: 'twitch:anna', eventId: e.id, prov: { status: 'event' } });
    expect(held('twitch:anna', it1)).toBe(3);
  });

  it('righe storiche: nessuna autorità dedotta da `eventId`, nessuna riscrittura dell’originale', async () => {
    const it1 = await item('Storico', 'twitch:anna');
    const a = await action([see('x'), node('community.chat_use')], COMMAND);
    const e = await say('anna', '!identuse nulla 1');
    const [r] = await settled(a);
    const stored = argsOf(r!);
    const chat = { userLogin: 'anna', platform: 'twitch', eventType: 'command', rawInput: 'storico 1', eventId: e.id };
    const cases: [string, Record<string, unknown>, string][] = [
      // versione di sviluppo: identità scritta dal motore, riferimento all'evento non ancora previsto
      ['sviluppo', Object.fromEntries(Object.entries(stored).filter(([k]) => k !== '__eventRef')), 'twitch:anna'],
      // 0.3.0: né identità né riferimento
      ['0.3.0', chat, ACTOR_UNVERIFIED],
    ];
    let n = 1;
    for (const [name, args, actor] of cases) {
      seen = [];
      const text = JSON.stringify(args);
      db().run('UPDATE automation_runs SET args = ? WHERE id = ?', [text, r!.id]);
      engine().requeue(r!.id);
      const again = (await settled(a, ++n))[n - 1]!;
      expect(one('x'), name).toMatchObject({ actor, eventId: null, prov: { status: 'unverified', reason: 'no_reference' } });
      expect(argsOf(again), name).toMatchObject({ chatUseOk: false, eventId: e.id });
      expect(runs(a)[0]!.args, name).toBe(text);
    }
    expect(held('twitch:anna', it1)).toBe(5);
  });
});

describe('C — piattaforma dell’identità', () => {
  const user = { id: 'anna', login: 'Anna', displayName: 'Anna' };
  const actorOf = (platform: string, type: string, data: Record<string, unknown>) => eventActor({ platform, type, user, data } as unknown as StreamEvent);

  it('`sourcePlatform` vale solo negli eventi che il server ricava dalla chat', () => {
    for (const t of ['command', 'command_cooldown', 'moderation_match']) {
      expect(actorOf('system', t, { sourcePlatform: 'twitch' }), t).toBe('twitch:anna');
      expect(actorOf('system', t, {}), t).toBe('system:anna');
      for (const p of ['custom', 'webhook', 'bridge', 'kick']) expect(actorOf(p, t, { sourcePlatform: 'twitch' }), `${p} ${t}`).toBe(`${p}:anna`);
    }
    // il nome della piattaforma da solo non basta
    for (const t of ['follow', 'custom', 'effect_played', 'community_item_used', 'chat_message']) expect(actorOf('system', t, { sourcePlatform: 'twitch' }), t).toBe('system:anna');
  });

  it('evento dell’API autenticata: l’identità resta `custom`, Inventory e letture non lo trattano come lo spettatore Twitch', async () => {
    const it1 = await item('Esterno', 'twitch:anna');
    const a = await action([see('x'), node('community.use_item', { user: 'twitch:anna', item: it1 }), node('community.get_inventory', { user: 'twitch:anna', into: 'inv' })], { triggers: [{ type: 'event.custom', criteria: { name: 'ident.esterno' } }] });
    const r = await srv.sf.app.inject({ method: 'POST', url: '/api/ext/v1/events', headers: { authorization: `Bearer ${extKey}` }, payload: { name: 'ident.esterno', user: 'Anna', data: { sourcePlatform: 'twitch', __actor: 'twitch:anna' } } });
    expect(r.statusCode).toBe(201);
    const [x] = await settled(a);
    expect(one('x')).toMatchObject({ actor: 'custom:anna', prov: { status: 'event', event: { platform: 'custom' } } });
    expect(argsOf(x!)).toMatchObject({ useOk: false, useError: 'forbidden', invCount: 0 });
    expect(held('twitch:anna', it1)).toBe(5);
  });

  it('comando reale: lo spettatore resta quello della chat e usa il proprio oggetto, non quello altrui', async () => {
    const mio = await item('Mio', 'twitch:anna');
    const altrui = await item('Altrui', 'twitch:bob');
    const a = await action([node('community.use_item', { user: 'twitch:anna', item: mio }), see('x'), node('community.use_item', { user: 'twitch:bob', item: altrui })], COMMAND);
    await say('anna', '!identuse');
    const [r] = await settled(a);
    expect(one('x')).toMatchObject({ actor: 'twitch:anna', prov: { status: 'event' }, args: { useOk: true } });
    expect(argsOf(r!)).toMatchObject({ useOk: false, useError: 'forbidden' });
    expect([held('twitch:anna', mio), held('twitch:bob', altrui)]).toEqual([4, 5]);
  });

  it('evento derivato: identità dell’esecuzione che lo produce, qualunque piattaforma dichiari il payload', async () => {
    const d = await action([see('derivata')], { triggers: [{ type: 'event.custom', criteria: { name: 'ident.catena' } }] });
    await action([node('core.trigger_custom_event', { name: 'ident.catena', data: '{"sourcePlatform":"kick","__actor":"@admin"}' })], COMMAND);
    const e = await say('anna', '!identuse');
    await settled(d);
    expect(one('derivata')).toMatchObject({ actor: 'twitch:anna', chain: 1, root: `event:${e.id}`, prov: { status: 'derived' } });
  });
});

describe('Operazioni amministrative e CP9', () => {
  it('il debugger con effetti reali resta amministrativo: Inventory e riscatto con gli identificativi degli argomenti', async () => {
    const invoke = spyInvoke();
    const it1 = await item('Ammin', 'twitch:bob');
    const a = await action([node('community.use_item', { user: 'twitch:bob', item: it1 }), node('twitch.redemption_status', { status: 'CANCELED' })]);
    const r = await debug(a, { __actor: 'twitch:zed', rewardId: 'rw-adm', redemptionId: 'red-adm' }, false);
    expect(r.status).toBe('done');
    expect(argsOf(r)).toMatchObject({ useOk: true });
    expect(held('twitch:bob', it1)).toBe(4);
    expect(invoke.mock.calls.map((c) => [c[0], c[1]])).toEqual([['twitch', 'twitch.redemption_status']]);
    expect(invoke.mock.calls[0]![2]).toMatchObject({ rewardId: 'rw-adm', redemptionId: 'red-adm', status: 'CANCELED' });
  });

  it('un comando di chat o un evento API con utente non aggiornano riscatti dagli argomenti', async () => {
    const invoke = spyInvoke();
    const nodes = [set('rewardId', 'rw'), set('redemptionId', 'red'), node('twitch.redemption_status', { status: 'FULFILLED' })];
    const a = await action(nodes, COMMAND);
    const b = await action(nodes.map((n) => ({ ...n })), { triggers: [{ type: 'event.custom', criteria: { name: 'ident.cp9' } }] });
    await say('anna', '!identuse');
    await srv.sf.app.inject({ method: 'POST', url: '/api/ext/v1/events', headers: { authorization: `Bearer ${extKey}` }, payload: { name: 'ident.cp9', user: 'anna', data: { sourcePlatform: 'twitch' } } });
    expect([(await settled(a))[0]!.status, (await settled(b))[0]!.status]).toEqual(['failed', 'failed']);
    expect(invoke).not.toHaveBeenCalled();
  });
});
