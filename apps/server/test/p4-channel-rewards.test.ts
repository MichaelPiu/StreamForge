import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_QUEUE_ID, type ActionDef, type ChannelRewardCreateBody, type InventoryItemDef, type SubActionNode, type TriggerDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { type Migration, MigrationError, migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { automationSnapshot, scanConflicts } from '../src/modules/community/channel-rewards-conflicts.ts';
import { CHANNEL_REWARDS_MIGRATION, ChannelRewardsStore, type NewLink } from '../src/modules/community/channel-rewards-store.ts';
import { ChannelRewardsService, type TwitchReward } from '../src/modules/community/channel-rewards.ts';
import { InventoryService } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { CommunityError } from '../src/modules/community/service.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { cleanup, tempDir } from './helpers.ts';

// Step 4.6.1 — persistenza e configurazione dei collegamenti dei Channel Points (D-80…D-88).
// SQLite reale su file temporanei; le ricompense di Twitch sono dati di prova, nessuna rete.

const T = Date.UTC(2026, 11, 22, 12);
/** Testo della 0004: una volta applicata non si modifica più. */
const FROZEN = { bytes: 4962, sha: 'fe6cf9404f1481fe63d52b69b05ed5768154d29262440f5b549496c80a1be96d' };
const LINKS = 'community_reward_links';
const RED = 'community_reward_redemptions';
const ALL = [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS];
const upTo = (last: string) => [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS.slice(0, COMMUNITY_MIGRATIONS.findIndex((m) => m.id === last) + 1)];

const open: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const d of dirs.splice(0)) cleanup(d);
});

async function database(migrations: Migration[] = ALL) {
  const dir = tempDir('sf-cr-');
  dirs.push(dir);
  const file = join(dir, 'db.sqlite');
  const db = new Database(file);
  open.push(db);
  const result = await migrate(db, migrations, join(dir, 'bk'));
  return { db, dir, file, result };
}
const tables = (db: Database) => db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
const dump = (db: Database, names: string[]) => JSON.stringify(names.map((t) => [t, db.all(`SELECT * FROM ${t} ORDER BY rowid`)]));
const count = (db: Database, t: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;

const itemDef = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, extra: Partial<SubActionNode> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params, ...extra });

async function world() {
  const x = await database();
  const automation = new AutomationStore(x.db, () => T);
  const inventory = new InventoryService(new InventoryStore(x.db), { now: () => T, blocked: () => false, knownUser: () => true, ensureProfile: () => {} } as ConstructorParameters<typeof InventoryService>[1]);
  const store = new ChannelRewardsStore(x.db);
  const tw = {
    account: '1001' as string | null,
    down: false,
    calls: 0,
    rewards: [{ id: 'rw-1', title: 'Pozione gratis', manageable: true }, { id: 'rw-2', title: 'Suono', manageable: false }] as TwitchReward[],
    onRead: () => {},
  };
  const warnings: unknown[] = [];
  const service = new ChannelRewardsService(store, automation, inventory, {
    now: () => T,
    broadcasterId: () => tw.account,
    rewards: async () => {
      tw.calls++;
      tw.onRead();
      if (tw.down) throw new Error('risposta interna con dettagli');
      return tw.rewards;
    },
    warn: (e) => void warnings.push(e),
  });
  const item = inventory.store.createItem(itemDef('Pozione'));
  const action = (name: string, subActions: SubActionNode[] = [], o: Partial<ActionDef> = {}, triggers: Partial<TriggerDef>[] = []): string => {
    const id = o.id ?? `a${++seq}`;
    automation.saveAction({ id, name, group: '', queueId: DEFAULT_QUEUE_ID, enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 100, onError: 'stop', timeoutMs: 1000, subActions, ...o });
    for (const t of triggers) automation.saveTrigger({ id: `t${++seq}`, actionId: id, type: 'event.channel_points', enabled: true, criteria: {}, ...t });
    return id;
  };
  const inv = (o: Partial<ChannelRewardCreateBody> = {}): ChannelRewardCreateBody => ({ rewardId: 'rw-1', kind: 'inventory', itemId: item.id, quantity: 1, ...o });
  const act = (targetActionId: string, o: Partial<ChannelRewardCreateBody> = {}): ChannelRewardCreateBody => ({ rewardId: 'rw-1', kind: 'action', targetActionId, ...o });
  const state = async (id: string) => (await service.list({ includeArchived: true })).find((s) => s.link.id === id)!;
  return { ...x, automation, inventory, store, service, tw, warnings, item, action, inv, act, state };
}

/** Codice dell'errore di dominio, o null se la chiamata riesce. */
async function codeOf(fn: () => unknown): Promise<string | null> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof CommunityError) return e.code;
    throw e;
  }
  return null;
}

const link = (o: Partial<NewLink> = {}): NewLink => ({
  id: `l${++seq}`, actionId: `w${seq}`, broadcasterId: '1001', rewardId: 'rw-1', rewardTitle: 'Pozione gratis', kind: 'inventory', itemId: 'i1', quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: false, autoCancel: false, createdAt: T, ...o,
});

describe('A — migrazione', () => {
  it('database nuovo: due tabelle vuote, gli indici previsti e nessuna tabella accessoria', async () => {
    const before = await database(upTo('community/0003_inventory'));
    const { db, result } = await database();
    expect(result.applied.at(-1)).toBe('community/0004_channel_rewards');
    expect(tables(db).filter((t) => !tables(before.db).includes(t))).toEqual([LINKS, RED]);
    expect([count(db, LINKS), count(db, RED)]).toEqual([0, 0]);
    expect(db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'community_reward%' ORDER BY name").map((r) => r.name)).toEqual(['community_reward_links_reward', 'community_reward_redemptions_link', 'community_reward_redemptions_open']);
  });

  it.each([
    ['community/0001_init', ['community/0002_presence', 'community/0003_inventory', 'community/0004_channel_rewards']],
    ['community/0003_inventory', ['community/0004_channel_rewards']],
  ])('da %s con dati: una copia, dati invariati, una sola applicazione anche dopo la riapertura', async (from, applied) => {
    const { db, dir, file } = await database(upTo(from));
    const cs = new CommunityStore(db);
    cs.touch('twitch:ada', 'Ada', T);
    new AutomationStore(db, () => T).ledger.post({ user: 'twitch:ada', displayName: 'Ada', delta: 50, kind: 'admin', reason: 'dati' });
    if (from.endsWith('inventory')) new InventoryStore(db).createItem(itemDef('Chiave'));
    const names = tables(db).filter((t) => t !== 'schema_migrations');
    const before = dump(db, names);
    expect((await migrate(db, ALL, join(dir, 'bk'))).applied).toEqual(applied);
    expect(dump(db, names)).toBe(before);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);

    new ChannelRewardsStore(db).insertLink(link({ id: 'l-keep', actionId: 'w-keep' }));
    db.close();
    const again = new Database(file);
    open.push(again);
    expect(await migrate(again, ALL, join(dir, 'bk'))).toEqual({ applied: [], backupFile: null });
    expect(readdirSync(join(dir, 'bk'))).toHaveLength(1);
    expect(new ChannelRewardsStore(again).link('l-keep')).toMatchObject({ rewardId: 'rw-1', enabled: false, archivedAt: null });
  });

  it('il testo della 0004 è congelato e una versione che non la conosce rifiuta il database (D-74)', async () => {
    const { db, dir } = await database();
    expect(db.get<{ checksum: string }>('SELECT checksum FROM schema_migrations WHERE id = ?', [CHANNEL_REWARDS_MIGRATION.id])!.checksum).toBe(createHash('sha256').update(CHANNEL_REWARDS_MIGRATION.sql).digest('hex'));
    expect({ bytes: Buffer.byteLength(CHANNEL_REWARDS_MIGRATION.sql), sha: createHash('sha256').update(CHANNEL_REWARDS_MIGRATION.sql).digest('hex') }).toEqual(FROZEN);
    await expect(migrate(db, upTo('community/0003_inventory'), join(dir, 'bk'))).rejects.toThrow(MigrationError);
  });

  it('un errore a metà non lascia uno schema parziale', async () => {
    const { db, dir } = await database(upTo('community/0003_inventory'));
    const before = tables(db);
    const broken = { id: CHANNEL_REWARDS_MIGRATION.id, sql: `${CHANNEL_REWARDS_MIGRATION.sql}\n CREATE TABLE community_profiles (x);` };
    await expect(migrate(db, [...upTo('community/0003_inventory'), broken], join(dir, 'bk'))).rejects.toThrow(/already exists/);
    expect(tables(db)).toEqual(before);
  });
});

describe('B — vincoli e persistenza', () => {
  /** Modifica SQL diretta di una riga valida: il vincolo deve rifiutarla. */
  const rejects = (db: Database, table: string, set: string) => expect(() => db.run(`UPDATE ${table} SET ${set}`), set).toThrow(/constraint/i);

  it('collegamenti: tipo e configurazione incoerenti, valori fuori limite e stati impossibili sono rifiutati dal database', async () => {
    const { db } = await database();
    const s = new ChannelRewardsStore(db);
    s.insertLink(link());
    for (const set of ["platform = 'youtube'", "kind = 'points'", "kind = 'action'", 'item_id = NULL', 'quantity = NULL', 'quantity = 0', 'quantity = 10001', 'quantity = 1.5', 'expires_in_sec = 0', "target_action_id = 'a'", 'auto_fulfill = 2', "archived_at = 1, enabled = 1", "broadcaster_id = ''", "reward_id = ''", "active_since = 'ieri'"]) rejects(db, LINKS, set);
    db.run(`DELETE FROM ${LINKS}`);
    s.insertLink(link({ kind: 'action', itemId: null, quantity: null, targetActionId: 'a1' }));
    for (const set of ['auto_fulfill = 1', 'auto_cancel = 1', 'expires_in_sec = 10', "item_id = 'i'", 'target_action_id = action_id', 'target_action_id = NULL']) rejects(db, LINKS, set);
  });

  it('una ricompensa ha un solo collegamento non archiviato per account; gli archiviati restano', async () => {
    const { db } = await database();
    const s = new ChannelRewardsStore(db);
    const a = s.insertLink(link());
    expect(() => s.insertLink(link())).toThrow(/UNIQUE/);
    s.insertLink(link({ broadcasterId: '2002' }));
    expect(s.archiveLink(a.id, T + 1)).toBe(true);
    expect([s.archiveLink(a.id, T + 2), s.updateLink(a.id, a, T + 2)]).toEqual([false, false]);
    const b = s.insertLink(link());
    expect(s.linkOf('1001', 'rw-1')!.id).toBe(b.id);
    expect(s.links({ includeArchived: true })).toHaveLength(3);
    expect(s.link(a.id)).toMatchObject({ archivedAt: T + 1, enabled: false });
    expect(() => s.insertLink(link({ id: a.id, rewardId: 'rw-9' }))).toThrow(/UNIQUE/);
  });

  it('registro: identità unica, configurazione fissata alla prima acquisizione, riferimenti conservati dopo l’archiviazione', async () => {
    const { db } = await database();
    const s = new ChannelRewardsStore(db);
    const l = s.insertLink(link({ quantity: 2 }));
    const other = s.insertLink(link({ broadcasterId: '2002' }));
    const r = { linkId: l.id, redemptionId: 'red-1', user: 'twitch:ada', redeemedAt: T, at: T };
    const first = s.acquire(r)!;
    expect(first).toMatchObject({ created: true, row: { rewardId: 'rw-1', localStatus: 'received', remoteStatus: 'unknown', remoteObservedAt: null, remotePending: null, opId: null, runId: null, errorCode: null, applied: { kind: 'inventory', itemId: 'i1', quantity: 2 } } });
    s.updateLink(l.id, { ...l, quantity: 9 }, T + 1);
    s.archiveLink(l.id, T + 2);
    expect(s.acquire({ ...r, user: 'twitch:altro', at: T + 3 })).toEqual({ created: false, row: first.row });
    // Stesso id di riscatto in un altro canale: è un altro riscatto.
    expect(s.acquire({ ...r, linkId: other.id })!.created).toBe(true);
    expect(s.acquire({ ...r, linkId: 'nessuno' })).toBeNull();
    // Il registro impedisce di eliminare un collegamento con storia.
    expect(() => db.run(`DELETE FROM ${LINKS} WHERE id = ?`, [l.id])).toThrow(/constraint/i);
    expect(count(db, RED)).toBe(2);
  });

  it('registro: stati sconosciuti e combinazioni impossibili sono rifiutati; stato locale, remoto e intenzione sono indipendenti', async () => {
    const { db } = await database();
    const s = new ChannelRewardsStore(db);
    const l = s.insertLink(link());
    s.acquire({ linkId: l.id, redemptionId: 'red-1', user: 'twitch:ada', redeemedAt: T, at: T });
    for (const set of ["local_status = 'done'", "local_status = 'delivered'", "op_id = 'op'", "remote_status = 'FULFILLED'", "remote_status = 'fulfilled'", "remote_pending = 'fulfilled'", "applied = 'x'", "applied = '[]'", "user = ''", "link_id = 'nessuno'", "error_code = ''"]) rejects(db, RED, set);
    db.run(`UPDATE ${RED} SET local_status = 'delivered', op_id = 'op-1', remote_status = 'unfulfilled', remote_observed_at = ?, remote_pending = 'FULFILLED'`, [T]);
    expect(s.redemption({ platform: 'twitch', broadcasterId: '1001', redemptionId: 'red-1' })).toMatchObject({ localStatus: 'delivered', remoteStatus: 'unfulfilled', remotePending: 'FULFILLED' });
  });

  it('il registro non ha colonne per testo dello spettatore, token o risposte HTTP', async () => {
    const { db } = await database();
    expect(db.all<{ name: string }>(`PRAGMA table_info(${RED})`).map((c) => c.name)).toEqual(['platform', 'broadcaster_id', 'redemption_id', 'reward_id', 'link_id', 'user', 'redeemed_at', 'applied', 'local_status', 'op_id', 'run_id', 'remote_status', 'remote_observed_at', 'remote_pending', 'error_code', 'created_at', 'updated_at']);
  });
});

describe('C — configurazione', () => {
  it('collegamento Inventory valido: disattivato, senza aggiornamenti remoti, titolo letto da Twitch', async () => {
    const w = await world();
    const s = await w.service.create(w.inv({ quantity: 3, expiresInSec: 3600 }));
    expect(s).toMatchObject({
      link: { platform: 'twitch', broadcasterId: '1001', rewardId: 'rw-1', rewardTitle: 'Pozione gratis', kind: 'inventory', itemId: w.item.id, quantity: 3, expiresInSec: 3600, targetActionId: null, autoFulfill: false, autoCancel: false, enabled: false, activeSince: null, archivedAt: null },
      configuration: 'valid', issues: [], reward: 'available', manageability: 'manageable', wrapper: 'ok', conflicts: { status: 'none_detected', findings: [] }, activation: 'not_available',
    });
    expect(await w.state(s.link.id)).toEqual(s);
  });

  it('collegamento a un’azione valido; quello che Twitch non conferma è «unknown», mai «no»', async () => {
    const w = await world();
    const a = w.action('Saluto');
    const s = await w.service.create(w.act(a, { rewardId: 'rw-2' }));
    expect(s).toMatchObject({ link: { kind: 'action', targetActionId: a, itemId: null, quantity: null, enabled: false }, configuration: 'valid', manageability: 'unknown' });
  });

  it('riferimenti e valori non validi: rifiutati senza scrivere nulla', async () => {
    const w = await world();
    const off = w.inventory.store.createItem(itemDef('Spento', { enabled: false }));
    const capped = w.inventory.store.createItem(itemDef('Raro', { maxPerUser: 2 }));
    const a = w.action('Saluto');
    const cases: [string, ChannelRewardCreateBody][] = [
      ['item_not_found', w.inv({ itemId: 'nessuno' })],
      ['item_disabled', w.inv({ itemId: off.id })],
      ['invalid_input', w.inv({ itemId: capped.id, quantity: 3 })],
      ['invalid_input', w.inv({ quantity: 10_001 })],
      ['invalid_input', w.inv({ quantity: undefined })],
      ['invalid_input', w.inv({ expiresInSec: 8_640_000_000_000 })],
      ['invalid_input', w.inv({ targetActionId: a })],
      ['action_not_found', w.act('nessuna')],
      ['action_disabled', w.act(w.action('Spenta', [], { enabled: false }))],
      ['invalid_input', w.act(w.action('Macro', [], { kind: 'macro' }))],
      ['invalid_input', w.act(a, { itemId: w.item.id })],
      ['invalid_input', w.act(a, { autoFulfill: true })],
      ['invalid_input', w.act(a, { autoCancel: true })],
      ['reward_unavailable', w.inv({ rewardId: 'rw-9' })],
      ['activation_unavailable', w.inv({ enabled: true })],
    ];
    const before = dump(w.db, tables(w.db));
    for (const [code, b] of cases) expect(await codeOf(() => w.service.create(b)), JSON.stringify(b)).toBe(code);
    expect(dump(w.db, tables(w.db))).toBe(before);
  });

  it('Twitch non leggibile o account assente: non si crea, e un collegamento esistente ha la ricompensa «unknown»', async () => {
    const w = await world();
    const { link: l } = await w.service.create(w.inv());
    w.tw.down = true;
    expect(await codeOf(() => w.service.create(w.inv({ rewardId: 'rw-2' })))).toBe('reward_unverifiable');
    expect(await w.state(l.id)).toMatchObject({ configuration: 'valid', reward: 'unknown', manageability: 'unknown' });
    expect(w.warnings).toHaveLength(2);
    w.tw.down = false;
    w.tw.account = null;
    expect(await codeOf(() => w.service.create(w.inv({ rewardId: 'rw-2' })))).toBe('account_missing');
    expect(await w.state(l.id)).toMatchObject({ configuration: 'invalid', issues: ['account_missing'], reward: 'unknown' });
    w.tw.account = '2002';
    expect(await w.state(l.id)).toMatchObject({ issues: ['account_mismatch'], reward: 'unknown' });
  });

  it('ricompensa tolta da Twitch, oggetto archiviato o azione eliminata dopo la creazione: segnalati, non corretti', async () => {
    const w = await world();
    const a = w.action('Saluto');
    const x = (await w.service.create(w.inv())).link;
    const y = (await w.service.create(w.act(a, { rewardId: 'rw-2' }))).link;
    w.tw.rewards = w.tw.rewards.filter((r) => r.id !== 'rw-1');
    w.inventory.store.archiveItem(w.item.id, T);
    w.automation.deleteAction(a);
    expect(await w.state(x.id)).toMatchObject({ configuration: 'invalid', reward: 'unavailable', issues: ['reward_unavailable', 'item_unavailable'] });
    expect(await w.state(y.id)).toMatchObject({ configuration: 'invalid', issues: ['action_unavailable'] });
  });

  it('duplicati: rifiutati finché il collegamento non è archiviato; il nuovo ha un id diverso', async () => {
    const w = await world();
    const a = (await w.service.create(w.inv())).link;
    expect(await codeOf(() => w.service.create(w.inv()))).toBe('duplicate');
    w.service.archive(a.id);
    const b = (await w.service.create(w.inv())).link;
    expect(b.id).not.toBe(a.id);
    expect(b.actionId).not.toBe(a.actionId);
  });

  it('due creazioni contemporanee: una sola riesce, un solo wrapper', async () => {
    const w = await world();
    const r = await Promise.all([codeOf(() => w.service.create(w.inv())), codeOf(() => w.service.create(w.inv()))]);
    expect(r.sort()).toEqual(['duplicate', null]);
    expect(w.automation.actions()).toHaveLength(1);
  });

  it('l’account cambia durante la verifica: nessuna scrittura', async () => {
    const w = await world();
    w.tw.onRead = () => void (w.tw.account = '2002');
    expect(await codeOf(() => w.service.create(w.inv()))).toBe('reward_unverifiable');
    expect(count(w.db, LINKS)).toBe(0);
  });

  it('modifica: solo i campi indicati; tipo e identità non cambiano; mai attivo; archiviato = non modificabile', async () => {
    const w = await world();
    const { link: l } = await w.service.create(w.inv({ expiresInSec: 60 }));
    expect((await w.service.patch(l.id, { quantity: 5 })).link).toEqual({ ...l, quantity: 5 });
    expect((await w.service.patch(l.id, { expiresInSec: null })).link.expiresInSec).toBeNull();
    expect(await codeOf(() => w.service.patch(l.id, { enabled: true }))).toBe('activation_unavailable');
    expect(await codeOf(() => w.service.patch(l.id, { targetActionId: w.action('X') }))).toBe('invalid_input');
    expect(await codeOf(() => w.service.patch('nessuno', { quantity: 1 }))).toBe('not_found');
    w.tw.onRead = () => void w.store.archiveLink(l.id, T);
    expect(await codeOf(() => w.service.patch(l.id, { quantity: 7 }))).toBe('archived');
    expect(w.store.link(l.id)!.quantity).toBe(5);
  });

  it('aggiornamenti remoti: accettati solo se la gestibilità è confermata e nessun altro gestore è rilevato o possibile', async () => {
    const w = await world();
    expect((await w.service.create(w.inv({ autoFulfill: true }))).link).toMatchObject({ autoFulfill: true, autoCancel: false, enabled: false });
    expect(await codeOf(() => w.service.create(w.inv({ rewardId: 'rw-2', autoCancel: true })))).toBe('manageability_unknown');
    const l = w.store.linkOf('1001', 'rw-1')!;
    // Un gestore aggiunto dopo si segnala, e la seconda opzione non si può più accendere, nemmeno confermando.
    w.action('Gestore', [node('twitch.redemption_status', { status: 'FULFILLED' })], {}, [{ criteria: { rewardId: 'rw-1' } }]);
    expect((await w.state(l.id)).issues).toEqual(['remote_management_conflict']);
    expect(await codeOf(() => w.service.patch(l.id, { autoCancel: true, confirmCoexistence: true }))).toBe('remote_management_unavailable');
    expect((await w.service.patch(l.id, { autoFulfill: false })).link.autoFulfill).toBe(false);
    w.tw.down = true;
    expect(await codeOf(() => w.service.patch(l.id, { autoFulfill: true }))).toBe('reward_unverifiable');
  });
});

describe('D — wrapper', () => {
  it('creato con il collegamento, del tutto spento e senza sotto-azioni che risultino riuscite', async () => {
    const w = await world();
    const a = w.action('Saluto', [node('core.comment')]);
    for (const b of [w.inv(), w.act(a, { rewardId: 'rw-2' })]) {
      const { link: l } = await w.service.create(b);
      const wrap = w.automation.action(l.actionId)!;
      expect(wrap).toMatchObject({ enabled: false, group: 'Community · Channel Points' });
      // Nessun riferimento all'azione scelta né alla consegna: l'unico nodo fallisce.
      expect(wrap.subActions.map((n) => n.type)).toEqual(['core.fail']);
      expect(w.automation.triggers(l.actionId)).toMatchObject([{ type: 'event.channel_points', enabled: false, criteria: { platform: 'twitch', rewardId: l.rewardId } }]);
    }
  });

  it.each(['automation_actions', 'automation_triggers'])('un errore di scrittura in %s annulla anche il collegamento', async (table) => {
    const w = await world();
    w.db.exec(`CREATE TRIGGER guasto BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'guasto'); END`);
    const before = dump(w.db, tables(w.db));
    await expect(w.service.create(w.inv())).rejects.toThrow(/guasto/);
    expect(dump(w.db, tables(w.db))).toBe(before);
  });

  it('modificato o eliminato: «da riparare», e nessuna operazione lo ripara o lo riscrive', async () => {
    const w = await world();
    const { link: l } = await w.service.create(w.inv());
    const wrap = w.automation.action(l.actionId)!;
    // Rinominarlo o spostarlo di gruppo non ne cambia il comportamento.
    w.automation.saveAction({ ...wrap, name: 'Mio nome', group: 'Altro' });
    expect((await w.state(l.id)).wrapper).toBe('ok');
    const changed = { ...wrap, subActions: [node('core.log', { message: 'x' })] };
    const [t] = w.automation.triggers(l.actionId);
    for (const alter of [
      () => w.automation.saveAction(changed),
      () => w.automation.saveAction({ ...wrap, enabled: true }),
      () => w.automation.setTriggerEnabled(t!.id, true),
      () => w.automation.saveTrigger({ ...t!, criteria: { platform: 'twitch' } }),
      () => w.automation.replaceTriggers(l.actionId, []),
    ]) {
      alter();
      expect(await w.state(l.id)).toMatchObject({ configuration: 'invalid', wrapper: 'modified', issues: ['wrapper_modified'] });
      const now = JSON.stringify([w.automation.action(l.actionId), w.automation.triggers(l.actionId)]);
      await w.service.patch(l.id, { quantity: 2 });
      expect(JSON.stringify([w.automation.action(l.actionId), w.automation.triggers(l.actionId)])).toBe(now);
      w.automation.saveAction(wrap);
      w.automation.replaceTriggers(l.actionId, [t!]);
      expect((await w.state(l.id)).wrapper).toBe('ok');
    }
    w.automation.deleteAction(l.actionId);
    expect(await w.state(l.id)).toMatchObject({ wrapper: 'missing', issues: ['wrapper_missing'] });
    await w.service.patch(l.id, { quantity: 3 });
    expect(w.automation.action(l.actionId)).toBeNull();
    expect(w.service.archive(l.id).alreadyArchived).toBe(false);
  });

  it('archiviazione: wrapper spento ma conservato, anche se acceso a mano; azione scelta e registro intatti; ripetibile', async () => {
    const w = await world();
    const a = w.action('Saluto', [node('core.comment')]);
    const { link: l } = await w.service.create(w.act(a));
    w.store.acquire({ linkId: l.id, redemptionId: 'red-1', user: 'twitch:ada', redeemedAt: T, at: T });
    const [t] = w.automation.triggers(l.actionId);
    w.automation.setActionEnabled(l.actionId, true);
    w.automation.setTriggerEnabled(t!.id, true);
    const mine = JSON.stringify(w.automation.action(a));
    expect(w.service.archive(l.id)).toEqual({ id: l.id, archivedAt: T, alreadyArchived: false });
    expect(w.service.archive(l.id)).toEqual({ id: l.id, archivedAt: T, alreadyArchived: true });
    expect(w.automation.action(l.actionId)!.enabled).toBe(false);
    expect(w.automation.triggers(l.actionId)[0]!.enabled).toBe(false);
    expect(JSON.stringify(w.automation.action(a))).toBe(mine);
    expect(count(w.db, RED)).toBe(1);
    expect(await w.service.list()).toEqual([]);
    expect(await w.state(l.id)).toMatchObject({ configuration: 'archived', wrapper: 'ok', issues: [] });
    expect(await codeOf(() => w.service.archive('nessuno'))).toBe('not_found');
  });

  it('il wrapper di un collegamento non si può scegliere come azione', async () => {
    const w = await world();
    const { link: l } = await w.service.create(w.inv());
    w.automation.setActionEnabled(l.actionId, true);
    expect(await codeOf(() => w.service.create(w.act(l.actionId, { rewardId: 'rw-2' })))).toBe('invalid_input');
  });
});

describe('E — conflitti con le automazioni esistenti', () => {
  const manage = () => node('twitch.redemption_status', { status: 'FULFILLED' });
  const scan = (w: Awaited<ReturnType<typeof world>>, o: Partial<Parameters<typeof scanConflicts>[1]> = {}, max?: number) => {
    const r = scanConflicts(automationSnapshot(w.automation), { rewardId: 'rw-1', rewardTitle: 'Pozione gratis', titleVerified: true, targetActionId: null, ...o }, max);
    return { status: r.status, codes: r.findings.map((f) => `${f.code}:${f.actionName ?? ''}`).sort() };
  };

  it.each<[string, Partial<TriggerDef>, string]>([
    ['per id', { criteria: { platform: 'twitch', rewardId: 'RW-1' } }, 'conflict'],
    ['per titolo', { criteria: { rewardTitle: 'POZIONE gratis' } }, 'conflict'],
    ['senza filtro', { criteria: {} }, 'conflict'],
    ['con piattaforma *', { criteria: { platform: '*' } }, 'conflict'],
    ['con altri filtri', { criteria: { user: 'ada', contains: 'x' } }, 'conflict'],
    ['altra ricompensa', { criteria: { rewardId: 'rw-2' } }, 'none_detected'],
    ['altro titolo', { criteria: { rewardTitle: 'Suono' } }, 'none_detected'],
    ['altra piattaforma', { criteria: { platform: 'youtube' } }, 'none_detected'],
    ['trigger spento', { enabled: false, criteria: {} }, 'none_detected'],
    ['altro evento', { type: 'event.follow', criteria: {} }, 'uncertain'],
  ])('gestore con trigger %s → %s', async (_n, t, status) => {
    const w = await world();
    w.action('G', [node('logic.if', {}, { children: [node('core.comment')], elseChildren: [manage()] })], {}, [t]);
    expect(scan(w).status).toBe(status);
  });

  it('azioni e nodi spenti non contano; senza gestione del riscatto è solo convivenza', async () => {
    const w = await world();
    w.action('Spenta', [manage()], { enabled: false }, [{}]);
    expect(scan(w)).toEqual({ status: 'none_detected', codes: [] });
    w.action('Saluto', [{ ...manage(), enabled: false }], {}, [{}]);
    expect(scan(w)).toEqual({ status: 'coexisting', codes: ['same_reward:Saluto'] });
  });

  it('un titolo diverso ma non verificato resta incerto', async () => {
    const w = await world();
    w.action('G', [manage()], {}, [{ criteria: { rewardTitle: 'Nuovo titolo' } }]);
    expect(scan(w)).toEqual({ status: 'none_detected', codes: [] });
    expect(scan(w, { titleVerified: false })).toEqual({ status: 'uncertain', codes: ['title_unverified:G'] });
  });

  it('azioni chiamate per id o per nome, macro e cicli: il gestore si trova e l’analisi termina', async () => {
    const w = await world();
    w.action('Ingresso', [node('core.run_action', { actionId: 'b' })], { id: 'a' }, [{}]);
    w.action('Secondo', [node('logic.group', {}, { children: [node('core.run_action', { actionId: 'INGRESSO', wait: false }), node('core.call_macro', { macroId: 'La Macro' })] })], { id: 'b' });
    expect(scan(w)).toEqual({ status: 'coexisting', codes: ['same_reward:Ingresso'] });
    w.action('la macro', [node('core.call_macro', { macroId: 'm' }), manage()], { id: 'm', kind: 'macro' });
    expect(scan(w)).toEqual({ status: 'conflict', codes: ['manages_redemption:la macro', 'same_reward:Ingresso'] });
  });

  it.each([
    ['riferimento dinamico a un’azione', node('core.run_action', { actionId: '%quale%' }), 'dynamic_reference'],
    ['riferimento dinamico a una macro', node('core.call_macro', { macroId: '~quale~' }), 'dynamic_reference'],
    ['script', node('core.script', { code: '' }), 'indirect_effect'],
    ['richiesta di rete', node('net.fetch', { url: 'http://x' }), 'indirect_effect'],
    ['evento personalizzato', node('core.trigger_custom_event', { name: 'x' }), 'indirect_effect'],
    ['tipo sconosciuto', node('plugin.boh'), 'indirect_effect'],
  ])('%s: incerto', async (_n, sub, code) => {
    const w = await world();
    w.action('Ingresso', [sub], {}, [{}]);
    expect(scan(w)).toEqual({ status: 'uncertain', codes: [`${code}:Ingresso`, 'same_reward:Ingresso'].sort() });
  });

  it('tetto dei nodi: l’analisi si ferma e si dichiara incerta', async () => {
    const w = await world();
    w.action('Grande', Array.from({ length: 30 }, () => node('core.comment')), {}, [{}]);
    expect(scan(w, {}, 30).status).toBe('coexisting');
    expect(scan(w, {}, 29)).toMatchObject({ status: 'uncertain', codes: ['same_reward:Grande', 'scan_limit:'] });
  });

  it('azione scelta già attiva sulla stessa ricompensa: creazione impedita anche con la conferma; su un’altra è ammessa', async () => {
    const w = await world();
    const a = w.action('Saluto', [], {}, [{ criteria: { rewardId: 'rw-1' } }]);
    expect(await codeOf(() => w.service.create(w.act(a, { confirmCoexistence: true })))).toBe('action_already_active');
    const { link: l } = await w.service.create(w.act(a, { rewardId: 'rw-2' }));
    w.automation.saveTrigger({ id: 'dopo', actionId: a, type: 'event.channel_points', enabled: true, criteria: { rewardId: 'rw-2' } });
    expect((await w.state(l.id)).issues).toEqual(['action_already_active']);
    const free = w.action('Libera');
    await w.service.create(w.act(free));
    expect(await codeOf(() => w.service.patch(w.store.linkOf('1001', 'rw-1')!.id, { targetActionId: a, confirmCoexistence: true }))).toBe('action_already_active');
  });

  it('azione scelta chiamata da un’automazione attiva, o che gestisce essa stessa il riscatto: serve la conferma', async () => {
    const w = await world();
    const a = w.action('Saluto', [manage()]);
    expect(scan(w, { targetActionId: a })).toEqual({ status: 'conflict', codes: ['manages_redemption:Saluto'] });
    w.action('Ingresso', [node('core.run_action', { actionId: a })], {}, [{}]);
    expect(scan(w, { targetActionId: a }).codes).toContain('target_reachable:Saluto');
    expect(await codeOf(() => w.service.create(w.act(a)))).toBe('coexistence_confirmation_required');
    expect((await w.service.create(w.act(a, { confirmCoexistence: true }))).conflicts.status).toBe('conflict');
  });

  it('convivenza con un gestore: conferma esplicita, nessun aggiornamento remoto, automazione esistente invariata', async () => {
    const w = await world();
    const g = w.action('Gestore', [manage()], {}, [{ criteria: { rewardId: 'rw-1' } }]);
    const before = JSON.stringify([w.automation.action(g), w.automation.triggers(g)]);
    expect(await codeOf(() => w.service.create(w.inv()))).toBe('coexistence_confirmation_required');
    expect(count(w.db, LINKS)).toBe(0);
    expect(await codeOf(() => w.service.create(w.inv({ confirmCoexistence: true, autoFulfill: true })))).toBe('remote_management_unavailable');
    expect((await w.service.create(w.inv({ confirmCoexistence: true }))).link).toMatchObject({ enabled: false, autoFulfill: false });
    expect(JSON.stringify([w.automation.action(g), w.automation.triggers(g)])).toBe(before);
  });

  it('un’automazione incerta non blocca la creazione, ma impedisce gli aggiornamenti remoti', async () => {
    const w = await world();
    w.action('Script', [node('core.script', { code: '' })], {}, [{}]);
    expect(await codeOf(() => w.service.create(w.inv({ autoCancel: true })))).toBe('remote_management_unavailable');
    expect((await w.service.create(w.inv())).conflicts.status).toBe('uncertain');
  });
});
