import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InventoryAdjustRequest, InventoryAdjustResponse, InventoryArchiveResponse, InventoryCatalogResponse, InventoryItem, InventoryMovesResponse, ProfileInventoryResponse, ShopItem } from '@streamforge/shared';
import { ApiError } from '../../dashboard/src/lib/api-error.ts';
import { AdjustController, type AdjustDraft } from '../../dashboard/src/lib/inventory-adjust.ts';
import { CATALOG_URL, EMPTY_ITEM, EMPTY_MOVE_FILTERS, draftFromItem, grantsFromDraft, inventoryError, itemRequest, itemUrl, movesUrl, nextMovesCursor, profileInventoryUrl, type ItemDraft, type MoveFilters } from '../../dashboard/src/lib/inventory.ts';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// Step 4.5.8 — contratto tra la logica della dashboard e le rotte vere dell'inventario: URL e corpi sono
// quelli prodotti dalla dashboard, il server è reale (router, sessione, CSRF, ruoli, SQLite temporaneo).

let srv: TestServer;
let s: Session;
let dir: string;

/** Stesso contratto di `lib/api.ts`: corpo in caso di successo, `ApiError` altrimenti. */
async function http<T>(method: string, path: string, body?: unknown, sess: Session | null = s): Promise<T> {
  const r = await call<T & { error?: string; message?: string }>(srv.base, sess, method, path, body);
  if (r.status >= 400) throw new ApiError(r.status, r.body?.error ?? 'error', r.body?.message ?? '');
  return r.body;
}
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e) => inventoryError(e).code);
const req = (d: Partial<ItemDraft>) => {
  const r = itemRequest({ ...EMPTY_ITEM, ...d });
  if ('errors' in r) throw new Error(JSON.stringify(r.errors));
  return r.request;
};
const create = (d: Partial<ItemDraft>) => http<InventoryItem>('PUT', itemUrl('new'), req(d));
const catalog = () => http<InventoryCatalogResponse>('GET', CATALOG_URL);
const inventory = (user: string, after?: string) => http<ProfileInventoryResponse>('GET', profileInventoryUrl(user, after));
const poster = (user: string) => (b: InventoryAdjustRequest) => http<InventoryAdjustResponse>('POST', `/api/v1/community/profiles/${encodeURIComponent(user)}/inventory/adjust`, b);
const known = (user: string) => void srv.sf.ctx.db.run('INSERT INTO community_profiles (user, display_name, first_seen_at, last_seen_at) VALUES (?, ?, 1, 1)', [user, user.split(':')[1]!]);
async function adjust(user: string, d: Partial<AdjustDraft>) {
  const c = new AdjustController();
  c.edit({ reason: 'prova dalla dashboard', ...d });
  c.prepare(Date.now());
  await c.send(poster(user));
  return c;
}
beforeAll(async () => {
  dir = tempDir('sf-p458-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  for (const u of ['twitch:anna', 'kick:anna', 'twitch:molti', 'twitch:storia']) known(u);
});
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('catalogo', () => {
  it('creazione, modifica e rilettura con i corpi della dashboard; id generato dal server', async () => {
    const i = await create({ name: 'Elisir', icon: '👨‍👩‍👧', expires: true, ttl: '3', ttlUnit: 'd', maxPerUser: '5' });
    expect(i.id).not.toBe('new');
    expect(i).toMatchObject({ ttlSec: 259_200, maxPerUser: 5, transferable: false, archivedAt: null });
    await http('PUT', itemUrl(i.id), req({ ...draftFromItem(i), enabled: false }));
    expect((await catalog()).items.find((x) => x.id === i.id)).toEqual({ ...i, enabled: false });
  });
  it('limiti dei testi allineati: il massimo della dashboard è accettato dal server, uno in più è rifiutato da entrambi', async () => {
    await create({ name: 'n'.repeat(60), description: 'd'.repeat(300), icon: '⭐'.repeat(8) });
    for (const over of [{ name: 'm'.repeat(61) }, { name: 'Troppo', description: 'd'.repeat(301) }, { name: 'Troppo', icon: '⭐'.repeat(9) }]) {
      expect(itemRequest({ ...EMPTY_ITEM, ...over })).toHaveProperty('errors');
      expect(await codeOf(http('PUT', itemUrl('new'), over))).toBe('invalid_input');
    }
  });
  it('regole che restano del server: nome che finisce con un numero, nome già usato', async () => {
    expect(await codeOf(create({ name: 'Anno 2024' }))).toBe('invalid_input');
    expect(await codeOf(create({ name: ' ELISIR ' }))).toBe('name_taken');
  });
  it('archiviazione: rifiutata finché un premio cita l’oggetto, poi definitiva e visibile; il nome resta riservato', async () => {
    const i = await create({ name: 'Medaglia' });
    const shop = await http<ShopItem>('PUT', '/api/v1/community/items/new', { name: 'Premio medaglia', cost: 1, fulfil: { kind: 'items', grants: [{ itemId: i.id, quantity: 1 }] }, enabled: false });
    expect(await codeOf(http('DELETE', itemUrl(i.id)))).toBe('item_referenced');
    await http('DELETE', `/api/v1/community/items/${shop.id}`);
    expect(await http<InventoryArchiveResponse>('DELETE', itemUrl(i.id))).toMatchObject({ alreadyArchived: false });
    expect(await http<InventoryArchiveResponse>('DELETE', itemUrl(i.id))).toMatchObject({ alreadyArchived: true });
    expect((await catalog()).items.find((x) => x.id === i.id)?.archivedAt).toBeGreaterThan(0);
    expect(await codeOf(http('PUT', itemUrl(i.id), req({ name: 'Medaglia' })))).toBe('item_archived');
    expect(await codeOf(create({ name: 'Medaglia' }))).toBe('name_taken');
  });
});

describe('rettifiche e inventario', () => {
  it('risposta persa dopo l’esecuzione: il nuovo tentativo è un duplicato e il saldo non raddoppia', async () => {
    const i = await create({ name: 'Moneta' });
    const c = new AdjustController();
    c.edit({ itemId: i.id, quantity: '4', reason: 'regalo' });
    c.prepare(Date.now());
    const post = poster('twitch:anna');
    await c.send(async (b) => {
      await post(b);
      throw new TypeError('Failed to fetch');
    });
    expect(c.get().phase).toBe('uncertain');
    await c.send(post);
    expect(c.get()).toMatchObject({ phase: 'done', response: { duplicate: true, result: { quantity: 4, balance: 4 } } });
    expect((await inventory('twitch:anna')).items.find((x) => x.itemId === i.id)?.quantity).toBe(4);
    // Stesso login, altra piattaforma: inventario separato.
    expect((await inventory('kick:anna')).items).toEqual([]);
    expect(await codeOf(inventory('youtube:anna'))).toBe('not_found');
  });
  it('disattivato: assegnazione e consumo rifiutati con i valori conservati, revoca consentita', async () => {
    const i = await create({ name: 'Torcia' });
    await adjust('twitch:anna', { itemId: i.id, quantity: '2' });
    await http('PUT', itemUrl(i.id), req({ ...draftFromItem(i), enabled: false }));
    for (const op of ['grant', 'consume'] as const) expect((await adjust('twitch:anna', { op, itemId: i.id })).get()).toMatchObject({ phase: 'edit', error: { code: 'item_disabled' }, draft: { itemId: i.id } });
    expect((await inventory('twitch:anna')).items.find((x) => x.itemId === i.id)).toMatchObject({ quantity: 2, usable: 0, active: false });
    expect((await adjust('twitch:anna', { op: 'revoke', itemId: i.id, ref: 'rif-1' })).get()).toMatchObject({ phase: 'done', response: { result: { balance: 1 } } });
    expect((await adjust('twitch:anna', { op: 'revoke', itemId: i.id, quantity: '9' })).get().error?.code).toBe('insufficient');
  });
  it('paginazione dell’inventario: 51 oggetti in due pagine, senza ripetizioni', async () => {
    for (let n = 0; n < 51; n++) await adjust('twitch:molti', { itemId: (await create({ name: `Carta n${n}` })).id });
    const a = await inventory('twitch:molti');
    expect(a.items).toHaveLength(50);
    const b = await inventory('twitch:molti', a.nextAfter!);
    expect(b.nextAfter).toBeNull();
    expect(new Set([...a.items, ...b.items].map((x) => x.itemId)).size).toBe(51);
  });
});

describe('cronologia', () => {
  it('filtro per tipo raro: pagine vuote con cursore, seguendo il cursore si trova il movimento più vecchio', async () => {
    const i = await create({ name: 'Raro' });
    await adjust('kick:anna', { itemId: i.id, quantity: '2' });
    await adjust('kick:anna', { op: 'revoke', itemId: i.id });
    const db = srv.sf.ctx.db;
    db.transaction(() => {
      db.run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES ('seed-many', 'seed-many', ?, 'grant', 'seed', '{}', 1)", ['0'.repeat(64)]);
      for (let n = 1; n <= 4500; n++) db.run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seed-many', 'twitch:storia', ?, 'Raro', 0, 1, ?, 1)", [i.id, n]);
    });
    const f: MoveFilters = { ...EMPTY_MOVE_FILTERS, itemId: i.id, kind: 'revoke' };
    let before: number | undefined;
    let empty = 0;
    let found: InventoryMovesResponse['entries'] = [];
    for (let n = 0; n < 10 && !found.length; n++) {
      const p: InventoryMovesResponse = await http('GET', movesUrl(f, before));
      found = p.entries;
      before = nextMovesCursor(p);
      if (!p.entries.length && before !== undefined) empty++;
      if (before === undefined) break;
    }
    expect(empty).toBeGreaterThan(0);
    expect(found).toMatchObject([{ kind: 'revoke', user: 'kick:anna', delta: -1, itemName: 'Raro' }]);
  });
});

describe('Shop', () => {
  it('premio con oggetti salvato dalla bozza; con un oggetto disattivato resta leggibile e salvabile solo da disattivato', async () => {
    const i = await create({ name: 'Gettone' });
    const rows = [{ itemId: i.id, quantity: '3' }];
    const g = grantsFromDraft(rows, (await catalog()).items, true);
    if ('error' in g) throw new Error(g.error);
    const body = { name: 'Sacchetto', cost: 10, fulfil: { kind: 'items', grants: g.grants }, enabled: true };
    const saved = await http<ShopItem>('PUT', '/api/v1/community/items/new', body);
    expect(saved.fulfil).toEqual({ kind: 'items', grants: [{ itemId: i.id, quantity: 3 }] });
    await http('PUT', itemUrl(i.id), req({ ...draftFromItem(i), enabled: false }));
    const items = (await catalog()).items;
    for (const enabled of [true, false]) {
      expect('grants' in grantsFromDraft(rows, items, enabled)).toBe(!enabled);
      expect(await codeOf(http('PUT', `/api/v1/community/items/${saved.id}`, { ...saved, enabled }))).toBe(enabled ? 'invalid_input' : 'ok');
    }
    const ov = await http<{ items: ShopItem[] }>('GET', '/api/v1/community');
    expect(ov.items.find((x) => x.id === saved.id)?.fulfil).toEqual(saved.fulfil);
  });
  it('i premi tradizionali attraversano l’editor senza cambiare', async () => {
    const m = await http<ShopItem>('PUT', '/api/v1/community/items/new', { name: 'Saluto', cost: 5, fulfil: { kind: 'manual' } });
    expect(await http('PUT', `/api/v1/community/items/${m.id}`, m)).toEqual(m);
    expect(m.fulfil).toEqual({ kind: 'manual' });
  });
});

it('comandi !inv e !use: installati disattivati anche dal pulsante della dashboard', async () => {
  await http('POST', '/api/v1/community/commands/install', {});
  const cmds = srv.sf.ctx.db.all<{ def: string; enabled?: number }>("SELECT * FROM automation_commands");
  const mine = cmds.filter((c) => /!inv|!use/.test(JSON.stringify(c)));
  expect(mine).toHaveLength(2);
  for (const c of mine) expect(c.enabled ?? (JSON.parse(c.def) as { enabled: boolean }).enabled ? 'on' : 'off').toBe('off');
});
