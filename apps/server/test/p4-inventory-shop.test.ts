import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, INVENTORY_LIMITS, type InventoryItemDef, type ShopItem } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { InventoryExpirySweeper } from '../src/modules/community/inventory-expiry.ts';
import { InventoryService, adminContext, automationContext, type PurchaseContext } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { ulid } from '../src/core/ids.ts';
import { CommunityError, CommunityService } from '../src/modules/community/service.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.4 — Integrazione atomica dell'Inventario nello Shop (D-64…D-74). SQLite reale su file
// temporanei, clock controllato, nessuna attesa a tempo. Le richieste «concorrenti» su una connessione
// sincrona sono serializzate dal driver (provano l'atomicità logica); la contesa vera usa due connessioni.

const T = Date.UTC(2026, 11, 19, 12, 0, 0);
const ALL = [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS];
const U = 'twitch:anna';
const adm = adminContext({ actor: 'admin', permissions: ['community:adjust'] });
const auto = automationContext({ actionId: 'act1', runId: 'run1', actingUser: null });

const open: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) {
    try {
      db.close();
    } catch {
      // già chiuso
    }
  }
  for (const d of dirs.splice(0)) cleanup(d);
});

const idef = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });
const shop = (id: string, grants: { itemId: string; quantity: number }[], o: Partial<ShopItem> = {}): ShopItem => ({ id, name: id, description: '', cost: 100, stock: null, perUserLimit: 0, perUserWindow: 'ever', cooldownSec: 0, minLevel: 0, roles: [], fulfil: { kind: 'items', grants }, enabled: true, ...o });

interface Event {
  type: string;
  sourceId?: string;
  data?: Record<string, unknown>;
}

async function mk(o: { file?: string; dir?: string } = {}) {
  const dir = o.dir ?? tempDir('sf-p454-');
  if (!o.dir) dirs.push(dir);
  const file = o.file ?? join(dir, 'db.sqlite');
  const db = new Database(file);
  open.push(db);
  if (!o.file) await migrate(db, ALL, join(dir, 'bk'));
  return wire(db, dir, file);
}

function wire(db: Database, dir: string, file: string, clock = { t: T, step: 0 }) {
  // Con `step` > 0 ogni lettura dell'orologio lo fa avanzare (prova del timestamp unico).
  const now = () => {
    const v = clock.t;
    clock.t += clock.step;
    return v;
  };
  const as = new AutomationStore(db, () => clock.t);
  const cs = new CommunityStore(db);
  const istore = new InventoryStore(db);
  const blocked = new Set<string>();
  const audits: { action: string; target: string | null }[] = [];
  const events: Event[] = [];
  const flags = { publishFails: false, notifyCalls: 0 };
  const inv = new InventoryService(istore, {
    now,
    blocked: (p, l) => blocked.has(`${p}:${l}`),
    knownUser: (u) => cs.profile(u) !== undefined,
    ensureProfile: (u, name, now) => void cs.touch(u, name, now),
    audit: (action, target) => void audits.push({ action, target }),
    redemption: (id) => {
      const r = cs.redemption(id);
      return r ? { id: r.id, itemId: r.itemId, user: r.user, status: r.status, cost: r.cost, ledgerId: r.ledgerId, displayName: r.displayName } : null;
    },
  });
  const svc = new CommunityService(cs, {
    ledger: as.ledger,
    publish: (e) => {
      if (flags.publishFails) throw new Error('bus giù');
      events.push(e as Event);
    },
    blocked: (p, l) => blocked.has(`${p}:${l}`),
    runAction: () => null,
    notify: () => void flags.notifyCalls++,
    audit: (action, target) => void audits.push({ action, target }),
    random: () => 0,
    now,
    inventory: inv,
  });
  const s = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  cs.saveSettings(s);
  return { dir, file, db, clock, as, cs, istore, inv, svc, blocked, audits, events, flags };
}
type W = Awaited<ReturnType<typeof mk>>;

const fund = (w: W, user = U, amount = 1000) => void w.as.ledger.post({ user, displayName: user.split(':')[1]!, delta: amount, kind: 'admin', reason: 'fondi' });
const bal = (w: W, user = U) => w.as.ledger.balance(user);
const qty = (w: W, itemId: string, user = U) => w.inv.availability(user, itemId)?.quantity ?? 0;
const buy = (w: W, item: string, key: string | null = 'k1', user = U) => w.svc.buyInventoryReward({ user, displayName: user.split(':')[1]!, item, idemKey: key });
const count = (db: Database, t: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
const TABLES = ['points_ledger', 'automation_points', 'community_redemptions', 'community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_profiles', 'community_quest_progress', 'community_user_badges', 'audit_log'];
const snap = (db: Database) => JSON.stringify(TABLES.map((t) => (db.get(`SELECT name FROM sqlite_master WHERE name = ?`, [t]) ? db.all(`SELECT * FROM ${t} ORDER BY rowid`) : [])));
const consistent = (w: W) => {
  expect(inventoryVerify(w.db)).toEqual({ ok: true, issues: [], truncated: false });
  expect(w.as.ledger.verify()).toMatchObject({ ok: true });
};
const code = (f: () => unknown): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return e instanceof CommunityError ? e.code : `raw:${(e as Error).message}`;
  }
};
const purchases = (w: W) => w.db.all<{ ref: string; id: string }>("SELECT ref, id FROM community_inventory_ops WHERE kind = 'purchase' ORDER BY created_at, id");

/** Server di prova con il modulo Community abilitato (stesso schema di m4-community). */
async function withCommunity(dir: string) {
  const first = await startServer({ dataDir: dir });
  await first.close();
  const db = new Database(join(dir, 'streamforge.db'));
  db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '')");
  db.close();
  return startServer({ dataDir: dir });
}

/** Mondo con un utente finanziato e due oggetti in catalogo + un premio che li consegna. */
async function base(o: { ttl?: number | null; maxPerUser?: number } = {}) {
  const w = await mk();
  const a = w.istore.createItem(idef('Pozione', { ttlSec: o.ttl ?? null, maxPerUser: o.maxPerUser ?? 0 }));
  const b = w.istore.createItem(idef('Chiave'));
  w.svc.saveShopItem(shop('pack', [{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 1 }]));
  fund(w);
  return { w, a, b };
}

// ------------------------------------------------------------------------------------------
describe('A — configurazione del premio', () => {
  it('valido: 1 oggetto e 5 oggetti; riletto identico', async () => {
    const w = await mk();
    const its = Array.from({ length: 6 }, (_, i) => w.istore.createItem(idef(`O${i}`)));
    w.svc.saveShopItem(shop('uno', [{ itemId: its[0]!.id, quantity: 3 }]));
    w.svc.saveShopItem(shop('cinque', its.slice(0, 5).map((x, i) => ({ itemId: x.id, quantity: i + 1 }))));
    expect(w.cs.item('cinque')?.fulfil.grants).toHaveLength(5);
    expect(w.cs.item('uno')?.fulfil).toEqual({ kind: 'items', grants: [{ itemId: its[0]!.id, quantity: 3 }] });
  });

  it('più di 5, ripetuto, vuoto, quantità non valide: rifiutati (servizio)', async () => {
    const w = await mk();
    const its = Array.from({ length: 6 }, (_, i) => w.istore.createItem(idef(`O${i}`)));
    const bad = (grants: unknown) => code(() => w.svc.saveShopItem({ ...shop('x', []), fulfil: { kind: 'items', grants: grants as never } }));
    expect(bad(its.map((x) => ({ itemId: x.id, quantity: 1 })))).toBe('invalid_input');
    expect(bad([{ itemId: its[0]!.id, quantity: 1 }, { itemId: its[0]!.id, quantity: 2 }])).toBe('invalid_input');
    expect(bad([])).toBe('invalid_input');
    expect(bad(undefined)).toBe('invalid_input');
    for (const q of [0, -1, 1.5, NaN, Infinity, '2', INVENTORY_LIMITS.maxGrant + 1]) expect(bad([{ itemId: its[0]!.id, quantity: q }])).toBe('invalid_input');
    expect(w.cs.item('x')).toBeFalsy();
  });

  it('oggetto inesistente, disattivato o archiviato: il premio abilitato non si salva; il premio disabilitato sì', async () => {
    const w = await mk();
    const off = w.istore.createItem(idef('Spento', { enabled: false }));
    const arch = w.istore.createItem(idef('Vecchio'));
    w.istore.archiveItem(arch.id, T);
    expect(code(() => w.svc.saveShopItem(shop('a', [{ itemId: 'nope', quantity: 1 }])))).toBe('invalid_input');
    expect(code(() => w.svc.saveShopItem(shop('b', [{ itemId: off.id, quantity: 1 }])))).toBe('invalid_input');
    expect(code(() => w.svc.saveShopItem(shop('c', [{ itemId: arch.id, quantity: 1 }])))).toBe('invalid_input');
    expect(() => w.svc.saveShopItem(shop('d', [{ itemId: off.id, quantity: 1 }], { enabled: false }))).not.toThrow();
  });

  it('quantità oltre il tetto per utente dell’oggetto: rifiutata', async () => {
    const w = await mk();
    const it = w.istore.createItem(idef('Gemma', { maxPerUser: 3 }));
    expect(code(() => w.svc.saveShopItem(shop('g', [{ itemId: it.id, quantity: 4 }])))).toBe('invalid_input');
    expect(() => w.svc.saveShopItem(shop('g', [{ itemId: it.id, quantity: 3 }]))).not.toThrow();
  });

  it('grants su premio tradizionale: rifiutato; premi vecchi e tradizionali invariati', async () => {
    const w = await mk();
    const it = w.istore.createItem(idef('P'));
    expect(code(() => w.svc.saveShopItem({ ...shop('t', []), fulfil: { kind: 'manual', grants: [{ itemId: it.id, quantity: 1 }] } }))).toBe('invalid_input');
    for (const f of [{ kind: 'manual' as const }, { kind: 'action' as const, actionId: 'a1' }, { kind: 'sound' as const, soundId: 's1' }]) w.svc.saveShopItem({ ...shop(`old-${f.kind}`, []), fulfil: f });
    expect(w.cs.items().map((i) => i.fulfil)).toEqual(expect.arrayContaining([{ kind: 'manual' }, { kind: 'action', actionId: 'a1' }, { kind: 'sound', soundId: 's1' }]));
    // un premio salvato senza `grants` come JSON storico (0.3.0) si legge ancora
    w.db.run("INSERT INTO community_shop_items (id, def) VALUES ('legacy', ?)", [JSON.stringify({ ...shop('legacy', []), fulfil: { kind: 'manual' } })]);
    expect(w.cs.item('legacy')?.fulfil).toEqual({ kind: 'manual' });
  });

  it('via HTTP (cleanItem): forma, 400 su misto/azione/suono/ripetuti/oltre 5; `items` non diventa `manual`', async () => {
    const dir = tempDir('sf-p454h-');
    dirs.push(dir);
    const srv = await withCommunity(dir);
    try {
      const s = await login(srv.base);
      new InventoryStore(srv.sf.ctx.db).createItem(idef('Pozione'));
      const put = (b: unknown) => call<{ fulfil?: unknown }>(srv.base, s, 'PUT', '/api/v1/community/items/new', b);
      const body = { name: 'Pack', cost: 10, fulfil: { kind: 'items', grants: [] } };
      expect((await put(body)).status).toBe(400);
      expect((await put({ ...body, fulfil: { kind: 'items' } })).status).toBe(400);
      expect((await put({ ...body, fulfil: { kind: 'manual', grants: [{ itemId: 'x', quantity: 1 }] } })).status).toBe(400);
      expect((await put({ ...body, fulfil: { kind: 'items', actionId: 'a', grants: [{ itemId: 'x', quantity: 1 }] } })).status).toBe(400);
      expect((await put({ ...body, fulfil: { kind: 'items', grants: [{ itemId: 'x', quantity: 1 }, { itemId: 'x', quantity: 1 }] } })).status).toBe(400);
      expect((await put({ ...body, fulfil: { kind: 'items', grants: Array.from({ length: 6 }, (_, i) => ({ itemId: `x${i}`, quantity: 1 })) } })).status).toBe(400);
      expect((await put({ ...body, fulfil: { kind: 'items', grants: [{ itemId: 'x', quantity: 1.5 }] } })).status).toBe(400);
      // oggetto inesistente: 400 dal servizio (nessun salvataggio come `manual`)
      expect((await put({ ...body, fulfil: { kind: 'items', grants: [{ itemId: 'inesistente', quantity: 1 }] } })).status).toBe(400);
      expect(count(srv.sf.ctx.db, 'community_shop_items')).toBe(0);
    } finally {
      await srv.close();
    }
  });
});

// ------------------------------------------------------------------------------------------
describe('B — acquisto atomico', () => {
  it('successo: addebito esatto, riscatto `fulfilled`, movimenti `purchase` legati al riscatto, TTL fissato', async () => {
    const { w, a, b } = await base({ ttl: 3600 });
    const r = buy(w, 'pack');
    expect(r).toMatchObject({ ok: true, duplicate: false, redemption: { status: 'fulfilled', cost: 100, actor: 'system', itemId: 'pack' } });
    expect(bal(w)).toBe(900);
    expect(qty(w, a.id)).toBe(2);
    expect(qty(w, b.id)).toBe(1);
    const ops = purchases(w);
    expect(ops).toHaveLength(2);
    expect(ops.every((o) => o.ref === r.redemption.id)).toBe(true);
    expect(w.db.all<{ idem_key: string }>("SELECT idem_key FROM community_inventory_ops WHERE kind = 'purchase' ORDER BY idem_key").map((o) => o.idem_key)).toEqual([`invbuy:${r.redemption.id}:${a.id}`, `invbuy:${r.redemption.id}:${b.id}`].sort());
    expect(r.delivered?.find((d) => d.itemId === a.id)).toMatchObject({ quantity: 2, expiresAt: T + 3_600_000, kind: 'purchase', redemptionId: r.redemption.id });
    expect(r.delivered?.find((d) => d.itemId === b.id)?.expiresAt).toBe(0);
    expect(w.db.get('SELECT 1 FROM community_inventory_ops WHERE kind <> \'purchase\' AND ref IS NOT NULL')).toBeUndefined();
    consistent(w);
  });

  it('scorta e limite per utente: consumati una volta sola; rifiuti senza effetti', async () => {
    const { w } = await base();
    w.svc.saveShopItem({ ...w.cs.item('pack')!, stock: 1, perUserLimit: 1 });
    fund(w, 'twitch:bob');
    expect(buy(w, 'pack').ok).toBe(true);
    expect(code(() => buy(w, 'pack', 'k2'))).toBe('sold_out');
    expect(code(() => buy(w, 'pack', 'k3', 'twitch:bob'))).toBe('sold_out');
    w.svc.saveShopItem({ ...w.cs.item('pack')!, stock: null, perUserLimit: 1 });
    const s2 = snap(w.db);
    expect(code(() => buy(w, 'pack', 'k4'))).toBe('limit');
    expect(snap(w.db)).toBe(s2);
    consistent(w);
  });

  it('saldo insufficiente e utente bloccato: nessun effetto', async () => {
    const { w } = await base();
    const s = snap(w.db);
    expect(code(() => buy(w, 'pack', 'k1', 'twitch:povero'))).toBe('insufficient');
    w.blocked.add('twitch:anna');
    expect(code(() => buy(w, 'pack', 'k2'))).toBe('blocked');
    expect(snap(w.db).includes('povero')).toBe(false);
    expect(count(w.db, 'community_redemptions')).toBe(0);
    expect(count(w.db, 'community_inventory_ops')).toBe(0);
    void s;
    consistent(w);
  });

  it('tetto dell’Inventario: ultimo oggetto fallisce dopo i precedenti → rollback totale', async () => {
    const w = await mk();
    const a = w.istore.createItem(idef('A'));
    const b = w.istore.createItem(idef('B', { maxPerUser: 2 }));
    w.svc.saveShopItem(shop('pk', [{ itemId: a.id, quantity: 1 }, { itemId: b.id, quantity: 2 }]));
    fund(w);
    w.cs.touch(U, 'anna', T);
    ok(w.inv.grant(adm, { idemKey: 'g', user: U, item: b.id, quantity: 1, reason: 'prova' }));
    const s = snap(w.db);
    expect(code(() => buy(w, 'pk'))).toBe('inventory_limit');
    expect(snap(w.db)).toBe(s);
    expect(bal(w)).toBe(1000);
    expect(qty(w, a.id)).toBe(0);
    // stesso tentativo dopo aver fatto spazio: riesce con la stessa chiave
    ok(w.inv.revoke(adm, { idemKey: 'r', user: U, item: b.id, quantity: 1, reason: 'prova' }));
    expect(buy(w, 'pk').redemption.status).toBe('fulfilled');
    expect(qty(w, b.id)).toBe(2);
    consistent(w);
  });

  it('oggetto disattivato/archiviato/inesistente al momento dell’acquisto: rifiutato senza addebito', async () => {
    const { w, a, b } = await base();
    const s = snap(w.db);
    w.istore.updateItem(a.id, idef('Pozione', { enabled: false }));
    expect(code(() => buy(w, 'pack'))).toBe('item_unavailable');
    w.istore.updateItem(a.id, idef('Pozione'));
    w.istore.archiveItem(b.id, T);
    expect(code(() => buy(w, 'pack', 'k2'))).toBe('item_unavailable');
    w.db.run('DELETE FROM community_inventory_items WHERE id = ?', [b.id]);
    expect(code(() => buy(w, 'pack', 'k3'))).toBe('item_unavailable');
    expect(snap(w.db)).toBe(s);
  });

  it('guasti iniettati: dopo il primo oggetto, nel DB, prima del commit → rollback; errore originale preservato', async () => {
    const { w } = await base();
    const s = snap(w.db);
    const orig = w.inv.purchase.bind(w.inv);
    let n = 0;
    w.inv.purchase = (c, g) => {
      if (++n === 2) throw new Error('boom-seconda');
      return orig(c, g);
    };
    expect(code(() => buy(w, 'pack'))).toBe('raw:boom-seconda');
    expect(snap(w.db)).toBe(s);
    w.inv.purchase = orig;
    const rec = w.istore.record.bind(w.istore);
    w.istore.record = (() => {
      throw new Error('disk I/O');
    }) as never;
    expect(code(() => buy(w, 'pack', 'k2'))).toBe('raw:disk I/O');
    w.istore.record = rec;
    expect(snap(w.db)).toBe(s);
    // errore dopo tutte le consegne ma prima del commit
    const svc = w.svc as unknown as { bump: (...a: unknown[]) => void };
    const bump = svc.bump.bind(w.svc);
    svc.bump = () => {
      throw new Error('prima-del-commit');
    };
    expect(code(() => buy(w, 'pack', 'k3'))).toBe('raw:prima-del-commit');
    svc.bump = bump;
    expect(snap(w.db)).toBe(s);
    expect(w.db.health).toMatchObject({ state: 'ok', depth: 0 });
    expect(w.events).toEqual([]);
    expect(buy(w, 'pack', 'k4').ok).toBe(true);
    consistent(w);
  });

  it('ogni `ok:false` dell’Inventario annulla l’acquisto (busy, blocked, conflict, limit, disabled, not_found, invalid)', async () => {
    const { w } = await base();
    const s = snap(w.db);
    const orig = w.inv.purchase.bind(w.inv);
    const table: [string, string][] = [['busy', 'busy'], ['blocked', 'blocked'], ['conflict', 'conflict'], ['limit', 'inventory_limit'], ['disabled', 'item_unavailable'], ['not_found', 'item_unavailable'], ['invalid', 'inventory_error'], ['forbidden', 'inventory_error']];
    for (const [e, expected] of table) {
      let n = 0;
      w.inv.purchase = (c, g) => (++n === 2 ? ({ ok: false, error: e } as never) : orig(c, g));
      expect(code(() => buy(w, 'pack', `k-${e}`))).toBe(expected);
      expect(snap(w.db)).toBe(s);
    }
    w.inv.purchase = orig;
    consistent(w);
  });
});

const ok = <R>(o: { ok: boolean; result?: R; error?: string }): R => {
  if (!o.ok) throw new Error(`atteso ok, ricevuto ${o.error}`);
  return o.result as R;
};

// ------------------------------------------------------------------------------------------
describe('C — idempotenza', () => {
  it('nuovo tentativo immediato: stesso riscatto, stesse consegne, nessun nuovo addebito/movimento/evento', async () => {
    const { w } = await base({ ttl: 600 });
    const first = buy(w, 'pack');
    const s = snap(w.db);
    const events = w.events.length;
    w.clock.t += 5 * 60_000;
    const again = buy(w, 'pack');
    expect(again).toMatchObject({ duplicate: true, redemption: { id: first.redemption.id, cost: 100, status: 'fulfilled' } });
    expect(again.delivered).toEqual(first.delivered);
    expect(snap(w.db).replace(/"updated_at":\d+/g, '')).toBe(s.replace(/"updated_at":\d+/g, ''));
    expect(w.events).toHaveLength(events);
    expect(bal(w)).toBe(900);
    expect(purchases(w)).toHaveLength(2);
  });

  it('dopo riapertura del DB e dopo cambi di prezzo/grants/TTL/nome/archiviazione/consumo/scadenza: replay identico', async () => {
    const { w, a, b } = await base({ ttl: 600 });
    const first = buy(w, 'pack');
    const file = w.file;
    // cambi di configurazione e di stato degli oggetti
    w.svc.saveShopItem({ ...w.cs.item('pack')!, cost: 999, fulfil: { kind: 'items', grants: [{ itemId: a.id, quantity: 7 }] } });
    w.istore.updateItem(a.id, idef('Rinominata', { ttlSec: 5, enabled: false }));
    ok(w.inv.use(auto, { idemKey: 'u', user: U, item: b.id, quantity: 1, reason: 'prova' }));
    w.clock.t += 10_000_000;
    w.inv.expireBlock();
    w.db.close();
    const db2 = new Database(file);
    open.push(db2);
    const w2 = wire(db2, w.dir, file, w.clock);
    const again = w2.svc.buyInventoryReward({ user: U, displayName: 'anna', item: 'pack', idemKey: 'k1' });
    expect(again.duplicate).toBe(true);
    expect(again.redemption).toMatchObject({ id: first.redemption.id, cost: 100 });
    expect(again.delivered?.map((d) => [d.itemId, d.quantity, d.expiresAt])).toEqual(first.delivered?.map((d) => [d.itemId, d.quantity, d.expiresAt]));
    expect(bal(w2)).toBe(900);
    // premio eliminato o disattivato: il replay non lo richiede (la ricerca per premio avviene prima: 404)
    expect(purchases(w2)).toHaveLength(2);
  });

  it('stessa chiave con altro utente o altro premio: rifiutata, senza rivelare l’esito altrui', async () => {
    const { w, a } = await base();
    const first = buy(w, 'pack');
    w.svc.saveShopItem(shop('altro', [{ itemId: a.id, quantity: 1 }]));
    fund(w, 'twitch:bob');
    const s = snap(w.db);
    let e: unknown;
    try {
      buy(w, 'pack', 'k1', 'twitch:bob');
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(CommunityError);
    expect((e as CommunityError).status).toBe(409);
    expect(JSON.stringify((e as CommunityError).message)).not.toContain(first.redemption.id);
    expect(code(() => buy(w, 'altro', 'k1'))).toBe('conflict');
    expect(snap(w.db)).toBe(s);
  });

  it('utente bloccato: il controllo precede il replay', async () => {
    const { w } = await base();
    buy(w, 'pack');
    w.blocked.add('twitch:anna');
    expect(code(() => buy(w, 'pack'))).toBe('blocked');
  });
});

// ------------------------------------------------------------------------------------------
describe('D — rimborsi ed evasione', () => {
  it('rimborso di un riscatto con oggetti: `items_delivered`, nessun effetto; resta vietato dopo consumo/scadenza/revoca/modifica/cambio tipo/eliminazione', async () => {
    const { w, a, b } = await base({ ttl: 600 });
    const r = buy(w, 'pack').redemption;
    const s = snap(w.db);
    expect(code(() => w.svc.refund(r.id, 'admin'))).toBe('items_delivered');
    expect(snap(w.db)).toBe(s);
    ok(w.inv.use(auto, { idemKey: 'u1', user: U, item: b.id, quantity: 1, reason: 'prova' }));
    expect(code(() => w.svc.refund(r.id, 'admin'))).toBe('items_delivered');
    ok(w.inv.revoke(adm, { idemKey: 'rv', user: U, item: a.id, quantity: 1, reason: 'prova' }));
    w.clock.t += 10_000_000;
    w.inv.expireBlock();
    expect(code(() => w.svc.refund(r.id, 'admin'))).toBe('items_delivered');
    w.svc.saveShopItem({ ...w.cs.item('pack')!, fulfil: { kind: 'manual' } });
    expect(code(() => w.svc.refund(r.id, 'admin'))).toBe('items_delivered');
    w.cs.deleteItem('pack');
    expect(code(() => w.svc.refund(r.id, 'admin'))).toBe('items_delivered');
    expect(bal(w)).toBe(900);
    expect(w.cs.redemption(r.id)?.status).toBe('fulfilled');
    consistent(w);
  });

  it('trasferimento degli oggetti: rimborso comunque vietato', async () => {
    const w = await mk();
    const t = w.istore.createItem(idef('Dono', { transferable: true }));
    w.svc.saveShopItem(shop('dono', [{ itemId: t.id, quantity: 2 }]));
    fund(w);
    w.cs.touch('twitch:bob', 'bob', T);
    const r = buy(w, 'dono').redemption;
    ok(w.inv.transfer(auto, { idemKey: 't', from: U, to: 'twitch:bob', item: t.id, quantity: 2 }));
    expect(code(() => w.svc.refund(r.id, 'admin'))).toBe('items_delivered');
  });

  it('un’operazione amministrativa con `ref` = id del riscatto non conta come consegna', async () => {
    const w = await mk();
    w.svc.saveShopItem({ ...shop('man', []), fulfil: { kind: 'manual' } });
    fund(w);
    const r = w.svc.buy({ user: U, displayName: 'anna', item: 'man', idemKey: 'm1' }).redemption;
    const it = w.istore.createItem(idef('X'));
    ok(w.inv.grant(adm, { idemKey: 'adm', user: U, item: it.id, quantity: 1, reason: 'prova' }));
    w.db.run("UPDATE community_inventory_ops SET ref = ? WHERE idem_key = 'adm'", [r.id]);
    expect(w.svc.refund(r.id, 'admin').status).toBe('refunded');
  });

  it('nessuna seconda consegna: evasione manuale, riprova automatica e `fulfilAutomatic` non agiscono', async () => {
    const { w } = await base();
    const r = buy(w, 'pack').redemption;
    expect(code(() => w.svc.fulfil(r.id, 'admin'))).toBe('items_delivered');
    const ops = purchases(w).length;
    const fa = w.svc as unknown as { fulfilAutomatic: () => void };
    let called = 0;
    const orig = fa.fulfilAutomatic.bind(w.svc);
    fa.fulfilAutomatic = () => void called++;
    buy(w, 'pack');
    buy(w, 'pack', 'k9');
    fa.fulfilAutomatic = orig;
    expect(called).toBe(0);
    expect(purchases(w).length).toBe(ops + 2);
  });

  it('premi tradizionali: rimborsabili come prima (punti restituiti, una sola volta)', async () => {
    const w = await mk();
    w.svc.saveShopItem({ ...shop('man', []), fulfil: { kind: 'manual' } });
    fund(w);
    const r = w.svc.buy({ user: U, displayName: 'anna', item: 'man', idemKey: 'm1' }).redemption;
    expect(bal(w)).toBe(900);
    expect(w.svc.refund(r.id, 'admin').status).toBe('refunded');
    expect(bal(w)).toBe(1000);
    expect(code(() => w.svc.refund(r.id, 'admin'))).toBe('conflict');
    expect(w.svc.fulfil).toBeTypeOf('function');
  });
});

// ------------------------------------------------------------------------------------------
describe('E — busy e drain', { timeout: 60_000 }, () => {
  function seedLots(w: W, user: string, itemId: string, n: number) {
    w.db.transaction(() => {
      w.db.run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES ('seed', 'seed', ?, 'grant', 'seed', '{}', ?)", ['0'.repeat(64), T]);
      for (let i = 0; i < n; i++) {
        w.db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 1)', [user, itemId, T + 1000 + i]);
        w.db.run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seed', ?, ?, 'x', ?, 1, 1, ?)", [user, itemId, T + 1000 + i, T]);
      }
    });
  }

  it('oltre 20.000 lotti scaduti sulla coppia: busy, nessun effetto parziale; drain dopo la transazione; retry con la stessa chiave riesce; replay senza doppio addebito', async () => {
    const { w, a, b } = await base();
    const sweeper = new InventoryExpirySweeper(w.inv, {});
    await sweeper.start();
    w.cs.touch(U, 'anna', T);
    seedLots(w, U, b.id, 20_001);
    w.clock.t += 10_000_000;
    const s = snap(w.db);
    // `a` (primo oggetto) è consegnabile, il secondo (`b`) è occupato: la consegna precedente va annullata
    expect(code(() => buy(w, 'pack'))).toBe('busy');
    expect(snap(w.db)).toBe(s);
    expect(bal(w)).toBe(1000);
    expect(qty(w, a.id)).toBe(0);
    expect(sweeper.drainStatus().accepted).toBe(1);
    // nessun nuovo tentativo automatico dell'acquisto: nessun riscatto creato
    await new Promise<void>((r) => setImmediate(r));
    await sweeper.whenIdle();
    expect(count(w.db, 'community_redemptions')).toBe(0);
    const r = buy(w, 'pack');
    expect(r.redemption.status).toBe('fulfilled');
    expect(bal(w)).toBe(900);
    const again = buy(w, 'pack');
    expect(again.duplicate).toBe(true);
    expect(bal(w)).toBe(900);
    expect(purchases(w)).toHaveLength(2);
    consistent(w);
  });
});

// ------------------------------------------------------------------------------------------
describe('F — concorrenza', () => {
  const par = <T2>(fns: (() => T2)[]) => Promise.allSettled(fns.map((f) => Promise.resolve().then(f)));

  it('stessa chiave «concorrente» (una connessione sincrona, serializzata): un solo acquisto', async () => {
    const { w } = await base();
    const out = await par(Array.from({ length: 10 }, () => () => buy(w, 'pack')));
    expect(out.every((o) => o.status === 'fulfilled')).toBe(true);
    expect(count(w.db, 'community_redemptions')).toBe(1);
    expect(bal(w)).toBe(900);
    expect(purchases(w)).toHaveLength(2);
    consistent(w);
  });

  it('chiavi diverse: scorta, saldo e tetto dell’Inventario rispettati; nessun saldo negativo, nessuna consegna parziale', async () => {
    const w = await mk();
    const a = w.istore.createItem(idef('Raro', { maxPerUser: 5 }));
    w.svc.saveShopItem(shop('raro', [{ itemId: a.id, quantity: 2 }], { cost: 300, stock: 4 }));
    fund(w, U, 1000);
    const out = await par(Array.from({ length: 8 }, (_, i) => () => buy(w, 'raro', `c${i}`)));
    const done = out.filter((o) => o.status === 'fulfilled').length;
    expect(done).toBe(2); // saldo 1000 / 300 = 3, ma il tetto è 5 con 2 per acquisto → 2
    expect(qty(w, a.id)).toBe(4);
    expect(bal(w)).toBe(400);
    const codes = out.filter((o) => o.status === 'rejected').map((o) => ((o as PromiseRejectedResult).reason as CommunityError).code);
    expect(codes.every((c) => ['inventory_limit', 'sold_out'].includes(c))).toBe(true);
    consistent(w);
  });

  it('contesa reale tra due connessioni: il lock di scrittura respinge la seconda, senza effetti parziali', async () => {
    const { w } = await base();
    const dbB = new Database(w.file);
    open.push(dbB);
    dbB.exec('PRAGMA busy_timeout = 0');
    const b = wire(dbB, w.dir, w.file, w.clock);
    const s = snap(w.db);
    w.db.transaction(() => {
      expect(() => b.svc.buyInventoryReward({ user: U, displayName: 'anna', item: 'pack', idemKey: 'kb' })).toThrow(/locked|busy/i);
      expect(dbB.health).toMatchObject({ state: 'ok', depth: 0 });
    });
    void s;
    expect(count(w.db, 'community_redemptions')).toBe(0);
    expect(buy(b, 'pack', 'kb').redemption.status).toBe('fulfilled');
    expect(buy(w, 'pack', 'kb').duplicate).toBe(true);
    expect(bal(w)).toBe(900);
    consistent(w);
  });
});

// ------------------------------------------------------------------------------------------
describe('G — eventi', () => {
  it('evento dopo il commit, id stabile; nessuno per acquisti annullati né per il replay', async () => {
    const { w } = await base();
    const orig = w.inv.purchase.bind(w.inv);
    let n = 0;
    w.inv.purchase = (c, g) => (++n === 2 ? ({ ok: false, error: 'busy' } as never) : orig(c, g));
    expect(code(() => buy(w, 'pack'))).toBe('busy');
    expect(w.events).toEqual([]);
    w.inv.purchase = orig;
    const r = buy(w, 'pack');
    const ev = w.events.filter((e) => e.type === 'community_redemption');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.sourceId).toBe(`red:${r.redemption.id}`);
    buy(w, 'pack');
    expect(w.events.filter((e) => e.type === 'community_redemption')).toHaveLength(1);
  });

  it('pubblicazione che fallisce dopo il commit: l’acquisto resta valido, nessun errore, nessun rimborso', async () => {
    const { w } = await base();
    w.flags.publishFails = true;
    const r = buy(w, 'pack');
    expect(r.redemption.status).toBe('fulfilled');
    expect(bal(w)).toBe(900);
    expect(w.audits.some((a) => a.action === 'community.event_publish_failed')).toBe(true);
    expect(w.db.health).toMatchObject({ state: 'ok', depth: 0 });
    expect(buy(w, 'pack').duplicate).toBe(true);
    consistent(w);
  });
});

// ------------------------------------------------------------------------------------------
describe('H — confini di accesso e catalogo', () => {
  it('`buy()` pubblico rifiuta i premi `items` senza addebito; nessun flag lo sblocca', async () => {
    const { w } = await base();
    const s = snap(w.db);
    expect(code(() => w.svc.buy({ user: U, displayName: 'anna', item: 'pack', idemKey: 'k' }))).toBe('confirmation_required');
    expect(code(() => w.svc.buy({ user: U, displayName: 'anna', item: 'pack', idemKey: 'k', confirmed: true, allowItems: true } as never))).toBe('confirmation_required');
    expect(code(() => w.svc.buy({ user: U, displayName: 'anna', item: 'pack', input: 'confirm=true' }))).toBe('confirmation_required');
    expect(snap(w.db)).toBe(s);
  });

  it('sotto-azione `community.buy` (usata anche da `!buy`), riscatto/rimborso HTTP: nessun acquisto di oggetti, nessun addebito', async () => {
    const dir = tempDir('sf-p454s-');
    dirs.push(dir);
    const srv = await withCommunity(dir);
    try {
      const s = await login(srv.base);
      const db = srv.sf.ctx.db;
      const it = new InventoryStore(db).createItem(idef('Pozione'));
      const put = await call<{ id: string }>(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Pack', cost: 10, fulfil: { kind: 'items', grants: [{ itemId: it.id, quantity: 1 }] } });
      expect(put.status).toBe(200);
      expect((await call<{ fulfil: unknown }>(srv.base, s, 'GET', '/api/v1/community/items')).body).toEqual(expect.anything());
      expect(db.get<{ def: string }>('SELECT def FROM community_shop_items')!.def).toContain('"kind":"items"');
      expect((await call(srv.base, s, 'POST', '/api/v1/automation/points', { user: 'twitch:zed', delta: 100, reason: 'saldo di prova' })).status).toBe(200);
      const a = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { name: 'buy items', queueId: 'default', maxAttempts: 1, subActions: [{ id: 'n1', type: 'community.buy', enabled: true, params: { user: 'zed', item: 'Pack' } }] });
      expect(a.status).toBe(201);
      expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, { args: {} })).status).toBe(202);
      await waitUntil(() => db.all("SELECT 1 FROM automation_runs WHERE action_id = ? AND status NOT IN ('queued','running')", [a.body.id]).length === 1, 10_000);
      const args = JSON.parse(db.get<{ args: string }>('SELECT args FROM automation_runs WHERE action_id = ?', [a.body.id])!.args) as Record<string, unknown>;
      expect(args.buyOk).toBe(false);
      expect(String(args.buyError)).toMatch(/conferma/i);
      expect(count(db, 'community_redemptions')).toBe(0);
      expect(count(db, 'community_inventory_ops')).toBe(0);
      expect(db.get<{ points: number }>("SELECT points FROM automation_points WHERE user = 'twitch:zed'")?.points).toBe(100);
      // nessuna rotta HTTP di acquisto
      const r = await srv.sf.app.inject({ method: 'POST', url: '/api/v1/community/items/Pack/buy', headers: { cookie: s.cookie, 'x-csrf-token': s.csrf }, payload: {} });
      expect(r.statusCode).toBe(404);
    } finally {
      await srv.close();
    }
  });

  it('nessun file di produzione cita `buyInventoryReward` o `beginPurchase` oltre a service.ts e inventory-service.ts', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && /buyInventoryReward|beginPurchase/.test(readFileSync(p, 'utf8'))) hits.push(p.slice(root.length + 1));
      }
    };
    walk(root);
    expect(hits.sort()).toEqual(['modules/community/inventory-service.ts', 'modules/community/service.ts']);
  });

  it('archiviazione di un oggetto citato da un premio: rifiutata (`referenced`), anche con premio disabilitato; consentita senza riferimenti', async () => {
    const { w, a } = await base();
    expect(w.inv.archiveItem(adm, a.id)).toEqual({ ok: false, error: 'referenced' });
    w.svc.saveShopItem({ ...w.cs.item('pack')!, enabled: false });
    expect(w.inv.archiveItem(adm, a.id)).toEqual({ ok: false, error: 'referenced' });
    expect(w.inv.archiveItem(auto as never, a.id)).toEqual({ ok: false, error: 'forbidden' });
    expect(w.istore.item(a.id)?.archivedAt).toBeNull();
    w.cs.deleteItem('pack');
    expect(w.inv.archiveItem(adm, a.id)).toMatchObject({ ok: true });
    expect(w.istore.item(a.id)?.archivedAt).not.toBeNull();
    expect(w.inv.archiveItem(adm, 'nope')).toEqual({ ok: false, error: 'not_found' });
  });

  it('oggetto disattivato dopo un acquisto: la cronologia dei riscatti resta leggibile', async () => {
    const { w, a } = await base();
    const r = buy(w, 'pack').redemption;
    w.istore.updateItem(a.id, idef('Pozione', { enabled: false }));
    expect(w.cs.redemption(r.id)?.status).toBe('fulfilled');
    expect(w.inv.deliveredFor(r.id)).toHaveLength(2);
  });
});

// ------------------------------------------------------------------------------------------
// Step 4.5.4b — contratto interno di `purchase()`: offerta esatta, ciclo di vita, addebito, un solo `now`.

const NO = { ok: false, error: 'forbidden' } as const;
const ROLLBACK = new Error('rollback-di-prova');

/** Esegue `f` in una transazione che si annulla sempre: nessun effetto resta. Ritorna ciò che `f` ha restituito. */
function rolledBack<R>(w: W, f: () => R): R {
  let out!: R;
  try {
    w.db.transaction(() => {
      out = f();
      throw ROLLBACK;
    });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  return out;
}

/** Acquisto «a mano» dentro la transazione corrente, con le stesse primitive dello Shop. */
function manualPurchase(w: W, o: { cost?: number; grants?: { itemId: string; quantity: number }[]; user?: string; debitUser?: string; debitDelta?: number; debitRef?: string; shopItemId?: string; status?: 'fulfilled' | 'pending'; skipDebit?: boolean } = {}) {
  const user = o.user ?? U;
  const cost = o.cost ?? 100;
  const grants = o.grants ?? [];
  const now = w.clock.t;
  const id = ulid(now);
  const shopItemId = o.shopItemId ?? 'pack';
  let ledgerId: string | null = null;
  if (cost > 0 && !o.skipDebit) {
    const d = w.as.ledger.post({ user: o.debitUser ?? user, displayName: 'x', delta: o.debitDelta ?? -cost, kind: 'spend', idemKey: `buy:${id}`, ref: o.debitRef ?? shopItemId, reason: 'Shop: prova' });
    ledgerId = (d as { entry?: { id: string } }).entry?.id ?? null;
  }
  const ctx = w.inv.beginPurchase({ redemptionId: id, shopItemId, user, price: cost, now, grants });
  const red = { id, itemId: shopItemId, itemName: shopItemId, user, displayName: 'x', cost, status: o.status ?? 'fulfilled', input: '', note: '', ledgerId, createdAt: now, updatedAt: now, actor: 'system' };
  w.cs.insertRedemption(red as never, null);
  return { ctx, id, red };
}

describe('I — contratto interno di purchase() (4.5.4b)', () => {
  it('contesto costruito a mano, admin o automation: rifiutato; nessun contesto fuori da una transazione', async () => {
    const { w, a } = await base();
    const g = { itemId: a.id, quantity: 2 };
    expect(w.inv.purchase(adm as never, g)).toEqual(NO);
    expect(w.inv.purchase(auto as never, g)).toEqual(NO);
    expect(w.inv.purchase({ kind: 'shop', redemptionId: 'x', shopItemId: 'pack', user: U, price: 1, now: T, grants: [g] } as never, g)).toEqual(NO);
    expect(w.inv.beginPurchase({ redemptionId: 'nuovo', shopItemId: 'pack', user: U, price: 100, now: T, grants: [g] })).toBeNull();
    expect(count(w.db, 'community_inventory_ops')).toBe(0);
  });

  it('parametri non validi di beginPurchase: nessun contesto', async () => {
    const { w, a } = await base();
    const mkc = (o: Record<string, unknown>) => w.db.transaction(() => w.inv.beginPurchase({ redemptionId: ulid(T), shopItemId: 'pack', user: U, price: 100, now: T, grants: [{ itemId: a.id, quantity: 1 }], ...o } as never));
    expect(mkc({ user: 'senza-piattaforma' })).toBeNull();
    expect(mkc({ price: -1 })).toBeNull();
    expect(mkc({ price: 1.5 })).toBeNull();
    expect(mkc({ now: 0 })).toBeNull();
    expect(mkc({ grants: [] })).toBeNull();
    expect(mkc({ grants: [{ itemId: a.id, quantity: 1 }, { itemId: a.id, quantity: 1 }] })).toBeNull();
    expect(mkc({ grants: Array.from({ length: 6 }, (_, i) => ({ itemId: `i${i}`, quantity: 1 })) })).toBeNull();
    expect(mkc({ grants: [{ itemId: a.id, quantity: 0 }] })).toBeNull();
    const ok1 = w.db.transaction(() => {
      const c = w.inv.beginPurchase({ redemptionId: ulid(T), shopItemId: 'pack', user: U, price: 100, now: T, grants: [{ itemId: a.id, quantity: 1 }] });
      expect(w.inv.beginPurchase({ redemptionId: ulid(T + 1), shopItemId: 'pack', user: U, price: 100, now: T, grants: [{ itemId: a.id, quantity: 1 }] })).toBeNull(); // un solo acquisto aperto
      w.inv.endPurchase(c!);
      return c;
    });
    expect(ok1).not.toBeNull();
  });

  it('offerta esatta: oggetto estraneo, quantità maggiore o minore rifiutati; ogni coppia una sola volta; copia dei grants indipendente', async () => {
    const { w, a, b } = await base();
    const c3 = w.istore.createItem(idef('Terzo'));
    const grants = [{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 1 }];
    const s = snap(w.db);
    rolledBack(w, () => {
      const { ctx } = manualPurchase(w, { grants });
      grants[0]!.quantity = 9; // mutazione dei grants originali dopo la creazione del contesto
      grants.push({ itemId: c3.id, quantity: 1 });
      expect(Object.isFrozen(ctx!.grants) && Object.isFrozen(ctx!.grants[0])).toBe(true);
      expect(ctx!.grants).toEqual([{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 1 }]);
      expect(w.inv.purchase(ctx!, { itemId: c3.id, quantity: 1 })).toEqual(NO); // estraneo
      expect(w.inv.purchase(ctx!, { itemId: a.id, quantity: 3 })).toEqual(NO); // maggiore
      expect(w.inv.purchase(ctx!, { itemId: a.id, quantity: 1 })).toEqual(NO); // minore (nessuna suddivisione)
      expect(w.inv.purchase(ctx!, { itemId: a.id, quantity: 9 })).toEqual(NO); // il valore mutato non autorizza
      expect(w.inv.purchase(ctx!, { itemId: a.id, quantity: 2 })).toMatchObject({ ok: true, duplicate: false });
      expect(w.inv.purchase(ctx!, { itemId: a.id, quantity: 2 })).toEqual(NO); // una sola volta
      expect(w.inv.purchase(ctx!, { itemId: b.id, quantity: 1 })).toMatchObject({ ok: true });
      w.inv.endPurchase(ctx!);
    });
    expect(snap(w.db)).toBe(s);
  });

  it('riscatto tradizionale già evaso o riscatto items già committato: nessun nuovo contesto, nessuna consegna', async () => {
    const { w, a } = await base();
    w.svc.saveShopItem({ ...shop('man', []), fulfil: { kind: 'manual' } });
    const man = w.svc.buy({ user: U, displayName: 'anna', item: 'man', idemKey: 'm1' }).redemption;
    w.db.run("UPDATE community_redemptions SET status = 'fulfilled' WHERE id = ?", [man.id]);
    const done = buy(w, 'pack').redemption;
    const ops = count(w.db, 'community_inventory_ops');
    const s = snap(w.db);
    for (const id of [man.id, done.id]) {
      w.db.transaction(() => {
        expect(w.inv.beginPurchase({ redemptionId: id, shopItemId: id === man.id ? 'man' : 'pack', user: U, price: 100, now: T, grants: [{ itemId: a.id, quantity: 2 }] })).toBeNull();
      });
    }
    expect(count(w.db, 'community_inventory_ops')).toBe(ops);
    expect(snap(w.db)).toBe(s);
    // replay dell'acquisto: nessuna chiamata a purchase()
    let calls = 0;
    const orig = w.inv.purchase.bind(w.inv);
    w.inv.purchase = (...x) => (calls++, orig(...x));
    expect(buy(w, 'pack').duplicate).toBe(true);
    expect(calls).toBe(0);
  });

  it('ciclo di vita: contesto inutilizzabile dopo commit, rollback ed errore; anche in una nuova transazione; nessun residuo', async () => {
    const { w, a } = await base();
    const seen: PurchaseContext[] = [];
    const begin = w.inv.beginPurchase.bind(w.inv);
    w.inv.beginPurchase = (spec) => {
      const c = begin(spec);
      if (c) seen.push(c);
      return c;
    };
    const g = { itemId: a.id, quantity: 2 };
    buy(w, 'pack', 'k-commit'); // commit
    const orig = w.inv.purchase.bind(w.inv);
    w.inv.purchase = () => ({ ok: false, error: 'busy' }) as never;
    expect(code(() => buy(w, 'pack', 'k-rollback'))).toBe('busy'); // rollback
    w.inv.purchase = () => {
      throw new Error('boom');
    };
    expect(code(() => buy(w, 'pack', 'k-errore'))).toBe('raw:boom'); // errore
    w.inv.purchase = orig;
    expect(seen).toHaveLength(3);
    for (const c of seen) {
      expect(w.inv.purchase(c, g)).toEqual(NO);
      w.db.transaction(() => expect(w.inv.purchase(c, g)).toEqual(NO));
      w.db.transaction(() => expect(w.inv.purchase(c, { itemId: c.grants[1]!.itemId, quantity: c.grants[1]!.quantity })).toEqual(NO));
    }
    // un riscatto reale e già committato non si completa con un vecchio contesto
    expect(w.inv.deliveredFor(seen[0]!.redemptionId)).toHaveLength(2);
    expect(count(w.db, 'community_inventory_ops')).toBe(2);
    // nessun contesto operativo residuo: l'acquisto successivo riesce
    expect(buy(w, 'pack', 'k-dopo').redemption.status).toBe('fulfilled');
    expect(count(w.db, 'community_inventory_ops')).toBe(4);
    consistent(w);
  });

  it('contesto chiuso con consegne ancora autorizzate, nella stessa transazione e con il riscatto presente: rifiutato', async () => {
    const { w, a, b } = await base();
    const grants = [{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 1 }];
    rolledBack(w, () => {
      const { ctx } = manualPurchase(w, { grants });
      expect(w.inv.purchase(ctx!, grants[0]!)).toMatchObject({ ok: true });
      w.inv.endPurchase(ctx!);
      // il riscatto esiste, l'offerta non è esaurita, il contesto è coniato: solo la chiusura lo ferma
      expect(w.inv.purchase(ctx!, grants[1]!)).toEqual(NO);
      expect(w.inv.deliveredFor(ctx!.redemptionId)).toHaveLength(1);
    });
  });

  it('cinque oggetti: riuscito; fallimento dell’ultima consegna: rollback completo', async () => {
    const w = await mk();
    const its = Array.from({ length: 5 }, (_, i) => w.istore.createItem(idef(`O${i}`, i === 4 ? { maxPerUser: 1 } : {})));
    w.svc.saveShopItem(shop('cinque', its.map((x) => ({ itemId: x.id, quantity: 1 }))));
    fund(w);
    w.cs.touch(U, 'anna', T);
    ok(w.inv.grant(adm, { idemKey: 'g', user: U, item: its[4]!.id, quantity: 1, reason: 'prova' }));
    const s = snap(w.db);
    expect(code(() => buy(w, 'cinque'))).toBe('inventory_limit');
    expect(snap(w.db)).toBe(s);
    ok(w.inv.revoke(adm, { idemKey: 'r', user: U, item: its[4]!.id, quantity: 1, reason: 'prova' }));
    const r = buy(w, 'cinque');
    expect(r.delivered).toHaveLength(5);
    consistent(w);
  });

  it('addebito: assente, importo incoerente, di un altro utente o riferimento diverso → rifiutato senza effetti; premio gratuito riuscito', async () => {
    const { w, a } = await base();
    w.as.ledger.post({ user: 'twitch:bob', displayName: 'bob', delta: 1000, kind: 'admin', reason: 'fondi' });
    w.cs.touch('twitch:bob', 'bob', T);
    const g = [{ itemId: a.id, quantity: 2 }];
    const s = snap(w.db);
    const cases: [string, Parameters<typeof manualPurchase>[1]][] = [
      ['senza addebito', { skipDebit: true }],
      ['importo incoerente', { debitDelta: -50 }],
      ['importo di segno opposto', { debitDelta: 100 }],
      ['altro utente', { debitUser: 'twitch:bob' }],
      ['altro premio', { debitRef: 'altro' }],
    ];
    for (const [name, o] of cases) {
      const res = rolledBack(w, () => {
        const { ctx } = manualPurchase(w, { grants: g, ...o });
        const r = w.inv.purchase(ctx!, g[0]!);
        w.inv.endPurchase(ctx!);
        return r;
      });
      expect([name, res]).toEqual([name, NO]);
    }
    expect(snap(w.db)).toBe(s);
    // coerente: riesce
    const good = rolledBack(w, () => {
      const { ctx } = manualPurchase(w, { grants: g });
      const r = w.inv.purchase(ctx!, g[0]!);
      w.inv.endPurchase(ctx!);
      return r;
    });
    expect(good.ok).toBe(true);
    // gratuito: nessun addebito richiesto; con un addebito presente per un prezzo 0 si rifiuta
    const free = rolledBack(w, () => {
      const { ctx } = manualPurchase(w, { cost: 0, grants: g });
      const r = w.inv.purchase(ctx!, g[0]!);
      w.inv.endPurchase(ctx!);
      return r;
    });
    expect(free.ok).toBe(true);
    w.svc.saveShopItem(shop('gratis', g, { cost: 0 }));
    const fr = buy(w, 'gratis', 'kf').redemption;
    expect(fr).toMatchObject({ status: 'fulfilled', cost: 0, ledgerId: null });
    expect(bal(w)).toBe(1000);
    consistent(w);
  });

  it('riscatto con stato, utente, premio, prezzo o timestamp diversi da quelli del contesto: rifiutato', async () => {
    const { w, a } = await base();
    const g = [{ itemId: a.id, quantity: 2 }];
    const attempt = (mut: (id: string) => void) =>
      rolledBack(w, () => {
        const { ctx, id } = manualPurchase(w, { grants: g });
        mut(id);
        const r = w.inv.purchase(ctx!, g[0]!);
        w.inv.endPurchase(ctx!);
        return r;
      });
    expect(attempt((id) => w.db.run("UPDATE community_redemptions SET status = 'pending' WHERE id = ?", [id]))).toEqual(NO);
    expect(attempt((id) => w.db.run("UPDATE community_redemptions SET user = 'twitch:bob' WHERE id = ?", [id]))).toEqual(NO);
    expect(attempt((id) => w.db.run("UPDATE community_redemptions SET item_id = 'altro' WHERE id = ?", [id]))).toEqual(NO);
    expect(attempt((id) => w.db.run('UPDATE community_redemptions SET cost = 99 WHERE id = ?', [id]))).toEqual(NO);
    expect(attempt((id) => w.db.run('UPDATE community_redemptions SET created_at = created_at + 1 WHERE id = ?', [id]))).toEqual(NO);
    expect(attempt(() => undefined)).toMatchObject({ ok: true });
  });
});

describe('J — un solo `now` per acquisto, transazioni esterne, chat reale (4.5.4b)', () => {
  it('orologio che avanza a ogni lettura: stesso timestamp per riscatto, operazioni, movimenti e scadenze; replay immutato', async () => {
    const w = await mk();
    w.clock.step = 1;
    const perm = w.istore.createItem(idef('Perm'));
    const t1 = w.istore.createItem(idef('T1', { ttlSec: 600 }));
    const t2 = w.istore.createItem(idef('T2', { ttlSec: 600 }));
    w.svc.saveShopItem(shop('pk', [{ itemId: perm.id, quantity: 1 }, { itemId: t1.id, quantity: 1 }, { itemId: t2.id, quantity: 3 }]));
    fund(w);
    const r = buy(w, 'pk', 'kt');
    const at = r.redemption.createdAt;
    expect(r.delivered).toHaveLength(3);
    expect(new Set(r.delivered!.map((d) => d.createdAt))).toEqual(new Set([at]));
    expect(r.delivered!.map((d) => [d.itemId, d.expiresAt]).sort()).toEqual([[perm.id, 0], [t1.id, at + 600_000], [t2.id, at + 600_000]].sort());
    expect(w.db.all<{ created_at: number; expires_at: number; item_id: string }>("SELECT created_at, expires_at, item_id FROM community_inventory_moves WHERE op_id IN (SELECT id FROM community_inventory_ops WHERE kind = 'purchase')").every((m) => m.created_at === at && (m.item_id === perm.id ? m.expires_at === 0 : m.expires_at === at + 600_000))).toBe(true);
    expect(w.db.all<{ created_at: number }>("SELECT created_at FROM community_inventory_ops WHERE kind = 'purchase'").every((o) => o.created_at === at)).toBe(true);
    // replay dopo cambio di TTL e avanzamento dell'orologio
    w.istore.updateItem(t1.id, idef('T1', { ttlSec: 5 }));
    w.clock.t += 3_600_000;
    const s = snap(w.db);
    const again = buy(w, 'pk', 'kt');
    expect(again.duplicate).toBe(true);
    expect(again.delivered).toEqual(r.delivered);
    expect(snap(w.db)).toBe(s);
    expect(count(w.db, 'community_inventory_ops')).toBe(3);
    consistent(w);
  });

  it('buyInventoryReward() dentro una transazione SQLite esterna: rifiutato prima di ogni effetto, nessun evento', async () => {
    const { w } = await base();
    const s = snap(w.db);
    let c: string | null = null;
    try {
      w.db.transaction(() => void buy(w, 'pack'));
    } catch (e) {
      c = (e as CommunityError).code;
    }
    expect(c).toBe('external_transaction');
    expect(snap(w.db)).toBe(s);
    expect(w.events).toEqual([]);
    expect(buy(w, 'pack').redemption.status).toBe('fulfilled');
    expect(w.events.filter((e) => e.type === 'community_redemption')).toHaveLength(1);
  });

  it('comando chat reale `!buy`: premio items rifiutato senza effetti, premio tradizionale acquistabile', async () => {
    const dir = tempDir('sf-p454c-');
    dirs.push(dir);
    const srv = await withCommunity(dir);
    try {
      const s = await login(srv.base);
      const db = srv.sf.ctx.db;
      expect((await call(srv.base, s, 'POST', '/api/v1/community/commands/install')).status).toBe(200);
      const cmds = (await call<{ id: string; aliases: string[] }[]>(srv.base, s, 'GET', '/api/v1/automation/commands')).body;
      const c = cmds.find((x) => x.aliases.includes('!buy'))!;
      expect((await call(srv.base, s, 'PUT', `/api/v1/automation/commands/${c.id}`, { ...c, enabled: true, userCooldownSec: 0, globalCooldownSec: 0 })).status).toBe(200);
      const it = new InventoryStore(db).createItem(idef('Pozione'));
      expect((await call(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Pack', cost: 10, fulfil: { kind: 'items', grants: [{ itemId: it.id, quantity: 1 }] } })).status).toBe(200);
      expect((await call(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Shout', cost: 20 })).status).toBe(200);
      await call(srv.base, s, 'POST', '/api/v1/automation/points', { user: 'twitch:anna', delta: 100, reason: 'prova' });
      let n = 0;
      const chat = (login2: string, message: string) => srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', sourceId: `m${++n}`, user: { id: login2, login: login2, displayName: login2 }, message, data: { roles: ['viewer'], messageId: `m${n}` } });
      const points = () => db.get<{ points: number }>("SELECT points FROM automation_points WHERE user = 'twitch:anna'")!.points;
      chat('anna', '!buy pack');
      await waitUntil(() => db.all("SELECT 1 FROM automation_runs WHERE status NOT IN ('queued','running')").length >= 1, 8000);
      const a = JSON.parse(db.get<{ args: string }>('SELECT args FROM automation_runs ORDER BY rowid')!.args) as Record<string, unknown>;
      expect(a.buyOk).toBe(false);
      expect(String(a.buyError)).toMatch(/conferma/i);
      expect(points()).toBe(100);
      expect(count(db, 'community_redemptions')).toBe(0);
      expect(count(db, 'community_inventory_ops')).toBe(0);
      expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'community_redemption'")!.n).toBe(0);
      chat('anna', '!buy shout');
      await waitUntil(() => count(db, 'community_redemptions') === 1, 8000);
      expect(points()).toBe(80);
      expect(count(db, 'community_inventory_ops')).toBe(0);
    } finally {
      await srv.close();
    }
  });
});
