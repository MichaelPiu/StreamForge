import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InventoryItem, InventoryLotsResponse, ProfileInventoryResponse } from '@streamforge/shared';
import { profileInventoryUrl, profileLotsUrl } from '../../dashboard/src/lib/inventory.ts';
import { capabilityFor } from '../src/core/permissions.ts';
import { Database } from '../src/core/db/database.ts';
import { INVENTORY_SQL, InventoryStore } from '../src/modules/community/inventory-store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// Step 4.5.8a (proposta D-75) — lotti attuali letti dai saldi: `GET /profiles/:user/inventory/:itemId/lots`.
// Server reale e SQLite temporaneo; i saldi si seminano direttamente per avere scadenze esatte e lotti scaduti.

const CM = '/api/v1/community';
const DAY = 86_400_000;
let srv: TestServer;
let s: Session;
let mod: Session;
let dir: string;
const get = <T>(path: string, sess: Session | null = s) => call<T>(srv.base, sess, 'GET', path);
const lots = async (user: string, id: string, q = '') => (await get<InventoryLotsResponse>(`${CM}/profiles/${user}/inventory/${id}/lots${q}`)).body;
const mk = async (name: string) => (await call<InventoryItem>(srv.base, s, 'PUT', `${CM}/inventory-items/new`, { name })).body;
const seed = (user: string, id: string, expiresAt: number, quantity: number) => void srv.sf.ctx.db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, ?)', [user, id, expiresAt, quantity]);

beforeAll(async () => {
  dir = tempDir('sf-p458a-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  const password = 'Moderatore-di-prova-9876';
  await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'lots-mod', password, role: 'moderator' });
  mod = await login(srv.base, 'lots-mod', password);
  for (const u of ['twitch:anna', 'kick:anna', 'twitch:molti']) srv.sf.ctx.db.run('INSERT INTO community_profiles (user, display_name, first_seen_at, last_seen_at) VALUES (?, ?, 1, 1)', [u, 'x']);
});
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('contenuto', () => {
  it('permanenti e temporanei con quantità e scadenze esatte, in ordine di consumo; scaduti esclusi', async () => {
    const i = await mk('Mela');
    const t = Date.now();
    seed('twitch:anna', i.id, 0, 5);
    seed('twitch:anna', i.id, t + 2 * DAY + 7, 3);
    seed('twitch:anna', i.id, t + DAY, 4);
    seed('twitch:anna', i.id, t - 1, 9);
    const r = await lots('twitch:anna', i.id);
    expect(r).toEqual({
      user: 'twitch:anna',
      itemId: i.id,
      asOf: expect.any(Number),
      lots: [
        { quantity: 4, expiresAt: t + DAY, permanent: false },
        { quantity: 3, expiresAt: t + 2 * DAY + 7, permanent: false },
        { quantity: 5, expiresAt: 0, permanent: true },
      ],
      nextAfter: null,
    });
    expect(r.asOf).toBeGreaterThanOrEqual(t);
    // Coerente con i totali della rotta precedente, il cui contratto non cambia: `lots` resta un numero.
    const held = (await get<ProfileInventoryResponse>(profileInventoryUrl('twitch:anna'))).body.items.find((x) => x.itemId === i.id);
    expect(held).toEqual({ itemId: i.id, name: 'Mela', active: true, quantity: 12, usable: 12, lots: 3, nextExpiry: t + DAY });
  });
  it('scadenza esclusiva: disponibile un istante prima, assente all’istante esatto', async () => {
    const i = await mk('Pera');
    seed('twitch:anna', i.id, 5000, 2);
    const store = new InventoryStore(srv.sf.ctx.db);
    expect(store.lotsPage('twitch:anna', i.id, 4999).lots).toEqual([{ expiresAt: 5000, quantity: 2 }]);
    expect(store.lotsPage('twitch:anna', i.id, 5000)).toEqual({ lots: [], nextAfter: null });
  });
  it('oggetto disattivato e poi archiviato: i lotti restano consultabili', async () => {
    const i = await mk('Fico');
    seed('twitch:anna', i.id, 0, 2);
    await call(srv.base, s, 'PUT', `${CM}/inventory-items/${i.id}`, { name: 'Fico', enabled: false });
    expect((await lots('twitch:anna', i.id)).lots).toHaveLength(1);
    expect((await call(srv.base, s, 'DELETE', `${CM}/inventory-items/${i.id}`)).status).toBe(200);
    expect((await lots('twitch:anna', i.id)).lots).toEqual([{ quantity: 2, expiresAt: 0, permanent: true }]);
  });
  it('identità completa: stesso login su piattaforme diverse, maiuscole normalizzate', async () => {
    const i = await mk('Uva');
    seed('twitch:anna', i.id, 0, 2);
    seed('kick:anna', i.id, 0, 7);
    expect((await lots('twitch:anna', i.id)).lots[0]!.quantity).toBe(2);
    expect((await lots('kick:Anna', i.id))).toMatchObject({ user: 'kick:anna', lots: [{ quantity: 7 }] });
  });
});

describe('errori e permessi', () => {
  it('profilo o oggetto inesistente 404; oggetto mai posseduto elenco vuoto; parametri non validi 400', async () => {
    const i = await mk('Kiwi');
    expect(await lots('twitch:anna', i.id)).toMatchObject({ lots: [], nextAfter: null });
    for (const [path, status] of [
      [`twitch:nessuno/inventory/${i.id}/lots`, 404],
      ['twitch:anna/inventory/inesistente/lots', 404],
      ['twitch:anna/inventory/Kiwi/lots', 404], // solo l'id, non il nome
      [`anna/inventory/${i.id}/lots`, 400],
      [`twitch:anna/inventory/${i.id}/lots?limit=201`, 400],
      [`twitch:anna/inventory/${i.id}/lots?after=0`, 400],
      [`twitch:anna/inventory/${i.id}/lots?after=x`, 400],
      [`twitch:anna/inventory/${i.id}/lots?altro=1`, 400],
    ] as const) expect((await get(`${CM}/profiles/${path}`)).status, path).toBe(status);
  });
  it('community:read: 401 senza sessione, moderatore ammesso, nessun metodo di scrittura', async () => {
    const i = await mk('Lime');
    const path = profileLotsUrl('twitch:anna', i.id);
    expect(capabilityFor('GET', `${CM}/profiles/:user/inventory/:itemId/lots`)).toBe('community:read');
    expect((await get(path, null)).status).toBe(401);
    expect((await get(path, mod)).status).toBe(200);
    for (const m of ['POST', 'PUT', 'DELETE']) expect((await call(srv.base, s, m, path.split('?')[0]!, m === 'DELETE' ? undefined : {})).status, m).toBe(404);
  });
});

describe('limiti e sola lettura', () => {
  it('molti lotti: pagine limitate, senza ripetizioni né salti, il permanente nell’ultima; nessuna scrittura', async () => {
    const i = await mk('Carta');
    const db = srv.sf.ctx.db;
    const base = Date.now() + DAY;
    db.transaction(() => {
      for (let n = 0; n < 3000; n++) seed('twitch:molti', i.id, 1000 + n, 1); // scaduti, non ancora registrati
      for (let n = 0; n < 120; n++) seed('twitch:molti', i.id, base + n, n + 1);
      seed('twitch:molti', i.id, 0, 1);
    });
    const tables = ['community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_inventory_items', 'audit_log'];
    const snap = () => JSON.stringify(tables.map((t) => db.all(`SELECT * FROM ${t} ORDER BY rowid`)));
    const before = snap();
    const seen: number[] = [];
    const sizes: number[] = [];
    let after: number | undefined;
    do {
      const p = (await get<InventoryLotsResponse>(profileLotsUrl('twitch:molti', i.id, after))).body;
      sizes.push(p.lots.length);
      seen.push(...p.lots.map((l) => l.expiresAt));
      after = p.nextAfter ?? undefined;
    } while (after !== undefined);
    expect(sizes).toEqual([50, 50, 21]);
    expect(seen).toEqual([...Array.from({ length: 120 }, (_, n) => base + n), 0]);
    expect(snap()).toBe(before);
  });
  it('pagina piena esatta: il permanente arriva da solo nella successiva; senza permanente non c’è una pagina vuota', async () => {
    const i = await mk('Bordo');
    const e = Date.now() + DAY;
    seed('twitch:anna', i.id, e, 1);
    seed('twitch:anna', i.id, e + 1, 1);
    expect((await lots('twitch:anna', i.id, '?limit=2')).nextAfter).toBeNull();
    seed('twitch:anna', i.id, 0, 6);
    expect((await lots('twitch:anna', i.id, '?limit=2')).nextAfter).toBe(e + 1);
    expect(await lots('twitch:anna', i.id, `?limit=2&after=${e + 1}`)).toMatchObject({ lots: [{ permanent: true, quantity: 6 }], nextAfter: null });
  });
  it('un cursore nel passato non fa ricomparire i lotti scaduti', async () => {
    const i = await mk('Passato');
    seed('twitch:anna', i.id, 2000, 1);
    expect((await lots('twitch:anna', i.id, '?after=1')).lots).toEqual([]);
  });
  it('la pagina usa la chiave primaria, senza ordinamenti temporanei', () => {
    const plan = srv.sf.ctx.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${INVENTORY_SQL.lotsPage}`, ['twitch:anna', 'x', 1, 51]).map((r) => r.detail).join(' | ');
    expect(plan).toMatch(/SEARCH community_inventory USING .*user=\? AND item_id=\? AND expires_at>\?/);
    expect(plan).not.toMatch(/TEMP B-TREE|SCAN/);
  });
});
