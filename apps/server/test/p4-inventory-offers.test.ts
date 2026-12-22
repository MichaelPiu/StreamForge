import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, type InventoryItemDef, type ShopItem } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { OFFER_CODE_BYTES, OFFER_MAX, OFFER_TTL_MS, OfferStore, isOfferCode, newOfferCode, type OfferSnapshot } from '../src/modules/community/inventory-offers.ts';
import { InventoryService } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { CommunityError, CommunityService, type ChatInventoryBuy } from '../src/modules/community/service.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { cleanup, tempDir } from './helpers.ts';

// Step 4.5.7b — modello A: offerte casuali in memoria, acquisti completati persistenti. Orologio controllato (nessuna
// attesa reale di 120 s), SQLite su file temporanei, nessuna credenziale. Livello servizio: nessun server né chat.

const T = Date.UTC(2026, 11, 20, 12, 0, 0);
const ALL = [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS];
const U = 'twitch:anna';
const open: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of open.splice(0)) {
    try {
      d.close();
    } catch {
      // già chiuso
    }
  }
  for (const d of dirs.splice(0)) cleanup(d);
});

const idef = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });
const shopItem = (id: string, grants: { itemId: string; quantity: number }[], o: Partial<ShopItem> = {}): ShopItem => ({ id, name: id, description: '', cost: 100, stock: null, perUserLimit: 0, perUserWindow: 'ever', cooldownSec: 0, minLevel: 0, roles: [], fulfil: { kind: 'items', grants }, enabled: true, ...o });

async function world() {
  const dir = tempDir('sf-p457b-');
  dirs.push(dir);
  const db = new Database(join(dir, 'db.sqlite'));
  open.push(db);
  await migrate(db, ALL, join(dir, 'bk'));
  const clock = { t: T };
  const as = new AutomationStore(db, () => clock.t);
  const cs = new CommunityStore(db);
  cs.saveSettings(structuredClone(DEFAULT_COMMUNITY_SETTINGS));
  const istore = new InventoryStore(db);
  const blocked = new Set<string>();
  const inv = new InventoryService(istore, {
    now: () => clock.t,
    blocked: (p, l) => blocked.has(`${p}:${l}`),
    knownUser: (u) => cs.profile(u) !== undefined,
    ensureProfile: (u, name, now) => void cs.touch(u, name, now),
    audit: () => undefined,
    redemption: (id) => {
      const r = cs.redemption(id);
      return r ? { id: r.id, itemId: r.itemId, user: r.user, status: r.status, cost: r.cost, ledgerId: r.ledgerId, displayName: r.displayName } : null;
    },
  });
  const mkSvc = () =>
    new CommunityService(cs, { ledger: as.ledger, publish: () => undefined, blocked: (p, l) => blocked.has(`${p}:${l}`), runAction: () => null, notify: () => undefined, audit: () => undefined, random: () => 0, now: () => clock.t, inventory: inv });
  const svc = mkSvc();
  const pozione = istore.createItem(idef('Pozione')).id;
  const spada = istore.createItem(idef('Spada')).id;
  svc.saveShopItem(shopItem('pack', [{ itemId: pozione, quantity: 2 }], { name: 'Pack', cost: 50 }));
  svc.saveShopItem(shopItem('altro', [{ itemId: spada, quantity: 1 }], { name: 'Altro', cost: 20 }));
  const fund = (user = U, amount = 1000) => void as.ledger.post({ user, displayName: user.split(':')[1]!, delta: amount, kind: 'admin', reason: 'fondi' });
  fund();
  const bal = (user = U) => as.ledger.balance(user);
  const held = (itemId: string, user = U) => inv.availability(user, itemId)?.quantity ?? 0;
  const reds = () => db.all<{ id: string; idem_key: string }>('SELECT id, idem_key FROM community_redemptions ORDER BY rowid');
  const ask = (user: string, text: string, item = 'pack', o: { restart?: CommunityService; roles?: string[]; present?: (offer: never, changed: boolean) => boolean } = {}) =>
    (o.restart ?? svc).chatInventoryBuy({ user, displayName: user.split(':')[1]!, item, input: text, roles: o.roles ?? ['viewer'], ...(o.present ? { present: o.present as never } : {}) });
  const offer = (user = U, item = 'pack', s: CommunityService = svc) => {
    const r = ask(user, item, item, { restart: s });
    if (r?.kind !== 'offer') throw new Error(`attesa un'offerta, ottenuto ${r?.kind}`);
    return r.offer;
  };
  const confirm = (user: string, item: string, code: string, s: CommunityService = svc) => ask(user, `${item} conferma ${code}`, item, { restart: s });
  const verified = () => expect(inventoryVerify(db)).toMatchObject({ ok: true, issues: [] });
  return { db, clock, as, cs, istore, inv, svc, mkSvc, blocked, pozione, spada, fund, bal, held, reds, ask, offer, confirm, verified };
}
const kind = (r: ChatInventoryBuy | null) => (r?.kind === 'rejected' ? `rejected:${r.reason}` : (r?.kind ?? 'null'));

const snapOf = (code: string, over: Partial<OfferSnapshot> = {}): OfferSnapshot => ({ code, user: U, itemId: 'pack', name: 'Pack', cost: 1, currency: 'punti', grants: [], conditions: '[]', createdAt: 0, expiresAt: 0, ...over });

describe('M — codici e archivio delle offerte (orologio controllato)', () => {
  it('codice: 96 bit dal CSPRNG, 16 caratteri base64url, tutti diversi', () => {
    expect(OFFER_CODE_BYTES * 8).toBeGreaterThanOrEqual(96);
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const c = newOfferCode();
      expect(c).toMatch(/^[A-Za-z0-9_-]{16}$/);
      expect(Buffer.from(c, 'base64url')).toHaveLength(OFFER_CODE_BYTES);
      expect(isOfferCode(c)).toBe(true);
      seen.add(c);
    }
    expect(seen.size).toBe(2000);
    expect(isOfferCode('abcdef12')).toBe(false);
    expect(isOfferCode('AAAAAAAAAAAAAAA!')).toBe(false);
  });

  it('costanti dichiarate: 120 s, 1000 offerte, una per coppia', () => {
    expect(OFFER_TTL_MS).toBe(120_000);
    expect(OFFER_MAX).toBe(1000);
  });

  it('scadenza esatta: valida a 119 999 ms, scaduta a 120 000 ms; una scaduta ancora in memoria si riporta come tale e si rimuove', () => {
    const clock = { t: 1000 };
    const st = new OfferStore(() => clock.t);
    const o = st.add(st.draft({ user: U, itemId: 'pack', name: 'Pack', cost: 1, currency: 'punti', grants: [], conditions: '[]' }));
    expect(o.expiresAt - o.createdAt).toBe(OFFER_TTL_MS);
    clock.t = 1000 + OFFER_TTL_MS - 1;
    expect(st.lookup(o.code).state).toBe('ok');
    clock.t = 1000 + OFFER_TTL_MS;
    expect(st.lookup(o.code).state).toBe('expired');
    expect(st.size).toBe(0);
    expect(st.lookup(o.code).state).toBe('unknown');
  });

  it('una sola offerta per coppia spettatore/premio: la nuova invalida la precedente; spettatori, piattaforme e premi sono separati', () => {
    const st = new OfferStore(() => 0);
    const mk = (user: string, itemId: string) => st.add(st.draft({ user, itemId, name: itemId, cost: 1, currency: 'punti', grants: [], conditions: '[]' }));
    const a1 = mk('twitch:anna', 'pack');
    const a2 = mk('twitch:anna', 'pack');
    expect(a2.code).not.toBe(a1.code);
    expect(st.lookup(a1.code).state).toBe('unknown');
    expect(st.lookup(a2.code).state).toBe('ok');
    const others = [mk('twitch:bruno', 'pack'), mk('youtube:anna', 'pack'), mk('twitch:anna', 'altro')];
    expect(st.size).toBe(4);
    for (const o of [a2, ...others]) expect(st.lookup(o.code).state).toBe('ok');
  });

  it('tetto globale: a 1000 si tolgono le scadute, poi la più vecchia in modo deterministico; mai oltre 1000', () => {
    const clock = { t: 0 };
    let n = 0;
    const st = new OfferStore(() => clock.t, () => `c${String(n++).padStart(15, '0')}`);
    const mk = (i: number) => st.add(st.draft({ user: `twitch:u${i}`, itemId: 'pack', name: 'Pack', cost: 1, currency: 'punti', grants: [], conditions: '[]' }));
    const first: OfferSnapshot[] = [];
    for (let i = 0; i < OFFER_MAX; i++) first.push(mk(i));
    expect(st.size).toBe(OFFER_MAX);
    // nessuna scaduta: si espelle la più vecchia (la numero 0), non un'altra
    const extra = mk(5000);
    expect(st.size).toBe(OFFER_MAX);
    expect(st.lookup(first[0]!.code).state).toBe('unknown');
    expect(st.lookup(first[1]!.code).state).toBe('ok');
    expect(st.lookup(extra.code).state).toBe('ok');
    // con alcune scadute: si tolgono tutte quelle scadute e nessuna valida
    clock.t = OFFER_TTL_MS - 1;
    const fresh = mk(6000); // creata a t = 119 999: scade a 239 999
    expect(st.size).toBe(OFFER_MAX);
    clock.t = OFFER_TTL_MS + 5; // tutte le precedenti sono scadute, `fresh` e `later` no
    const later = mk(6001);
    expect(st.size).toBe(2); // le 998 scadute sono state tolte al tetto, nessuna valida
    const another = mk(6002);
    expect(st.size).toBe(3);
    clock.t = OFFER_TTL_MS + 6;
    expect(st.lookup(fresh.code).state).toBe('ok');
    expect(st.lookup(later.code).state).toBe('ok');
    expect(st.lookup(another.code).state).toBe('ok');
    expect(st.size).toBeLessThanOrEqual(OFFER_MAX);
  });

  it('un codice già in uso non sostituisce mai l\'offerta di un altro', () => {
    const st = new OfferStore(() => 0, (() => {
      const codes = ['A'.repeat(16), 'A'.repeat(16), 'B'.repeat(16)];
      return () => codes.shift() ?? newOfferCode();
    })());
    const a = st.add(st.draft({ user: 'twitch:a', itemId: 'p', name: 'p', cost: 1, currency: 'x', grants: [], conditions: '[]' }));
    const b = st.add(st.draft({ user: 'twitch:b', itemId: 'p', name: 'p', cost: 1, currency: 'x', grants: [], conditions: '[]' }));
    expect(a.code).toBe('A'.repeat(16));
    expect(b.code).not.toBe(a.code);
    expect(st.lookup(a.code).state).toBe('ok');
    expect(st.lookup(b.code).state).toBe('ok');
    void snapOf;
  });
});

describe('N — acquisto con offerta casuale: servizio, persistenza, replay', () => {
  it('offerta senza effetti: nessun addebito, riscatto, consegna o riserva; contenuto canonico e codice casuale', async () => {
    const w = await world();
    const before = [w.bal(), w.reds().length, w.held(w.pozione)];
    const o = w.offer();
    expect(o).toMatchObject({ itemId: 'pack', name: 'Pack', cost: 50, grants: [{ itemId: w.pozione, name: 'Pozione', quantity: 2 }], expiresAt: T + OFFER_TTL_MS, createdAt: T });
    expect(o.code).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect([w.bal(), w.reds().length, w.held(w.pozione)]).toEqual(before);
    w.verified();
  });

  it('conferma valida: un solo acquisto con chiave esatta `invc:<codice>`; ripetuta, esito originale senza altri effetti', async () => {
    const w = await world();
    const o = w.offer();
    const r = w.confirm(U, 'pack', o.code);
    expect(kind(r)).toBe('purchased');
    expect(w.bal()).toBe(950);
    expect(w.held(w.pozione)).toBe(2);
    expect(w.reds()).toEqual([expect.objectContaining({ idem_key: `invc:${o.code}` })]);
    expect(w.reds()[0]!.idem_key).toHaveLength(21);
    const again = w.confirm(U, 'pack', o.code);
    expect(again).toMatchObject({ kind: 'purchased', result: { duplicate: true } });
    expect(w.bal()).toBe(950);
    expect(w.held(w.pozione)).toBe(2);
    expect(w.reds()).toHaveLength(1);
    // la stessa offerta consumata non crea un'offerta nuova
    expect(w.svc.offers.size).toBe(0);
    w.verified();
  });

  it('due conferme consecutive e una mappa in memoria «stantia»: un solo addebito, riscatto e consegna (garanzia nella persistenza)', async () => {
    const w = await world();
    const o = w.offer();
    const snap = { ...w.svc.offers.lookup(o.code) } as { offer: OfferSnapshot };
    expect(kind(w.confirm(U, 'pack', o.code))).toBe('purchased');
    // la mappa torna com'era prima dell'acquisto (perdita/ripristino): la persistenza impedisce comunque il secondo acquisto
    w.svc.offers.add(snap.offer);
    const second = w.confirm(U, 'pack', o.code);
    expect(second).toMatchObject({ kind: 'purchased', result: { duplicate: true } });
    expect([w.bal(), w.held(w.pozione), w.reds().length]).toEqual([950, 2, 1]);
    // confronto diretto sul servizio senza passare dalla mappa: stessa chiave → duplicato
    expect(w.svc.buyInventoryReward({ user: U, displayName: 'anna', item: 'pack', idemKey: `invc:${o.code}` })).toMatchObject({ duplicate: true });
    expect(w.reds()).toHaveLength(1);
    w.verified();
  });

  it('codice sconosciuto, di un altro spettatore, di un\'altra piattaforma o di un altro premio: rifiutato senza effetti né dati', async () => {
    const w = await world();
    w.fund('twitch:bruno');
    w.fund('youtube:anna');
    const o = w.offer();
    const before = [w.bal(), w.bal('twitch:bruno'), w.bal('youtube:anna'), w.reds().length];
    expect(kind(w.confirm(U, 'pack', 'A'.repeat(16)))).toBe('rejected:invalid');
    expect(kind(w.confirm('twitch:bruno', 'pack', o.code))).toBe('rejected:invalid');
    expect(kind(w.confirm('youtube:anna', 'pack', o.code))).toBe('rejected:invalid');
    expect(kind(w.confirm(U, 'altro', o.code))).toBe('rejected:invalid');
    expect([w.bal(), w.bal('twitch:bruno'), w.bal('youtube:anna'), w.reds().length]).toEqual(before);
    // l'offerta dell'utente è ancora valida
    expect(kind(w.confirm(U, 'pack', o.code))).toBe('purchased');
    // dopo l'acquisto: un altro spettatore con lo stesso codice non vede dati storici
    expect(kind(w.confirm('twitch:bruno', 'pack', o.code))).toBe('rejected:invalid');
    expect(w.bal('twitch:bruno')).toBe(1000);
    w.verified();
  });

  it('nuova offerta per la stessa coppia: il codice precedente non vale più', async () => {
    const w = await world();
    const a = w.offer();
    const b = w.offer();
    expect(b.code).not.toBe(a.code);
    expect(kind(w.confirm(U, 'pack', a.code))).toBe('rejected:invalid');
    expect(w.bal()).toBe(1000);
    expect(kind(w.confirm(U, 'pack', b.code))).toBe('purchased');
    w.verified();
  });

  it('scadenza: a 119 999 ms si acquista, a 120 000 ms «scaduta» senza effetti; poi codice sconosciuto', async () => {
    const w = await world();
    const a = w.offer();
    const b = w.offer(U, 'altro');
    w.clock.t = T + OFFER_TTL_MS - 1;
    expect(kind(w.confirm(U, 'pack', a.code))).toBe('purchased');
    w.clock.t = T + OFFER_TTL_MS;
    const before = [w.bal(), w.reds().length];
    expect(kind(w.confirm(U, 'altro', b.code))).toBe('rejected:expired');
    expect([w.bal(), w.reds().length]).toEqual(before);
    expect(kind(w.confirm(U, 'altro', b.code))).toBe('rejected:invalid');
    w.verified();
  });

  it('replay dopo la scadenza, la modifica e la disattivazione del premio: sempre l\'esito originale; mai un secondo acquisto', async () => {
    const w = await world();
    const o = w.offer();
    const first = w.confirm(U, 'pack', o.code);
    expect(kind(first)).toBe('purchased');
    const original = first?.kind === 'purchased' ? first.result.redemption : null;
    w.clock.t = T + OFFER_TTL_MS * 10;
    const expired = w.confirm(U, 'pack', o.code);
    expect(expired).toMatchObject({ kind: 'purchased', result: { duplicate: true, redemption: { id: original!.id, cost: 50 } } });
    w.svc.saveShopItem(shopItem('pack', [{ itemId: w.spada, quantity: 3 }], { name: 'Pack', cost: 999 }));
    const changed = w.confirm(U, 'pack', o.code);
    expect(changed).toMatchObject({ kind: 'purchased', result: { duplicate: true, redemption: { id: original!.id, cost: 50 } } });
    w.svc.saveShopItem(shopItem('pack', [{ itemId: w.spada, quantity: 3 }], { name: 'Pack', cost: 999, enabled: false }));
    expect(w.confirm(U, 'pack', o.code)).toMatchObject({ kind: 'purchased', result: { duplicate: true } });
    expect([w.bal(), w.held(w.pozione), w.held(w.spada), w.reds().length]).toEqual([950, 2, 0, 1]);
    w.verified();
  });

  it('riavvio: l\'offerta pendente si perde (nessun effetto), l\'acquisto completato si recupera con lo stesso codice', async () => {
    const w = await world();
    const pending = w.offer();
    const done = w.offer(U, 'altro');
    expect(kind(w.confirm(U, 'altro', done.code))).toBe('purchased');
    const restarted = w.mkSvc();
    expect(restarted.offers.size).toBe(0);
    const before = [w.bal(), w.reds().length];
    expect(kind(w.confirm(U, 'pack', pending.code, restarted))).toBe('rejected:invalid');
    expect([w.bal(), w.reds().length]).toEqual(before);
    expect(w.confirm(U, 'altro', done.code, restarted)).toMatchObject({ kind: 'purchased', result: { duplicate: true } });
    expect([w.bal(), w.reds().length]).toEqual(before);
    // una nuova offerta dopo il riavvio funziona e compra una sola volta
    const o2 = w.offer(U, 'pack', restarted);
    expect(kind(w.confirm(U, 'pack', o2.code, restarted))).toBe('purchased');
    expect(kind(w.confirm(U, 'pack', o2.code, restarted))).toBe('purchased');
    expect(w.reds()).toHaveLength(2);
    w.verified();
  });

  it('la chiave persistente è esatta: un riscatto con chiave che inizia allo stesso modo non vale come conferma', async () => {
    const w = await world();
    const o = w.offer();
    w.svc.buyInventoryReward({ user: U, displayName: 'anna', item: 'altro', idemKey: `invc:${o.code}x` });
    expect(w.reds()).toHaveLength(1);
    expect(kind(w.confirm(U, 'pack', o.code))).toBe('purchased');
    expect(w.reds()).toHaveLength(2);
    expect(w.held(w.pozione)).toBe(2);
    w.verified();
  });

  it('identità e blocco prima del replay: un utente bloccato non riceve dati storici né acquista', async () => {
    const w = await world();
    const o = w.offer();
    expect(kind(w.confirm(U, 'pack', o.code))).toBe('purchased');
    w.blocked.add('twitch:anna');
    expect(() => w.confirm(U, 'pack', o.code)).toThrow(CommunityError);
    expect(() => w.offer()).toThrow(/bloccato/);
    w.blocked.delete('twitch:anna');
    expect(kind(w.confirm(U, 'pack', o.code))).toBe('purchased');
    w.verified();
  });

  it('condizioni cambiate (prezzo, oggetti, quantità): nessun addebito, l\'offerta si invalida e se ne presenta una nuova', async () => {
    for (const change of [{ cost: 60 }, { grants: 'qty' }, { grants: 'item' }, { minLevel: 1 }] as const) {
      const w = await world();
      const o = w.offer();
      const base = { name: 'Pack', cost: 50 } as Partial<ShopItem>;
      const grants = 'grants' in change ? (change.grants === 'qty' ? [{ itemId: w.pozione, quantity: 3 }] : [{ itemId: w.spada, quantity: 2 }]) : [{ itemId: w.pozione, quantity: 2 }];
      w.svc.saveShopItem(shopItem('pack', grants, { ...base, ...('cost' in change ? { cost: change.cost } : {}), ...('minLevel' in change ? { minLevel: change.minLevel } : {}) }));
      const before = [w.bal(), w.reds().length, w.held(w.pozione), w.held(w.spada)];
      const r = w.confirm(U, 'pack', o.code);
      expect(r).toMatchObject({ kind: 'offer', changed: true });
      expect([w.bal(), w.reds().length, w.held(w.pozione), w.held(w.spada)]).toEqual(before);
      const fresh = r?.kind === 'offer' ? r.offer : null;
      expect(fresh!.code).not.toBe(o.code);
      expect(kind(w.confirm(U, 'pack', o.code))).toBe('rejected:invalid');
      if (!('minLevel' in change)) expect(kind(w.confirm(U, 'pack', fresh!.code))).toBe('purchased');
      w.verified();
    }
  });

  it('premio disattivato tra offerta e conferma: «non più disponibile», nessun effetto', async () => {
    const w = await world();
    const o = w.offer();
    w.svc.saveShopItem(shopItem('pack', [{ itemId: w.pozione, quantity: 2 }], { name: 'Pack', cost: 50, enabled: false }));
    const before = [w.bal(), w.reds().length];
    expect(kind(w.confirm(U, 'pack', o.code))).toBe('rejected:unavailable');
    expect([w.bal(), w.reds().length]).toEqual(before);
    w.verified();
  });

  it('errore di dominio (punti insufficienti) non consuma l\'offerta: dopo i fondi la stessa conferma acquista una volta', async () => {
    const w = await world();
    w.fund('twitch:povero', 10);
    const o = w.offer('twitch:povero');
    expect(() => w.confirm('twitch:povero', 'pack', o.code)).toThrow(/Punti insufficienti/);
    expect(w.reds()).toHaveLength(0);
    w.fund('twitch:povero', 100);
    expect(kind(w.confirm('twitch:povero', 'pack', o.code))).toBe('purchased');
    expect(w.reds()).toHaveLength(1);
    w.verified();
  });

  it('busy: nessun effetto parziale, nessun nuovo tentativo automatico, l\'offerta resta valida fino alla scadenza; poi un solo acquisto', async () => {
    const w = await world();
    const o = w.offer();
    const real = w.inv.purchase.bind(w.inv);
    let calls = 0;
    (w.inv as unknown as { purchase: unknown }).purchase = () => {
      calls++;
      return { ok: false, error: 'busy' };
    };
    const before = [w.bal(), w.reds().length, w.held(w.pozione)];
    expect(() => w.confirm(U, 'pack', o.code)).toThrow(/occupato/);
    expect(calls).toBe(1);
    expect([w.bal(), w.reds().length, w.held(w.pozione)]).toEqual(before);
    expect(w.svc.offers.lookup(o.code).state).toBe('ok');
    (w.inv as unknown as { purchase: unknown }).purchase = real;
    expect(kind(w.confirm(U, 'pack', o.code))).toBe('purchased');
    expect([w.bal(), w.reds().length, w.held(w.pozione)]).toEqual([950, 1, 2]);
    // busy + condizioni cambiate nel frattempo: serve una nuova offerta
    const w2 = await world();
    const o2 = w2.offer();
    (w2.inv as unknown as { purchase: unknown }).purchase = () => ({ ok: false, error: 'busy' });
    expect(() => w2.confirm(U, 'pack', o2.code)).toThrow(/occupato/);
    w2.svc.saveShopItem(shopItem('pack', [{ itemId: w2.pozione, quantity: 2 }], { name: 'Pack', cost: 70 }));
    expect(w2.confirm(U, 'pack', o2.code)).toMatchObject({ kind: 'offer', changed: true });
    w.verified();
    w2.verified();
  });

  it('offerta troppo lunga per la chat: errore controllato, nessuna offerta registrata, nessuna conferma possibile', async () => {
    const w = await world();
    expect(() => w.ask(U, 'pack', 'pack', { present: () => false })).toThrow(/troppo lunga/);
    expect(w.svc.offers.size).toBe(0);
    expect([w.bal(), w.reds().length]).toEqual([1000, 0]);
  });

  it('il premio scritto nella conferma deve essere quello configurato', async () => {
    const w = await world();
    const o = w.offer();
    const r = w.ask(U, `altro conferma ${o.code}`, 'pack');
    expect(kind(r)).toBe('rejected:invalid');
    expect(w.bal()).toBe(1000);
  });

  it('il numero di acquisti precedenti non influisce sul codice (codici diversi per la stessa offerta)', async () => {
    const w = await world();
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) codes.add(w.offer().code);
    expect(codes.size).toBe(20);
    expect(w.svc.offers.size).toBe(1);
  });
});
