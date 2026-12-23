import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { INVENTORY_LIMITS, type InventoryItemDef, type InventoryOpKind } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { MAX_TIME_MS } from '../src/modules/automation/ledger.ts';
import { AUTOMATION_MIGRATIONS } from '../src/modules/automation/store.ts';
import { DRAIN_QUEUE_LIMIT, InventoryExpirySweeper, type SweepReport } from '../src/modules/community/inventory-expiry.ts';
import {
  type AutomationContext,
  type GrantInput,
  type InventoryContext,
  type InventoryOutcome,
  type InventoryPorts,
  InventoryService,
  type InventoryServiceOptions,
  adminContext,
  automationContext,
  fingerprintOf,
  normalizeUser,
  viewerContext,
} from '../src/modules/community/inventory-service.ts';
import { INVENTORY_MIGRATION, type InventoryChange, InventoryStore, InventoryStoreError } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.3 — Servizio dell'inventario (D-64…D-73). SQLite reale su file temporanei, clock
// controllato, nessuna attesa. Sulla concorrenza: le richieste «concorrenti» sono Promise.all su UNA
// connessione sincrona (il driver le serializza: prova la correttezza dell'atomicità logica, non una
// contesa); la contesa tra connessioni è provata a parte, nel gruppo F, con due connessioni vere.

const T = Date.UTC(2026, 11, 18, 12, 0, 0);
const HOUR = 3_600_000;
const MAX = INVENTORY_LIMITS.maxBalance;
const ALL = [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS];
const TABLES = ['community_inventory_items', 'community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_profiles'];

const open: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) {
    try {
      db.close();
    } catch {
      // già chiuso dal test
    }
  }
  for (const dir of dirs.splice(0)) cleanup(dir);
});

const def = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });
const adm = adminContext({ actor: 'admin', permissions: ['community:adjust'] });
const adm2 = adminContext({ actor: 'admin2', permissions: ['community:adjust'] });
const auto = automationContext({ actionId: 'act1', runId: 'run1', actingUser: null });

let n = 0;
const k = () => `key-${++n}`;

interface World {
  dir: string;
  file: string;
  db: Database;
  cs: CommunityStore;
  store: InventoryStore;
  inv: InventoryService;
  ports: InventoryPorts;
  clock: { t: number };
  blocked: Set<string>;
  audits: { action: string; target: string | null; details: Record<string, unknown>; actor: string | null }[];
}

function service(db: Database, clock: { t: number }, blocked: Set<string>, audits: World['audits'], o: InventoryServiceOptions = {}) {
  const cs = new CommunityStore(db);
  const store = new InventoryStore(db);
  const ports: InventoryPorts = {
    now: () => clock.t,
    blocked: (p, l) => blocked.has(`${p}:${l}`),
    knownUser: (u) => cs.profile(u) !== undefined,
    ensureProfile: (u, name, now) => void cs.touch(u, name, now),
    audit: (action, target, details, actor) => void audits.push({ action, target, details, actor }),
  };
  return { cs, store, ports, inv: new InventoryService(store, ports, o) };
}

async function world(o: InventoryServiceOptions = {}): Promise<World> {
  const dir = tempDir('sf-inv3-');
  dirs.push(dir);
  const file = join(dir, 'db.sqlite');
  const db = new Database(file);
  open.push(db);
  await migrate(db, ALL, join(dir, 'bk'));
  const clock = { t: T };
  const blocked = new Set<string>();
  const audits: World['audits'] = [];
  return { dir, file, db, clock, blocked, audits, ...service(db, clock, blocked, audits, o) };
}

const count = (db: Database, table: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;
const snapshot = (db: Database) => JSON.stringify(TABLES.map((t) => db.all(`SELECT * FROM ${t} ORDER BY rowid`)));
const verified = (w: World) => expect(inventoryVerify(w.db)).toEqual({ ok: true, issues: [], truncated: false });
function ok<R>(o: InventoryOutcome<R>): R {
  if (!o.ok) throw new Error(`atteso ok, ricevuto ${o.error}`);
  return o.result;
}
const err = (o: InventoryOutcome<unknown>) => (o.ok ? null : o.error);
const grant = (w: World, user: string, item: string, quantity: number, extra: Partial<GrantInput> = {}, ctx: InventoryContext = adm) => w.inv.grant(ctx, { idemKey: k(), user, item, quantity, reason: 'test', ...extra });
const use = (w: World, user: string, item: string, quantity: number, ctx: InventoryContext = auto) => w.inv.use(ctx, { idemKey: k(), user, item, quantity, reason: 'test' });
const avail = (w: World, user: string, item: string) => w.inv.availability(user, item)?.quantity ?? 0;
const knows = (w: World, ...users: string[]) => users.forEach((u) => w.cs.touch(u, u.split(':')[1]!, T));
const lotsOf = (w: World, user: string, itemId: string) => w.store.lots(user, itemId).map((l) => [l.expiresAt, l.quantity]);

// ------------------------------------------------------------------------------------------
describe('A — assegnazione e limiti', () => {
  it('assegnazione valida: lotto, esito persistito, profilo creato, audit, store coerente', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const r = ok(grant(w, 'Twitch:Alice', 'pozione', 3, { displayName: 'Alice' }));
    expect(r).toMatchObject({ kind: 'grant', itemId: it.id, itemName: 'Pozione', user: 'twitch:alice', quantity: 3, expiresAt: 0, balance: 3, lots: [{ expiresAt: 0, quantity: 3 }], source: { context: 'admin', actor: 'admin' } });
    expect(w.cs.profile('twitch:alice')?.display_name).toBe('Alice');
    const op = w.store.operation(r.opId)!;
    expect(op).toMatchObject({ kind: 'grant', actor: 'admin', reason: 'test', result: r });
    expect(op.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(w.audits.map((a) => a.action)).toEqual(['community.inventory_grant']);
    expect(lotsOf(w, 'twitch:alice', it.id)).toEqual([[0, 3]]);
    verified(w);
  });

  it('il profilo nasce nella stessa transazione: se l’assegnazione fallisce non resta', async () => {
    const w = await world();
    w.store.createItem(def('Gemma', { maxPerUser: 2 }));
    const before = snapshot(w.db);
    expect(err(grant(w, 'twitch:new', 'gemma', 3))).toBe('limit');
    expect(w.cs.profile('twitch:new')).toBeUndefined();
    expect(snapshot(w.db)).toBe(before);
    // Con una transazione esterna che poi fallisce, né profilo né lotto.
    expect(() =>
      w.db.transaction(() => {
        ok(grant(w, 'twitch:new', 'gemma', 1));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(snapshot(w.db)).toBe(before);
  });

  it('quantità: zero, negativa, frazionaria, NaN, infinita, oltre 10.000 e non numerica', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    const before = snapshot(w.db);
    for (const q of [0, -1, 1.5, NaN, Infinity, -Infinity, 10_001, Number.MAX_SAFE_INTEGER + 2, '3' as unknown as number, null as unknown as number]) expect(err(grant(w, 'twitch:a', 'pozione', q))).toBe('invalid');
    expect(snapshot(w.db)).toBe(before);
    expect(ok(grant(w, 'twitch:a', 'pozione', 10_000)).balance).toBe(10_000);
    verified(w);
  });

  it('oggetto inesistente, disattivato, archiviato; per id o per nome normalizzato', async () => {
    const w = await world();
    const a = w.store.createItem(def('Élixir  Raro'));
    const off = w.store.createItem(def('Spento', { enabled: false }));
    const arch = w.store.createItem(def('Vecchio'));
    w.store.archiveItem(arch.id, T);
    expect(err(grant(w, 'twitch:a', 'nonesiste', 1))).toBe('not_found');
    expect(err(grant(w, 'twitch:a', off.id, 1))).toBe('disabled');
    expect(err(grant(w, 'twitch:a', 'vecchio', 1))).toBe('disabled');
    expect(ok(grant(w, 'twitch:a', 'ÉLIXIR raro', 1)).itemId).toBe(a.id);
    expect(ok(grant(w, 'twitch:a', a.id, 1)).balance).toBe(2);
    expect(w.cs.profile('twitch:a')).toBeDefined();
    expect(count(w.db, 'community_inventory_ops')).toBe(2);
    verified(w);
  });

  it('utente bloccato: nessun effetto; identità incomplete o non valide rifiutate', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    w.blocked.add('twitch:bad');
    const before = snapshot(w.db);
    expect(err(grant(w, 'twitch:bad', 'pozione', 1))).toBe('blocked');
    expect(err(grant(w, 'TWITCH:BAD', 'pozione', 1))).toBe('blocked');
    for (const u of ['alice', ':alice', 'twitch:', 'tw itch:a', 'twitch:a b', 'twitch:a\n', '', 5 as unknown as string]) expect(err(grant(w, u, 'pozione', 1))).toBe('invalid');
    expect(snapshot(w.db)).toBe(before);
    expect(normalizeUser('YouTube:Bob')).toEqual({ key: 'youtube:bob', platform: 'youtube', login: 'bob' });
  });

  it('maxPerUser configurabile e limite assoluto di 1.000.000', async () => {
    const w = await world();
    const it = w.store.createItem(def('Gettone', { maxPerUser: 5 }));
    ok(grant(w, 'twitch:a', 'gettone', 5));
    expect(err(grant(w, 'twitch:a', 'gettone', 1))).toBe('limit');
    ok(grant(w, 'twitch:b', 'gettone', 5));
    const big = w.store.createItem(def('Moneta'));
    for (let i = 0; i < 100; i++) ok(grant(w, 'twitch:a', big.id, 10_000));
    expect(avail(w, 'twitch:a', big.id)).toBe(MAX);
    expect(err(grant(w, 'twitch:a', big.id, 1))).toBe('limit');
    expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('limit');
    verified(w);
  });

  it('ridurre maxPerUser non confisca: nuove entrate rifiutate, uso e revoca restano possibili', async () => {
    const w = await world();
    const it = w.store.createItem(def('Gettone', { maxPerUser: 10 }));
    ok(grant(w, 'twitch:a', it.id, 8));
    w.store.updateItem(it.id, def('Gettone', { maxPerUser: 3 }));
    expect(avail(w, 'twitch:a', it.id)).toBe(8);
    expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('limit');
    ok(use(w, 'twitch:a', it.id, 3));
    expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('limit');
    ok(use(w, 'twitch:a', it.id, 2));
    expect(avail(w, 'twitch:a', it.id)).toBe(3);
    expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('limit');
    ok(use(w, 'twitch:a', it.id, 1));
    expect(ok(grant(w, 'twitch:a', it.id, 1)).balance).toBe(3);
    verified(w);
  });

  it('TTL del catalogo e override; scadenza assoluta solo per gli amministratori', async () => {
    const w = await world();
    const it = w.store.createItem(def('Buff', { ttlSec: 3600 }));
    expect(ok(grant(w, 'twitch:a', it.id, 1)).expiresAt).toBe(T + HOUR);
    expect(ok(grant(w, 'twitch:a', it.id, 1, { expiresInSec: 60 })).expiresAt).toBe(T + 60_000);
    expect(ok(grant(w, 'twitch:a', it.id, 1, { expiresAt: T + 5 * HOUR })).expiresAt).toBe(T + 5 * HOUR);
    expect(ok(w.inv.grant(auto, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 1, expiresInSec: 120 })).expiresAt).toBe(T + 120_000);
    expect(err(w.inv.grant(auto, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 1, expiresAt: T + 5 * HOUR }))).toBe('forbidden');
    expect(err(grant(w, 'twitch:a', it.id, 1, { expiresInSec: 60, expiresAt: T + 5 * HOUR }))).toBe('invalid');
    // Un oggetto senza TTL è permanente; l'override gli dà una scadenza.
    const perm = w.store.createItem(def('Medaglia'));
    expect(ok(grant(w, 'twitch:a', perm.id, 1)).expiresAt).toBe(0);
    expect(ok(grant(w, 'twitch:a', perm.id, 1, { expiresInSec: 10 })).expiresAt).toBe(T + 10_000);
    verified(w);
  });

  it('scadenza già raggiunta, TTL non valido e overflow temporale', async () => {
    const w = await world();
    const it = w.store.createItem(def('Buff'));
    const edge = w.store.createItem(def('Eterno', { ttlSec: Math.floor(MAX_TIME_MS / 1000) }));
    const before = snapshot(w.db);
    expect(err(grant(w, 'twitch:a', it.id, 1, { expiresAt: T }))).toBe('invalid');
    expect(err(grant(w, 'twitch:a', it.id, 1, { expiresAt: T - 1 }))).toBe('invalid');
    expect(err(grant(w, 'twitch:a', it.id, 1, { expiresAt: 0 }))).toBe('invalid');
    expect(err(grant(w, 'twitch:a', it.id, 1, { expiresAt: MAX_TIME_MS + 1 }))).toBe('invalid');
    for (const s of [0, -5, 1.5, NaN, Infinity, MAX_TIME_MS]) expect(err(grant(w, 'twitch:a', it.id, 1, { expiresInSec: s }))).toBe('invalid');
    // now + TTL oltre l'ultimo istante valido, con un TTL del catalogo al limite.
    expect(err(grant(w, 'twitch:a', edge.id, 1))).toBe('invalid');
    expect(snapshot(w.db)).toBe(before);
    expect(ok(grant(w, 'twitch:a', it.id, 1, { expiresAt: T + 1 })).expiresAt).toBe(T + 1);
  });

  it('motivo obbligatorio per gli amministratori (3–300), facoltativo per le automazioni', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    for (const reason of [undefined, '', '  ', 'ab', 'x'.repeat(301), 'a\nb', 7 as unknown as string]) expect(err(w.inv.grant(adm, { idemKey: k(), user: 'twitch:a', item: 'pozione', quantity: 1, ...(reason === undefined ? {} : { reason }) }))).toBe('invalid');
    ok(w.inv.grant(adm, { idemKey: k(), user: 'twitch:a', item: 'pozione', quantity: 1, reason: 'x'.repeat(300) }));
    ok(w.inv.grant(auto, { idemKey: k(), user: 'twitch:a', item: 'pozione', quantity: 1 }));
    expect(err(w.inv.grant(auto, { idemKey: k(), user: 'twitch:a', item: 'pozione', quantity: 1, reason: 'x'.repeat(301) }))).toBe('invalid');
  });

  it('contesti: un actor scritto a mano non prova nulla; senza permesso il contesto non nasce', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    const fake = { kind: 'admin', actor: 'admin' } as unknown as InventoryContext;
    const clone = { ...adm } as InventoryContext;
    for (const c of [fake, clone, null as unknown as InventoryContext, viewerContext('twitch:a')]) expect(err(w.inv.grant(c, { idemKey: k(), user: 'twitch:a', item: 'pozione', quantity: 1, reason: 'test' }))).toBe('forbidden');
    expect(err(w.inv.revoke(fake, { idemKey: k(), user: 'twitch:a', item: 'pozione', quantity: 1, reason: 'test' }))).toBe('forbidden');
    expect(err(w.inv.use(fake, { idemKey: k(), user: 'twitch:a', item: 'pozione', quantity: 1 }))).toBe('forbidden');
    expect(err(w.inv.transfer(fake, { idemKey: k(), from: 'twitch:a', to: 'twitch:b', item: 'pozione', quantity: 1 }))).toBe('forbidden');
    expect(() => adminContext({ actor: 'x', permissions: ['community:read'] })).toThrow();
    expect(() => adminContext({ actor: '', permissions: ['community:adjust'] })).toThrow();
    expect(() => automationContext({ actionId: '', runId: 'r' })).toThrow();
    expect(Object.isFrozen(adm)).toBe(true);
    expect(count(w.db, 'community_inventory_ops')).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------
describe('B — consumo e revoca', () => {
  it('consumo parziale, completo e su più lotti in ordine FEFO, permanenti per ultimi', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 5)); // permanente
    ok(grant(w, 'twitch:a', it.id, 2, { expiresInSec: 7200 }));
    ok(grant(w, 'twitch:a', it.id, 3, { expiresInSec: 3600 }));
    const r = ok(use(w, 'twitch:a', it.id, 4));
    expect(r.lots).toEqual([
      { expiresAt: T + HOUR, quantity: 3 },
      { expiresAt: T + 2 * HOUR, quantity: 1 },
    ]);
    expect(r.remaining).toBe(6);
    expect(lotsOf(w, 'twitch:a', it.id)).toEqual([
      [T + 2 * HOUR, 1],
      [0, 5],
    ]);
    ok(use(w, 'twitch:a', it.id, 1)); // completo: il lotto sparisce
    expect(lotsOf(w, 'twitch:a', it.id)).toEqual([[0, 5]]);
    expect(ok(use(w, 'twitch:a', it.id, 5)).remaining).toBe(0);
    expect(lotsOf(w, 'twitch:a', it.id)).toEqual([]);
    verified(w);
  });

  it('disponibilità insufficiente: nessun consumo parziale; mai saldi negativi', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 2, { expiresInSec: 60 }));
    ok(grant(w, 'twitch:a', it.id, 1));
    const before = snapshot(w.db);
    expect(err(use(w, 'twitch:a', it.id, 4))).toBe('insufficient');
    expect(err(use(w, 'twitch:nobody', it.id, 1))).toBe('insufficient');
    expect(snapshot(w.db)).toBe(before);
    verified(w);
  });

  it('confine esatto della scadenza: a now = expires_at il lotto non è più disponibile', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 2, { expiresInSec: 3600 }));
    w.clock.t = T + HOUR - 1;
    expect(avail(w, 'twitch:a', it.id)).toBe(2);
    expect(w.inv.hasItem('twitch:a', it.id, 2).has).toBe(true);
    w.clock.t = T + HOUR;
    expect(avail(w, 'twitch:a', it.id)).toBe(0);
    expect(w.inv.hasItem('twitch:a', it.id).has).toBe(false);
    expect(err(use(w, 'twitch:a', it.id, 1))).toBe('insufficient');
    // Il lotto scaduto è ancora in tabella (nessuna materializzazione in lettura) e resta valido per lo store.
    expect(lotsOf(w, 'twitch:a', it.id)).toEqual([[T + HOUR, 2]]);
    verified(w);
  });

  it('oggetto non attivo non si consuma; utente bloccato non consuma né è consumato per conto suo', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 3));
    w.store.updateItem(it.id, def('Pozione', { enabled: false }));
    expect(err(use(w, 'twitch:a', it.id, 1))).toBe('disabled');
    w.store.updateItem(it.id, def('Pozione'));
    w.blocked.add('twitch:a');
    expect(err(use(w, 'twitch:a', it.id, 1))).toBe('blocked');
    expect(err(w.inv.use(adm, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 1, reason: 'per conto' }))).toBe('blocked');
    expect(avail(w, 'twitch:a', it.id)).toBe(3);
    expect(err(use(w, 'twitch:zz', 'nonesiste', 1))).toBe('not_found');
  });

  it('uso per conto: contesto amministrativo, motivo obbligatorio, audit, risultato per l’evento futuro', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'youtube:Bob', it.id, 3));
    w.audits.length = 0;
    expect(err(w.inv.use(adm, { idemKey: k(), user: 'youtube:bob', item: it.id, quantity: 1 }))).toBe('invalid');
    expect(err(w.inv.use(adm, { idemKey: k(), user: 'youtube:bob', item: it.id, quantity: 1, reason: 'ab' }))).toBe('invalid');
    const r = ok(w.inv.use(adm, { idemKey: k(), user: 'youtube:bob', item: it.id, quantity: 2, reason: 'ritirato in diretta' }));
    expect(r).toMatchObject({ kind: 'use', user: 'youtube:bob', platform: 'youtube', login: 'bob', itemId: it.id, itemName: 'Pozione', quantity: 2, remaining: 1, source: { context: 'admin', actor: 'admin', actionId: null, runId: null }, createdAt: T });
    expect(w.store.operation(r.opId)).toMatchObject({ kind: 'use', actor: 'admin', reason: 'ritirato in diretta', result: r });
    expect(w.audits).toHaveLength(1);
    expect(w.audits[0]).toMatchObject({ action: 'community.inventory_use', target: 'youtube:bob', actor: 'admin' });
    verified(w);
  });

  it('spettatore su sé stesso (chat): al massimo 100 unità; non per altri; automazione avviata da uno spettatore', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 500));
    ok(grant(w, 'twitch:b', it.id, 5));
    const self = viewerContext('twitch:A');
    expect(err(w.inv.use(self, { idemKey: k(), user: 'twitch:b', item: it.id, quantity: 1 }))).toBe('forbidden');
    expect(err(w.inv.use(self, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 101 }))).toBe('invalid');
    expect(ok(w.inv.use(self, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 100 })).source).toEqual({ context: 'viewer', actor: 'viewer:twitch:a', actionId: null, runId: null });
    expect(ok(w.inv.use(automationContext({ actionId: 'x', runId: 'r', actingUser: null }), { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 150 })).remaining).toBe(250);
    const fromViewer = automationContext({ actionId: 'x', runId: 'r2', actingUser: 'twitch:b' });
    expect(err(w.inv.use(fromViewer, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 1 }))).toBe('forbidden');
    ok(w.inv.use(fromViewer, { idemKey: k(), user: 'twitch:b', item: it.id, quantity: 1 }));
    verified(w);
  });

  it('revoca: solo amministratori con motivo; consentita per oggetti non attivi e utenti bloccati; non è un consumo', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 6));
    ok(grant(w, 'twitch:a', it.id, 2, { expiresInSec: 60 }));
    w.store.updateItem(it.id, def('Pozione', { enabled: false }));
    w.blocked.add('twitch:a');
    w.audits.length = 0;
    const base = { user: 'twitch:a', item: 'pozione', quantity: 3, reason: 'rettifica' };
    expect(err(w.inv.revoke(auto, { idemKey: k(), ...base }))).toBe('forbidden');
    expect(err(w.inv.revoke(viewerContext('twitch:a'), { idemKey: k(), ...base }))).toBe('forbidden');
    expect(err(w.inv.revoke(adm, { idemKey: k(), ...base, reason: '' }))).toBe('invalid');
    expect(err(w.inv.revoke(adm, { idemKey: k(), ...base, reason: undefined as unknown as string }))).toBe('invalid');
    const r = ok(w.inv.revoke(adm, { idemKey: k(), ...base, ref: 'red-1' }));
    expect(r.lots).toEqual([
      { expiresAt: T + 60_000, quantity: 2 },
      { expiresAt: 0, quantity: 1 },
    ]);
    expect(r.remaining).toBe(5);
    expect(w.store.operation(r.opId)).toMatchObject({ kind: 'revoke', ref: 'red-1', reason: 'rettifica', actor: 'admin' });
    expect(w.audits.map((a) => a.action)).toEqual(['community.inventory_revoke']);
    // Nessuna revoca oltre la disponibilità, nessun movimento passato modificato.
    expect(err(w.inv.revoke(adm, { idemKey: k(), ...base, quantity: 6 }))).toBe('insufficient');
    expect(w.store.history({ user: 'twitch:a' }).entries.filter((e) => e.kind === 'grant').map((e) => e.delta)).toEqual([2, 6]);
    expect(err(w.inv.revoke(adm, { idemKey: k(), ...base, item: 'nonesiste' }))).toBe('not_found');
    verified(w);
  });

  it('revoca di oggetto archiviato, rollback atomico in una transazione esterna', async () => {
    const w = await world();
    const it = w.store.createItem(def('Vecchio'));
    ok(grant(w, 'twitch:a', it.id, 4));
    w.store.archiveItem(it.id, T);
    expect(w.inv.hasItem('twitch:a', it.id).has).toBe(false);
    const before = snapshot(w.db);
    expect(() =>
      w.db.transaction(() => {
        ok(w.inv.revoke(adm, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 4, reason: 'chiusura' }));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(snapshot(w.db)).toBe(before);
    expect(ok(w.inv.revoke(adm, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 4, reason: 'chiusura' })).remaining).toBe(0);
    verified(w);
  });
});

// ------------------------------------------------------------------------------------------
describe('C — trasferimenti', () => {
  async function setup(o: Partial<InventoryItemDef> = {}) {
    const w = await world();
    const it = w.store.createItem(def('Dono', { transferable: true, ...o }));
    knows(w, 'twitch:bob', 'twitch:alice');
    return { w, it };
  }
  const xfer = (w: World, from: string, to: string, item: string, quantity: number, ctx: AutomationContext = auto) => w.inv.transfer(ctx, { idemKey: k(), from, to, item, quantity });

  it('trasferimento valido su più lotti: FEFO, scadenze conservate, una sola operazione, audit', async () => {
    const { w, it } = await setup();
    ok(grant(w, 'twitch:alice', it.id, 5));
    ok(grant(w, 'twitch:alice', it.id, 2, { expiresInSec: 3600 }));
    ok(grant(w, 'twitch:alice', it.id, 3, { expiresInSec: 7200 }));
    ok(grant(w, 'twitch:bob', it.id, 1, { expiresInSec: 3600 }));
    const ops = count(w.db, 'community_inventory_ops');
    const r = ok(xfer(w, 'Twitch:Alice', 'twitch:BOB', 'dono', 6));
    expect(r.lots).toEqual([
      { expiresAt: T + HOUR, quantity: 2 },
      { expiresAt: T + 2 * HOUR, quantity: 3 },
      { expiresAt: 0, quantity: 1 },
    ]);
    expect(r).toMatchObject({ from: 'twitch:alice', to: 'twitch:bob', senderRemaining: 4, recipientBalance: 7, source: { context: 'automation', actionId: 'act1', runId: 'run1' } });
    expect(lotsOf(w, 'twitch:alice', it.id)).toEqual([[0, 4]]);
    expect(lotsOf(w, 'twitch:bob', it.id)).toEqual([
      [T + HOUR, 3],
      [T + 2 * HOUR, 3],
      [0, 1],
    ]);
    expect(count(w.db, 'community_inventory_ops')).toBe(ops + 1);
    expect(w.store.operation(r.opId)).toMatchObject({ kind: 'transfer', actor: 'automation:act1', ref: 'run1' });
    expect(w.audits.at(-1)).toMatchObject({ action: 'community.inventory_transfer', actor: 'automation:act1', details: { from: 'twitch:alice', to: 'twitch:bob', actionId: 'act1', runId: 'run1' } });
    verified(w);
  });

  it('regole sulle parti: stesse parti (anche con maiuscole), piattaforme diverse, destinatario sconosciuto', async () => {
    const { w, it } = await setup();
    ok(grant(w, 'twitch:alice', it.id, 5));
    const before = snapshot(w.db);
    expect(err(xfer(w, 'twitch:alice', 'TWITCH:Alice', it.id, 1))).toBe('invalid');
    expect(err(xfer(w, 'twitch:alice', 'youtube:alice', it.id, 1))).toBe('invalid');
    expect(err(xfer(w, 'twitch:alice', 'twitch:ghost', it.id, 1))).toBe('not_found');
    expect(err(xfer(w, 'alice', 'twitch:bob', it.id, 1))).toBe('invalid');
    expect(snapshot(w.db)).toBe(before);
  });

  it('mittente o destinatario bloccato; oggetto non trasferibile, non attivo o inesistente', async () => {
    const { w, it } = await setup();
    ok(grant(w, 'twitch:alice', it.id, 5));
    w.blocked.add('twitch:bob');
    expect(err(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 1))).toBe('blocked');
    w.blocked.clear();
    w.blocked.add('twitch:alice');
    expect(err(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 1))).toBe('blocked');
    w.blocked.clear();
    const fixed = w.store.createItem(def('Legato'));
    ok(grant(w, 'twitch:alice', fixed.id, 1));
    expect(err(xfer(w, 'twitch:alice', 'twitch:bob', fixed.id, 1))).toBe('not_transferable');
    w.store.updateItem(it.id, def('Dono', { transferable: true, enabled: false }));
    expect(err(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 1))).toBe('disabled');
    expect(err(xfer(w, 'twitch:alice', 'twitch:bob', 'nulla', 1))).toBe('not_found');
    expect(avail(w, 'twitch:bob', it.id)).toBe(0);
  });

  it('limiti: tetto del destinatario, disponibilità del mittente, quantità 1–100, nessun limite giornaliero', async () => {
    const { w, it } = await setup({ maxPerUser: 4 });
    ok(grant(w, 'twitch:alice', it.id, 4));
    ok(grant(w, 'twitch:bob', it.id, 3));
    expect(err(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 2))).toBe('limit');
    expect(err(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 5))).toBe('insufficient');
    for (const q of [0, -1, 1.5, NaN, 101]) expect(err(xfer(w, 'twitch:alice', 'twitch:bob', it.id, q))).toBe('invalid');
    ok(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 1));
    // Nessun limite giornaliero: trasferimenti ripetuti nello stesso giorno.
    const big = w.store.createItem(def('Pila', { transferable: true }));
    ok(grant(w, 'twitch:alice', big.id, 1000));
    for (let i = 0; i < 10; i++) ok(xfer(w, 'twitch:alice', 'twitch:bob', big.id, 100));
    expect(avail(w, 'twitch:alice', big.id)).toBe(0);
    verified(w);
  });

  it('solo automazioni: amministratori e spettatori non trasferiscono; il mittente è vincolato a chi ha avviato', async () => {
    const { w, it } = await setup();
    ok(grant(w, 'twitch:alice', it.id, 5));
    const t = { idemKey: k(), from: 'twitch:alice', to: 'twitch:bob', item: it.id, quantity: 1 };
    expect(err(w.inv.transfer(adm, t))).toBe('forbidden');
    expect(err(w.inv.transfer(viewerContext('twitch:alice'), t))).toBe('forbidden');
    const byBob = automationContext({ actionId: 'a', runId: 'r', actingUser: 'twitch:bob' });
    expect(err(w.inv.transfer(byBob, t))).toBe('forbidden');
    const byAlice = automationContext({ actionId: 'a', runId: 'r', actingUser: 'TWITCH:alice' });
    ok(w.inv.transfer(byAlice, { ...t, idemKey: k() }));
  });

  it('rollback completo dopo un errore: transazione esterna o savepoint, entrambe le parti', async () => {
    const { w, it } = await setup();
    ok(grant(w, 'twitch:alice', it.id, 5));
    ok(grant(w, 'twitch:alice', it.id, 5, { expiresInSec: 60 }));
    const before = snapshot(w.db);
    expect(() =>
      w.db.transaction(() => {
        ok(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 8));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(snapshot(w.db)).toBe(before);
    // Un errore di dominio dentro la transazione esterna non lascia effetti parziali; l'esterna prosegue.
    w.db.transaction(() => {
      ok(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 2));
      expect(err(xfer(w, 'twitch:alice', 'twitch:bob', it.id, 100))).toBe('insufficient');
    });
    expect(avail(w, 'twitch:bob', it.id)).toBe(2);
    expect(avail(w, 'twitch:alice', it.id)).toBe(8);
    verified(w);
  });
});

// ------------------------------------------------------------------------------------------
describe('D — idempotenza (D-73)', () => {
  it('duplicato per ogni tipo di operazione: stesso esito, nessun nuovo movimento', async () => {
    const w = await world();
    const it = w.store.createItem(def('Dono', { transferable: true }));
    knows(w, 'twitch:b');
    const mk = {
      grant: () => w.inv.grant(adm, { idemKey: 'g1', user: 'twitch:a', item: 'dono', quantity: 10, reason: 'premio' }),
      use: () => w.inv.use(auto, { idemKey: 'u1', user: 'twitch:a', item: 'dono', quantity: 1 }),
      revoke: () => w.inv.revoke(adm, { idemKey: 'r1', user: 'twitch:a', item: 'dono', quantity: 1, reason: 'errore' }),
      transfer: () => w.inv.transfer(auto, { idemKey: 't1', from: 'twitch:a', to: 'twitch:b', item: 'dono', quantity: 2 }),
    };
    const first = Object.fromEntries(Object.entries(mk).map(([name, f]) => [name, ok(f() as InventoryOutcome<unknown>)]));
    const moves = count(w.db, 'community_inventory_moves');
    const ops = count(w.db, 'community_inventory_ops');
    const audits = w.audits.length;
    for (const [name, f] of Object.entries(mk)) {
      const again = f();
      expect(again).toEqual({ ok: true, duplicate: true, result: first[name] });
    }
    expect(count(w.db, 'community_inventory_moves')).toBe(moves);
    expect(count(w.db, 'community_inventory_ops')).toBe(ops);
    expect(w.audits).toHaveLength(audits);
    expect(avail(w, 'twitch:a', it.id)).toBe(6);
    verified(w);
  });

  it('stessa chiave con parametri diversi: conflitto senza effetti e senza esito', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    w.store.createItem(def('Altro'));
    const base: GrantInput = { idemKey: 'K1', user: 'twitch:a', item: 'pozione', quantity: 2, expiresInSec: 3600, reason: 'premio', ref: 'r1' };
    const first = ok(w.inv.grant(adm, base));
    const before = snapshot(w.db);
    const variants: Partial<GrantInput>[] = [{ quantity: 3 }, { user: 'twitch:b' }, { user: 'youtube:a' }, { item: 'altro' }, { expiresInSec: 60 }, { reason: 'altro motivo' }, { ref: 'r2' }, { ref: undefined }];
    for (const v of variants) {
      const out = w.inv.grant(adm, { ...base, ...v });
      expect(out).toEqual({ ok: false, error: 'conflict' });
    }
    expect(snapshot(w.db)).toBe(before);
    expect(w.inv.grant(adm, base)).toEqual({ ok: true, duplicate: true, result: first });
  });

  it('TTL relativo e scadenza assoluta sono campi distinti e non si ricalcolano', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    const rel: GrantInput = { idemKey: 'T1', user: 'twitch:a', item: 'pozione', quantity: 1, expiresInSec: 3600, reason: 'prova' };
    const first = ok(w.inv.grant(adm, rel));
    // Lo stesso istante espresso in modo assoluto non è la stessa richiesta.
    expect(err(w.inv.grant(adm, { idemKey: 'T1', user: 'twitch:a', item: 'pozione', quantity: 1, expiresAt: T + HOUR, reason: 'prova' }))).toBe('conflict');
    // Un'ora dopo, il duplicato restituisce la scadenza originale: non T + 2h.
    w.clock.t = T + 30 * 60_000;
    const again = w.inv.grant(adm, rel);
    expect(again).toMatchObject({ ok: true, duplicate: true });
    expect(ok(again).expiresAt).toBe(first.expiresAt);
    expect(ok(again).expiresAt).toBe(T + HOUR);
    // Il fingerprint non contiene l'orologio.
    expect(fingerprintOf({ op: 'x', a: 1 })).toBe(fingerprintOf({ a: 1, op: 'x' }));
    expect(w.store.operation(first.opId)!.fingerprint).toBe(fingerprintOf({ op: 'grant', ctx: 'admin', user: 'twitch:a', item: 'pozione', quantity: 1, expiresInSec: 3600, expiresAt: null, reason: 'prova', ref: null }));
  });

  it('identità e riferimento normalizzati nel fingerprint; nome visualizzato e TTL del catalogo esclusi', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione Rossa', { ttlSec: 3600 }));
    const a: GrantInput = { idemKey: 'N1', user: 'Twitch:ALICE', item: 'Pozione  ROSSA', quantity: 1, displayName: 'Alice', reason: 'prova' };
    const first = ok(w.inv.grant(adm, a));
    expect(ok(w.inv.grant(adm, { ...a, user: 'twitch:alice', item: 'pozione rossa', displayName: 'Altro' })).opId).toBe(first.opId);
    // Cambiare il TTL del catalogo dopo non rende la richiesta un'altra.
    w.store.updateItem(it.id, def('Pozione Rossa', { ttlSec: 60 }));
    expect(w.inv.grant(adm, a)).toMatchObject({ ok: true, duplicate: true });
  });

  it('isolamento tra amministratori: un altro attore ottiene conflitto e non vede l’esito', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    const g: GrantInput = { idemKey: 'invadm:req-1', user: 'twitch:a', item: 'pozione', quantity: 1, reason: 'prova' };
    ok(w.inv.grant(adm, g));
    const other = w.inv.grant(adm2, g);
    expect(other).toEqual({ ok: false, error: 'conflict' });
    expect(JSON.stringify(other)).not.toMatch(/opId|balance|pozione/i);
    expect(w.inv.grant(adm, g)).toMatchObject({ ok: true, duplicate: true });
    // Anche tra contesti diversi (amministratore e automazione).
    expect(err(w.inv.grant(auto, { ...g, reason: undefined }))).toBe('conflict');
  });

  it('per le automazioni il motivo non entra nel fingerprint (può contenere variabili)', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    const first = ok(w.inv.grant(auto, { idemKey: 'sa-1', user: 'twitch:a', item: 'pozione', quantity: 1, reason: 'Ciao Alice' }));
    expect(ok(w.inv.grant(auto, { idemKey: 'sa-1', user: 'twitch:a', item: 'pozione', quantity: 1, reason: 'Ciao Bob' })).opId).toBe(first.opId);
  });

  it('duplicato dopo rinomina, disattivazione, archiviazione, scadenza e variazione dei saldi', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const g: GrantInput = { idemKey: 'D1', user: 'twitch:a', item: it.id, quantity: 4, expiresInSec: 3600, reason: 'prova' };
    const first = ok(w.inv.grant(adm, g));
    const byName: GrantInput = { ...g, idemKey: 'D2', item: 'pozione', expiresInSec: undefined, expiresAt: undefined };
    delete byName.expiresInSec;
    delete byName.expiresAt;
    const second = ok(w.inv.grant(adm, byName));
    ok(use(w, 'twitch:a', it.id, 1)); // saldo cambiato
    w.store.updateItem(it.id, def('Pozione Nuova'));
    expect(ok(w.inv.grant(adm, g))).toEqual(first);
    expect(first.itemName).toBe('Pozione');
    w.store.updateItem(it.id, def('Pozione Nuova', { enabled: false }));
    expect(w.inv.grant(adm, g)).toMatchObject({ ok: true, duplicate: true });
    w.store.archiveItem(it.id, T);
    expect(w.inv.grant(adm, g)).toMatchObject({ ok: true, duplicate: true });
    // La stessa richiesta con un nome vecchio non si risolve più: ma D2 l'ha già eseguita.
    expect(w.inv.grant(adm, byName)).toMatchObject({ ok: true, duplicate: true });
    expect(ok(w.inv.grant(adm, byName)).opId).toBe(second.opId);
    // Una richiesta nuova sull'oggetto archiviato è rifiutata.
    expect(err(w.inv.grant(adm, { ...g, idemKey: 'D3' }))).toBe('disabled');
    // Scadenza trascorsa: il duplicato resta riconosciuto.
    w.clock.t = T + 5 * HOUR;
    expect(ok(w.inv.grant(adm, g)).opId).toBe(first.opId);
    verified(w);
  });

  it('duplicato di una scadenza assoluta già trascorsa e di un uso dopo la scadenza del lotto', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const g: GrantInput = { idemKey: 'E1', user: 'twitch:a', item: it.id, quantity: 1, expiresAt: T + HOUR, reason: 'prova' };
    const first = ok(w.inv.grant(adm, g));
    const u = { idemKey: 'E2', user: 'twitch:a', item: it.id, quantity: 1 };
    const used = ok(w.inv.use(auto, u));
    w.clock.t = T + 2 * HOUR;
    expect(w.inv.grant(adm, g)).toEqual({ ok: true, duplicate: true, result: first });
    expect(w.inv.use(auto, u)).toEqual({ ok: true, duplicate: true, result: used });
    expect(err(w.inv.grant(adm, { ...g, idemKey: 'E3' }))).toBe('invalid');
  });

  it('utente bloccato: il blocco precede l’esito; dopo lo sblocco si recupera quello originale', async () => {
    const w = await world();
    const it = w.store.createItem(def('Dono', { transferable: true }));
    knows(w, 'twitch:b');
    const g = () => w.inv.grant(adm, { idemKey: 'B1', user: 'twitch:a', item: it.id, quantity: 3, reason: 'prova' });
    const u = () => w.inv.use(auto, { idemKey: 'B2', user: 'twitch:a', item: it.id, quantity: 1 });
    const t = () => w.inv.transfer(auto, { idemKey: 'B3', from: 'twitch:a', to: 'twitch:b', item: it.id, quantity: 1 });
    const firsts = [ok(g()), ok(u()), ok(t())];
    const before = snapshot(w.db);
    const audits = w.audits.length;
    for (const who of ['twitch:a']) w.blocked.add(who);
    for (const f of [g, u, t]) {
      const out = f();
      expect(out).toEqual({ ok: false, error: 'blocked' });
    }
    expect(snapshot(w.db)).toBe(before);
    expect(w.audits).toHaveLength(audits);
    w.blocked.clear();
    expect([g(), u(), t()].map((o) => (o.ok ? [o.duplicate, o.result] : o))).toEqual(firsts.map((r) => [true, r]));
    // Trasferimento: basta che una delle due parti sia bloccata.
    w.blocked.add('twitch:b');
    expect(err(t())).toBe('blocked');
    w.blocked.clear();
    expect(t()).toMatchObject({ ok: true, duplicate: true });
    verified(w);
  });

  it('revoca di un utente bloccato: consentita e ripetibile', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 5));
    w.blocked.add('twitch:a');
    const rv: Parameters<InventoryService['revoke']>[1] = { idemKey: 'V1', user: 'twitch:a', item: it.id, quantity: 2, reason: 'rimozione' };
    const first = ok(w.inv.revoke(adm, rv));
    expect(w.inv.revoke(adm, rv)).toEqual({ ok: true, duplicate: true, result: first });
    expect(w.inv.revoke(adm2, rv)).toEqual({ ok: false, error: 'conflict' });
  });

  it('lunghezza della chiave: 159 e 200 accettate, 201, vuota e con controllo rifiutate; nessun troncamento', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    for (const len of [159, 200]) {
      const key = 'k'.repeat(len);
      const first = ok(w.inv.grant(adm, { idemKey: key, user: 'twitch:a', item: it.id, quantity: 1, reason: 'prova' }));
      expect(w.store.operationByKey(key)?.idemKey).toHaveLength(len);
      expect(ok(w.inv.grant(adm, { idemKey: key, user: 'twitch:a', item: it.id, quantity: 1, reason: 'prova' })).opId).toBe(first.opId);
    }
    // Due chiavi lunghe che differiscono solo dopo il 200° carattere non si confondono: la seconda è rifiutata.
    const long = 'k'.repeat(200);
    for (const bad of [long + 'x', '', ' key', 'k\nk', 5 as unknown as string]) expect(err(w.inv.grant(adm, { idemKey: bad, user: 'twitch:a', item: it.id, quantity: 1, reason: 'prova' }))).toBe('invalid');
    expect(count(w.db, 'community_inventory_ops')).toBe(2);
  });

  it('il replay sopravvive alla riapertura del database', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const g: GrantInput = { idemKey: 'P1', user: 'twitch:a', item: it.id, quantity: 2, expiresInSec: 60, reason: 'prova' };
    const first = ok(w.inv.grant(adm, g));
    w.db.close();
    const db = new Database(w.file);
    open.push(db);
    const again = service(db, w.clock, w.blocked, []);
    expect(again.inv.grant(adm, g)).toEqual({ ok: true, duplicate: true, result: first });
    expect(again.inv.grant(adm, { ...g, quantity: 3 })).toEqual({ ok: false, error: 'conflict' });
    expect(inventoryVerify(db).ok).toBe(true);
  });

  it('gli errori di dominio non si registrano come riusciti: lo stesso tentativo si rivaluta', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const u = { idemKey: 'X1', user: 'twitch:a', item: it.id, quantity: 2 };
    expect(err(w.inv.use(auto, u))).toBe('insufficient');
    expect(w.store.operationByKey('X1')).toBeNull();
    ok(grant(w, 'twitch:a', it.id, 2));
    expect(w.inv.use(auto, u)).toMatchObject({ ok: true, duplicate: false });
    expect(err(w.inv.grant(adm, { idemKey: 'X2', user: 'twitch:a', item: 'nonesiste', quantity: 1, reason: 'prova' }))).toBe('not_found');
    expect(w.store.operationByKey('X2')).toBeNull();
    expect(w.store.operationByKey('X1')?.kind).toBe('use');
  });
});

// ------------------------------------------------------------------------------------------
describe('E — scadenze e lifecycle', () => {
  const expiring = (w: World, itemId: string, user: string, n: number, base = T + 1) =>
    w.db.transaction(() => {
      for (let i = 0; i < n; i++) w.store.record({ id: `s${user}${i}${base}`, idemKey: k(), fingerprint: createHash('sha256').update(`${user}${i}${base}${n}`).digest('hex'), kind: 'grant', ref: null, actor: null, reason: '', result: {}, createdAt: T }, [{ user, itemId, itemName: 'x', expiresAt: base + i, delta: 1 }]);
    });

  it('materializzazione lazy durante una scrittura sulla stessa coppia; nessuna chiave per le scadenze', async () => {
    const w = await world();
    const it = w.store.createItem(def('Buff', { maxPerUser: 3 }));
    ok(grant(w, 'twitch:a', it.id, 3, { expiresInSec: 60 }));
    expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('limit');
    w.clock.t = T + 61_000;
    expect(lotsOf(w, 'twitch:a', it.id)).toEqual([[T + 60_000, 3]]);
    expect(ok(grant(w, 'twitch:a', it.id, 3)).balance).toBe(3);
    expect(lotsOf(w, 'twitch:a', it.id)).toEqual([[0, 3]]);
    const expire = w.db.all<{ idem_key: string | null; fingerprint: string | null; kind: InventoryOpKind; created_at: number }>("SELECT idem_key, fingerprint, kind, created_at FROM community_inventory_ops WHERE kind = 'expire'");
    expect(expire).toEqual([{ idem_key: null, fingerprint: null, kind: 'expire', created_at: T + 61_000 }]);
    verified(w);
  });

  it('più blocchi per la stessa coppia; oltre il limite di blocchi risponde `busy` senza effetti', async () => {
    const w = await world({ lazyMaxBlocks: 2 });
    const it = w.store.createItem(def('Buff'));
    w.store.createItem(def('Altro'));
    expiring(w, it.id, 'twitch:a', 1_200);
    w.clock.t = T + 5_000;
    const before = snapshot(w.db);
    // 1.200 lotti scaduti = 3 blocchi: con 2 non bastano.
    expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('busy');
    expect(snapshot(w.db)).toBe(before);
    // La pulizia a blocchi li registra fuori dalla mutazione, poi la mutazione riesce.
    expect(w.inv.expireBlock().lots).toBe(500);
    expect(w.inv.expireBlock().lots).toBe(500);
    expect(ok(grant(w, 'twitch:a', it.id, 1)).balance).toBe(1);
    expect(count(w.db, 'community_inventory')).toBe(1);
    const w2 = await world();
    const it2 = w2.store.createItem(def('Buff'));
    expiring(w2, it2.id, 'twitch:a', 1_200);
    w2.clock.t = T + 5_000;
    expect(ok(grant(w2, 'twitch:a', it2.id, 1)).balance).toBe(1);
    expect(count(w2.db, 'community_inventory_ops')).toBe(1_200 + 3 + 1);
    verified(w2);
    verified(w);
  });

  it('riacquisizione con la stessa scadenza dopo un orologio arretrato; materializzazione annullata se la mutazione fallisce', async () => {
    const w = await world();
    const it = w.store.createItem(def('Buff', { maxPerUser: 3 }));
    ok(grant(w, 'twitch:a', it.id, 2, { expiresAt: T + 1000 }));
    w.clock.t = T + 2000;
    // Fallisce dopo aver registrato la scadenza: tutto annullato (savepoint), il lotto resta com'era.
    const before = snapshot(w.db);
    expect(err(grant(w, 'twitch:a', it.id, 4))).toBe('limit');
    expect(snapshot(w.db)).toBe(before);
    expect(count(w.db, 'community_inventory_ops')).toBe(1);
    expect(ok(grant(w, 'twitch:a', it.id, 1)).balance).toBe(1);
    expect(count(w.db, 'community_inventory_ops')).toBe(3);
    // Orologio arretrato: la scadenza T+1000 si riassegna senza bloccare la coppia (nessuna chiave `expire`).
    w.clock.t = T - 5000;
    expect(ok(grant(w, 'twitch:a', it.id, 1, { expiresAt: T + 1000 })).lots).toEqual([{ expiresAt: T + 1000, quantity: 1 }]);
    w.clock.t = T + 2000;
    expect(ok(grant(w, 'twitch:a', it.id, 1)).balance).toBe(2);
    verified(w);
  });

  it('letture: nessuna materializzazione e nessun effetto, anche con lotti scaduti', async () => {
    const w = await world();
    const it = w.store.createItem(def('Buff'));
    ok(grant(w, 'twitch:a', it.id, 2, { expiresInSec: 60 }));
    ok(grant(w, 'twitch:a', it.id, 1));
    w.clock.t = T + 120_000;
    const before = snapshot(w.db);
    expect(w.inv.inventoryOf('twitch:a')?.items).toEqual([{ itemId: it.id, name: 'Buff', active: true, quantity: 1, usable: 1, lots: 1, nextExpiry: 0 }]);
    expect(avail(w, 'twitch:a', it.id)).toBe(1);
    expect(w.inv.hasItem('twitch:a', it.id, 2)).toEqual({ has: false, quantity: 1 });
    w.inv.history({ user: 'twitch:a' });
    expect(snapshot(w.db)).toBe(before);
  });

  it('nessun «ora» ricalcolato: un solo istante per operazione', async () => {
    const w = await world();
    const it = w.store.createItem(def('Buff'));
    const times: number[] = [];
    let t = T;
    const probe = service(w.db, { get t() { times.push(t); return t++; } } as { t: number }, new Set(), []);
    const r = ok(probe.inv.grant(adm, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 1, expiresInSec: 10, reason: 'prova' }));
    expect(times).toHaveLength(1);
    expect(r.createdAt).toBe(T);
    expect(r.expiresAt).toBe(T + 10_000);
  });

  describe('pulizia iniziale', () => {
    it('registra tutto a blocchi, cede il controllo tra i blocchi e non lascia transazioni aperte', async () => {
      const w = await world();
      const it = w.store.createItem(def('Buff'));
      expiring(w, it.id, 'twitch:a', 1_200);
      w.clock.t = T + 5_000;
      let yields = 0;
      const sweeper = new InventoryExpirySweeper(w.inv, {
        yield: async () => {
          yields++;
          // Tra un blocco e l'altro nessuna transazione è aperta e le letture funzionano.
          expect(w.db.health.depth).toBe(0);
          expect(w.inv.availability('twitch:a', it.id)?.quantity).toBeLessThanOrEqual(0);
          await new Promise<void>((r) => setImmediate(r));
        },
      });
      const r = await sweeper.start();
      expect(r).toMatchObject({ state: 'completed', blocks: 3, lots: 1_200, units: 1_200, operations: 3, reason: null, orphans: [] });
      expect(yields).toBe(2);
      expect(count(w.db, 'community_inventory')).toBe(0);
      expect(sweeper.status().state).toBe('completed');
      verified(w);
    });

    it('un solo ciclo: una seconda start() non ne avvia un altro', async () => {
      const w = await world();
      const it = w.store.createItem(def('Buff'));
      expiring(w, it.id, 'twitch:a', 600);
      w.clock.t = T + 5_000;
      const sweeper = new InventoryExpirySweeper(w.inv);
      const [a, b] = [sweeper.start(), sweeper.start()];
      expect(a).toBe(b);
      const r = await a;
      expect(r.blocks).toBe(2);
      expect(sweeper.start()).toBe(a);
      expect(count(w.db, 'community_inventory_ops')).toBe(600 + 2);
    });

    it('arresto cooperativo: il blocco in corso finisce, poi il ciclo si ferma e non è dichiarato completato', async () => {
      const w = await world();
      const it = w.store.createItem(def('Buff'));
      expiring(w, it.id, 'twitch:a', 1_200);
      w.clock.t = T + 5_000;
      let stopped!: Promise<void>;
      let stops = 0;
      const sweeper: InventoryExpirySweeper = new InventoryExpirySweeper(w.inv, {
        yield: async () => {
          if (stops++ === 0) stopped = sweeper.stop();
          await new Promise<void>((r) => setImmediate(r));
        },
      });
      const r = await sweeper.start();
      await stopped;
      expect(r.state).toBe('stopped');
      expect(r.blocks).toBe(1);
      expect(r.lots).toBe(500);
      expect(count(w.db, 'community_inventory')).toBe(700);
      // Le scadenze restanti sono ancora filtrate in lettura.
      expect(avail(w, 'twitch:a', it.id)).toBe(0);
      // Dopo lo stop si può riavviare un ciclo nuovo.
      expect((await sweeper.start()).state).toBe('completed');
      expect(count(w.db, 'community_inventory')).toBe(0);
      verified(w);
    });

    it('lotto orfano: corruzione, ciclo interrotto e segnalato; nessuna riparazione; letture corrette', async () => {
      const w = await world();
      const it = w.store.createItem(def('Buff'));
      ok(grant(w, 'twitch:a', it.id, 2, { expiresInSec: 60 }));
      ok(grant(w, 'twitch:a', it.id, 1));
      // Un lotto il cui oggetto non esiste, scritto direttamente (database corrotto).
      w.db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, ?)', ['twitch:ghost', 'MISSING', T + 10, 4]);
      w.clock.t = T + 120_000;
      const reports: SweepReport[] = [];
      const sweeper = new InventoryExpirySweeper(w.inv, { report: (r) => void reports.push(r) });
      const before = snapshot(w.db);
      const r = await sweeper.start();
      expect(r.state).toBe('interrupted');
      expect(r.reason).toBe('orphan_lot');
      expect(r.orphans).toEqual([{ user: 'twitch:ghost', itemId: 'MISSING', expiresAt: T + 10, quantity: 4 }]);
      expect(reports).toHaveLength(1);
      expect(sweeper.status().state).not.toBe('completed');
      // Nessuna cancellazione, creazione di oggetti, riparazione dei saldi o ripetizione automatica.
      expect(snapshot(w.db)).toBe(before);
      expect(w.store.item('MISSING')).toBeNull();
      expect(w.db.get('SELECT 1 AS x FROM community_inventory WHERE item_id = ?', ['MISSING'])).toBeDefined();
      expect(inventoryVerify(w.db).issues.map((i) => i.code)).toContain('unknown_item');
      // Le letture filtrano comunque le scadenze, senza dipendere dalla pulizia.
      expect(avail(w, 'twitch:a', it.id)).toBe(1);
      expect(w.inv.inventoryOf('twitch:a')?.items.map((h) => h.quantity)).toEqual([1]);
      expect(w.inv.inventoryOf('twitch:ghost')?.items).toEqual([]);
      // Le operazioni su coppie sane continuano.
      expect(ok(use(w, 'twitch:a', it.id, 1)).remaining).toBe(0);
    });

    it('errore imprevisto: stato `failed`, nessuna eccezione', async () => {
      const w = await world();
      const sweeper = new InventoryExpirySweeper(w.inv);
      w.db.close();
      const r = await sweeper.start();
      expect(r.state).toBe('failed');
      expect(r.reason).toBeTruthy();
    });
  });

  describe('modulo Community (server vero)', () => {
    async function seeded(enable: boolean) {
      const dir = tempDir('sf-inv3-app-');
      dirs.push(dir);
      await (await startServer({ dataDir: dir })).close();
      const d = new Database(join(dir, 'streamforge.db'));
      if (enable) d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
      d.run('INSERT INTO community_inventory_items (id, name_key, def, archived_at) VALUES (?, ?, ?, NULL)', ['ITEM1', 'buff', JSON.stringify(def('Buff'))]);
      d.run('INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['seed', 'seed', 'a'.repeat(64), 'grant', 'x', '{}', 500]);
      for (let i = 0; i < 700; i++) {
        d.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, ?)', [`twitch:u${i}`, 'ITEM1', 1000 + i, 1]);
        d.run('INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['seed', `twitch:u${i}`, 'ITEM1', 'Buff', 1000 + i, 1, 1, 500]);
      }
      d.close();
      return dir;
    }
    const lots = (dir: string) => {
      const d = new Database(join(dir, 'streamforge.db'));
      try {
        return { lots: d.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory')!.n, expire: d.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory_ops WHERE kind = 'expire'")!.n };
      } finally {
        d.close();
      }
    };

    it('Community attiva: all’avvio le scadenze si registrano a blocchi, poi il server risponde', async () => {
      const dir = await seeded(true);
      const srv = await startServer({ dataDir: dir });
      try {
        await waitUntil(() => lots(dir).lots === 0, 5000);
        expect(lots(dir).expire).toBe(700);
        const s = await login(srv.base);
        expect((await call(srv.base, s, 'GET', '/api/v1/community')).status).toBe(200);
      } finally {
        await srv.close();
      }
      const d = new Database(join(dir, 'streamforge.db'));
      try {
        expect(inventoryVerify(d).ok).toBe(true);
      } finally {
        d.close();
      }
    });

    it('Community disattivata: nessuna pulizia iniziale', async () => {
      const dir = await seeded(false);
      const srv = await startServer({ dataDir: dir });
      try {
        const s = await login(srv.base);
        expect((await call(srv.base, s, 'GET', '/api/v1/settings')).status).toBeLessThan(500);
        await new Promise((r) => setTimeout(r, 400));
      } finally {
        await srv.close();
      }
      expect(lots(dir)).toEqual({ lots: 700, expire: 0 });
    });
  });
});

// ------------------------------------------------------------------------------------------
describe('F — concorrenza e atomicità', () => {
  const par = <T>(fns: (() => T)[]) => Promise.all(fns.map((f) => Promise.resolve().then(f)));

  it('50 consumi «concorrenti» (una connessione sincrona, esecuzione serializzata): mai oltre la scorta', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 30));
    ok(grant(w, 'twitch:a', it.id, 5, { expiresInSec: 60 }));
    const out = await par(Array.from({ length: 50 }, () => () => use(w, 'twitch:a', it.id, 1)));
    expect(out.filter((o) => o.ok)).toHaveLength(35);
    expect(out.filter((o) => !o.ok).every((o) => !o.ok && o.error === 'insufficient')).toBe(true);
    expect(avail(w, 'twitch:a', it.id)).toBe(0);
    expect(count(w.db, 'community_inventory')).toBe(0);
    verified(w);
  });

  it('50 trasferimenti «concorrenti»: nessun saldo negativo, nessun trasferimento parziale, tetto rispettato', async () => {
    const w = await world();
    const it = w.store.createItem(def('Dono', { transferable: true }));
    knows(w, 'twitch:b');
    ok(grant(w, 'twitch:a', it.id, 15));
    ok(grant(w, 'twitch:a', it.id, 15, { expiresInSec: 3600 }));
    // Il tetto si introduce dopo: nessuna confisca al mittente, vale per le nuove entrate del destinatario.
    w.store.updateItem(it.id, def('Dono', { transferable: true, maxPerUser: 20 }));
    const out = await par(Array.from({ length: 50 }, () => () => w.inv.transfer(auto, { idemKey: k(), from: 'twitch:a', to: 'twitch:b', item: it.id, quantity: 1 })));
    expect(out.filter((o) => o.ok)).toHaveLength(20);
    expect(out.filter((o) => !o.ok).every((o) => !o.ok && o.error === 'limit')).toBe(true);
    expect(avail(w, 'twitch:b', it.id)).toBe(20);
    expect(avail(w, 'twitch:a', it.id)).toBe(10);
    const moves = w.db.all<{ op_id: string; s: number }>('SELECT op_id, SUM(delta) AS s FROM community_inventory_moves WHERE op_id IN (SELECT id FROM community_inventory_ops WHERE kind = \'transfer\') GROUP BY op_id');
    expect(moves).toHaveLength(20);
    expect(moves.every((m) => m.s === 0)).toBe(true);
    verified(w);
  });

  it('stessa chiave «concorrente»: un solo effetto; fingerprint incompatibili: uno vince, l’altro è in conflitto', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const same = await par(Array.from({ length: 10 }, () => () => w.inv.grant(adm, { idemKey: 'C1', user: 'twitch:a', item: it.id, quantity: 2, reason: 'prova' })));
    expect(same.filter((o) => o.ok && !o.duplicate)).toHaveLength(1);
    expect(same.filter((o) => o.ok && o.duplicate)).toHaveLength(9);
    expect(avail(w, 'twitch:a', it.id)).toBe(2);
    const mixed = await par([1, 2, 3, 4].map((q) => () => w.inv.grant(adm, { idemKey: 'C2', user: 'twitch:a', item: it.id, quantity: q, reason: 'prova' })));
    expect(mixed.filter((o) => o.ok)).toHaveLength(1);
    expect(mixed.filter((o) => !o.ok).every((o) => !o.ok && o.error === 'conflict')).toBe(true);
    expect(count(w.db, 'community_inventory_ops')).toBe(2);
    verified(w);
  });

  it('tetto per utente sotto assegnazioni «concorrenti»', async () => {
    const w = await world();
    const it = w.store.createItem(def('Gettone', { maxPerUser: 10 }));
    const out = await par(Array.from({ length: 30 }, () => () => grant(w, 'twitch:a', it.id, 1)));
    expect(out.filter((o) => o.ok)).toHaveLength(10);
    expect(avail(w, 'twitch:a', it.id)).toBe(10);
    verified(w);
  });

  it('contesa reale tra due connessioni: il lock di scrittura respinge la seconda, senza effetti parziali', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 5));
    const dbB = new Database(w.file);
    open.push(dbB);
    dbB.exec('PRAGMA busy_timeout = 0');
    const b = service(dbB, w.clock, w.blocked, []);
    w.db.transaction(() => {
      ok(use(w, 'twitch:a', it.id, 2));
      // La connessione A tiene il lock di scrittura: B non può scrivere.
      expect(() => b.inv.use(auto, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 1 })).toThrow(/locked|busy/i);
      expect(dbB.health.state).toBe('ok');
      expect(dbB.health.depth).toBe(0);
    });
    // Dopo il commit B vede il saldo di A e prosegue; il tetto vale tra connessioni.
    expect(b.inv.availability('twitch:a', it.id)?.quantity).toBe(3);
    expect(ok(b.inv.use(auto, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 3 })).remaining).toBe(0);
    expect(err(use(w, 'twitch:a', it.id, 1))).toBe('insufficient');
    verified(w);
  });

  it('due connessioni alternate sullo stesso tetto', async () => {
    const w = await world();
    const it = w.store.createItem(def('Gettone', { maxPerUser: 5 }));
    const dbB = new Database(w.file);
    open.push(dbB);
    const b = service(dbB, w.clock, w.blocked, []);
    ok(grant(w, 'twitch:a', it.id, 3));
    expect(err(b.inv.grant(adm, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 3, reason: 'prova' }))).toBe('limit');
    ok(b.inv.grant(adm, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 2, reason: 'prova' }));
    expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('limit');
    verified(w);
  });

  it('transazione esterna che fallisce dopo un’operazione inventario; errore recuperabile dentro un savepoint', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    ok(grant(w, 'twitch:a', it.id, 5));
    const before = snapshot(w.db);
    expect(() =>
      w.db.transaction(() => {
        ok(grant(w, 'twitch:b', it.id, 1));
        ok(use(w, 'twitch:a', it.id, 2));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(snapshot(w.db)).toBe(before);
    // Una transazione interna annullata a mano lascia intatta l'esterna.
    w.db.transaction(() => {
      ok(grant(w, 'twitch:c', it.id, 1));
      try {
        w.db.transaction(() => {
          ok(grant(w, 'twitch:d', it.id, 1));
          throw new Error('inner');
        });
      } catch {
        // atteso
      }
      ok(grant(w, 'twitch:e', it.id, 1));
    });
    expect(['c', 'd', 'e'].map((u) => avail(w, `twitch:${u}`, it.id))).toEqual([1, 0, 1]);
    expect(w.db.health.state).toBe('ok');
    verified(w);
  });

  it('esterna con più operazioni inventario e un errore di dominio nel mezzo: restano solo quelle riuscite', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione', { maxPerUser: 2 }));
    w.db.transaction(() => {
      ok(grant(w, 'twitch:a', it.id, 2));
      expect(err(grant(w, 'twitch:a', it.id, 1))).toBe('limit');
      expect(err(grant(w, 'twitch:new', it.id, 5))).toBe('limit');
      ok(use(w, 'twitch:a', it.id, 1));
    });
    expect(avail(w, 'twitch:a', it.id)).toBe(1);
    expect(w.cs.profile('twitch:new')).toBeUndefined();
    expect(count(w.db, 'community_inventory_ops')).toBe(2);
    verified(w);
  });
});

// ------------------------------------------------------------------------------------------
describe('G — letture', () => {
  it('inventario paginato, quantità posseduta e utilizzabile, oggetti non attivi, piattaforme separate', async () => {
    const w = await world();
    const a = w.store.createItem(def('Alfa'));
    const b = w.store.createItem(def('Beta'));
    const c = w.store.createItem(def('Gamma'));
    for (const it of [a, b, c]) ok(grant(w, 'twitch:x', it.id, 2));
    ok(grant(w, 'twitch:x', a.id, 3, { expiresInSec: 100 }));
    ok(grant(w, 'youtube:x', a.id, 9));
    w.store.updateItem(b.id, def('Beta', { enabled: false }));
    w.store.archiveItem(c.id, T);
    const ids = [a.id, b.id, c.id].sort();
    const page1 = w.inv.inventoryOf('TWITCH:X', { limit: 2 })!;
    expect(page1.items.map((h) => h.itemId)).toEqual(ids.slice(0, 2));
    expect(page1.nextAfter).toBe(ids[1]);
    const page2 = w.inv.inventoryOf('twitch:x', { limit: 2, after: page1.nextAfter! })!;
    expect(page2.items.map((h) => h.itemId)).toEqual([ids[2]]);
    expect(page2.nextAfter).toBeNull();
    const all = w.inv.inventoryOf('twitch:x')!.items;
    const byId = Object.fromEntries(all.map((h) => [h.itemId, h]));
    expect(byId[a.id]).toMatchObject({ quantity: 5, usable: 5, active: true, lots: 2, nextExpiry: T + 100_000 });
    expect(byId[b.id]).toMatchObject({ quantity: 2, usable: 0, active: false });
    expect(byId[c.id]).toMatchObject({ quantity: 2, usable: 0, active: false });
    expect(w.inv.inventoryOf('youtube:x')?.items.map((h) => h.quantity)).toEqual([9]);
    expect(w.inv.inventoryOf('x')).toBeNull();
    for (const limit of [0, -1, 1.5, NaN, 501]) expect(() => w.inv.inventoryOf('twitch:x', { limit })).toThrow(InventoryStoreError);
  });

  it('hasItem e disponibilità: falso per oggetti non attivi, separati per piattaforma, quantità richiesta', async () => {
    const w = await world();
    const it = w.store.createItem(def('Chiave'));
    ok(grant(w, 'twitch:a', it.id, 2));
    expect(w.inv.hasItem('twitch:a', 'chiave', 2)).toEqual({ has: true, quantity: 2 });
    expect(w.inv.hasItem('twitch:a', 'chiave', 3)).toEqual({ has: false, quantity: 2 });
    expect(w.inv.hasItem('youtube:a', 'chiave')).toEqual({ has: false, quantity: 0 });
    expect(w.inv.hasItem('twitch:a', 'chiave', 0)).toMatchObject({ has: false });
    expect(w.inv.hasItem('twitch:a', 'nulla')).toEqual({ has: false, quantity: 0 });
    w.store.updateItem(it.id, def('Chiave', { enabled: false }));
    expect(w.inv.hasItem('twitch:a', 'chiave')).toEqual({ has: false, quantity: 2 });
    expect(w.inv.availability('twitch:a', 'chiave')).toMatchObject({ active: false, quantity: 2, usable: 0 });
    expect(w.inv.availability('twitch:a', 'nulla')).toBeNull();
  });

  it('storico e operazioni: riuso delle primitive, paginazione validata', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    for (let i = 0; i < 5; i++) ok(grant(w, 'twitch:a', it.id, 1));
    const p = w.inv.history({ user: 'TWITCH:A', limit: 2 });
    expect(p.entries).toHaveLength(2);
    expect(w.inv.history({ user: 'twitch:a', limit: 2, before: p.nextBefore! }).entries).toHaveLength(2);
    expect(() => w.inv.history({ user: 'nope' })).toThrow(InventoryStoreError);
    for (const bad of [{ limit: 0 }, { limit: NaN }, { limit: 1.5 }, { limit: -3 }, { before: 0 }, { before: NaN }, { before: 1.5 }]) expect(() => w.inv.history(bad)).toThrow(InventoryStoreError);
    expect(w.store.operationsByRef('inesistente')).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------
describe('H — rafforzamento dello store e del verificatore', () => {
  const hex = (i: number) => i.toString(16).padStart(64, '0');
  let m = 0;
  const op = (kind: InventoryOpKind, at = T) => ({ id: `h${++m}`, idemKey: kind === 'expire' ? null : `hk${m}`, fingerprint: kind === 'expire' ? null : hex(m), kind, ref: null, actor: null, reason: '', result: {}, createdAt: at });
  const ch = (user: string, itemId: string, delta: number, expiresAt = 0): InventoryChange => ({ user, itemId, itemName: 'x', expiresAt, delta });
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      if (e instanceof InventoryStoreError) return e.code;
      throw e;
    }
    return null;
  };

  it('segni coerenti con il tipo di operazione', async () => {
    const w = await world();
    const it = w.store.createItem(def('A'));
    w.store.record(op('grant'), [ch('twitch:a', it.id, 5)]);
    const before = snapshot(w.db);
    expect(code(() => w.store.record(op('grant'), [ch('twitch:a', it.id, -1)]))).toBe('invalid');
    expect(code(() => w.store.record(op('purchase'), [ch('twitch:a', it.id, -1)]))).toBe('invalid');
    expect(code(() => w.store.record(op('use'), [ch('twitch:a', it.id, 1)]))).toBe('invalid');
    expect(code(() => w.store.record(op('revoke'), [ch('twitch:a', it.id, 1)]))).toBe('invalid');
    expect(code(() => w.store.record(op('expire'), [ch('twitch:a', it.id, 1, T - 1)]))).toBe('invalid');
    expect(code(() => w.store.record(op('use'), [ch('twitch:a', it.id, -1), ch('twitch:a', it.id, 1, T + HOUR)]))).toBe('invalid');
    expect(snapshot(w.db)).toBe(before);
    expect(code(() => w.store.record(op('use'), [ch('twitch:a', it.id, -2)]))).toBeNull();
  });

  it('un lotto scaduto non si consuma, non si revoca e non si trasferisce; solo `expire` lo registra', async () => {
    const w = await world();
    const it = w.store.createItem(def('A'));
    w.store.record(op('grant'), [ch('twitch:a', it.id, 5, T + HOUR)]);
    const later = T + 2 * HOUR;
    const before = snapshot(w.db);
    for (const kind of ['use', 'revoke'] as const) expect(code(() => w.store.record(op(kind, later), [ch('twitch:a', it.id, -1, T + HOUR)]))).toBe('expired');
    expect(code(() => w.store.record(op('transfer', later), [ch('twitch:a', it.id, -1, T + HOUR), ch('twitch:b', it.id, 1, T + HOUR)]))).toBe('expired');
    // Nemmeno al confine esatto.
    expect(code(() => w.store.record(op('use', T + HOUR), [ch('twitch:a', it.id, -1, T + HOUR)]))).toBe('expired');
    expect(snapshot(w.db)).toBe(before);
    expect(code(() => w.store.record(op('use', T + HOUR - 1), [ch('twitch:a', it.id, -1, T + HOUR)]))).toBeNull();
    w.store.materializeExpired(later);
    expect(inventoryVerify(w.db).ok).toBe(true);
  });

  it('trasferimenti strutturalmente bilanciati: parti, oggetto e scadenze', async () => {
    const w = await world();
    const a = w.store.createItem(def('A'));
    const b = w.store.createItem(def('B'));
    for (const u of ['twitch:a', 'twitch:b', 'twitch:c']) w.store.record(op('grant'), [ch(u, a.id, 9, T + HOUR), ch(u, a.id, 9), ch(u, b.id, 9)]);
    const before = snapshot(w.db);
    const bad: InventoryChange[][] = [
      [ch('twitch:a', a.id, -2), ch('twitch:b', a.id, 3)], // sbilanciato
      [ch('twitch:a', a.id, -2), ch('twitch:b', a.id, 2, T + HOUR)], // scadenze diverse
      [ch('twitch:a', a.id, -2), ch('twitch:b', b.id, 2)], // oggetti diversi
      [ch('twitch:a', a.id, -2), ch('TWITCH:A', a.id, 2)], // stessa parte
      [ch('twitch:a', a.id, -2), ch('twitch:b', a.id, 1), ch('twitch:c', a.id, 1)], // più destinatari
      [ch('twitch:a', a.id, -1), ch('twitch:b', a.id, -1), ch('twitch:c', a.id, 2)], // più mittenti
      [ch('twitch:a', a.id, -2), ch('twitch:b', a.id, 1), ch('twitch:a', a.id, 1)], // ruoli misti
      [ch('twitch:a', a.id, -2)], // senza destinatario
    ];
    for (const c of bad) expect(code(() => w.store.record(op('transfer'), c))).toBe('invalid');
    expect(snapshot(w.db)).toBe(before);
    w.store.record(op('transfer'), [ch('twitch:a', a.id, -2, T + HOUR), ch('twitch:a', a.id, -3), ch('twitch:b', a.id, 2, T + HOUR), ch('twitch:b', a.id, 3)]);
    expect(inventoryVerify(w.db).ok).toBe(true);
  });

  it('parametri numerici di paginazione e blocchi validati; oltre il massimo si limita', async () => {
    const w = await world();
    for (const bad of [0, -1, 1.5, NaN, Infinity, '5' as unknown as number]) {
      expect(code(() => w.store.history({ limit: bad }))).toBe('invalid');
      expect(code(() => w.store.dueLots(T, bad))).toBe('invalid');
      expect(code(() => w.store.materializeExpired(T, { limit: bad }))).toBe('invalid');
      expect(code(() => w.store.holdings('twitch:a', T, { limit: bad }))).toBe('invalid');
    }
    for (const bad of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 2]) expect(code(() => w.store.history({ before: bad }))).toBe('invalid');
    expect(code(() => w.store.history({ limit: 99_999 }))).toBeNull();
    expect(code(() => w.store.dueLots(T, 99_999))).toBeNull();
    expect(code(() => w.store.orphanLots(0))).toBe('invalid');
  });

  it('inventoryVerify segnala un movimento ordinario su un lotto già scaduto (database già corrotto)', async () => {
    const w = await world();
    const it = w.store.createItem(def('A'));
    w.store.record(op('grant'), [ch('twitch:a', it.id, 2, T + HOUR)]);
    expect(inventoryVerify(w.db).ok).toBe(true);
    // Un'uscita ordinaria scritta a mano a un istante successivo alla scadenza.
    w.db.transaction(() => {
      w.db.run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, ref, actor, reason, result, created_at) VALUES ('bad', 'bad', ?, 'use', NULL, NULL, '', '{}', ?)", [hex(999), T + 2 * HOUR]);
      w.db.run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('bad', 'twitch:a', ?, 'A', ?, -1, 1, ?)", [it.id, T + HOUR, T + 2 * HOUR]);
      w.db.run('UPDATE community_inventory SET quantity = 1 WHERE user = ?', ['twitch:a']);
    });
    const r = inventoryVerify(w.db);
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toEqual(['expired_lot_move']);
    expect(r.issues[0]).toMatchObject({ opId: 'bad', user: 'twitch:a', itemId: it.id, expiresAt: T + HOUR });
  });
});

// ------------------------------------------------------------------------------------------
describe('I — contratto e compatibilità', () => {
  it('il testo della migrazione 0003 non è cambiato (dimensione e SHA-256)', () => {
    expect(INVENTORY_MIGRATION.id).toBe('community/0003_inventory');
    expect(Buffer.byteLength(INVENTORY_MIGRATION.sql)).toBe(3283);
    expect(createHash('sha256').update(INVENTORY_MIGRATION.sql).digest('hex')).toBe('f96d6a2805d5042d933bca02f5cb63d9d4d996a38f08c994ab7eb8bcf84c6b42');
  });

  it('ogni scrittura passa da record(): nessun saldo senza movimento e nessuna API di scrittura diretta nel servizio', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    knows(w, 'twitch:b');
    w.store.updateItem(it.id, def('Pozione', { transferable: true }));
    ok(grant(w, 'twitch:a', it.id, 5, { expiresInSec: 60 }));
    ok(grant(w, 'twitch:a', it.id, 5));
    ok(use(w, 'twitch:a', it.id, 2));
    ok(w.inv.transfer(auto, { idemKey: k(), from: 'twitch:a', to: 'twitch:b', item: it.id, quantity: 4 }));
    ok(w.inv.revoke(adm, { idemKey: k(), user: 'twitch:a', item: it.id, quantity: 1, reason: 'prova' }));
    w.clock.t = T + 120_000;
    w.inv.expireBlock();
    verified(w);
    // A runtime il prototype contiene anche i metodi dichiarati `private` in TypeScript: i due elenchi sono
    // distinti e ciascuno è esatto (API pubblica TS / interni), così un metodo nuovo in qualunque categoria fa fallire il test.
    const publicApi = ['grant', 'use', 'revoke', 'transfer', 'inventoryOf', 'availability', 'hasItem', 'history', 'expireBlock', 'expirePairBlock', 'setDrainRequester',
      // Step 4.5.4: nessuna nuova scrittura diretta; `purchase` passa da record() come le altre, il resto sono letture, gestione del contesto d'acquisto e archiviazione del catalogo.
      'purchase', 'beginPurchase', 'endPurchase', 'checkShopGrants', 'deliveredFor', 'shopRewardsReferencing', 'archiveItem',
      // Step 4.5.8a: sola lettura dei lotti attuali.
      'lotsOf'];
    const internal = ['clock', 'mutate', 'settle', 'activeItem', 'take', 'source', 'available', 'purchaseBacked'];
    const methods = Object.getOwnPropertyNames(InventoryService.prototype).filter((n) => n !== 'constructor');
    expect(methods.sort()).toEqual([...publicApi, ...internal].sort());
    expect(publicApi.filter((n) => internal.includes(n))).toEqual([]);
  });

  it('i risultati persistiti contengono nomi storici, quantità, saldi e scadenze assolute', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const g = ok(grant(w, 'twitch:a', it.id, 3, { expiresInSec: 600 }));
    w.store.updateItem(it.id, def('Rinominata'));
    const row = w.store.operation(g.opId)!;
    expect(row.result).toMatchObject({ itemName: 'Pozione', quantity: 3, expiresAt: T + 600_000, balance: 3, lots: [{ expiresAt: T + 600_000, quantity: 3 }] });
    const u = ok(use(w, 'twitch:a', 'rinominata', 1));
    expect(u).toMatchObject({ itemName: 'Rinominata', lots: [{ expiresAt: T + 600_000, quantity: 1 }], remaining: 2 });
    expect(JSON.parse(JSON.stringify(u))).toEqual(w.store.operation(u.opId)!.result);
  });
});

// ------------------------------------------------------------------------------------------
// Step 4.5.3b — drain mirato. Prima della correzione, oltre 20.000 lotti scaduti in una coppia davano
// `busy` per sempre: la mutazione annullava le materializzazioni e nessuno le rifaceva. Le prove sono
// sincrone o a barriera (`whenIdle`, `setImmediate`): nessuna attesa a tempo.
describe('J — drain mirato delle scadenze', { timeout: 60_000 }, () => {
  const rejections: unknown[] = [];
  process.on('unhandledRejection', (e) => void rejections.push(e));
  afterEach(() => {
    expect(rejections).toEqual([]);
  });

  let seq = 0;
  /** Lotti scritti a mano (rapido): una scadenza distinta ciascuno, con il movimento di assegnazione. */
  function seedLots(w: World, user: string, itemId: string, n: number, base = T + 1000): void {
    const id = `seed-${++seq}`;
    w.db.transaction(() => {
      w.db.run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES (?, ?, ?, 'grant', 'seed', '{}', ?)", [id, id, createHash('sha256').update(id).digest('hex'), T]);
      for (let i = 0; i < n; i++) {
        w.db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 1)', [user, itemId, base + i]);
        w.db.run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES (?, ?, ?, 'x', ?, 1, 1, ?)", [id, user, itemId, base + i, T]);
      }
    });
  }
  const late = (w: World) => void (w.clock.t += 10_000_000);
  const dueLots = (w: World, user: string) => w.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory WHERE user = ? AND expires_at > 0 AND expires_at <= ?', [user, w.clock.t])!.n;
  const lotCount = (w: World, user: string) => w.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory WHERE user = ?', [user])!.n;
  const expireOps = (w: World) => w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory_ops WHERE kind = 'expire'")!.n;
  const otherOps = (w: World) => w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory_ops WHERE kind <> 'expire'")!.n;
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const gr = (w: World, key: string, user = 'twitch:whale', item = 'buff') => w.inv.grant(adm, { idemKey: key, user, item, quantity: 1, reason: 'prova' });

  type Hooks = NonNullable<ConstructorParameters<typeof InventoryExpirySweeper>[1]>;
  /** Mondo con uno sweeper e il tracciamento dei blocchi (ordine, sovrapposizioni, profondità di transazione). */
  async function mk(o: InventoryServiceOptions = {}, hooks: Hooks = {}) {
    const w = await world(o);
    const it = w.store.createItem(def('Buff'));
    const sweeper = new InventoryExpirySweeper(w.inv, hooks);
    const log: string[] = [];
    const depths: number[] = [];
    let inflight = 0;
    let maxInflight = 0;
    const trace: { beforePair?: (pair: { user: string; itemId: string }, n: number) => void } = {};
    let pairCalls = 0;
    const track = <R>(tag: string, f: () => R): R => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      log.push(tag);
      depths.push(w.db.health.depth);
      try {
        return f();
      } finally {
        inflight--;
      }
    };
    const eb = w.inv.expireBlock.bind(w.inv);
    const ep = w.inv.expirePairBlock.bind(w.inv);
    w.inv.expireBlock = () => track('G', eb);
    w.inv.expirePairBlock = (pair) => track(`P:${pair.user}`, () => {
      trace.beforePair?.(pair, pairCalls++);
      return ep(pair);
    });
    return { w, it, sweeper, log, depths, trace, maxInflight: () => maxInflight };
  }

  it('confine esatto: 20.000 lotti scaduti si registrano dentro la mutazione (40 blocchi), senza busy', async () => {
    const { w, it, sweeper } = await mk();
    seedLots(w, 'twitch:whale', it.id, 20_000);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    expect(ok(gr(w, 'edge')).balance).toBe(1);
    expect(expireOps(w)).toBe(40);
    expect(lotCount(w, 'twitch:whale')).toBe(1);
    expect(sweeper.drainStatus()).toMatchObject({ accepted: 0, queued: 0, blocks: 0 });
    verified(w);
  });

  it('20.001 lotti, pulizia iniziale già completed: busy senza effetti né lavoro sprecato, drain, retry e replay', async () => {
    const { w, it, sweeper, log } = await mk();
    expect((await sweeper.start()).state).toBe('completed');
    seedLots(w, 'twitch:whale', it.id, 20_001);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    log.length = 0;
    const before = snapshot(w.db);
    const ops = otherOps(w);
    expect(gr(w, 'k1')).toEqual({ ok: false, error: 'busy' });
    // Verifica preliminare: nessuna materializzazione fatta e poi annullata; nessuna scrittura.
    expect(snapshot(w.db)).toBe(before);
    expect(log).toEqual([]);
    // Ripetere subito non fa progressi né accoda un secondo lavoro: il drain non è ancora partito.
    expect(gr(w, 'k1')).toEqual({ ok: false, error: 'busy' });
    expect(sweeper.drainStatus()).toMatchObject({ accepted: 1, duplicates: 1, queued: 1, blocks: 0 });
    await sweeper.whenIdle();
    expect(sweeper.drainStatus()).toMatchObject({ queued: 0, completed: 1, blocks: 41, lots: 20_001, failures: [] });
    expect(log.every((e) => e === 'P:twitch:whale')).toBe(true);
    expect(log).toHaveLength(41);
    expect(dueLots(w, 'twitch:whale')).toBe(0);
    // Il drain registra soltanto scadenze: nessuna operazione di altro tipo, la richiesta non è stata ritentata da sola.
    expect(otherOps(w)).toBe(ops);
    expect(count(w.db, 'community_inventory_ops WHERE idem_key = \'k1\'')).toBe(0);
    // Stessa chiave: ora riesce, una sola operazione, ogni ulteriore retry è un duplicato.
    const done = gr(w, 'k1');
    expect(done).toMatchObject({ ok: true, duplicate: false });
    expect(gr(w, 'k1')).toEqual({ ok: true, duplicate: true, result: ok(done) });
    expect(count(w.db, 'community_inventory_ops WHERE idem_key = \'k1\'')).toBe(1);
    // Nessuna scadenza registrata due volte: un movimento di scadenza per lotto.
    expect(w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id WHERE o.kind = 'expire' AND m.user = 'twitch:whale'")!.n).toBe(20_001);
    // Pulizia iniziale e drain hanno stati distinti.
    expect(sweeper.status()).toMatchObject({ state: 'completed', blocks: 1 });
    verified(w);
  });

  it('richieste duplicate prima e durante il drain: una sola coda, nessun ciclo duplicato (T5)', async () => {
    const { w, it, sweeper, log, maxInflight, trace } = await mk();
    seedLots(w, 'twitch:whale', it.id, 20_001);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    for (let i = 0; i < 10; i++) expect(err(gr(w, `d${i}`))).toBe('busy');
    expect(sweeper.drainStatus()).toMatchObject({ accepted: 1, duplicates: 9, queued: 1 });
    // A drain avviato, tra due blocchi, altre richieste per la stessa coppia si deduplicano.
    trace.beforePair = (_p, n) => {
      // Prima del primo blocco la coppia è ancora oltre il limite e ancora in coda: solo duplicati.
      if (n === 0) for (let i = 0; i < 5; i++) expect(err(gr(w, `m${i}`))).toBe('busy');
    };
    await sweeper.whenIdle();
    expect(sweeper.drainStatus()).toMatchObject({ accepted: 1, duplicates: 14, completed: 1, blocks: 41, queued: 0 });
    expect(log).toHaveLength(41);
    expect(maxInflight()).toBe(1);
    expect(dueLots(w, 'twitch:whale')).toBe(0);
  });

  it('pulizia iniziale ancora in esecuzione: stesso lavoratore, blocchi alternati, nessuna fame (T7)', async () => {
    const { w, it, sweeper, log, maxInflight } = await mk();
    seedLots(w, 'twitch:whale', it.id, 20_001);
    seedLots(w, 'twitch:other', it.id, 3_000, T + 5_000_000);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    late(w);
    const global = sweeper.start();
    expect(err(gr(w, 'k'))).toBe('busy');
    const report = await global;
    await sweeper.whenIdle();
    const firstP = log.findIndex((e) => e.startsWith('P:'));
    const lastG = log.lastIndexOf('G');
    expect(firstP).toBeGreaterThan(-1);
    expect(firstP).toBeLessThan(lastG);
    // Finché la pulizia iniziale lavora, nessuna coppia ottiene due blocchi di fila.
    const head = log.slice(0, lastG + 1);
    for (let i = 1; i < head.length; i++) expect(head[i] === head[i - 1] && head[i] !== 'G').toBe(false);
    expect(maxInflight()).toBe(1);
    expect(report.state).toBe('completed');
    expect(dueLots(w, 'twitch:whale') + dueLots(w, 'twitch:other')).toBe(0);
    expect(gr(w, 'k')).toMatchObject({ ok: true, duplicate: false });
    verified(w);
  });

  it('lotto orfano di un’altra coppia: la pulizia iniziale si interrompe, il drain della coppia sana prosegue (T8)', async () => {
    const reports: SweepReport[] = [];
    const { w, it, sweeper } = await mk({}, { report: (r) => void reports.push(r) });
    w.db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 4)', ['twitch:ghost', 'MISSING', T + 5]);
    seedLots(w, 'twitch:whale', it.id, 20_001);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    const initial = await sweeper.start();
    expect(initial).toMatchObject({ state: 'interrupted', reason: 'orphan_lot', blocks: 0 });
    expect(initial.orphans).toEqual([{ user: 'twitch:ghost', itemId: 'MISSING', expiresAt: T + 5, quantity: 4 }]);
    expect(err(gr(w, 'k'))).toBe('busy');
    await sweeper.whenIdle();
    expect(dueLots(w, 'twitch:whale')).toBe(0);
    expect(gr(w, 'k')).toMatchObject({ ok: true, duplicate: false });
    // La pulizia iniziale non è dichiarata completata; l'orfano è intatto; nessun fallimento dei drain.
    expect(sweeper.status().state).toBe('interrupted');
    expect(reports).toHaveLength(1);
    expect(sweeper.drainStatus().failures).toEqual([]);
    expect(w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory WHERE item_id = 'MISSING'")!.n).toBe(1);
    expect(w.store.item('MISSING')).toBeNull();
    const issues = inventoryVerify(w.db).issues;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => i.user === 'twitch:ghost' || i.user === undefined || i.itemId === 'MISSING')).toBe(true);
  });

  it('errore o corruzione nella coppia richiesta: termina con diagnostica, le altre coppie proseguono (T9)', async () => {
    const failures: string[] = [];
    const { w, it, sweeper, trace } = await mk({ lazyMaxBlocks: 2 }, { reportDrain: (f) => void failures.push(`${f.user}:${f.reason}`) });
    seedLots(w, 'twitch:a', it.id, 1_200);
    w.cs.touch('twitch:a', 'a', T);
    w.db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 2)', ['twitch:ghost', 'MISSING', T + 7]);
    trace.beforePair = (p) => {
      if (p.user === 'twitch:c') throw new Error('guasto simulato');
    };
    late(w);
    // Ordine di coda: orfano, errore generico, coppia sana.
    expect(sweeper.requestDrain({ user: 'twitch:ghost', itemId: 'MISSING' })).toBe('accepted');
    expect(sweeper.requestDrain({ user: 'twitch:c', itemId: it.id })).toBe('accepted');
    expect(err(gr(w, 'k', 'twitch:a'))).toBe('busy');
    await sweeper.whenIdle();
    const st = sweeper.drainStatus();
    expect(failures).toEqual(['twitch:ghost:orphan_lot', 'twitch:c:guasto simulato']);
    expect(st.failures.map((f) => f.reason)).toEqual(['orphan_lot', 'guasto simulato']);
    expect(st.failures[0]!.orphans).toEqual([{ user: 'twitch:ghost', itemId: 'MISSING', expiresAt: T + 7, quantity: 2 }]);
    // Nessun nuovo tentativo automatico: il fallimento si registra una volta e la coda è vuota.
    expect(st).toMatchObject({ queued: 0, completed: 1 });
    expect(dueLots(w, 'twitch:a')).toBe(0);
    expect(gr(w, 'k', 'twitch:a')).toMatchObject({ ok: true, duplicate: false });
    expect(w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory WHERE item_id = 'MISSING'")!.n).toBe(1);
    expect(sweeper.status().state).toBe('idle'); // la pulizia globale non è stata toccata
  });

  it('più coppie accodate: un blocco a turno, tutte arrivano in fondo (T10)', async () => {
    const { w, it, sweeper, log } = await mk({ lazyMaxBlocks: 2 });
    for (const u of ['twitch:a', 'twitch:b', 'twitch:c']) {
      seedLots(w, u, it.id, 1_200);
      w.cs.touch(u, u, T);
    }
    late(w);
    for (const u of ['twitch:a', 'twitch:b', 'twitch:c']) expect(err(gr(w, `k-${u}`, u))).toBe('busy');
    await sweeper.whenIdle();
    expect(log).toEqual(['a', 'b', 'c', 'a', 'b', 'c', 'a', 'b', 'c'].map((x) => `P:twitch:${x}`));
    for (const u of ['twitch:a', 'twitch:b', 'twitch:c']) {
      expect(dueLots(w, u)).toBe(0);
      expect(gr(w, `k-${u}`, u)).toMatchObject({ ok: true, duplicate: false });
    }
    verified(w);
  });

  it('coda piena: rifiuto esplicito e ritentabile, nessuna richiesta accettata persa (T11)', async () => {
    const { w, it, sweeper } = await mk({ lazyMaxBlocks: 2 });
    seedLots(w, 'twitch:whale', it.id, 1_200);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    for (let i = 0; i < DRAIN_QUEUE_LIMIT; i++) expect(sweeper.requestDrain({ user: `twitch:fake${i}`, itemId: 'NOITEM' })).toBe('accepted');
    expect(sweeper.requestDrain({ user: 'twitch:extra', itemId: 'NOITEM' })).toBe('rejected');
    expect(sweeper.requestDrain({ user: 'twitch:fake0', itemId: 'NOITEM' })).toBe('duplicate'); // già in coda: non è un rifiuto
    // Mutazione reale con la coda piena: busy, richiesta rifiutata (conteggiata), nessun effetto.
    const before = snapshot(w.db);
    expect(gr(w, 'k')).toEqual({ ok: false, error: 'busy' });
    expect(snapshot(w.db)).toBe(before);
    expect(sweeper.drainStatus()).toMatchObject({ queued: DRAIN_QUEUE_LIMIT, rejected: 2, accepted: DRAIN_QUEUE_LIMIT });
    await sweeper.whenIdle();
    expect(sweeper.drainStatus()).toMatchObject({ queued: 0, completed: DRAIN_QUEUE_LIMIT, failures: [] });
    expect(dueLots(w, 'twitch:whale')).toBe(1_200); // la coppia non era stata accettata: nessun progresso garantito
    // Ritentabile: la nuova richiesta viene accettata, il drain fa progressi e la stessa chiave riesce.
    expect(gr(w, 'k')).toEqual({ ok: false, error: 'busy' });
    await sweeper.whenIdle();
    expect(gr(w, 'k')).toMatchObject({ ok: true, duplicate: false });
    verified(w);
  });

  it('busy dentro una transazione esterna: il drain non scrive finché è aperta, e non dipende dal suo rollback (T12–T14)', async () => {
    const { w, it, sweeper, depths } = await mk({ lazyMaxBlocks: 2 });
    seedLots(w, 'twitch:whale', it.id, 1_200);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    const before = snapshot(w.db);
    let inner: InventoryOutcome<unknown> | undefined;
    expect(() =>
      w.db.transaction(() => {
        ok(gr(w, 'ok-1', 'twitch:small'));
        inner = gr(w, 'k');
        // Dentro la transazione: richiesta accodata, nessuna scrittura del drain, nessun effetto parziale della mutazione.
        expect(sweeper.drainStatus()).toMatchObject({ queued: 1, blocks: 0 });
        expect(expireOps(w)).toBe(0);
        expect(lotCount(w, 'twitch:whale')).toBe(1_200);
        expect(count(w.db, 'community_inventory_ops WHERE idem_key = \'k\'')).toBe(0);
        throw new Error('acquisto annullato');
      }),
    ).toThrow('acquisto annullato');
    expect(inner).toEqual({ ok: false, error: 'busy' });
    expect(snapshot(w.db)).toBe(before);
    expect(w.cs.profile('twitch:small')).toBeUndefined();
    // Il rollback dell'acquisto non cancella la richiesta di pulizia: le scadenze si registrano dopo.
    await sweeper.whenIdle();
    expect(dueLots(w, 'twitch:whale')).toBe(0);
    expect(expireOps(w)).toBeGreaterThan(0);
    expect(depths.every((d) => d === 0)).toBe(true);
    // Più savepoint annidati: busy catturato dal chiamante, l'esterna prosegue e conserva solo il resto.
    seedLots(w, 'twitch:whale', it.id, 1_200, T + 20_000_000);
    late(w);
    late(w);
    let nested: InventoryOutcome<unknown> | undefined;
    w.db.transaction(() => {
      ok(gr(w, 'ok-2', 'twitch:small'));
      w.db.transaction(() => w.db.transaction(() => void (nested = gr(w, 'k2'))));
      expect(expireOps(w)).toBe(expireOps(w));
    });
    expect(nested).toEqual({ ok: false, error: 'busy' });
    expect(avail(w, 'twitch:small', it.id)).toBe(1);
    await sweeper.whenIdle();
    expect(gr(w, 'k2')).toMatchObject({ ok: true, duplicate: false });
    verified(w);
  });

  it('stop prima dell’avvio differito, richieste dopo lo stop, nuovo start (T15, T18)', async () => {
    const { w, it, sweeper } = await mk({ lazyMaxBlocks: 2 });
    seedLots(w, 'twitch:whale', it.id, 1_200);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    expect(err(gr(w, 'k'))).toBe('busy');
    expect(sweeper.drainStatus().queued).toBe(1);
    await sweeper.stop(); // prima che `setImmediate` abbia potuto far partire il lavoro
    expect(sweeper.drainStatus()).toMatchObject({ queued: 0, blocks: 0 });
    expect(expireOps(w)).toBe(0);
    await tick();
    await tick();
    expect(expireOps(w)).toBe(0);
    // Fermo: richieste rifiutate, esplicite, ritentabili.
    expect(err(gr(w, 'k'))).toBe('busy');
    expect(sweeper.drainStatus().rejected).toBe(1);
    // Nuovo start: ricomincia (la pulizia iniziale registra anche questa coppia) e dopo si accodano ancora drain.
    expect((await sweeper.start()).state).toBe('completed');
    expect(dueLots(w, 'twitch:whale')).toBe(0);
    const it2 = w.store.createItem(def('Dopo'));
    seedLots(w, 'twitch:whale', it2.id, 1_200, w.clock.t + 1000);
    late(w);
    expect(err(gr(w, 'k3', 'twitch:whale', it2.id))).toBe('busy');
    expect(sweeper.drainStatus().accepted).toBe(2);
    await sweeper.whenIdle();
    expect(gr(w, 'k3', 'twitch:whale', it2.id)).toMatchObject({ ok: true, duplicate: false });
    expect(gr(w, 'k', 'twitch:whale')).toMatchObject({ ok: true, duplicate: false });
    verified(w);
  });

  it('stop tra due blocchi: il blocco in corso finisce, la coda è scartata, ripartenza pulita (T16, T21)', async () => {
    let stopped: Promise<void> | undefined;
    let stops = 0;
    const holder: { s?: InventoryExpirySweeper } = {};
    const { w, it, sweeper } = await mk({}, { yield: async () => { if (stops++ === 0) stopped = holder.s!.stop(); await tick(); } });
    holder.s = sweeper;
    seedLots(w, 'twitch:whale', it.id, 20_001);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    expect(err(gr(w, 'k'))).toBe('busy');
    await sweeper.whenIdle();
    await stopped;
    expect(sweeper.drainStatus()).toMatchObject({ blocks: 1, queued: 0, completed: 0 });
    expect(dueLots(w, 'twitch:whale')).toBe(20_001 - 500);
    verified(w); // interrotto ma coerente
    // Le letture restano corrette con la pulizia incompleta.
    expect(avail(w, 'twitch:whale', it.id)).toBe(0);
    expect(sweeper.requestDrain({ user: 'twitch:whale', itemId: it.id })).toBe('rejected'); // fermo: rifiutata, ritentabile
    await sweeper.start(); // riparte: la pulizia iniziale chiude il resto
    expect(dueLots(w, 'twitch:whale')).toBe(0);
    expect(gr(w, 'k')).toMatchObject({ ok: true, duplicate: false });
    verified(w);
  });

  it('nessun accesso al database dopo lo stop e la chiusura (T17)', async () => {
    const { w, it, sweeper } = await mk({ lazyMaxBlocks: 2 });
    seedLots(w, 'twitch:whale', it.id, 1_200);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    expect(err(gr(w, 'k'))).toBe('busy');
    await sweeper.stop();
    w.db.close();
    for (let i = 0; i < 5; i++) await tick();
    expect(sweeper.drainStatus()).toMatchObject({ queued: 0, blocks: 0, failures: [] });
    expect(sweeper.status().state).toBe('idle');
  });

  it('Community disattivato: senza sweeper nessun lavoro differito, busy resta busy e nulla si scrive (T19)', async () => {
    const w = await world({ lazyMaxBlocks: 2 }); // nessuno sweeper: è ciò che accade quando il modulo non è avviato
    const it = w.store.createItem(def('Buff'));
    seedLots(w, 'twitch:whale', it.id, 1_200);
    w.cs.touch('twitch:whale', 'whale', T);
    late(w);
    const before = snapshot(w.db);
    expect(err(gr(w, 'k'))).toBe('busy');
    for (let i = 0; i < 5; i++) await tick();
    expect(snapshot(w.db)).toBe(before);
    expect(expireOps(w)).toBe(0);
  });

  it('variazione del clock tra i blocchi: mai registrato un lotto ancora disponibile (T20)', async () => {
    let first = true;
    const holder: { w?: World } = {};
    const { w, it, sweeper } = await mk({ lazyMaxBlocks: 2 }, { yield: async () => { if (first) { first = false; holder.w!.clock.t = T + 1000 + 1499; } await tick(); } });
    holder.w = w;
    seedLots(w, 'twitch:whale', it.id, 3_000);
    w.cs.touch('twitch:whale', 'whale', T);
    w.clock.t = T + 1000 + 2999; // tutti scaduti
    expect(err(gr(w, 'k'))).toBe('busy');
    await sweeper.whenIdle();
    // Dopo il primo blocco l'orologio è tornato indietro: restano solo i lotti non ancora scaduti a quell'istante.
    expect(w.clock.t).toBe(T + 1000 + 1499);
    expect(dueLots(w, 'twitch:whale')).toBe(0);
    expect(lotCount(w, 'twitch:whale')).toBe(1_500);
    expect(avail(w, 'twitch:whale', it.id)).toBe(1_500);
    expect(w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id WHERE o.kind = 'expire' AND m.expires_at > m.created_at")!.n).toBe(0);
    verified(w);
    // L'orologio torna avanti: gli altri lotti maturano, la coppia è di nuovo oltre il limite, il drain li chiude.
    w.clock.t = T + 1000 + 2999;
    expect(err(gr(w, 'k'))).toBe('busy');
    await sweeper.whenIdle();
    expect(gr(w, 'k')).toMatchObject({ ok: true, duplicate: false });
    verified(w);
  });
});

// ------------------------------------------------------------------------------------------
describe('assegnazione esplicitamente senza scadenza (Step 4.6.2b.2, D-92)', () => {
  const base = { user: 'twitch:a', item: 'pozione', quantity: 2, reason: 'prova' };
  // Impronte prodotte eseguendo il servizio precedente a questo step (sha256 f6be98ed…) sulle stesse richieste: valori letterali, non ricalcolati.
  const HISTORY = [
    ['automazione, durata omessa', auto, {}, '91c99d5deefb4846b29008bdcb41e96a514af3a2b4d1f28e28b8fa9619c3cafe', HOUR],
    ['automazione, durata esplicita', auto, { expiresInSec: 60 }, '58e146a8ad658b48b39c442ae0e3a02845965105802463bd8b86b9b9aed84a84', 60_000],
    ['amministratore, durata omessa', adm, {}, '6abfeaf763fe0e2ca523bed20e01e560693e05aa6573c12d6ed0686c0ededb5f', HOUR],
    ['amministratore, durata esplicita', adm, { expiresInSec: 60 }, '13357aee500162f5ec54309d3441d94762b6dc518f8246f1d0d8b6191deee8f5', 60_000],
    ['amministratore, scadenza assoluta', adm, { expiresAt: T + 5000 }, 'df826faca42b969786d0dd2de418b8318cdf249fde743dda843547d814011ed0', 5000],
  ] as const;

  it('omessa = catalogo, numero = durata, null = senza scadenza con qualunque catalogo', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione', { ttlSec: 3600 }));
    const exp = (extra: Partial<GrantInput>) => ok(grant(w, 'twitch:a', 'pozione', 1, extra, auto)).expiresAt;
    expect([exp({}), exp({ expiresInSec: 60 }), exp({ expiresInSec: null })]).toEqual([T + HOUR, T + 60_000, 0]);
    w.store.updateItem(it.id, def('Pozione'));
    expect([exp({}), exp({ expiresInSec: 60 }), exp({ expiresInSec: null })]).toEqual([0, T + 60_000, 0]);
    // Un lotto permanente resta uno solo, quello già usato dall'inventario, e si consuma per ultimo.
    expect(lotsOf(w, 'twitch:a', it.id).sort((a, b) => a[0]! - b[0]!)).toEqual([[0, 3], [T + 60_000, 2], [T + HOUR, 1]]);
    ok(use(w, 'twitch:a', it.id, 3));
    expect(lotsOf(w, 'twitch:a', it.id)).toEqual([[0, 3]]);
    verified(w);
  });

  it('valori non validi: invalid, senza scritture; per un amministratore anche null, come prima', async () => {
    const w = await world();
    w.store.createItem(def('Pozione'));
    const before = snapshot(w.db);
    for (const v of [0, -1, 1.5, Number.NaN, Infinity, 8_640_000_000_001, '60', '', true, {}, []]) expect(err(grant(w, 'twitch:a', 'pozione', 1, { expiresInSec: v as number }, auto)), String(v)).toBe('invalid');
    expect(err(grant(w, 'twitch:a', 'pozione', 1, { expiresInSec: null }))).toBe('invalid');
    expect(err(grant(w, 'twitch:a', 'pozione', 1, { expiresInSec: null, expiresAt: T + 1 }))).toBe('invalid');
    expect(err(grant(w, 'twitch:a', 'pozione', 1, { expiresInSec: null, expiresAt: T + 1 }, auto))).toBe('forbidden');
    expect(err(grant(w, 'twitch:a', 'pozione', 1, { expiresInSec: null }, viewerContext('twitch:a')))).toBe('forbidden');
    expect(snapshot(w.db)).toBe(before);
  });

  it.each(HISTORY)('operazione storica (%s): stessa impronta, riconosciuta dopo riavvio e modifica del catalogo', async (_n, ctx, extra, fingerprint, ttl) => {
    const w = await world();
    const it = w.store.createItem(def('Pozione', { ttlSec: 3600 }));
    // La riga è scritta con l'impronta letterale, come la conserva un database esistente.
    const actor = ctx === adm ? 'admin' : 'automation:act1';
    const result = { v: 1, kind: 'grant', opId: 'storica', itemId: it.id, itemName: 'Pozione', user: 'twitch:a', quantity: 2, expiresAt: T + ttl };
    w.store.record({ id: 'storica', idemKey: 'chiave', fingerprint, kind: 'grant', ref: null, actor, reason: 'prova', result, createdAt: T }, [{ user: 'twitch:a', itemId: it.id, itemName: 'Pozione', expiresAt: T + ttl, delta: 2 }]);
    w.store.updateItem(it.id, def('Pozione', { ttlSec: null }));
    const before = snapshot(w.db);
    w.db.close();
    const db = new Database(w.file);
    open.push(db);
    const s = service(db, { t: T + 1000 }, w.blocked, w.audits);
    expect(s.inv.grant(ctx, { idemKey: 'chiave', ...base, ...extra })).toEqual({ ok: true, duplicate: true, result });
    // Con la stessa chiave, chiedere «senza scadenza» è un'altra richiesta.
    expect(err(s.inv.grant(auto, { idemKey: 'chiave', ...base, expiresInSec: null }))).toBe('conflict');
    expect(snapshot(db)).toBe(before);
    // Una richiesta nuova e identica produce ancora la stessa impronta.
    const again = ok(s.inv.grant(ctx, { idemKey: 'nuova', ...base, ...extra }));
    expect(s.store.operation(again.opId)!.fingerprint).toBe(fingerprint);
  });

  it('senza scadenza: impronta propria, ripetizione dopo riavvio, conflitto con le altre durate', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione'));
    const g: GrantInput = { idemKey: 'P1', ...base, expiresInSec: null };
    const first = ok(w.inv.grant(auto, g));
    const fp = w.store.operation(first.opId)!.fingerprint;
    expect(HISTORY.map((h) => h[3])).not.toContain(fp);
    w.store.updateItem(it.id, def('Pozione', { ttlSec: 60 }));
    const before = snapshot(w.db);
    w.db.close();
    const db = new Database(w.file);
    open.push(db);
    const s = service(db, { t: T + HOUR }, w.blocked, w.audits);
    expect(s.inv.grant(auto, g)).toEqual({ ok: true, duplicate: true, result: first });
    for (const extra of [{}, { expiresInSec: 60 }]) expect(err(s.inv.grant(auto, { idemKey: 'P1', ...base, ...extra }))).toBe('conflict');
    expect(snapshot(db)).toBe(before);
    expect(inventoryVerify(db)).toEqual({ ok: true, issues: [], truncated: false });
  });

  it('controlli invariati: blocco, oggetto spento o archiviato, quantità, limite per utente, profilo e audit', async () => {
    const w = await world();
    const it = w.store.createItem(def('Pozione', { ttlSec: 60, maxPerUser: 2 }));
    const off = w.store.createItem(def('Spento', { enabled: false }));
    const arch = w.store.createItem(def('Archiviato'));
    w.store.archiveItem(arch.id, T);
    const g = (item: string, quantity: number) => err(grant(w, 'twitch:a', item, quantity, { expiresInSec: null }, auto));
    const before = snapshot(w.db);
    expect([g(off.id, 1), g(arch.id, 1), g('nessuno', 1), g(it.id, 3), g(it.id, 0), g(it.id, INVENTORY_LIMITS.maxGrant + 1)]).toEqual(['disabled', 'disabled', 'not_found', 'limit', 'invalid', 'invalid']);
    w.blocked.add('twitch:a');
    expect(g(it.id, 1)).toBe('blocked');
    expect(snapshot(w.db)).toBe(before);
    w.blocked.clear();
    expect(ok(grant(w, 'twitch:a', it.id, 2, { expiresInSec: null }, auto))).toMatchObject({ kind: 'grant', expiresAt: 0, lots: [{ expiresAt: 0, quantity: 2 }], balance: 2 });
    expect(g(it.id, 1)).toBe('limit');
    expect(w.audits).toEqual([]);
    verified(w);
  });
});
