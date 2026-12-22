import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { InventoryHeldItem, InventoryItem } from '@streamforge/shared';
import { EMPTY_MOVE_FILTERS } from '../src/lib/inventory.ts';
import { adjustController, attachAdjust } from '../src/lib/inventory-adjust.ts';
import { InventoryTab } from '../src/pages/community/InventoryTab.tsx';
import { PendingAdjusts, ProfileInventory } from '../src/pages/community/ProfileInventory.tsx';
import { GrantList, GrantsEditor } from '../src/pages/community/ShopGrants.tsx';

// Step 4.5.8 — rendering STATICO dei componenti (react-dom/server) con dati già in cache: contenuto,
// permessi ed etichette. Non è un test di interazione: clic, focus e layout si verificano nel browser.

const item = (o: Partial<InventoryItem>): InventoryItem => ({ id: 'i1', name: 'Pozione', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, archivedAt: null, ...o });
const CAT = [item({}), item({ id: 'i2', name: 'Spada', enabled: false, transferable: true, maxPerUser: 3 }), item({ id: 'i3', name: 'Scudo', archivedAt: 1000 })];
const held = (o: Partial<InventoryHeldItem>): InventoryHeldItem => ({ itemId: 'i1', name: 'Pozione', active: true, quantity: 5, usable: 5, lots: 2, nextExpiry: 0, ...o });
const all = { write: true, operate: true, adjust: true };

function render(el: ReactElement, seed: (qc: QueryClient) => void = () => {}) {
  const qc = new QueryClient();
  qc.setQueryData(['auth'], { user: { id: 'u1', username: 'x', role: 'admin' } });
  qc.setQueryData(['community', 'inventory-items'], { items: CAT, total: 3, max: 300 });
  seed(qc);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, el));
}
const pages = (...p: unknown[]) => ({ pages: p, pageParams: p.map(() => undefined) });

describe('scheda Inventario', () => {
  const tab = (can = all, moves: unknown = { entries: [], nextBefore: null }) => render(createElement(InventoryTab, { can }), (qc) => qc.setQueryData(['inventory-moves', EMPTY_MOVE_FILTERS], pages(moves)));

  it('stati scritti a parole, conteggio sul limite; un archiviato si vede ma non ha comandi', () => {
    const h = tab();
    for (const t of ['attivo', 'disattivato', 'archiviato', '3 di 300 oggetti', 'trasferibile con automazioni', 'massimo 3 per utente']) expect(h).toContain(t);
    expect(h).toContain('aria-label="Modifica Spada"');
    expect(h).not.toContain('aria-label="Modifica Scudo"');
    expect(h).not.toContain('aria-label="Archivia Scudo"');
  });
  it('permessi: sola lettura senza comandi; archiviazione solo con community:adjust', () => {
    const ro = tab({ write: false, operate: true, adjust: false });
    expect(ro).toContain('Pozione');
    expect(ro).not.toMatch(/aria-label="(Modifica|Archivia) |Nuovo/);
    const w = tab({ write: true, operate: true, adjust: false });
    expect(w).toContain('aria-label="Modifica Pozione"');
    expect(w).not.toContain('aria-label="Archivia Pozione"');
  });
  it('cronologia: pagina vuota con cursore permette di continuare, senza dichiarare la fine', () => {
    const h = tab(all, { entries: [], nextBefore: 40 });
    expect(h).toContain('Continua la ricerca');
    expect(h).not.toContain('Nessun movimento');
    expect(tab()).toContain('Nessun movimento');
  });
  it('cronologia: nome storico, segno, saldo del lotto, operatore, motivo e riferimento', () => {
    const h = tab(all, { entries: [{ seq: 3, opId: 'op3', user: 'kick:anna', itemId: 'i1', itemName: 'Vecchio nome', expiresAt: 0, delta: -2, lotAfter: 7, createdAt: 5, kind: 'revoke', ref: 'rif9', actor: 'capo', reason: 'errore' }], nextBefore: null });
    for (const t of ['Vecchio nome', '−2', 'revoca', 'kick:anna', 'saldo del lotto 7', 'permanente', 'capo', 'errore', 'rif9', 'op3']) expect(h).toContain(t);
  });
});

describe('inventario di un profilo', () => {
  const prof = (can: typeof all, items: InventoryHeldItem[], nextAfter: string | null = null, user = 'twitch:anna') => render(createElement(ProfileInventory, { user, can }), (qc) => qc.setQueryData(['community', 'profile-inventory', 'twitch:anna'], pages({ user: 'twitch:anna', displayName: 'Anna', items, nextAfter })));

  it('identità completa, posseduti e utilizzabili distinti, lotti, scadenza con istante UTC, paginazione', () => {
    const h = prof(all, [held({ nextExpiry: Date.UTC(2030, 0, 1) }), held({ itemId: 'i2', name: 'Spada', active: false, usable: 0, lots: 1 })], 'i2');
    for (const t of ['twitch:anna', 'posseduti <b>5</b>', 'utilizzabili <b>0</b>', '2 lotti', '1 lotto', 'dateTime="2030-01-01T00:00:00.000Z"', 'disattivato', 'Carica altri']) expect(h).toContain(t);
  });
  it('inventario vuoto; lo stesso login su un’altra piattaforma non riceve questi dati', () => {
    expect(prof(all, [])).toContain('Nessun oggetto disponibile');
    const other = prof(all, [held({})], null, 'kick:anna');
    expect(other).toContain('Caricamento dell’inventario');
    expect(other).not.toContain('posseduti');
  });
  it('rettifiche solo con community:adjust', () => {
    expect(prof(all, [])).toContain('Rettifica dell’inventario');
    expect(prof({ ...all, adjust: false }, [])).not.toContain('Rettifica');
  });
  it('richiesta incerta riaperta: parametri congelati, stesso identificativo, abbandono distinto', async () => {
    const c = adjustController('u1', 'twitch:anna');
    const off = attachAdjust('u1', 'twitch:anna', c);
    c.edit({ itemId: 'i1', reason: 'regalo' });
    c.prepare(0);
    await c.send(() => Promise.reject(new TypeError('x')));
    off();
    const h = prof(all, []);
    for (const t of ['Esito incerto', c.get().request!.requestId, 'Riprova la stessa richiesta', 'Abbandona e prepara una nuova operazione']) expect(h).toContain(t);
    expect(h).not.toContain('Controlla e conferma');
    expect(h).toContain('Abbandonare non annulla nulla');
    // L'avviso della pagina la elenca per il suo operatore, con l'identità completa.
    const banner = render(createElement(PendingAdjusts, { onOpen: () => {} }));
    expect(banner).toContain('Una rettifica dell’inventario è da chiarire');
    expect(banner).toContain('twitch:anna');
    expect(render(createElement(PendingAdjusts, { onOpen: () => {} }), (qc) => qc.setQueryData(['auth'], { user: { id: 'u2', username: 'y', role: 'admin' } }))).toBe('');
    c.abandon();
    attachAdjust('u1', 'twitch:anna', c)();
  });
});

describe('premi dello Shop', () => {
  it('contenuto completo anche con nomi lunghi, oltre i 200 caratteri della chat', () => {
    const cat = Array.from({ length: 5 }, (_, n) => item({ id: `x${n}`, name: `${n}${'lungo'.repeat(11)}` }));
    const h = render(createElement(GrantList, { grants: cat.map((i) => ({ itemId: i.id, quantity: 10_000 })), catalog: cat }));
    for (const i of cat) expect(h).toContain(i.name);
  });
  it('editor: oggetto disattivato conservato e segnalato, non proposto; avvisi obbligatori; massimo 5', () => {
    const ed = (rows: { itemId: string; quantity: string }[], catalog = CAT) => render(createElement(GrantsEditor, { rows, onChange: () => {}, catalog, loading: false, error: null }));
    const h = ed([{ itemId: 'i2', quantity: '2' }]);
    expect(h).toContain('aria-label="Quantità di Spada"');
    expect(h).toContain('disattivato');
    expect(h).toContain('<option value="i1">');
    expect(h).not.toMatch(/<option value="i[23]">/);
    for (const t of ['punti virtuali', 'non rimborsabile', 'Addebito e consegna']) expect(h).toContain(t);
    const cat = Array.from({ length: 6 }, (_, n) => item({ id: `x${n}`, name: `N${n}` }));
    expect(ed(cat.slice(0, 5).map((i) => ({ itemId: i.id, quantity: '1' })), cat)).not.toContain('Aggiungi un oggetto');
  });
});
