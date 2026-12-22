import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CAPABILITIES, INVENTORY_LIMITS, type InventoryAdjustResponse, type InventoryCatalogResponse, type InventoryHistoryPage, type InventoryItem, type ProfileInventoryResponse } from '@streamforge/shared';
import { registeredRoutes } from '../src/api/http.ts';
import { capabilityFor } from '../src/core/permissions.ts';
import { Database } from '../src/core/db/database.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.6 — API interne dell'inventario (D-66, D-69, D-73). Server reale, router e autenticazione veri,
// ruoli veri (proprietario, amministratore, moderatore), SQLite su file temporanei. Nessun handler chiamato direttamente.

const PW = { admin: 'Amministratore-di-prova-1234', admin2: 'Amministratore-di-prova-5678', mod: 'Moderatore-di-prova-9876', tmp: 'Temporaneo-di-prova-4321' };
const CM = '/api/v1/community';

let srv: TestServer;
let dir: string;
let owner: Session; // proprietario, utente `admin`
let adm: Session; // ruolo admin, utente `inv-adm`
let adm2: Session; // ruolo admin, utente `inv-adm2`
let mod: Session; // ruolo moderator, utente `inv-mod`

const db = () => srv.sf.ctx.db;
const istore = () => new InventoryStore(db());
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- i corpi delle risposte si ispezionano in modo dinamico
const api = <T = any>(s: Session | null, method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, path, body);
let n = 0;
const rid = () => `rq-${++n}-${Math.random().toString(36).slice(2, 10)}`;
const nm = (base: string) => `${base} ${++n}`.replace(/ (\d+)$/, (_, d) => ` n${d}`); // mai un suffisso numerico puro (D-70)

const mkItem = async (name: string, o: Record<string, unknown> = {}): Promise<InventoryItem> => {
  const r = await api<InventoryItem>(adm, 'PUT', `${CM}/inventory-items/new`, { name, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const adjust = (s: Session | null, user: string, body: Record<string, unknown>) => api<InventoryAdjustResponse & { error?: string; message?: string }>(s, 'POST', `${CM}/profiles/${user}/inventory/adjust`, body);
const grant = (user: string, item: string, quantity: number, o: Record<string, unknown> = {}, s: Session = adm) => adjust(s, user, { op: 'grant', item, quantity, reason: 'prova di consegna', requestId: rid(), ...o });
const known = (user: string) => void db().run('INSERT OR IGNORE INTO community_profiles (user, display_name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)', [user, user.split(':')[1]!, Date.now(), Date.now()]);

const count = (t: string) => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
/** Impronta di tutto ciò che appartiene all'inventario: saldi, operazioni, movimenti, catalogo. */
const snap = () => JSON.stringify(['community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_inventory_items'].map((t) => db().all(`SELECT * FROM ${t} ORDER BY rowid`)));
const qty = (user: string, itemId: string) => db().get<{ q: number | null }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE user = ? AND item_id = ? AND (expires_at = 0 OR expires_at > ?)', [user, itemId, Date.now()])?.q ?? 0;
const ops = () => db().all<{ id: string; idem_key: string; kind: string; actor: string; ref: string | null; reason: string }>('SELECT id, idem_key, kind, actor, ref, reason FROM community_inventory_ops ORDER BY rowid');
const verified = () => expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
const audits = (action: string) => db().all<{ actor_id: string | null; target: string | null; details: string }>('SELECT actor_id, target, details FROM audit_log WHERE action = ? ORDER BY rowid', [action]);

async function makeUser(username: string, role: 'admin' | 'moderator', password: string): Promise<{ id: string; session: Session }> {
  const r = await api<{ id: string }>(owner, 'POST', '/api/v1/auth/users', { username, password, role });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { id: r.body.id, session: await login(srv.base, username, password) };
}

beforeAll(async () => {
  dir = tempDir('sf-p456-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  owner = await login(srv.base);
  adm = (await makeUser('inv-adm', 'admin', PW.admin)).session;
  adm2 = (await makeUser('inv-adm2', 'admin', PW.admin2)).session;
  mod = (await makeUser('inv-mod', 'moderator', PW.mod)).session;
});
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

// ------------------------------------------------------------------------------------------
describe('A — autenticazione e permessi', () => {
  let item: InventoryItem;
  beforeAll(async () => {
    item = await mkItem('Rotta di prova');
    known('twitch:rbac');
  });

  const routes = (): [string, string, () => unknown, 'community:read' | 'community:write' | 'community:adjust'][] => [
    ['GET', `${CM}/inventory-items`, () => undefined, 'community:read'],
    ['PUT', `${CM}/inventory-items/new`, () => ({ name: nm('Nuovo RBAC') }), 'community:write'],
    ['DELETE', `${CM}/inventory-items/${item.id}`, () => undefined, 'community:write'],
    ['GET', `${CM}/profiles/twitch:rbac/inventory`, () => undefined, 'community:read'],
    ['POST', `${CM}/profiles/twitch:rbac/inventory/adjust`, () => ({ op: 'grant', item: item.id, quantity: 1, reason: 'prova rbac', requestId: rid() }), 'community:adjust'],
    ['GET', `${CM}/inventory/moves`, () => undefined, 'community:read'],
  ];

  it('il permesso di ogni rotta è quello previsto (lettura, catalogo, rettifiche) e nessuna ricade nel ripiego del proprietario', () => {
    for (const [method, url, , cap] of routes()) {
      const pattern = url.replace(item.id, ':id').replace('/new', '/:id').replace('twitch:rbac', ':user');
      expect(capabilityFor(method, pattern), `${method} ${pattern}`).toBe(cap);
    }
    const reg = registeredRoutes(srv.sf.app).filter((r) => r.url.includes('inventory') && r.method !== 'HEAD');
    for (const r of reg) expect(capabilityFor(r.method, r.url), `${r.method} ${r.url}`).not.toBe('security:manage');
  });

  it('senza autenticazione: 401 su tutte le rotte, nessuna scrittura', async () => {
    const before = snap();
    for (const [method, url, body] of routes()) {
      const r = await api(null, method, url, body());
      expect(r.status, `${method} ${url}`).toBe(401);
      expect(r.body).toMatchObject({ error: 'unauthenticated' });
    }
    expect(snap()).toBe(before);
  });

  it('moderatore (solo lettura e operazioni): legge, ma catalogo e rettifiche sono 403 e il database non cambia', async () => {
    const before = snap();
    const ok = new Set(['community:read']);
    for (const [method, url, body, cap] of routes()) {
      const r = await api(mod, method, url, body());
      if (ok.has(cap)) expect(r.status, `${method} ${url}`).toBe(200);
      else {
        expect(r.status, `${method} ${url}`).toBe(403);
        expect(r.body).toMatchObject({ error: 'forbidden' });
      }
    }
    expect(snap()).toBe(before);
  });

  it('amministratore e proprietario: tutte le rotte riescono', async () => {
    for (const s of [adm, owner]) {
      for (const [method, url, body] of routes()) {
        if (method === 'DELETE') continue; // archivia una volta sola, sotto
        const r = await api(s, method, url, body());
        expect(r.status, `${method} ${url}: ${JSON.stringify(r.body)}`).toBe(200);
      }
    }
    expect((await api(owner, 'DELETE', `${CM}/inventory-items/${item.id}`)).status).toBe(200);
  });

  it('i permessi sono separati: con soli lettura+operazioni non si scrive; il catalogo è `community:write`, le rettifiche `community:adjust`', () => {
    expect(CAPABILITIES).toEqual(expect.arrayContaining(['community:read', 'community:write', 'community:adjust']));
    expect(capabilityFor('PUT', `${CM}/inventory-items/:id`)).not.toBe(capabilityFor('POST', `${CM}/profiles/:user/inventory/adjust`));
  });

  it('token CSRF mancante o errato: 403 su ogni rotta che modifica', async () => {
    const bad = { ...adm, csrf: 'sbagliato' };
    const before = snap();
    for (const [method, url, body] of routes()) {
      if (method === 'GET') continue;
      const r = await api(bad, method, url, body());
      expect(r.status, `${method} ${url}`).toBe(403);
    }
    expect(snap()).toBe(before);
  });

  it('il replay di una rettifica non rivela nulla senza autorizzazione: né senza sessione (401) né con ruolo insufficiente (403)', async () => {
    const it2 = await mkItem(nm('Replay rbac'));
    const body = { op: 'grant', item: it2.id, quantity: 2, reason: 'prova replay', requestId: rid() };
    const first = await adjust(adm, 'twitch:rbac', body);
    expect(first.status).toBe(200);
    for (const s of [null, mod]) {
      const r = await adjust(s, 'twitch:rbac', body);
      expect([401, 403]).toContain(r.status);
      expect(JSON.stringify(r.body)).not.toMatch(/opId|duplicate|itemName|balance|lots/);
    }
    expect(qty('twitch:rbac', it2.id)).toBe(2);
  });

  it('nessuna rotta di trasferimento, acquisto o eliminazione definitiva; nessuno scope dell’API esterna per l’inventario', () => {
    const urls = registeredRoutes(srv.sf.app).filter((r) => r.method !== 'HEAD').map((r) => `${r.method} ${r.url}`);
    const inv = urls.filter((u) => /inventory/i.test(u)).sort();
    expect(inv).toEqual(
      [
        `GET ${CM}/inventory-items`,
        `PUT ${CM}/inventory-items/:id`,
        `DELETE ${CM}/inventory-items/:id`,
        `GET ${CM}/profiles/:user/inventory`,
        `GET ${CM}/profiles/:user/inventory/:itemId/lots`, // Step 4.5.8a: sola lettura dei lotti
        `POST ${CM}/profiles/:user/inventory/adjust`,
        `GET ${CM}/inventory/moves`,
      ].sort(),
    );
    expect(urls.filter((u) => /transfer|purchase|buy/i.test(u) && /community/.test(u))).toEqual([]);
    expect(urls.filter((u) => u.includes('/api/ext/') && /inventory|item/i.test(u))).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------
describe('B — catalogo', () => {
  const put = (id: string, body: unknown, s: Session = adm) => api<InventoryItem & { error?: string }>(s, 'PUT', `${CM}/inventory-items/${id}`, body);

  it('creazione: l’id lo genera il server, i campi mancanti prendono i valori predefiniti', async () => {
    const r = await put('new', { name: 'Pozione  rossa' });
    expect(r.status).toBe(200);
    expect(r.body.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(r.body).toMatchObject({ name: 'Pozione rossa', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, archivedAt: null });
    expect(audits('community.inventory_item_saved').at(-1)).toMatchObject({ target: r.body.id });
    expect(JSON.parse(audits('community.inventory_item_saved').at(-1)!.details)).toMatchObject({ created: true, name: 'Pozione rossa' });
  });

  it('il client non sceglie né riusa gli id: un id sconosciuto non crea nulla e `id` nel corpo è rifiutato', async () => {
    const before = snap();
    expect((await put('MIOID123', { name: nm('Id scelto') })).status).toBe(404);
    expect((await put('new', { id: 'MIOID123', name: nm('Id nel corpo') })).status).toBe(400);
    expect((await put('new', { name: nm('Archiviato nel corpo'), archivedAt: 1 })).status).toBe(400);
    expect(snap()).toBe(before);
  });

  it('modifica: stesso id, nuovi valori; nessun altro oggetto cambia', async () => {
    const a = await mkItem(nm('Da modificare'));
    const other = await mkItem(nm('Altro'));
    const r = await put(a.id, { name: 'Modificato', description: 'testo', icon: '🧪', enabled: true, transferable: true, maxPerUser: 7, ttlSec: 3600 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: a.id, name: 'Modificato', description: 'testo', icon: '🧪', transferable: true, maxPerUser: 7, ttlSec: 3600 });
    const list = (await api<InventoryCatalogResponse>(adm, 'GET', `${CM}/inventory-items`)).body.items;
    expect(list.find((i) => i.id === other.id)).toEqual(other);
    expect(JSON.parse(audits('community.inventory_item_saved').at(-1)!.details)).toMatchObject({ created: false });
  });

  it('elenco: attivi, disattivati e archiviati (solo con includeArchived); il totale conta gli archiviati; limite 300', async () => {
    const act = await mkItem(nm('Elenco attivo'));
    const off = await mkItem(nm('Elenco spento'), { enabled: false });
    const arc = await mkItem(nm('Elenco archiviato'));
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${arc.id}`)).status).toBe(200);
    const def = (await api<InventoryCatalogResponse>(adm, 'GET', `${CM}/inventory-items`)).body;
    const all = (await api<InventoryCatalogResponse>(adm, 'GET', `${CM}/inventory-items?includeArchived=true`)).body;
    expect(def.items.find((i) => i.id === act.id)?.enabled).toBe(true);
    expect(def.items.find((i) => i.id === off.id)?.enabled).toBe(false);
    expect(def.items.some((i) => i.id === arc.id)).toBe(false);
    expect(all.items.find((i) => i.id === arc.id)?.archivedAt).toEqual(expect.any(Number));
    expect(def.total).toBe(count('community_inventory_items'));
    expect(all.items).toHaveLength(def.total);
    expect(def.max).toBe(INVENTORY_LIMITS.maxItems);
    expect((await api(adm, 'GET', `${CM}/inventory-items?includeArchived=forse`)).status).toBe(400);
    expect((await api(adm, 'GET', `${CM}/inventory-items?x=1`)).status).toBe(400);
  });

  it('nomi duplicati: stessa chiave per maiuscole, spazi, NFC/NFD e NFKC; i nomi archiviati restano riservati', async () => {
    await mkItem('Caffè Speciale');
    const dup = async (name: string) => expect((await put('new', { name })).body.error, name).toBe('name_taken');
    await dup('caffè   speciale'); // maiuscole e spazi
    await dup('Caffe\u0300 Speciale'); // NFD
    await dup('Ｃａｆｆè Ｓｐｅｃｉａｌｅ'); // NFKC: larghezza piena
    const first = await mkItem('Ａｒｃｈｉｖｉａｔｏ');
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${first.id}`)).status).toBe(200);
    await dup('Archiviato');
    await dup('ARCHIVIATO');
    // un oggetto non si «duplica» con il proprio nome: rinominare in sé stesso va bene
    const me = await mkItem('Se stesso');
    expect((await put(me.id, { name: 'SE STESSO' })).status).toBe(200);
  });

  it('caratteri rifiutati: controllo, direzione del testo, invisibili, solo spazi o punteggiatura, suffisso numerico', async () => {
    const before = snap();
    const bad = [
      'a\tb', 'a\nb', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\u0085b', // controllo
      'ab\u202ecd', 'ab\u200fcd', 'ab\u200ecd', 'ab\u2066cd', 'ab\u2069cd', 'ab\u061ccd', // bidi
      'ab\u200bcd', 'ab\u2060cd', 'ab\u00adcd', 'ab\u3164cd', 'ab\u034fcd', 'ab\ufeffcd', 'ab\u2062cd', 'ab\u115fcd', // invisibili
      'ab\u2028cd', 'ab\u2029cd', // separatori di riga e paragrafo
      '\u200d', '\u200dab', 'ab \u200dcd', '\ufe0f', // ZWJ e selettori senza base
      '   ', '', '!!!', '...', '\u0301', // nulla di visibile o significativo
      'Anno 2024', 'Pozione rossa 2', 'x １２', // suffisso numerico (anche dopo NFKC)
      '\ud800', 'a\udc00b', // non ben formati
    ];
    for (const name of bad) {
      const r = await put('new', { name });
      expect(r.status, JSON.stringify(name)).toBe(400);
      expect(r.body.error).toBe('invalid_input');
    }
    expect(snap()).toBe(before);
  });

  it('caratteri accettati: nomi internazionali, emoji composte, ZWNJ, selettori di variante, bandiere (non si spezza nessuna sequenza)', async () => {
    const good = ['2024', '3 stelle', 'ポーション', 'Zażółć gęślą', 'مرحبا بالعالم', 'می‌خواهم', 'Ελληνικά', 'किताब', '👨‍👩‍👧‍👦 famiglia', '❤️ cuore', '1️⃣ uno', '👍🏽 ok', '🇮🇹 Italia', '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} bandiera', 'ǅ titlecase', "L'elisir d'amore", '+1', '日本語 アイテム'];
    for (const name of good) {
      const r = await put('new', { name });
      expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(200);
      expect(r.body.name).toBe(name);
    }
  });

  it('lunghezze in grafemi: nome 60 (non 61), descrizione 300, icona 8; una famiglia di emoji conta 1; segni combinanti in eccesso rifiutati', async () => {
    const fam = '👨‍👩‍👧‍👦';
    expect((await put('new', { name: 'a'.repeat(60) })).status).toBe(200);
    expect((await put('new', { name: 'b'.repeat(61) })).status).toBe(400);
    expect((await put('new', { name: fam.repeat(60) })).status).toBe(200); // 60 grafemi, 420 punti di codice
    expect((await put('new', { name: `${fam.repeat(60)}x` })).status).toBe(400);
    expect((await put('new', { name: nm('Con descrizione'), description: 'd'.repeat(300) })).status).toBe(200);
    expect((await put('new', { name: nm('Descrizione lunga'), description: 'd'.repeat(301) })).status).toBe(400);
    expect((await put('new', { name: nm('Descrizione emoji'), description: fam.repeat(300) })).status).toBe(200);
    expect((await put('new', { name: nm('Icona piena'), icon: fam.repeat(8) })).status).toBe(200);
    expect((await put('new', { name: nm('Icona lunga'), icon: fam.repeat(9) })).status).toBe(400);
    expect((await put('new', { name: nm('Icona ascii'), icon: '123456789' })).status).toBe(400);
    expect((await put('new', { name: `zalgo a${'\u0301'.repeat(40)}` })).status).toBe(400);
    expect((await put('new', { name: nm('Descrizione con controllo'), description: 'a\nb' })).status).toBe(400);
    expect((await put('new', { name: nm('Icona con bidi'), icon: '\u202e' })).status).toBe(400);
  });

  it('tipi e valori: proprietà mancanti, tipi errati, numeri non interi, fuori intervallo, TTL, corpo non oggetto', async () => {
    const before = snap();
    const name = nm('Tipi');
    const bad: unknown[] = [
      {}, { description: 'senza nome' }, { name: null }, { name: 5 }, { name: ['a'] }, { name: { a: 1 } },
      { name, description: 5 }, { name, icon: [] }, { name, description: null },
      { name, enabled: 'true' }, { name, enabled: 1 }, { name, enabled: null }, { name, transferable: 'false' }, { name, transferable: 0 },
      { name, maxPerUser: 1.5 }, { name, maxPerUser: '5' }, { name, maxPerUser: -1 }, { name, maxPerUser: 1_000_001 }, { name, maxPerUser: null }, { name, maxPerUser: 1e300 },
      { name, ttlSec: 0 }, { name, ttlSec: -5 }, { name, ttlSec: 1.5 }, { name, ttlSec: '60' }, { name, ttlSec: 1e300 }, { name, ttlSec: true },
      { name, sconosciuta: 1 }, { name, __proto__x: 1, constructor: 1 },
      [], 'testo', 42, null,
    ];
    for (const body of bad) {
      const r = await put('new', body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(snap()).toBe(before);
    const edge = await put('new', { name: nm('Limiti'), maxPerUser: INVENTORY_LIMITS.maxBalance, ttlSec: 1 });
    expect(edge.status).toBe(200);
    expect((await put('new', { name: nm('Ttl nullo'), ttlSec: null })).body.ttlSec).toBeNull();
  });

  it('archiviazione: DELETE archivia e non elimina; saldi, lotti, operazioni e movimenti restano; il nome e il posto restano occupati', async () => {
    const it2 = await mkItem(nm('Da archiviare'), { maxPerUser: 5 });
    known('twitch:arch');
    expect((await grant('twitch:arch', it2.id, 3)).status).toBe(200);
    const sBefore = JSON.stringify(['community_inventory', 'community_inventory_ops', 'community_inventory_moves'].map((t) => db().all(`SELECT * FROM ${t} ORDER BY rowid`)));
    const total = count('community_inventory_items');
    const r = await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ itemId: it2.id, alreadyArchived: false, archivedAt: expect.any(Number) });
    expect(JSON.stringify(['community_inventory', 'community_inventory_ops', 'community_inventory_moves'].map((t) => db().all(`SELECT * FROM ${t} ORDER BY rowid`)))).toBe(sBefore);
    expect(count('community_inventory_items')).toBe(total);
    expect(audits('community.inventory_item_archived').at(-1)).toMatchObject({ target: it2.id });
    // ripetuta: nessun effetto
    const again = await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`);
    expect(again.body).toMatchObject({ alreadyArchived: true, archivedAt: r.body.archivedAt });
    // nome riservato, oggetto non modificabile, nessuna nuova assegnazione, ma revoca consentita
    expect((await api(adm, 'PUT', `${CM}/inventory-items/new`, { name: it2.name })).body).toMatchObject({ error: 'name_taken' });
    expect((await api(adm, 'PUT', `${CM}/inventory-items/${it2.id}`, { name: 'Rinominato' })).body).toMatchObject({ error: 'item_archived' });
    expect((await grant('twitch:arch', it2.id, 1)).body).toMatchObject({ error: 'item_archived' });
    expect((await adjust(adm, 'twitch:arch', { op: 'revoke', item: it2.id, quantity: 1, reason: 'oggetto archiviato', requestId: rid() })).status).toBe(200);
    // id sconosciuto e id nuovo mai riusato
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/NONESISTE1`)).status).toBe(404);
    expect((await mkItem(nm('Dopo archivio'))).id).not.toBe(it2.id);
    verified();
  });

  it('un oggetto citato da un premio dello Shop, anche disattivato, non si archivia; dopo l’eliminazione del premio sì', async () => {
    const it2 = await mkItem(nm('Nello shop'));
    const reward = await api<{ id: string }>(adm, 'PUT', `${CM}/items/new`, { name: 'Premio oggetti', cost: 10, fulfil: { kind: 'items', grants: [{ itemId: it2.id, quantity: 1 }] }, enabled: true });
    expect(reward.status, JSON.stringify(reward.body)).toBe(200);
    const before = snap();
    const r = await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'item_referenced' });
    // premio disattivato: vale lo stesso
    expect((await api(adm, 'PUT', `${CM}/items/${reward.body.id}`, { name: 'Premio oggetti', cost: 10, fulfil: { kind: 'items', grants: [{ itemId: it2.id, quantity: 1 }] }, enabled: false })).status).toBe(200);
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`)).status).toBe(409);
    expect(snap()).toBe(before);
    expect(istore().item(it2.id)?.archivedAt).toBeNull();
    expect((await api(adm, 'DELETE', `${CM}/items/${reward.body.id}`)).status).toBe(200);
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`)).status).toBe(200);
  });

  it('maxPerUser ridotto senza confisca; il TTL cambiato non tocca i lotti esistenti', async () => {
    const it2 = await mkItem(nm('Limite variabile'), { maxPerUser: 10, ttlSec: 7200 });
    known('twitch:lim');
    const g = await grant('twitch:lim', it2.id, 5);
    expect(g.status).toBe(200);
    const exp = g.body.result.expiresAt!;
    expect(exp).toBeGreaterThan(Date.now() + 3_000_000);
    expect((await api(adm, 'PUT', `${CM}/inventory-items/${it2.id}`, { name: it2.name, maxPerUser: 2, ttlSec: 10 })).status).toBe(200);
    expect(qty('twitch:lim', it2.id)).toBe(5);
    expect(db().all<{ expires_at: number }>('SELECT expires_at FROM community_inventory WHERE user = ? AND item_id = ?', ['twitch:lim', it2.id]).map((l) => l.expires_at)).toEqual([exp]);
    expect((await grant('twitch:lim', it2.id, 1)).body).toMatchObject({ error: 'inventory_limit' });
    expect((await adjust(adm, 'twitch:lim', { op: 'consume', item: it2.id, quantity: 4, reason: 'uso sotto il limite', requestId: rid() })).status).toBe(200);
    expect((await grant('twitch:lim', it2.id, 1)).status).toBe(200);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('C — inventario di un profilo', () => {
  const get = (user: string, q = '', s: Session = adm) => api<ProfileInventoryResponse & { error?: string }>(s, 'GET', `${CM}/profiles/${user}/inventory${q}`);

  it('profilo inesistente: 404; profilo senza oggetti: elenco vuoto', async () => {
    expect((await get('twitch:fantasma')).status).toBe(404);
    known('twitch:vuoto');
    const r = await get('twitch:vuoto');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ user: 'twitch:vuoto', displayName: 'vuoto', items: [], nextAfter: null });
    expect((await get('nessunaPiattaforma')).status).toBe(400);
  });

  it('più oggetti: lotti permanenti e temporanei, scadenza esatta, quantità disponibili', async () => {
    const perm = await mkItem(nm('Permanente'));
    const temp = await mkItem(nm('Temporaneo'));
    known('twitch:multi');
    const e1 = Date.now() + 3_600_000;
    const e2 = Date.now() + 7_200_000;
    expect((await grant('twitch:multi', perm.id, 4)).status).toBe(200);
    expect((await grant('twitch:multi', temp.id, 2, { expiresAt: e2 })).status).toBe(200);
    expect((await grant('twitch:multi', temp.id, 3, { expiresAt: e1 })).status).toBe(200);
    const r = await get('twitch:multi');
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.items.map((i) => [i.itemId, i]));
    expect(by[perm.id]).toMatchObject({ name: perm.name, active: true, quantity: 4, usable: 4, lots: 1, nextExpiry: 0 });
    expect(by[temp.id]).toMatchObject({ name: temp.name, active: true, quantity: 5, usable: 5, lots: 2, nextExpiry: e1 });
    expect(r.body.items.map((i) => i.itemId)).toEqual([perm.id, temp.id].sort());
    // identità completa: la stessa persona su un'altra piattaforma è un altro profilo
    known('youtube:multi');
    expect((await get('youtube:multi')).body.items).toEqual([]);
    // maiuscole nell'identità: stessa chiave
    expect((await get('twitch:MULTI')).body.items).toHaveLength(2);
  });

  it('quantità scadute non disponibili (anche se non ancora materializzate) e nessuna scrittura durante la lettura', async () => {
    const it2 = await mkItem(nm('Scadenze lette'));
    known('twitch:scad');
    expect((await grant('twitch:scad', it2.id, 2)).status).toBe(200);
    db().run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES ('seedscad', 'seedscad', ?, 'grant', 'seed', '{}', ?)", ['0'.repeat(64), Date.now()]);
    db().run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 7)', ['twitch:scad', it2.id, Date.now() - 5000]);
    db().run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seedscad', ?, ?, 'x', ?, 7, 7, ?)", ['twitch:scad', it2.id, Date.now() - 5000, Date.now()]);
    const before = snap();
    const r = await get('twitch:scad');
    expect(r.body.items.find((i) => i.itemId === it2.id)).toMatchObject({ quantity: 2, usable: 2, lots: 1, nextExpiry: 0 });
    expect(snap()).toBe(before); // il lotto scaduto non è stato materializzato
    // un profilo che ha solo lotti scaduti non mostra l'oggetto
    known('twitch:soloscad');
    db().run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 3)', ['twitch:soloscad', it2.id, Date.now() - 1000]);
    db().run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seedscad', ?, ?, 'x', ?, 3, 3, ?)", ['twitch:soloscad', it2.id, Date.now() - 1000, Date.now()]);
    expect((await get('twitch:soloscad')).body.items).toEqual([]);
    // ripulisce le righe finte: l'invariante dell'inventario deve restare verificabile dagli altri test
    db().run("DELETE FROM community_inventory_moves WHERE op_id = 'seedscad'");
    db().run("DELETE FROM community_inventory WHERE user IN ('twitch:scad', 'twitch:soloscad') AND expires_at > 0 AND expires_at < ?", [Date.now()]);
    db().run("DELETE FROM community_inventory_ops WHERE id = 'seedscad'");
  });

  it('oggetti disattivati e archiviati restano consultabili, non utilizzabili', async () => {
    const off = await mkItem(nm('Spento letto'));
    const arc = await mkItem(nm('Archiviato letto'));
    known('twitch:inattivi');
    expect((await grant('twitch:inattivi', off.id, 2)).status).toBe(200);
    expect((await grant('twitch:inattivi', arc.id, 3)).status).toBe(200);
    expect((await api(adm, 'PUT', `${CM}/inventory-items/${off.id}`, { name: off.name, enabled: false })).status).toBe(200);
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${arc.id}`)).status).toBe(200);
    const by = Object.fromEntries((await get('twitch:inattivi')).body.items.map((i) => [i.itemId, i]));
    expect(by[off.id]).toMatchObject({ active: false, quantity: 2, usable: 0 });
    expect(by[arc.id]).toMatchObject({ active: false, quantity: 3, usable: 0 });
  });

  it('paginazione a cursore: nessun duplicato, nessuna perdita; limiti e cursore non validi sono 400', async () => {
    known('twitch:pagine');
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      const it2 = await mkItem(nm('Pagina'));
      made.push(it2.id);
      expect((await grant('twitch:pagine', it2.id, i + 1)).status).toBe(200);
    }
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const r = await get('twitch:pagine', `?limit=2${after ? `&after=${after}` : ''}`);
      expect(r.status).toBe(200);
      expect(r.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...r.body.items.map((i) => i.itemId));
      pages++;
      if (!r.body.nextAfter) break;
      after = r.body.nextAfter;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual([...made].sort());
    for (const q of ['?limit=0', '?limit=201', '?limit=abc', '?limit=1.5', '?after=a%20b', '?after=', '?x=1']) expect((await get('twitch:pagine', q)).status, q).toBe(400);
  });

  it('la lettura amministrativa è distinta dalle restrizioni delle sotto-azioni: un moderatore (community:read) legge l’inventario di chiunque', async () => {
    expect((await get('twitch:multi', '', mod)).body.items.length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------------------------------
describe('D — rettifiche amministrative', () => {
  const lotsOf = (user: string, itemId: string) => db().all<{ expires_at: number; quantity: number }>('SELECT expires_at, quantity FROM community_inventory WHERE user = ? AND item_id = ? ORDER BY expires_at = 0, expires_at', [user, itemId]);

  it('grant: esito, saldo, operazione con l’operatore reale e il motivo, riferimento, audit; il profilo nasce se manca', async () => {
    const it2 = await mkItem(nm('Consegna'), { ttlSec: 3600 });
    const body = { op: 'grant', item: it2.id, quantity: 3, reason: '  Premio per il torneo  ', requestId: rid(), ref: 'redemption-77' };
    const r = await adjust(adm, 'twitch:nuovo', body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ ok: true, duplicate: false, result: { op: 'grant', user: 'twitch:nuovo', itemId: it2.id, itemName: it2.name, quantity: 3, balance: 3 } });
    expect(r.body.result.expiresAt).toBeGreaterThan(Date.now());
    expect(r.body.result.lots).toEqual([{ expiresAt: r.body.result.expiresAt, quantity: 3 }]);
    const op = ops().find((o) => o.idem_key === `invadm:${body.requestId}`)!;
    expect(op).toMatchObject({ kind: 'grant', actor: 'inv-adm', reason: 'Premio per il torneo', ref: 'redemption-77' });
    expect(db().get('SELECT 1 AS x FROM community_profiles WHERE user = ?', ['twitch:nuovo'])).toBeTruthy();
    const a = audits('community.inventory_grant').at(-1)!;
    expect(a.target).toBe('twitch:nuovo');
    expect(JSON.parse(a.details)).toMatchObject({ by: 'inv-adm', quantity: 3, reason: 'Premio per il torneo', ref: 'redemption-77' });
    // risposta senza dati interni
    expect(JSON.stringify(r.body)).not.toMatch(/fingerprint|idemKey|invadm|source|"v":/);
    verified();
  });

  it('grant con scadenza assoluta, con il nome dell’oggetto al posto dell’id, e con TTL del catalogo', async () => {
    const it2 = await mkItem(nm('Per nome'));
    known('twitch:nome');
    const e = Date.now() + 90_000;
    const a = await adjust(adm, 'twitch:nome', { op: 'grant', item: it2.name.toUpperCase(), quantity: 1, expiresAt: e, reason: 'per nome', requestId: rid() });
    expect(a.status).toBe(200);
    expect(a.body.result).toMatchObject({ itemId: it2.id, expiresAt: e });
    expect(lotsOf('twitch:nome', it2.id)).toEqual([{ expires_at: e, quantity: 1 }]);
    const perm = await grant('twitch:nome', it2.id, 2);
    expect(perm.body.result.expiresAt).toBe(0);
  });

  it('consume segue FEFO (prima ciò che scade prima, senza scadenza per ultimo) e riporta i lotti toccati', async () => {
    const it2 = await mkItem(nm('Fefo'));
    known('twitch:fefo');
    const late = Date.now() + 7_200_000;
    const soon = Date.now() + 3_600_000;
    for (const [q, e] of [[4, undefined], [2, late], [3, soon]] as const) expect((await grant('twitch:fefo', it2.id, q, e ? { expiresAt: e } : {})).status).toBe(200);
    const r = await adjust(adm, 'twitch:fefo', { op: 'consume', item: it2.id, quantity: 6, reason: 'uso per conto', requestId: rid() });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.result).toMatchObject({ op: 'consume', quantity: 6, balance: 3 });
    expect(r.body.result.lots).toEqual([{ expiresAt: soon, quantity: 3 }, { expiresAt: late, quantity: 2 }, { expiresAt: 0, quantity: 1 }]);
    expect(lotsOf('twitch:fefo', it2.id)).toEqual([{ expires_at: 0, quantity: 3 }]);
    expect(ops().at(-1)).toMatchObject({ kind: 'use', actor: 'inv-adm' });
    verified();
  });

  it('revoke: toglie quantità disponibili, mai sotto zero; consentita per oggetti disattivati e archiviati e per utenti bloccati', async () => {
    const it2 = await mkItem(nm('Revoca'));
    known('twitch:rev');
    expect((await grant('twitch:rev', it2.id, 5)).status).toBe(200);
    const r = await adjust(adm, 'twitch:rev', { op: 'revoke', item: it2.id, quantity: 2, reason: 'errore di consegna', requestId: rid(), ref: 'op-1' });
    expect(r.body.result).toMatchObject({ op: 'revoke', balance: 3 });
    expect(ops().at(-1)).toMatchObject({ kind: 'revoke', ref: 'op-1', actor: 'inv-adm' });
    const over = await adjust(adm, 'twitch:rev', { op: 'revoke', item: it2.id, quantity: 4, reason: 'troppi', requestId: rid() });
    expect(over.status).toBe(409);
    expect(over.body).toMatchObject({ error: 'insufficient' });
    expect(qty('twitch:rev', it2.id)).toBe(3);
    // disattivato
    expect((await api(adm, 'PUT', `${CM}/inventory-items/${it2.id}`, { name: it2.name, enabled: false })).status).toBe(200);
    expect((await adjust(adm, 'twitch:rev', { op: 'revoke', item: it2.id, quantity: 1, reason: 'disattivato', requestId: rid() })).status).toBe(200);
    // utente bloccato: la revoca passa, assegnazione e uso no
    srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => `${p}:${l}` === 'twitch:rev' };
    try {
      expect((await adjust(adm, 'twitch:rev', { op: 'revoke', item: it2.id, quantity: 1, reason: 'bloccato', requestId: rid() })).status).toBe(200);
      const g = await grant('twitch:rev', it2.id, 1);
      expect(g.status).toBe(403);
      expect(g.body).toMatchObject({ error: 'blocked' });
      expect((await adjust(adm, 'twitch:rev', { op: 'consume', item: it2.id, quantity: 1, reason: 'bloccato', requestId: rid() })).body).toMatchObject({ error: 'blocked' });
    } finally {
      srv.sf.ctx.chatPolicy = undefined;
    }
    expect(qty('twitch:rev', it2.id)).toBe(1);
    // archiviato
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`)).status).toBe(200);
    expect((await adjust(adm, 'twitch:rev', { op: 'revoke', item: it2.id, quantity: 1, reason: 'archiviato', requestId: rid() })).status).toBe(200);
    expect(qty('twitch:rev', it2.id)).toBe(0);
    verified();
  });

  it('motivo e requestId obbligatori e validi; nessun effetto sui rifiuti', async () => {
    const it2 = await mkItem(nm('Obblighi'));
    known('twitch:obb');
    const ok = { op: 'grant', item: it2.id, quantity: 1, reason: 'motivo valido', requestId: 'richiesta-0001' };
    const before = snap();
    const bad: Record<string, unknown>[] = [
      { ...ok, reason: undefined }, { ...ok, reason: '' }, { ...ok, reason: 'ab' }, { ...ok, reason: '   ' }, { ...ok, reason: 'x'.repeat(301) }, { ...ok, reason: 5 }, { ...ok, reason: 'con\ncontrollo' },
      { ...ok, requestId: undefined }, { ...ok, requestId: '' }, { ...ok, requestId: 'corto' }, { ...ok, requestId: 'ha spazi dentro' }, { ...ok, requestId: 'r'.repeat(129) }, { ...ok, requestId: 12345678 }, { ...ok, requestId: 'con/barra-xxx' },
    ];
    for (const b of bad) {
      for (const op of ['grant', 'consume', 'revoke']) {
        const r = await adjust(adm, 'twitch:obb', { ...b, op });
        expect(r.status, `${op} ${JSON.stringify(b)}`).toBe(400);
      }
    }
    expect(snap()).toBe(before);
    expect((await adjust(adm, 'twitch:obb', { ...ok, requestId: 'r'.repeat(128) })).status).toBe(200); // chiave di 135 caratteri
    expect((await adjust(adm, 'twitch:obb', { ...ok, reason: 'abc', requestId: rid() })).status).toBe(200);
  });

  it('quantità, scadenze, operazione e campi non validi: 400 e nessun effetto', async () => {
    const it2 = await mkItem(nm('Valori'));
    known('twitch:val');
    expect((await grant('twitch:val', it2.id, 5)).status).toBe(200);
    const before = snap();
    const base = { item: it2.id, reason: 'valori', };
    const bad: Record<string, unknown>[] = [
      { op: 'grant', quantity: 0 }, { op: 'grant', quantity: -1 }, { op: 'grant', quantity: 1.5 }, { op: 'grant', quantity: '2' }, { op: 'grant', quantity: null }, { op: 'grant' }, { op: 'grant', quantity: INVENTORY_LIMITS.maxGrant + 1 },
      { op: 'consume', quantity: 0 }, { op: 'consume', quantity: -3 }, { op: 'revoke', quantity: INVENTORY_LIMITS.maxBalance + 1 }, { op: 'revoke', quantity: Number.MAX_SAFE_INTEGER + 2 },
      { op: 'trasferisci', quantity: 1 }, { op: 'transfer', quantity: 1 }, { op: 'purchase', quantity: 1 }, { op: undefined, quantity: 1 }, { op: 'GRANT', quantity: 1 },
      { op: 'grant', quantity: 1, expiresAt: Date.now() - 1000 }, { op: 'grant', quantity: 1, expiresAt: 0 }, { op: 'grant', quantity: 1, expiresAt: 1.5 }, { op: 'grant', quantity: 1, expiresAt: '2030-01-01' }, { op: 'grant', quantity: 1, expiresAt: 9e18 }, { op: 'grant', quantity: 1, expiresAt: null },
      { op: 'consume', quantity: 1, expiresAt: Date.now() + 99_999 }, { op: 'revoke', quantity: 1, expiresAt: Date.now() + 99_999 }, { op: 'consume', quantity: 1, ref: 'x' }, { op: 'grant', quantity: 1, ref: 5 }, { op: 'grant', quantity: 1, ref: 'r'.repeat(201) },
      { op: 'grant', quantity: 1, item: undefined }, { op: 'grant', quantity: 1, item: '' }, { op: 'grant', quantity: 1, item: 7 }, { op: 'grant', quantity: 1, item: 'x'.repeat(201) },
      { op: 'grant', quantity: 1, expiresInSec: 60 },
    ];
    for (const b of bad) {
      const r = await adjust(adm, 'twitch:val', { ...base, requestId: rid(), ...b });
      expect(r.status, JSON.stringify(b)).toBe(400);
    }
    for (const body of [[], 'x', null, 7]) expect((await adjust(adm, 'twitch:val', body as never)).status).toBe(400);
    expect((await api(adm, 'POST', `${CM}/profiles/nessunadue/inventory/adjust`, { op: 'grant', item: it2.id, quantity: 1, reason: 'abc', requestId: rid() })).status).toBe(400);
    expect(snap()).toBe(before);
  });

  it('l’operatore e i permessi non vengono mai dal corpo: actor, actingUser, ruoli, permessi, contesti, actionId, runId sono rifiutati', async () => {
    const it2 = await mkItem(nm('Identità'));
    known('twitch:ident');
    const before = snap();
    for (const extra of [{ actor: 'admin' }, { actor: 'inv-adm2' }, { actingUser: 'twitch:ident' }, { role: 'owner' }, { roles: ['owner'] }, { permissions: ['community:adjust'] }, { context: { kind: 'admin', actor: 'admin' } }, { kind: 'admin' }, { actionId: 'a' }, { runId: 'r' }, { admin: true }, { by: 'admin' }, { idemKey: 'k' }, { fingerprint: 'f' }]) {
      const r = await adjust(adm, 'twitch:ident', { op: 'grant', item: it2.id, quantity: 1, reason: 'identità', requestId: rid(), ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    expect(snap()).toBe(before);
    // l'operatore registrato è sempre quello della sessione
    expect((await grant('twitch:ident', it2.id, 1, {}, adm)).status).toBe(200);
    expect((await grant('twitch:ident', it2.id, 1, {}, adm2)).status).toBe(200);
    expect((await grant('twitch:ident', it2.id, 1, {}, owner)).status).toBe(200);
    expect(ops().slice(-3).map((o) => o.actor)).toEqual(['inv-adm', 'inv-adm2', 'admin']);
    expect(audits('community.inventory_grant').slice(-3).map((a) => JSON.parse(a.details).by)).toEqual(['inv-adm', 'inv-adm2', 'admin']);
    verified();
  });

  it('errori di dominio: oggetto inesistente 404, disattivato 409, quantità insufficiente 409, limite 409; nessun effetto parziale', async () => {
    const it2 = await mkItem(nm('Dominio'), { maxPerUser: 3 });
    known('twitch:dom');
    expect((await grant('twitch:dom', it2.id, 2)).status).toBe(200);
    const before = snap();
    const code = async (r: Promise<{ status: number; body: { error?: string } }>) => {
      const x = await r;
      return [x.status, x.body.error];
    };
    expect(await code(grant('twitch:dom', 'NONESISTE', 1))).toEqual([404, 'not_found']);
    expect(await code(grant('twitch:dom', it2.id, 2))).toEqual([409, 'inventory_limit']);
    expect(await code(adjust(adm, 'twitch:dom', { op: 'consume', item: it2.id, quantity: 3, reason: 'troppi', requestId: rid() }))).toEqual([409, 'insufficient']);
    expect(await code(adjust(adm, 'twitch:dom', { op: 'consume', item: it2.id, quantity: 1, reason: 'altro utente', requestId: rid() }))).toEqual([200, undefined]);
    expect(await code(adjust(adm, 'twitch:sconosciuto', { op: 'consume', item: it2.id, quantity: 1, reason: 'nessun saldo', requestId: rid() }))).toEqual([409, 'insufficient']);
    expect(qty('twitch:dom', it2.id)).toBe(1);
    void before;
    expect((await api(adm, 'PUT', `${CM}/inventory-items/${it2.id}`, { name: it2.name, enabled: false, maxPerUser: 3 })).status).toBe(200);
    expect(await code(grant('twitch:dom', it2.id, 1))).toEqual([409, 'item_disabled']);
    expect(await code(adjust(adm, 'twitch:dom', { op: 'consume', item: it2.id, quantity: 1, reason: 'disattivato', requestId: rid() }))).toEqual([409, 'item_disabled']);
    expect(qty('twitch:dom', it2.id)).toBe(1);
    // nessun saldo negativo, mai
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory WHERE quantity < 1')!.n).toBe(0);
    verified();
  });

  it('la risposta non contiene stack, SQL o percorsi, nemmeno in caso di errore', async () => {
    const r = await api(adm, 'POST', `${CM}/profiles/twitch:x/inventory/adjust`, { op: 'grant', item: 'NONESISTE', quantity: 1, reason: 'errore', requestId: rid() });
    expect(JSON.stringify(r.body)).not.toMatch(/SQLITE|sqlite|at .*\.ts|node_modules|SELECT |INSERT /);
  });
});

// ------------------------------------------------------------------------------------------
describe('E — idempotenza e isolamento fra operatori', () => {
  let item: InventoryItem;
  let other: InventoryItem;
  beforeAll(async () => {
    item = await mkItem(nm('Idempotente'));
    other = await mkItem(nm('Altro idempotente'));
    known('twitch:idem');
    known('twitch:idem2');
  });
  const body = (o: Record<string, unknown> = {}) => ({ op: 'grant', item: item.id, quantity: 2, reason: 'prima richiesta', requestId: 'idem-fisso-001', ref: 'rif-1', expiresAt: 4_102_444_800_000, ...o });

  it('la stessa richiesta restituisce il risultato storico senza nuovi effetti (ripetuta più volte)', async () => {
    const b = body({ requestId: rid() });
    const first = await adjust(adm, 'twitch:idem', b);
    expect(first.body.duplicate).toBe(false);
    const after = snap();
    for (let i = 0; i < 3; i++) {
      const again = await adjust(adm, 'twitch:idem', b);
      expect(again.status).toBe(200);
      expect(again.body.duplicate).toBe(true);
      expect(again.body.result).toEqual(first.body.result);
    }
    expect(snap()).toBe(after);
    expect(qty('twitch:idem', item.id)).toBe(2);
    expect(audits('community.inventory_grant').filter((a) => a.target === 'twitch:idem')).toHaveLength(1);
  });

  it('per ogni parametro semantico diverso con lo stesso requestId: 409 conflict, nessun effetto, operazione originale intatta', async () => {
    const id = rid();
    const b0 = body({ requestId: id });
    expect((await adjust(adm, 'twitch:idem', b0)).status).toBe(200);
    const after = snap();
    const variants: [string, string, Record<string, unknown>][] = [
      ['quantità', 'twitch:idem', { quantity: 3 }],
      ['oggetto', 'twitch:idem', { item: other.id }],
      ['utente', 'twitch:idem2', {}],
      ['motivo', 'twitch:idem', { reason: 'un altro motivo' }],
      ['ref', 'twitch:idem', { ref: 'rif-2' }],
      ['ref assente', 'twitch:idem', { ref: undefined }],
      ['scadenza', 'twitch:idem', { expiresAt: 4_102_444_900_000 }],
      ['scadenza assente', 'twitch:idem', { expiresAt: undefined }],
      ['operazione', 'twitch:idem', { op: 'revoke', expiresAt: undefined }],
      ['operazione consume', 'twitch:idem', { op: 'consume', expiresAt: undefined, ref: undefined }],
    ];
    for (const [what, user, change] of variants) {
      const r = await adjust(adm, user, { ...b0, ...change });
      expect(r.status, what).toBe(409);
      expect(r.body, what).toMatchObject({ error: 'conflict' });
      expect(JSON.stringify(r.body), what).not.toMatch(/opId|balance|lots|itemName/);
    }
    expect(snap()).toBe(after);
    // l'impronta usa il riferimento all'oggetto così come inviato (D-73, impronta invariata): l'id al posto del nome è un'altra richiesta
    expect((await adjust(adm, 'twitch:idem', { ...b0, item: item.name })).status).toBe(409);
    expect((await adjust(adm, 'twitch:idem', b0)).body.duplicate).toBe(true);
    verified();
  });

  it('isolamento fra operatori: lo stesso requestId di un altro account dà conflict, senza risultato e senza effetti', async () => {
    const b = body({ requestId: rid() });
    const mine = await adjust(adm, 'twitch:idem', b);
    expect(mine.status).toBe(200);
    const after = snap();
    for (const s of [adm2, owner]) {
      const r = await adjust(s, 'twitch:idem', b);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ error: 'conflict' });
      expect(JSON.stringify(r.body)).not.toMatch(/opId|balance|lots|itemName|inv-adm/);
    }
    expect(snap()).toBe(after);
    // il proprietario dell'operazione continua a ritrovarla
    expect((await adjust(adm, 'twitch:idem', b)).body.duplicate).toBe(true);
  });

  it('permesso revocato prima del replay: 403 senza risultato; nessun effetto', async () => {
    const tmp = await makeUser('inv-tmp', 'admin', PW.tmp);
    const b = body({ requestId: rid() });
    expect((await adjust(tmp.session, 'twitch:idem', b)).status).toBe(200);
    const after = snap();
    expect((await api(owner, 'PATCH', `/api/v1/auth/users/${tmp.id}`, { role: 'moderator' })).status).toBe(200);
    const denied = await adjust(tmp.session, 'twitch:idem', b);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toMatch(/opId|balance|lots|itemName|duplicate/);
    expect(snap()).toBe(after);
    expect((await api(owner, 'DELETE', `/api/v1/auth/users/${tmp.id}`)).status).toBe(200);
    expect((await adjust(tmp.session, 'twitch:idem', b)).status).toBe(401);
  });

  it('dopo rinomina, disattivazione o archiviazione dell’oggetto il replay restituisce l’esito originale (nome di allora)', async () => {
    const it2 = await mkItem(nm('Nome di allora'));
    const b = { op: 'grant', item: it2.id, quantity: 1, reason: 'storico', requestId: rid() };
    const first = await adjust(adm, 'twitch:idem', b);
    expect((await api(adm, 'PUT', `${CM}/inventory-items/${it2.id}`, { name: nm('Nuovo nome'), enabled: false })).status).toBe(200);
    const r1 = await adjust(adm, 'twitch:idem', b);
    expect(r1.body).toMatchObject({ duplicate: true, result: first.body.result });
    expect(r1.body.result.itemName).toBe(it2.name);
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`)).status).toBe(200);
    expect((await adjust(adm, 'twitch:idem', b)).body).toMatchObject({ duplicate: true, result: first.body.result });
  });

  it('utente bloccato dopo l’esecuzione: il replay è `blocked` senza esito; dopo lo sblocco torna l’esito originale', async () => {
    const b = body({ requestId: rid(), expiresAt: undefined });
    const first = await adjust(adm, 'twitch:idem2', b);
    expect(first.status).toBe(200);
    const after = snap();
    srv.sf.ctx.chatPolicy = { blocksCommands: (p, l) => `${p}:${l}` === 'twitch:idem2' };
    try {
      const r = await adjust(adm, 'twitch:idem2', b);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ error: 'blocked' });
      expect(JSON.stringify(r.body)).not.toMatch(/opId|balance|lots|itemName/);
      expect(snap()).toBe(after);
    } finally {
      srv.sf.ctx.chatPolicy = undefined;
    }
    expect((await adjust(adm, 'twitch:idem2', b)).body).toMatchObject({ duplicate: true, result: first.body.result });
  });

  it('un errore di dominio non è registrato come riuscito: lo stesso requestId, dopo aver rimediato, ha effetto', async () => {
    const it2 = await mkItem(nm('Riprovabile'));
    known('twitch:ripr');
    const b = { op: 'consume', item: it2.id, quantity: 2, reason: 'riprova', requestId: rid() };
    const failed = await adjust(adm, 'twitch:ripr', b);
    expect(failed.status).toBe(409);
    expect(ops().some((o) => o.idem_key === `invadm:${b.requestId}`)).toBe(false);
    expect((await grant('twitch:ripr', it2.id, 2)).status).toBe(200);
    const ok = await adjust(adm, 'twitch:ripr', b);
    expect(ok.status).toBe(200);
    expect(ok.body.duplicate).toBe(false);
    expect(qty('twitch:ripr', it2.id)).toBe(0);
  });

  it('dopo il riavvio del server il replay restituisce ancora l’esito originale e non ripete l’effetto', async () => {
    const it2 = await mkItem(nm('Riavvio'));
    known('twitch:riav');
    const b = { op: 'grant', item: it2.id, quantity: 4, reason: 'prima del riavvio', requestId: rid() };
    const first = await adjust(adm, 'twitch:riav', b);
    expect(first.status).toBe(200);
    await srv.close();
    srv = await startServer({ dataDir: dir });
    owner = await login(srv.base);
    adm = await login(srv.base, 'inv-adm', PW.admin);
    adm2 = await login(srv.base, 'inv-adm2', PW.admin2);
    mod = await login(srv.base, 'inv-mod', PW.mod);
    const after = snap();
    const again = await adjust(adm, 'twitch:riav', b);
    expect(again.body).toMatchObject({ duplicate: true, result: first.body.result });
    expect(snap()).toBe(after);
    expect((await adjust(adm2, 'twitch:riav', b)).status).toBe(409);
    expect(qty('twitch:riav', it2.id)).toBe(4);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('G — cronologia', () => {
  const moves = (q = '', s: Session = adm) => api<InventoryHistoryPage & { error?: string }>(s, 'GET', `${CM}/inventory/moves${q}`);
  let a: InventoryItem;
  let b: InventoryItem;

  beforeAll(async () => {
    a = await mkItem(nm('Storico A'));
    b = await mkItem(nm('Storico B'));
    known('twitch:sto1');
    known('twitch:sto2');
    const e = Date.now() + 3_600_000;
    await grant('twitch:sto1', a.id, 5, { expiresAt: e });
    await grant('twitch:sto1', b.id, 3);
    await grant('twitch:sto2', a.id, 4);
    await adjust(adm, 'twitch:sto1', { op: 'consume', item: a.id, quantity: 2, reason: 'uso storico', requestId: rid() });
    await adjust(adm, 'twitch:sto2', { op: 'revoke', item: a.id, quantity: 1, reason: 'revoca storica', requestId: rid() });
    await grant('twitch:sto2', b.id, 1);
  });

  const all = async (q = '') => {
    const out: InventoryHistoryPage['entries'] = [];
    let before: number | undefined;
    for (let i = 0; i < 200; i++) {
      const r = await moves(`?limit=3${q ? `&${q}` : ''}${before ? `&before=${before}` : ''}`);
      expect(r.status).toBe(200);
      out.push(...r.body.entries);
      if (r.body.nextBefore === null) return out;
      before = r.body.nextBefore;
    }
    throw new Error('troppe pagine');
  };

  it('ordine dal più recente (seq decrescente), campi previsti e nessun metadato interno', async () => {
    const r = await moves('?limit=200');
    expect(r.status).toBe(200);
    const seqs = r.body.entries.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => y - x));
    for (const e of r.body.entries) {
      expect(Object.keys(e).sort()).toEqual(['actor', 'createdAt', 'delta', 'expiresAt', 'itemId', 'itemName', 'kind', 'lotAfter', 'opId', 'reason', 'ref', 'seq', 'user'].sort());
    }
    expect(JSON.stringify(r.body)).not.toMatch(/fingerprint|idemKey|idem_key|invadm|"result"/);
    const e = r.body.entries.find((x) => x.kind === 'use' && x.user === 'twitch:sto1')!;
    expect(e).toMatchObject({ delta: -2, itemName: a.name, reason: 'uso storico', actor: 'inv-adm', lotAfter: 3 });
  });

  it('filtri per utente, oggetto, tipo e loro combinazioni, confrontati con un oracolo SQL indipendente', async () => {
    const rows = db().all<{ seq: number; user: string; item_id: string; kind: string }>('SELECT m.seq, m.user, m.item_id, o.kind FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id ORDER BY m.seq DESC');
    const oracle = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).map((r) => r.seq);
    expect((await all('user=twitch:sto1')).map((e) => e.seq)).toEqual(oracle((r) => r.user === 'twitch:sto1'));
    expect((await all('user=TWITCH:STO2')).map((e) => e.seq)).toEqual(oracle((r) => r.user === 'twitch:sto2'));
    expect((await all(`itemId=${a.id}`)).map((e) => e.seq)).toEqual(oracle((r) => r.item_id === a.id));
    for (const kind of ['grant', 'use', 'revoke', 'transfer', 'expire', 'purchase']) expect((await all(`kind=${kind}`)).map((e) => e.seq), kind).toEqual(oracle((r) => r.kind === kind));
    expect((await all(`user=twitch:sto2&itemId=${a.id}&kind=grant`)).map((e) => e.seq)).toEqual(oracle((r) => r.user === 'twitch:sto2' && r.item_id === a.id && r.kind === 'grant'));
    expect((await all(`user=twitch:sto1&kind=use`)).map((e) => e.delta)).toEqual([-2]);
    expect((await all(`user=twitch:nessuno`))).toEqual([]);
  });

  it('paginazione: cursore stabile (nuove righe non spostano le pagine), nessun duplicato né perdita, limite rispettato', async () => {
    const first = await moves('?limit=3');
    expect(first.body.entries).toHaveLength(3);
    expect(first.body.nextBefore).toBe(first.body.entries[2]!.seq);
    await grant('twitch:sto1', a.id, 1); // una nuova riga dopo la prima pagina
    const second = await moves(`?limit=3&before=${first.body.nextBefore}`);
    expect(second.body.entries.every((e) => e.seq < first.body.entries[2]!.seq)).toBe(true);
    const seqs = (await all()).map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toHaveLength(count('community_inventory_moves'));
    expect((await moves('?limit=1')).body.entries).toHaveLength(1);
  });

  it('cursori, limiti e filtri non validi: 400 senza effetti', async () => {
    const before = snap();
    for (const q of ['?before=0', '?before=-1', '?before=abc', '?before=1.5', '?limit=0', '?limit=201', '?limit=abc', '?limit=-3', '?user=senzapiattaforma', '?user=twitch:', '?kind=rimborso', '?kind=', '?itemId=a%20b', '?x=1', '?before=99999999999999999999']) {
      const r = await moves(q);
      expect(r.status, q).toBe(400);
    }
    expect(snap()).toBe(before);
  });

  it('nomi storici dopo la rinomina e movimenti consultabili dopo l’archiviazione', async () => {
    const it2 = await mkItem(nm('Nome vecchio'));
    known('twitch:sto3');
    await grant('twitch:sto3', it2.id, 2);
    expect((await api(adm, 'PUT', `${CM}/inventory-items/${it2.id}`, { name: nm('Nome nuovo') })).status).toBe(200);
    await grant('twitch:sto3', it2.id, 1);
    const names = (await all(`itemId=${it2.id}`)).map((e) => e.itemName);
    expect(names).toEqual([expect.stringMatching(/^Nome nuovo/), it2.name]);
    expect((await api(adm, 'DELETE', `${CM}/inventory-items/${it2.id}`)).status).toBe(200);
    expect((await all(`itemId=${it2.id}`))).toHaveLength(2);
  });

  it('nessuna scrittura durante la consultazione; un moderatore (community:read) può leggere', async () => {
    const before = snap();
    const auditN = count('audit_log');
    await moves('?limit=50');
    await moves('?kind=grant');
    expect((await moves('', mod)).status).toBe(200);
    expect(snap()).toBe(before);
    expect(count('audit_log')).toBe(auditN);
  });
});

// ------------------------------------------------------------------------------------------
describe('H — compatibilità', () => {
  it('le API Community preesistenti continuano a funzionare', async () => {
    expect((await api(adm, 'GET', CM)).status).toBe(200);
    expect((await api(adm, 'GET', `${CM}/profiles`)).status).toBe(200);
    expect((await api(adm, 'GET', `${CM}/redemptions`)).status).toBe(200);
    expect((await api(adm, 'GET', `${CM}/ledger`)).status).toBe(200);
    known('twitch:punti');
    const adj = await api(adm, 'POST', `${CM}/profiles/twitch:punti/adjust`, { currency: 'points', delta: 10, reason: 'compatibilità' });
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
    expect(adj.body.balance).toBe(10);
    expect((await api(mod, 'POST', `${CM}/profiles/twitch:punti/adjust`, { currency: 'points', delta: 1, reason: 'moderatore' })).status).toBe(403);
  });

  it('premi tradizionali invariati; il premio di tipo oggetti è protetto e cita solo oggetti esistenti', async () => {
    const man = await api<{ id: string }>(adm, 'PUT', `${CM}/items/new`, { name: 'Premio manuale', cost: 5, fulfil: { kind: 'manual' }, enabled: true });
    expect(man.status).toBe(200);
    expect((await api(adm, 'PUT', `${CM}/items/new`, { name: 'Premio fantasma', cost: 5, fulfil: { kind: 'items', grants: [{ itemId: 'NONESISTE', quantity: 1 }] }, enabled: true })).status).toBe(400);
    expect((await api(adm, 'DELETE', `${CM}/items/${man.body.id}`)).status).toBe(200);
  });

  it('le cinque sotto-azioni dell’inventario sono ancora nel catalogo condiviso e l’inventario resta verificabile', async () => {
    const { SUBACTION_CATALOG } = await import('@streamforge/shared');
    for (const t of ['give_item', 'use_item', 'transfer_item', 'get_inventory', 'has_item']) expect(SUBACTION_CATALOG.some((d) => d.type === `community.${t}`)).toBe(true);
    verified();
  });

  it('integrità di catalogo e movimenti: ogni movimento ha la sua operazione, ogni oggetto del catalogo ha nome unico', () => {
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_moves m LEFT JOIN community_inventory_ops o ON o.id = m.op_id WHERE o.id IS NULL')!.n).toBe(0);
    expect(db().get<{ n: number }>('SELECT COUNT(*) - COUNT(DISTINCT name_key) AS n FROM community_inventory_items')!.n).toBe(0);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('F — busy e drain mirato', { timeout: 60_000 }, () => {
  it('oltre 20.000 lotti scaduti: 503 busy, nessun effetto parziale, drain dopo la transazione, stessa richiesta riuscita, replay senza doppio effetto', async () => {
    const it2 = await mkItem(nm('Occupato'));
    known('twitch:busy');
    db().transaction(() => {
      db().run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES ('seedbusy', 'seedbusy', ?, 'grant', 'seed', '{}', ?)", ['0'.repeat(64), Date.now()]);
      for (let i = 0; i < 20_001; i++) {
        db().run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, 1)', ['twitch:busy', it2.id, 1000 + i]);
        db().run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seedbusy', ?, ?, ?, ?, 1, 1, ?)", ['twitch:busy', it2.id, it2.name, 1000 + i, 1]);
      }
    });
    const nAudit0 = count('audit_log');
    const expiredOf = () => db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at > 0 AND expires_at < ?', ['twitch:busy', it2.id, Date.now()])!.n;
    expect(expiredOf()).toBe(20_001);
    const b = { op: 'grant', item: it2.id, quantity: 1, reason: 'durante la pulizia', requestId: rid() };
    const r = await adjust(adm, 'twitch:busy', b);
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ error: 'busy' });
    expect(JSON.stringify(r.body)).not.toMatch(/opId|balance|lots/);
    // nessun effetto parziale: né operazione, né saldo, né audit; nessun nuovo tentativo automatico del server
    expect(ops().some((o) => o.idem_key === `invadm:${b.requestId}`)).toBe(false);
    expect(qty('twitch:busy', it2.id)).toBe(0);
    expect(count('audit_log')).toBe(nAudit0);
    // il drain mirato (richiesto dal servizio, eseguito dopo la transazione) smaltisce i lotti scaduti da solo
    await waitUntil(() => expiredOf() === 0, 30_000, 100);
    // la stessa richiesta, con lo stesso requestId, adesso riesce
    const ok = await adjust(adm, 'twitch:busy', b);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(qty('twitch:busy', it2.id)).toBe(1);
    const nOps = ops().length;
    const replay = await adjust(adm, 'twitch:busy', b);
    expect(replay.body.duplicate).toBe(true);
    expect(ops()).toHaveLength(nOps);
    expect(qty('twitch:busy', it2.id)).toBe(1);
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('I — limiti con database dedicato', { timeout: 60_000 }, () => {
  let s2: TestServer;
  let d2: string;
  let a2: Session;
  beforeAll(async () => {
    d2 = tempDir('sf-p456b-');
    const first = await startServer({ dataDir: d2 });
    await first.close();
    const d = new Database(join(d2, 'streamforge.db'));
    d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
    d.close();
    s2 = await startServer({ dataDir: d2 });
    a2 = await login(s2.base);
  });
  afterAll(async () => {
    await s2.close();
    cleanup(d2);
  });

  it('catalogo pieno a 300 oggetti, archiviati compresi: 409 catalog_full; archiviare non libera un posto; modificare resta possibile', async () => {
    const store = new InventoryStore(s2.sf.ctx.db);
    const ids: string[] = [];
    for (let i = 0; i < INVENTORY_LIMITS.maxItems; i++) ids.push(store.createItem({ name: `Oggetto ${String.fromCharCode(65 + (i % 26))}${Math.floor(i / 26)}x`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id);
    expect(store.countItems()).toBe(300);
    const r = await call<{ error: string }>(s2.base, a2, 'PUT', `${CM}/inventory-items/new`, { name: 'Trecentounesimo' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('catalog_full');
    expect((await call(s2.base, a2, 'DELETE', `${CM}/inventory-items/${ids[0]}`)).status).toBe(200);
    expect((await call<{ error: string }>(s2.base, a2, 'PUT', `${CM}/inventory-items/new`, { name: 'Ancora uno' })).body.error).toBe('catalog_full');
    expect((await call(s2.base, a2, 'PUT', `${CM}/inventory-items/${ids[1]}`, { name: 'Rinominato in pieno' })).status).toBe(200);
    expect(store.countItems()).toBe(300);
    const list = await call<InventoryCatalogResponse>(s2.base, a2, 'GET', `${CM}/inventory-items?includeArchived=true`);
    expect(list.body.items).toHaveLength(300);
    expect(list.body.total).toBe(300);
  });

  it('filtro per tipo con molte righe non corrispondenti: tetto di righe esaminate, cursore per proseguire, nessuna perdita', async () => {
    const db2 = s2.sf.ctx.db;
    const now = Date.now();
    db2.transaction(() => {
      db2.run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES ('seedu', 'seedu', ?, 'use', 'seed', '{}', ?)", ['0'.repeat(64), now]);
      db2.run("INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, reason, result, created_at) VALUES ('seedg', 'seedg', ?, 'grant', 'seed', '{}', ?)", ['1'.repeat(64), now]);
      db2.run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seedu', 'twitch:cap', 'X', 'x', 0, -1, 0, ?)", [now]);
      for (let i = 0; i < 2100; i++) db2.run("INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES ('seedg', 'twitch:cap', 'X', 'x', 0, 1, 1, ?)", [now]);
    });
    const pages: { entries: unknown[]; nextBefore: number | null }[] = [];
    let before: number | undefined;
    for (let i = 0; i < 10; i++) {
      const r = await call<{ entries: unknown[]; nextBefore: number | null }>(s2.base, a2, 'GET', `${CM}/inventory/moves?kind=use&limit=5${before ? `&before=${before}` : ''}`);
      expect(r.status).toBe(200);
      pages.push(r.body);
      if (r.body.nextBefore === null) break;
      before = r.body.nextBefore;
    }
    // la prima pagina si ferma al tetto con zero risultati e un cursore; la seguente trova la riga più vecchia
    expect(pages[0]!.entries).toHaveLength(0);
    expect(pages[0]!.nextBefore).not.toBeNull();
    expect(pages.flatMap((p) => p.entries)).toHaveLength(1);
    expect(pages.at(-1)!.nextBefore).toBeNull();
  });
});
