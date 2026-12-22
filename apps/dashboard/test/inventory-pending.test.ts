import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryAdjustRequest, InventoryAdjustResponse } from '@streamforge/shared';
import { validRequest } from '../src/lib/inventory-pending.ts';

// Step 4.5.8a (proposta D-76) — recupero delle rettifiche dall'esito incerto. Logica pura con uno storage finto:
// il «ricaricamento» è un nuovo caricamento dei moduli (memoria vuota) sullo stesso sessionStorage.

class FakeStorage {
  map = new Map<string, string>();
  failWrites = false;
  get length() {
    return this.map.size;
  }
  key = (n: number) => [...this.map.keys()][n] ?? null;
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => {
    if (this.failWrites) throw new Error('QuotaExceededError');
    this.map.set(k, v);
  };
  removeItem = (k: string) => void this.map.delete(k);
}
let store: FakeStorage;
const load = async () => {
  vi.resetModules();
  // Stessa istanza dei moduli per errori e controller, come in una pagina appena caricata.
  const { ApiError } = await import('../src/lib/api-error.ts');
  const m = await import('../src/lib/inventory-adjust.ts');
  return { ...m, err: (status: number, code: string) => () => Promise.reject(new ApiError(status, code, code)) };
};
type Lib = Awaited<ReturnType<typeof load>>;

const OP = 'admin-1';
const USER = 'twitch:anna';
const lost = () => Promise.reject(new TypeError('Failed to fetch'));
const reply = (r: InventoryAdjustRequest, duplicate = false): InventoryAdjustResponse => ({ ok: true, duplicate, result: { opId: 'op', op: r.op, user: USER, itemId: r.item, itemName: 'P', quantity: r.quantity, lots: [], balance: r.quantity, createdAt: 1 } });
const saved = () => [...store.map.values()].map((v) => JSON.parse(v) as Record<string, unknown> & { state: string; request: InventoryAdjustRequest });
function prepared(lib: Lib, user = USER, operator = OP) {
  const c = lib.adjustController(operator, user);
  const off = lib.attachAdjust(operator, user, c);
  c.edit({ op: 'grant', itemId: 'i1', quantity: '4', reason: 'premio torneo', ref: 'rif-9', customExpiry: true, expiresAt: '2090-01-02T03:04' });
  c.prepare(Date.now());
  return { c, off };
}

beforeEach(() => {
  store = new FakeStorage();
  vi.stubGlobal('sessionStorage', store);
  vi.stubGlobal('location', { origin: 'http://lan:3000' });
});
afterEach(() => vi.unstubAllGlobals());

describe('conservazione', () => {
  it('prima della conferma non si conserva nulla; la richiesta è già conservata quando parte l’invio', async () => {
    const { c } = prepared(await load());
    expect(store.map.size).toBe(0);
    let during: unknown;
    await c.send((r) => {
      during = saved();
      return Promise.resolve(reply(r));
    });
    expect(during).toMatchObject([{ operator: OP, user: USER, origin: 'http://lan:3000', state: 'uncertain', request: c.get().request! }]);
    expect(store.map.size).toBe(0); // eliminata dopo il successo
  });
  it('si conservano solo i dati necessari: nessun token, cookie o altro campo; mai localStorage', async () => {
    const local = new FakeStorage();
    vi.stubGlobal('localStorage', local);
    const { c } = prepared(await load());
    await c.send(lost);
    expect(Object.keys(saved()[0]!).sort()).toEqual(['operator', 'origin', 'request', 'savedAt', 'state', 'user', 'v']);
    expect(Object.keys(saved()[0]!.request).sort()).toEqual(['expiresAt', 'item', 'op', 'quantity', 'reason', 'ref', 'requestId']);
    expect(local.map.size).toBe(0);
  });
  it('storage non disponibile o pieno: il primo clic avvisa senza inviare, il secondo invia', async () => {
    for (const break_ of [() => (store.failWrites = true), () => vi.stubGlobal('sessionStorage', undefined)]) {
      break_();
      const { c } = prepared(await load());
      const post = vi.fn(lost);
      await c.send(post);
      expect(post).not.toHaveBeenCalled();
      expect(c.get()).toMatchObject({ phase: 'confirm', unsaved: true });
      await c.send(post);
      expect(post).toHaveBeenCalledTimes(1);
      expect(c.get()).toMatchObject({ phase: 'uncertain', unsaved: true }); // in memoria resta recuperabile
    }
  });
  it('un accesso allo storage che lancia (vietato dal browser) non blocca la pagina', async () => {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => { throw new Error('SecurityError'); } });
    const lib = await load();
    expect(lib.adjustController(OP, USER).get().phase).toBe('edit');
    expect(lib.keepOnlyOperator(null)).toBe(0);
  });
});

describe('ricaricamento', () => {
  it('risposta persa: dopo il ricaricamento la stessa richiesta, congelata, senza alcun invio automatico', async () => {
    const { c } = prepared(await load());
    await c.send(lost);
    const original = structuredClone(c.get().request!);

    const lib = await load();
    expect(lib.unsettledUsers(OP)).toEqual([USER]);
    const r = lib.adjustController(OP, USER);
    lib.attachAdjust(OP, USER, r);
    expect(r).not.toBe(c);
    expect(r.get()).toMatchObject({ phase: 'uncertain', uncertain: true, request: original, restoredAt: expect.any(Number) });
    r.edit({ quantity: '9', reason: 'altro' });
    r.back();
    r.prepare(Date.now());
    expect(r.get()).toMatchObject({ phase: 'uncertain', request: original });
    await new Promise((f) => setTimeout(f, 20));

    const post = vi.fn((b: InventoryAdjustRequest) => Promise.resolve(reply(b, true)));
    expect(post).not.toHaveBeenCalled();
    await r.send(post);
    expect(post.mock.calls).toEqual([[original]]);
    expect(r.get()).toMatchObject({ phase: 'done', response: { duplicate: true } });
    expect(store.map.size).toBe(0);
    expect(lib.unsettledUsers(OP)).toEqual([]);
  });
  it('ricaricamento durante l’invio: recuperata come incerta', async () => {
    const { c } = prepared(await load());
    void c.send(() => new Promise(() => {}));
    expect(c.get().phase).toBe('sending');
    expect((await load()).adjustController(OP, USER).get().phase).toBe('uncertain');
  });
  it('busy: nessun effetto; si conserva come tale e dopo il ricaricamento si riprova con lo stesso requestId', async () => {
    const a = await load();
    const { c } = prepared(a);
    await c.send(a.err(503, 'busy'));
    const id = c.get().request!.requestId;
    const r = (await load()).adjustController(OP, USER);
    expect(r.get()).toMatchObject({ phase: 'retry', uncertain: false, request: { requestId: id } });
    r.back();
    expect(r.get()).toMatchObject({ phase: 'edit', draft: { quantity: '4', reason: 'premio torneo', ref: 'rif-9', customExpiry: true, expiresAt: '2090-01-02T03:04' } });
    expect(store.map.size).toBe(0);
    r.prepare(Date.now());
    expect(r.get().request!.requestId).toBe(id); // contenuto identico = stessa intenzione
  });
  it('busy dopo un esito incerto: resta conservata come incerta', async () => {
    const a = await load();
    const { c } = prepared(a);
    await c.send(lost);
    await c.send(a.err(503, 'busy'));
    expect(saved()[0]!.state).toBe('uncertain');
  });
  it('esiti definitivi (conflitto, saldo insufficiente, oggetto archiviato): eliminata dallo storage', async () => {
    for (const code of ['conflict', 'insufficient', 'item_archived']) {
      const a = await load();
      const { c } = prepared(a);
      await c.send(lost);
      expect(store.map.size).toBe(1);
      await c.send(a.err(409, code));
      expect(store.map.size, code).toBe(0);
      expect(c.get()).toMatchObject({ phase: code === 'conflict' ? 'conflict' : 'edit', uncertain: false });
    }
  });
  it('un rifiuto che non chiarisce (utente bloccato) la lascia conservata', async () => {
    const a = await load();
    const { c } = prepared(a);
    await c.send(lost);
    await c.send(a.err(403, 'blocked'));
    expect(saved()[0]!.state).toBe('uncertain');
  });
  it('abbandono esplicito: eliminata, e la conferma successiva è un’altra operazione', async () => {
    const { c } = prepared(await load());
    await c.send(lost);
    const id = c.get().request!.requestId;
    const r = (await load()).adjustController(OP, USER);
    r.abandon();
    expect(store.map.size).toBe(0);
    expect(r.get()).toMatchObject({ phase: 'edit', draft: { reason: 'premio torneo' } });
    r.prepare(Date.now());
    expect(r.get().request!.requestId).not.toBe(id);
  });
});

describe('isolamento', () => {
  it('altro amministratore: non la vede; quando entra lui viene eliminata', async () => {
    const { c } = prepared(await load());
    await c.send(lost);
    const lib = await load();
    expect(lib.unsettledUsers('admin-2')).toEqual([]);
    expect(lib.adjustController('admin-2', USER).get()).toMatchObject({ phase: 'edit', request: null });
    expect(lib.keepOnlyOperator('admin-2')).toBe(1);
    expect(store.map.size).toBe(0);
  });
  it('stesso amministratore dopo il ricaricamento: resta', async () => {
    const { c } = prepared(await load());
    await c.send(lost);
    const lib = await load();
    expect(lib.keepOnlyOperator(OP)).toBe(0);
    expect(lib.unsettledUsers(OP)).toEqual([USER]);
  });
  it('logout: eliminata da memoria e storage; una risposta che arriva dopo non la fa ricomparire', async () => {
    const lib = await load();
    const { c } = prepared(lib);
    let fail!: (e: unknown) => void;
    const p = c.send(() => new Promise((_, no) => (fail = no)));
    expect(lib.keepOnlyOperator(null)).toBe(1);
    fail(new TypeError('Failed to fetch'));
    await p;
    expect(store.map.size).toBe(0);
    expect(c.get()).toMatchObject({ phase: 'edit', request: null, draft: { reason: '' } });
    expect(lib.adjustController(OP, USER)).not.toBe(c);
    expect(lib.unsettledUsers(OP)).toEqual([]);
  });
  it('profili e piattaforme separati', async () => {
    const lib = await load();
    await prepared(lib).c.send(lost);
    await prepared(lib, 'kick:anna').c.send(lost);
    const again = await load();
    expect(again.unsettledUsers(OP)).toEqual(['kick:anna', 'twitch:anna']);
    expect(again.adjustController(OP, 'youtube:anna').get().phase).toBe('edit');
  });
});

describe('dati conservati non validi', () => {
  it('JSON rotto, versione, origine, chiave, stato o parametri estranei: scartati ed eliminati', async () => {
    const { c } = prepared(await load());
    await c.send(lost);
    const [key, raw] = [...store.map.entries()][0]!;
    const good = JSON.parse(raw) as Record<string, unknown> & { request: Record<string, unknown> };
    const bad: string[] = [
      '{',
      'null',
      JSON.stringify({ ...good, v: 2 }),
      JSON.stringify({ ...good, origin: 'http://altro:3000' }),
      JSON.stringify({ ...good, operator: 'admin-2' }),
      JSON.stringify({ ...good, user: 'kick:anna' }),
      JSON.stringify({ ...good, state: 'done' }),
      JSON.stringify({ ...good, savedAt: 'ieri' }),
      JSON.stringify({ ...good, request: { ...good.request, quantity: 10_001 } }),
      JSON.stringify({ ...good, request: { ...good.request, requestId: 'x' } }),
      JSON.stringify({ ...good, request: { ...good.request, actor: 'altro' } }),
    ];
    for (const v of bad) {
      store.map.set(key, v);
      const lib = await load();
      expect(lib.unsettledUsers(OP), v).toEqual([]);
      expect(lib.adjustController(OP, USER).get(), v).toMatchObject({ phase: 'edit', request: null });
      expect(store.map.size, v).toBe(0);
    }
  });
  it('campi ammessi per operazione', () => {
    const r = { op: 'consume', item: 'i', quantity: 1, reason: 'uso', requestId: 'abcdefgh' };
    expect(validRequest(r)).toBe(true);
    expect(validRequest({ ...r, ref: 'x' })).toBe(false);
    expect(validRequest({ ...r, op: 'revoke', ref: 'x' })).toBe(true);
    expect(validRequest({ ...r, op: 'revoke', expiresAt: 5 })).toBe(false);
  });
});
