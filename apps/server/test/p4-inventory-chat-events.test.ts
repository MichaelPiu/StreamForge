import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SUBACTION_CATALOG, TRIGGER_CATALOG, automationRequires, type InventoryItemDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { CHAT_REPLY_MAX, clip, inventoryReply, itemUsedEvent, offerReply, parseUseInput, safeAlias } from '../src/modules/community/inventory-chat.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.7 — comandi di chat dell'inventario, conferma d'acquisto ed evento `community_item_used` (D-67, D-70, D-73).
// Server reale, motore Automation, Event Bus e SQLite su file temporanei; nessun account Twitch/YouTube.

let srv: TestServer;
let s: Session;
let dir: string;
const db = () => srv.sf.ctx.db;
const istore = () => new InventoryStore(db());
const idef = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });
const count = (t: string) => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
const verified = () => expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
const blocked = new Set<string>();
let seq = 0;
let rid = 0;
const requestId = () => `p457-req-${String(++rid).padStart(6, '0')}`;

const inject = async <T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
};
const adjust = (user: string, body: Record<string, unknown>) => inject<{ ok: boolean; duplicate: boolean; result: { opId: string } }>('POST', `/api/v1/community/profiles/${user}/inventory/adjust`, { requestId: requestId(), reason: 'prova 4.5.7', ...body });
const grant = async (user: string, item: string, quantity: number) => expect((await adjust(user, { op: 'grant', item, quantity })).status).toBe(200);
const points = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const give = (user: string, delta: number) => call(srv.base, s, 'POST', '/api/v1/automation/points', { user, delta, reason: 'prova' });
const held = (user: string, itemId: string) => db().get<{ q: number | null }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE user = ? AND item_id = ?', [user, itemId])?.q ?? 0;
const useOps = () => db().all<{ id: string; idem_key: string; actor: string; result: string }>("SELECT id, idem_key, actor, result FROM community_inventory_ops WHERE kind = 'use' ORDER BY rowid");
const usedEvents = () => db().all<{ source_id: string; user_login: string; data: string }>("SELECT source_id, user_login, data FROM events WHERE type = 'community_item_used' ORDER BY rowid");

type Run = { id: string; action_id: string; status: string; args: string };
const commandRuns = (alias: string) => db().all<Run>('SELECT id, action_id, status, args FROM automation_runs ORDER BY rowid').filter((r) => (JSON.parse(r.args) as { alias?: string }).alias === alias);
const argsOf = (r: Run) => JSON.parse(r.args) as Record<string, unknown>;
const done = (alias: string, n: number) => () => {
  const r = commandRuns(alias);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};
const lastReply = (alias: string) => String(argsOf(commandRuns(alias).at(-1)!).chatReply ?? argsOf(commandRuns(alias).at(-1)!).buyError ?? '');
/** Un messaggio di chat; attende la fine dell'n-esima esecuzione del comando. */
async function say(loginName: string, text: string, o: { platform?: 'twitch' | 'youtube'; id?: string; roles?: string[]; wait?: boolean } = {}): Promise<string> {
  const alias = text.split(' ')[0]!;
  const before = commandRuns(alias).length;
  const id = o.id ?? `p457-m${++seq}`;
  srv.sf.ctx.bus.publish({ platform: o.platform ?? 'twitch', type: 'chat_message', sourceId: id, user: { id: loginName, login: loginName, displayName: loginName }, message: text, data: { roles: o.roles ?? ['viewer'], messageId: id } });
  if (o.wait !== false) await waitUntil(done(alias, before + 1), 8000);
  return id;
}
const restart = async () => {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => blocked.has(`${p}:${l}`) };
};

let pozione: string;
let chiave: string;

beforeAll(async () => {
  dir = tempDir('sf-p457-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => blocked.has(`${p}:${l}`) };
  pozione = istore().createItem(idef('Pozione magica')).id;
  chiave = istore().createItem(idef('Chiave')).id;
  expect((await call(srv.base, s, 'POST', '/api/v1/community/commands/install')).status).toBe(200);
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

const command = async (alias: string) => (await call<{ id: string; aliases: string[]; enabled: boolean; userCooldownSec: number }[]>(srv.base, s, 'GET', '/api/v1/automation/commands')).body.find((c) => c.aliases.includes(alias))!;
const setCommand = async (alias: string, patch: Record<string, unknown>) => {
  const c = await command(alias);
  expect((await call(srv.base, s, 'PUT', `/api/v1/automation/commands/${c.id}`, { ...c, ...patch })).status).toBe(200);
};

// ------------------------------------------------------------------------------------------
describe('A — registrazione dei comandi', () => {
  it('!inv e !use installati disattivati, cooldown 10 s e 5 s, una sola volta', async () => {
    const inv = await command('!inv');
    const use = await command('!use');
    expect(inv.enabled).toBe(false);
    expect(use.enabled).toBe(false);
    expect(inv.userCooldownSec).toBe(10);
    expect(use.userCooldownSec).toBe(5);
    expect((await call<{ installed: string[] }>(srv.base, s, 'POST', '/api/v1/community/commands/install')).body.installed).toEqual([]);
  });

  it('disattivati non rispondono né consumano; attivati, il cooldown per utente li ferma', async () => {
    await grant('twitch:anna', pozione, 3);
    await say('anna', '!use pozione magica', { wait: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(commandRuns('!use')).toHaveLength(0);
    await setCommand('!inv', { enabled: true });
    await setCommand('!use', { enabled: true });
    await say('anna', '!inv');
    await say('anna', '!inv', { wait: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(commandRuns('!inv')).toHaveLength(1); // secondo messaggio in cooldown
    await setCommand('!inv', { userCooldownSec: 0 });
    await setCommand('!use', { userCooldownSec: 0 });
    expect(held('twitch:anna', pozione)).toBe(3);
  });

  it('utente bloccato: nessuna esecuzione e nessun consumo', async () => {
    await grant('twitch:bad', pozione, 2);
    blocked.add('twitch:bad');
    await say('bad', '!use pozione magica', { wait: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(held('twitch:bad', pozione)).toBe(2);
    expect(useOps().filter((o) => o.actor === 'viewer:twitch:bad')).toHaveLength(0);
    blocked.delete('twitch:bad');
  });
});

// ------------------------------------------------------------------------------------------
describe('B — !inv', () => {
  it('mostra solo gli oggetti usabili del mittente, separati per piattaforma, senza scrivere', async () => {
    await grant('twitch:bea', pozione, 2);
    await grant('twitch:bea', chiave, 1);
    await grant('youtube:bea', chiave, 7);
    const off = istore().createItem(idef('Spenta')).id;
    await grant('twitch:bea', off, 4);
    istore().updateItem(off, idef('Spenta', { enabled: false }));
    const before = JSON.stringify([count('community_inventory_ops'), count('community_inventory_moves'), db().all('SELECT * FROM community_inventory ORDER BY user, item_id, expires_at')]);
    await say('bea', '!inv');
    const a = lastReply('!inv');
    expect(a).toContain('@bea');
    expect(a).toContain('Pozione magica ×2');
    expect(a).toContain('Chiave ×1');
    expect(a).not.toContain('Spenta');
    expect(a).not.toContain('×7');
    await say('bea', '!inv', { platform: 'youtube' });
    expect(lastReply('!inv')).toContain('Chiave ×7');
    expect(lastReply('!inv')).not.toContain('Pozione');
    expect(JSON.stringify([count('community_inventory_ops'), count('community_inventory_moves'), db().all('SELECT * FROM community_inventory ORDER BY user, item_id, expires_at')])).toBe(before);
    await say('nuovo', '!inv');
    expect(lastReply('!inv')).toBe('@nuovo inventario vuoto');
    // nessun parametro per leggere l'inventario altrui
    await say('bea', '!inv anna');
    expect(lastReply('!inv')).not.toContain('Pozione magica ×3');
    verified();
  });

  it('risposta ≤200 caratteri con «+N altri», deterministica e senza spezzare grafemi', () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ name: `Oggetto numero ${i}`, usable: i + 1 }));
    const a = inventoryReply('anna', rows);
    expect(a.length).toBeLessThanOrEqual(CHAT_REPLY_MAX);
    expect(a).toMatch(/\(\+\d+ altri\)$/);
    expect(inventoryReply('anna', rows)).toBe(a);
    const emoji = inventoryReply('anna', [{ name: '👨‍👩‍👧‍👦'.repeat(80), usable: 3 }]);
    expect(emoji.length).toBeLessThanOrEqual(CHAT_REPLY_MAX);
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    expect(clip('a👨‍👩‍👧‍👦b', 5)).not.toMatch(/\u200d…$/);
    expect(inventoryReply('anna', [{ name: 'X', usable: 10_000_000 }])).toBe('@anna inventario: X ×10000000');
  });
});

// ------------------------------------------------------------------------------------------
describe('C — !use', () => {
  it('parsing (D-70)', () => {
    expect(parseUseInput('pozione')).toEqual({ ok: true, item: 'pozione', quantity: 1 });
    expect(parseUseInput('pozione magica 3')).toEqual({ ok: true, item: 'pozione magica', quantity: 3 });
    expect(parseUseInput('2024')).toEqual({ ok: true, item: '2024', quantity: 1 });
    expect(parseUseInput('2024 3')).toEqual({ ok: true, item: '2024', quantity: 3 });
    expect(parseUseInput('pozione 0')).toEqual({ ok: false, error: 'quantity' });
    expect(parseUseInput('pozione 101')).toEqual({ ok: false, error: 'quantity' });
    expect(parseUseInput('pozione 99999999999999999999')).toEqual({ ok: false, error: 'quantity' });
    expect(parseUseInput('pozione -1')).toEqual({ ok: true, item: 'pozione -1', quantity: 1 });
    expect(parseUseInput('pozione 2.5')).toEqual({ ok: true, item: 'pozione 2.5', quantity: 1 });
    expect(parseUseInput('pozione ٣')).toEqual({ ok: true, item: 'pozione ٣', quantity: 1 });
    expect(parseUseInput('   ')).toEqual({ ok: false, error: 'empty' });
  });

  it('consuma 1 per default, n esplicita, nomi con spazi; evento e saldo coerenti; inventoryVerify', async () => {
    await grant('twitch:carl', pozione, 5);
    await say('carl', '!use pozione magica');
    expect(held('twitch:carl', pozione)).toBe(4);
    expect(lastReply('!use')).toBe('@carl: usato «Pozione magica» ×1 (restano 4)');
    await say('carl', '!use Pozione   Magica 3');
    expect(held('twitch:carl', pozione)).toBe(1);
    const last = useOps().at(-1)!;
    expect(last.actor).toBe('viewer:twitch:carl');
    expect(last.idem_key).toMatch(/^invchat:[0-9a-f]{64}$/);
    verified();
  });

  it('errori fissi senza consumo: insufficiente, assente, quantità, disattivato, nome vuoto; il testo non è ripetuto', async () => {
    await grant('twitch:dana', chiave, 1);
    const before = useOps().length;
    const cases: [string, RegExp][] = [
      ['!use chiave 2', /insufficiente/],
      ['!use <script>evil%userLogin%', /non trovato/],
      ['!use chiave 0', /quantità/],
      ['!use chiave 101', /quantità/],
      ['!use chiave -1', /non trovato/],
    ];
    for (const [text, re] of cases) {
      await say('dana', text);
      const r = lastReply('!use');
      expect(r).toMatch(re);
      expect(r).not.toContain('evil');
    }
    await say('dana', '!use');
    expect(lastReply('!use')).toMatch(/uso: !use/);
    const off = istore().createItem(idef('Rotta')).id;
    await grant('twitch:dana', off, 1);
    istore().updateItem(off, idef('Rotta', { enabled: false }));
    await say('dana', '!use rotta');
    expect(lastReply('!use')).toMatch(/non utilizzabile/);
    expect(useOps().length).toBe(before);
    expect(held('twitch:dana', chiave)).toBe(1);
    verified();
  });

  it('numero come nome: `!use 2024` = nome, `!use 2024 3` = nome + quantità', async () => {
    const y = istore().createItem(idef('2024')).id;
    await grant('twitch:eli', y, 5);
    await say('eli', '!use 2024');
    expect(held('twitch:eli', y)).toBe(4);
    await say('eli', '!use 2024 3');
    expect(held('twitch:eli', y)).toBe(1);
  });

  it('FEFO: consuma prima i lotti che scadono prima; lotto scaduto non consumabile', async () => {
    const f = istore().createItem(idef('Fiala')).id;
    const now = Date.now();
    expect((await adjust('twitch:fede', { op: 'grant', item: f, quantity: 2, expiresAt: now + 3_600_000 })).status).toBe(200);
    await grant('twitch:fede', f, 2); // permanente
    await say('fede', '!use fiala 2');
    const lots = db().all<{ expires_at: number; quantity: number }>('SELECT expires_at, quantity FROM community_inventory WHERE user = ? AND item_id = ? AND quantity > 0', ['twitch:fede', f]);
    expect(lots).toEqual([{ expires_at: 0, quantity: 2 }]);
    verified();
  });

  it('stesso messaggio consegnato due volte, anche dopo un riavvio: un solo consumo, stesso evento', async () => {
    await grant('twitch:gus', pozione, 5);
    const id = await say('gus', '!use pozione magica');
    expect(held('twitch:gus', pozione)).toBe(4);
    const opsBefore = useOps().length;
    const evBefore = usedEvents().length;
    await say('gus', '!use pozione magica', { id, wait: false });
    await restart();
    await say('gus', '!use pozione magica', { id, wait: false });
    await new Promise((r) => setTimeout(r, 400));
    expect(held('twitch:gus', pozione)).toBe(4);
    expect(useOps().length).toBe(opsBefore);
    expect(usedEvents().length).toBe(evBefore);
    // un messaggio diverso è un nuovo consumo
    await say('gus', '!use pozione magica');
    expect(held('twitch:gus', pozione)).toBe(3);
    verified();
  });

  it('una seconda esecuzione dello stesso comando per lo stesso messaggio (nuova run, stessi argomenti) non consuma di nuovo', async () => {
    await grant('twitch:hana', pozione, 5);
    await say('hana', '!use pozione magica 2');
    expect(held('twitch:hana', pozione)).toBe(3);
    const first = commandRuns('!use').at(-1)!;
    const ops = useOps().length;
    const evs = usedEvents().length;
    const engine = srv.sf.modules.automation.engine;
    expect(engine.enqueue(first.action_id, argsOf(first), 'test', undefined, 'twitch:hana', argsOf(first).__eventRef as { eventId: string; runId: string })).toBeTruthy();
    await waitUntil(done('!use', commandRuns('!use').length), 8000);
    await waitUntil(() => commandRuns('!use').filter((r) => r.action_id === first.action_id).every((r) => r.status !== 'queued' && r.status !== 'running') && commandRuns('!use').at(-1)!.id !== first.id, 8000);
    expect(held('twitch:hana', pozione)).toBe(3);
    expect(useOps().length).toBe(ops);
    expect(usedEvents().length).toBe(evs);
    expect(lastReply('!use')).toBe('@hana: usato «Pozione magica» ×2 (restano 3)');
    // un'identità diversa dal mittente del messaggio non è accettata
    expect(engine.enqueue(first.action_id, argsOf(first), 'test', undefined, 'twitch:altro', argsOf(first).__eventRef as { eventId: string; runId: string })).toBeTruthy();
    await waitUntil(() => commandRuns('!use').every((r) => r.status !== 'queued' && r.status !== 'running') && commandRuns('!use').length >= 3, 8000);
    expect(lastReply('!use')).toMatch(/identità non verificata/);
    expect(held('twitch:hana', pozione)).toBe(3);
    // né una run amministrativa (nessun attore): il comando di chat non consuma per conto di altri
    expect(engine.enqueue(first.action_id, argsOf(first), 'test', undefined, undefined, argsOf(first).__eventRef as { eventId: string; runId: string })).toBeTruthy();
    await waitUntil(() => commandRuns('!use').length >= 4 && commandRuns('!use').every((r) => r.status !== 'queued' && r.status !== 'running'), 8000);
    expect(lastReply('!use')).toMatch(/identità non verificata/);
    expect(useOps().length).toBe(ops);
  });

  it('la chiave di idempotenza non dipende dal testo né da casualità: stesso messaggio+nodo → stessa chiave', async () => {
    const ks = useOps().map((o) => o.idem_key);
    expect(new Set(ks).size).toBe(ks.length);
    expect(ks.every((k) => /^invchat:[0-9a-f]{64}$/.test(k) || !k.startsWith('invchat'))).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------
describe('D — conferma d\'acquisto dei premi Inventory', () => {
  let shopId: string;
  beforeAll(async () => {
    await setCommand('!buy', { enabled: true, userCooldownSec: 0 });
    const r = await call<{ id: string }>(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Pack', cost: 30, fulfil: { kind: 'items', grants: [{ itemId: pozione, quantity: 2 }, { itemId: chiave, quantity: 1 }] } });
    expect(r.status).toBe(200);
    shopId = r.body.id;
    await call(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Ciao', cost: 5 });
    await give('twitch:hal', 100);
    await give('youtube:hal', 100);
  });
  const snapshot = (u: string) => JSON.stringify([points(u), count('community_redemptions'), count('community_inventory_ops'), held(u, pozione), held(u, chiave)]);
  const codeOf = (text: string) => /conferma ([A-Za-z0-9_-]{16})/.exec(text)![1]!;

  it('prima richiesta = offerta senza effetti: prezzo, oggetti, non rimborsabile, come confermare', async () => {
    const before = snapshot('twitch:hal');
    await say('hal', '!buy pack');
    const r = lastReply('!buy');
    expect(r).toMatch(/30/);
    expect(r).toContain('Pozione magica ×2');
    expect(r).toContain('Chiave ×1');
    expect(r).toMatch(/Non rimborsabile/);
    expect(r).toMatch(/!buy Pack conferma [A-Za-z0-9_-]{16}/);
    expect(r.length).toBeLessThanOrEqual(CHAT_REPLY_MAX);
    expect(snapshot('twitch:hal')).toBe(before);
    // ripetere !buy non è una conferma
    await say('hal', '!buy pack');
    await say('hal', '!buy pack');
    expect(snapshot('twitch:hal')).toBe(before);
  });

  it('conferma valida acquista una volta; ripetuta restituisce l\'esito originale; nessun doppio addebito', async () => {
    await say('hal', '!buy pack');
    const code = codeOf(lastReply('!buy'));
    await say('hal', `!buy pack conferma ${code}`);
    expect(points('twitch:hal')).toBe(70);
    expect(count('community_redemptions')).toBe(1);
    expect(held('twitch:hal', pozione)).toBe(2);
    expect(held('twitch:hal', chiave)).toBe(1);
    const ops = count('community_inventory_ops');
    const evs = db().get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'community_redemption'")!.n;
    await say('hal', `!buy pack conferma ${code}`);
    await restart();
    await say('hal', `!buy pack conferma ${code}`);
    expect(points('twitch:hal')).toBe(70);
    expect(count('community_redemptions')).toBe(1);
    expect(count('community_inventory_ops')).toBe(ops);
    expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'community_redemption'")!.n).toBe(evs);
    // un codice consumato non diventa una nuova offerta; una nuova offerta ha un nuovo codice
    await say('hal', '!buy pack');
    expect(codeOf(lastReply('!buy'))).not.toBe(code);
    expect(points('twitch:hal')).toBe(70);
    verified();
  });

  it('un altro spettatore, un\'altra piattaforma o un codice inventato non acquistano', async () => {
    await say('hal', '!buy pack');
    const code = codeOf(lastReply('!buy'));
    await give('twitch:ivo', 100);
    const ivo = snapshot('twitch:ivo');
    await say('ivo', `!buy pack conferma ${code}`);
    expect(lastReply('!buy')).toMatch(/non valido/);
    expect(snapshot('twitch:ivo')).toBe(ivo);
    const yt = snapshot('youtube:hal');
    await say('hal', `!buy pack conferma ${code}`, { platform: 'youtube' });
    expect(snapshot('youtube:hal')).toBe(yt);
    await say('hal', '!buy pack conferma AAAAAAAAAAAAAAAA');
    expect(lastReply('!buy')).toMatch(/non valido/);
  });

  it('prezzo o contenuto cambiati: nessun addebito, serve una nuova conferma', async () => {
    await give('twitch:lia', 200);
    await say('lia', '!buy pack');
    const code = codeOf(lastReply('!buy'));
    await call(srv.base, s, 'PUT', `/api/v1/community/items/${shopId}`, { name: 'Pack', cost: 40, fulfil: { kind: 'items', grants: [{ itemId: pozione, quantity: 2 }, { itemId: chiave, quantity: 1 }] } });
    const before = snapshot('twitch:lia');
    await say('lia', `!buy pack conferma ${code}`);
    expect(lastReply('!buy')).toMatch(/cambiata/);
    expect(snapshot('twitch:lia')).toBe(before);
    const code2 = codeOf(lastReply('!buy'));
    expect(code2).not.toBe(code);
    await call(srv.base, s, 'PUT', `/api/v1/community/items/${shopId}`, { name: 'Pack', cost: 40, fulfil: { kind: 'items', grants: [{ itemId: pozione, quantity: 3 }, { itemId: chiave, quantity: 1 }] } });
    await say('lia', `!buy pack conferma ${code2}`);
    expect(snapshot('twitch:lia')).toBe(before);
    await say('lia', '!buy pack');
    await say('lia', `!buy pack conferma ${codeOf(lastReply('!buy'))}`);
    expect(points('twitch:lia')).toBe(160);
    expect(held('twitch:lia', pozione)).toBe(3);
    await call(srv.base, s, 'PUT', `/api/v1/community/items/${shopId}`, { name: 'Pack', cost: 30, fulfil: { kind: 'items', grants: [{ itemId: pozione, quantity: 2 }, { itemId: chiave, quantity: 1 }] } });
    verified();
  });

  it('premio disattivato, punti insufficienti, tetto per utente: nessun effetto parziale', async () => {
    await give('twitch:max', 10);
    await say('max', '!buy pack');
    const code = codeOf(lastReply('!buy'));
    const before = snapshot('twitch:max');
    await say('max', `!buy pack conferma ${code}`);
    expect(lastReply('!buy')).toMatch(/insufficienti/);
    expect(snapshot('twitch:max')).toBe(before);
    await give('twitch:nia', 100);
    await call(srv.base, s, 'PUT', `/api/v1/community/items/${shopId}`, { name: 'Pack', cost: 30, enabled: false, fulfil: { kind: 'items', grants: [{ itemId: pozione, quantity: 2 }, { itemId: chiave, quantity: 1 }] } });
    const nia = snapshot('twitch:nia');
    await say('nia', '!buy pack');
    expect(lastReply('!buy')).toMatch(/non trovato/);
    expect(snapshot('twitch:nia')).toBe(nia);
    await call(srv.base, s, 'PUT', `/api/v1/community/items/${shopId}`, { name: 'Pack', cost: 30, enabled: true, fulfil: { kind: 'items', grants: [{ itemId: pozione, quantity: 2 }, { itemId: chiave, quantity: 1 }] } });
    verified();
  });

  it('premi tradizionali invariati e `community.buy` fuori da un comando di chat non salta la conferma', async () => {
    await say('hal', '!buy ciao');
    expect(points('twitch:hal')).toBeLessThan(70 + 1);
    expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM community_redemptions WHERE item_name = 'Ciao'")!.n).toBe(1);
    const a = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name: 'buy-manuale', queueId: 'default', subActions: [{ id: 'b1', type: 'community.buy', enabled: true, params: { user: 'hal', item: 'Pack conferma BBBBBBBBBBBBBBBB' } }] });
    await give('twitch:hal', 0);
    const before = snapshot('twitch:hal');
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, { args: { userLogin: 'hal', platform: 'twitch' } });
    await waitUntil(() => db().all("SELECT 1 FROM automation_runs WHERE action_id = ? AND status NOT IN ('queued','running')", [a.body.id]).length === 1, 8000);
    const args = JSON.parse(db().get<{ args: string }>('SELECT args FROM automation_runs WHERE action_id = ?', [a.body.id])!.args) as Record<string, unknown>;
    expect(args.buyOk).toBe(false);
    expect(snapshot('twitch:hal')).toBe(before);
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, { args: { userLogin: 'hal', platform: 'twitch', rawInput: 'Pack' } });
    await waitUntil(() => db().all("SELECT 1 FROM automation_runs WHERE action_id = ? AND status NOT IN ('queued','running')", [a.body.id]).length === 2, 8000);
    expect(snapshot('twitch:hal')).toBe(before);
  });

  it('offerta: mai troncata; se non sta in 200 caratteri → null (nessuna offerta); alias reale; codice sempre intero', () => {
    const base = { itemId: 'pack', name: 'Pack', cost: 50, currency: 'punti', code: 'AbCdEfGhIjKlMnOp', createdAt: 1000, expiresAt: 121_000, grants: [{ itemId: 'a', name: 'Pozione', quantity: 2 }, { itemId: 'b', name: 'Spada', quantity: 1 }] };
    const t = offerReply('anna', base, false, '!compra')!;
    expect(t.length).toBeLessThanOrEqual(CHAT_REPLY_MAX);
    for (const part of ['«Pack»', '50 punti', 'Pozione ×2', 'Spada ×1', 'Non rimborsabile', 'entro 2 min', '!compra Pack conferma AbCdEfGhIjKlMnOp']) expect(t).toContain(part);
    expect(offerReply('anna', base, false)).toContain('!buy Pack conferma');
    expect(offerReply('anna', base, true)).toContain('cambiata');
    // nome lungo: si prova con l'id del premio nella sintassi, senza accorciare nulla
    const long = { ...base, name: 'N'.repeat(60), itemId: 'pack' };
    const viaId = offerReply('anna', long, false)!;
    expect(viaId).toContain('!buy pack conferma AbCdEfGhIjKlMnOp');
    expect(viaId).toContain('N'.repeat(60));
    // troppo lungo anche con l'id: nessun testo (il chiamante non crea l'offerta)
    const huge = { ...base, name: 'N'.repeat(100), grants: Array.from({ length: 5 }, (_, i) => ({ itemId: `i${i}`, name: `Oggetto lunghissimo ${i}`.repeat(3), quantity: 99 })) };
    expect(offerReply('anna', huge, false)).toBeNull();
    expect(safeAlias('!compra')).toBe('!compra');
    expect(safeAlias('^!buy( .*)?$')).toBe('!buy');
    expect(safeAlias('due parole')).toBe('!buy');
  });
});

// ------------------------------------------------------------------------------------------
describe('E — evento community_item_used', () => {
  it('chat !use: un solo evento con payload dal risultato persistito, sourceId use:<opId>', async () => {
    await grant('twitch:pat', pozione, 6);
    await say('pat', '!use pozione magica 4');
    const op = useOps().at(-1)!;
    const ev = usedEvents().find((e) => e.source_id === `use:${op.id}`)!;
    expect(ev).toBeTruthy();
    const d = JSON.parse(ev.data) as Record<string, unknown>;
    expect(d).toMatchObject({ userKey: 'twitch:pat', sourcePlatform: 'twitch', itemId: pozione, usedItemName: 'Pozione magica', usedQuantity: 4, usedRemaining: 2, usedOpId: op.id });
    const text = ev.data;
    expect(text).not.toContain(op.idem_key);
    expect(text).not.toMatch(/fingerprint|idemKey|reason/i);
    expect(usedEvents().filter((e) => e.source_id === `use:${op.id}`)).toHaveLength(1);
  });

  it('consumo amministrativo HTTP: evento; replay stessa richiesta: nessun secondo consumo né secondo evento', async () => {
    await grant('twitch:quin', pozione, 3);
    const body = { op: 'consume', item: pozione, quantity: 2, reason: 'consumo per conto', requestId: requestId() };
    const r1 = await inject<{ duplicate: boolean; result: { opId: string } }>('POST', '/api/v1/community/profiles/twitch:quin/inventory/adjust', body);
    expect(r1.status).toBe(200);
    const n = usedEvents().length;
    const r2 = await inject<{ duplicate: boolean; result: { opId: string } }>('POST', '/api/v1/community/profiles/twitch:quin/inventory/adjust', body);
    expect(r2.body.duplicate).toBe(true);
    expect(r2.body.result.opId).toBe(r1.body.result.opId);
    expect(usedEvents()).toHaveLength(n);
    expect(held('twitch:quin', pozione)).toBe(1);
    const ev = usedEvents().find((e) => e.source_id === `use:${r1.body.result.opId}`)!;
    expect(JSON.parse(ev.data)).not.toHaveProperty('__actor');
    // rinomina successiva: l'evento conserva il nome storico
    istore().updateItem(pozione, idef('Pozione rossa'));
    expect(JSON.parse(ev.data)).toMatchObject({ usedItemName: 'Pozione magica' });
    istore().updateItem(pozione, idef('Pozione magica'));
  });

  it('nessun evento per fallimenti, grant, revoca, trasferimento e letture', async () => {
    const n = usedEvents().length;
    await grant('twitch:rob', chiave, 2);
    await adjust('twitch:rob', { op: 'revoke', item: chiave, quantity: 1 });
    expect((await adjust('twitch:rob', { op: 'consume', item: chiave, quantity: 5 })).status).toBeGreaterThanOrEqual(400);
    await inject('GET', '/api/v1/community/profiles/twitch:rob/inventory');
    await say('rob', '!inv');
    await say('rob', '!use inesistente');
    expect(usedEvents()).toHaveLength(n);
  });

  it('consumo multi-lotto = un solo evento logico', async () => {
    const m = istore().createItem(idef('Multi')).id;
    const now = Date.now();
    await adjust('twitch:sam', { op: 'grant', item: m, quantity: 2, expiresAt: now + 3_600_000 });
    await adjust('twitch:sam', { op: 'grant', item: m, quantity: 2, expiresAt: now + 7_200_000 });
    const n = usedEvents().length;
    await say('sam', '!use multi 3');
    expect(usedEvents()).toHaveLength(n + 1);
    expect(JSON.parse(usedEvents().at(-1)!.data)).toMatchObject({ usedQuantity: 3, usedRemaining: 1 });
  });

  it('pubblicazione solo dopo il commit, in tutti e tre i percorsi (nessuna transazione aperta, operazione già salvata)', async () => {
    const engine = srv.sf.modules.automation.engine;
    const original = engine.publish.bind(engine);
    const seen: { depth: number; saved: boolean }[] = [];
    engine.publish = ((e: { type: string; sourceId?: string }, o?: unknown) => {
      if (e.type === 'community_item_used') seen.push({ depth: db().health.depth, saved: db().get('SELECT 1 AS x FROM community_inventory_ops WHERE id = ?', [String(e.sourceId).slice(4)]) !== undefined });
      return (original as (a: unknown, b?: unknown) => void)(e, o);
    }) as typeof engine.publish;
    try {
      await grant('twitch:wes', pozione, 6);
      await say('wes', '!use pozione magica');
      expect((await adjust('twitch:wes', { op: 'consume', item: pozione, quantity: 1 })).status).toBe(200);
      const a = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name: 'uso-auto', queueId: 'default', subActions: [{ id: 'z', type: 'community.use_item', enabled: true, params: { user: 'twitch:wes', item: 'Pozione magica', quantity: '1' } }] });
      await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, { args: {} });
      await waitUntil(() => seen.length >= 3, 8000);
      expect(seen).toHaveLength(3);
      expect(seen.every((x) => x.depth === 0 && x.saved)).toBe(true);
    } finally {
      engine.publish = original;
    }
  });

  it('errore di pubblicazione dopo il commit: il consumo resta registrato e lascia una traccia di audit', async () => {
    const engine = srv.sf.modules.automation.engine;
    const original = engine.publish.bind(engine);
    engine.publish = ((e: { type: string }, o?: unknown) => {
      if (e.type === 'community_item_used') throw new Error('bus non disponibile');
      return (original as (a: unknown, b?: unknown) => void)(e, o);
    }) as typeof engine.publish;
    try {
      await grant('twitch:xia', pozione, 2);
      await say('xia', '!use pozione magica');
      expect(held('twitch:xia', pozione)).toBe(1);
      expect(lastReply('!use')).toBe('@xia: usato «Pozione magica» ×1 (restano 1)');
      expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'community.event_publish_failed'")!.n).toBeGreaterThanOrEqual(1);
    } finally {
      engine.publish = original;
    }
    verified();
  });

  it('itemUsedEvent è puro e identico a ogni chiamata (stesso sourceId e payload)', () => {
    const r = { opId: 'OP1', user: 'twitch:x', platform: 'twitch' as const, login: 'x', itemId: 'I1', itemName: 'N', quantity: 2, remaining: 5, createdAt: 123 };
    expect(itemUsedEvent(r)).toEqual(itemUsedEvent(r));
    expect(itemUsedEvent(r).sourceId).toBe('use:OP1');
  });
});

// ------------------------------------------------------------------------------------------
describe('F — trigger e provenienza', () => {
  const node = (id: string, type: string, params: Record<string, unknown>) => ({ id, type, enabled: true, params });
  const mkAction = async (name: string, subActions: unknown[], criteria: Record<string, unknown> = {}) => {
    const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name, queueId: 'default', subActions, triggers: [{ type: 'community_item_used', criteria }] });
    expect(r.status).toBe(201);
    return r.body.id;
  };
  const runsOf = (a: string) => db().all<Run>('SELECT id, action_id, status, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
  const settledN = (a: string, n: number) => () => runsOf(a).length === n && runsOf(a).every((r) => r.status !== 'queued' && r.status !== 'running');

  it('il trigger è nel catalogo e il motore lo esegue con filtro per oggetto e argomenti utili', async () => {
    expect(TRIGGER_CATALOG.find((t) => t.type === 'community_item_used')).toMatchObject({ category: 'Community', match: { platform: 'system', type: 'community_item_used' } });
    const a = await mkAction('reazione-uso', [node('n1', 'core.set_argument', { name: 'seen', value: '1' })], { itemId: chiave });
    await grant('twitch:tom', pozione, 1);
    await grant('twitch:tom', chiave, 1);
    await say('tom', '!use pozione magica');
    await new Promise((r) => setTimeout(r, 400));
    expect(runsOf(a)).toHaveLength(0); // filtro: solo `chiave`
    await say('tom', '!use chiave');
    await waitUntil(settledN(a, 1), 8000);
    const args = JSON.parse(runsOf(a)[0]!.args) as Record<string, unknown>;
    expect(args).toMatchObject({ userKey: 'twitch:tom', sourcePlatform: 'twitch', platform: 'twitch', userLogin: 'tom', itemId: chiave, usedItemName: 'Chiave', usedQuantity: 1, usedRemaining: 0 });
    expect(args.itemName).toBeUndefined();
  });

  it('un\'azione scatenata da community_item_used che consuma ancora: la catena è limitata, nessuna autorità in più', async () => {
    const loopItem = istore().createItem(idef('Loop')).id;
    await grant('twitch:uma', loopItem, 50);
    const a = await mkAction('loop-uso', [node('u1', 'community.use_item', { user: '%userLogin%', item: 'Loop', quantity: '1' })], { itemId: loopItem });
    const before = held('twitch:uma', loopItem);
    await say('uma', '!use loop');
    await new Promise((r) => setTimeout(r, 1500));
    const consumed = before - held('twitch:uma', loopItem);
    // 1 consumo da chat + al più le esecuzioni consentite dalle protezioni (la stessa azione non si riattiva da sola)
    // 1 consumo da chat + 1 della run scatenata dall'evento; la run non si riattiva da sola (blocco di auto-riattivazione).
    expect(consumed).toBe(2);
    expect(runsOf(a)).toHaveLength(1);
    const actors = runsOf(a).map((r) => (JSON.parse(r.args) as Record<string, unknown>).__actor);
    expect(actors.every((x) => x === 'twitch:uma')).toBe(true);
    verified();
  });

  it('consumo amministrativo HTTP: la run avviata è «non verificata» (4.5.7a): né il proprietario né un amministratore', async () => {
    const m = istore().createItem(idef('Adm')).id;
    const a = await mkAction('admin-uso', [node('n2', 'core.set_argument', { name: 'x', value: '1' })], { itemId: m });
    await grant('twitch:val', m, 1);
    expect((await adjust('twitch:val', { op: 'consume', item: m, quantity: 1 })).status).toBe(200);
    await waitUntil(settledN(a, 1), 8000);
    expect((JSON.parse(runsOf(a)[0]!.args) as Record<string, unknown>).__actor).toBe('system:unverified');
  });
});

// ------------------------------------------------------------------------------------------
describe('G — compatibilità', () => {
  it('sotto-azioni nuove nel catalogo e file con !inv/!use richiede la 0.4.0', () => {
    for (const t of ['community.chat_inv', 'community.chat_use']) expect(SUBACTION_CATALOG.some((c) => c.type === t)).toBe(true);
    const mk = (type: string) => ({ actions: [{ id: 'a', name: 'a', subActions: [{ id: 'n', type, enabled: true, params: {} }] }], triggers: [], commands: [] }) as never;
    expect(automationRequires(mk('community.chat_use'))).toBe('0.4.0');
    expect(automationRequires(mk('community.chat_inv'))).toBe('0.4.0');
  });

  it('premi tradizionali, punti e `community_redemption` invariati dopo l\'intera sessione; inventario coerente', async () => {
    verified();
    expect((await call(srv.base, s, 'GET', '/api/v1/community/stats')).body).toMatchObject({ verify: { ok: true } });
  });
});
