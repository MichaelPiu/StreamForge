import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, INVENTORY_LIMITS, type InventoryIssueCode, type InventoryItemDef, type InventoryOpKind } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { type Migration, MigrationError, migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { checkItemName, itemNameKey } from '../src/modules/community/inventory-names.ts';
import { INVENTORY_MIGRATION, INVENTORY_SQL, type InventoryChange, InventoryStore, InventoryStoreError } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { cleanup, tempDir } from './helpers.ts';

// Step 4.5.2 — Schema e store dell'inventario (D-64…D-66, D-73, D-74). Database reale su file,
// istanti espliciti (nessuna attesa). Le regole di business sono dello Step 4.5.3.

const T = Date.UTC(2026, 11, 17, 12, 0, 0);
const HOUR = 3_600_000;
const INVENTORY_TABLES = ['community_inventory_items', 'community_inventory', 'community_inventory_ops', 'community_inventory_moves'];
const BEFORE = [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS.filter((m) => m.id !== INVENTORY_MIGRATION.id)];
const ALL = [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS];

const open: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const dir of dirs.splice(0)) cleanup(dir);
});

async function database(migrations: Migration[] = ALL) {
  const dir = tempDir('sf-inv-');
  dirs.push(dir);
  const file = join(dir, 'db.sqlite');
  const db = new Database(file);
  open.push(db);
  const result = await migrate(db, migrations, join(dir, 'bk'));
  return { db, dir, file, result, store: new InventoryStore(db) };
}

const def = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });

let n = 0;
const hex = (i: number) => i.toString(16).padStart(64, '0');
function op(kind: InventoryOpKind, at = T, ref: string | null = null) {
  n++;
  const expire = kind === 'expire';
  return { id: `op${n}`, idemKey: expire ? null : `k${n}`, fingerprint: expire ? null : hex(n), kind, ref, actor: null, reason: '', result: {}, createdAt: at };
}
const change = (user: string, itemId: string, delta: number, expiresAt = 0): InventoryChange => ({ user, itemId, itemName: 'x', expiresAt, delta });

const count = (db: Database, table: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;
const tables = (db: Database) => db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
const snapshot = (db: Database, names: string[]) => Object.fromEntries(names.map((t) => [t, db.all(`SELECT * FROM ${t} ORDER BY rowid`)]));
const codes = (db: Database) => [...new Set(inventoryVerify(db).issues.map((i) => i.code))].sort();
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof InventoryStoreError) return e.code;
    throw e;
  }
  return null;
};
/**
 * Scrive un'operazione saltando lo store (SQL diretto), per costruire dati incoerenti che `record()`
 * ora rifiuta e verificare che `inventoryVerify()` li individui comunque (database già corrotto).
 */
function forceRecord(db: Database, kind: InventoryOpKind, changes: InventoryChange[], at = T) {
  n++;
  const id = `raw${n}`;
  db.transaction(() => {
    db.run('INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, ref, actor, reason, result, created_at) VALUES (?, ?, ?, ?, NULL, NULL, \'\', \'{}\', ?)', [id, `k${n}`, hex(n), kind, at]);
    for (const c of changes) {
      const user = c.user.toLowerCase();
      const cur = db.get<{ quantity: number }>('SELECT quantity FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at = ?', [user, c.itemId, c.expiresAt])?.quantity ?? 0;
      const after = cur + c.delta;
      if (after === 0) db.run('DELETE FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at = ?', [user, c.itemId, c.expiresAt]);
      else db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, ?) ON CONFLICT(user, item_id, expires_at) DO UPDATE SET quantity = excluded.quantity', [user, c.itemId, c.expiresAt, after]);
      db.run('INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [id, user, c.itemId, c.itemName, c.expiresAt, c.delta, after, at]);
    }
  });
}


async function populate() {
  const x = await database(BEFORE);
  const auto = new AutomationStore(x.db, () => T);
  const community = new CommunityStore(x.db);
  const settings = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  settings.currencyName = 'gettoni';
  community.saveSettings(settings);
  community.touch('twitch:ada', 'Ada', T);
  community.setXp('twitch:ada', 'Ada', 120, 3, T);
  community.saveItem({ id: 'premio', name: 'Premio', description: '', cost: 10, stock: 3, perUserLimit: 0, perUserWindow: 'ever', cooldownSec: 0, minLevel: 0, roles: [], fulfil: { kind: 'manual' }, enabled: true });
  community.insertRedemption({ id: 'r1', itemId: 'premio', itemName: 'Premio', user: 'twitch:ada', displayName: 'Ada', cost: 10, status: 'pending', input: '', note: '', ledgerId: null, createdAt: T, updatedAt: T, actor: null }, 'buy:r1');
  community.startLive('twitch', 's1', T, T);
  community.savePresence({ user: 'twitch:ada', session: 's1', first_at: T, anchor_at: T, carry_ms: 5, session_points: 1, day: '2026-12-17', day_points: 1, updated_at: T });
  auto.ledger.post({ user: 'twitch:ada', displayName: 'Ada', delta: 50, kind: 'admin', reason: 'seed' });
  return x;
}

describe('T1-T4, T20 — migrazione', () => {
  it('T1: database nuovo, quattro tabelle vuote e indici', async () => {
    const { db, result } = await database();
    expect(result.applied).toContain('community/0003_inventory');
    expect(result.backupFile).toBeNull();
    for (const t of INVENTORY_TABLES) expect(count(db, t)).toBe(0);
    const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'community_inventory%' ORDER BY name").map((r) => r.name);
    expect(indexes).toEqual(['community_inventory_expiry', 'community_inventory_item', 'community_inventory_moves_item', 'community_inventory_moves_op', 'community_inventory_moves_user', 'community_inventory_ops_ref']);
    expect(inventoryVerify(db)).toEqual({ ok: true, issues: [], truncated: false });
  });

  it('T2: database popolato, dati invariati e copia pre-migrazione', async () => {
    const { db, dir } = await populate();
    const names = tables(db).filter((t) => t !== 'schema_migrations');
    const before = snapshot(db, names);
    for (const t of ['community_settings', 'community_profiles', 'community_shop_items', 'community_redemptions', 'community_presence', 'community_live', 'automation_points', 'points_ledger']) expect(before[t]!.length, t).toBeGreaterThan(0);
    const r = await migrate(db, ALL, join(dir, 'bk'));
    expect(r.applied).toEqual(['community/0003_inventory']);
    expect(r.backupFile).not.toBeNull();
    expect(snapshot(db, names)).toEqual(before);
    for (const t of INVENTORY_TABLES) expect(count(db, t)).toBe(0);
  });

  it('il testo della 0003 è congelato (checksum del migratore)', async () => {
    const frozen = 'f96d6a2805d5042d933bca02f5cb63d9d4d996a38f08c994ab7eb8bcf84c6b42';
    expect(createHash('sha256').update(INVENTORY_MIGRATION.sql).digest('hex')).toBe(frozen);
    const { db } = await database();
    expect(db.get('SELECT checksum FROM schema_migrations WHERE id = ?', [INVENTORY_MIGRATION.id])).toEqual({ checksum: frozen });
  });

  it('T3: riapertura senza seconda applicazione', async () => {
    const { db, dir, file, store } = await database();
    const item = store.createItem(def('Pozione'));
    db.close();
    const again = new Database(file);
    open.push(again);
    expect(await migrate(again, ALL, join(dir, 'bk'))).toEqual({ applied: [], backupFile: null });
    expect(new InventoryStore(again).item(item.id)).toEqual(item);
  });

  it('T4: un errore a metà non lascia uno schema parziale', async () => {
    const { db, dir } = await populate();
    const names = tables(db);
    const before = snapshot(db, names);
    const broken = { id: INVENTORY_MIGRATION.id, sql: `${INVENTORY_MIGRATION.sql}\n CREATE TABLE community_profiles (x);` };
    await expect(migrate(db, [...BEFORE, broken], join(dir, 'bk'))).rejects.toThrow(/already exists/);
    expect(tables(db)).toEqual(names);
    expect(snapshot(db, names)).toEqual(before);
    expect((await migrate(db, ALL, join(dir, 'bk'))).applied).toEqual(['community/0003_inventory']);
  });

  it('T20: un migratore che non conosce la 0003 rifiuta il database (simulazione, non un downgrade)', async () => {
    const { db, dir } = await database();
    await expect(migrate(db, BEFORE, join(dir, 'bk'))).rejects.toThrow(MigrationError);
    await expect(migrate(db, BEFORE, join(dir, 'bk'))).rejects.toThrow(/community\/0003_inventory/);
    // Elenco Community della 0.3.0: solo 0001 (la 0002 è già della 0.4.0).
    const v030 = BEFORE.filter((m) => m.id !== 'community/0002_presence');
    await expect(migrate(db, v030, join(dir, 'bk'))).rejects.toThrow(/community\/0002_presence, community\/0003_inventory/);
  });
});

describe('T5-T7 — vincoli dello schema', () => {
  const lot = (db: Database, quantity: unknown, expiresAt: unknown = 0, user = 'twitch:a') => () => db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, ?)', [user, 'i', expiresAt as number, quantity as number]);
  const rawOp = (db: Database, o: Record<string, unknown> = {}) => () => {
    const v = { id: `raw${n++}`, idem_key: `raw-key-${n}`, fingerprint: hex(1), kind: 'grant', ref: null, actor: null, reason: '', result: '{}', created_at: T, ...o } as Record<string, string | number | null>;
    db.run(`INSERT INTO community_inventory_ops (${Object.keys(v).join(', ')}) VALUES (${Object.keys(v).map(() => '?').join(', ')})`, Object.values(v));
  };

  it('T5: quantità, delta, istanti e saldi interi e nei limiti', async () => {
    const { db } = await database();
    for (const q of [1.5, 0, -1, 1_000_001, 'tre', null]) expect(lot(db, q), String(q)).toThrow(/constraint/i);
    for (const e of [-1, 0.5, 8_640_000_000_000_001, 'ieri']) expect(lot(db, 1, e), String(e)).toThrow(/constraint/i);
    lot(db, INVENTORY_LIMITS.maxBalance, 8_640_000_000_000_000)();
    expect(lot(db, 1, 0, '')).toThrow(/constraint/i);
    rawOp(db, { id: 'o1' })();
    const move = (o: Record<string, unknown>) => () => {
      const v = { op_id: 'o1', user: 'twitch:a', item_id: 'i', item_name: 'x', expires_at: 0, delta: 1, lot_after: 1, created_at: T, ...o } as Record<string, string | number | null>;
      db.run(`INSERT INTO community_inventory_moves (${Object.keys(v).join(', ')}) VALUES (${Object.keys(v).map(() => '?').join(', ')})`, Object.values(v));
    };
    for (const bad of [{ delta: 0 }, { delta: 0.5 }, { delta: 1_000_001 }, { delta: -1_000_001 }, { lot_after: -1 }, { lot_after: 1.5 }, { lot_after: 1_000_001 }, { expires_at: -1 }, { created_at: 1.5 }, { created_at: -1 }]) expect(move(bad), JSON.stringify(bad)).toThrow(/CHECK/);
    expect(move({ op_id: 'assente' })).toThrow(/FOREIGN KEY/);
    expect(rawOp(db, { created_at: 1.5 })).toThrow(/CHECK/);
    expect(() => db.run("INSERT INTO community_inventory_items (id, name_key, def, archived_at) VALUES ('a', 'a', '{}', 1.5)")).toThrow(/CHECK/);
    expect(() => db.run("INSERT INTO community_inventory_items (id, name_key, def) VALUES (NULL, 'b', '{}')")).toThrow(/NOT NULL/);
  });

  it('T6: chiave unica e obbligatoria con il fingerprint, salvo le scadenze', async () => {
    const { db, store } = await database();
    rawOp(db, { idem_key: 'k' })();
    expect(rawOp(db, { idem_key: 'k' })).toThrow(/UNIQUE/);
    for (const bad of [{ idem_key: null }, { fingerprint: null }, { idem_key: '' }, { idem_key: 'x'.repeat(201) }, { fingerprint: 'abc' }, { fingerprint: 'G'.repeat(64) }, { kind: 'expire' }, { kind: 'refund' }]) expect(rawOp(db, bad), JSON.stringify(bad)).toThrow(/CHECK/);
    rawOp(db, { idem_key: 'x'.repeat(200) })();
    rawOp(db, { kind: 'expire', idem_key: null, fingerprint: null })();
    rawOp(db, { kind: 'expire', idem_key: null, fingerprint: null })();
    const item = store.createItem(def('A'));
    const first = op('grant');
    store.record(first, [change('twitch:a', item.id, 1)]);
    expect(code(() => store.record({ ...op('grant'), idemKey: first.idemKey }, [change('twitch:a', item.id, 1)]))).toBe('duplicate_key');
    expect(store.lots('twitch:a', item.id)).toEqual([{ user: 'twitch:a', itemId: item.id, expiresAt: 0, quantity: 1 }]);
  });

  it('T7: def e result devono essere oggetti JSON', async () => {
    const { db } = await database();
    for (const bad of ['{', '', '[]', '1', 'null']) {
      expect(() => db.run('INSERT INTO community_inventory_items (id, name_key, def) VALUES (?, ?, ?)', ['a', 'a', bad]), bad).toThrow(/CHECK/);
      expect(rawOp(db, { result: bad }), bad).toThrow(/CHECK/);
    }
  });
});

describe('T8-T10 — catalogo', () => {
  it('T8: NFKC, spazi, minuscole, collisioni e nomi rifiutati', async () => {
    const { store } = await database();
    const a = store.createItem(def('  Caffè   Forte '));
    expect(a.name).toBe('Caffè Forte');
    for (const same of ['caffè forte', 'CAFFÈ FORTE', 'Caffè Forte', 'Ｃaffè Forte']) expect(code(() => store.createItem(def(same))), same).toBe('name_taken');
    expect(store.itemByName('CAFFÈ  FORTE')).toEqual(a);
    expect(store.findItem(a.id)).toEqual(a);
    expect(store.findItem('niente')).toBeNull();
    const problems: [string, string][] = [['', 'empty'], ['   ', 'empty'], ['a\tb', 'control'], ['a\nb', 'control'], ['a\u0000', 'control'], ['a\ud800', 'malformed'], ['Anno 2024', 'numeric_suffix'], ['Anno ２０２４', 'numeric_suffix'], ['Pozione ²', 'numeric_suffix']];
    for (const [name, problem] of problems) expect(checkItemName(name), JSON.stringify(name)).toEqual({ ok: false, problem });
    for (const name of ['2024', '3 stelle', 'pozione -1', 'pozione 2.5', 'Anno2024']) expect(checkItemName(name).ok, name).toBe(true);
    for (const s of ['İstanbul', 'ǅ', 'ﬁamma Ⅳ', 'ẞ']) expect(itemNameKey(itemNameKey(s)), s).toBe(itemNameKey(s));
    for (const bad of [def('x', { maxPerUser: -1 }), def('x', { maxPerUser: 1.5 }), def('x', { ttlSec: 0 }), def('x', { ttlSec: 1.5 }), def('x', { ttlSec: 1e16 })]) expect(code(() => store.createItem(bad))).toBe('invalid');
    const b = store.createItem(def('Tè'));
    expect(code(() => store.updateItem(b.id, def('caffè forte')))).toBe('name_taken');
    expect(store.updateItem(b.id, def('TÈ', { ttlSec: 60 }))).toMatchObject({ name: 'TÈ', ttlSec: 60 });
    expect(code(() => store.updateItem('ignoto', def('Altro')))).toBe('not_found');
  });

  it('T9: l’archiviato conserva id e nome', async () => {
    const { store } = await database();
    const a = store.createItem(def('Chiave'));
    expect(store.archiveItem(a.id, T)).toBe(true);
    expect(store.archiveItem(a.id, T + 1)).toBe(false);
    expect(code(() => store.createItem(def('CHIAVE')))).toBe('name_taken');
    expect(code(() => store.updateItem(a.id, def('Libera')))).toBe('archived');
    expect(store.item(a.id)).toMatchObject({ name: 'Chiave', archivedAt: T });
    expect(store.items()).toEqual([]);
    expect(store.items({ includeArchived: true }).map((i) => i.id)).toEqual([a.id]);
  });

  it('T10: 300 oggetti, archiviati compresi', async () => {
    const { db, store } = await database();
    const ids = db.transaction(() => Array.from({ length: INVENTORY_LIMITS.maxItems }, (_, i) => store.createItem(def(`o${i}`)).id));
    for (const id of ids.slice(0, 10)) store.archiveItem(id, T);
    expect(code(() => store.createItem(def('uno di troppo')))).toBe('catalog_full');
    expect(store.countItems()).toBe(300);
  });
});

describe('T11-T14 — saldi e scadenze', () => {
  it('T11: identità separate per piattaforma, senza maiuscole', async () => {
    const { store } = await database();
    const item = store.createItem(def('A'));
    store.record(op('grant'), [change('Twitch:Ada', item.id, 2)]);
    store.record(op('grant'), [change('youtube:ada', item.id, 5)]);
    store.record(op('grant'), [change('twitch:ADA', item.id, 1)]);
    expect(store.lots('twitch:ada', item.id)).toEqual([{ user: 'twitch:ada', itemId: item.id, expiresAt: 0, quantity: 3 }]);
    expect(store.userLots('youtube:ada', T)).toEqual([{ user: 'youtube:ada', itemId: item.id, expiresAt: 0, quantity: 5 }]);
    expect(store.history({ user: 'TWITCH:ada' }).entries).toHaveLength(2);
    expect(store.userLots('kick:ada', T)).toEqual([]);
  });

  it('T12: prima ciò che scade prima, i senza scadenza per ultimi', async () => {
    const { store } = await database();
    const item = store.createItem(def('A'));
    for (const e of [0, T + 3 * HOUR, T + HOUR, T + 2 * HOUR]) store.record(op('grant'), [change('twitch:a', item.id, 1, e)]);
    const expected = [T + HOUR, T + 2 * HOUR, T + 3 * HOUR, 0];
    expect(store.availableLots('twitch:a', item.id, T).map((l) => l.expiresAt)).toEqual(expected);
    expect(store.userLots('twitch:a', T).map((l) => l.expiresAt)).toEqual(expected);
  });

  it('T13: confine esatto, niente entrate già scadute', async () => {
    const { db, store } = await database();
    const item = store.createItem(def('A'));
    const e = T + HOUR;
    store.record(op('grant'), [change('twitch:a', item.id, 1, e)]);
    expect(store.availableLots('twitch:a', item.id, e - 1)).toHaveLength(1);
    expect(store.availableLots('twitch:a', item.id, e)).toEqual([]);
    expect(store.dueLots(e - 1)).toEqual([]);
    expect(store.dueLots(e)).toHaveLength(1);
    expect(store.materializeExpired(e - 1)).toEqual({ lots: 0, units: 0, operations: 0 });
    for (const past of [T, T - 1]) expect(code(() => store.record(op('grant', T), [change('twitch:a', item.id, 1, past)]))).toBe('expired');
    expect(store.materializeExpired(e)).toEqual({ lots: 1, units: 1, operations: 1 });
    expect(store.lots('twitch:a', item.id)).toEqual([]);
    expect(inventoryVerify(db).ok).toBe(true);
    // Orologio indietro e stessa scadenza riassegnata: nessun conflitto (le scadenze non hanno chiave).
    store.record(op('grant', T), [change('twitch:a', item.id, 2, e)]);
    expect(store.materializeExpired(e)).toEqual({ lots: 1, units: 2, operations: 1 });
    expect(inventoryVerify(db).ok).toBe(true);
    expect(store.history({ itemId: item.id }).entries.map((h) => [h.kind, h.delta, h.lotAfter])).toEqual([['expire', -2, 0], ['grant', 2, 2], ['expire', -1, 0], ['grant', 1, 1]]);
  });

  it('T14: blocchi limitati, una operazione per coppia, anche per una sola coppia', async () => {
    const { db, store } = await database();
    const item = store.createItem(def('A'));
    const other = store.createItem(def('B'));
    db.transaction(() => {
      for (let u = 0; u < 600; u++) store.record(op('grant'), [change(`twitch:u${u}`, item.id, 1, T + HOUR), change(`twitch:u${u}`, item.id, 2, T + 2 * HOUR)]);
      store.record(op('grant'), [change('twitch:u0', other.id, 1, T + HOUR), change('twitch:u0', other.id, 4)]);
    });
    const late = T + 3 * HOUR;
    expect(store.materializeExpired(late, { pair: { user: 'TWITCH:U0', itemId: item.id } })).toEqual({ lots: 2, units: 3, operations: 1 });
    expect(store.dueLots(late, 9999)).toHaveLength(500);
    const passes: number[] = [];
    for (;;) {
      const r = store.materializeExpired(late);
      passes.push(r.lots);
      if (r.lots < 500) break;
    }
    expect(passes).toEqual([500, 500, 199]);
    expect(store.lots('twitch:u0', other.id)).toEqual([{ user: 'twitch:u0', itemId: other.id, expiresAt: 0, quantity: 4 }]);
    expect(count(db, 'community_inventory')).toBe(1);
    expect(inventoryVerify(db).ok).toBe(true);
  });

  it('il piano delle query usa la chiave primaria e l’indice parziale', async () => {
    const { db } = await database();
    const plan = (sql: string, p: (string | number)[]) => db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, p).map((r) => r.detail).join(' | ');
    expect(plan(INVENTORY_SQL.due, [T, 500])).toContain('community_inventory_expiry');
    expect(plan(INVENTORY_SQL.due, [T, 500])).not.toContain('TEMP B-TREE');
    expect(plan(INVENTORY_SQL.available, ['a', 'i', T])).toMatch(/sqlite_autoindex_community_inventory_1 \(user=\? AND item_id=\?/);
    expect(plan(INVENTORY_SQL.dueOfPair, ['a', 'i', T, 500])).toMatch(/sqlite_autoindex_community_inventory_1 \(user=\? AND item_id=\?/);
    expect(plan('SELECT * FROM community_inventory_ops WHERE ref = ?', ['r'])).toContain('community_inventory_ops_ref');
  });
});

describe('T15-T17 — inventoryVerify', () => {
  async function valid() {
    const x = await database();
    const item = x.store.createItem(def('A', { transferable: true }));
    const other = x.store.createItem(def('B'));
    x.store.record(op('grant'), [change('twitch:a', item.id, 5, T + HOUR), change('twitch:a', item.id, 3)]);
    x.store.record(op('purchase', T, 'r1'), [change('twitch:b', item.id, 2)]);
    x.store.record(op('use'), [change('twitch:a', item.id, -1, T + HOUR)]);
    x.store.record(op('revoke'), [change('twitch:b', item.id, -1)]);
    const t = op('transfer');
    x.store.record(t, [change('twitch:a', item.id, -2, T + HOUR), change('twitch:b', item.id, 2, T + HOUR)]);
    return { ...x, item, other, transfer: t.id };
  }
  const has = (db: Database, c: InventoryIssueCode) => expect(codes(db)).toContain(c);

  it('T15: storia valida, anche con lotti scaduti non ancora registrati', async () => {
    const { db, store, transfer } = await valid();
    expect(inventoryVerify(db)).toEqual({ ok: true, issues: [], truncated: false });
    expect(store.dueLots(T + 2 * HOUR)).toHaveLength(2);
    expect(store.operation(transfer)).toMatchObject({ kind: 'transfer', result: {} });
    expect(store.operationsByRef('r1')).toHaveLength(1);
    store.materializeExpired(T + 2 * HOUR);
    expect(inventoryVerify(db).ok).toBe(true);
  });

  it('T16: ciascuna invariante violata viene segnalata, senza modifiche al database', async () => {
    const cases: [InventoryIssueCode, (x: Awaited<ReturnType<typeof valid>>) => void][] = [
      ['balance_mismatch', (x) => x.db.run("UPDATE community_inventory SET quantity = quantity + 1 WHERE user = 'twitch:b' AND expires_at = 0")],
      ['balance_mismatch', (x) => x.db.run("DELETE FROM community_inventory WHERE user = 'twitch:b' AND expires_at = 0")],
      ['balance_mismatch', (x) => x.db.run("INSERT INTO community_inventory VALUES ('twitch:z', ?, 0, 1)", [x.item.id])],
      ['negative_running_balance', (x) => x.db.run("UPDATE community_inventory_moves SET delta = -9 WHERE delta = -1 AND user = 'twitch:b'")],
      ['lot_after_mismatch', (x) => x.db.run('UPDATE community_inventory_moves SET lot_after = lot_after + 1 WHERE seq = 1')],
      ['total_over_limit', (x) => x.db.run("INSERT INTO community_inventory VALUES ('twitch:a', ?, ?, 1000000)", [x.item.id, T + 9 * HOUR])],
      ['operation_without_moves', (x) => x.db.run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, result, created_at) VALUES ('vuota', 'kv', ?, 'grant', '{}', ?)", [hex(9), T])],
      [
        'move_without_operation',
        (x) => {
          x.db.exec('PRAGMA foreign_keys = OFF');
          x.db.run("DELETE FROM community_inventory_ops WHERE kind = 'use'");
          x.db.exec('PRAGMA foreign_keys = ON');
        },
      ],
      ['unknown_item', (x) => x.db.run('DELETE FROM community_inventory_items WHERE id = ?', [x.item.id])],
      ['invalid_sign', (x) => x.db.run("UPDATE community_inventory_ops SET kind = 'use' WHERE kind = 'purchase'")],
      ['invalid_sign', (x) => x.db.run("UPDATE community_inventory_ops SET kind = 'grant' WHERE kind = 'revoke'")],
      ['invalid_expiry_move', (x) => x.db.run("UPDATE community_inventory_ops SET kind = 'expire', idem_key = NULL, fingerprint = NULL WHERE kind = 'use'")],
    ];
    for (const [expected, corrupt] of cases) {
      const x = await valid();
      corrupt(x);
      const all = snapshot(x.db, INVENTORY_TABLES);
      has(x.db, expected);
      expect(snapshot(x.db, INVENTORY_TABLES)).toEqual(all);
    }
  });

  it('T17: trasferimenti sbilanciati, con oggetti, scadenze o parti errate', async () => {
    const run = async (changes: (item: string, other: string) => InventoryChange[]) => {
      const x = await database();
      const item = x.store.createItem(def('A'));
      const other = x.store.createItem(def('B'));
      for (const i of [item.id, other.id]) x.store.record(op('grant'), [change('twitch:a', i, 9, T + HOUR), change('twitch:a', i, 9)]);
      forceRecord(x.db, 'transfer', changes(item.id, other.id));
      return codes(x.db);
    };
    expect(await run((i) => [change('twitch:a', i, -2), change('twitch:b', i, 3)])).toEqual(['transfer_unbalanced']);
    expect(await run((i) => [change('twitch:a', i, -2), change('twitch:b', i, 2, T + HOUR)])).toEqual(['transfer_expiry_mismatch']);
    expect(await run((i, o) => [change('twitch:a', i, -2), change('twitch:b', o, 2)])).toEqual(['transfer_item_mismatch']);
    expect(await run((i) => [change('twitch:a', i, -2), change('TWITCH:A', i, 2)])).toEqual(['transfer_parties']);
    expect(await run((i) => [change('twitch:a', i, -2), change('twitch:b', i, 1), change('twitch:c', i, 1)])).toEqual(['transfer_parties']);
    expect(await run((i) => [change('twitch:a', i, -2), change('twitch:b', i, 2)])).toEqual([]);
  });

  it('le segnalazioni sono limitate e prive di nomi, motivi ed esiti', async () => {
    const { db, store } = await database();
    const item = store.createItem(def('Segreto'));
    db.transaction(() => {
      for (let i = 0; i < 60; i++) store.record({ ...op('grant'), reason: 'motivo', actor: 'admin' }, [change(`twitch:u${i}`, item.id, 1)]);
    });
    db.run('UPDATE community_inventory SET quantity = 2');
    const r = inventoryVerify(db);
    expect(r.ok).toBe(false);
    expect(r.truncated).toBe(true);
    expect(r.issues).toHaveLength(50);
    expect(r.issues.every((i) => i.code === 'balance_mismatch')).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/Segreto|motivo|admin/);
  });
});

describe('T18-T19 — transazioni e storico', () => {
  it('T18: tutto o niente, anche dentro una transazione esterna', async () => {
    const { db, store } = await database();
    const item = store.createItem(def('A'));
    store.record(op('grant'), [change('twitch:a', item.id, 2)]);
    const all = () => snapshot(db, INVENTORY_TABLES);
    const before = all();
    expect(code(() => store.record(op('transfer'), [change('twitch:b', item.id, 3), change('twitch:a', item.id, -3)]))).toBe('insufficient');
    expect(code(() => store.record(op('grant'), [change('twitch:a', item.id, 1_000_000)]))).toBe('limit');
    expect(code(() => store.record(op('grant'), [change('twitch:a', 'ignoto', 1)]))).toBe('not_found');
    expect(code(() => store.record(op('grant'), []))).toBe('invalid');
    expect(code(() => store.record(op('grant'), [change('twitch:a', item.id, 1.5)]))).toBe('invalid');
    expect(() => store.record({ ...op('grant'), fingerprint: 'corto' }, [change('twitch:a', item.id, 1)])).toThrow(/CHECK/);
    expect(all()).toEqual(before);
    expect(() =>
      db.transaction(() => {
        store.record(op('grant'), [change('twitch:a', item.id, 1, T + HOUR)]);
        store.materializeExpired(T + 2 * HOUR);
        store.createItem(def('B'));
        throw new Error('annulla');
      }),
    ).toThrow('annulla');
    expect(all()).toEqual(before);
    // Un errore dello store intercettato non compromette la transazione esterna.
    db.transaction(() => {
      expect(code(() => store.record(op('use'), [change('twitch:a', item.id, -9)]))).toBe('insufficient');
      store.record({ ...op('use'), result: (moves) => ({ left: moves[0]!.lotAfter }) }, [change('twitch:a', item.id, -1)]);
    });
    expect(store.history({ limit: 1 }).entries[0]).toMatchObject({ delta: -1, lotAfter: 1 });
    expect(db.get('SELECT result FROM community_inventory_ops ORDER BY rowid DESC LIMIT 1')).toEqual({ result: '{"left":1}' });
    expect(inventoryVerify(db).ok).toBe(true);
  });

  it('T19: pagine stabili anche con nuovi movimenti', async () => {
    const { store } = await database();
    const item = store.createItem(def('A'));
    for (let i = 0; i < 7; i++) store.record(op('grant'), [change(i % 2 ? 'twitch:b' : 'twitch:a', item.id, 1)]);
    const first = store.history({ limit: 3 });
    store.record(op('grant'), [change('twitch:a', item.id, 1)]);
    const second = store.history({ limit: 3, before: first.nextBefore! });
    const third = store.history({ limit: 3, before: second.nextBefore! });
    expect([first, second, third].flatMap((p) => p.entries.map((e) => e.seq))).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(third.nextBefore).toBeNull();
    expect(store.history({ user: 'twitch:b', itemId: item.id }).entries.map((e) => e.seq)).toEqual([6, 4, 2]);
  });
});

const MAX = INVENTORY_LIMITS.maxBalance;

/** Due oggetti e un'istantanea delle tabelle, per verificare che un rifiuto non lasci tracce. */
async function twoItems() {
  const x = await database();
  const item = x.store.createItem(def('A'));
  const other = x.store.createItem(def('B'));
  return { ...x, item: item.id, other: other.id, all: () => snapshot(x.db, INVENTORY_TABLES) };
}

describe('record() — operazioni expire', () => {
  const E = T + HOUR;
  const LATE = T + 2 * HOUR;
  /** Lotto scaduto a LATE (5 unità) per twitch:a. */
  async function expired() {
    const x = await twoItems();
    x.store.record(op('grant'), [change('twitch:a', x.item, 5, E), change('twitch:a', x.item, 2)]);
    const expire = (...changes: InventoryChange[]) => () => x.store.record(op('expire', LATE), changes);
    return { ...x, expire };
  }

  it('rifiuta ciò che non svuota per intero un lotto esistente e scaduto', async () => {
    const x = await expired();
    x.store.record(op('grant'), [change('twitch:b', x.item, 1, LATE + HOUR)]);
    const before = x.all();
    const cases: [string, InventoryChange, string][] = [
      ['movimento positivo su lotto scaduto', change('twitch:a', x.item, 1, E), 'invalid'],
      ['movimento positivo senza scadenza', change('twitch:a', x.item, 1), 'invalid'],
      ['lotto senza scadenza', change('twitch:a', x.item, -2), 'invalid'],
      ['prima del termine', change('twitch:b', x.item, -1, LATE + HOUR), 'invalid'],
      ['lotto inesistente', change('twitch:a', x.item, -1, E + 1), 'insufficient'],
      ['utente senza lotti', change('twitch:z', x.item, -5, E), 'insufficient'],
      ['quantità parziale', change('twitch:a', x.item, -4, E), 'invalid'],
      ['oltre il residuo', change('twitch:a', x.item, -6, E), 'insufficient'],
      ['oggetto inesistente', change('twitch:a', 'fantasma', -1, E), 'not_found'],
    ];
    for (const [label, c, expected] of cases) expect(code(x.expire(c)), label).toBe(expected);
    // Un movimento valido seguito da uno errato: nulla resta.
    expect(code(x.expire(change('twitch:a', x.item, -5, E), change('twitch:a', x.item, -2)))).toBe('invalid');
    expect(x.all()).toEqual(before);
  });

  it('niente inventario fantasma, nemmeno da un lotto orfano', async () => {
    const x = await expired();
    x.db.run("INSERT INTO community_inventory VALUES ('twitch:a', 'fantasma', ?, 1)", [E]);
    const before = x.all();
    expect(code(x.expire(change('twitch:a', 'fantasma', -1, E)))).toBe('not_found');
    expect(code(x.expire(change('twitch:a', 'fantasma', 1, E)))).toBe('invalid');
    expect(x.all()).toEqual(before);
  });

  it('al termine esatto, anche per oggetti disattivati o archiviati', async () => {
    const x = await expired();
    x.store.updateItem(x.item, def('A', { enabled: false }));
    x.store.record(op('expire', E), [change('twitch:a', x.item, -5, E)]);
    x.store.record(op('grant'), [change('twitch:a', x.item, 3, E)]);
    x.store.archiveItem(x.item, T);
    expect(x.store.materializeExpired(E)).toEqual({ lots: 1, units: 3, operations: 1 });
    expect(x.store.lots('twitch:a', x.item)).toEqual([{ user: 'twitch:a', itemId: x.item, expiresAt: 0, quantity: 2 }]);
    expect(inventoryVerify(x.db).ok).toBe(true);
  });
});

describe('record() — totale per utente e oggetto', () => {
  const half = MAX / 2;

  it('esattamente il massimo su più lotti; una unità in più è rifiutata', async () => {
    const x = await twoItems();
    x.store.record(op('grant'), [change('twitch:a', x.item, half, T + HOUR)]);
    x.store.record(op('grant'), [change('twitch:a', x.item, half - 1, T + 2 * HOUR)]);
    x.store.record(op('grant'), [change('twitch:a', x.item, 1)]);
    const before = x.all();
    expect(code(() => x.store.record(op('grant'), [change('twitch:a', x.item, 1)]))).toBe('limit');
    expect(code(() => x.store.record(op('grant'), [change('TWITCH:A', x.item, 1, T + 9 * HOUR)]))).toBe('limit');
    expect(x.all()).toEqual(before);
    // Altra piattaforma e altro oggetto hanno un totale proprio.
    x.store.record(op('grant'), [change('youtube:a', x.item, MAX)]);
    x.store.record(op('grant'), [change('twitch:a', x.other, MAX)]);
    expect(inventoryVerify(x.db).ok).toBe(true);
  });

  it('i lotti scaduti non ancora registrati contano; la scadenza libera spazio', async () => {
    const x = await twoItems();
    x.store.record(op('grant'), [change('twitch:a', x.item, MAX, T + HOUR)]);
    const later = () => x.store.record(op('grant', T + 2 * HOUR), [change('twitch:a', x.item, 1)]);
    expect(code(later)).toBe('limit');
    x.store.materializeExpired(T + 2 * HOUR);
    expect(code(later)).toBeNull();
  });

  it('più movimenti: si giudica il totale a operazione completa', async () => {
    const x = await twoItems();
    const before = x.all();
    expect(code(() => x.store.record(op('grant'), [change('twitch:a', x.item, half + 1, T + HOUR), change('twitch:a', x.item, half)]))).toBe('limit');
    // Un'assegnazione non può contenere uscite (invariante strutturale, Step 4.5.3): rifiutata prima del limite.
    expect(code(() => x.store.record(op('grant'), [change('twitch:a', x.item, half + 2, T + HOUR), change('twitch:a', x.item, half), change('twitch:a', x.item, -1)]))).toBe('invalid');
    expect(x.all()).toEqual(before);
    const moves = x.store.record(op('grant'), [change('twitch:a', x.item, half, T + HOUR), change('twitch:a', x.item, half)]);
    expect(moves.map((m) => m.lotAfter)).toEqual([half, half]);
  });

  it('più coppie e trasferimenti: se una supera il limite non resta nulla', async () => {
    const x = await twoItems();
    x.store.record(op('grant'), [change('twitch:a', x.item, 10, T + HOUR), change('twitch:b', x.item, MAX - 1)]);
    const before = x.all();
    expect(code(() => x.store.record(op('grant'), [change('twitch:c', x.item, 1), change('twitch:b', x.item, 2)]))).toBe('limit');
    expect(code(() => x.store.record(op('transfer'), [change('twitch:a', x.item, -2, T + HOUR), change('twitch:b', x.item, 2, T + HOUR)]))).toBe('limit');
    expect(x.all()).toEqual(before);
    x.store.record(op('transfer'), [change('twitch:a', x.item, -1, T + HOUR), change('twitch:b', x.item, 1, T + HOUR)]);
    expect(inventoryVerify(x.db).ok).toBe(true);
  });

  it('un totale già oltre il limite non blocca le uscite, solo le entrate', async () => {
    const x = await twoItems();
    x.store.record(op('grant'), [change('twitch:a', x.item, MAX)]);
    x.db.run("INSERT INTO community_inventory VALUES ('twitch:a', ?, ?, 7)", [x.item, T + HOUR]);
    expect(code(() => x.store.record(op('use'), [change('twitch:a', x.item, -1)]))).toBeNull();
    expect(code(() => x.store.record(op('grant'), [change('twitch:a', x.item, 1)]))).toBe('limit');
    expect(x.store.materializeExpired(T + 2 * HOUR).lots).toBe(1);
  });

  it('la somma usa la chiave primaria', async () => {
    const x = await twoItems();
    const plan = x.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${INVENTORY_SQL.pairTotal}`, ['a', 'i']).map((r) => r.detail).join(' | ');
    expect(plan).toMatch(/sqlite_autoindex_community_inventory_1 \(user=\? AND item_id=\?/);
  });
});

describe('scadenze, letture, verifica e nomi — lacune emerse dalle mutazioni', () => {
  it('materializeExpired: un errore dopo la prima operazione annulla tutto il blocco', async () => {
    const x = await twoItems();
    x.store.record(op('grant'), [change('twitch:a', x.item, 1, T + HOUR)]);
    x.store.record(op('grant'), [change('twitch:b', x.item, 1, T + 2 * HOUR)]);
    x.db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON community_inventory_moves WHEN NEW.user = 'twitch:b' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const before = x.all();
    expect(() => x.store.materializeExpired(T + 3 * HOUR)).toThrow(/boom/);
    expect(x.all()).toEqual(before);
    x.db.transaction(() => {
      expect(() => x.store.materializeExpired(T + 3 * HOUR)).toThrow(/boom/);
      x.store.record(op('grant'), [change('twitch:c', x.item, 1)]);
    });
    expect(count(x.db, 'community_inventory_ops')).toBe(3);
    expect(count(x.db, 'community_inventory')).toBe(3);
    x.db.exec('DROP TRIGGER boom');
    expect(x.store.materializeExpired(T + 3 * HOUR)).toEqual({ lots: 2, units: 2, operations: 2 });
    expect(inventoryVerify(x.db).ok).toBe(true);
  });

  it('userLots esclude gli scaduti, confine compreso', async () => {
    const x = await twoItems();
    const early = T - 2 * HOUR;
    for (const e of [T - HOUR, T, T + HOUR, 0]) x.store.record(op('grant', early), [change('twitch:a', x.item, 1, e)]);
    expect(x.store.userLots('twitch:a', T).map((l) => l.expiresAt)).toEqual([T + HOUR, 0]);
  });

  it('trasferimenti: più mittenti o destinatari e ruoli misti', async () => {
    const run = async (changes: (item: string) => InventoryChange[]) => {
      const x = await twoItems();
      for (const u of ['twitch:a', 'twitch:b', 'twitch:c']) x.store.record(op('grant'), [change(u, x.item, 9, T + HOUR), change(u, x.item, 9)]);
      forceRecord(x.db, 'transfer', changes(x.item));
      return codes(x.db);
    };
    const bad = ['transfer_parties'];
    expect(await run((i) => [change('twitch:a', i, -1), change('twitch:b', i, -1), change('twitch:c', i, 2)])).toEqual(bad);
    expect(await run((i) => [change('twitch:a', i, -2), change('twitch:b', i, 1), change('twitch:c', i, 1)])).toEqual(bad);
    // Due soli utenti, ma b invia e riceve (due mittenti), oppure a invia e riceve (due destinatari).
    expect(await run((i) => [change('twitch:a', i, -1), change('twitch:b', i, -1), change('twitch:b', i, 2)])).toEqual(bad);
    expect(await run((i) => [change('twitch:a', i, -2), change('twitch:b', i, 1), change('twitch:a', i, 1)])).toEqual(bad);
    expect(await run((i) => [change('twitch:a', i, -2), change('twitch:a', i, 2)])).toEqual(bad);
    expect(await run((i) => [change('twitch:a', i, -2, T + HOUR), change('twitch:a', i, -3), change('twitch:b', i, 2, T + HOUR), change('twitch:b', i, 3)])).toEqual([]);
  });

  it('scadenze registrate: ciascuna condizione è rilevata da sola', async () => {
    const corruptions = ['delta = 5, lot_after = 0', 'expires_at = 0', 'created_at = expires_at - 1', 'lot_after = 1'];
    for (const set of corruptions) {
      const x = await twoItems();
      x.store.record(op('grant'), [change('twitch:a', x.item, 5, T + HOUR)]);
      x.store.materializeExpired(T + 2 * HOUR);
      expect(inventoryVerify(x.db).ok).toBe(true);
      x.db.run(`UPDATE community_inventory_moves SET ${set} WHERE delta < 0`);
      expect(codes(x.db), set).toContain('invalid_expiry_move');
    }
  });

  it('il secondo NFKC ricompone ciò che le minuscole rendono componibile', async () => {
    const { store } = await database();
    // "J" + caron non ha una forma composta maiuscola; la minuscola sì (U+01F0).
    const upper = 'J\u030c';
    expect(itemNameKey(upper)).toBe('\u01f0');
    expect(itemNameKey('\u01f0')).toBe('\u01f0');
    store.createItem(def(upper));
    expect(code(() => store.createItem(def('\u01f0')))).toBe('name_taken');
  });
});
