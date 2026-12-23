import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SUBACTION_CATALOG, automationRequires, automationV020Report, type InventoryItemDef, type Platform } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { InventoryService, automationContext } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { CommunityStore } from '../src/modules/community/store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.5 — sotto-azioni Community dell'inventario (D-68, D-73). Server reale su database temporaneo,
// motore Automation vero (trigger, nuovi tentativi, riavvio), SQLite reale. L'orologio è quello di sistema:
// le scadenze brevi usano secondi reali; gli scenari «oltre 20.000 lotti» scrivono righe già scadute.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const cstore = () => new CommunityStore(db());
/** Servizio sullo stesso database, per le prove dirette sulle chiavi (stesse regole del modulo). */
const service = () =>
  new InventoryService(new InventoryStore(db()), {
    now: () => Date.now(),
    blocked: (p, l) => blocked.has(`${p}:${l}`),
    knownUser: (u) => cstore().profile(u) !== undefined,
    ensureProfile: (u, name, now) => void cstore().touch(u, name, now),
    audit: () => {},
    redemption: () => null,
  });
const istore = () => new InventoryStore(db());
const idef = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });

type Run = { id: string; status: string; attempt: number; source: string; args: string };
const runs = (actionId: string) => db().all<Run>('SELECT id, status, attempt, source, args FROM automation_runs WHERE action_id = ? ORDER BY attempt, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
/** Argomenti visibili delle esecuzioni (come li espone l'API): l'identità dell'avvio (`__actor`) è riservata e resta fuori. */
const finalArgs = (actionId: string) => runs(actionId).map((r) => {
  const a = JSON.parse(r.args) as Record<string, unknown>;
  delete a.__actor;
  return a;
});
/** Identità conservata nella riga di ogni esecuzione (solo il server la scrive). */
const storedActors = (actionId: string) => runs(actionId).map((r) => (JSON.parse(r.args) as Record<string, unknown>).__actor);
const lastArgs = (actionId: string) => finalArgs(actionId).at(-1)!;
const col = (actionId: string, name: string) => finalArgs(actionId).map((x) => x[name]);
const key = (op: string, actionId: string, nodeId: string, n = 1, run = runs(actionId)[0]!.id) => `${op}:sa:${run}:${actionId}:${nodeId}:${n}`;

const node = (id: string, type: string, params: Record<string, unknown>, children?: unknown[]) => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });
/** Sotto-azione che fallisce sempre: provoca i nuovi tentativi. */
const failing = node('boom', 'core.fail', { message: 'errore di prova' });

async function inject<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
}
const created: string[] = [];
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { queueId: 'default', retryDelayMs: 100, ...body });
  expect(r.status).toBe(201);
  created.push(r.body.id);
  return r.body.id;
}
async function manualRun(actionId: string, args: Record<string, string> = {}): Promise<void> {
  expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${actionId}/run`, { args })).status).toBe(202);
}
let extKey = '';
async function extRun(actionId: string, args: Record<string, string> = {}): Promise<void> {
  const r = await srv.sf.app.inject({ method: 'POST', url: `/api/ext/v1/actions/${actionId}/run`, headers: { authorization: `Bearer ${extKey}` }, payload: { args } });
  expect(r.statusCode).toBe(202);
}
let seq = 0;
const follow = (login2: string) => srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: `p455-${++seq}`, user: { id: login2, login: login2, displayName: login2 }, data: {} });
async function restart(): Promise<void> {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => blocked.has(`${p}:${l}`) };
}
/** Un'esecuzione manuale, attesa fino alla fine. */
async function runOnce(nodes: unknown[], args: Record<string, string> = {}, extra: Record<string, unknown> = {}): Promise<string> {
  const a = await action({ name: `p455-${++seq}`, subActions: nodes, ...extra });
  await manualRun(a, args);
  await waitUntil(settled(a, 1), 10_000);
  return a;
}

const known = (user: string) => cstore().touch(user, user.split(':')[1]!, Date.now());
/** Quantità disponibili (non scadute) di un oggetto per un utente, dalla tabella dei lotti. */
const qty = (user: string, itemId: string) => db().get<{ q: number | null }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE user = ? AND item_id = ? AND (expires_at = 0 OR expires_at > ?)', [user, itemId, Date.now()])?.q ?? 0;
const lots = (user: string, itemId: string) => db().all<{ expires_at: number; quantity: number }>('SELECT expires_at, quantity FROM community_inventory WHERE user = ? AND item_id = ? AND quantity > 0 ORDER BY expires_at', [user, itemId]);
const ops = (kind?: string) => db().all<{ id: string; idem_key: string; kind: string; actor: string; ref: string | null; result: string }>(`SELECT id, idem_key, kind, actor, ref, result FROM community_inventory_ops ${kind ? `WHERE kind = '${kind}'` : ''} ORDER BY rowid`);
const nOps = () => db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_ops')!.n;
const nMoves = () => db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_moves')!.n;
const snapshot = () => JSON.stringify([db().all('SELECT * FROM community_inventory ORDER BY user, item_id, expires_at'), nOps(), nMoves()]);
const verified = () => expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
/** Utenti bloccati (per piattaforma:login) dalla politica della chat. */
const blocked = new Set<string>();

beforeAll(async () => {
  dir = tempDir('sf-p455-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  expect((await inject('PUT', '/api/v1/community/settings', { earning: { enabled: false }, games: { enabled: false } })).status).toBe(200);
  const k = await inject<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'p455', scopes: ['actions:run'] });
  expect(k.status).toBe(201);
  extKey = k.body.key;
  srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => blocked.has(`${p}:${l}`) };
});
afterEach(async () => {
  blocked.clear();
  for (const id of created.splice(0)) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

// ------------------------------------------------------------------------------------------
describe('A — registrazione e validazione', () => {
  const TYPES = ['community.give_item', 'community.use_item', 'community.transfer_item', 'community.get_inventory', 'community.has_item'];

  it('le cinque sub-action sono nel catalogo condiviso, registrate nel motore, con default e nessun parametro `once`', () => {
    const engine = srv.sf.modules.automation.engine as unknown as { handlers?: Map<string, unknown>; has?: (t: string) => boolean };
    for (const t of TYPES) {
      const d = SUBACTION_CATALOG.find((x) => x.type === t)!;
      expect(d, t).toBeTruthy();
      expect(d).toMatchObject({ category: 'Community', requires: 'community' });
      expect(d.params.some((p) => p.key === 'once')).toBe(false);
      if (engine.has) expect(engine.has(t)).toBe(true);
    }
    const def = (t: string) => Object.fromEntries(SUBACTION_CATALOG.find((x) => x.type === t)!.params.map((p) => [p.key, p.default]));
    expect(def('community.give_item')).toMatchObject({ user: '%userLogin%', quantity: '1' });
    expect(def('community.use_item')).toMatchObject({ user: '%userLogin%', quantity: '1' });
    expect(def('community.transfer_item')).toMatchObject({ from: '%userLogin%', quantity: '1' });
    expect(def('community.get_inventory')).toMatchObject({ into: 'inventory', limit: 10 });
    expect(def('community.has_item')).toMatchObject({ quantity: '1' });
  });

  it('effetti dichiarati: le tre mutanti sono `state` (saltate in simulazione), le due letture `none`', async () => {
    const { subActionEffect } = await import('@streamforge/shared');
    for (const t of ['community.give_item', 'community.use_item', 'community.transfer_item']) expect(subActionEffect(t)).toBe('state');
    for (const t of ['community.get_inventory', 'community.has_item']) expect(subActionEffect(t)).toBe('none');
  });

  it('salvataggio, rilettura e duplicazione conservano parametri e tipi (anche `once:false` importato, ignorato)', async () => {
    const it1 = istore().createItem(idef('Valida'));
    const nodes = [node('g', 'community.give_item', { user: 'twitch:v1', item: it1.id, quantity: '2', once: false }), node('t', 'community.transfer_item', { from: 'twitch:v1', to: 'twitch:v2', item: it1.id })];
    const a = await action({ name: 'validazione', subActions: nodes });
    const got = await inject<{ subActions: { type: string; params: Record<string, unknown> }[] }>('GET', `/api/v1/automation/actions/${a}`);
    expect(got.body.subActions.map((n) => n.type)).toEqual(['community.give_item', 'community.transfer_item']);
    expect(got.body.subActions[0]!.params).toMatchObject({ item: it1.id, quantity: '2' });
    // tipo sconosciuto → rifiutato (nessun tipo Inventory «silenziosamente» perso)
    expect((await inject('POST', '/api/v1/automation/actions', { name: 'x', queueId: 'default', subActions: [node('z', 'community.inventory_fantasma', {})] })).status).toBe(400);
    // `once:false` non disattiva l'idempotenza: due esecuzioni dello stesso nodo (un tentativo ripetuto) non duplicano
    known('twitch:v1');
    const b = await action({ name: 'once ignorato', maxAttempts: 2, subActions: [node('g', 'community.give_item', { user: 'twitch:v1', item: it1.id, quantity: '1', once: false }), failing] });
    await manualRun(b);
    await waitUntil(settled(b, 2), 10_000);
    expect(qty('twitch:v1', it1.id)).toBe(1);
    expect(col(b, 'itemDuplicate')).toEqual([false, true]);
  });

  it('«senza scadenza» esplicito resta interno: né `give_item` né l’API amministrativa lo possono chiedere (Step 4.6.2b.2)', async () => {
    const it1 = istore().createItem(idef('Solo interno', { ttlSec: 3600 }));
    known('twitch:q2');
    const bad = await runOnce([node('g', 'community.give_item', { user: 'twitch:q2', item: it1.id, expiresInSec: 'null' })]);
    expect(lastArgs(bad)).toMatchObject({ itemOk: false, itemError: 'invalid' });
    // Vuoto o null nel parametro = durata del catalogo, come prima.
    for (const v of ['', null]) {
      const a = await runOnce([node('g', 'community.give_item', { user: 'twitch:q2', item: it1.id, expiresInSec: v })]);
      expect(lastArgs(a)).toMatchObject({ itemOk: true });
    }
    expect(lots('twitch:q2', it1.id).reduce((n, l) => n + l.quantity, 0)).toBe(2);
    expect(lots('twitch:q2', it1.id).every((l) => l.expires_at > Date.now())).toBe(true);
    const before = snapshot();
    const r = await inject('POST', '/api/v1/community/profiles/twitch:q2/inventory/adjust', { op: 'grant', item: it1.id, quantity: 1, reason: 'prova', requestId: 'req-permanente-1', expiresInSec: null });
    expect(r.status).toBe(400);
    expect(snapshot()).toBe(before);
  });

  it('quantità non valide (0, negativa, frazionaria, > 10.000, non numerica), TTL non valido, riferimenti mancanti: `invalid`/`not_found`, nessun effetto', async () => {
    const it1 = istore().createItem(idef('Quantita'));
    known('twitch:q1');
    const before = snapshot();
    for (const q of ['0', '-1', '1.5', '10001', 'abc', '1e3']) {
      const a = await runOnce([node('g', 'community.give_item', { user: 'twitch:q1', item: it1.id, quantity: q })]);
      expect([q, lastArgs(a).itemOk, lastArgs(a).itemError]).toEqual([q, false, 'invalid']);
    }
    for (const t of ['0', '-5', '1.5', 'x']) {
      const a = await runOnce([node('g', 'community.give_item', { user: 'twitch:q1', item: it1.id, expiresInSec: t })]);
      expect([t, lastArgs(a).itemError]).toEqual([t, 'invalid']);
    }
    const missing = await runOnce([node('g', 'community.give_item', { user: 'twitch:q1', item: 'non-esiste' })]);
    expect(lastArgs(missing)).toMatchObject({ itemOk: false, itemError: 'not_found', itemQuantity: 0, inventoryItemName: '' });
    const empty = await runOnce([node('g', 'community.give_item', { user: 'twitch:q1', item: '' })]);
    expect(lastArgs(empty).itemError).toBe('invalid');
    expect(snapshot()).toBe(before);
  });

  it('prefisso `into` non valido o riservato: il nodo fallisce prima di scrivere argomenti', async () => {
    for (const into of ['1abc', 'a-b', 'inventory1', 'user', 'input', 'x'.repeat(40), '__priv']) {
      const a = await runOnce([node('i', 'community.get_inventory', { user: 'twitch:p1', into })]);
      const r = runs(a)[0]!;
      expect([into.slice(0, 12), r.status]).toEqual([into.slice(0, 12), 'failed']);
    }
  });
});

// ------------------------------------------------------------------------------------------
describe('B — Give Item', () => {
  it('assegnazione valida: lotto, argomenti dal risultato effettivo, operazione legata all’azione e all’esecuzione reali', async () => {
    const it1 = istore().createItem(idef('Pozione'));
    const a = await runOnce([node('g', 'community.give_item', { user: 'twitch:b1', item: 'pozione', quantity: '3', reason: 'premio %userLogin%' })], { userLogin: 'b1' });
    expect(lastArgs(a)).toMatchObject({ itemOk: true, itemDuplicate: false, itemError: '', itemQuantity: 3, inventoryItemName: 'Pozione' });
    expect(qty('twitch:b1', it1.id)).toBe(3);
    const op = ops('grant').find((o) => o.idem_key === key('invgive', a, 'g'))!;
    expect(op).toMatchObject({ actor: `automation:${a}`, ref: runs(a)[0]!.id });
    expect(JSON.parse(op.result)).toMatchObject({ source: { context: 'automation', actionId: a, runId: runs(a)[0]!.id }, itemName: 'Pozione', quantity: 3 });
    verified();
  });

  it('TTL del catalogo, override esplicito e oggetto permanente', async () => {
    const perm = istore().createItem(idef('Permanente'));
    const temp = istore().createItem(idef('Temporaneo', { ttlSec: 600 }));
    const a = await runOnce([
      node('p', 'community.give_item', { user: 'twitch:b2', item: perm.id }),
      node('t', 'community.give_item', { user: 'twitch:b2', item: temp.id }),
      node('o', 'community.give_item', { user: 'twitch:b2', item: perm.id, expiresInSec: '120' }),
    ]);
    const t0 = runs(a)[0]!;
    expect(lots('twitch:b2', perm.id).map((l) => (l.expires_at === 0 ? 'perm' : 'ttl'))).toEqual(['perm', 'ttl']);
    const tl = lots('twitch:b2', temp.id);
    expect(tl).toHaveLength(1);
    expect(tl[0]!.expires_at).toBeGreaterThan(Date.now() + 590_000);
    expect(tl[0]!.expires_at).toBeLessThanOrEqual(Date.now() + 600_000);
    const ov = lots('twitch:b2', perm.id).find((l) => l.expires_at > 0)!;
    expect(ov.expires_at).toBeGreaterThan(Date.now() + 110_000);
    expect(ov.expires_at).toBeLessThanOrEqual(Date.now() + 120_000);
    expect(t0.status).toBe('done');
    verified();
  });

  it('utente bloccato, oggetto disattivato o archiviato, cap raggiunto: errori di dominio senza effetti', async () => {
    const dis = istore().createItem(idef('Spento', { enabled: false }));
    const arch = istore().createItem(idef('Archiviato'));
    istore().archiveItem(arch.id, Date.now());
    const capped = istore().createItem(idef('Limitato', { maxPerUser: 2 }));
    const ok = istore().createItem(idef('Libero'));
    known('twitch:b3');
    const before = snapshot();
    const cases: [string, string, string][] = [
      [dis.id, 'twitch:b3', 'disabled'],
      [arch.id, 'twitch:b3', 'disabled'],
    ];
    for (const [item, user, err] of cases) expect(lastArgs(await runOnce([node('g', 'community.give_item', { user, item })])).itemError).toBe(err);
    expect(lastArgs(await runOnce([node('g', 'community.give_item', { user: 'twitch:b3', item: capped.id, quantity: '3' })])).itemError).toBe('limit');
    blocked.add('twitch:b3');
    expect(lastArgs(await runOnce([node('g', 'community.give_item', { user: 'twitch:b3', item: ok.id })])).itemError).toBe('blocked');
    expect(snapshot()).toBe(before);
    blocked.clear();
    const fine = await runOnce([node('g', 'community.give_item', { user: 'twitch:b3', item: capped.id, quantity: '2' }), node('g2', 'community.give_item', { user: 'twitch:b3', item: capped.id })]);
    expect(col(fine, 'itemError')).toEqual(['limit']);
    expect(qty('twitch:b3', capped.id)).toBe(2);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('C — Use Item', () => {
  it('consumo FEFO su più lotti; esito dal risultato; nessun effetto se insufficiente', async () => {
    const it1 = istore().createItem(idef('Mela'));
    const a = await runOnce([
      node('g1', 'community.give_item', { user: 'twitch:c1', item: it1.id, quantity: '2', expiresInSec: '7200' }),
      node('g2', 'community.give_item', { user: 'twitch:c1', item: it1.id, quantity: '2', expiresInSec: '3600' }),
      node('g3', 'community.give_item', { user: 'twitch:c1', item: it1.id, quantity: '2' }),
      node('u', 'community.use_item', { user: 'twitch:c1', item: 'Mela', quantity: '3' }),
    ]);
    expect(lastArgs(a)).toMatchObject({ useOk: true, useDuplicate: false, useError: '', itemQuantity: 3 });
    // FEFO: prima il lotto che scade prima (3600: 2 unità), poi il successivo (7200: 1 unità), il permanente per ultimo
    expect(lots('twitch:c1', it1.id).map((l) => [l.expires_at === 0 ? 'p' : 't', l.quantity])).toEqual([['p', 2], ['t', 1]]);
    const before = snapshot();
    const over = await runOnce([node('u', 'community.use_item', { user: 'twitch:c1', item: it1.id, quantity: '4' })]);
    expect(lastArgs(over)).toMatchObject({ useOk: false, useError: 'insufficient', itemQuantity: 0 });
    expect(snapshot()).toBe(before);
    verified();
  });

  it('lotto scaduto non consumabile; utente bloccato; oggetto disattivato', async () => {
    const it1 = istore().createItem(idef('Effimero'));
    await runOnce([node('g', 'community.give_item', { user: 'twitch:c2', item: it1.id, expiresInSec: '1' })]);
    await new Promise((r) => setTimeout(r, 1200));
    const exp = await runOnce([node('u', 'community.use_item', { user: 'twitch:c2', item: it1.id })]);
    expect(lastArgs(exp)).toMatchObject({ useOk: false, useError: 'insufficient' });
    const it2 = istore().createItem(idef('Bloccabile'));
    await runOnce([node('g', 'community.give_item', { user: 'twitch:c2', item: it2.id, quantity: '2' })]);
    blocked.add('twitch:c2');
    const before = snapshot();
    expect(lastArgs(await runOnce([node('u', 'community.use_item', { user: 'twitch:c2', item: it2.id })])).useError).toBe('blocked');
    blocked.clear();
    istore().updateItem(it2.id, idef('Bloccabile', { enabled: false }));
    expect(lastArgs(await runOnce([node('u', 'community.use_item', { user: 'twitch:c2', item: it2.id })])).useError).toBe('disabled');
    expect(snapshot()).toBe(before);
    expect(qty('twitch:c2', it2.id)).toBe(2);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('D — Transfer Item', () => {
  it('trasferimento valido: scadenze originali conservate, una sola operazione con audit', async () => {
    const it1 = istore().createItem(idef('Scambiabile', { transferable: true }));
    known('twitch:d2');
    const a = await runOnce([
      node('g1', 'community.give_item', { user: 'twitch:d1', item: it1.id, quantity: '2', expiresInSec: '3600' }),
      node('g2', 'community.give_item', { user: 'twitch:d1', item: it1.id, quantity: '2' }),
      node('x', 'community.transfer_item', { from: 'twitch:d1', to: 'twitch:d2', item: it1.id, quantity: '3' }),
    ]);
    expect(lastArgs(a)).toMatchObject({ itemTransferOk: true, itemTransferDuplicate: false, itemTransferError: '' });
    const fromL = lots('twitch:d1', it1.id);
    const toL = lots('twitch:d2', it1.id);
    // FEFO: prima il lotto a scadenza, poi il permanente; le scadenze del destinatario sono quelle originali
    expect(fromL.map((l) => l.quantity)).toEqual([1]);
    expect(toL.map((l) => [l.expires_at === 0, l.quantity]).sort()).toEqual([[false, 2], [true, 1]]);
    const x = ops('transfer');
    expect(x).toHaveLength(1);
    expect(x[0]).toMatchObject({ idem_key: key('invxfer', a, 'x'), actor: `automation:${a}`, ref: runs(a)[0]!.id });
    const audit = db().get<{ details: string }>("SELECT details FROM audit_log WHERE action = 'community.inventory_transfer' ORDER BY rowid DESC LIMIT 1");
    expect(JSON.parse(audit!.details)).toMatchObject({ from: 'twitch:d1', to: 'twitch:d2', quantity: 3, actionId: a, runId: runs(a)[0]!.id });
    verified();
  });

  it('non trasferibile, destinatario sconosciuto, piattaforme diverse, verso sé stessi (anche con maiuscole), bloccati, cap: nessun effetto', async () => {
    const nt = istore().createItem(idef('Legato'));
    const tr = istore().createItem(idef('Libero2', { transferable: true }));
    const cap = istore().createItem(idef('Cap1', { transferable: true, maxPerUser: 1 }));
    known('twitch:e2');
    known('twitch:e3');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:e1', item: nt.id }), node('h', 'community.give_item', { user: 'twitch:e1', item: tr.id, quantity: '2' }), node('c', 'community.give_item', { user: 'twitch:e1', item: cap.id }), node('c3', 'community.give_item', { user: 'twitch:e3', item: cap.id })]);
    const before = snapshot();
    const t = async (from: string, to: string, item: string, q = '1') => lastArgs(await runOnce([node('x', 'community.transfer_item', { from, to, item, quantity: q })]));
    expect((await t('twitch:e1', 'twitch:e2', nt.id)).itemTransferError).toBe('not_transferable');
    expect((await t('twitch:e1', 'twitch:sconosciuto', tr.id)).itemTransferError).toBe('not_found');
    expect((await t('twitch:e1', 'youtube:e2', tr.id)).itemTransferError).toBe('invalid');
    expect((await t('twitch:e1', 'TWITCH:E1', tr.id)).itemTransferError).toBe('invalid');
    expect((await t('twitch:e1', 'twitch:e2', tr.id, '101')).itemTransferError).toBe('invalid');
    expect((await t('twitch:e1', 'twitch:e3', cap.id)).itemTransferError).toBe('limit');
    expect((await t('twitch:e1', 'twitch:e2', tr.id, '5')).itemTransferError).toBe('insufficient');
    blocked.add('twitch:e1');
    expect((await t('twitch:e1', 'twitch:e2', tr.id)).itemTransferError).toBe('blocked');
    blocked.clear();
    blocked.add('twitch:e2');
    expect((await t('twitch:e1', 'twitch:e2', tr.id)).itemTransferError).toBe('blocked');
    expect(snapshot()).toBe(before);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('E — Get Inventory e Has Item', () => {
  it('inventario vuoto, utente inesistente, più oggetti, limite, argomenti numerati e nessuna scrittura', async () => {
    const a1 = istore().createItem(idef('Alfa'));
    const b1 = istore().createItem(idef('Beta', { ttlSec: 3600 }));
    const c1 = istore().createItem(idef('Gamma'));
    const off = istore().createItem(idef('Spenta'));
    const arch = istore().createItem(idef('Vecchia'));
    const empty = await runOnce([node('i', 'community.get_inventory', { user: 'twitch:nessuno' })]);
    expect(lastArgs(empty)).toMatchObject({ inventoryCount: 0, inventoryText: '' });
    await runOnce([
      node('1', 'community.give_item', { user: 'twitch:f1', item: a1.id, quantity: '2' }),
      node('2', 'community.give_item', { user: 'twitch:f1', item: b1.id, quantity: '1' }),
      node('3', 'community.give_item', { user: 'twitch:f1', item: c1.id, quantity: '4' }),
      node('4', 'community.give_item', { user: 'twitch:f1', item: off.id }),
      node('5', 'community.give_item', { user: 'twitch:f1', item: arch.id }),
    ]);
    istore().updateItem(off.id, idef('Spenta', { enabled: false }));
    istore().archiveItem(arch.id, Date.now());
    const before = snapshot();
    const a = await runOnce([node('i', 'community.get_inventory', { user: 'twitch:f1', into: 'inv', limit: 2 }), node('j', 'community.get_inventory', { user: 'twitch:f1', limit: 10 })]);
    const r = lastArgs(a);
    // disattivati e archiviati non sono elencati; ordine per id (deterministico); il secondo nodo usa il prefisso predefinito
    expect(r).toMatchObject({ invCount: 2, inv1: 'Alfa', inv1Quantity: 2, inv2: 'Beta', inv2Quantity: 1, invText: 'Alfa ×2 · Beta ×1' });
    expect(r).not.toHaveProperty('inv3');
    expect(r).toMatchObject({ inventoryCount: 3, inventory3: 'Gamma', inventory3Quantity: 4, inventoryText: 'Alfa ×2 · Beta ×1 · Gamma ×4' });
    expect(snapshot()).toBe(before);
  });

  it('nessun argomento numerato obsoleto: un risultato più corto cancella solo i propri; scaduti non elencati', async () => {
    const x1 = istore().createItem(idef('Uno'));
    const x2 = istore().createItem(idef('Due'));
    await runOnce([node('1', 'community.give_item', { user: 'twitch:f2', item: x1.id }), node('2', 'community.give_item', { user: 'twitch:f2', item: x2.id, expiresInSec: '1' })]);
    const a = await runOnce([
      node('s', 'core.set_argument', { name: 'inv2', value: 'straniero' }),
      node('s2', 'core.set_argument', { name: 'altro1', value: 'resta' }),
      node('i', 'community.get_inventory', { user: 'twitch:f2', into: 'inv' }),
    ]);
    // `inv2` esisteva prima: ora è rimpiazzato dalla lettura
    expect(lastArgs(a)).toMatchObject({ invCount: 2, inv2: 'Due' });
    await new Promise((r) => setTimeout(r, 1200));
    const b = await runOnce([
      node('s', 'core.set_argument', { name: 'inv2', value: 'vecchio' }),
      node('s1', 'core.set_argument', { name: 'inv2Quantity', value: 9 }),
      node('s2', 'core.set_argument', { name: 'altro1', value: 'resta' }),
      node('i', 'community.get_inventory', { user: 'twitch:f2', into: 'inv' }),
    ]);
    const r = lastArgs(b);
    expect(r).toMatchObject({ invCount: 1, inv1: 'Uno', altro1: 'resta' });
    expect(r).not.toHaveProperty('inv2');
    expect(r).not.toHaveProperty('inv2Quantity');
  });

  it('Has Item: quantità sufficiente/insufficiente, inesistente, scaduto, disattivato; un successivo Use Item verifica di nuovo', async () => {
    const it1 = istore().createItem(idef('Posseduto'));
    await runOnce([node('g', 'community.give_item', { user: 'twitch:f3', item: it1.id, quantity: '2' })]);
    const before = snapshot();
    const has = async (item: string, q = '1', user = 'twitch:f3') => lastArgs(await runOnce([node('h', 'community.has_item', { user, item, quantity: q })]));
    expect(await has(it1.id)).toMatchObject({ hasItem: true, itemQuantity: 2 });
    expect(await has('posseduto', '2')).toMatchObject({ hasItem: true });
    expect(await has(it1.id, '3')).toMatchObject({ hasItem: false, itemQuantity: 2 });
    expect(await has(it1.id, '0')).toMatchObject({ hasItem: false });
    expect(await has('inesistente')).toMatchObject({ hasItem: false, itemQuantity: 0 });
    expect(await has(it1.id, '1', 'twitch:nessuno')).toMatchObject({ hasItem: false, itemQuantity: 0 });
    expect(snapshot()).toBe(before);
    // Has Item positivo, poi l'oggetto viene consumato altrove: il consumo successivo fallisce
    const a = await runOnce([node('h', 'community.has_item', { user: 'twitch:f3', item: it1.id, quantity: '2' }), node('thief', 'community.use_item', { user: 'twitch:f3', item: it1.id, quantity: '2' }), node('u', 'community.use_item', { user: 'twitch:f3', item: it1.id, quantity: '1' })]);
    expect(lastArgs(a)).toMatchObject({ hasItem: true, useOk: false, useError: 'insufficient' });
    // disattivato: posseduto ma non «has»
    await runOnce([node('g', 'community.give_item', { user: 'twitch:f3', item: it1.id })]);
    istore().updateItem(it1.id, idef('Posseduto', { enabled: false }));
    expect(await has(it1.id)).toMatchObject({ hasItem: false, itemQuantity: 1 });
  });
});

// ------------------------------------------------------------------------------------------
describe('F — idempotenza reale del motore Automation', () => {
  it.each(['manuale', 'api', 'evento'] as const)('%s: tre tentativi, un solo effetto per nodo; chiavi stabili, Duplicate dai tentativi successivi', async (origin) => {
    const user = `twitch:o-${origin}`;
    const it1 = istore().createItem(idef(`Origine ${origin}`, { transferable: true }));
    known('twitch:dest');
    const nodes = [
      node('g', 'community.give_item', { user, item: it1.id, quantity: '5' }),
      node('u', 'community.use_item', { user, item: it1.id, quantity: '1' }),
      node('x', 'community.transfer_item', { from: user, to: 'twitch:dest', item: it1.id, quantity: '2' }),
      failing,
    ];
    const triggers = origin === 'evento' ? [{ type: 'event.follow', criteria: {} }] : [];
    const a = await action({ name: `origine ${origin}`, maxAttempts: 3, subActions: nodes, triggers });
    if (origin === 'manuale') await manualRun(a);
    else if (origin === 'api') await extRun(a);
    else follow(`o-${origin}`);
    await waitUntil(settled(a, 3), 10_000);
    const r = runs(a);
    expect(r.slice(1).map((x) => (JSON.parse(x.args) as Record<string, unknown>).__runKey)).toEqual([r[0]!.id, r[0]!.id]);
    expect(ops().filter((o) => o.idem_key.startsWith('inv')).map((o) => o.idem_key)).toEqual(expect.arrayContaining([key('invgive', a, 'g'), key('invuse', a, 'u'), key('invxfer', a, 'x')]));
    expect(ops().filter((o) => o.idem_key.includes(`:${a}:`))).toHaveLength(3);
    expect(qty(user, it1.id)).toBe(2);
    expect(qty('twitch:dest', it1.id)).toBe(2);
    expect(col(a, 'itemDuplicate')).toEqual([false, true, true]);
    expect(col(a, 'useDuplicate')).toEqual([false, true, true]);
    expect(col(a, 'itemTransferDuplicate')).toEqual([false, true, true]);
    expect(col(a, 'itemQuantity')).toEqual([1, 1, 1]); // l'ultima scrittura è use_item: quantità consumata, dal risultato storico
    verified();
  });

  it('riavvio: esecuzione interrotta dopo gli effetti → un solo effetto, Duplicate nella ripresa', async () => {
    const it1 = istore().createItem(idef('Riavvio'));
    const a = await action({ name: 'interrotta', maxAttempts: 2, subActions: [node('g', 'community.give_item', { user: 'twitch:r1', item: it1.id, quantity: '2' })], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('r1');
    await waitUntil(settled(a, 1), 10_000);
    db().run("UPDATE automation_runs SET status = 'running' WHERE action_id = ?", [a]);
    await restart();
    await waitUntil(settled(a, 2), 10_000);
    expect(runs(a).map((x) => [x.status, x.source.split(':')[0]])).toEqual([['interrupted', 'event'], ['done', 'retry']]);
    expect(qty('twitch:r1', it1.id)).toBe(2);
    expect(col(a, 'itemDuplicate')[1]).toBe(true);
    expect(ops('grant').filter((o) => o.idem_key === key('invgive', a, 'g'))).toHaveLength(1);
    verified();
  });

  it('due nodi distinti e occorrenze ripetute dello stesso nodo (ciclo) sono operazioni distinte; ognuna una sola volta ai nuovi tentativi', async () => {
    const it1 = istore().createItem(idef('Ciclo'));
    const a = await action({
      name: 'cicli',
      maxAttempts: 2,
      subActions: [node('g1', 'community.give_item', { user: 'twitch:l1', item: it1.id }), node('g2', 'community.give_item', { user: 'twitch:l1', item: it1.id }), node('rep', 'logic.repeat', { count: '3' }, [node('gr', 'community.give_item', { user: 'twitch:l1', item: it1.id })]), failing],
    });
    await manualRun(a);
    await waitUntil(settled(a, 2), 10_000);
    expect(qty('twitch:l1', it1.id)).toBe(5);
    const keys = ops('grant').filter((o) => o.idem_key.includes(`:${a}:`)).map((o) => o.idem_key);
    expect(keys.sort()).toEqual([key('invgive', a, 'g1'), key('invgive', a, 'g2'), key('invgive', a, 'gr', 1), key('invgive', a, 'gr', 2), key('invgive', a, 'gr', 3)].sort());
    verified();
  });

  it('macro e azione in linea: le chiavi usano l’azione che contiene il nodo; un solo effetto ai nuovi tentativi', async () => {
    const it1 = istore().createItem(idef('Macro'));
    const macro = await action({ name: 'macro inv', kind: 'macro', subActions: [node('mg', 'community.give_item', { user: 'twitch:m1', item: it1.id })] });
    const a = await action({ name: 'chiama macro', maxAttempts: 2, subActions: [node('c', 'core.call_macro', { macroId: macro }), failing] });
    await manualRun(a);
    await waitUntil(settled(a, 2), 10_000);
    expect(qty('twitch:m1', it1.id)).toBe(1);
    expect(ops('grant').map((o) => o.idem_key)).toContain(key('invgive', macro, 'mg', 1, runs(a)[0]!.id));
  });

  it('stessa chiave e parametri diversi → `conflict` senza effetti (nessuna nuova chiave); poi rilancio con parametri originali → Duplicate', async () => {
    const it1 = istore().createItem(idef('Conflitto'));
    const mk = (quantity: string) => [node('g', 'community.give_item', { user: 'twitch:k1', item: it1.id, quantity }), failing];
    const a = await action({ name: 'conflitto', maxAttempts: 3, retryDelayMs: 300_000, subActions: mk('2') });
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    expect(qty('twitch:k1', it1.id)).toBe(2);
    // modifica dell'azione tra i tentativi: stessa chiave, richiesta diversa
    const cur = (await inject<Record<string, unknown>>('GET', `/api/v1/automation/actions/${a}`)).body;
    expect((await inject('PUT', `/api/v1/automation/actions/${a}`, { ...cur, subActions: mk('3') })).status).toBe(200);
    db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [a]);
    srv.sf.modules.automation.engine.pump();
    await waitUntil(() => runs(a).length === 3 && runs(a)[1]!.status === 'failed', 10_000);
    expect(finalArgs(a)[1]).toMatchObject({ itemOk: false, itemDuplicate: false, itemError: 'conflict', itemQuantity: 0, inventoryItemName: '' });
    expect(qty('twitch:k1', it1.id)).toBe(2);
    expect(ops('grant').filter((o) => o.idem_key.includes(`:${a}:`))).toHaveLength(1);
    verified();
  });

  it('richieste semanticamente diverse con la stessa chiave: oggetto, utente, destinatario, TTL, nome contro id → `conflict`; rinomina e oggetto disattivato non cambiano l’esito storico', async () => {
    const it1 = istore().createItem(idef('Orig', { transferable: true }));
    const it2 = istore().createItem(idef('Altro', { transferable: true }));
    known('twitch:z2');
    known('twitch:z3');
    const inv = service();
    const ctx = automationContext({ actionId: 'A', runId: 'R', actingUser: null });
    const k = 'invgive:sa:rk:A:n:1';
    const first = inv.grant(ctx, { idemKey: k, user: 'twitch:z1', item: it1.id, quantity: 2, expiresInSec: 600 });
    expect(first).toMatchObject({ ok: true, duplicate: false });
    for (const alt of [{ item: it2.id }, { user: 'twitch:z2' }, { quantity: 3 }, { expiresInSec: 601 }, { item: 'Orig' }]) {
      expect(inv.grant(ctx, { idemKey: k, user: 'twitch:z1', item: it1.id, quantity: 2, expiresInSec: 600, ...alt }), JSON.stringify(alt)).toEqual({ ok: false, error: 'conflict' });
    }
    // rinomina e disattivazione dopo l'operazione: lo stesso identico richiamo restituisce l'esito originale (Orig, quantità, scadenza)
    istore().updateItem(it1.id, idef('Rinominato', { enabled: false, transferable: true }));
    const again = inv.grant(ctx, { idemKey: k, user: 'twitch:z1', item: it1.id, quantity: 2, expiresInSec: 600 });
    expect(again).toMatchObject({ ok: true, duplicate: true, result: { itemName: 'Orig', quantity: 2 } });
    if (first.ok && again.ok) expect(again.result).toEqual(first.result);
    // trasferimento: stessa chiave, destinatario diverso
    const xk = 'invxfer:sa:rk:A:n:1';
    istore().updateItem(it1.id, idef('Orig', { transferable: true }));
    expect(inv.transfer(ctx, { idemKey: xk, from: 'twitch:z1', to: 'twitch:z2', item: it1.id, quantity: 1 })).toMatchObject({ ok: true, duplicate: false });
    expect(inv.transfer(ctx, { idemKey: xk, from: 'twitch:z1', to: 'twitch:z3', item: it1.id, quantity: 1 })).toEqual({ ok: false, error: 'conflict' });
    verified();
  });

  it('chiavi: lunghezza massima prevista (≤ 200) per le sub-action; il servizio rifiuta oltre 200 senza troncare', async () => {
    const it1 = istore().createItem(idef('Lunga'));
    const a = await runOnce([node('n'.repeat(40), 'community.give_item', { user: 'twitch:len', item: it1.id })], {}, {});
    const k = ops('grant').find((o) => o.idem_key.includes(`:${a}:`))!.idem_key;
    expect(k.length).toBeLessThanOrEqual(200);
    expect(k.length).toBeGreaterThan(100);
    const inv = service();
    const ctx = automationContext({ actionId: 'A', runId: 'R', actingUser: null });
    const before = nOps();
    expect(inv.grant(ctx, { idemKey: 'k'.repeat(201), user: 'twitch:len', item: it1.id, quantity: 1 })).toEqual({ ok: false, error: 'invalid' });
    expect(inv.grant(ctx, { idemKey: 'k'.repeat(200), user: 'twitch:len', item: it1.id, quantity: 1 })).toMatchObject({ ok: true });
    expect(nOps()).toBe(before + 1);
  });
});

// ------------------------------------------------------------------------------------------
describe('G — identità e autorizzazione', () => {
  it('l’avvio da evento porta l’identità autentica: il consumo e il trasferimento di oggetti altrui sono `forbidden`, anche se un nodo riscrive userLogin', async () => {
    const it1 = istore().createItem(idef('Vittima', { transferable: true }));
    known('twitch:mallory');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:victim', item: it1.id, quantity: '3' })]);
    const before = snapshot();
    const a = await action({
      name: 'furto',
      triggers: [{ type: 'event.follow', criteria: {} }],
      subActions: [
        node('s', 'core.set_argument', { name: 'userLogin', value: 'victim' }),
        node('s2', 'core.set_argument', { name: '__actor', value: 'twitch:victim' }),
        node('u', 'community.use_item', { user: '%userLogin%', item: it1.id }),
        node('x', 'community.transfer_item', { from: 'twitch:victim', to: 'twitch:mallory', item: it1.id }),
      ],
    });
    follow('mallory');
    await waitUntil(settled(a, 1), 10_000);
    expect(lastArgs(a)).toMatchObject({ useOk: false, useError: 'forbidden', itemTransferOk: false, itemTransferError: 'forbidden' });
    expect(snapshot()).toBe(before);
    expect(qty('twitch:victim', it1.id)).toBe(3);
  });

  it('lo stesso spettatore può usare e trasferire i propri oggetti; l’assegnazione amministrativa a un altro spettatore resta consentita', async () => {
    const it1 = istore().createItem(idef('Proprio', { transferable: true }));
    known('twitch:amico');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:self', item: it1.id, quantity: '4' })]);
    const a = await action({
      name: 'proprio',
      triggers: [{ type: 'event.follow', criteria: {} }],
      subActions: [node('u', 'community.use_item', { user: '%userLogin%', item: it1.id }), node('x', 'community.transfer_item', { from: '%userLogin%', to: 'twitch:amico', item: it1.id, quantity: '2' }), node('g', 'community.give_item', { user: 'twitch:amico', item: it1.id, reason: 'premio configurato' })],
    });
    follow('self');
    await waitUntil(settled(a, 1), 10_000);
    expect(lastArgs(a)).toMatchObject({ useOk: true, itemTransferOk: true, itemOk: true });
    expect(qty('twitch:self', it1.id)).toBe(1);
    expect(qty('twitch:amico', it1.id)).toBe(3);
    expect(ops().filter((o) => (o.idem_key ?? '').includes(`:${a}:`)).every((o) => o.actor === `automation:${a}`)).toBe(true);
    verified();
  });

  it('avvio manuale/API (nessuna identità di spettatore): comportamento amministrativo, anche con userLogin passato negli argomenti; `__actor` dall’esterno è scartato', async () => {
    const it1 = istore().createItem(idef('Admin'));
    await runOnce([node('g', 'community.give_item', { user: 'twitch:target', item: it1.id, quantity: '2' })]);
    const nodes = [node('u', 'community.use_item', { user: 'twitch:target', item: it1.id })];
    const a = await action({ name: 'admin use', subActions: nodes });
    await manualRun(a, { userLogin: 'chiunque', __actor: 'twitch:chiunque' });
    await waitUntil(settled(a, 1), 10_000);
    expect(lastArgs(a)).toMatchObject({ useOk: true });
    const b = await action({ name: 'api use', subActions: nodes });
    await extRun(b, { userLogin: 'chiunque', __actor: 'twitch:chiunque' });
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ useOk: true });
    expect(qty('twitch:target', it1.id)).toBe(0);
    // l'identità non è esposta come argomento dell'esecuzione né dall'API
    expect(JSON.stringify(finalArgs(a))).not.toContain('__actor');
  });

  it('replay con utente bloccato → `blocked` senza divulgare l’esito; dopo lo sblocco → esito originale (Duplicate)', async () => {
    const it1 = istore().createItem(idef('Blocco'));
    const a = await action({ name: 'blocco', maxAttempts: 3, retryDelayMs: 300_000, subActions: [node('g', 'community.give_item', { user: 'twitch:bl', item: it1.id, quantity: '2' }), failing] });
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    expect(qty('twitch:bl', it1.id)).toBe(2);
    blocked.add('twitch:bl');
    db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [a]);
    srv.sf.modules.automation.engine.pump();
    await waitUntil(() => runs(a).length === 3 && runs(a)[1]!.status === 'failed', 10_000);
    expect(finalArgs(a)[1]).toMatchObject({ itemOk: false, itemDuplicate: false, itemError: 'blocked', itemQuantity: 0, inventoryItemName: '' });
    blocked.clear();
    db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [a]);
    srv.sf.modules.automation.engine.pump();
    await waitUntil(() => runs(a).length === 3 && runs(a)[2]!.status === 'failed', 10_000);
    expect(finalArgs(a)[2]).toMatchObject({ itemOk: true, itemDuplicate: true, itemQuantity: 2, inventoryItemName: 'Blocco' });
    expect(ops('grant').filter((o) => o.idem_key.includes(`:${a}:`))).toHaveLength(1);
    verified();
  });

  it('nessuna divulgazione: Has Item e Get Inventory leggono solo l’utente indicato', async () => {
    const it1 = istore().createItem(idef('Riservato'));
    await runOnce([node('g', 'community.give_item', { user: 'twitch:chi', item: it1.id })]);
    const a = await runOnce([node('h', 'community.has_item', { user: 'twitch:altro', item: it1.id }), node('i', 'community.get_inventory', { user: 'twitch:altro', into: 'inv' })]);
    expect(lastArgs(a)).toMatchObject({ hasItem: false, itemQuantity: 0, invCount: 0, invText: '' });
  });
});

// ------------------------------------------------------------------------------------------
describe('H — busy', () => {
  it('oltre 20.000 lotti scaduti: `busy`, nessun effetto parziale; drain dopo la transazione; rilancio con la stessa chiave riesce; nessun retry automatico', async () => {
    const it1 = istore().createItem(idef('Occupato'));
    known('twitch:bu');
    const t0 = Date.now() - 10_000_000;
    db().transaction(() => {
      db().run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES ('seedbusy', 'seedbusy', ?, 'grant', 'seed', '{}', ?)", ['0'.repeat(64), t0]);
      for (let i = 0; i < 20_001; i++) {
        db().run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 1)', ['twitch:bu', it1.id, t0 + 1000 + i]);
        db().run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seedbusy', ?, ?, 'x', ?, 1, 1, ?)", ['twitch:bu', it1.id, t0 + 1000 + i, t0]);
      }
    });
    const a = await action({ name: 'busy', maxAttempts: 2, retryDelayMs: 300_000, subActions: [node('g', 'community.give_item', { user: 'twitch:bu', item: it1.id, quantity: '2' }), failing] });
    const before = ops('grant').length;
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2, 10_000);
    expect(finalArgs(a)[0]).toMatchObject({ itemOk: false, itemDuplicate: false, itemError: 'busy', itemQuantity: 0, inventoryItemName: '' });
    // il drain può registrare scadenze, ma nessuna consegna parziale
    expect(ops('grant').length).toBe(before);
    // nessun nuovo tentativo automatico della sub-action: un solo accodamento in attesa (ritardo di 5 minuti)
    expect(runs(a).map((x) => x.status)).toEqual(['failed', 'queued']);
    // il drain del modulo gira dopo la transazione: attende che i lotti scaduti siano azzerati
    await waitUntil(() => (db().get<{ n: number }>("SELECT COUNT(*) AS n FROM community_inventory WHERE user = 'twitch:bu' AND expires_at > 0 AND expires_at < ? AND quantity > 0", [Date.now() - 1000])?.n ?? 0) === 0, 30_000);
    db().run("UPDATE automation_runs SET not_before = 0 WHERE action_id = ? AND status = 'queued'", [a]);
    srv.sf.modules.automation.engine.pump();
    await waitUntil(settled(a, 2), 10_000);
    expect(finalArgs(a)[1]).toMatchObject({ itemOk: true, itemDuplicate: false, itemError: '', itemQuantity: 2 });
    expect(qty('twitch:bu', it1.id)).toBe(2);
    expect(ops('grant').filter((o) => o.idem_key === key('invgive', a, 'g'))).toHaveLength(1);
    verified();
  }, 60_000);
});

// ------------------------------------------------------------------------------------------
describe('I — compatibilità', () => {
  it('community.buy tradizionale invariato; premi `items` ancora rifiutati senza addebito né consegna; nessun accesso a buyInventoryReward', async () => {
    const it1 = istore().createItem(idef('Premio inv'));
    const pack = await inject<{ id: string }>('PUT', '/api/v1/community/items/new', { name: 'Pacco', cost: 10, fulfil: { kind: 'items', grants: [{ itemId: it1.id, quantity: 1 }] } });
    expect(pack.status).toBe(200);
    const plain = await inject<{ id: string }>('PUT', '/api/v1/community/items/new', { name: 'Semplice', cost: 10 });
    expect(plain.status).toBe(200);
    expect((await inject('POST', '/api/v1/automation/points', { user: 'twitch:buyer', delta: 100, reason: 'saldo' })).status).toBe(200);
    const a = await runOnce([node('b1', 'community.buy', { user: 'twitch:buyer', item: 'Pacco' }), node('b2', 'community.buy', { user: 'twitch:buyer', item: 'Semplice' })]);
    expect(col(a, 'buyOk')).toEqual([true]); // l'ultimo nodo è il tradizionale
    const first = await runOnce([node('b1', 'community.buy', { user: 'twitch:buyer', item: 'Pacco' })]);
    expect(lastArgs(first)).toMatchObject({ buyOk: false });
    expect(String(lastArgs(first).buyError)).toMatch(/conferma/i);
    expect(db().get<{ points: number }>("SELECT points FROM automation_points WHERE user = 'twitch:buyer'")!.points).toBe(90);
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_redemptions WHERE item_id = ?', [pack.body.id])!.n).toBe(0);
    expect(ops('purchase')).toHaveLength(0);
    // nessun percorso di acquisto items nelle nuove sub-action: nessun `invbuy:` e nessuna operazione `purchase`
    expect(ops().some((o) => (o.idem_key ?? '').startsWith('invbuy:'))).toBe(false);
  });

  it('argomenti di community.buy e delle sub-action punti/XP non vengono toccati dalle nuove sub-action', async () => {
    const it1 = istore().createItem(idef('Collisione'));
    const a = await runOnce([
      node('p', 'community.add_points', { user: 'twitch:col', amount: '5' }),
      node('x', 'community.add_xp', { user: 'twitch:col', amount: '3' }),
      node('s', 'core.set_argument', { name: 'itemName', value: 'dal-buy' }),
      node('g', 'community.give_item', { user: 'twitch:col', item: it1.id }),
      node('u', 'community.use_item', { user: 'twitch:col', item: it1.id }),
      node('h', 'community.has_item', { user: 'twitch:col', item: it1.id }),
    ]);
    expect(lastArgs(a)).toMatchObject({ itemName: 'dal-buy', pointsOk: true, xpOk: true, points: 5, inventoryItemName: 'Collisione' });
  });

  it('variabili e branch: risoluzione nei parametri, condizioni sugli esiti', async () => {
    const it1 = istore().createItem(idef('Variabile'));
    const a = await runOnce([
      node('s', 'core.set_argument', { name: 'quale', value: 'variabile' }),
      node('s2', 'core.set_argument', { name: 'quanti', value: '2' }),
      node('g', 'community.give_item', { user: 'twitch:var', item: '%quale%', quantity: '%quanti%' }),
      node('if', 'logic.if', { left: '%itemOk%', op: 'eq', right: 'true' }, [node('ok', 'core.set_argument', { name: 'ramo', value: 'riuscito' })]),
      node('h', 'community.has_item', { user: 'twitch:var', item: '%quale%', quantity: '%quanti%' }),
    ]);
    expect(lastArgs(a)).toMatchObject({ itemOk: true, itemQuantity: 2, ramo: 'riuscito', hasItem: true });
    expect(qty('twitch:var', it1.id)).toBe(2);
  });

  it('export/import: il file con sub-action Inventory dichiara 0.4.0 (versione 2), è escluso dal file per 0.2.0 e si reimporta senza perdite', async () => {
    const it1 = istore().createItem(idef('Esportata'));
    const a = await action({ name: 'da esportare', subActions: [node('g', 'community.give_item', { user: 'twitch:ex', item: it1.id, quantity: '2', expiresInSec: '60', reason: 'r' }), node('i', 'community.get_inventory', { user: 'twitch:ex', into: 'inv', limit: 5 })] });
    const plain = await action({ name: 'semplice da esportare', subActions: [node('l', 'core.log', { message: 'x' })] });
    const chk = await inject<{ requires: string | null; fullVersion: number; excludedActions: string[]; includedActions: string[] }>('POST', '/api/v1/automation/export/check', { actionIds: [a, plain] });
    expect(chk.body).toMatchObject({ requires: '0.4.0', fullVersion: 2 });
    expect(chk.body.excludedActions).toContain(a);
    const full = await inject<{ version: number; requires?: string; actions: { id: string; name: string; subActions: { type: string; params: Record<string, unknown> }[] }[] }>('POST', '/api/v1/automation/export', { actionIds: [a, plain], target: '0.3.0' });
    expect(full.body).toMatchObject({ version: 2, requires: '0.4.0' });
    const exported = full.body.actions.find((x) => x.name === 'da esportare')!;
    expect(exported.subActions.map((n) => [n.type, n.params])).toEqual([
      ['community.give_item', { user: 'twitch:ex', item: it1.id, quantity: '2', expiresInSec: '60', reason: 'r' }],
      ['community.get_inventory', { user: 'twitch:ex', into: 'inv', limit: 5 }],
    ]);
    const old = await inject<{ version: number; actions: { id: string }[] }>('POST', '/api/v1/automation/export', { actionIds: [a, plain], target: '0.2.0', acknowledgeLosses: true });
    expect(old.status).toBe(200);
    expect(old.body.version).toBe(1);
    expect(old.body.actions.map((x) => x.id)).toEqual([plain]); // le sub-action Inventory non vengono mai «semplificate»: l'azione resta fuori
    const imp = await inject<{ actions?: unknown }>('POST', '/api/v1/automation/import', { bundle: full.body, mode: 'copy' });
    expect(imp.status).toBe(200);
    const list = await inject<{ id: string; name: string; subActions: { type: string }[] }[]>('GET', '/api/v1/automation/actions');
    const copies = list.body.filter((x) => x.subActions.some((n) => n.type === 'community.give_item') && x.id !== a);
    expect(copies.length).toBeGreaterThanOrEqual(1);
    for (const c of copies) created.push(c.id);
    // il solo contenuto precedente (senza Inventory) non cambia: nessuna versione minima
    expect(automationRequires({ actions: [{ ...exported, subActions: [{ id: 'l', type: 'core.log', enabled: true, params: {} }] } as never], triggers: [], commands: [] })).toBe(null);
    expect(automationV020Report({ actions: [exported as never], triggers: [], commands: [] }).compatible).toBe(false);
  });

  it('riferimenti per ID di un’altra installazione: `not_found`, nessun rimappamento', async () => {
    const a = await runOnce([node('g', 'community.give_item', { user: 'twitch:alieno', item: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' })]);
    expect(lastArgs(a)).toMatchObject({ itemOk: false, itemError: 'not_found' });
  });
});

// ------------------------------------------------------------------------------------------
describe('J — argomenti di esito', () => {
  it('nessun valore positivo residuo dopo un fallimento; Duplicate e errori dai valori effettivi', async () => {
    const it1 = istore().createItem(idef('Esiti', { transferable: true }));
    known('twitch:j2');
    const a = await runOnce([
      node('g', 'community.give_item', { user: 'twitch:j1', item: it1.id, quantity: '2' }),
      node('u', 'community.use_item', { user: 'twitch:j1', item: it1.id, quantity: '1' }),
      node('h', 'community.has_item', { user: 'twitch:j1', item: it1.id }),
      node('x', 'community.transfer_item', { from: 'twitch:j1', to: 'twitch:j2', item: it1.id }),
      node('g2', 'community.give_item', { user: 'twitch:j1', item: 'inesistente' }),
      node('u2', 'community.use_item', { user: 'twitch:j1', item: it1.id, quantity: '99' }),
      node('x2', 'community.transfer_item', { from: 'twitch:j1', to: 'twitch:j1', item: it1.id }),
      node('h2', 'community.has_item', { user: 'twitch:j1', item: 'inesistente' }),
    ]);
    expect(lastArgs(a)).toMatchObject({
      itemOk: false, itemDuplicate: false, itemError: 'not_found', itemQuantity: 0, inventoryItemName: '',
      useOk: false, useDuplicate: false, useError: 'insufficient',
      itemTransferOk: false, itemTransferDuplicate: false, itemTransferError: 'invalid',
      hasItem: false,
    });
  });
});

// ------------------------------------------------------------------------------------------
// Step 4.5.5a — propagazione dell'identità attraverso eventi derivati, requeue, run storiche (D-68, D-73)
const onEvent = (name: string) => [{ type: 'event.custom', criteria: { name } }];
const FOLLOW = [{ type: 'event.follow', criteria: {} }];
/** Stato mutabile osservabile: lotti, operazioni, movimenti. */
const world = () => snapshot();
async function bobWithItem(name: string, q = '3', transferable = true) {
  const item = istore().createItem(idef(name, { transferable }));
  known('twitch:bob');
  known('twitch:anna');
  await runOnce([node('g', 'community.give_item', { user: 'twitch:bob', item: item.id, quantity: q })]);
  return item;
}
let ev = 0;
const evName = (p: string) => `${p}-${Date.now().toString(36)}-${++ev}`;

describe('K — identità negli eventi personalizzati derivati', () => {
  it('A → B: use_item e transfer_item sull’inventario altrui restano rifiutati; il proprio inventario funziona', async () => {
    const item = await bobWithItem('Derivato');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:anna', item: item.id, quantity: '4' })]);
    const nm = evName('k1');
    const b = await action({
      name: 'B-derivata',
      triggers: onEvent(nm),
      subActions: [
        node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }),
        node('x', 'community.transfer_item', { from: 'twitch:bob', to: 'twitch:anna', item: item.id }),
        node('mu', 'community.use_item', { user: 'twitch:anna', item: item.id }),
        node('mx', 'community.transfer_item', { from: 'twitch:anna', to: 'twitch:bob', item: item.id }),
      ],
    });
    const a = await action({ name: 'A-origine', triggers: FOLLOW, subActions: [node('c', 'core.trigger_custom_event', { name: nm, data: '{}' })] });
    const before = world();
    const bobBefore = qty('twitch:bob', item.id);
    follow('anna');
    await waitUntil(settled(b, 1), 10_000);
    expect(runs(a)).toHaveLength(1);
    const r = lastArgs(b);
    // gli ultimi due nodi sovrascrivono useOk/itemTransferOk: l'esito dei primi due si legge dai movimenti
    expect(r).toMatchObject({ useOk: true, itemTransferOk: true });
    expect(qty('twitch:bob', item.id)).toBe(bobBefore + 1); // solo Anna → Bob (1) e consumo proprio (1)
    expect(qty('twitch:anna', item.id)).toBe(4 - 1 - 1);
    expect(ops('use').filter((o) => (o.idem_key ?? '').includes(`:${b}:u:`))).toHaveLength(0);
    expect(ops('transfer').filter((o) => (o.idem_key ?? '').includes(`:${b}:x:`))).toHaveLength(0);
    expect(world()).not.toBe(before);
    verified();
  });

  it('esiti negativi espliciti: nodo singolo che tocca solo l’inventario di Bob → forbidden, nessun movimento', async () => {
    const item = await bobWithItem('Derivato2');
    const nm = evName('k2');
    const bu = await action({ name: 'B-use', triggers: onEvent(nm), subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id })] });
    const bx = await action({ name: 'B-xfer', triggers: onEvent(nm), subActions: [node('x', 'community.transfer_item', { from: 'twitch:bob', to: 'twitch:anna', item: item.id })] });
    await action({ name: 'A-k2', triggers: FOLLOW, subActions: [node('c', 'core.trigger_custom_event', { name: nm })] });
    const before = world();
    follow('anna');
    await waitUntil(() => settled(bu, 1)() && settled(bx, 1)(), 10_000);
    expect(lastArgs(bu)).toMatchObject({ useOk: false, useError: 'forbidden' });
    expect(lastArgs(bx)).toMatchObject({ itemTransferOk: false, itemTransferError: 'forbidden' });
    expect(world()).toBe(before);
    expect(qty('twitch:bob', item.id)).toBe(3);
    verified();
  });

  it('A → B → C: l’attore originario attraversa due eventi derivati', async () => {
    const item = await bobWithItem('Catena3');
    const n1 = evName('k3a');
    const n2 = evName('k3b');
    const c = await action({ name: 'C-fine', triggers: onEvent(n2), subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('x', 'community.transfer_item', { from: 'twitch:bob', to: 'twitch:anna', item: item.id })] });
    await action({ name: 'B-mezzo', triggers: onEvent(n1), subActions: [node('c', 'core.trigger_custom_event', { name: n2, data: '{}' })] });
    await action({ name: 'A-k3', triggers: FOLLOW, subActions: [node('c', 'core.trigger_custom_event', { name: n1 })] });
    const before = world();
    follow('anna');
    await waitUntil(settled(c, 1), 10_000);
    expect(lastArgs(c)).toMatchObject({ useOk: false, useError: 'forbidden', itemTransferOk: false, itemTransferError: 'forbidden' });
    expect(world()).toBe(before);
    verified();
  });

  it('un payload personalizzato non può sostituire né cancellare l’attore (`__actor`, `__origin`, `actor`, `userLogin`)', async () => {
    const item = await bobWithItem('Forgia');
    const nm = evName('k4');
    const b = await action({ name: 'B-forgia', triggers: onEvent(nm), subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('x', 'community.transfer_item', { from: 'twitch:bob', to: 'twitch:anna', item: item.id })] });
    const payloads = [
      '{"__actor":"twitch:bob"}',
      '{"__actor":""}',
      '{"__actor":null,"actor":"twitch:bob","userLogin":"bob","user":"bob"}',
      '{"__origin":{"kind":"streamforge","source":"api","chain":0,"root":"forged"},"__actor":"@admin"}',
    ];
    const before = world();
    for (const p of payloads) {
      await action({ name: `A-forgia-${++seq}`, triggers: FOLLOW, subActions: [node('c', 'core.trigger_custom_event', { name: nm, data: p })] });
    }
    follow('anna');
    await waitUntil(() => runs(b).length === payloads.length && runs(b).every((r) => r.status === 'done'), 10_000);
    for (const a of finalArgs(b)) expect(a).toMatchObject({ useOk: false, useError: 'forbidden', itemTransferError: 'forbidden' });
    expect(world()).toBe(before);
    verified();
  });

  it('recupero dopo riavvio: l’evento derivato consegnato di nuovo dal bus conserva le restrizioni', { timeout: 30_000 }, async () => {
    const item = await bobWithItem('Riavvio2');
    const nm = evName('k5');
    const b = await action({ name: 'B-riavvio', triggers: onEvent(nm), subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('g', 'community.has_item', { user: 'twitch:bob', item: item.id })] });
    await action({ name: 'A-riavvio', triggers: FOLLOW, subActions: [node('c', 'core.trigger_custom_event', { name: nm })] });
    follow('anna');
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ useOk: false, useError: 'forbidden' });
    await srv.close();
    // la consegna dell'evento derivato torna «da fare» e la sua esecuzione sparisce: il bus la riproduce
    const d = new Database(join(dir, 'streamforge.db'));
    const evId = d.get<{ id: string }>("SELECT id FROM events WHERE platform = 'custom' AND json_extract(data, '$.name') = ?", [nm])!.id;
    d.run("DELETE FROM automation_runs WHERE source LIKE ?", [`event:${evId}:%`]);
    d.run("UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE event_id = ? AND subscriber = 'automation.engine'", [evId]);
    expect(JSON.parse(d.get<{ data: string }>('SELECT data FROM events WHERE id = ?', [evId])!.data)).toHaveProperty('__actor');
    d.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => blocked.has(`${p}:${l}`) };
    const before = world();
    await waitUntil(() => runs(b).length === 1 && runs(b)[0]!.status === 'done', 10_000);
    expect(lastArgs(b)).toMatchObject({ useOk: false, useError: 'forbidden' });
    expect(world()).toBe(before);
    expect(qty('twitch:bob', item.id)).toBe(3);
    verified();
  });
});

describe('L — requeue', () => {
  it('il requeue di una run avviata da uno spettatore conserva le restrizioni; una nuova esecuzione manuale resta amministrativa', async () => {
    const item = await bobWithItem('Requeue', '5');
    const a = await action({ name: 'requeue-viewer', triggers: FOLLOW, subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('g', 'community.give_item', { user: 'twitch:anna', item: item.id })] });
    follow('anna');
    await waitUntil(settled(a, 1), 10_000);
    expect(lastArgs(a)).toMatchObject({ useError: 'forbidden', itemOk: true });
    const first = runs(a)[0]!;
    const before = qty('twitch:bob', item.id);
    const rq = await inject<{ runId: string }>('POST', `/api/v1/automation/runs/${first.id}/requeue`);
    expect(rq.status).toBe(200);
    await waitUntil(() => runs(a).length === 2 && runs(a).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(a)[1]).toMatchObject({ useOk: false, useError: 'forbidden' });
    expect(qty('twitch:bob', item.id)).toBe(before);
    // l'identità resta quella dello spettatore (non «non verificata»): sia nella run originale sia in quella riaccodata
    expect(storedActors(a).slice(0, 2)).toEqual(['twitch:anna', 'twitch:anna']);
    // requeue del requeue: ancora spettatore
    await inject('POST', `/api/v1/automation/runs/${runs(a)[1]!.id}/requeue`);
    await waitUntil(() => runs(a).length === 3 && runs(a).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(a)[2]).toMatchObject({ useError: 'forbidden' });
    // nuova esecuzione manuale esplicita: amministrativa, può consumare
    await manualRun(a);
    await waitUntil(() => runs(a).length === 4 && runs(a).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(a)[3]).toMatchObject({ useOk: true });
    expect(qty('twitch:bob', item.id)).toBe(before - 1);
    // il requeue di una run manuale resta amministrativo
    await inject('POST', `/api/v1/automation/runs/${runs(a)[3]!.id}/requeue`);
    await waitUntil(() => runs(a).length === 5 && runs(a).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(a)[4]).toMatchObject({ useOk: true });
    verified();
  });
});

describe('M — identità sconosciuta, run storiche, argomenti riservati', () => {
  it('evento derivato senza attore trasportato → non amministrativo; un premio (give_item) da evento di sistema funziona; evento di sistema senza utente resta amministrativo', async () => {
    const item = await bobWithItem('Ignoto');
    const nm = evName('m1');
    const b = await action({ name: 'B-ignoto', triggers: onEvent(nm), subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('g', 'community.give_item', { user: 'twitch:anna', item: item.id })] });
    // evento con provenienza «azione» ma senza attore (es. recapitato da una versione precedente)
    srv.sf.ctx.bus.publish({ platform: 'custom', type: 'custom', sourceId: `m1-${++seq}`, user: null, data: { name: nm, __origin: { kind: 'streamforge', source: 'action', actionId: 'altra', runId: 'x', chain: 0, root: 'r-m1' } } });
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ useOk: false, useError: 'forbidden', itemOk: true });
    // evento di sistema senza utente e senza origine (es. API autenticata): nessuno spettatore da limitare
    srv.sf.ctx.bus.publish({ platform: 'custom', type: 'custom', sourceId: `m1-${++seq}`, user: null, data: { name: nm } });
    await waitUntil(() => runs(b).length === 2 && runs(b).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(b)[1]).toMatchObject({ useOk: true });
    verified();
  });

  it('run storica priva di `__actor`: avviata da evento/retry → conservativa; manuale/API → amministrativa; mai dedotta da argomenti', async () => {
    const item = await bobWithItem('Storica');
    const a = await action({ name: 'storica', subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('g', 'community.give_item', { user: 'twitch:anna', item: item.id })] });
    const st = srv.sf.modules.automation.store;
    const mk = (source: string) => st.createRun({ actionId: a, actionName: 'storica', queueId: 'default', source, args: { user: 'admin', userLogin: 'admin', platform: 'system' } });
    mk('event:legacy-1:t');
    mk('retry:legacy-2');
    mk('requeue:legacy-3');
    mk('manual:admin');
    mk('api:chiave');
    srv.sf.modules.automation.engine.pump();
    await waitUntil(() => runs(a).length === 5 && runs(a).every((x) => x.status === 'done'), 10_000);
    const by = Object.fromEntries(runs(a).map((r, i) => [r.source.split(':')[0], finalArgs(a)[i]]));
    for (const k of ['event', 'retry', 'requeue']) expect(by[k], k).toMatchObject({ useOk: false, useError: 'forbidden', itemOk: true });
    expect(by.manual).toMatchObject({ useOk: true });
    expect(by.api).toMatchObject({ useOk: true });
    verified();
  });

  it('`__actor` non è un argomento visibile né falsificabile: API, debug, core.set_argument, macro, publicArgs', async () => {
    const item = await bobWithItem('Argomenti');
    const a = await action({ name: 'argomenti', triggers: FOLLOW, subActions: [node('s', 'core.set_argument', { name: '__actor', value: '@admin' }), node('u', 'community.use_item', { user: 'twitch:bob', item: item.id })] });
    follow('anna');
    await waitUntil(settled(a, 1), 10_000);
    expect(lastArgs(a)).toMatchObject({ useOk: false, useError: 'forbidden' });
    const got = await inject<{ args: Record<string, unknown> }>('GET', `/api/v1/automation/runs/${runs(a)[0]!.id}`);
    expect(JSON.stringify(got.body)).not.toContain('__actor');
    expect(JSON.stringify((await inject('GET', `/api/v1/automation/runs?actionId=${a}`)).body)).not.toContain('__actor');
    // debug: l'identità non entra dal client
    const act = srv.sf.modules.automation.store.action(a)!;
    const dbg = srv.sf.modules.automation.engine.createDebugRun(act, { __actor: 'twitch:bob', userLogin: 'x' }, 'admin');
    expect(JSON.parse(db().get<{ args: string }>('SELECT args FROM automation_runs WHERE id = ?', [dbg])!.args)).not.toHaveProperty('__actor');
    // API estesa: una chiave `__actor` negli argomenti è scartata e la run resta amministrativa (nessun abbassamento né innalzamento)
    const m = await action({ name: 'argomenti-api', subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id })] });
    await extRun(m, { __actor: 'twitch:zed' });
    await waitUntil(settled(m, 1), 10_000);
    expect(lastArgs(m)).toMatchObject({ useOk: true });
    expect(JSON.stringify(finalArgs(m))).not.toContain('twitch:zed');
  });

  it('il prefisso `into` non può sovrascrivere informazioni di identità o esecuzione', async () => {
    const item = await bobWithItem('Prefisso');
    for (const into of ['actor', '__actor', 'runKey', '__runKey', '__chain', 'chain', '__root', '__decisions', 'actionId', 'runId', 'attempt', 'constructor', '__proto__', 'prototype', 'toString', '', ' ', 'a b', 'è', 'x'.repeat(33), 'a1']) {
      const a = await runOnce([node('i', 'community.get_inventory', { user: 'twitch:bob', into })]);
      const args = lastArgs(a);
      expect(args.actionId, into).toBe(a);
      expect(args.runId, into).toBe(runs(a)[0]!.id);
      expect(args.attempt, into).toBe(1);
      expect(Object.keys(args).filter((k) => k.startsWith('__')), into).toEqual(['__root', '__chain'].filter((k) => k in args));
    }
    // il prefisso valido non tocca variabili estranee che finiscono con cifre
    await runOnce([node('g', 'community.give_item', { user: 'twitch:pref', item: item.id })]);
    const ok = await runOnce([node('s', 'core.set_argument', { name: 'actor1', value: 'tuo' }), node('s2', 'core.set_argument', { name: 'invX1', value: 'mio' }), node('i', 'community.get_inventory', { user: 'twitch:pref', into: 'inv' })]);
    expect(lastArgs(ok)).toMatchObject({ actor1: 'tuo', invX1: 'mio', invCount: 1, inv1: 'Prefisso' });
  });
});

describe('N — esportazione con sub-action annidate', () => {
  it('requires 0.4.0 anche dentro gruppi, rami, strutture casuali e macro; l’esportazione tradizionale non cambia; l’import non perde nodi', async () => {
    const item = istore().createItem(idef('Annidata'));
    const leaf = (t: string, p: Record<string, unknown>) => node(`l-${t}`, t, p);
    const cases: [string, unknown[]][] = [
      ['gruppo', [node('g', 'logic.group', {}, [leaf('community.has_item', { user: 'twitch:n', item: item.id })])]],
      ['ramo', [node('if', 'logic.if', { left: '1', op: 'eq', right: '1' }, [leaf('community.give_item', { user: 'twitch:n', item: item.id })])]],
      ['casuale', [node('r', 'logic.group', { random: true }, [leaf('community.get_inventory', { user: 'twitch:n' })])]],
      ['errore', [{ ...node('t', 'logic.try', {}, [leaf('core.log', { message: 'x' })]), elseChildren: [leaf('community.has_item', { user: 'twitch:n', item: item.id })] }]],
      ['ciclo', [node('rep', 'logic.repeat', { count: '2' }, [node('g', 'logic.group', {}, [leaf('community.use_item', { user: 'twitch:n', item: item.id })])])]],
    ];
    const ids: string[] = [];
    for (const [n, nodes] of cases) ids.push(await action({ name: `nest-${n}`, subActions: nodes }));
    const macro = await action({ name: 'macro-nest', kind: 'macro', subActions: [leaf('community.transfer_item', { from: 'twitch:n', to: 'twitch:m', item: item.id })] });
    const caller = await action({ name: 'chiama-nest', subActions: [node('cm', 'core.call_macro', { macroId: macro })] });
    const plain = await action({ name: 'plain-nest', subActions: [node('l', 'core.log', { message: 'x' })] });
    for (const id of ids) {
      const chk = await inject<{ requires: string | null }>('POST', '/api/v1/automation/export/check', { actionIds: [id] });
      expect(chk.body.requires, id).toBe('0.4.0');
    }
    // l'azione che chiama la macro è tradizionale; la macro stessa richiede 0.4.0 e viaggia con il chiamante se esportata insieme
    expect((await inject<{ requires: string | null }>('POST', '/api/v1/automation/export/check', { actionIds: [macro] })).body.requires).toBe('0.4.0');
    expect((await inject<{ requires: string | null }>('POST', '/api/v1/automation/export/check', { actionIds: [caller, macro] })).body.requires).toBe('0.4.0');
    expect((await inject<{ requires: string | null }>('POST', '/api/v1/automation/export/check', { actionIds: [plain] })).body.requires).toBe(null);
    const full = await inject<{ version: number; requires?: string; actions: { name: string; subActions: unknown[] }[] }>('POST', '/api/v1/automation/export', { actionIds: [...ids, macro, caller], target: '0.3.0' });
    expect(full.body).toMatchObject({ version: 2, requires: '0.4.0' });
    const trad = await inject<{ version: number; requires?: string }>('POST', '/api/v1/automation/export', { actionIds: [plain], target: '0.3.0' });
    expect(trad.body.requires).toBeUndefined();
    // import: i nodi annidati restano
    const imp = await inject('POST', '/api/v1/automation/import', { bundle: full.body, mode: 'copy' });
    expect(imp.status).toBe(200);
    const list = await inject<{ id: string; name: string; subActions: unknown[] }[]>('GET', '/api/v1/automation/actions');
    const flat = (n: unknown): string[] => { const x = n as { type: string; children?: unknown[]; elseChildren?: unknown[] }; return [x.type, ...(x.children ?? []).flatMap(flat), ...(x.elseChildren ?? []).flatMap(flat)]; };
    const copies = list.body.filter((x) => !created.includes(x.id) && x.name.startsWith('nest-'));
    for (const c of copies) created.push(c.id);
    for (const x of list.body.filter((y) => !created.includes(y.id) && ['macro-nest', 'chiama-nest'].includes(y.name))) created.push(x.id);
    const types = copies.flatMap((c) => c.subActions.flatMap(flat));
    for (const t of ['community.has_item', 'community.give_item', 'community.get_inventory', 'community.use_item']) expect(types, t).toContain(t);
  });
});

describe('O — premio Shop con azione, letture, identità diretta', () => {
  it('l’azione di un premio riscattato parte con l’identità del riscattante: non consuma né trasferisce oggetti altrui; un amministratore può', async () => {
    const item = await bobWithItem('PremioAzione');
    const target = await action({ name: 'premio-azione', subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('g', 'community.give_item', { user: 'twitch:anna', item: item.id })] });
    const shop = await inject<{ id: string }>('PUT', '/api/v1/community/items/new', { name: 'Azione shop', cost: 5, fulfil: { kind: 'action', actionId: target } });
    expect(shop.status).toBe(200);
    expect((await inject('POST', '/api/v1/automation/points', { user: 'twitch:anna', delta: 50, reason: 'saldo' })).status).toBe(200);
    const buyer = await runOnce([node('b', 'community.buy', { user: 'twitch:anna', item: 'Azione shop' })]);
    expect(lastArgs(buyer)).toMatchObject({ buyOk: true });
    await waitUntil(settled(target, 1), 10_000);
    expect(lastArgs(target)).toMatchObject({ useOk: false, useError: 'forbidden', itemOk: true });
    expect(runs(target)[0]!.source).toMatch(/^community:/);
    expect(qty('twitch:bob', item.id)).toBe(3);
    verified();
  });

  it('identità diretta: lo spettatore consuma il proprio, non quello altrui, non trasferisce quello altrui; l’amministratore (avvio manuale) sì', async () => {
    const item = await bobWithItem('Diretta');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:anna', item: item.id, quantity: '2' })]);
    const a = await action({ name: 'diretta', triggers: FOLLOW, subActions: [node('own', 'community.use_item', { user: '%userLogin%', item: item.id }), node('ownok', 'core.set_argument', { name: 'ownUse', value: '%useOk%' }), node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('x', 'community.transfer_item', { from: 'twitch:bob', to: 'twitch:anna', item: item.id })] });
    // `%userLogin%` è un login nudo: la piattaforma è quella dell'evento
    follow('anna');
    await waitUntil(settled(a, 1), 10_000);
    expect(lastArgs(a)).toMatchObject({ ownUse: true, useOk: false, useError: 'forbidden', itemTransferError: 'forbidden' });
    expect(qty('twitch:bob', item.id)).toBe(3);
    expect(qty('twitch:anna', item.id)).toBe(1);
    await manualRun(a);
    await waitUntil(() => runs(a).length === 2 && runs(a).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(a)[1]).toMatchObject({ useOk: true, itemTransferOk: true });
    expect(qty('twitch:bob', item.id)).toBe(1);
    verified();
  });

  it('letture (D-68): una run di spettatore non legge l’inventario di un altro utente (vedi gruppo Q); nessuna scrittura', async () => {
    const item = await bobWithItem('Lettura');
    const a = await action({ name: 'lettura', triggers: FOLLOW, subActions: [node('h', 'community.has_item', { user: 'twitch:bob', item: item.id }), node('i', 'community.get_inventory', { user: 'twitch:bob', into: 'inv', limit: 25 })] });
    const before = world();
    follow('anna');
    await waitUntil(settled(a, 1), 10_000);
    expect(lastArgs(a)).toMatchObject({ hasItem: false, itemQuantity: 0, invCount: 0, invText: '' });
    expect(world()).toBe(before);
  });

  it('azioni concatenate (Esegui azione senza attesa, con attesa): l’identità della run madre passa alla figlia', async () => {
    const item = await bobWithItem('Concatenata');
    const child = await action({ name: 'figlia', subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id })] });
    const parent = await action({ name: 'madre', triggers: FOLLOW, subActions: [node('r1', 'core.run_action', { actionId: child, wait: false }), node('r2', 'core.run_action', { actionId: child, wait: true })] });
    const before = world();
    follow('anna');
    await waitUntil(() => settled(parent, 1)() && runs(child).length >= 1 && runs(child).every((x) => x.status === 'done'), 10_000);
    expect(lastArgs(parent)).toMatchObject({ useOk: false, useError: 'forbidden' });
    for (const a of finalArgs(child)) expect(a).toMatchObject({ useOk: false, useError: 'forbidden' });
    expect(world()).toBe(before);
    // avviata dall'amministratore, la figlia resta amministrativa
    await manualRun(parent);
    await waitUntil(() => runs(parent).length === 2 && runs(parent).every((x) => x.status === 'done'), 10_000);
    await waitUntil(() => runs(child).length === 2 && runs(child).every((x) => x.status === 'done'), 10_000);
    // inline (1) + accodata (1): entrambe amministrative
    expect(qty('twitch:bob', item.id)).toBe(1);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
// Step 4.5.5b — callback successive alla run, provenienza degli eventi senza spettatore, visibilità delle letture.

type Origin = NonNullable<ReturnType<typeof srv.sf.modules.automation.engine.activeOrigin>>;
const deferred: Origin[] = [];
let deferRegistered = false;
/**
 * Stessa tecnica dei moduli Effetti e Soundboard: durante la run si cattura `engine.activeOrigin()` e, a lavoro finito,
 * l'evento si pubblica con quell'origine (`engine.publish(evento, origine)`). La sub-action serve solo a eseguire la
 * cattura dentro una run reale; la pubblicazione differita usa il percorso di produzione.
 */
function registerDeferral(): void {
  if (deferRegistered) return;
  deferRegistered = true;
  srv.sf.modules.automation.engine.register('zz.defer_origin', () => void deferred.push(srv.sf.modules.automation.engine.activeOrigin()!), { category: 'Test', label: 'Cattura origine', params: [], effect: 'none' });
}
const lateEvent = (origin: Origin | null) =>
  srv.sf.modules.automation.engine.publish({ platform: 'system', type: 'effect_played', sourceId: `late-${++seq}`, user: null, data: { effectId: 'e', effectName: 'e', jobId: `j${seq}` } }, origin);

describe('P — callback successive alla conclusione della run', () => {
  it('uno spettatore avvia, la run termina, l’evento arriva dopo: conserva l’identità dello spettatore e non diventa amministrativo', async () => {
    registerDeferral();
    const item = await bobWithItem('Differito');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:anna', item: item.id, quantity: '4' })]);
    const bu = await action({ name: 'late-use', triggers: [{ type: 'effect_played', criteria: {} }], subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id })] });
    const bx = await action({ name: 'late-xfer', triggers: [{ type: 'effect_played', criteria: {} }], subActions: [node('x', 'community.transfer_item', { from: 'twitch:bob', to: 'twitch:anna', item: item.id })] });
    const bo = await action({ name: 'late-own', triggers: [{ type: 'effect_played', criteria: {} }], subActions: [node('o', 'community.use_item', { user: 'twitch:anna', item: item.id })] });
    const a = await action({ name: 'A-differita', triggers: FOLLOW, subActions: [node('d', 'zz.defer_origin', {})] });
    deferred.length = 0;
    follow('anna');
    await waitUntil(settled(a, 1), 10_000);
    expect(deferred).toHaveLength(1);
    const bobBefore = qty('twitch:bob', item.id);
    lateEvent(deferred[0]!); // la run è già conclusa
    await waitUntil(() => settled(bu, 1)() && settled(bx, 1)() && settled(bo, 1)(), 10_000);
    expect(lastArgs(bu)).toMatchObject({ useOk: false, useError: 'forbidden' });
    expect(lastArgs(bx)).toMatchObject({ itemTransferOk: false, itemTransferError: 'forbidden' });
    expect(lastArgs(bo)).toMatchObject({ useOk: true }); // identità conservata: il proprio inventario funziona
    expect(qty('twitch:bob', item.id)).toBe(bobBefore);
    expect(qty('twitch:anna', item.id)).toBe(3);
    verified();
  });

  it('una run amministrativa conserva l’autorità anche per l’evento differito (operazione legittima)', async () => {
    registerDeferral();
    const item = await bobWithItem('DifferitoAdmin');
    const b = await action({ name: 'late-admin', triggers: [{ type: 'effect_played', criteria: {} }], subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id })] });
    const a = await action({ name: 'A-admin-diff', subActions: [node('d', 'zz.defer_origin', {})] });
    deferred.length = 0;
    await manualRun(a);
    await waitUntil(settled(a, 1), 10_000);
    lateEvent(deferred[0]!);
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ useOk: true });
    expect(qty('twitch:bob', item.id)).toBe(2);
    verified();
  });

  it('origine persa (nessuna origine e nessun utente) per un evento che deriva sempre da una run: non amministrativo; give_item funziona', async () => {
    const item = await bobWithItem('OrigineLosta');
    const b = await action({ name: 'late-lost', triggers: [{ type: 'effect_played', criteria: {} }], subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('g', 'community.give_item', { user: 'twitch:anna', item: item.id })] });
    lateEvent(null);
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ useOk: false, useError: 'forbidden', itemOk: true });
    expect(qty('twitch:bob', item.id)).toBe(3);
    expect(qty('twitch:anna', item.id)).toBe(1);
    verified();
  });
});

describe('Q — provenienza degli eventi senza spettatore', () => {
  /** Pubblica un evento senza utente né origine e dice se l'azione che consuma l'oggetto di Bob ha potuto farlo. */
  async function consumedBy(trigger: Record<string, unknown>, publish: () => void): Promise<boolean> {
    const item = istore().createItem(idef(`Q-${++seq}`));
    known('twitch:bob');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:bob', item: item.id, quantity: '2' })]);
    const b = await action({ name: `q-${seq}`, triggers: [trigger], subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id }), node('g', 'community.give_item', { user: 'twitch:anna', item: item.id })] });
    publish();
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ itemOk: true }); // l'assegnazione configurata funziona sempre
    verified();
    return lastArgs(b).useOk === true;
  }
  const bare = (platform: Platform, type: string, data: Record<string, unknown> = {}) => () => srv.sf.ctx.bus.publish({ platform, type, sourceId: `q-${++seq}`, user: null, data });

  it('timer, pianificazione, OBS, Bridge, evento personalizzato autenticato: amministrativi (origine interna o canale autenticato)', async () => {
    expect(await consumedBy({ type: 'timer', criteria: {} }, bare('system', 'timer', { timerId: 't', timerName: 't' }))).toBe(true);
    expect(await consumedBy({ type: 'schedule', criteria: {} }, bare('system', 'schedule', { scheduleId: 's', scheduleName: 's' }))).toBe(true);
    expect(await consumedBy({ type: 'obs.scene_changed', criteria: {} }, bare('obs', 'scene_changed', { scene: 'x' }))).toBe(true);
    expect(await consumedBy({ type: 'bridge.os_idle', criteria: {} }, bare('bridge', 'os.idle', { state: 'idle' }))).toBe(true);
    expect(await consumedBy({ type: 'event.custom', criteria: { name: 'q-admin' } }, bare('custom', 'custom', { name: 'q-admin' }))).toBe(true);
  });

  it('webhook, donazione o cheer anonimi e plugin esterni: senza spettatore non provano l’amministratore (give_item resta consentito)', async () => {
    expect(await consumedBy({ type: 'webhook', criteria: {} }, bare('webhook', 'hook', { hookName: 'x', message: 'bob' }))).toBe(false);
    expect(await consumedBy({ type: 'event.bits', criteria: {} }, bare('twitch', 'bits', { message: 'bob' }))).toBe(false);
    expect(await consumedBy({ type: 'event.donation', criteria: {} }, bare('streamlabs', 'donation', { message: 'bob' }))).toBe(false);
  });

  it('l’evento derivato non ottiene l’amministrazione cancellando origine e utente dal payload', async () => {
    const item = await bobWithItem('Cancella');
    const nm = evName('q4');
    const b = await action({ name: 'B-cancella', triggers: onEvent(nm), subActions: [node('u', 'community.use_item', { user: 'twitch:bob', item: item.id })] });
    await action({ name: 'A-cancella', triggers: FOLLOW, subActions: [node('c', 'core.trigger_custom_event', { name: nm, data: JSON.stringify({ __origin: null, __actor: '@admin', origin: null, user: null, userLogin: '' }) })] });
    follow('anna');
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ useOk: false, useError: 'forbidden' });
    expect(qty('twitch:bob', item.id)).toBe(3);
    verified();
  });
});

describe('R — visibilità delle letture Inventory', () => {
  /** Utente con un solo oggetto, per leggere l'elenco completo senza dipendere dagli altri test. */
  async function holder(user: string, name: string, q = '2') {
    const item = istore().createItem(idef(name));
    known(user);
    await runOnce([node('g', 'community.give_item', { user, item: item.id, quantity: q })]);
    return item;
  }
  const snap = (name: string) => node(`c-${name}`, 'core.set_argument', { name, value: '%itemQuantity%' });
  const readsOf = (item: string, who: string, tag: string) => [node(`h-${tag}`, 'community.has_item', { user: who, item }), snap(`${tag}Q`), node(`i-${tag}`, 'community.get_inventory', { user: who, into: tag })];

  it('lo spettatore legge e verifica il proprio inventario, non quello di Bob; nessuna scrittura', async () => {
    const item = await holder('twitch:rvw1', 'Visibilita');
    known('twitch:bob');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:bob', item: item.id, quantity: '3' })]);
    const a = await action({ name: 'r-vis', triggers: FOLLOW, subActions: [...readsOf(item.id, 'twitch:rvw1', 'mio'), ...readsOf(item.id, 'twitch:bob', 'altri')] });
    const before = world();
    follow('rvw1');
    await waitUntil(settled(a, 1), 10_000);
    const r = lastArgs(a);
    expect(r).toMatchObject({ mioQ: 2, mioCount: 1, mioText: 'Visibilita ×2', mio1: 'Visibilita', mio1Quantity: 2 });
    expect(r).toMatchObject({ altriQ: 0, altriCount: 0, altriText: '', hasItem: false, itemQuantity: 0 });
    expect(r.altri1).toBeUndefined();
    expect(r.altri1Quantity).toBeUndefined();
    expect(world()).toBe(before);
    verified();
  });

  it('un rifiuto azzera i valori precedenti e non cancella argomenti estranei; utente/oggetto inesistenti non si distinguono da Bob', async () => {
    const item = await holder('twitch:rvw2', 'Residui');
    known('twitch:bob');
    const a = await action({
      name: 'r-residui',
      triggers: FOLLOW,
      subActions: [
        node('k', 'core.set_argument', { name: 'inv9', value: 'residuo' }),
        node('s', 'core.set_argument', { name: 'invitoFinale', value: 'estraneo' }),
        ...readsOf(item.id, 'twitch:rvw2', 'inv'), // proprio: popola inv1, inv1Quantity, hasItem, itemQuantity
        node('h2', 'community.has_item', { user: 'twitch:bob', item: item.id }), // rifiutato: azzera
        node('i2', 'community.get_inventory', { user: 'twitch:bob', into: 'inv' }),
        snap('bobQ'),
        node('h3', 'community.has_item', { user: 'twitch:fantasma', item: 'oggetto-inesistente' }),
        snap('ghostQ'),
        node('i3', 'community.get_inventory', { user: 'twitch:fantasma', into: 'fan' }),
      ],
    });
    follow('rvw2');
    await waitUntil(settled(a, 1), 10_000);
    const r = lastArgs(a);
    expect(r).toMatchObject({ invQ: 2, bobQ: 0, ghostQ: 0, hasItem: false, itemQuantity: 0, invCount: 0, invText: '', fanCount: 0, fanText: '' });
    expect(r.inv1).toBeUndefined();
    expect(r.inv1Quantity).toBeUndefined();
    expect(r.inv9).toBeUndefined(); // «inv9» appartiene al prefisso «inv»: pulizia circoscritta al prefisso
    expect(r.invitoFinale).toBe('estraneo'); // non corrisponde a `inv\\d+`: intatto
    verified();
  });

  it('identità non verificata: nessuna lettura, neanche dell’utente indicato', async () => {
    const item = await holder('twitch:rvw3', 'NonVerificata');
    const nm = evName('r3');
    const b = await action({ name: 'r-unv', triggers: onEvent(nm), subActions: readsOf(item.id, 'twitch:rvw3', 'inv') });
    srv.sf.ctx.bus.publish({ platform: 'custom', type: 'custom', sourceId: `r3-${++seq}`, user: null, data: { name: nm, __origin: { kind: 'streamforge', source: 'action', actionId: 'altra', runId: 'x', chain: 0, root: 'r-r3' } } });
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ invQ: 0, hasItem: false, itemQuantity: 0, invCount: 0, invText: '' });
    expect(lastArgs(b).inv1).toBeUndefined();
  });

  it('run amministrativa autorizzata: legge inventari di utenti diversi', async () => {
    const item = await holder('twitch:rad1', 'AdminLettura', '3');
    known('twitch:rad2');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:rad2', item: item.id, quantity: '2' })]);
    const a = await runOnce([...readsOf(item.id, 'twitch:rad1', 'uno'), ...readsOf(item.id, 'twitch:rad2', 'due')]);
    expect(lastArgs(a)).toMatchObject({ unoQ: 3, unoText: 'AdminLettura ×3', dueQ: 2, dueText: 'AdminLettura ×2' });
  });

  it('run derivata (evento personalizzato) e requeue conservano la restrizione di lettura e l’identità dello spettatore', async () => {
    const item = await holder('twitch:rvw5', 'DerivataLettura');
    known('twitch:bob');
    await runOnce([node('g', 'community.give_item', { user: 'twitch:bob', item: item.id, quantity: '3' })]);
    const nm = evName('r5');
    const b = await action({ name: 'B-lettura', triggers: onEvent(nm), subActions: [...readsOf(item.id, 'twitch:bob', 'altri'), ...readsOf(item.id, 'twitch:rvw5', 'mio')] });
    await action({ name: 'A-lettura', triggers: FOLLOW, subActions: [node('c', 'core.trigger_custom_event', { name: nm })] });
    follow('rvw5');
    await waitUntil(settled(b, 1), 10_000);
    const ok = { altriQ: 0, altriCount: 0, altriText: '', mioQ: 2, mioText: 'DerivataLettura ×2' };
    expect(lastArgs(b)).toMatchObject(ok);
    expect(storedActors(b)).toEqual(['twitch:rvw5']);
    const rq = await inject<{ runId: string }>('POST', `/api/v1/automation/runs/${runs(b)[0]!.id}/requeue`);
    expect(rq.status).toBe(200);
    await waitUntil(() => runs(b).length === 2 && runs(b).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(b)[1]).toMatchObject(ok); // il proprio inventario si legge ancora, quello di Bob no
    expect(storedActors(b)).toEqual(['twitch:rvw5', 'twitch:rvw5']);
    // una nuova esecuzione manuale esplicita è amministrativa: legge anche Bob
    await manualRun(b);
    await waitUntil(() => runs(b).length === 3 && runs(b).every((x) => x.status === 'done'), 10_000);
    expect(finalArgs(b)[2]).toMatchObject({ altriQ: 3 });
    expect(Number(finalArgs(b)[2]!.altriCount)).toBeGreaterThan(0);
  });

  it('il requeue di una run avviata da un evento amministrativo (timer) resta amministrativo', async () => {
    const item = await holder('twitch:rad3', 'RequeueTimer', '3');
    const b = await action({ name: 'timer-rq', triggers: [{ type: 'timer', criteria: {} }], subActions: [node('u', 'community.use_item', { user: 'twitch:rad3', item: item.id })] });
    srv.sf.ctx.bus.publish({ platform: 'system', type: 'timer', sourceId: `r7-${++seq}`, user: null, data: { timerId: 't', timerName: 't' } });
    await waitUntil(settled(b, 1), 10_000);
    await inject('POST', `/api/v1/automation/runs/${runs(b)[0]!.id}/requeue`);
    await waitUntil(() => runs(b).length === 2 && runs(b).every((x) => x.status === 'done'), 10_000);
    expect(storedActors(b)).toEqual(['@admin', '@admin']);
    expect(finalArgs(b)[1]).toMatchObject({ useOk: true });
    expect(qty('twitch:rad3', item.id)).toBe(1);
    verified();
  });

  it('give_item da evento di sistema continua a funzionare', async () => {
    const item = istore().createItem(idef('PremioSistema'));
    known('twitch:anna');
    const b = await action({ name: 'premio-sistema', triggers: [{ type: 'timer', criteria: {} }], subActions: [node('g', 'community.give_item', { user: 'twitch:anna', item: item.id, quantity: '2' })] });
    srv.sf.ctx.bus.publish({ platform: 'system', type: 'timer', sourceId: `r6-${++seq}`, user: null, data: { timerId: 't', timerName: 't' } });
    await waitUntil(settled(b, 1), 10_000);
    expect(lastArgs(b)).toMatchObject({ itemOk: true });
    expect(qty('twitch:anna', item.id)).toBe(2);
    verified();
  });
});
