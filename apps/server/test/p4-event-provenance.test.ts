import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { mapNotification, type TwitchConnector } from '../src/integrations/twitch/connector.ts';
import { ACTOR_ADMIN, ACTOR_UNVERIFIED, eventActor } from '../src/modules/automation/engine.ts';
import { readEventRef, resolveProvenance, type EventProvenance } from '../src/modules/automation/provenance.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { ChannelRewardsStore } from '../src/modules/community/channel-rewards-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2a — provenienza autentica dell'evento di avvio. Server, motore Automation, Event Bus e SQLite reali su file temporanei;
// eventi sintetici, nessun servizio esterno. La sonda `test.provenance` legge il contratto come farà il futuro consumer.

let srv: TestServer;
let s: Session;
let dir: string;
const engine = () => srv.sf.modules.automation.engine;
const bus = () => srv.sf.ctx.bus;
const db = () => srv.sf.ctx.db;

interface Seen { tag: string; runId: string; actionId: string; depth: number; actor: string | null; prov: EventProvenance; args: Record<string, unknown> }
let seen: Seen[] = [];
const byTag = (tag: string) => seen.filter((x) => x.tag === tag);
const one = (tag: string) => {
  expect(byTag(tag), tag).toHaveLength(1);
  return byTag(tag)[0]!;
};
const probe = () =>
  engine().register('test.provenance', (c, p) => {
    seen.push({ tag: String(p.tag), runId: c.runId, actionId: c.action.id, depth: c.depth, actor: c.idem.actor, prov: engine().provenance(c), args: Object.fromEntries(c.args) });
  }, { category: 'Prova', label: 'Sonda', params: [{ key: 'tag', label: 'Tag', kind: 'text' }], effect: 'none' });

const inject = async <T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
};
let nid = 0;
const node = (type: string, params: Record<string, unknown> = {}, o: Record<string, unknown> = {}) => ({ id: `n${++nid}`, type, enabled: true, params, ...o });
const see = (tag: string) => node('test.provenance', { tag });
const set = (name: string, value: string) => node('core.set_argument', { name, value });
const fail = () => node('core.fail', { message: 'fallisce' });
const REDEEM = [{ type: 'event.channel_points', criteria: {} }];
const action = async (name: string, subActions: unknown[], o: Record<string, unknown> = {}) => {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
type Run = { id: string; status: string; source: string; args: string };
const runs = (a: string) => db().all<Run>('SELECT id, status, source, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const settled = (a: string, n: number) => async () => {
  await waitUntil(() => {
    const r = runs(a);
    return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
  }, 10_000);
  return runs(a);
};
/** Ogni prova lavora da sola: le azioni delle prove precedenti non reagiscono più. */
const quiet = () => db().run('UPDATE automation_actions SET enabled = 0');

const queue = async (id: string, name: string, o: { blocking?: boolean; paused?: boolean } = {}) => {
  const q = await inject<{ id: string }>('PUT', `/api/v1/automation/queues/${id}`, { name, blocking: true, paused: false, ...o });
  expect(q.status).toBe(200);
  return q.body.id;
};
let seq = 0;
/** `broadcaster` null: notifica senza canale, come gli eventi salvati prima dello Step 4.6.2a.3. */
interface Redeem { login?: string; reward?: string; platform?: 'twitch' | 'kick'; redemption?: string; broadcaster?: string | null }
/** Riscatto passato dalla traduzione reale del connettore Twitch, poi pubblicato sul bus. */
function redeem(o: Redeem = {}): StreamEvent {
  const n = ++seq;
  const l = o.login ?? 'anna';
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', {
    id: o.redemption ?? `red-${n}`, user_id: `id-${l}`, user_login: l, user_name: l.toUpperCase(), user_input: '', status: 'unfulfilled',
    ...(o.broadcaster === null ? {} : { broadcaster_user_id: o.broadcaster ?? '1001' }), reward: { id: o.reward ?? 'rw-1', title: 'Pozione', cost: 100 },
  }, `msg-${n}`, '1001')!;
  return bus().publish({ ...ev, platform: o.platform ?? 'twitch' }).event;
}
const authentic = (e: StreamEvent, runId: string, broadcasterId: string | null = '1001'): EventProvenance => ({
  status: 'event',
  runId,
  event: { id: e.id, platform: 'twitch', type: 'channel_points', sourceId: e.sourceId, occurredAt: e.occurredAt, test: false },
  redemption: { rewardId: String(e.data.rewardId), redemptionId: String(e.data.redemptionId), viewer: e.user!, broadcasterId },
});
/** Riscrittura completa di ogni argomento che un consumer ingenuo userebbe. */
const forge = (victim: StreamEvent) => [
  set('eventId', victim.id), set('sourceEventId', victim.id), set('rewardId', 'rw-falso'), set('redemptionId', String(victim.data.redemptionId)),
  set('userLogin', 'vittima'), set('userId', 'id-vittima'), set('platform', 'kick'), set('eventType', 'follow'), set('broadcasterId', '2002'),
  set('__eventRef', victim.id), set('__actor', ACTOR_ADMIN), set('__runKey', 'run-falsa'),
];
/** La ripresa parte con il server: le code coinvolte restano in pausa finché la sonda non è registrata. */
async function restart(): Promise<void> {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}

beforeAll(async () => {
  dir = tempDir('sf-p462a-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  for (const m of ['community', 'effects', 'soundboard']) d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', [m, '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  quiet();
  seen = [];
});

describe('A — acquisizione e separazione dagli argomenti', () => {
  it('riscatto originale: evento, ricompensa, riscatto, spettatore, canale e run', async () => {
    const a = await action('acq', [see('x')], { triggers: REDEEM });
    const e = redeem();
    const [r] = await settled(a, 1)();
    expect(one('x').prov).toEqual(authentic(e, r!.id));
    expect(one('x').actor).toBe('twitch:anna');
  });

  it('nessun argomento riscritto cambia la provenienza, né nella run né nella riga persistita', async () => {
    const victim = redeem({ login: 'vittima' });
    const a = await action('falsa', [...forge(victim), see('x')], { triggers: REDEEM });
    const e = redeem();
    const [r] = await settled(a, 1)();
    expect(one('x').prov).toEqual(authentic(e, r!.id));
    // gli argomenti restano liberamente modificabili, come prima: semplicemente non sono la fonte
    expect(one('x').args).toMatchObject({ eventId: victim.id, redemptionId: victim.data.redemptionId, userLogin: 'vittima' });
    expect(JSON.parse(r!.args)).toMatchObject({ __eventRef: { eventId: e.id, runId: r!.id }, __actor: 'twitch:anna', eventId: e.id });
  });

  it('il riferimento non è visibile: argomenti della run, API di lettura', async () => {
    const a = await action('visibile', [see('x')], { triggers: REDEEM });
    redeem();
    const [r] = await settled(a, 1)();
    expect(one('x').args).not.toHaveProperty('__eventRef');
    expect(JSON.stringify((await inject('GET', `/api/v1/automation/runs/${r!.id}`)).body)).not.toContain('__eventRef');
    expect(JSON.stringify((await inject('GET', `/api/v1/automation/runs?actionId=${a}`)).body)).not.toContain('__eventRef');
  });

  it('un riscatto senza identificativi o di un’altra piattaforma non è un riscatto Twitch', async () => {
    const a = await action('incompleto', [see('x')], { triggers: REDEEM });
    redeem({ redemption: '' });
    await settled(a, 1)();
    redeem({ platform: 'kick' });
    await settled(a, 2)();
    expect(byTag('x').map((x) => x.prov)).toEqual([expect.objectContaining({ status: 'event', redemption: null }), expect.objectContaining({ status: 'event', redemption: null })]);
  });
});

describe('B — azioni figlie, macro, rami, code', () => {
  it('azione in linea, macro, condizione, gruppo parallelo e nidificazioni: stessa provenienza', async () => {
    const victim = redeem({ login: 'vittima' });
    const inner = await action('interna', [see('inline')]);
    const macro = await action('macro', [see('macro'), node('core.run_action', { actionId: inner, wait: true })], { kind: 'macro' });
    const a = await action('padre', [
      ...forge(victim),
      node('core.run_action', { actionId: inner, wait: true }),
      node('core.call_macro', { macroId: macro }),
      node('logic.if', { left: '1', op: 'eq', right: '1' }, { children: [see('ramo')], elseChildren: [see('altro')] }),
      node('logic.group', { concurrent: true }, { children: [see('par'), node('core.delay', { ms: 5 }), see('par')] }),
    ], { triggers: REDEEM });
    const e = redeem();
    const [r] = await settled(a, 1)();
    expect(r!.status).toBe('done');
    expect([byTag('inline').length, byTag('macro').length, byTag('ramo').length, byTag('altro').length, byTag('par').length]).toEqual([2, 1, 1, 0, 2]);
    for (const x of seen) expect(x.prov, x.tag).toEqual(authentic(e, r!.id));
  });

  it('azione accodata (wait:false), anche a due livelli: provenienza della run originaria nonostante `eventId` riscritto', async () => {
    const victim = redeem({ login: 'vittima' });
    const leaf = await action('foglia', [see('foglia')]);
    const mid = await action('mezzo', [see('mezzo'), ...forge(victim), node('core.run_action', { actionId: leaf, wait: false })]);
    const a = await action('radice', [...forge(victim), node('core.run_action', { actionId: mid, wait: false })], { triggers: REDEEM });
    const e = redeem();
    const [r] = await settled(a, 1)();
    await settled(leaf, 1)();
    expect(one('mezzo').prov).toEqual(authentic(e, r!.id));
    expect(one('foglia').prov).toEqual(authentic(e, r!.id));
    expect(one('foglia').actor).toBe('twitch:anna');
    expect(one('foglia').runId).not.toBe(r!.id);
    // l'argomento visibile resta quello passato dal chiamante: la semantica di «Esegui azione» non cambia
    expect(one('foglia').args.eventId).toBe(victim.id);
  });

  it('riscatti distinti dello stesso spettatore e di spettatori diversi, in coda parallela: mai scambiati', async () => {
    const q = await queue('parallela', 'parallela', { blocking: false });
    const child = await action('figlia', [see('figlia')], { queueId: q });
    const a = await action('parallela', [node('core.delay', { ms: 10 }), see('x'), node('core.run_action', { actionId: child, wait: false })], { triggers: REDEEM, queueId: q });
    const evs = ['anna', 'anna', 'bruno', 'anna', 'bruno'].map((l, i) => redeem({ login: l, reward: `rw-${i % 2}` }));
    const rs = await settled(a, 5)();
    await settled(child, 5)();
    for (const tag of ['x', 'figlia']) {
      const got = new Map(byTag(tag).map((x) => [x.prov.status === 'event' ? x.prov.event.id : '', x]));
      expect(got.size).toBe(5);
      evs.forEach((e, i) => {
        expect(got.get(e.id)!.prov).toEqual(authentic(e, rs[i]!.id));
        expect(got.get(e.id)!.actor).toBe(`twitch:${e.user!.login}`);
      });
    }
  });
});

describe('C — nuovi tentativi, Riesegui, riavvio', () => {
  it('tentativi: stessa provenienza e stessa run originaria', async () => {
    const victim = redeem({ login: 'vittima' });
    const a = await action('tentativi', [see('x'), ...forge(victim), fail()], { triggers: REDEEM, maxAttempts: 3 });
    const e = redeem();
    const r = await settled(a, 3)();
    expect(byTag('x').map((x) => x.prov)).toEqual(Array(3).fill(authentic(e, r[0]!.id)));
  });

  it('Riesegui, anche ripetuto e di un tentativo o di una run accodata: provenienza originaria, nessun privilegio', async () => {
    const victim = redeem({ login: 'vittima' });
    const child = await action('figlia-r', [see('figlia'), ...forge(victim)]);
    const a = await action('riesegui', [see('x'), ...forge(victim), node('core.run_action', { actionId: child, wait: false }), fail()], { triggers: REDEEM, maxAttempts: 2 });
    const e = redeem();
    const first = await settled(a, 2)();
    await settled(child, 2)();
    const again = async (action2: string, id: string, n: number) => {
      expect((await inject('POST', `/api/v1/automation/runs/${id}/requeue`)).status).toBe(200);
      return settled(action2, n)();
    };
    const r1 = await again(a, first[1]!.id, 4); // anche il requeue ha due tentativi
    await again(a, r1[2]!.id, 6);
    await settled(child, 6)();
    await again(child, runs(child)[0]!.id, 7);
    expect(seen).toHaveLength(13);
    for (const x of seen) {
      expect(x.prov).toEqual(authentic(e, first[0]!.id));
      expect(x.actor).toBe('twitch:anna');
    }
  });

  it('riavvio: run in attesa e run interrotta conservano la provenienza', async () => {
    const q = await queue('ferma', 'ferma', { paused: true });
    const q2 = await queue('ripresa', 'ripresa');
    const waiting = await action('attesa', [see('attesa')], { triggers: REDEEM, queueId: q });
    const broken = await action('interrotta', [see('interrotta')], { triggers: REDEEM, maxAttempts: 2, queueId: q2 });
    const e = redeem();
    await settled(broken, 1)();
    await waitUntil(() => runs(waiting).length === 1);
    db().run("UPDATE automation_runs SET status = 'running' WHERE action_id = ?", [broken]);
    await queue(q2, 'ripresa', { paused: true });
    seen = [];
    await restart();
    await queue(q2, 'ripresa');
    const b = await settled(broken, 2)();
    expect(b.map((x) => x.status)).toEqual(['interrupted', 'done']);
    expect(one('interrotta').prov).toEqual(authentic(e, b[0]!.id));
    await queue(q, 'ferma');
    const w = await settled(waiting, 1)();
    expect(one('attesa').prov).toEqual(authentic(e, w[0]!.id));
  });
});

describe('D — run storiche e riferimenti non validi', () => {
  const strip = (id: string) => db().run("UPDATE automation_runs SET args = json_remove(args, '$.__eventRef') WHERE id = ?", [id]);

  it('run storica da evento: non verificabile, e lo resta con Riesegui, tentativi, azioni accodate e ripresa', async () => {
    const q = await queue('storica', 'storica');
    const child = await action('figlia-s', [see('figlia')]);
    const a = await action('storica', [see('x'), node('core.run_action', { actionId: child, wait: false }), fail()], { triggers: REDEEM, maxAttempts: 2, queueId: q });
    redeem();
    const r = await settled(a, 2)();
    await settled(child, 2)();
    strip(r[0]!.id);
    seen = [];
    engine().requeue(r[0]!.id);
    await settled(a, 4)();
    await settled(child, 4)();
    strip(r[0]!.id);
    db().run("UPDATE automation_runs SET status = 'running', attempt = 1 WHERE id = ?", [r[0]!.id]);
    await queue(q, 'storica', { paused: true });
    await restart();
    await queue(q, 'storica');
    await settled(a, 5)();
    await settled(child, 5)();
    expect(seen).toHaveLength(6);
    // `eventId` e identità sono ancora negli argomenti: non bastano per ricostruire una provenienza autentica
    for (const x of seen) expect(x.prov).toEqual({ status: 'unverified', reason: 'no_reference' });
    expect(byTag('x').every((x) => typeof x.args.eventId === 'string' && x.actor === 'twitch:anna')).toBe(true);
  });

  it('avvio diretto storico: riconosciuto da `source`, anche nei tentativi', async () => {
    const a = await action('manuale-s', [see('x'), fail()], { maxAttempts: 2 });
    engine().enqueue(a, {}, 'manual:admin');
    const r = await settled(a, 2)();
    expect(JSON.parse(r[0]!.args)).not.toHaveProperty('__eventRef');
    expect(byTag('x').map((x) => x.prov)).toEqual(Array(2).fill({ status: 'none', runId: r[0]!.id }));
  });

  it('evento non più presente o identità diversa: non verificabile', async () => {
    const a = await action('mancante', [see('x')], { triggers: REDEEM });
    const e = redeem();
    const [r] = await settled(a, 1)();
    seen = [];
    db().run("UPDATE automation_runs SET args = json_set(args, '$.__actor', 'twitch:altro') WHERE id = ?", [r!.id]);
    engine().requeue(r!.id);
    await settled(a, 2)();
    db().run("UPDATE automation_runs SET args = json_set(args, '$.__eventRef.eventId', 'inesistente') WHERE id = ?", [r!.id]);
    engine().requeue(r!.id);
    await settled(a, 3)();
    expect(byTag('x').map((x) => x.prov)).toEqual([{ status: 'unverified', reason: 'actor_mismatch' }, { status: 'unverified', reason: 'event_missing' }]);
    expect(bus().getEvent(e.id)).not.toBeNull();
  });

  it('forme non valide del riferimento: mai accettate, mai trattate come avvio diretto', () => {
    for (const v of [null, 'x', 1, [], {}, { eventId: '' }, { eventId: 1 }, { eventId: 'x'.repeat(61) }, { eventId: 'e', runId: 7 }, { eventId: 'e', runId: '' }]) {
      expect(readEventRef({ __eventRef: v }, 'manual:admin', 'r'), JSON.stringify(v)).toBeNull();
    }
    for (const src of ['event:e:t', 'action:r', 'retry:r', 'requeue:r', '', 'xmanual:a']) expect(readEventRef({ eventId: 'e' }, src, 'r'), src).toBeNull();
    for (const src of ['manual:a', 'api:a', 'debug:a', 'community:r']) expect(readEventRef({ eventId: 'e' }, src, 'r'), src).toEqual({ eventId: null, runId: 'r' });
    expect(resolveProvenance(null, null, () => null, eventActor)).toEqual({ status: 'unverified', reason: 'no_reference' });
  });
});

describe('E — evento originale ed eventi derivati', () => {
  it('evento personalizzato prodotto da un riscatto: derivato, con catena e identità, mai un riscatto autentico', async () => {
    const b = await action('derivata', [see('derivata')], { triggers: [{ type: 'event.custom', criteria: { name: 'prov.der' } }] });
    const forged = JSON.stringify({ rewardId: 'rw-1', redemptionId: 'red-x', __eventRef: { eventId: 'x' }, __origin: null });
    const a = await action('produce', [see('x'), node('core.trigger_custom_event', { name: 'prov.der', data: forged })], { triggers: REDEEM });
    const e = redeem();
    const [ra] = await settled(a, 1)();
    const [rb] = await settled(b, 1)();
    expect(one('x').prov).toEqual(authentic(e, ra!.id));
    const d = one('derivata');
    expect(d.prov).toMatchObject({ status: 'derived', runId: rb!.id, chain: 1, root: `event:${e.id}`, event: { platform: 'custom', type: 'custom' } });
    expect(d.prov).not.toHaveProperty('redemption');
    expect(d.actor).toBe('twitch:anna');
    // Riesegui azzera la catena, non la natura derivata dell'evento
    engine().requeue(rb!.id);
    await settled(b, 2)();
    expect(byTag('derivata')[1]!.prov).toEqual(d.prov);
  });

  it('anche un evento con la forma di un riscatto Twitch, se prodotto da StreamForge, è derivato', async () => {
    const a = await action('eco', [see('x')], { triggers: REDEEM });
    engine().publish({ platform: 'twitch', type: 'channel_points', sourceId: `eco-${++seq}`, user: { id: '1', login: 'anna', displayName: 'Anna' }, data: { rewardId: 'rw-1', redemptionId: 'red-eco' } }, { kind: 'streamforge', source: 'other', chain: 0, root: 'other:1' });
    await settled(a, 1)();
    expect(one('x').prov).toMatchObject({ status: 'derived', chain: 1, root: 'other:1' });
  });

  it('anti-loop invariato: un’azione che ripubblica il proprio evento non si riattiva', async () => {
    const before = engine().loopGuardStats().blocked.self_trigger;
    const a = await action('ciclo', [see('x'), node('core.trigger_custom_event', { name: 'prov.loop' })], { triggers: [...REDEEM, { type: 'event.custom', criteria: { name: 'prov.loop' } }] });
    redeem();
    await waitUntil(() => engine().loopGuardStats().blocked.self_trigger === before + 1);
    expect(await settled(a, 1)()).toHaveLength(1);
  });

  it('`community_item_used` da operatore, `effect_played`, `soundboard_played` senza origine: derivati', async () => {
    const types = ['community_item_used', 'effect_played', 'soundboard_played'];
    for (const type of types) {
      const e = bus().publish({ platform: 'system', type, user: { id: 'u', login: 'anna', displayName: 'Anna' }, data: {} }).event;
      expect(resolveProvenance({ eventId: e.id, runId: 'r' }, ACTOR_UNVERIFIED, (id) => bus().getEvent(id), eventActor).status, type).toBe('derived');
    }
  });
});

describe('F — altri avvii: nessuna provenienza di riscatto', () => {
  it('manuale, API, debugger e premio dello shop con argomenti di un riscatto reale: `none`', async () => {
    const e = redeem();
    const args = { eventId: e.id, redemptionId: String(e.data.redemptionId), rewardId: 'rw-1', userLogin: 'anna', __eventRef: e.id };
    const child = await action('figlia-n', [see('figlia')]);
    const a = await action('diretta', [see('x'), node('core.run_action', { actionId: child, wait: false })]);
    expect((await inject('POST', `/api/v1/automation/actions/${a}/run`, { args })).status).toBe(202);
    await settled(a, 1)();
    const k = await inject<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'p462a', scopes: ['actions:run'] });
    const x = await srv.sf.app.inject({ method: 'POST', url: `/api/ext/v1/actions/${a}/run`, headers: { authorization: `Bearer ${k.body.key}` }, payload: { args } });
    expect(x.statusCode).toBe(202);
    await settled(a, 2)();
    engine().enqueue(a, { ...args, __eventRef: { eventId: e.id } }, 'community:riscatto-shop', undefined, 'twitch:anna');
    await settled(a, 3)();
    expect((await inject('POST', `/api/v1/automation/actions/${a}/debug`, { args, simulate: false })).status).toBeLessThan(300);
    await settled(a, 4)();
    await settled(child, 4)();
    // il debugger passa gli argomenti del client direttamente all'esecutore: nemmeno la forma esatta è accettata
    const act = engine().store.action(a)!;
    const forged = { __eventRef: { eventId: e.id }, eventId: e.id };
    const id = engine().createDebugRun(act, forged, 'admin');
    await engine().execute(id, a, forged, 1, { beforeNode: async () => {} });
    await settled(child, 5)();
    const ids = runs(a).map((r) => r.id);
    expect(byTag('x').map((y) => y.prov)).toEqual(ids.map((runId) => ({ status: 'none', runId })));
    expect(byTag('figlia').map((y) => y.prov)).toEqual(ids.map((runId) => ({ status: 'none', runId })));
    expect(byTag('x').map((y) => y.actor)).toEqual([null, null, 'twitch:anna', null, null]);
  });

  it('timer, webhook, Bridge ed evento di prova: eventi propri, nessun riscatto, identità invariata', async () => {
    const h = await inject<{ id: string; path: string }>('POST', '/api/v1/extapi/webhooks', { name: 'prov' });
    const a = await action('varie', [see('x')], { triggers: [{ type: 'timer', criteria: { timerId: 'tm' } }, { type: 'webhook', criteria: { hookId: h.body.id } }, { type: 'bridge.hotkey', criteria: { key: 'F9' } }] });
    const forged = { rewardId: 'rw-1', redemptionId: 'red-1', platform: 'twitch', type: 'channel_points' };
    engine().publish({ platform: 'system', type: 'timer', sourceId: `timer:tm:${++seq}`, data: { timerId: 'tm', timerName: 'tm' } });
    await settled(a, 1)();
    expect((await srv.sf.app.inject({ method: 'POST', url: h.body.path, payload: { ...forged, __eventRef: { eventId: 'x' }, __origin: { kind: 'streamforge', chain: 0, root: 'x' } } })).statusCode).toBe(202);
    await settled(a, 2)();
    bus().publish({ platform: 'bridge', type: 'hotkey', user: null, data: { key: 'F9', ...forged } });
    await settled(a, 3)();
    expect(byTag('x').map((x) => [x.prov.status, x.prov.status === 'event' && x.prov.event.platform, x.prov.status === 'event' && x.prov.redemption, x.actor])).toEqual([
      ['event', 'system', null, null],
      ['event', 'webhook', null, ACTOR_UNVERIFIED],
      ['event', 'bridge', null, null],
    ]);
    const b = await action('prova', [see('prova')], { triggers: REDEEM });
    expect((await inject('POST', '/api/v1/events/test', { type: 'channel_points', displayName: 'Anna', idempotencyKey: 'prova-riscatto-0001' })).status).toBe(201);
    await settled(b, 1)();
    expect(one('prova').prov).toMatchObject({ status: 'event', redemption: null, event: { platform: 'system', test: true } });
  });
});

describe('G — Inventory: `chat_use` accodato usa il comando autentico', () => {
  it('`eventId` riscritto prima di «Esegui azione» senza attesa: conta il comando dell’esecuzione, non un altro dello stesso spettatore', async () => {
    const store = new InventoryStore(db());
    const def = { description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null };
    const vero = store.createItem({ name: 'Vero', ...def }).id;
    const altro = store.createItem({ name: 'Altro', ...def }).id;
    for (const [i, item] of [vero, altro].entries()) {
      expect((await call(srv.base, s, 'POST', '/api/v1/community/profiles/twitch:anna/inventory/adjust', { requestId: `p462a-req-00000${i}`, op: 'grant', item, quantity: 5, reason: 'prova' })).status).toBe(200);
    }
    const held = (item: string) => db().get<{ q: number }>("SELECT SUM(quantity) AS q FROM community_inventory WHERE user = 'twitch:anna' AND item_id = ?", [item])!.q;
    expect((await inject('PUT', '/api/v1/automation/commands/provuse', { name: 'provuse', aliases: ['!provuse'], mode: 'start', userCooldownSec: 0, roles: [], cost: 0, enabled: true })).status).toBe(200);
    const say = (text: string) => bus().publish({ platform: 'twitch', type: 'chat_message', sourceId: `p462a-${++seq}`, user: { id: 'anna', login: 'anna', displayName: 'anna' }, message: text, data: { roles: ['viewer'] } }).event;
    const old = await action('vecchio', [see('vecchio')], { triggers: [{ type: 'command', criteria: { commandId: 'provuse' } }] });
    say('!provuse altro 4');
    await settled(old, 1)();
    const oldId = String(one('vecchio').args.eventId);
    quiet();
    const child = await action('consuma', [node('community.chat_use')]);
    const a = await action('comando', [set('eventId', oldId), node('core.run_action', { actionId: child, wait: false })], { triggers: [{ type: 'command', criteria: { commandId: 'provuse' } }] });
    say('!provuse vero 2');
    await settled(a, 1)();
    const [c] = await settled(child, 1)();
    expect(c!.status).toBe('done');
    expect([held(vero), held(altro)]).toEqual([3, 5]);
    engine().requeue(c!.id);
    await settled(child, 2)();
    expect([held(vero), held(altro)]).toEqual([3, 5]);
    expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
  });
});

describe('H — canale del riscatto (Step 4.6.2a.3)', () => {
  it('evento senza canale: riscatto autentico con identità incompleta, anche in figlie, tentativi, Riesegui e riavvio', async () => {
    const child = await action('figlia-c', [see('figlia')]);
    // l'argomento omonimo e un account collegato non completano il valore mancante
    const a = await action('senza canale', [set('broadcasterId', '1001'), see('x'), node('core.run_action', { actionId: child, wait: false }), fail()], { triggers: REDEEM, maxAttempts: 2 });
    const cfg = vi.spyOn(srv.sf.ctx.integrations.get('twitch') as TwitchConnector, 'config').mockReturnValue({ clientId: '', userId: '1001', login: 'streamer', displayName: 'Streamer', scopes: [] });
    const e = redeem({ broadcaster: null });
    expect(e.data).not.toHaveProperty('broadcasterId');
    const r = await settled(a, 2)();
    await settled(child, 2)();
    cfg.mockRestore();
    await restart();
    engine().requeue(r[1]!.id);
    await settled(a, 4)();
    await settled(child, 4)();
    expect(seen).toHaveLength(8);
    for (const x of seen) expect(x.prov).toEqual(authentic(e, r[0]!.id, null));
  });

  it('valore salvato non valido: null, senza perdere il resto della provenienza', () => {
    for (const v of ['', '0', 'abc', ' 1001', '1001\n', '1'.repeat(21), 1001, null, { id: '1001' }]) {
      const e = bus().publish({ platform: 'twitch', type: 'channel_points', sourceId: `canale-${++seq}`, user: { id: 'id-anna', login: 'anna', displayName: 'Anna' }, data: { rewardId: 'rw-1', redemptionId: 'red-v', broadcasterId: v } }).event;
      expect(resolveProvenance({ eventId: e.id, runId: 'r' }, 'twitch:anna', (id) => bus().getEvent(id), eventActor), JSON.stringify(v)).toEqual(authentic(e, 'r', null));
    }
  });

  it('canali diversi: ogni run conserva il proprio; l’argomento è solo informativo', async () => {
    const a = await action('canali', [see('prima'), set('broadcasterId', '3003'), see('dopo')], { triggers: [{ type: 'event.channel_points', criteria: { rewardId: 'rw-canali' } }] });
    const evs = [redeem({ reward: 'rw-canali', broadcaster: '1001' }), redeem({ reward: 'rw-canali', broadcaster: '2002' })];
    const rs = await settled(a, 2)();
    evs.forEach((e, i) => {
      const id = ['1001', '2002'][i]!;
      const mine = seen.filter((x) => x.runId === rs[i]!.id);
      expect(mine.map((x) => x.args.broadcasterId)).toEqual([id, 3003]);
      for (const x of mine) expect(x.prov).toEqual(authentic(e, rs[i]!.id, id));
    });
  });

  it('evento derivato che dichiara un canale: resta derivato, senza riscatto', async () => {
    const b = await action('derivata-c', [see('x')], { triggers: [{ type: 'event.custom', criteria: { name: 'prov.canale' } }] });
    await action('produce-c', [node('core.trigger_custom_event', { name: 'prov.canale', data: '{"broadcasterId":"1001","rewardId":"rw-1","redemptionId":"red-x"}' })], { triggers: REDEEM });
    redeem();
    await settled(b, 1)();
    expect(one('x').prov.status).toBe('derived');
    expect(one('x').prov).not.toHaveProperty('redemption');
  });

  it('bonus Channel Points, Effects e Soundboard come prima; un collegamento non consegna e non chiama Twitch', async () => {
    const calls: string[] = [];
    const invoke = vi.spyOn(srv.sf.ctx.integrations, 'invoke').mockImplementation(async (_id, name) => void calls.push(name));
    const settings = (await inject<{ settings: { earning: { bonuses: Record<string, number> } } }>('GET', '/api/v1/community')).body.settings;
    expect((await inject('PUT', '/api/v1/community/settings', { ...settings, earning: { ...settings.earning, enabled: true, bonuses: { ...settings.earning.bonuses, channelPoints: 7 } } })).status).toBe(200);
    const effect = (await inject<{ effects: { id: string }[] }>('GET', '/api/v1/effects')).body.effects[0]!;
    expect((await inject('POST', '/api/v1/effects/bindings', { kind: 'reward', name: 'Canale', rewardId: 'rw-c', effectId: effect.id })).status).toBeLessThan(300);
    const sound = (await inject<{ sounds: { soundId: string }[] }>('GET', '/api/v1/soundboard')).body.sounds[0]!;
    expect((await inject('POST', '/api/v1/soundboard/rewards', { soundId: sound.soundId, rewardId: 'rw-c' })).status).toBe(201);
    const wrapper = await action('wrapper', [fail()], { triggers: [{ type: 'event.channel_points', criteria: { rewardId: 'rw-c' }, enabled: false }], enabled: false });
    const item = new InventoryStore(db()).createItem({ name: 'Collegato', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
    new ChannelRewardsStore(db()).insertLink({ id: 'l-canale', actionId: wrapper, broadcasterId: '1001', rewardId: 'rw-c', rewardTitle: 'Pozione', kind: 'inventory', itemId: item, quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: true, autoCancel: true, createdAt: Date.now() });
    const count = (t: string) => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
    const inventory = () => ['community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_reward_redemptions'].map(count);
    const before = inventory();
    const e = redeem({ login: 'zoe', reward: 'rw-c' });
    expect(e.data.broadcasterId).toBe('1001');
    await waitUntil(() => db().get<{ points: number }>("SELECT points FROM automation_points WHERE user = 'twitch:zoe'")?.points === 7, 5000);
    const started = () => db().all<{ action_name: string; status: string }>('SELECT action_name, status FROM automation_runs WHERE source LIKE ? ORDER BY action_name', [`event:${e.id}:%`]);
    await waitUntil(() => started().length === 2 && started().every((r) => r.status === 'done'), 5000);
    expect(started().map((r) => r.action_name)).toEqual([expect.stringContaining('Effetto'), expect.stringContaining('Soundboard')]);
    expect(count(`effect_jobs WHERE user LIKE '%zoe%'`)).toBe(1);
    expect(count(`soundboard_plays WHERE user = 'twitch:zoe'`)).toBe(1);
    expect(inventory()).toEqual(before);
    expect(runs(wrapper)).toHaveLength(0);
    expect(calls).toEqual([]);
    invoke.mockRestore();
  });
});
