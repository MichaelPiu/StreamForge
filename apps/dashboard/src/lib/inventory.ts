// Inventario degli oggetti virtuali nella dashboard (Step 4.5.8, D-64…D-73). Logica pura, senza React:
// moduli, richieste, messaggi, lotti e premi dello Shop. Il server resta autorevole: qui si controllano
// solo le forme e i limiti dichiarati dal contratto, per dare un errore vicino al campo.

import {
  INVENTORY_LIMITS,
  type InventoryItem,
  type InventoryItemRequest,
  type InventoryOpKind,
  type RedemptionDto,
  type ShopGrant,
} from '@streamforge/shared';
import { ApiError } from './api-error.ts';

// --- Testi e numeri ---------------------------------------------------------------------------

/** Lunghezze massime in grafemi (le stesse di `inventory-api.ts`; la parità è verificata da un test). */
export const ITEM_TEXT_MAX = { name: 60, description: 300, icon: 8 } as const;

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** Caratteri percepiti (cluster di grafemi) dopo la compattazione degli spazi fatta dal server. */
export function graphemeCount(text: string): number {
  let n = 0;
  for (const _ of segmenter.segment(text.replace(/\p{Zs}+/gu, ' ').replace(/^ | $/gu, ''))) n++;
  return n;
}

/** Intero scritto con sole cifre, entro i limiti; `null` altrimenti (niente segni, decimali o notazione esponenziale). */
export function parseWhole(text: string, min: number, max: number): number | null {
  const t = text.trim();
  if (!/^\d{1,16}$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

// --- Catalogo ---------------------------------------------------------------------------------

export const CATALOG_URL = '/api/v1/community/inventory-items?includeArchived=true';
export const itemUrl = (id: string) => `/api/v1/community/inventory-items/${encodeURIComponent(id)}`;

export type ItemStatus = 'active' | 'disabled' | 'archived';
export const ITEM_STATUS_LABEL: Record<ItemStatus, string> = { active: 'attivo', disabled: 'disattivato', archived: 'archiviato' };
export const itemStatus = (i: Pick<InventoryItem, 'enabled' | 'archivedAt'>): ItemStatus => (i.archivedAt !== null ? 'archived' : i.enabled ? 'active' : 'disabled');

const searchKey = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export function filterCatalog(items: readonly InventoryItem[], search: string, status: '' | ItemStatus): InventoryItem[] {
  const q = searchKey(search);
  return items.filter((i) => (!status || itemStatus(i) === status) && (!q || searchKey(i.name).includes(q) || searchKey(i.description).includes(q) || i.id.toLowerCase() === q));
}

export const TTL_UNITS = [
  { id: 'd', label: 'giorni', sec: 86_400 },
  { id: 'h', label: 'ore', sec: 3600 },
  { id: 'm', label: 'minuti', sec: 60 },
  { id: 's', label: 'secondi', sec: 1 },
] as const;
export type TtlUnit = (typeof TTL_UNITS)[number]['id'];

/** Modulo dell'oggetto: numeri come testo del campo, così un valore non valido non si perde. */
export interface ItemDraft {
  name: string;
  description: string;
  icon: string;
  enabled: boolean;
  transferable: boolean;
  maxPerUser: string;
  expires: boolean;
  ttl: string;
  ttlUnit: TtlUnit;
}
export type ItemField = 'name' | 'description' | 'icon' | 'maxPerUser' | 'ttl';

export const EMPTY_ITEM: ItemDraft = { name: '', description: '', icon: '', enabled: true, transferable: false, maxPerUser: '0', expires: false, ttl: '7', ttlUnit: 'd' };

export function draftFromItem(i: InventoryItem): ItemDraft {
  const unit = i.ttlSec === null ? TTL_UNITS[0] : TTL_UNITS.find((u) => i.ttlSec! % u.sec === 0)!;
  return {
    name: i.name,
    description: i.description,
    icon: i.icon,
    enabled: i.enabled,
    transferable: i.transferable,
    maxPerUser: String(i.maxPerUser),
    expires: i.ttlSec !== null,
    ttl: i.ttlSec === null ? EMPTY_ITEM.ttl : String(i.ttlSec / unit.sec),
    ttlUnit: unit.id,
  };
}

/**
 * Dopo una creazione dall'esito incerto: il catalogo contiene ora un oggetto con quel nome? È un indizio, non
 * una prova: può averlo creato un altro operatore. Il nome si confronta come fa il server (NFKC, spazi, maiuscole).
 */
export const sameNameItem = (items: readonly InventoryItem[], name: string): InventoryItem | undefined => items.find((i) => searchKey(i.name) === searchKey(name));

/** Corpo di `PUT /inventory-items/:id`: solo i campi del contratto. Con errori non c'è richiesta da inviare. */
export function itemRequest(d: ItemDraft): { request: InventoryItemRequest } | { errors: Partial<Record<ItemField, string>> } {
  const errors: Partial<Record<ItemField, string>> = {};
  if (!graphemeCount(d.name)) errors.name = 'Il nome è obbligatorio';
  else if (graphemeCount(d.name) > ITEM_TEXT_MAX.name) errors.name = `Al massimo ${ITEM_TEXT_MAX.name} caratteri`;
  if (graphemeCount(d.description) > ITEM_TEXT_MAX.description) errors.description = `Al massimo ${ITEM_TEXT_MAX.description} caratteri`;
  if (graphemeCount(d.icon) > ITEM_TEXT_MAX.icon) errors.icon = `Al massimo ${ITEM_TEXT_MAX.icon} caratteri`;
  const maxPerUser = parseWhole(d.maxPerUser, 0, INVENTORY_LIMITS.maxBalance);
  if (maxPerUser === null) errors.maxPerUser = `Numero intero da 0 a ${INVENTORY_LIMITS.maxBalance}`;
  let ttlSec: number | null = null;
  if (d.expires) {
    const n = parseWhole(d.ttl, 1, Number.MAX_SAFE_INTEGER);
    const sec = n === null ? null : n * TTL_UNITS.find((u) => u.id === d.ttlUnit)!.sec;
    if (sec === null || !Number.isSafeInteger(sec)) errors.ttl = 'Numero intero positivo';
    else ttlSec = sec;
  }
  if (Object.keys(errors).length || maxPerUser === null) return { errors };
  return { request: { name: d.name, description: d.description, icon: d.icon, enabled: d.enabled, transferable: d.transferable, maxPerUser, ttlSec } };
}

export function ttlText(sec: number | null): string {
  if (sec === null) return 'permanente';
  const u = TTL_UNITS.find((x) => sec % x.sec === 0)!;
  const n = sec / u.sec;
  const one: Record<TtlUnit, string> = { d: 'giorno', h: 'ora', m: 'minuto', s: 'secondo' };
  return `scade dopo ${n} ${n === 1 ? one[u.id] : u.label}`;
}

// --- Errori -----------------------------------------------------------------------------------

/** Messaggi delle rotte dell'inventario. Per `invalid_input` vale il testo del server, che indica il campo. */
const ERROR_TEXT: Record<string, string> = {
  unauthenticated: 'Sessione scaduta: accedi di nuovo.',
  forbidden: 'Il tuo ruolo non permette questa operazione.',
  blocked: 'Utente bloccato dalla moderazione: assegnazioni e consumi non sono consentiti. La revoca resta possibile.',
  item_disabled: 'L’oggetto è disattivato: riattivalo dal catalogo prima di assegnarlo o consumarlo.',
  item_archived: 'L’oggetto è archiviato: non si può più modificare, assegnare o consumare.',
  item_referenced: 'L’oggetto è citato da almeno un premio dello Shop (anche disattivato). Toglilo prima da quei premi, nella scheda Shop, poi riprova.',
  name_taken: 'Esiste già un oggetto con questo nome. I nomi degli oggetti archiviati restano riservati.',
  catalog_full: `Il catalogo è pieno: al massimo ${INVENTORY_LIMITS.maxItems} oggetti, archiviati compresi.`,
  insufficient: 'L’utente non ha abbastanza unità disponibili (i lotti scaduti non contano).',
  inventory_limit: 'L’assegnazione supererebbe il limite per utente dell’oggetto.',
  conflict: 'Questo identificativo è già registrato per una richiesta diversa o di un altro operatore. Questa richiesta non è stata eseguita.',
  busy: 'Inventario occupato: nessun effetto. Puoi riprovare la stessa richiesta.',
};

export interface InventoryFailure {
  code: string;
  message: string;
  /** La richiesta potrebbe essere stata eseguita: nessuna risposta valida, o errore interno. `busy` non lo è. */
  uncertain: boolean;
}

export function inventoryError(e: unknown): InventoryFailure {
  if (!(e instanceof ApiError)) return { code: 'network', uncertain: true, message: 'Nessuna risposta valida dal server: l’esito è incerto.' };
  if (e.code === 'invalid_input' || e.code === 'not_found') return { code: e.code, message: e.message, uncertain: false };
  const known = ERROR_TEXT[e.code];
  if (known) return { code: e.code, message: known, uncertain: false };
  if (e.status >= 500) return { code: e.code, message: 'Errore del server: l’esito è incerto.', uncertain: true };
  return { code: e.code, message: e.message, uncertain: false };
}

// --- Inventario di un profilo -----------------------------------------------------------------

/** `user` è sempre l'identità completa `piattaforma:login`: mai il solo login. */
export function profileInventoryUrl(user: string, after?: string): string {
  return `/api/v1/community/profiles/${encodeURIComponent(user)}/inventory?limit=50${after ? `&after=${encodeURIComponent(after)}` : ''}`;
}

/** Lotti attuali di un oggetto, letti dai saldi del server. Il cursore è l'ultima scadenza ricevuta. */
export function profileLotsUrl(user: string, itemId: string, after?: number): string {
  return `/api/v1/community/profiles/${encodeURIComponent(user)}/inventory/${encodeURIComponent(itemId)}/lots?limit=50${after !== undefined ? `&after=${after}` : ''}`;
}

// --- Cronologia dei movimenti -----------------------------------------------------------------

export const OP_KIND_LABEL: Record<InventoryOpKind, string> = { grant: 'assegnazione', purchase: 'acquisto', use: 'consumo', transfer: 'trasferimento', expire: 'scadenza', revoke: 'revoca' };

export interface MoveFilters {
  user: string;
  itemId: string;
  kind: '' | InventoryOpKind;
}
export const EMPTY_MOVE_FILTERS: MoveFilters = { user: '', itemId: '', kind: '' };
export const MOVES_PAGE = 50;

/** Filtro utente: vuoto oppure `piattaforma:login`. Il solo login è ambiguo tra piattaforme e si rifiuta. */
export function moveUserError(user: string): string | null {
  const u = user.trim();
  return !u || /^[A-Za-z0-9_-]+:[A-Za-z0-9_.@-]+$/.test(u) ? null : 'Scrivi l’identità completa, per esempio twitch:anna';
}

export function movesUrl(f: MoveFilters, before?: number, limit = MOVES_PAGE): string {
  const p = new URLSearchParams({ limit: String(limit) });
  const user = f.user.trim().toLowerCase();
  if (user) p.set('user', user);
  if (f.itemId) p.set('itemId', f.itemId);
  if (f.kind) p.set('kind', f.kind);
  if (before !== undefined) p.set('before', String(before));
  return `/api/v1/community/inventory/moves?${p.toString()}`;
}

/** Cursore della pagina seguente: conta solo `nextBefore`. Una pagina vuota con cursore NON è la fine. */
export const nextMovesCursor = (page: { nextBefore: number | null }): number | undefined => page.nextBefore ?? undefined;

// --- Premi dello Shop -------------------------------------------------------------------------

export interface GrantView {
  itemId: string;
  quantity: number;
  name: string;
  icon: string;
  /** `missing`: riferimento a un oggetto che il catalogo non contiene. */
  status: ItemStatus | 'missing' | 'unknown';
}

/** Contenuto completo di un premio, con lo stato attuale di ogni oggetto. Senza catalogo lo stato è ignoto. */
export function grantViews(grants: readonly ShopGrant[] | undefined, catalog: readonly InventoryItem[] | undefined): GrantView[] {
  return (grants ?? []).map((g) => {
    const it = catalog?.find((i) => i.id === g.itemId);
    return { itemId: g.itemId, quantity: g.quantity, name: it?.name ?? g.itemId, icon: it?.icon ?? '', status: it ? itemStatus(it) : catalog ? 'missing' : 'unknown' };
  });
}

/** Oggetti che si possono AGGIUNGERE a un premio: attivi e non già presenti. */
export const selectableItems = (catalog: readonly InventoryItem[], grants: readonly { itemId: string }[]): InventoryItem[] => catalog.filter((i) => itemStatus(i) === 'active' && !grants.some((g) => g.itemId === i.id));

export interface GrantDraft {
  itemId: string;
  quantity: string;
}

/** Bozza → `grants`, con il primo errore da mostrare. Il server ripete tutti i controlli. */
export function grantsFromDraft(rows: readonly GrantDraft[], catalog: readonly InventoryItem[] | undefined, rewardEnabled: boolean): { grants: ShopGrant[] } | { error: string } {
  if (!rows.length) return { error: 'Aggiungi almeno un oggetto' };
  if (rows.length > INVENTORY_LIMITS.maxShopGrants) return { error: `Al massimo ${INVENTORY_LIMITS.maxShopGrants} oggetti diversi` };
  if (new Set(rows.map((r) => r.itemId)).size !== rows.length) return { error: 'Ogni oggetto può comparire una sola volta' };
  const grants: ShopGrant[] = [];
  for (const r of rows) {
    const it = catalog?.find((i) => i.id === r.itemId);
    const label = it?.name ?? r.itemId;
    const max = it && it.maxPerUser > 0 ? Math.min(it.maxPerUser, INVENTORY_LIMITS.maxGrant) : INVENTORY_LIMITS.maxGrant;
    const quantity = parseWhole(r.quantity, 1, max);
    if (quantity === null) return { error: `«${label}»: quantità intera da 1 a ${max}` };
    if (rewardEnabled && it && itemStatus(it) !== 'active') return { error: `«${label}» è ${ITEM_STATUS_LABEL[itemStatus(it)]}: un premio attivo può contenere solo oggetti attivi. Toglilo oppure disattiva il premio.` };
    grants.push({ itemId: r.itemId, quantity });
  }
  return { grants };
}

/**
 * Riscatto di un premio Inventory già consegnato: il rimborso ordinario non è disponibile (D-67). Si riconosce
 * dai dati storici del riscatto, non dal premio attuale (che può essere cambiato). È solo un aiuto visivo:
 * nel dubbio il comando resta e il server risponde `items_delivered`.
 */
export const isDeliveredInventory = (r: Pick<RedemptionDto, 'status' | 'actor' | 'note'>): boolean => r.status === 'fulfilled' && r.actor === 'system' && r.note === 'Oggetti consegnati';
