import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUBACTION_CATALOG, automationRequires, subActionEffect, type AutomationBundle, type ChannelRewardRedemptionsResponse, type InventoryItem, type InventoryItemDef, type StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { mapNotification } from '../src/integrations/twitch/connector.ts';
import { ChannelRewardDelivery, parseRedeemedAt, redemptionIdemKey } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardsStore, type NewLink } from '../src/modules/community/channel-rewards-store.ts';
import { InventoryService, automationContext, fingerprintOf } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { CommunityStore } from '../src/modules/community/store.ts';
import { type Session, type TestServer, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2b — acquisizione autentica e consegna atomica all'inventario. Server, motore Automation, Event Bus, modulo Community e SQLite
// reali su file temporanei; le notifiche Twitch sono sintetiche e passano dalla traduzione reale del connettore. I collegamenti si
// attivano solo scrivendo nel database di prova: nessuna API lo permette.

const CR = '/api/v1/community/channel-rewards';
const RED = 'community_reward_redemptions';
let srv: TestServer;
let s: Session;
let dir: string;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const links = () => new ChannelRewardsStore(db());
const istore = () => new InventoryStore(db());
const blocked = new Set<string>();
const reports: string[] = [];
let shift = 0;
const now = () => Date.now() + shift;

const inventory = (o: { lazyMaxBlocks?: number } = {}) => {
  const c = new CommunityStore(db());
  return new InventoryService(istore(), { now, blocked: (p, l) => blocked.has(`${p}:${l}`), knownUser: () => true, ensureProfile: (u, name, at) => void c.touch(u, name, at) }, o);
};
/** Percorso diretto (evento del bus) sullo stesso database e con le stesse regole del modulo. */
const direct = (o: { lazyMaxBlocks?: number } = {}) =>
  new ChannelRewardDelivery(links(), inventory(o), { now, event: (id) => bus().getEvent(id), blocked: (p, l) => blocked.has(`${p}:${l}`), report: (r) => void reports.push(r) });

const inject = async <T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
};

let seq = 0;
const item = (o: Partial<InventoryItemDef> = {}): InventoryItem => istore().createItem({ name: `Oggetto ${++seq}x`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });
const SINCE = Date.UTC(2026, 0, 1);
const activate = (id: string, since: number | null = SINCE) => db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [since, id]);
/** Collegamento attivo su una ricompensa propria della prova. */
function link(o: Partial<NewLink> = {}, active = true) {
  const n = ++seq;
  const l = links().insertLink({ id: `l${n}`, actionId: `w${n}`, broadcasterId: '1001', rewardId: `rw-${n}`, rewardTitle: 'Pozione', kind: 'inventory', itemId: null, quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: false, autoCancel: false, createdAt: SINCE, ...o });
  if (active) activate(l.id);
  return l;
}
const T0 = '2026-12-20T10:00:00.123456789Z';
interface Redeem { reward: string; login?: string; redemption?: string; broadcaster?: string | null; at?: string | null; platform?: 'twitch' | 'kick'; test?: boolean }
function redeem(o: Redeem): StreamEvent {
  const n = ++seq;
  const l = o.login ?? 'anna';
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', {
    id: o.redemption ?? `red-${n}`, user_id: `id-${l}`, user_login: l, user_name: l.toUpperCase(), user_input: 'testo-privato-dello-spettatore', status: 'unfulfilled',
    ...(o.broadcaster === null ? {} : { broadcaster_user_id: o.broadcaster ?? '1001' }), ...(o.at === null ? {} : { redeemed_at: o.at ?? T0 }), reward: { id: o.reward, title: 'Pozione', cost: 100 },
  }, `msg-${n}`, '1001')!;
  return bus().publish({ ...ev, platform: o.platform ?? 'twitch', ...(o.test ? { test: true } : {}) }).event;
}
const keyOf = (e: StreamEvent) => ({ platform: 'twitch' as const, broadcasterId: String(e.data.broadcasterId), redemptionId: String(e.data.redemptionId) });
const row = (e: StreamEvent) => links().redemption(keyOf(e));
const opOf = (e: StreamEvent) => istore().operationByKey(redemptionIdemKey(keyOf(e)));
const qty = (itemId: string, user = 'twitch:anna') => db().get<{ q: number | null }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE user = ? AND item_id = ?', [user, itemId])!.q ?? 0;
const table = (t: string) => db().all(`SELECT * FROM ${t} ORDER BY rowid`);
/** Registro e inventario. I profili restano fuori: li aggiorna da sé anche l'ascoltatore di Community a ogni evento. */
const world = () => JSON.stringify([RED, 'community_inventory', 'community_inventory_ops', 'community_inventory_moves'].map(table));

type Run = { id: string; status: string; args: string };
const node = (type: string, params: Record<string, unknown> = {}, o: Record<string, unknown> = {}) => ({ id: `n${++seq}`, type, enabled: true, params, ...o });
const deliver = () => node('community.channel_reward');
const set = (name: string, value: string) => node('core.set_argument', { name, value });
const fail = () => node('core.fail', { message: 'fallisce' });
const action = async (subActions: unknown[], reward: string | null, o: Record<string, unknown> = {}) => {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name: `p462b ${++seq}`, queueId: 'default', retryDelayMs: 100, subActions, ...(reward ? { triggers: [{ type: 'event.channel_points', criteria: { rewardId: reward } }] } : {}), ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
const runs = (a: string) => db().all<Run>('SELECT id, status, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const settled = async (a: string, n: number) => {
  await waitUntil(() => runs(a).length === n && runs(a).every((x) => x.status !== 'queued' && x.status !== 'running'), 10_000);
  return runs(a).map((r) => {
    const x = JSON.parse(r.args) as Record<string, unknown>;
    return { id: r.id, status: x.channelRewardStatus, error: x.channelRewardError, item: x.channelRewardItem, quantity: x.channelRewardQuantity, run: r.status };
  });
};

const openServer = async () => {
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => blocked.has(`${p}:${l}`) };
};

/** Il registro e l'inventario si corrispondono, in entrambi i versi. */
function consistent() {
  expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
  expect(db().all(`SELECT redemption_id FROM ${RED} r WHERE local_status = 'delivered' AND NOT EXISTS (SELECT 1 FROM community_inventory_ops o WHERE o.id = r.op_id AND o.idem_key = 'cprw:' || r.platform || ':' || r.broadcaster_id || ':' || r.redemption_id)`)).toEqual([]);
  expect(db().all(`SELECT id FROM community_inventory_ops o WHERE idem_key LIKE 'cprw:%' AND NOT EXISTS (SELECT 1 FROM ${RED} r WHERE r.op_id = o.id AND r.local_status = 'delivered')`)).toEqual([]);
  expect(db().all(`SELECT 1 FROM ${RED} WHERE remote_status <> 'unknown' OR remote_pending IS NOT NULL OR remote_observed_at IS NOT NULL OR local_status = 'started' OR run_id IS NOT NULL`)).toEqual([]);
}

beforeAll(async () => {
  dir = tempDir('sf-p462b-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', ['community', '']);
  d.close();
  await openServer();
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  db().run('UPDATE automation_actions SET enabled = 0');
  blocked.clear();
  reports.length = 0;
  shift = 0;
});

describe('A — acquisizione autentica', () => {
  it('riscatto autentico: consegna, registro, operazione e argomenti; nessuna chiamata a Twitch e nessun’altra azione avviata', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id, quantity: 3 });
    const a = await action([deliver()], l.rewardId);
    const invoke = vi.spyOn(srv.sf.ctx.integrations, 'invoke');
    const before = db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs')!.n;
    const e = redeem({ reward: l.rewardId });
    expect(await settled(a, 1)).toMatchObject([{ run: 'done', status: 'delivered', error: '', item: it1.name, quantity: 3 }]);
    const op = opOf(e)!;
    expect(row(e)).toMatchObject({ rewardId: l.rewardId, linkId: l.id, user: 'twitch:anna', redeemedAt: Date.parse(T0), localStatus: 'delivered', opId: op.id, errorCode: null, remoteStatus: 'unknown', remotePending: null, runId: null, applied: { kind: 'inventory', itemId: it1.id, quantity: 3, expiresInSec: null } });
    expect(op).toMatchObject({ kind: 'grant', actor: 'automation:channel-rewards', ref: `twitch:1001:${String(e.data.redemptionId)}`, result: { user: 'twitch:anna', itemId: it1.id, quantity: 3, source: { runId: runs(a)[0]!.id } } });
    expect(qty(it1.id)).toBe(3);
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockRestore();
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs')!.n).toBe(before + 1);
    expect(JSON.stringify(table(RED))).not.toContain('testo-privato');
    consistent();
  });

  it('gli argomenti riscritti non cambiano riscatto, ricompensa, canale, data o destinatario', async () => {
    const it1 = item();
    const other = item();
    const l = link({ itemId: it1.id });
    const rich = link({ itemId: other.id, quantity: 50 });
    const victim = redeem({ reward: rich.rewardId, login: 'vittima' });
    const a = await action([set('eventId', victim.id), set('rewardId', rich.rewardId), set('redemptionId', String(victim.data.redemptionId)), set('broadcasterId', '2002'), set('redeemedAt', '2030-01-01T00:00:00Z'), set('userLogin', 'vittima'), set('user', 'vittima'), set('__actor', '@admin'), deliver()], l.rewardId);
    const e = redeem({ reward: l.rewardId });
    expect(await settled(a, 1)).toMatchObject([{ status: 'delivered', item: it1.name }]);
    expect(row(e)).toMatchObject({ user: 'twitch:anna', redeemedAt: Date.parse(T0) });
    expect(row(victim)).toBeNull();
    expect([qty(it1.id), qty(other.id, 'twitch:vittima')]).toEqual([1, 0]);
  });

  it('canale o ricompensa diversi da quelli del collegamento: non applicabile, nulla registrato', () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const before = world();
    for (const e of [redeem({ reward: l.rewardId, broadcaster: '2002' }), redeem({ reward: 'rw-altra' })]) expect(direct().fromEvent(e)).toEqual({ status: 'not_applicable', error: 'no_link' });
    expect(world()).toBe(before);
  });

  it('identità incompleta, storica, di prova o di un’altra piattaforma: provenienza insufficiente, nulla registrato', () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const before = world();
    const cases: [Partial<Redeem>, string][] = [
      [{ broadcaster: null }, 'missing_broadcaster'], [{ at: null }, 'missing_timestamp'], [{ redemption: '' }, 'not_redemption'], [{ redemption: 'con spazi' }, 'invalid_identity'],
      [{ redemption: 'x'.repeat(81) }, 'invalid_identity'], [{ platform: 'kick' }, 'not_redemption'], [{ test: true }, 'test_event'], [{ login: 'due parole' }, 'invalid_identity'],
    ];
    for (const [o, error] of cases) expect(direct().fromEvent(redeem({ reward: l.rewardId, ...o })), error).toEqual({ status: 'unverified', error });
    expect(direct().fromEvent({ id: 'inesistente' })).toEqual({ status: 'unverified', error: 'unverified' });
    // Evento prodotto da StreamForge con i dati di un riscatto: derivato.
    const forged = bus().publish({ platform: 'twitch', type: 'channel_points', sourceId: `f${++seq}`, user: { id: '1', login: 'anna', displayName: 'A' }, data: { rewardId: l.rewardId, redemptionId: 'falso', broadcasterId: '1001', redeemedAt: T0, __origin: { kind: 'streamforge', source: 'action', chain: 0, root: 'x' } } }).event;
    expect(direct().fromEvent(forged)).toEqual({ status: 'unverified', error: 'derived' });
    expect(world()).toBe(before);
  });

  it('avvio manuale ed evento derivato da un riscatto: nessuna consegna', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const manual = await action([deliver()], null);
    expect((await inject('POST', `/api/v1/automation/actions/${manual}/run`, { args: { rewardId: l.rewardId, redemptionId: 'x', broadcasterId: '1001', redeemedAt: T0, platform: 'twitch', userLogin: 'anna' } })).status).toBe(202);
    expect(await settled(manual, 1)).toMatchObject([{ status: 'unverified', error: 'no_event', item: '', quantity: 0 }]);
    const child = await action([deliver()], null, { triggers: [{ type: 'event.custom', criteria: {} }] });
    await action([node('core.trigger_custom_event', { name: 'figlio', data: '{}' })], l.rewardId);
    const e = redeem({ reward: l.rewardId });
    expect(await settled(child, 1)).toMatchObject([{ status: 'unverified', error: 'derived' }]);
    expect(row(e)).toBeNull();
    expect(qty(it1.id)).toBe(0);
  });
});

describe('B — istante del riscatto e attivazione', () => {
  it('data della notifica: validazione rigorosa, conservata com’è, mai sostituita', () => {
    expect(parseRedeemedAt(T0)).toBe(Date.UTC(2026, 11, 20, 10, 0, 0, 123));
    expect(parseRedeemedAt('2024-02-29T23:59:59Z')).toBe(Date.UTC(2024, 1, 29, 23, 59, 59));
    for (const v of [undefined, null, 0, 1766224800000, '', '2026-12-20', '2026-12-20 10:00:00Z', '2026-12-20T10:00:00', '2026-12-20T10:00:00+01:00', '2026-12-20T10:00:00.1234567890Z', '2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '2026-12-20T24:00:00Z', '2026-12-20T10:00:00Z\n', '1969-12-31T23:59:59Z', [T0]]) expect(parseRedeemedAt(v), JSON.stringify(v)).toBeNull();
    const e = redeem({ reward: 'rw-data' });
    expect(e.data.redeemedAt).toBe(T0);
    expect(redeem({ reward: 'rw-data', at: null }).data).not.toHaveProperty('redeemedAt');
    expect(e.occurredAt).not.toBe(T0);
  });

  it('active_since: escluso un millisecondo prima, incluso l’istante esatto; vale per entrambi i percorsi', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    activate(l.id, Date.parse(T0));
    const a = await action([deliver()], l.rewardId);
    const early = redeem({ reward: l.rewardId, at: '2026-12-20T10:00:00.122999Z' });
    expect(await settled(a, 1)).toMatchObject([{ status: 'not_applicable', error: 'before_activation' }]);
    expect(direct().fromEvent(early)).toEqual({ status: 'not_applicable', error: 'before_activation' });
    expect(row(early)).toBeNull();
    redeem({ reward: l.rewardId, at: '2026-12-20T10:00:00.123Z' });
    expect((await settled(a, 2))[1]).toMatchObject({ status: 'delivered' });
    activate(l.id, null);
    expect(direct().fromEvent(redeem({ reward: l.rewardId }))).toEqual({ status: 'not_applicable', error: 'link_disabled' });
    expect(qty(it1.id)).toBe(1);
  });
});

describe('C — collegamenti spenti, archiviati, a un’azione', () => {
  it('spento, archiviato o di tipo azione: nessuna acquisizione e nessun avvio', async () => {
    const it1 = item();
    const off = link({ itemId: it1.id }, false);
    const arch = link({ itemId: it1.id });
    links().archiveLink(arch.id, now());
    const chosen = await action([node('core.log', { message: 'mai' })], null);
    const act = link({ kind: 'action', itemId: null, quantity: null, targetActionId: chosen });
    const before = world();
    for (const [l, error] of [[off, 'link_disabled'], [arch, 'no_link'], [act, 'action_link']] as const) {
      const a = await action([deliver()], l.rewardId);
      redeem({ reward: l.rewardId });
      expect(await settled(a, 1)).toMatchObject([{ run: 'done', status: 'not_applicable', error }]);
    }
    expect(world()).toBe(before);
    expect(runs(chosen)).toEqual([]);
  });

  it('riscatto in attesa: resta fermo se il collegamento si spegne o si archivia, anche con uno nuovo; consegnato resta riconosciuto', () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const done = redeem({ reward: l.rewardId });
    expect(direct().fromEvent(done).status).toBe('delivered');
    const waiting = redeem({ reward: l.rewardId });
    links().acquire({ linkId: l.id, redemptionId: String(waiting.data.redemptionId), user: 'twitch:anna', redeemedAt: Date.parse(T0), at: now() });
    const before = world();
    db().run('UPDATE community_reward_links SET enabled = 0 WHERE id = ?', [l.id]);
    expect(direct().fromEvent(waiting)).toEqual({ status: 'not_applicable', error: 'link_disabled' });
    links().archiveLink(l.id, now());
    link({ itemId: it1.id, rewardId: l.rewardId, quantity: 9 });
    expect(direct().fromEvent(waiting)).toEqual({ status: 'not_applicable', error: 'link_archived' });
    expect(direct().fromEvent(done).status).toBe('already_delivered');
    expect(world()).toBe(before);
  });
});

describe('D — una sola consegna', () => {
  it('notifica doppia, stesso riscatto con un altro id di messaggio, più nodi, più azioni e percorso diretto', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id, quantity: 2 });
    const a = await action([node('logic.group', { concurrent: true }, { children: [deliver(), deliver(), deliver()] }), node('logic.repeat', { count: '3' }, { children: [deliver()] })], l.rewardId, { concurrent: true });
    const b = await action([deliver()], l.rewardId, { concurrent: true });
    const e = redeem({ reward: l.rewardId, redemption: 'red-doppio' });
    const again = redeem({ reward: l.rewardId, redemption: 'red-doppio' });
    expect(again.id).not.toBe(e.id);
    expect(bus().publish({ platform: 'twitch', type: 'channel_points', sourceId: e.sourceId, data: {} }).duplicate).toBe(true);
    const all = [...(await settled(a, 2)), ...(await settled(b, 2))];
    expect(all.every((x) => x.status === 'delivered' || x.status === 'already_delivered')).toBe(true);
    for (const x of [e, again]) expect(direct().fromEvent(x)).toMatchObject({ status: 'already_delivered', quantity: 2, opId: row(e)!.opId });
    expect(qty(it1.id)).toBe(2);
    expect(db().all(`SELECT 1 FROM ${RED} WHERE redemption_id = 'red-doppio'`)).toHaveLength(1);
    expect(istore().operationsByRef('twitch:1001:red-doppio')).toHaveLength(1);
    // Lo stesso id di riscatto in un altro canale è un altro riscatto.
    const abroad = link({ itemId: it1.id, broadcasterId: '2002', rewardId: l.rewardId });
    expect(direct().fromEvent(redeem({ reward: abroad.rewardId, redemption: 'red-doppio', broadcaster: '2002' })).status).toBe('delivered');
    consistent();
  });

  it('nuovi tentativi, Riesegui, riavvio, modifica, archiviazione e nuovo collegamento: sempre la consegna originale', async () => {
    const it1 = item({ ttlSec: 86_400 });
    const it2 = item();
    const l = link({ itemId: it1.id, quantity: 2 });
    const a = await action([deliver(), fail()], l.rewardId, { maxAttempts: 2 });
    const e = redeem({ reward: l.rewardId });
    expect((await settled(a, 2)).map((x) => x.status)).toEqual(['delivered', 'already_delivered']);
    const frozen = world();
    const again = async (n: number) => {
      expect((await inject('POST', `/api/v1/automation/runs/${runs(a)[0]!.id}/requeue`)).status).toBe(200);
      expect((await settled(a, n)).slice(2).every((x) => x.status === 'already_delivered' && x.item === it1.name && x.quantity === 2)).toBe(true);
    };
    await again(4);
    links().updateLink(l.id, { itemId: it2.id, quantity: 7, expiresInSec: 60, targetActionId: null, autoFulfill: false, autoCancel: false }, now());
    await again(6);
    await srv.close();
    await openServer();
    await again(8);
    links().archiveLink(l.id, now());
    link({ itemId: it2.id, quantity: 7, rewardId: l.rewardId });
    istore().archiveItem(it1.id, now());
    await again(10);
    expect(world()).toBe(frozen);
    expect(row(e)!.applied).toMatchObject({ itemId: it1.id, quantity: 2, expiresInSec: 86_400 });
    expect([qty(it1.id), qty(it2.id)]).toEqual([2, 0]);
    consistent();
  }, 30_000);

  it('esecuzione interrotta dopo la consegna e ripresa all’avvio: nessuna seconda consegna', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const a = await action([deliver()], l.rewardId, { maxAttempts: 2 });
    redeem({ reward: l.rewardId });
    await settled(a, 1);
    db().run("UPDATE automation_runs SET status = 'running', finished_at = NULL WHERE action_id = ?", [a]);
    const frozen = world();
    await srv.close();
    await openServer();
    expect((await settled(a, 2))[1]).toMatchObject({ status: 'already_delivered' });
    expect(world()).toBe(frozen);
  }, 20_000);

  it('dati diversi per lo stesso riscatto (ricompensa, spettatore, data): conflitto, nessuna modifica', () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const other = link({ itemId: it1.id });
    const e = redeem({ reward: l.rewardId });
    expect(direct().fromEvent(e).status).toBe('delivered');
    const before = world();
    const redemption = String(e.data.redemptionId);
    for (const o of [{ reward: other.rewardId }, { reward: l.rewardId, login: 'berto' }, { reward: l.rewardId, at: '2026-12-20T10:00:01Z' }]) expect(direct().fromEvent(redeem({ redemption, ...o }))).toEqual({ status: 'conflict', error: 'redemption_mismatch' });
    expect(world()).toBe(before);
    expect(reports).toEqual(['redemption_mismatch', 'redemption_mismatch', 'redemption_mismatch']);
  });
});

describe('E — rifiuti certi e condizioni temporanee', () => {
  it('oggetto spento, archiviato o assente, limite, utente bloccato: rifiuto definitivo che non si riapre da solo', () => {
    const off = item({ enabled: false });
    const arch = item();
    istore().archiveItem(arch.id, now());
    const cap = item({ maxPerUser: 2 });
    const free = item();
    const cases = [[off.id, 1, 'disabled'], [arch.id, 1, 'disabled'], ['inesistente', 1, 'not_found'], [cap.id, 3, 'limit'], [free.id, 1, 'blocked']] as const;
    for (const [itemId, quantity, error] of cases) {
      const l = link({ itemId, quantity });
      const e = redeem({ reward: l.rewardId, login: `rif-${error}` });
      if (error === 'blocked') blocked.add('twitch:rif-blocked');
      const stock = JSON.stringify([table('community_inventory'), table('community_inventory_ops'), table('community_inventory_moves')]);
      expect(direct().fromEvent(e), error).toEqual({ status: 'rejected', error });
      expect(row(e)).toMatchObject({ localStatus: 'rejected', opId: null, errorCode: error });
      // La causa sparisce, il rifiuto resta.
      blocked.clear();
      if (error === 'limit') istore().updateItem(cap.id, { ...cap, maxPerUser: 0 });
      const saved = JSON.stringify(row(e));
      expect(direct().fromEvent(e)).toEqual({ status: 'rejected', error });
      expect(JSON.stringify(row(e))).toBe(saved);
      expect(JSON.stringify([table('community_inventory'), table('community_inventory_ops'), table('community_inventory_moves')])).toBe(stock);
    }
    consistent();
  });

  it('spettatore bloccato dopo la consegna: l’esito non si restituisce (D-73) e nulla cambia; sbloccato, si riconosce', () => {
    const l = link({ itemId: item().id });
    const e = redeem({ reward: l.rewardId, login: 'poi-bloccata' });
    direct().fromEvent(e);
    const before = world();
    blocked.add('twitch:poi-bloccata');
    expect(direct().fromEvent(e)).toEqual({ status: 'not_applicable', error: 'blocked' });
    blocked.clear();
    expect(direct().fromEvent(e).status).toBe('already_delivered');
    expect(world()).toBe(before);
  });

  it('durata: quella del collegamento o quella del catalogo, fissata all’acquisizione; scadenza dalla consegna effettiva; mai ricalcolata', () => {
    const it1 = item({ ttlSec: 600 });
    const own = link({ itemId: it1.id, expiresInSec: 60 });
    const cat = link({ itemId: it1.id });
    const expiry = (e: StreamEvent) => {
      const op = opOf(e)!;
      return (Number(op.result.expiresAt) - op.createdAt) / 1000;
    };
    const a = redeem({ reward: own.rewardId, login: 'durata' });
    const b = redeem({ reward: cat.rewardId, login: 'durata' });
    for (const e of [a, b]) expect(direct().fromEvent(e).status).toBe('delivered');
    expect([expiry(a), expiry(b)]).toEqual([60, 600]);
    // In attesa dall'acquisizione: entrambe le durate restano quelle fissate, anche se poi cambiano collegamento e catalogo.
    const pending = [redeem({ reward: own.rewardId, login: 'durata' }), redeem({ reward: cat.rewardId, login: 'durata' })];
    pending.forEach((e, i) => links().acquire({ linkId: [own, cat][i]!.id, redemptionId: String(e.data.redemptionId), user: 'twitch:durata', redeemedAt: Date.parse(T0), at: now() }));
    links().updateLink(own.id, { itemId: it1.id, quantity: 5, expiresInSec: 5, targetActionId: null, autoFulfill: false, autoCancel: false }, now());
    istore().updateItem(it1.id, { ...it1, ttlSec: 900 });
    shift = 30_000;
    for (const e of pending) expect(direct().fromEvent(e)).toMatchObject({ status: 'delivered', quantity: 1 });
    expect(pending.map(expiry)).toEqual([60, 600]);
    const frozen = world();
    shift = 3_600_000;
    for (const e of [a, b, ...pending]) expect(direct().fromEvent(e).status).toBe('already_delivered');
    expect(world()).toBe(frozen);
  });

  it('inventario occupato: riscatto registrato e in attesa, nessun movimento; il tentativo successivo consegna una volta', () => {
    const it1 = item();
    const l = link({ itemId: it1.id, quantity: 2 });
    const user = 'twitch:occupata';
    const old = now() - 1_000_000;
    // Con un blocco per mutazione bastano 501 lotti già scaduti.
    db().transaction(() => {
      for (let i = 0; i <= 500; i++) istore().record({ id: `occ${i}`, idemKey: `occ${i}`, fingerprint: '0'.repeat(64), kind: 'grant', ref: null, actor: null, reason: '', result: {}, createdAt: old }, [{ user, itemId: it1.id, itemName: it1.name, expiresAt: old + 1 + i, delta: 1 }]);
    });
    const e = redeem({ reward: l.rewardId, login: 'occupata' });
    const stock = JSON.stringify([table('community_inventory'), table('community_inventory_ops')]);
    for (let i = 0; i < 2; i++) expect(direct({ lazyMaxBlocks: 1 }).fromEvent(e)).toEqual({ status: 'temporary', error: 'busy' });
    expect(row(e)).toMatchObject({ localStatus: 'received', opId: null, errorCode: 'busy' });
    expect(JSON.stringify([table('community_inventory'), table('community_inventory_ops')])).toBe(stock);
    links().updateLink(l.id, { itemId: it1.id, quantity: 9, expiresInSec: null, targetActionId: null, autoFulfill: false, autoCancel: false }, now());
    expect(direct().fromEvent(e)).toMatchObject({ status: 'delivered', quantity: 2 });
    expect(row(e)).toMatchObject({ localStatus: 'delivered', errorCode: null });
    expect(qty(it1.id, user)).toBe(2);
    consistent();
  });

  it('database bloccato da un’altra connessione: esito temporaneo, nessuna scrittura; poi consegna', () => {
    const l = link({ itemId: item().id });
    const e = redeem({ reward: l.rewardId });
    const other = new Database(join(dir, 'streamforge.db'));
    db().exec('PRAGMA busy_timeout = 20');
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(direct().fromEvent(e)).toEqual({ status: 'temporary', error: 'database_busy' });
      expect(row(e)).toBeNull();
      other.exec('ROLLBACK');
    } finally {
      db().exec('PRAGMA busy_timeout = 3000');
      other.close();
    }
    expect(direct().fromEvent(e).status).toBe('delivered');
  });
});

describe('E2 — durata effettiva, configurazione e riconoscimento (Step 4.6.2b.2)', () => {
  /** Lotti già scaduti: con `lazyMaxBlocks: 1` ne bastano 501 per rispondere `busy`, con il servizio del modulo 20.001. */
  const crowd = (login: string, it1: InventoryItem, n: number) => {
    const old = now() - 1_000_000_000;
    const tag = `folla${++seq}-`;
    db().transaction(() => {
      istore().record({ id: tag, idemKey: tag, fingerprint: '0'.repeat(64), kind: 'grant', ref: null, actor: null, reason: '', result: {}, createdAt: old }, Array.from({ length: n }, (_, i) => ({ user: `twitch:${login}`, itemId: it1.id, itemName: it1.name, expiresAt: old + 1 + i, delta: 1 })));
    });
  };
  const DAY = 86_400_000;

  it.each([
    ['del collegamento, catalogo a scadenza', 60, 600, 900, 60],
    ['del collegamento, catalogo permanente', 60, null, 900, 60],
    ['del catalogo, poi più lunga', null, 600, 900, 600],
    ['del catalogo, che poi diventa permanente', null, 600, null, 600],
    ['permanente, catalogo che poi scade', null, null, 900, null],
    ['permanente, catalogo invariato', null, null, null, null],
  ] as const)('durata %s: fissata all’acquisizione, un tentativo «busy» non la consuma e la ripetizione non la ricalcola', (_n, own, catalog, later, effective) => {
    const it1 = item({ ttlSec: catalog });
    const l = link({ itemId: it1.id, expiresInSec: own });
    const user = `att${seq}`;
    crowd(user, it1, 501);
    const e = redeem({ reward: l.rewardId, login: user });
    expect(direct({ lazyMaxBlocks: 1 }).fromEvent(e)).toEqual({ status: 'temporary', error: 'busy' });
    const { applied } = row(e)!;
    expect(applied).toMatchObject({ itemId: it1.id, quantity: 1, expiresInSec: effective });
    istore().updateItem(it1.id, { ...it1, ttlSec: later });
    links().updateLink(l.id, { itemId: it1.id, quantity: 4, expiresInSec: 5, targetActionId: null, autoFulfill: false, autoCancel: false }, now());
    // Il nuovo tentativo arriva un giorno dopo: la durata parte da qui.
    shift = DAY;
    expect(direct().fromEvent(e)).toMatchObject({ status: 'delivered', quantity: 1 });
    const op = opOf(e)!;
    expect(op.createdAt).toBeGreaterThanOrEqual(Date.now() + DAY - 60_000);
    expect(op.result.expiresAt).toBe(effective === null ? 0 : op.createdAt + effective * 1000);
    expect(istore().availableLots(`twitch:${user}`, it1.id, now())).toMatchObject([{ expiresAt: op.result.expiresAt, quantity: 1 }]);
    const frozen = world();
    istore().updateItem(it1.id, { ...it1, name: `Rinominato ${seq}x`, enabled: false, ttlSec: 7 });
    shift = 3 * DAY;
    expect(direct().fromEvent(e)).toMatchObject({ status: 'already_delivered', opId: op.id, itemName: it1.name });
    expect(world()).toBe(frozen);
    expect(row(e)!.applied).toEqual(applied);
    consistent();
  });

  it('errore di configurazione: riscatto in attesa, distinto da rifiuto, attesa e conflitto; nessuna consegna e nessuna chiamata', async () => {
    const it1 = item();
    // Durata ammessa dallo schema, ma la scadenza supererebbe l'ultimo istante rappresentabile.
    const l = link({ itemId: it1.id, expiresInSec: 8_640_000_000_000 });
    const a = await action([deliver()], l.rewardId);
    const invoke = vi.spyOn(srv.sf.ctx.integrations, 'invoke');
    const e = redeem({ reward: l.rewardId });
    expect(await settled(a, 1)).toEqual([expect.objectContaining({ run: 'done', status: 'configuration_error', error: 'invalid', item: '', quantity: 0 })]);
    expect(row(e)).toMatchObject({ localStatus: 'received', opId: null, errorCode: 'configuration_error', remoteStatus: 'unknown', remotePending: null });
    const before = world();
    expect(direct().fromEvent(e)).toEqual({ status: 'configuration_error', error: 'invalid' });
    expect(reports).toEqual(['configuration_error']);
    expect(world()).toBe(before);
    expect([opOf(e), qty(it1.id)]).toEqual([null, 0]);
    const reg = async (status: string) => (await inject<ChannelRewardRedemptionsResponse>('GET', `${CR}/redemptions?linkId=${l.id}&status=${status}`)).body.redemptions.map((x) => x.errorCode);
    expect([await reg('received'), await reg('rejected')]).toEqual([['configuration_error'], []]);
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockRestore();
    consistent();
  });

  it('sotto-azione: «temporary» non è una consegna, non avvia nulla e non chiama Twitch; un Riesegui successivo consegna una volta', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id, quantity: 2 });
    crowd('affollata', it1, 20_001);
    const a = await action([deliver()], l.rewardId, { maxAttempts: 3 });
    const invoke = vi.spyOn(srv.sf.ctx.integrations, 'invoke');
    const total = db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs')!.n;
    const e = redeem({ reward: l.rewardId, login: 'affollata' });
    // Oggi l'esecuzione termina bene: i nuovi tentativi automatici dei wrapper non esistono ancora.
    expect(await settled(a, 1)).toMatchObject([{ run: 'done', status: 'temporary', error: 'busy', item: '', quantity: 0 }]);
    expect(row(e)).toMatchObject({ localStatus: 'received', opId: null, errorCode: 'busy' });
    expect(opOf(e)).toBeNull();
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs')!.n).toBe(total + 1);
    // La pulizia mirata già esistente libera i lotti.
    await waitUntil(() => istore().dueLotsOfPair('twitch:affollata', it1.id, now(), 1).length === 0, 10_000);
    expect(row(e)!.localStatus).toBe('received');
    expect((await inject('POST', `/api/v1/automation/runs/${runs(a)[0]!.id}/requeue`)).status).toBe(200);
    expect((await settled(a, 2))[1]).toMatchObject({ status: 'delivered', quantity: 2 });
    expect(qty(it1.id, 'twitch:affollata')).toBe(2);
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockRestore();
    consistent();
  }, 20_000);

  it('spettatore bloccato dopo la consegna: la sotto-azione non mostra l’esito, il registro resta «delivered»', async () => {
    const l = link({ itemId: item().id });
    const a = await action([deliver()], l.rewardId);
    const e = redeem({ reward: l.rewardId, login: 'bloccata-dopo' });
    await settled(a, 1);
    const saved = row(e)!;
    expect(saved.localStatus).toBe('delivered');
    blocked.add('twitch:bloccata-dopo');
    await inject('POST', `/api/v1/automation/runs/${runs(a)[0]!.id}/requeue`);
    expect((await settled(a, 2))[1]).toMatchObject({ status: 'not_applicable', error: 'blocked', item: '', quantity: 0 });
    expect(row(e)).toEqual(saved);
    const r = await inject<ChannelRewardRedemptionsResponse>('GET', `${CR}/redemptions?linkId=${l.id}`);
    expect(r.body.redemptions).toMatchObject([{ status: 'delivered', operationId: saved.opId, errorCode: null }]);
  });

  it('istante: scritture equivalenti dello stesso riscatto non sono un conflitto, nei due percorsi; un istante diverso sì', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const a = await action([deliver()], l.rewardId);
    const at = (v: string) => redeem({ reward: l.rewardId, redemption: 'red-istante', at: v });
    const first = at('2026-12-20T10:00:00Z');
    await settled(a, 1);
    const same = ['2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000000000Z', '2026-12-20T10:00:00.0009Z'].map(at);
    expect((await settled(a, 4)).map((x) => x.status)).toEqual(['delivered', 'already_delivered', 'already_delivered', 'already_delivered']);
    for (const e of same) expect(direct().fromEvent(e).status).toBe('already_delivered');
    expect(row(first)!.redeemedAt).toBe(Date.UTC(2026, 11, 20, 10));
    const other = at('2026-12-20T10:00:00.001Z');
    expect((await settled(a, 5))[4]).toMatchObject({ status: 'conflict', error: 'redemption_mismatch' });
    expect(direct().fromEvent(other)).toEqual({ status: 'conflict', error: 'redemption_mismatch' });
    expect(qty(it1.id)).toBe(1);
  });
});

describe('F — atomicità', () => {
  // Guasto reale di SQLite in ciascun punto della transazione. ABORT annulla l'istruzione, ROLLBACK l'intera transazione.
  const POINTS: [string, string][] = [
    ['acquisizione', `AFTER INSERT ON ${RED}`],
    ['saldo', 'AFTER INSERT ON community_inventory'],
    ['operazione', 'AFTER INSERT ON community_inventory_ops'],
    ['movimento', 'AFTER INSERT ON community_inventory_moves'],
    ['passaggio di stato', `AFTER UPDATE OF local_status ON ${RED}`],
  ];
  it.each(POINTS.flatMap(([name, when]) => (['ABORT', 'ROLLBACK'] as const).map((how) => [name, how, when] as const)))('guasto su %s (%s): nulla resta scritto, errore rilanciato; il tentativo successivo consegna una volta', (_name, how, when) => {
    const it1 = item();
    const l = link({ itemId: it1.id, quantity: 2 });
    const e = redeem({ reward: l.rewardId, login: 'guasto' });
    const before = world();
    db().exec(`CREATE TEMP TRIGGER guasto ${when} BEGIN SELECT RAISE(${how}, 'guasto di prova'); END`);
    try {
      expect(() => direct().fromEvent(e)).toThrow(/guasto di prova/);
    } finally {
      db().exec('DROP TRIGGER guasto');
    }
    expect(world()).toBe(before);
    expect(db().health).toMatchObject({ state: 'ok', depth: 0 });
    expect(direct().fromEvent(e)).toMatchObject({ status: 'delivered', quantity: 2 });
    expect(qty(it1.id, 'twitch:guasto')).toBe(2);
    consistent();
  });

  it('nella sotto-azione: il nodo fallisce senza dichiarare un esito e il nuovo tentativo consegna una volta', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const a = await action([deliver()], l.rewardId, { maxAttempts: 2, retryDelayMs: 300_000 });
    db().exec(`CREATE TEMP TRIGGER guasto AFTER UPDATE OF local_status ON ${RED} BEGIN SELECT RAISE(ABORT, 'guasto di prova'); END`);
    const e = redeem({ reward: l.rewardId });
    try {
      await waitUntil(() => runs(a).length === 2, 10_000);
    } finally {
      db().exec('DROP TRIGGER guasto');
    }
    expect(runs(a).map((r) => r.status)).toEqual(['failed', 'queued']);
    expect([row(e), opOf(e), qty(it1.id)]).toEqual([null, null, 0]);
    db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [a]);
    srv.sf.modules.automation.engine.pump();
    expect((await settled(a, 2))[1]).toMatchObject({ run: 'done', status: 'delivered' });
    expect(qty(it1.id)).toBe(1);
    consistent();
  });

  it('il savepoint di `grant` appartiene alla transazione esterna: annullata questa, non resta nulla', () => {
    const it1 = item();
    const before = world();
    expect(() =>
      db().transaction(() => {
        expect(inventory().grant(automationContext({ actionId: 'x', runId: 'y' }), { idemKey: `prova-${++seq}`, user: 'twitch:anna', item: it1.id, quantity: 1 }).ok).toBe(true);
        expect(qty(it1.id)).toBe(1);
        throw new Error('annulla');
      }),
    ).toThrow('annulla');
    expect(world()).toBe(before);
  });
});

describe('G — operazioni già presenti e incoerenze', () => {
  /** Consegna completa, poi la riga del registro torna in attesa: come se si fosse perso solo il passaggio di stato. */
  const lost = (login = 'persa') => {
    const it1 = item();
    const l = link({ itemId: it1.id, quantity: 2 });
    const e = redeem({ reward: l.rewardId, login });
    expect(direct().fromEvent(e).status).toBe('delivered');
    const opId = row(e)!.opId!;
    db().run(`UPDATE ${RED} SET local_status = 'received', op_id = NULL WHERE redemption_id = ?`, [String(e.data.redemptionId)]);
    return { it1, l, e, opId };
  };
  const stock = () => JSON.stringify([table('community_inventory'), table('community_inventory_ops'), table('community_inventory_moves')]);

  it('operazione coerente: riconosciuta senza nuovi movimenti, anche a collegamento spento; idem se manca l’intera riga', () => {
    const { l, e, opId } = lost();
    const before = stock();
    db().run('UPDATE community_reward_links SET enabled = 0 WHERE id = ?', [l.id]);
    expect(direct().fromEvent(e)).toMatchObject({ status: 'already_delivered', opId, quantity: 2 });
    expect(row(e)).toMatchObject({ localStatus: 'delivered', opId });
    activate(l.id);
    db().run(`DELETE FROM ${RED} WHERE redemption_id = ?`, [String(e.data.redemptionId)]);
    expect(direct().fromEvent(e)).toMatchObject({ status: 'already_delivered', opId });
    expect(stock()).toBe(before);
    consistent();
  });

  it.each([
    ['spettatore', "result = json_set(result, '$.user', 'twitch:altro')"],
    ['oggetto', "result = json_set(result, '$.itemId', 'altro')"],
    ['quantità', "result = json_set(result, '$.quantity', 5)"],
    ['configurazione', `fingerprint = '${fingerprintOf({ op: 'grant' })}'`],
    ['tipo', "kind = 'purchase'"],
    ['riferimento', "ref = 'twitch:1001:altro'"],
    ['autore', "actor = 'automation:altra'"],
  ])('operazione con %s diverso: conflitto, nessuna consegna e nessuna correzione', (_n, change) => {
    const { e, opId } = lost();
    const original = db().get<Record<string, string>>('SELECT * FROM community_inventory_ops WHERE id = ?', [opId])!;
    db().run(`UPDATE community_inventory_ops SET ${change} WHERE id = ?`, [opId]);
    const before = stock();
    for (let i = 0; i < 2; i++) expect(direct().fromEvent(e)).toEqual({ status: 'conflict', error: 'operation_mismatch' });
    expect(row(e)).toMatchObject({ localStatus: 'received', opId: null, errorCode: 'operation_mismatch' });
    expect(stock()).toBe(before);
    expect(reports).toEqual(['operation_mismatch', 'operation_mismatch']);
    db().run('UPDATE community_inventory_ops SET result = ?, fingerprint = ?, kind = ?, ref = ?, actor = ? WHERE id = ?', [original.result!, original.fingerprint!, original.kind!, original.ref!, original.actor!, opId]);
    expect(direct().fromEvent(e).status).toBe('already_delivered');
    consistent();
  });

  it('consegnato senza operazione, rifiutato con operazione, configurazione illeggibile: conflitto, stato invariato', () => {
    const a = lost('caso-a');
    db().run(`UPDATE ${RED} SET local_status = 'delivered', op_id = 'inesistente' WHERE redemption_id = ?`, [String(a.e.data.redemptionId)]);
    expect(direct().fromEvent(a.e)).toEqual({ status: 'conflict', error: 'operation_mismatch' });
    expect(row(a.e)).toMatchObject({ localStatus: 'delivered', opId: 'inesistente' });
    db().run("UPDATE community_inventory_ops SET idem_key = 'spostata' WHERE id = ?", [a.opId]);
    expect(direct().fromEvent(a.e)).toEqual({ status: 'conflict', error: 'operation_missing' });
    db().run('UPDATE community_inventory_ops SET idem_key = ? WHERE id = ?', [redemptionIdemKey(keyOf(a.e)), a.opId]);
    db().run(`UPDATE ${RED} SET op_id = ?, error_code = NULL WHERE redemption_id = ?`, [a.opId, String(a.e.data.redemptionId)]);

    const b = lost('caso-b');
    db().run(`UPDATE ${RED} SET local_status = 'rejected', error_code = 'limit' WHERE redemption_id = ?`, [String(b.e.data.redemptionId)]);
    expect(direct().fromEvent(b.e)).toEqual({ status: 'conflict', error: 'operation_unexpected' });
    expect(row(b.e)).toMatchObject({ localStatus: 'rejected', errorCode: 'limit' });
    db().run(`UPDATE ${RED} SET local_status = 'delivered', op_id = ?, error_code = NULL WHERE redemption_id = ?`, [b.opId, String(b.e.data.redemptionId)]);

    const it1 = item();
    const l = link({ itemId: it1.id });
    const c = redeem({ reward: l.rewardId });
    links().acquire({ linkId: l.id, redemptionId: String(c.data.redemptionId), user: 'twitch:anna', redeemedAt: Date.parse(T0), at: now() });
    for (const applied of [{}, { kind: 'inventory', itemId: it1.id, quantity: 0, expiresInSec: null }, { kind: 'inventory', itemId: it1.id, quantity: 1.5, expiresInSec: null }, { kind: 'inventory', itemId: it1.id, quantity: 1 }]) {
      db().run(`UPDATE ${RED} SET applied = ? WHERE redemption_id = ?`, [JSON.stringify(applied), String(c.data.redemptionId)]);
      expect(direct().fromEvent(c), JSON.stringify(applied)).toEqual({ status: 'conflict', error: 'snapshot_invalid' });
    }
    expect(qty(it1.id)).toBe(0);
    consistent();
  });

  it('uno stato concluso non si può riscrivere; la chiave più lunga resta nei limiti dell’inventario', () => {
    const l = link({ itemId: item().id, broadcasterId: '9'.repeat(20) });
    const e = redeem({ reward: l.rewardId, broadcaster: '9'.repeat(20), redemption: 'r'.repeat(80) });
    expect(redemptionIdemKey(keyOf(e))).toHaveLength(113);
    expect(direct().fromEvent(e).status).toBe('delivered');
    for (const to of [{ status: 'rejected', errorCode: 'x' }, { status: 'delivered', opId: 'y' }] as const) expect(() => links().settle(keyOf(e), to, now())).toThrow(/non più in attesa/);
  });
});

describe('H — sotto-azione: catalogo, simulazione, esportazione', () => {
  it('nel catalogo senza parametri, cambia lo stato, richiede la 0.4.0 e si importa', async () => {
    const T = 'community.channel_reward';
    expect(SUBACTION_CATALOG.find((d) => d.type === T)).toMatchObject({ category: 'Community', requires: 'community', params: [] });
    expect(subActionEffect(T)).toBe('state');
    expect(srv.sf.modules.automation.engine.catalog().available).toContain(T);
    const bundle = (type: string) => ({ actions: [{ id: 'a', name: 'a', subActions: [{ id: 'n', type, enabled: true, params: {} }] }], triggers: [], commands: [], queues: [] }) as unknown as AutomationBundle;
    expect([automationRequires(bundle(T)), automationRequires(bundle('community.leaderboard'))]).toEqual(['0.4.0', automationRequires(bundle('community.get_profile'))]);
    const a = await action([deliver()], 'rw-esporta');
    const exp = await inject<AutomationBundle & { requires?: string }>('POST', '/api/v1/automation/export', { actionIds: [a] });
    expect(exp.status, JSON.stringify(exp.body)).toBe(200);
    expect(exp.body.requires).toBe('0.4.0');
    const imp = await inject('POST', '/api/v1/automation/import', { bundle: exp.body, mode: 'copy' });
    expect(imp.status, JSON.stringify(imp.body)).toBeLessThan(300);
  });
});

describe('I — consultazione del registro', () => {
  const list = async (q = '') => inject<ChannelRewardRedemptionsResponse>('GET', `${CR}/redemptions${q}`);

  it('pagine senza doppioni né salti, anche a parità di istante; filtri per collegamento e stato; nessuna scrittura', async () => {
    const it1 = item();
    const l = link({ itemId: it1.id });
    const no = link({ itemId: 'inesistente' });
    const at = now() + 1_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(at);
    const events = Array.from({ length: 7 }, (_, i) => redeem({ reward: i % 3 === 2 ? no.rewardId : l.rewardId }));
    for (const e of events) direct().fromEvent(e);
    vi.restoreAllMocks();
    const before = world();
    const ids: string[] = [];
    let q = '?limit=3';
    for (let i = 0; i < 40; i++) {
      const r = await list(q);
      expect(r.status).toBe(200);
      ids.push(...r.body.redemptions.map((x) => `${x.broadcasterId}/${x.redemptionId}`));
      if (r.body.nextBefore === null) break;
      expect(r.body.redemptions).toHaveLength(3);
      q = `?limit=3&before=${encodeURIComponent(r.body.nextBefore)}`;
    }
    expect(ids).toHaveLength(table(RED).length);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice(0, 7)).toEqual(events.map((e) => `1001/${String(e.data.redemptionId)}`).sort().reverse());
    expect((await list(`?linkId=${l.id}`)).body.redemptions.map((x) => x.status)).toEqual(['delivered', 'delivered', 'delivered', 'delivered', 'delivered']);
    expect((await list(`?linkId=${l.id}&status=rejected`)).body).toEqual({ redemptions: [], nextBefore: null });
    const [one] = (await list(`?linkId=${no.id}&status=rejected&limit=1`)).body.redemptions;
    expect(one).toEqual({
      platform: 'twitch', broadcasterId: '1001', redemptionId: expect.any(String) as string, rewardId: no.rewardId, linkId: no.id, user: 'twitch:anna', redeemedAt: Date.parse(T0),
      applied: { kind: 'inventory', itemId: 'inesistente', quantity: 1, expiresInSec: null, targetActionId: null }, status: 'rejected', operationId: null, errorCode: 'not_found', createdAt: at, updatedAt: at,
    });
    expect(world()).toBe(before);
  });

  it('parametri non validi: 400', async () => {
    for (const q of ['?limit=0', '?limit=201', '?limit=x', '?status=pending', '?before=x', '?before=1.0.r', '?before=9999999999999999.1.r', '?linkId=%27%20OR%201', '?linkId=']) expect((await list(q)).status, q).toBe(400);
  });
});

it('tutti gli eventi delle prove, rielaborati due volte: la seconda non cambia nulla e i dati restano coerenti', () => {
  const all = () => db().all<{ id: string }>("SELECT id FROM events WHERE type = 'channel_points' ORDER BY id").map((e) => direct().fromEvent(e).status);
  all();
  const before = world();
  expect(all()).not.toContain('delivered');
  expect(world()).toBe(before);
  consistent();
});
