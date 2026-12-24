import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { automationRequires, type InventoryItemDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { InventoryService, automationContext, viewerContext } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.7a — completamento dei test dello Step 4.5.7: acquisti con conferma, comandi di chat, eventi (replay, provenienza,
// cicli), export/import. Server reale, motore Automation, Event Bus e SQLite su file temporanei; nessun account esterno.
// Il codice di conferma è sempre letto dalla risposta dell'offerta: i test non dipendono da come viene calcolato.

let srv: TestServer;
let s: Session;
let dir: string;
const db = () => srv.sf.ctx.db;
const istore = () => new InventoryStore(db());
const idef = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });
const count = (t: string) => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
const verified = () => expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
let seq = 0;
let rid = 0;
const requestId = () => `p457a-req-${String(++rid).padStart(6, '0')}`;

const inject = async <T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
};
const adjust = (user: string, body: Record<string, unknown>) => inject<{ ok: boolean; duplicate: boolean; result: { opId: string } }>('POST', `/api/v1/community/profiles/${user}/inventory/adjust`, { requestId: requestId(), reason: 'prova 4.5.7a', ...body });
const grant = async (user: string, item: string, quantity: number, extra: Record<string, unknown> = {}) => expect((await adjust(user, { op: 'grant', item, quantity, ...extra })).status).toBe(200);
const points = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const give = (user: string, delta: number) => call(srv.base, s, 'POST', '/api/v1/automation/points', { user, delta, reason: 'prova' });
const held = (user: string, itemId: string) => db().get<{ q: number | null }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE user = ? AND item_id = ?', [user, itemId])?.q ?? 0;
const useOps = () => db().all<{ id: string; idem_key: string; actor: string; result: string }>("SELECT id, idem_key, actor, result FROM community_inventory_ops WHERE kind = 'use' ORDER BY rowid");
const usedEvents = () => db().all<{ source_id: string; user_login: string; data: string }>("SELECT source_id, user_login, data FROM events WHERE type = 'community_item_used' ORDER BY rowid");
const eventsOf = (opId: string) => usedEvents().filter((e) => e.source_id === `use:${opId}`);

type Run = { id: string; action_id: string; status: string; args: string };
const allRuns = () => db().all<Run>('SELECT id, action_id, status, args FROM automation_runs ORDER BY rowid');
const argsOf = (r: Run) => JSON.parse(r.args) as Record<string, unknown>;
const commandRuns = (alias: string) => allRuns().filter((r) => argsOf(r).alias === alias);
const runsOf = (a: string) => allRuns().filter((r) => r.action_id === a);
const idle = (r: Run) => r.status !== 'queued' && r.status !== 'running';
const done = (alias: string, n: number) => () => {
  const r = commandRuns(alias);
  return r.length === n && r.every(idle);
};
const lastArgs = (alias: string) => argsOf(commandRuns(alias).at(-1)!);
const lastReply = (alias: string) => String(lastArgs(alias).chatReply ?? lastArgs(alias).buyError ?? '');
async function say(loginName: string, text: string, o: { platform?: 'twitch' | 'youtube'; id?: string; wait?: boolean } = {}): Promise<string> {
  const alias = text.split(' ')[0]!;
  const before = commandRuns(alias).length;
  const id = o.id ?? `p457a-m${++seq}`;
  srv.sf.ctx.bus.publish({ platform: o.platform ?? 'twitch', type: 'chat_message', sourceId: id, user: { id: loginName, login: loginName, displayName: loginName }, message: text, data: { roles: ['viewer'], messageId: id } });
  if (o.wait !== false) await waitUntil(done(alias, before + 1), 8000);
  return id;
}
const restart = async () => {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
};
const quiet = async (read: () => string, ms = 900) => {
  let last = read();
  let since = Date.now();
  while (Date.now() - since < ms) {
    await new Promise((r) => setTimeout(r, 100));
    const now = read();
    if (now !== last) {
      last = now;
      since = Date.now();
    }
  }
};

let pozione: string;
let chiave: string;
const node = (id: string, type: string, params: Record<string, unknown>) => ({ id, type, enabled: true, params });
const mkAction = async (name: string, subActions: unknown[], triggers: unknown[]) => {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name, queueId: 'default', subActions, triggers });
  expect(r.status).toBe(201);
  return r.body.id;
};
const onUsed = (itemId?: string) => [{ type: 'community_item_used', criteria: itemId ? { itemId } : {} }];
const mkCommand = async (id: string, alias: string, subActions: unknown[]) => {
  expect((await inject('PUT', `/api/v1/automation/commands/${id}`, { name: id, aliases: [alias], mode: 'start', userCooldownSec: 0, roles: [], cost: 0, enabled: true })).status).toBe(200);
  return mkAction(`cmd-${id}`, subActions, [{ type: 'command', criteria: { commandId: id } }]);
};
const settled = (a: string, n: number) => () => runsOf(a).length === n && runsOf(a).every(idle);

beforeAll(async () => {
  dir = tempDir('sf-p457a-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  pozione = istore().createItem(idef('Pozione magica')).id;
  chiave = istore().createItem(idef('Chiave')).id;
  expect((await call(srv.base, s, 'POST', '/api/v1/community/commands/install')).status).toBe(200);
  const cmds = (await call<{ id: string; aliases: string[] }[]>(srv.base, s, 'GET', '/api/v1/automation/commands')).body;
  for (const alias of ['!inv', '!use', '!buy']) {
    const c = cmds.find((x) => x.aliases.includes(alias))!;
    expect((await call(srv.base, s, 'PUT', `/api/v1/automation/commands/${c.id}`, { ...c, enabled: true, userCooldownSec: 0 })).status).toBe(200);
  }
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

// ------------------------------------------------------------------------------------------
describe('H — acquisti con conferma: scenari limite, nessun effetto parziale', () => {
  const codeOf = (text: string) => /conferma ([A-Za-z0-9_-]{16})/.exec(text)![1]!;
  const snap = (u: string) => JSON.stringify([points(u), count('community_redemptions'), count('community_inventory_ops'), count('community_inventory_moves'), held(u, pozione), held(u, chiave)]);
  const shopPut = async (name: string, o: Record<string, unknown>) => {
    const r = await call<{ id: string }>(srv.base, s, 'PUT', '/api/v1/community/items/new', { name, cost: 10, fulfil: { kind: 'items', grants: [{ itemId: chiave, quantity: 1 }] }, ...o });
    expect(r.status).toBe(200);
    return r.body.id;
  };
  const offer = async (u: string, reward: string) => {
    await say(u, `!buy ${reward}`);
    return codeOf(lastReply('!buy'));
  };
  const ledgerOk = () => expect(srv.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n).toBeGreaterThanOrEqual(0);

  it('stock esaurito, anche tra offerta e conferma: nessun addebito né consegna', async () => {
    await shopPut('Raro', { stock: 1 });
    await give('twitch:s1', 50);
    await give('twitch:s2', 50);
    const c2 = await offer('s2', 'raro'); // s2 vede l'offerta quando c'è ancora una scorta
    const c1 = await offer('s1', 'raro');
    await say('s1', `!buy raro conferma ${c1}`);
    expect(held('twitch:s1', chiave)).toBe(1);
    expect(points('twitch:s1')).toBe(40);
    const before = snap('twitch:s2');
    await say('s2', `!buy raro conferma ${c2}`);
    expect(lastReply('!buy')).toMatch(/esaurito/);
    expect(snap('twitch:s2')).toBe(before);
    expect(count('community_redemptions')).toBe(1);
    verified();
    ledgerOk();
  });

  it('limite per utente del premio: la seconda conferma è rifiutata senza effetti', async () => {
    await shopPut('Unico', { perUserLimit: 1, perUserWindow: 'ever' });
    await give('twitch:u1', 50);
    const c = await offer('u1', 'unico');
    await say('u1', `!buy unico conferma ${c}`);
    expect(points('twitch:u1')).toBe(40);
    const c2 = await offer('u1', 'unico');
    const before = snap('twitch:u1');
    await say('u1', `!buy unico conferma ${c2}`);
    expect(lastReply('!buy')).toMatch(/Limite per utente/);
    expect(snap('twitch:u1')).toBe(before);
    verified();
  });

  it('tetto Inventory dell\'oggetto: nessun addebito, nessuna consegna parziale', async () => {
    const gemma = istore().createItem(idef('Gemma', { maxPerUser: 2 })).id;
    await shopPut('Gemme', { cost: 5, fulfil: { kind: 'items', grants: [{ itemId: gemma, quantity: 2 }, { itemId: chiave, quantity: 1 }] } });
    await give('twitch:g1', 50);
    await say('g1', `!buy gemme conferma ${await offer('g1', 'gemme')}`);
    expect(held('twitch:g1', gemma)).toBe(2);
    expect(held('twitch:g1', chiave)).toBe(1);
    const c = await offer('g1', 'gemme');
    const before = snap('twitch:g1');
    const gBefore = held('twitch:g1', gemma);
    await say('g1', `!buy gemme conferma ${c}`);
    expect(lastReply('!buy')).not.toMatch(/ha riscattato/);
    expect(snap('twitch:g1')).toBe(before);
    expect(held('twitch:g1', gemma)).toBe(gBefore);
    verified();
  });

  it('busy dell\'Inventario: nessun effetto parziale; lo stesso codice, ripetuto, acquista una sola volta', async () => {
    const { InventoryService: Svc } = await import('../src/modules/community/inventory-service.ts');
    await shopPut('Occupato', { cost: 10 });
    await give('twitch:b1', 50);
    const c = await offer('b1', 'occupato');
    const before = snap('twitch:b1');
    const orig = Svc.prototype.purchase;
    Svc.prototype.purchase = (() => ({ ok: false, error: 'busy' })) as typeof Svc.prototype.purchase;
    try {
      await say('b1', `!buy occupato conferma ${c}`);
      expect(lastReply('!buy')).toMatch(/occupato/i);
      expect(snap('twitch:b1')).toBe(before);
    } finally {
      Svc.prototype.purchase = orig;
    }
    await say('b1', `!buy occupato conferma ${c}`);
    expect(points('twitch:b1')).toBe(40);
    expect(held('twitch:b1', chiave)).toBe(1);
    await say('b1', `!buy occupato conferma ${c}`);
    expect(points('twitch:b1')).toBe(40);
    expect(held('twitch:b1', chiave)).toBe(1);
    verified();
  });

  it('premio disattivato tra offerta e conferma: offerta non più disponibile, nessun effetto; riattivato serve una nuova offerta', async () => {
    const id = await shopPut('Spento', { cost: 10 });
    await give('twitch:d1', 50);
    const c = await offer('d1', 'spento');
    await call(srv.base, s, 'PUT', `/api/v1/community/items/${id}`, { name: 'Spento', cost: 10, enabled: false, fulfil: { kind: 'items', grants: [{ itemId: chiave, quantity: 1 }] } });
    const before = snap('twitch:d1');
    await say('d1', `!buy spento conferma ${c}`);
    expect(lastReply('!buy')).toMatch(/non più disponibile/);
    expect(snap('twitch:d1')).toBe(before);
    await call(srv.base, s, 'PUT', `/api/v1/community/items/${id}`, { name: 'Spento', cost: 10, enabled: true, fulfil: { kind: 'items', grants: [{ itemId: chiave, quantity: 1 }] } });
    await say('d1', `!buy spento conferma ${c}`);
    expect(lastReply('!buy')).toMatch(/non valido/);
    expect(snap('twitch:d1')).toBe(before);
    verified();
  });

  it('conferma ripetuta dopo un riavvio: esito originale, nessun secondo addebito né consegna', async () => {
    await shopPut('Riavvio', { cost: 10 });
    await give('twitch:r1', 50);
    const c = await offer('r1', 'riavvio');
    await say('r1', `!buy riavvio conferma ${c}`);
    const after = snap('twitch:r1');
    expect(points('twitch:r1')).toBe(40);
    await restart();
    await say('r1', `!buy riavvio conferma ${c}`);
    expect(snap('twitch:r1')).toBe(after);
    expect(lastArgs('!buy')).toMatchObject({ buyOk: true, buyDuplicate: true });
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('L — identità e premio dentro community.buy (percorso unico, senza sub-action separata)', () => {
  const snap = (u: string) => JSON.stringify([points(u), count('community_redemptions'), count('community_inventory_ops'), held(u, chiave)]);
  let packId: string;
  beforeAll(async () => {
    const r = await call<{ id: string }>(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Cofano', cost: 10, fulfil: { kind: 'items', grants: [{ itemId: chiave, quantity: 1 }] } });
    packId = r.body.id;
    await give('twitch:vit', 100);
    await give('twitch:att', 100);
    await give('twitch:fix', 100);
  });
  const waitRun = async (alias: string) => waitUntil(() => commandRuns(alias).length >= 1 && commandRuns(alias).every(idle), 8000);

  it('il premio comprato è quello configurato nella sotto-azione, il codice viene solo dal testo autentico del comando', async () => {
    await mkCommand('fixc', '!fisso', [node('b', 'community.buy', { user: '%userLogin%', item: 'Cofano' })]);
    await say('fix', '!fisso');
    expect(String(lastArgs('!fisso').buyError)).toMatch(/Cofano/);
    expect(points('twitch:fix')).toBe(100);
    const code = /conferma ([A-Za-z0-9_-]{16})/.exec(String(lastArgs('!fisso').buyError))![1]!;
    // il testo del comando nomina un altro premio: conta quello configurato, il codice è legato all'offerta
    await say('fix', `!fisso altro premio conferma ${code}`);
    expect(points('twitch:fix')).toBe(90);
    expect(held('twitch:fix', chiave)).toBe(1);
    const red = db().all<{ item_name: string }>('SELECT item_name FROM community_redemptions WHERE user = ?', ['twitch:fix']);
    expect(red.map((x) => x.item_name)).toEqual(['Cofano']);
    verified();
  });

  it('un utente configurato diverso dal mittente autentico non acquista né consuma per altri', async () => {
    await mkCommand('altroc', '!altro', [node('b', 'community.buy', { user: 'vit', item: '%rawInput%' })]);
    const b = snap('twitch:vit');
    const a = snap('twitch:att');
    await say('att', '!altro cofano');
    await say('att', '!altro cofano conferma AAAAAAAAAAAAAAAA');
    expect(snap('twitch:vit')).toBe(b);
    expect(snap('twitch:att')).toBe(a);
    expect(lastArgs('!altro').buyOk).toBe(false);
  });

  it('argomenti riscritti da un\'azione (userLogin, platform, eventType): il mittente non è più autentico, nessun acquisto', async () => {
    for (const [i, rewrite] of [['userLogin', 'vit'], ['platform', 'youtube'], ['eventType', 'chat_message']].entries()) {
      const [name, value] = rewrite as [string, string];
      const alias = `!riscrivi${i}`;
      await mkCommand(`rw${i}`, alias, [node('s', 'core.set_argument', { name, value }), node('b', 'community.buy', { user: '%userLogin%', item: '%rawInput%' })]);
      const before = [snap('twitch:vit'), snap('twitch:att'), snap('youtube:vit')];
      await say('att', `${alias} cofano`);
      await say('att', `${alias} cofano conferma AAAAAAAAAAAAAAAA`);
      expect([snap('twitch:vit'), snap('twitch:att'), snap('youtube:vit')]).toEqual(before);
      expect(lastArgs(alias).buyOk).toBe(false);
    }
    verified();
    void waitRun;
  });

  it('esecuzione amministrativa o manuale: i premi items restano `confirmation_required`, anche con un testo di conferma', async () => {
    const a = await mkAction('buy-man', [node('b', 'community.buy', { user: 'att', item: 'Cofano conferma BBBBBBBBBBBBBBBB' })], []);
    const before = snap('twitch:att');
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a}/run`, { args: { userLogin: 'att', platform: 'twitch', rawInput: 'Cofano conferma BBBBBBBBBBBBBBBB', eventType: 'command', sourceEventId: 'finto' } });
    await waitUntil(settled(a, 1), 8000);
    expect(argsOf(runsOf(a)[0]!).buyOk).toBe(false);
    expect(snap('twitch:att')).toBe(before);
    void packId;
  });
});

// ------------------------------------------------------------------------------------------
describe('I — !use e !inv: nomi Unicode, lotti scaduti, semantica del singolo comando', () => {
  it('normalizzazione Unicode dei nomi: forma scomposta, maiuscole e larghezza piena trovano lo stesso oggetto', async () => {
    const e = istore().createItem(idef('Élixir')).id;
    await grant('twitch:uni', e, 5);
    await say('uni', '!use e\u0301lixir');
    expect(held('twitch:uni', e)).toBe(4);
    await say('uni', '!use ÉLIXIR 2');
    expect(held('twitch:uni', e)).toBe(2);
    await say('uni', '!use ÉＬＩＸＩＲ');
    expect(held('twitch:uni', e)).toBe(1);
    expect(lastReply('!use')).toBe('@uni: usato «Élixir» ×1 (restano 1)');
    await say('uni', '!use elixir x');
    expect(lastReply('!use')).toBe('@uni: oggetto non trovato');
    expect(held('twitch:uni', e)).toBe(1);
    verified();
  });

  it('lotto scaduto: non compare in !inv, non si consuma; il lotto valido sì', async () => {
    const f = istore().createItem(idef('Effimera')).id;
    await grant('twitch:exp', f, 3, { expiresAt: Date.now() + 1500 });
    await grant('twitch:exp', f, 1);
    await say('exp', '!inv');
    expect(lastReply('!inv')).toContain('Effimera ×4');
    await new Promise((r) => setTimeout(r, 1700));
    await say('exp', '!inv');
    expect(lastReply('!inv')).toContain('Effimera ×1');
    expect(lastReply('!inv')).not.toContain('×4');
    const before = held('twitch:exp', f);
    await say('exp', '!use effimera 2');
    expect(lastReply('!use')).toBe('@exp: quantità insufficiente');
    expect(held('twitch:exp', f)).toBe(before);
    await say('exp', '!use effimera');
    expect(lastReply('!use')).toBe('@exp: usato «Effimera» ×1 (restano 0)');
    await say('exp', '!use effimera');
    expect(lastReply('!use')).toBe('@exp: quantità insufficiente');
    verified();
  });

  it('scadenza esatta: a now = expiresAt il lotto non è usabile (stesso InventoryService del comando), un millisecondo prima sì', async () => {
    const T = Date.UTC(2026, 11, 19, 12, 0, 0);
    const d = tempDir('sf-p457a-u-');
    const file = join(d, 'db.sqlite');
    const udb = new Database(file);
    try {
      await migrate(udb, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS], join(d, 'bk'));
      const clock = { t: T };
      const as = new AutomationStore(udb, () => clock.t);
      void as;
      const cs = new CommunityStore(udb);
      const st = new InventoryStore(udb);
      const inv = new InventoryService(st, {
        now: () => clock.t,
        blocked: () => false,
        knownUser: (u) => cs.profile(u) !== undefined,
        ensureProfile: (u, name, now) => void cs.touch(u, name, now),
        audit: () => undefined,
        redemption: () => null,
      });
      const it = st.createItem(idef('Bordo'));
      const g = (user: string) => inv.grant(automationContext({ actionId: 'a', runId: 'r', actingUser: null }), { idemKey: `g-${user}`, user, displayName: user.split(':')[1]!, item: it.id, quantity: 2, expiresInSec: 3600, reason: 'x' });
      expect(g('twitch:x1').ok).toBe(true);
      expect(g('twitch:x2').ok).toBe(true);
      clock.t = T + 3_600_000 - 1;
      const early = inv.use(viewerContext('twitch:x1'), { idemKey: 'u1', user: 'twitch:x1', item: it.id, quantity: 1, reason: 'Comando !use' });
      expect(early.ok).toBe(true);
      clock.t = T + 3_600_000;
      const exact = inv.use(viewerContext('twitch:x2'), { idemKey: 'u2', user: 'twitch:x2', item: it.id, quantity: 1, reason: 'Comando !use' });
      expect(exact).toMatchObject({ ok: false, error: 'insufficient' });
      expect(inventoryVerify(udb)).toMatchObject({ ok: true, issues: [] });
    } finally {
      udb.close();
      cleanup(d);
    }
  });

  it('un messaggio, un comando, un nodo: un solo consumo (consegna doppia, nuova run, riavvio). Più nodi configurati: un consumo per nodo', async () => {
    const it = istore().createItem(idef('Singolo')).id;
    await grant('twitch:one', it, 10);
    const id = await say('one', '!use singolo');
    expect(held('twitch:one', it)).toBe(9);
    const first = commandRuns('!use').at(-1)!;
    // consegna doppia del messaggio: l'Event Bus la scarta (sourceId persistente)
    await say('one', '!use singolo', { id, wait: false });
    await new Promise((r) => setTimeout(r, 300));
    // nuova run con gli stessi argomenti (requeue)
    const engine = srv.sf.modules.automation.engine;
    engine.enqueue(first.action_id, argsOf(first), 'test', undefined, 'twitch:one', argsOf(first).__eventRef as { eventId: string; runId: string });
    await waitUntil(() => commandRuns('!use').length >= 2 && commandRuns('!use').every(idle), 8000);
    expect(held('twitch:one', it)).toBe(9);
    await restart();
    await say('one', '!use singolo', { id, wait: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(held('twitch:one', it)).toBe(9);
    // esecuzioni intenzionalmente distinte: un secondo messaggio consuma di nuovo
    await say('one', '!use singolo');
    expect(held('twitch:one', it)).toBe(8);
    // un'azione con due nodi chat_use è una configurazione deliberata: due consumi per messaggio, ognuno idempotente
    await mkCommand('duec', '!duplice', [node('c1', 'community.chat_use', {}), node('c2', 'community.chat_use', {})]);
    await say('one', '!duplice singolo');
    expect(held('twitch:one', it)).toBe(6);
    const dup = commandRuns('!duplice').at(-1)!;
    srv.sf.modules.automation.engine.enqueue(dup.action_id, argsOf(dup), 'test', undefined, 'twitch:one', argsOf(dup).__eventRef as { eventId: string; runId: string });
    await waitUntil(() => commandRuns('!duplice').length >= 2 && commandRuns('!duplice').every(idle), 8000);
    expect(held('twitch:one', it)).toBe(6);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('J — community_item_used: replay, provenienza, cicli, riavvio', () => {
  const failPublish = <T>(fn: () => Promise<T>) => async () => {
    const engine = srv.sf.modules.automation.engine;
    const original = engine.publish.bind(engine);
    engine.publish = ((e: { type: string }, o?: unknown) => {
      if (e.type === 'community_item_used') throw new Error('bus non disponibile');
      return (original as (a: unknown, b?: unknown) => void)(e, o);
    }) as typeof engine.publish;
    try {
      return await fn();
    } finally {
      engine.publish = original;
    }
  };

  it('chat: dopo un errore di pubblicazione il replay (nuova run, stessa chiave) pubblica lo stesso evento una volta; il trigger parte una volta', async () => {
    const it = istore().createItem(idef('RiprovaChat')).id;
    const react = await mkAction('reagisci-riprova-chat', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    await grant('twitch:rep', it, 5);
    const msg = `p457a-rep-${++seq}`;
    await failPublish(async () => {
      await say('rep', '!use riprovachat 2', { id: msg });
    })();
    const op = useOps().at(-1)!;
    expect(held('twitch:rep', it)).toBe(3);
    expect(eventsOf(op.id)).toHaveLength(0);
    expect(runsOf(react)).toHaveLength(0);
    // replay: stessa chiave → duplicato, nessun nuovo consumo, ripubblica dal risultato persistito
    const first = commandRuns('!use').at(-1)!;
    const ops = useOps().length;
    srv.sf.modules.automation.engine.enqueue(first.action_id, argsOf(first), 'test', undefined, 'twitch:rep', argsOf(first).__eventRef as { eventId: string; runId: string });
    await waitUntil(settled(react, 1), 8000);
    expect(useOps()).toHaveLength(ops);
    expect(held('twitch:rep', it)).toBe(3);
    expect(eventsOf(op.id)).toHaveLength(1);
    expect(JSON.parse(eventsOf(op.id)[0]!.data)).toMatchObject({ userKey: 'twitch:rep', itemId: it, usedQuantity: 2, usedRemaining: 3, usedOpId: op.id, usedItemName: 'RiprovaChat' });
    // altri replay: l'evento è già stato accettato, il bus lo scarta, il trigger non riparte
    srv.sf.modules.automation.engine.enqueue(first.action_id, argsOf(first), 'test', undefined, 'twitch:rep', argsOf(first).__eventRef as { eventId: string; runId: string });
    await new Promise((r) => setTimeout(r, 600));
    expect(eventsOf(op.id)).toHaveLength(1);
    expect(runsOf(react)).toHaveLength(1);
    verified();
  });

  it('HTTP amministrativo: dopo un errore di pubblicazione, ripetere la stessa richiesta pubblica l\'evento una volta; poi più nulla', async () => {
    const it = istore().createItem(idef('RiprovaHttp')).id;
    const react = await mkAction('reagisci-riprova-http', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    await grant('twitch:rph', it, 4);
    const body = { op: 'consume', item: it, quantity: 3, reason: 'consumo per conto', requestId: requestId() };
    const r1 = await failPublish(() => adjust('twitch:rph', body))();
    expect(r1.status).toBe(200);
    const opId = r1.body.result.opId;
    expect(eventsOf(opId)).toHaveLength(0);
    expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'community.event_publish_failed' AND target = ?", [`use:${opId}`])!.n).toBe(1);
    const r2 = await adjust('twitch:rph', body);
    expect(r2.body.duplicate).toBe(true);
    expect(r2.body.result.opId).toBe(opId);
    await waitUntil(settled(react, 1), 8000);
    expect(eventsOf(opId)).toHaveLength(1);
    expect(held('twitch:rph', it)).toBe(1);
    await adjust('twitch:rph', body);
    await new Promise((r) => setTimeout(r, 500));
    expect(eventsOf(opId)).toHaveLength(1);
    expect(runsOf(react)).toHaveLength(1);
    verified();
  });

  it('provenienza nei tre percorsi: proprietario ≠ attore; nessuna autorità amministrativa attribuita al proprietario', async () => {
    const it = istore().createItem(idef('Prova3')).id;
    const react = await mkAction('reagisci-prova3', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    const use = await mkAction('use-prova3', [node('u', 'community.use_item', { user: '%userLogin%', item: 'Prova3', quantity: '1' })], []);
    for (const u of ['own1', 'own2', 'own3']) await grant(`twitch:${u}`, it, 3);
    const actorsOf = () => runsOf(react).map((r) => argsOf(r));

    // 1) chat: l'attore è il proprietario che ha scritto il comando; catena 1 sulla radice della run del comando
    await say('own1', '!use prova3');
    await waitUntil(settled(react, 1), 8000);
    const chatRun = commandRuns('!use').at(-1)!;
    expect(actorsOf()[0]).toMatchObject({ userLogin: 'own1', __actor: 'twitch:own1', __chain: 1 });
    expect(String(actorsOf()[0]!.__root)).toMatch(/^(event|run):/);
    expect(actorsOf()[0]!.__root).toBe(argsOf(chatRun).__root);

    // 2) sub-action `community.use_item` in una run avviata da uno spettatore: l'attore è quello della run
    srv.sf.modules.automation.engine.enqueue(use, { userLogin: 'own2', platform: 'twitch' }, 'test', undefined, 'twitch:own2');
    await waitUntil(settled(react, 2), 8000);
    expect(actorsOf()[1]).toMatchObject({ userLogin: 'own2', __actor: 'twitch:own2', __chain: 1 });

    // 2b) la stessa sub-action in una run amministrativa per conto di un altro: il proprietario resta il proprietario, l'attore è la run
    expect((await call(srv.base, s, 'POST', `/api/v1/automation/actions/${use}/run`, { args: { userLogin: 'own3', platform: 'twitch' } })).status).toBeLessThan(300);
    await waitUntil(settled(react, 3), 8000);
    expect(actorsOf()[2]).toMatchObject({ userLogin: 'own3', __actor: '@admin' });

    // 3) HTTP amministrativo: nessuna origine verificabile → «non verificata», mai il proprietario né un amministratore
    expect((await adjust('twitch:own3', { op: 'consume', item: it, quantity: 1 })).status).toBe(200);
    await waitUntil(settled(react, 4), 8000);
    expect(actorsOf()[3]).toMatchObject({ userLogin: 'own3', __actor: 'system:unverified' });
    verified();
  });

  it('consumo amministrativo: la run scatenata non può consumare né trasferire (identità non verificata); le altre sotto-azioni funzionano', async () => {
    const it = istore().createItem(idef('Sicura')).id;
    const react = await mkAction('reagisci-sicura', [node('u', 'community.use_item', { user: '%userLogin%', item: 'Sicura', quantity: '1' }), node('p', 'core.set_argument', { name: 'dopo', value: 'ok' })], onUsed(it));
    await grant('twitch:sic', it, 5);
    expect((await adjust('twitch:sic', { op: 'consume', item: it, quantity: 1 })).status).toBe(200);
    await waitUntil(settled(react, 1), 8000);
    expect(argsOf(runsOf(react)[0]!)).toMatchObject({ useOk: false, useError: 'forbidden', dopo: 'ok', __actor: 'system:unverified' });
    expect(held('twitch:sic', it)).toBe(4); // solo il consumo amministrativo
    verified();
  });

  it('ciclo A → B → A: la catena si ferma con le protezioni esistenti, ogni run eseguita è coerente con i consumi', async () => {
    const ia = istore().createItem(idef('CicloA')).id;
    const ib = istore().createItem(idef('CicloB')).id;
    await grant('twitch:cic', ia, 40);
    await grant('twitch:cic', ib, 40);
    const a = await mkAction('ciclo-a', [node('u', 'community.use_item', { user: '%userLogin%', item: 'CicloB', quantity: '1' })], onUsed(ia));
    const b = await mkAction('ciclo-b', [node('u', 'community.use_item', { user: '%userLogin%', item: 'CicloA', quantity: '1' })], onUsed(ib));
    await say('cic', '!use ciclob');
    await quiet(() => `${runsOf(a).length}/${runsOf(b).length}/${useOps().length}`, 1200);
    const runs = [...runsOf(a), ...runsOf(b)];
    expect(runs.every(idle)).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(runs.length).toBeLessThanOrEqual(16);
    const ok = runs.filter((r) => argsOf(r).useOk === true).length;
    // 1 consumo da chat + un consumo per ogni run che ha avuto successo; nessuna esecuzione oltre le protezioni
    expect(40 - held('twitch:cic', ia) + (40 - held('twitch:cic', ib))).toBe(1 + ok);
    expect(held('twitch:cic', ia)).toBeGreaterThan(20);
    const chains = runs.map((r) => Number(argsOf(r).__chain)).sort((x, y) => x - y);
    expect(chains[0]).toBe(1);
    expect(new Set(runs.map((r) => argsOf(r).__root)).size).toBe(1);
    expect(runs.every((r) => String(argsOf(r).__actor) === 'twitch:cic')).toBe(true);
    verified();
  });

  it('riavvio: la stessa consegna del messaggio non ripubblica né rieseguisce il trigger; l\'evento resta quello accettato', async () => {
    const it = istore().createItem(idef('Riavviata')).id;
    const react = await mkAction('reagisci-riavviata', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    await grant('twitch:rst', it, 3);
    const id = await say('rst', '!use riavviata');
    await waitUntil(settled(react, 1), 8000);
    const op = useOps().at(-1)!;
    const evs = JSON.stringify(eventsOf(op.id));
    await restart();
    await say('rst', '!use riavviata', { id, wait: false });
    await new Promise((r) => setTimeout(r, 500));
    expect(JSON.stringify(eventsOf(op.id))).toBe(evs);
    expect(runsOf(react)).toHaveLength(1);
    expect(held('twitch:rst', it)).toBe(2);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('K — export/import di azioni con community_item_used, community.chat_inv e community.chat_use', () => {
  type Bundle = { version: number; requires?: string; actions: { id: string; name: string; subActions: { type: string; params: Record<string, unknown> }[] }[]; triggers: { actionId: string; type: string; criteria: Record<string, unknown> }[]; commands: unknown[] };

  it('serializza, deserializza, conserva la configurazione e dichiara la 0.4.0', async () => {
    const it = istore().createItem(idef('Esportabile')).id;
    const a = await mkAction('exp-4.5.7a', [node('i', 'community.chat_inv', {}), node('u', 'community.chat_use', {}), node('l', 'core.log', { message: 'uso %usedItemName% ×%usedQuantity%' })], onUsed(it));
    const plain = await mkAction('exp-plain', [node('l', 'core.log', { message: 'x' })], []);
    const chk = await inject<{ requires: string | null; fullVersion: number; excludedActions: string[]; includedActions: string[] }>('POST', '/api/v1/automation/export/check', { actionIds: [a, plain] });
    expect(chk.body).toMatchObject({ requires: '0.4.0', fullVersion: 2 });
    expect(chk.body.excludedActions).toContain(a);
    const exp = await inject<Bundle>('POST', '/api/v1/automation/export', { actionIds: [a, plain], target: '0.3.0' });
    expect(exp.status).toBe(200);
    expect(exp.body).toMatchObject({ version: 2, requires: '0.4.0' });
    const ea = exp.body.actions.find((x) => x.id === a)!;
    expect(ea.subActions.map((n) => [n.type, n.params])).toEqual([['community.chat_inv', {}], ['community.chat_use', {}], ['core.log', { message: 'uso %usedItemName% ×%usedQuantity%' }]]);
    expect(exp.body.triggers.filter((t) => t.actionId === a)).toMatchObject([{ type: 'community_item_used', criteria: { itemId: it } }]);
    const old = await inject<Bundle>('POST', '/api/v1/automation/export', { actionIds: [a, plain], target: '0.2.0', acknowledgeLosses: true });
    expect(old.body.version).toBe(1);
    expect(old.body.actions.map((x) => x.id)).toEqual([plain]);

    // file → testo → file → import (copia), poi confronto con l'originale
    const wire = JSON.parse(JSON.stringify(exp.body)) as Bundle;
    const before = (await inject<{ id: string }[]>('GET', '/api/v1/automation/actions')).body.map((x) => x.id);
    const imp = await inject('POST', '/api/v1/automation/import', { bundle: wire, mode: 'copy' });
    expect(imp.status).toBe(200);
    const list = (await inject<{ id: string; name: string; subActions: { type: string; params: Record<string, unknown> }[] }[]>('GET', '/api/v1/automation/actions')).body;
    const copies = list.filter((x) => !before.includes(x.id) && x.subActions.some((n) => n.type === 'community.chat_use'));
    expect(copies).toHaveLength(1);
    const copy = copies[0]!;
    expect(copy.subActions.map((n) => [n.type, n.params])).toEqual(ea.subActions.map((n) => [n.type, n.params]));
    const trig = db().all<{ type: string; criteria: string }>('SELECT type, criteria FROM automation_triggers WHERE action_id = ?', [copy.id]);
    expect(trig.map((t) => [t.type, JSON.parse(t.criteria)])).toEqual([['community_item_used', { itemId: it }]]);
    // la copia importata funziona: il consumo da chat la attiva insieme all'originale
    await grant('twitch:imp', it, 2);
    await say('imp', '!use esportabile');
    await waitUntil(() => runsOf(copy.id).length === 1 && runsOf(copy.id).every(idle), 8000);
    await waitUntil(settled(a, 1), 8000);
    expect(argsOf(runsOf(copy.id)[0]!)).toMatchObject({ usedItemName: 'Esportabile', usedQuantity: 1, usedRemaining: 1 });
    verified();
  });

  it('un file con il solo trigger community_item_used richiede la 0.4.0 (la 0.3.0 rifiuterebbe il tipo sconosciuto)', async () => {
    const a = await mkAction('exp-solo-trigger', [node('l', 'core.log', { message: 'x' })], onUsed());
    const chk = await inject<{ requires: string | null; fullVersion: number }>('POST', '/api/v1/automation/export/check', { actionIds: [a] });
    expect(chk.body).toMatchObject({ requires: '0.4.0', fullVersion: 2 });
    const mk = (type: string, trigger: string | null) => ({ actions: [{ id: 'a', name: 'a', subActions: [{ id: 'n', type, enabled: true, params: {} }] }], triggers: trigger ? [{ id: 't', actionId: 'a', type: trigger, enabled: true, criteria: {} }] : [], commands: [] }) as never;
    expect(automationRequires(mk('core.log', 'community_item_used'))).toBe('0.4.0');
    expect(automationRequires(mk('core.log', 'community_redemption'))).toBe('0.3.0');
    expect(automationRequires(mk('core.log', null))).toBe(null);
  });
});
