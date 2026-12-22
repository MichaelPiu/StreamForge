import { describe, expect, it, vi } from 'vitest';
import { INVENTORY_LIMITS, SUBACTION_CATALOG, TRIGGER_CATALOG, type InventoryAdjustRequest, type InventoryAdjustResponse, type InventoryItem } from '@streamforge/shared';
import { ApiError } from '../src/lib/api.ts';
import {
  EMPTY_ITEM,
  EMPTY_MOVE_FILTERS,
  draftFromItem,
  filterCatalog,
  grantViews,
  grantsFromDraft,
  graphemeCount,
  inventoryError,
  isDeliveredInventory,
  itemRequest,
  itemStatus,
  moveUserError,
  movesUrl,
  nextMovesCursor,
  parseWhole,
  profileInventoryUrl,
  profileLotsUrl,
  sameNameItem,
  selectableItems,
  ttlText,
} from '../src/lib/inventory.ts';
import { AdjustController, EMPTY_ADJUST, adjustController, adjustParams, attachAdjust } from '../src/lib/inventory-adjust.ts';

// Step 4.5.8 — inventario nella dashboard: logica pura e macchina a stati delle rettifiche (nessun DOM).

const item = (o: Partial<InventoryItem> = {}): InventoryItem => ({ id: 'i1', name: 'Pozione', description: '', icon: '🧪', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, archivedAt: null, ...o });
const NOW = Date.UTC(2026, 11, 22, 12);

describe('catalogo e modulo', () => {
  const items = [item(), item({ id: 'i2', name: 'Spada', enabled: false }), item({ id: 'i3', name: 'Scudo antico', archivedAt: 5 })];

  it('stati, ricerca (NFKC, maiuscole) e filtro; un archiviato resta archiviato anche se enabled', () => {
    expect(items.map(itemStatus)).toEqual(['active', 'disabled', 'archived']);
    expect(filterCatalog(items, '  SCUDO  Antico ', '').map((i) => i.id)).toEqual(['i3']);
    expect(filterCatalog(items, '', 'disabled').map((i) => i.id)).toEqual(['i2']);
    expect(filterCatalog(items, 'pozione', 'archived')).toEqual([]);
  });

  it('lunghezze in grafemi: emoji composte e accenti combinati contano uno', () => {
    expect(graphemeCount('👨‍👩‍👧')).toBe(1);
    expect(graphemeCount('e\u0301')).toBe(1);
    expect(graphemeCount('   ')).toBe(0);
    expect(itemRequest({ ...EMPTY_ITEM, name: '👨‍👩‍👧'.repeat(60) })).toHaveProperty('request');
    expect(itemRequest({ ...EMPTY_ITEM, name: 'a'.repeat(61), description: 'b'.repeat(301), icon: 'c'.repeat(9) })).toMatchObject({ errors: { name: expect.any(String), description: expect.any(String), icon: expect.any(String) } });
  });

  it('richiesta con i soli campi del contratto; permanente = null; 0 = nessun limite proprio', () => {
    const r = itemRequest({ ...EMPTY_ITEM, name: 'Chiave' });
    expect(r).toEqual({ request: { name: 'Chiave', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null } });
    expect(itemRequest({ ...EMPTY_ITEM, name: 'Chiave', expires: true, ttl: '2', ttlUnit: 'h' })).toMatchObject({ request: { ttlSec: 7200 } });
  });

  it('numeri scritti male sono errori del campo, mai corretti in silenzio', () => {
    for (const bad of ['', '-1', '1.5', '1e3', String(INVENTORY_LIMITS.maxBalance + 1), 'x']) expect(itemRequest({ ...EMPTY_ITEM, name: 'A', maxPerUser: bad }), bad).toHaveProperty('errors.maxPerUser');
    expect(itemRequest({ ...EMPTY_ITEM, name: 'A', expires: true, ttl: '0' })).toHaveProperty('errors.ttl');
    expect(itemRequest({ ...EMPTY_ITEM, name: ' ' })).toHaveProperty('errors.name');
    expect(parseWhole(' 12 ', 1, 20)).toBe(12);
  });

  it('modifica: andata e ritorno senza cambiare i valori, qualunque sia il TTL', () => {
    for (const ttlSec of [null, 1, 90, 3600, 86_400 * 3, 86_401]) {
      const i = item({ ttlSec, maxPerUser: 7, transferable: true });
      expect(itemRequest(draftFromItem(i))).toEqual({ request: { name: i.name, description: i.description, icon: i.icon, enabled: true, transferable: true, maxPerUser: 7, ttlSec } });
    }
    expect([null, 86_400, 7200].map(ttlText)).toEqual(['permanente', 'scade dopo 1 giorno', 'scade dopo 2 ore']);
  });
});

it('creazione incerta: un oggetto omonimo si trova con le regole del server, senza conclusioni sull’esito', () => {
  expect(sameNameItem([item()], ' POZIONE ')?.id).toBe('i1');
  expect(sameNameItem([item()], 'Pozione rossa')).toBeUndefined();
});

describe('errori', () => {
  it('ogni codice del contratto ha un messaggio; invalid_input e not_found usano quello del server', () => {
    for (const code of ['unauthenticated', 'forbidden', 'blocked', 'item_disabled', 'item_archived', 'item_referenced', 'name_taken', 'catalog_full', 'insufficient', 'inventory_limit', 'conflict', 'busy']) {
      expect(inventoryError(new ApiError(409, code, 'testo del server')), code).toMatchObject({ code, message: expect.not.stringContaining('testo del server') });
    }
    expect(inventoryError(new ApiError(400, 'invalid_input', 'Campo X'))).toEqual({ code: 'invalid_input', message: 'Campo X', uncertain: false });
    expect(inventoryError(new ApiError(503, 'busy', '')).uncertain).toBe(false);
  });
  it('rete ed errori interni: esito incerto, senza dettagli tecnici', () => {
    for (const e of [new TypeError('fetch failed at x.ts:1'), new SyntaxError('Unexpected token <'), new ApiError(500, 'internal', 'Error: at foo (x.ts:1)')]) {
      expect(inventoryError(e).message).toContain('incerto');
      expect(inventoryError(e).uncertain).toBe(true);
      expect(inventoryError(e).message).not.toMatch(/x\.ts|token/);
    }
  });
});

describe('identità, paginazione e cronologia', () => {
  it('l’URL del profilo contiene l’identità completa: stesso login su piattaforme diverse = URL diversi', () => {
    expect(profileInventoryUrl('twitch:anna')).toContain('/profiles/twitch%3Aanna/inventory');
    expect(profileInventoryUrl('kick:anna')).not.toBe(profileInventoryUrl('twitch:anna'));
    expect(profileInventoryUrl('twitch:anna', 'a&b=1')).toContain('after=a%26b%3D1');
  });
  it('lotti: URL con identità completa, oggetto e cursore', () => {
    expect(profileLotsUrl('kick:anna', 'i1')).toBe('/api/v1/community/profiles/kick%3Aanna/inventory/i1/lots?limit=50');
    expect(profileLotsUrl('kick:anna', 'i1', 900)).toMatch(/&after=900$/);
  });
  it('filtri combinabili; il solo login è rifiutato', () => {
    expect(movesUrl(EMPTY_MOVE_FILTERS)).toBe('/api/v1/community/inventory/moves?limit=50');
    expect(movesUrl({ user: ' Twitch:Anna ', itemId: 'i1', kind: 'use' }, 9)).toBe('/api/v1/community/inventory/moves?limit=50&user=twitch%3Aanna&itemId=i1&kind=use&before=9');
    expect(moveUserError('anna')).toBeTruthy();
    expect(moveUserError('')).toBeNull();
    expect(moveUserError('twitch:anna')).toBeNull();
  });
  it('una pagina vuota con cursore non è la fine', () => {
    expect(nextMovesCursor({ nextBefore: 41 })).toBe(41);
    expect(nextMovesCursor({ nextBefore: null })).toBeUndefined();
  });
});

describe('premi dello Shop', () => {
  const cat = [item(), item({ id: 'i2', name: 'Spada', enabled: false }), item({ id: 'i3', name: 'Scudo', archivedAt: 5 }), item({ id: 'i4', name: 'Gemma', maxPerUser: 3 })];
  it('si aggiungono solo oggetti attivi non già presenti', () => {
    expect(selectableItems(cat, []).map((i) => i.id)).toEqual(['i1', 'i4']);
    expect(selectableItems(cat, [{ itemId: 'i1' }]).map((i) => i.id)).toEqual(['i4']);
  });
  it('un premio con oggetti non attivi si mostra intero e si può salvare solo da disattivato', () => {
    expect(grantViews([{ itemId: 'i2', quantity: 2 }, { itemId: 'i3', quantity: 1 }, { itemId: 'zz', quantity: 1 }], cat).map((g) => [g.name, g.status])).toEqual([['Spada', 'disabled'], ['Scudo', 'archived'], ['zz', 'missing']]);
    expect(grantViews([{ itemId: 'i2', quantity: 2 }], undefined)[0]!.status).toBe('unknown');
    const rows = [{ itemId: 'i2', quantity: '2' }];
    expect(grantsFromDraft(rows, cat, true)).toHaveProperty('error');
    expect(grantsFromDraft(rows, cat, false)).toEqual({ grants: [{ itemId: 'i2', quantity: 2 }] });
  });
  it('da 1 a 5 oggetti diversi, quantità intere entro i limiti', () => {
    const many = Array.from({ length: 6 }, (_, n) => item({ id: `m${n}` }));
    const rows = many.map((i) => ({ itemId: i.id, quantity: '1' }));
    expect(grantsFromDraft(rows.slice(0, 5), many, true)).toHaveProperty('grants');
    expect(grantsFromDraft(rows, many, true)).toHaveProperty('error');
    expect(grantsFromDraft([], many, true)).toHaveProperty('error');
    expect(grantsFromDraft([rows[0]!, rows[0]!], many, true)).toHaveProperty('error');
    for (const q of ['0', '1.5', '10001', '']) expect(grantsFromDraft([{ itemId: 'i1', quantity: q }], cat, true), q).toHaveProperty('error');
    expect(grantsFromDraft([{ itemId: 'i4', quantity: '4' }], cat, true)).toHaveProperty('error');
  });
  it('riscatto consegnato riconosciuto dai suoi dati; i riscatti tradizionali restano rimborsabili', () => {
    expect(isDeliveredInventory({ status: 'fulfilled', actor: 'system', note: 'Oggetti consegnati' })).toBe(true);
    for (const r of [{ status: 'fulfilled', actor: 'system', note: 'Azione avviata' }, { status: 'fulfilled', actor: 'mod', note: '' }, { status: 'pending', actor: null, note: '' }] as const) expect(isDeliveredInventory(r)).toBe(false);
  });
});

describe('rettifiche: parametri', () => {
  const base = { ...EMPTY_ADJUST, itemId: 'i1', reason: 'regalo' };
  it('solo i campi ammessi per l’operazione', () => {
    const d = { ...base, customExpiry: true, expiresAt: '2030-01-01T10:00', ref: ' r1 ' };
    expect(adjustParams(d, NOW)).toEqual({ params: { op: 'grant', item: 'i1', quantity: 1, reason: 'regalo', expiresAt: new Date(2030, 0, 1, 10).getTime(), ref: 'r1' } });
    expect(adjustParams({ ...d, op: 'consume' }, NOW)).toEqual({ params: { op: 'consume', item: 'i1', quantity: 1, reason: 'regalo' } });
    expect(adjustParams({ ...d, op: 'revoke' }, NOW)).toEqual({ params: { op: 'revoke', item: 'i1', quantity: 1, reason: 'regalo', ref: 'r1' } });
  });
  it('limiti per operazione, motivo obbligatorio, scadenza futura', () => {
    expect(adjustParams({ ...base, quantity: '10001' }, NOW)).toHaveProperty('errors.quantity');
    expect(adjustParams({ ...base, op: 'revoke', quantity: '10001' }, NOW)).toHaveProperty('params');
    expect(adjustParams({ ...base, reason: ' a ' }, NOW)).toHaveProperty('errors.reason');
    expect(adjustParams({ ...base, itemId: '' }, NOW)).toHaveProperty('errors.itemId');
    expect(adjustParams({ ...base, customExpiry: true, expiresAt: '2020-01-01T10:00' }, NOW)).toHaveProperty('errors.expiresAt');
    expect(adjustParams({ ...base, customExpiry: true }, NOW)).toHaveProperty('errors.expiresAt');
  });
});

describe('rettifiche: intenzione e requestId', () => {
  const reply = (r: InventoryAdjustRequest, duplicate = false): InventoryAdjustResponse => ({ ok: true, duplicate, result: { opId: 'op', op: r.op, user: 'twitch:a', itemId: r.item, itemName: 'P', quantity: r.quantity, lots: [], balance: r.quantity, createdAt: 1 } });
  const ready = () => {
    let n = 0;
    const c = new AdjustController(() => `rid-${++n}-xxxx`);
    c.edit({ itemId: 'i1', reason: 'regalo' });
    c.prepare(NOW);
    return c;
  };
  const err = (status: number, code: string) => () => Promise.reject(new ApiError(status, code, code));
  const lost = () => Promise.reject(new TypeError('Failed to fetch'));

  it('nessun invio senza conferma; l’identificativo predefinito viene da getRandomValues e rispetta il formato', () => {
    const uuid = vi.spyOn(crypto, 'randomUUID');
    const c = new AdjustController();
    c.edit({ itemId: 'i1', reason: 'regalo' });
    expect(c.get().request).toBeNull();
    c.prepare(NOW);
    expect(c.get().phase).toBe('confirm');
    expect(c.get().request!.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(uuid).not.toHaveBeenCalled();
    uuid.mockRestore();
  });

  it('doppio clic: una sola richiesta', async () => {
    const c = ready();
    let done!: (r: InventoryAdjustResponse) => void;
    const post = vi.fn((_: InventoryAdjustRequest) => new Promise<InventoryAdjustResponse>((r) => (done = r)));
    const a = c.send(post);
    const b = c.send(post);
    c.edit({ quantity: '9' });
    c.back();
    c.prepare(NOW);
    expect(c.get().phase).toBe('sending');
    done(reply(c.get().request!));
    await Promise.all([a, b]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(c.get()).toMatchObject({ phase: 'done', response: { duplicate: false } });
  });

  it('esito incerto: parametri congelati, stesso requestId al nuovo tentativo, duplicato = esito positivo', async () => {
    const c = ready();
    const sent: InventoryAdjustRequest[] = [];
    await c.send((r) => (sent.push(r), lost()));
    expect(c.get()).toMatchObject({ phase: 'uncertain', uncertain: true });
    expect(sent).toHaveLength(1); // nessun nuovo tentativo automatico
    c.edit({ quantity: '9' });
    c.back();
    expect(c.get().phase).toBe('uncertain');
    expect(c.get().draft.quantity).toBe('1');
    await c.send((r) => (sent.push(r), Promise.resolve(reply(r, true))));
    expect(sent[1]).toBe(sent[0]);
    expect(c.get()).toMatchObject({ phase: 'done', uncertain: false, response: { duplicate: true } });
  });

  it('errore 5xx generico = incerto; busy = nessun effetto e stesso requestId; busy dopo un incerto resta incerto', async () => {
    const c = ready();
    const id = c.get().request!.requestId;
    await c.send(err(503, 'busy'));
    expect(c.get()).toMatchObject({ phase: 'retry', uncertain: false, request: { requestId: id } });
    await c.send(err(500, 'internal'));
    expect(c.get().phase).toBe('uncertain');
    await c.send(err(503, 'busy'));
    expect(c.get()).toMatchObject({ phase: 'uncertain', uncertain: true, request: { requestId: id } });
  });

  it('dopo un incerto: un rifiuto che precede la ricerca del duplicato non chiarisce, uno successivo sì', async () => {
    for (const [status, code] of [[403, 'blocked'], [403, 'forbidden'], [401, 'unauthenticated'], [429, 'rate_limited']] as const) {
      const c = ready();
      await c.send(lost);
      await c.send(err(status, code));
      expect(c.get(), code).toMatchObject({ phase: 'uncertain', uncertain: true });
    }
    const c = ready();
    await c.send(lost);
    await c.send(err(409, 'insufficient'));
    expect(c.get()).toMatchObject({ phase: 'edit', uncertain: false, draft: { reason: 'regalo' } });
  });

  it('rifiuto certo: valori conservati; stesso contenuto = stesso id, contenuto diverso = id nuovo', async () => {
    const c = ready();
    const id = c.get().request!.requestId;
    await c.send(err(409, 'insufficient'));
    expect(c.get()).toMatchObject({ phase: 'edit', error: { code: 'insufficient' }, draft: { itemId: 'i1', reason: 'regalo' } });
    c.prepare(NOW);
    expect(c.get().request!.requestId).toBe(id);
    c.back();
    for (const p of [{ quantity: '2' }, { reason: 'altro motivo' }, { itemId: 'i2' }, { ref: 'r' }, { customExpiry: true, expiresAt: '2030-01-01T10:00' }]) {
      const prev = c.get().request!.requestId;
      c.edit(p);
      c.prepare(NOW);
      expect(c.get().request!.requestId, JSON.stringify(p)).not.toBe(prev);
      c.back();
    }
  });

  it('conflitto: nessuna chiave nuova da sola, si esce solo con una scelta esplicita', async () => {
    const c = ready();
    const id = c.get().request!.requestId;
    const post = vi.fn(err(409, 'conflict'));
    await c.send(post);
    await c.send(post);
    c.prepare(NOW);
    c.back();
    expect(post).toHaveBeenCalledTimes(1);
    expect(c.get()).toMatchObject({ phase: 'conflict', request: { requestId: id } });
    c.abandon();
    expect(c.get()).toMatchObject({ phase: 'edit', request: null, draft: { reason: 'regalo' } });
    c.prepare(NOW);
    expect(c.get().request!.requestId).not.toBe(id);
  });

  it('dopo un successo la nuova operazione è un’altra intenzione', async () => {
    const c = ready();
    const id = c.get().request!.requestId;
    const order: string[] = [];
    await c.send((r) => Promise.resolve(reply(r)), () => order.push(c.get().phase));
    expect(order).toEqual(['done']); // aggiornamento dal server dopo la conferma, mai saldi ottimistici
    c.next();
    expect(c.get()).toMatchObject({ phase: 'edit', request: null, draft: { itemId: '', reason: '' } });
    c.edit({ itemId: 'i1', reason: 'regalo' });
    c.prepare(NOW);
    expect(c.get().request!.requestId).not.toBe(id);
  });

  it('chiudere il profilo non perde una richiesta incerta; operatori e piattaforme restano separati', async () => {
    const c = adjustController('u1', 'twitch:anna');
    let off = attachAdjust('u1', 'twitch:anna', c);
    c.edit({ itemId: 'i1', reason: 'regalo' });
    c.prepare(NOW);
    await c.send(lost);
    off();
    expect(adjustController('u1', 'twitch:anna')).toBe(c);
    expect(adjustController('u1', 'kick:anna')).not.toBe(c);
    expect(adjustController('u2', 'twitch:anna')).not.toBe(c);
    off = attachAdjust('u1', 'twitch:anna', c);
    c.abandon();
    off();
    expect(adjustController('u1', 'twitch:anna')).not.toBe(c);
  });
});

describe('editor delle automazioni: metadati condivisi', () => {
  // Tipi di campo che ParamForm sa rappresentare con un controllo adatto a questi parametri.
  const kinds = new Set(['text', 'number', 'bool', 'select', 'textarea']);
  it('sub-action e trigger dell’inventario presenti, con etichette e campi rappresentabili', () => {
    const params: Record<string, string[]> = {
      'community.give_item': ['user', 'item', 'quantity', 'expiresInSec', 'reason'],
      'community.use_item': ['user', 'item', 'quantity'],
      'community.transfer_item': ['from', 'to', 'item', 'quantity'],
      'community.get_inventory': ['user', 'into', 'limit'],
      'community.has_item': ['user', 'item', 'quantity'],
      'community.chat_inv': [],
      'community.chat_use': [],
    };
    for (const [type, keys] of Object.entries(params)) {
      const d = SUBACTION_CATALOG.find((s) => s.type === type)!;
      expect(d.params.map((p) => p.key), type).toEqual(keys);
      expect(d.label && d.category === 'Community' && d.params.every((p) => p.label && kinds.has(p.kind)), type).toBe(true);
    }
    expect(TRIGGER_CATALOG.find((t) => t.type === 'community_item_used')!.params).toMatchObject([{ key: 'itemId', kind: 'text' }]);
  });
});
