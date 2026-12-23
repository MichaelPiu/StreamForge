/**
 * Servizio applicativo dell'inventario (Step 4.5.3, D-64…D-73): regole di business, idempotenza,
 * assegnazione, consumo, revoca, trasferimento e scadenze lazy. Le regole sono qui; le invarianti dei
 * dati sono dello store (`InventoryStore.record()` è l'unico punto che tocca saldi e movimenti).
 *
 * Transazioni. Ogni mutazione usa `Database.transaction()`: da sola è una transazione, dentro una
 * esterna (l'acquisto dello Shop, Step 4.5.4) è un savepoint. Un errore di dominio annulla solo gli
 * effetti della propria chiamata e si restituisce come `{ ok: false }`; un errore imprevisto si
 * rilancia. Nessun callback è asincrono. Il servizio non pubblica eventi: il risultato persistito di
 * `use` contiene quanto serve a `community_item_used` (Step 4.5.7).
 *
 * Autorizzazione. Un contesto (`adminContext`, `automationContext`, `viewerContext`) si crea solo con
 * le funzioni di questo file e il servizio rifiuta ogni oggetto che non le abbia create: un `actor`
 * scritto a mano non prova nulla. Il confine resta di chi chiama (rotta HTTP con `community:adjust`,
 * sotto-azione del motore, comando di chat): qui si impone che il contesto esista, sia del tipo
 * giusto per l'operazione e coerente con i dati. Codice dello stesso processo può comunque crearne
 * uno: non è una barriera contro codice ostile, è una guardia contro gli errori.
 *
 * Ordine di ogni mutazione (D-73): contesto → forma dei parametri → utenti bloccati → ricerca del
 * duplicato per chiave → stato corrente (oggetto, saldi, limiti) → effetto. Il duplicato si cerca
 * prima dello stato: una richiesta già eseguita resta riconoscibile dopo rinomina, disattivazione,
 * archiviazione, scadenza o variazione dei saldi.
 */
import { createHash } from 'node:crypto';
import { INVENTORY_LIMITS, type InventoryHistoryPage, type InventoryLot, type ShopGrant } from '@streamforge/shared';
import { ulid } from '../../core/ids.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import { EXPIRY_BATCH, type InventoryChange, type InventoryHistoryQuery, type InventoryStore, InventoryStoreError } from './inventory-store.ts';
import { itemNameKey } from './inventory-names.ts';

const MAX = INVENTORY_LIMITS.maxBalance;
/** Esiste una riga oltre le prime `?` scadute della coppia? Stesso predicato di `INVENTORY_SQL.dueOfPair`. */
const INVENTORY_DUE_BEYOND_SQL = 'SELECT 1 AS x FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at > 0 AND expires_at <= ? ORDER BY expires_at LIMIT 1 OFFSET ?';
/** Permesso richiesto per le operazioni amministrative (D-69). */
export const INVENTORY_ADMIN_PERMISSION = 'community:adjust';
/** Blocchi di 500 lotti per coppia durante una mutazione, prima di rispondere `busy` (vedi `settle`). */
export const LAZY_EXPIRY_MAX_BLOCKS = 40;

// --- Contesti operativi ------------------------------------------------------------------

export interface AdminContext {
  readonly kind: 'admin';
  /** Account autenticato che ha chiesto l'operazione. */
  readonly actor: string;
}
export interface AutomationContext {
  readonly kind: 'automation';
  readonly actionId: string;
  readonly runId: string;
  /**
   * Se l'automazione è avviata da uno spettatore, la sua identità completa: mittente di un
   * trasferimento e utente di un consumo devono coincidere (D-68, confine di autorizzazione).
   * `null` = comportamento amministrativo configurato esplicitamente.
   */
  readonly actingUser: string | null;
}
export interface ViewerContext {
  readonly kind: 'viewer';
  /** Identità completa dello spettatore che agisce su sé stesso (comando di chat, Step 4.5.7). */
  readonly user: string;
}
export type InventoryContext = AdminContext | AutomationContext | ViewerContext;

const minted = new WeakSet<object>();
const mint = <T extends InventoryContext>(c: T): T => {
  const frozen = Object.freeze(c);
  minted.add(frozen);
  return frozen;
};
const label = (v: unknown, max = 100): string | null => (typeof v === 'string' && v.length >= 1 && v.length <= max && !/[\p{Cc}]/u.test(v) && v.isWellFormed() && v.trim() === v ? v : null);

/** L'attore deve avere `community:adjust`: senza, il contesto non nasce. */
export function adminContext(o: { actor: string; permissions: readonly string[] }): AdminContext {
  const actor = label(o.actor);
  if (!actor) throw new TypeError('Attore non valido');
  if (!o.permissions.includes(INVENTORY_ADMIN_PERMISSION)) throw new Error(`Serve il permesso ${INVENTORY_ADMIN_PERMISSION}`);
  return mint({ kind: 'admin', actor });
}
export function automationContext(o: { actionId: string; runId: string; actingUser?: string | null }): AutomationContext {
  const actionId = label(o.actionId);
  const runId = label(o.runId);
  if (!actionId || !runId) throw new TypeError('Azione o esecuzione non valide');
  const actingUser = o.actingUser == null ? null : (normalizeUser(o.actingUser)?.key ?? null);
  if (o.actingUser != null && !actingUser) throw new TypeError('Utente non valido');
  return mint({ kind: 'automation', actionId, runId, actingUser });
}
export function viewerContext(user: string): ViewerContext {
  const u = normalizeUser(user);
  if (!u) throw new TypeError('Utente non valido');
  return mint({ kind: 'viewer', user: u.key });
}
const isMinted = (c: unknown): c is InventoryContext => typeof c === 'object' && c !== null && minted.has(c);

/**
 * Contesto operativo di UN acquisto dello Shop (Step 4.5.4b, D-67). Non fa parte di `InventoryContext`:
 * non apre `grant`, `use`, `revoke` né `transfer`, e `purchase()` non accetta altri contesti.
 *
 * Si ottiene solo da `beginPurchase()`, che lo apre per un riscatto che NON esiste ancora: lo Shop lo
 * apre prima di creare la riga del riscatto e lo chiude (`endPurchase`) in un `finally` dentro la
 * stessa transazione. Dopo la chiusura, o per un riscatto già registrato, nessun contesto — vecchio
 * o nuovo — può consegnare altro. Autorizza esattamente le coppie oggetto/quantità dell'offerta, una
 * volta ciascuna, in una copia profondamente congelata (non tiene riferimenti alla configurazione del
 * premio). Come per gli altri contesti, è una guardia contro gli errori di integrazione nel processo,
 * non una barriera contro codice ostile con accesso arbitrario.
 */
export interface PurchaseContext {
  readonly kind: 'shop';
  readonly redemptionId: string;
  /** Id del premio dello Shop. */
  readonly shopItemId: string;
  /** Identità normalizzata `piattaforma:login`. */
  readonly user: string;
  /** Prezzo effettivo dell'acquisto (0 = premio gratuito). */
  readonly price: number;
  /** Timestamp logico dell'acquisto: unico per riscatto, consegne, scadenze e movimenti. */
  readonly now: number;
  /** Offerta autorizzata: da 1 a 5 oggetti distinti, quantità esatte. */
  readonly grants: readonly Readonly<ShopGrant>[];
}
interface PurchaseState {
  open: boolean;
  /** Oggetto → quantità autorizzata, non ancora consegnata in questo acquisto. */
  pending: Map<string, number>;
}
const purchaseStates = new WeakMap<object, PurchaseState>();
const isMintedPurchase = (c: unknown): c is PurchaseContext => typeof c === 'object' && c !== null && purchaseStates.has(c);
const actorOf = (c: InventoryContext) => (c.kind === 'admin' ? c.actor : c.kind === 'automation' ? `automation:${c.actionId}` : `viewer:${c.user}`);

// --- Identità, chiavi e parametri ------------------------------------------------------------

export interface InventoryUser {
  /** "piattaforma:login" in minuscolo. */
  key: string;
  platform: string;
  login: string;
}
/**
 * Identità completa `piattaforma:login`. Il solo login non basta (D-70): nessun ripiego su Twitch.
 * Le piattaforme diverse restano separate perché la piattaforma fa parte della chiave.
 */
export function normalizeUser(raw: unknown): InventoryUser | null {
  if (typeof raw !== 'string' || raw.length > 200 || /[\p{Cc}]/u.test(raw) || !raw.isWellFormed()) return null;
  const i = raw.indexOf(':');
  if (i < 1) return null;
  const platform = raw.slice(0, i).toLowerCase();
  const login = raw.slice(i + 1).toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(platform) || !login || /\s/.test(login)) return null;
  return { key: `${platform}:${login}`, platform, login };
}

/** Chiave 1–200 caratteri, mai troncata (D-73). */
function cleanKey(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length >= 1 && raw.length <= 200 && !/[\p{Cc}]/u.test(raw) && raw.isWellFormed() && raw.trim() === raw ? raw : null;
}
/** Intero sicuro in [1, max]; NaN, infiniti, frazioni, zero e negativi sono `invalid`. */
function cleanQuantity(raw: unknown, max: number): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= max ? raw : null;
}
function cleanRef(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null;
  return typeof raw === 'string' && raw.length <= 200 && !/[\p{Cc}]/u.test(raw) && raw.isWellFormed() ? raw : undefined;
}
/** Motivo: 3–300 caratteri se obbligatorio (D-69); altrimenti vuoto o fino a 300. `undefined` = non valido. */
function cleanReason(raw: unknown, required: boolean): string | undefined {
  const s = raw === undefined || raw === null ? '' : typeof raw === 'string' ? raw.trim() : undefined;
  if (s === undefined || s.length > 300 || /[\p{Cc}]/u.test(s) || !s.isWellFormed()) return undefined;
  if (required ? s.length < 3 : false) return undefined;
  return s;
}
function cleanItemRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return t.length >= 1 && t.length <= 200 && !/[\p{Cc}]/u.test(t) && t.isWellFormed() && itemNameKey(t) ? t : null;
}

/**
 * Canonicalizzazione del fingerprint (D-73): JSON con chiavi ordinate ricorsivamente, senza spazi,
 * poi SHA-256 in esadecimale. Contiene solo ciò che definisce la richiesta, così come è stata fatta:
 * tipo di operazione, utenti normalizzati, riferimento all'oggetto normalizzato (NFKC, minuscolo,
 * spazi compattati), quantità, `expiresInSec` e `expiresAt` in campi distinti (un TTL relativo non
 * diventa mai una scadenza ricalcolata né dipende dall'orologio), tipo di contesto e, per le
 * rettifiche amministrative, motivo e riferimento. Esclusi: nome visualizzato, TTL del catalogo,
 * istante corrente, motivo e riferimento delle automazioni (il motivo può contenere variabili).
 * Il numero di versione cambia solo se la forma canonica cambia.
 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}
export const fingerprintOf = (v: Record<string, unknown>): string => createHash('sha256').update(canonical({ v: 1, ...v })).digest('hex');

// --- Tipi pubblici ---------------------------------------------------------------------------

export type InventoryErrorCode = 'not_found' | 'disabled' | 'invalid' | 'insufficient' | 'limit' | 'blocked' | 'not_transferable' | 'conflict' | 'forbidden' | 'busy' | 'referenced';

export type InventoryOutcome<T> = { ok: true; duplicate: boolean; result: T } | { ok: false; error: InventoryErrorCode };

export interface LotShare {
  expiresAt: number;
  quantity: number;
}
export interface OperationSource {
  context: InventoryContext['kind'] | PurchaseContext['kind'];
  actor: string;
  actionId: string | null;
  runId: string | null;
}
interface ResultBase {
  v: 1;
  opId: string;
  itemId: string;
  /** Nome al momento dell'operazione: non cambia se l'oggetto viene rinominato. */
  itemName: string;
  quantity: number;
  /** Lotti toccati, con scadenze assolute. */
  lots: LotShare[];
  source: OperationSource;
  createdAt: number;
}
export interface GrantResult extends ResultBase {
  kind: 'grant';
  user: string;
  /** Scadenza assoluta dei lotti creati (0 = senza). */
  expiresAt: number;
  /** Disponibile dell'utente per l'oggetto dopo l'operazione. */
  balance: number;
}
/** Consegna di un oggetto per un riscatto dello Shop (D-67). `redemptionId` coincide con `ref` dell'operazione. */
export interface PurchaseResult extends ResultBase {
  kind: 'purchase';
  user: string;
  redemptionId: string;
  /** Scadenza assoluta dei lotti creati (0 = senza), calcolata una volta e salvata (D-73). */
  expiresAt: number;
  balance: number;
}
/**
 * Provenienza Automation del consumo (Step 4.5.7b): chi lo ha avviato e in quale catena. Serve solo a ripubblicare
 * `community_item_used` con la stessa autorità e le stesse protezioni anti-ciclo in caso di replay. Non fa parte del
 * fingerprint, non è esposta dalle API né dagli argomenti Automation; assente nei risultati storici e negli usi HTTP.
 */
export interface UseProvenance {
  chain: number;
  root: string;
  /** `@admin`, `piattaforma:login` oppure `system:unverified`. */
  actor: string;
}
const cleanProv = (p: unknown): UseProvenance | undefined => {
  if (!p || typeof p !== 'object') return undefined;
  const { chain, root, actor } = p as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && !/[\p{Cc}]/u.test(v);
  return Number.isInteger(chain) && (chain as number) >= 0 && (chain as number) <= 1000 && text(root) && text(actor) ? { chain: chain as number, root, actor } : undefined;
};
export interface UseResult extends ResultBase {
  kind: 'use';
  prov?: UseProvenance;
  user: string;
  platform: string;
  login: string;
  remaining: number;
}
export interface RevokeResult extends ResultBase {
  kind: 'revoke';
  user: string;
  remaining: number;
}
export interface TransferResult extends ResultBase {
  kind: 'transfer';
  from: string;
  to: string;
  senderRemaining: number;
  recipientBalance: number;
}

export interface GrantInput {
  idemKey: string;
  user: string;
  /** Nome visualizzato per un profilo che nasce con questa assegnazione. */
  displayName?: string;
  item: string;
  quantity: number;
  /**
   * TTL relativo (automazioni e amministratori). Esclude `expiresAt`. Omesso = TTL attuale del catalogo; `null` = senza
   * scadenza qualunque sia il catalogo (D-92): solo per i servizi interni in contesto automazione, nessuna API o sotto-azione lo passa.
   */
  expiresInSec?: number | null;
  /** Scadenza assoluta futura (solo amministratori). Esclude `expiresInSec`. */
  expiresAt?: number;
  reason?: string;
  ref?: string;
}
export interface UseInput {
  idemKey: string;
  user: string;
  item: string;
  quantity: number;
  reason?: string;
  /** Provenienza Automation (solo per `community.chat_use` e `community.use_item`). */
  prov?: UseProvenance;
}
export interface RevokeInput {
  idemKey: string;
  user: string;
  item: string;
  quantity: number;
  reason: string;
  ref?: string;
}
export interface TransferInput {
  idemKey: string;
  from: string;
  to: string;
  item: string;
  quantity: number;
}

export interface InventoryPorts {
  now(): number;
  /** Utente bloccato dalla moderazione. */
  blocked(platform: string, login: string): boolean;
  /** Profilo Community già esistente (D-68: il destinatario di un trasferimento deve essere noto). */
  knownUser(user: string): boolean;
  /** Crea il profilo se manca (nella transazione corrente). */
  ensureProfile(user: string, displayName: string, now: number): void;
  audit?(action: string, target: string | null, details: Record<string, unknown>, actor: string | null): void;
  /** Riscatto dello Shop (Step 4.5.4): serve a verificare che una consegna abbia un acquisto reale. */
  redemption?(id: string): { id: string; itemId: string; user: string; status: string; cost: number; ledgerId: string | null; displayName: string } | null;
}

/**
 * Richiesta di pulizia mirata a una coppia utente-oggetto (drain). Chi la riceve (lo sweeper) la accoda
 * in memoria e la esegue dopo, fuori dalla transazione del chiamante. `accepted` = accodata o già in
 * coda; `rejected` = coda piena o servizio fermo: la richiesta originale è comunque ritentabile.
 */
export type DrainRequester = (pair: { user: string; itemId: string }) => 'accepted' | 'duplicate' | 'rejected';

export interface InventoryServiceOptions {
  /** Blocchi di scadenze registrabili per coppia durante una mutazione (provati con valori piccoli). */
  lazyMaxBlocks?: number;
}

export interface HeldItem {
  itemId: string;
  name: string;
  /** Falso per oggetti disattivati o archiviati: restano consultabili ma non utilizzabili. */
  active: boolean;
  /** Posseduta e non scaduta. */
  quantity: number;
  /** Quantità che si può usare adesso (0 se l'oggetto non è attivo). */
  usable: number;
  lots: number;
  /** Prima scadenza tra i lotti disponibili (0 = nessuna). */
  nextExpiry: number;
}

/** Errore di dominio interno: annulla la chiamata (savepoint) e diventa `{ ok: false }`. */
class Domain extends Error {
  readonly code: InventoryErrorCode;
  constructor(code: InventoryErrorCode) {
    super(code);
    this.code = code;
  }
}

const sum = (lots: { quantity: number }[]) => lots.reduce((n, l) => n + l.quantity, 0);

export class InventoryService {
  readonly store: InventoryStore;
  private readonly p: InventoryPorts;
  private readonly lazyMaxBlocks: number;
  private drainRequester: DrainRequester | null = null;

  constructor(store: InventoryStore, ports: InventoryPorts, options: InventoryServiceOptions = {}) {
    this.store = store;
    this.p = ports;
    this.lazyMaxBlocks = options.lazyMaxBlocks ?? LAZY_EXPIRY_MAX_BLOCKS;
  }

  /** Collega (o scollega, con `null`) chi esegue le pulizie mirate. Lo fa lo sweeper al momento della creazione. */
  setDrainRequester(r: DrainRequester | null): void {
    this.drainRequester = r;
  }

  /** Un solo istante per chiamata: tutta l'operazione (scadenze, limiti, movimenti) lo usa. */
  private clock(): number {
    const t = this.p.now();
    if (!Number.isSafeInteger(t) || t < 0 || t > MAX_TIME_MS) throw new Error('Orologio non valido');
    return t;
  }

  // --- Meccanica comune ----------------------------------------------------------------------

  /**
   * Ordine D-73. `parties` = utenti a cui si applica il blocco (nessuno per la revoca). Il corpo gira
   * in una transazione (savepoint se già dentro un'altra): un errore di dominio non lascia effetti
   * e non si registra come operazione riuscita.
   */
  private mutate<T>(o: { kind: 'grant' | 'use' | 'revoke' | 'transfer' | 'purchase'; key: string; fingerprint: string; actor: string; parties: InventoryUser[]; body: (now: number) => T; now?: number }): InventoryOutcome<T> {
    for (const u of o.parties) if (this.p.blocked(u.platform, u.login)) return { ok: false, error: 'blocked' };
    const now = o.now ?? this.clock();
    try {
      return this.store.db.transaction((): InventoryOutcome<T> => {
        const prev = this.store.operationByKey(o.key);
        if (prev) {
          if (prev.kind !== o.kind || prev.fingerprint !== o.fingerprint || prev.actor !== o.actor) throw new Domain('conflict');
          return { ok: true, duplicate: true, result: prev.result as T };
        }
        return { ok: true, duplicate: false, result: o.body(now) };
      });
    } catch (e) {
      if (e instanceof Domain) return { ok: false, error: e.code };
      if (e instanceof InventoryStoreError) {
        if (e.code === 'limit' || e.code === 'insufficient' || e.code === 'not_found') return { ok: false, error: e.code };
        if (e.code === 'duplicate_key') return { ok: false, error: 'conflict' };
      }
      throw e;
    }
  }

  /**
   * Registra le scadenze della coppia prima di calcolare disponibilità e limiti (il totale assoluto
   * dello store conta anche i lotti scaduti non ancora registrati). Un blocco = una chiamata di
   * `materializeExpired` (500 lotti) nella transazione della mutazione, al massimo `lazyMaxBlocks`
   * blocchi (di norma 20.000 lotti).
   *
   * Oltre il limite la mutazione risponde `busy` e viene annullata per intero, materializzazioni
   * comprese (stesso savepoint): da sole non lascerebbero alcun progresso. Per questo si chiede una
   * pulizia mirata alla coppia (`DrainRequester`): è solo una richiesta in memoria, eseguita dopo che
   * la transazione sincrona del chiamante — anche una esterna, come l'acquisto dello Shop — è
   * terminata, in blocchi propri. Non dipende dall'esito del chiamante e non ritenta la sua richiesta:
   * il chiamante ripete con la stessa chiave. Senza richiedente (modulo non avviato) resta `busy`.
   *
   * Verifica preliminare: se la coppia ha più lotti scaduti di quelli registrabili, `busy` subito,
   * senza fare e poi annullare 40 blocchi. È una ricerca sull'indice della chiave primaria
   * (utente, oggetto, scadenza) che si ferma alla riga `limite + 1`; non cambia l'esito.
   */
  private settle(user: string, itemId: string, now: number): void {
    const capacity = this.lazyMaxBlocks * EXPIRY_BATCH;
    const over = this.store.db.get(INVENTORY_DUE_BEYOND_SQL, [user, itemId, now, capacity]);
    if (!over) {
      for (let i = 0; i < this.lazyMaxBlocks; i++) {
        if (this.store.materializeExpired(now, { pair: { user, itemId } }).lots < EXPIRY_BATCH) return;
      }
      if (!this.store.dueLotsOfPair(user, itemId, now, 1).length) return;
    }
    this.drainRequester?.({ user, itemId });
    throw new Domain('busy');
  }

  /** Oggetto per riferimento (id, poi nome). `disabled` copre sia disattivato sia archiviato. */
  private activeItem(ref: string) {
    const item = this.store.findItem(ref);
    if (!item) throw new Domain('not_found');
    if (!item.enabled || item.archivedAt !== null) throw new Domain('disabled');
    return item;
  }

  /** Prelievo FEFO: prima ciò che scade prima, i lotti senza scadenza per ultimi; tutto o niente. */
  private take(lots: InventoryLot[], quantity: number): LotShare[] {
    if (sum(lots) < quantity) throw new Domain('insufficient');
    const taken: LotShare[] = [];
    let left = quantity;
    for (const l of lots) {
      if (left === 0) break;
      const q = Math.min(l.quantity, left);
      taken.push({ expiresAt: l.expiresAt, quantity: q });
      left -= q;
    }
    return taken;
  }

  private source(c: InventoryContext): OperationSource {
    return { context: c.kind, actor: actorOf(c), actionId: c.kind === 'automation' ? c.actionId : null, runId: c.kind === 'automation' ? c.runId : null };
  }

  private available(user: string, itemId: string, now: number): number {
    return sum(this.store.availableLots(user, itemId, now));
  }

  // --- Assegnazione ----------------------------------------------------------------------------

  /** Assegnazione amministrativa (D-69) o di un'automazione (`community.give_item`). Mai a pagamento. */
  grant(ctx: InventoryContext, i: GrantInput): InventoryOutcome<GrantResult> {
    if (!isMinted(ctx) || ctx.kind === 'viewer') return { ok: false, error: 'forbidden' };
    const key = cleanKey(i.idemKey);
    const user = normalizeUser(i.user);
    const item = cleanItemRef(i.item);
    const quantity = cleanQuantity(i.quantity, INVENTORY_LIMITS.maxGrant);
    const reason = cleanReason(i.reason, ctx.kind === 'admin');
    const ref = cleanRef(i.ref);
    const permanent = i.expiresInSec === null && ctx.kind === 'automation';
    const hasTtl = i.expiresInSec !== undefined && !permanent;
    const hasAbs = i.expiresAt !== undefined;
    const ttlOk = !hasTtl || (Number.isSafeInteger(i.expiresInSec) && i.expiresInSec! >= 1 && i.expiresInSec! <= MAX_TIME_MS / 1000);
    const absOk = !hasAbs || (Number.isSafeInteger(i.expiresAt) && i.expiresAt! >= 0 && i.expiresAt! <= MAX_TIME_MS);
    // La scadenza assoluta è riservata agli amministratori (D-69); le automazioni usano `expiresInSec`.
    if (hasAbs && ctx.kind !== 'admin') return { ok: false, error: 'forbidden' };
    if (!key || !user || !item || !quantity || reason === undefined || ref === undefined || !ttlOk || !absOk || ((hasTtl || permanent) && hasAbs)) return { ok: false, error: 'invalid' };
    const admin = ctx.kind === 'admin';
    // `permanent` compare solo quando è chiesto: le impronte delle altre richieste restano quelle di sempre.
    const fingerprint = fingerprintOf({ op: 'grant', ctx: ctx.kind, user: user.key, item: itemNameKey(item), quantity, expiresInSec: hasTtl ? i.expiresInSec : null, expiresAt: hasAbs ? i.expiresAt : null, reason: admin ? reason : undefined, ref: admin ? ref : undefined, permanent: permanent || undefined });
    const actor = actorOf(ctx);
    return this.mutate({
      kind: 'grant',
      key,
      fingerprint,
      actor,
      parties: [user],
      body: (now): GrantResult => {
        const it = this.activeItem(item);
        // Scadenza assoluta: il TTL del catalogo o l'override, calcolati una volta e salvati (D-73).
        let expiresAt = 0;
        if (hasAbs) {
          if (i.expiresAt! <= now) throw new Domain('invalid');
          expiresAt = i.expiresAt!;
        } else {
          const ttl = permanent ? null : hasTtl ? i.expiresInSec! : it.ttlSec;
          if (ttl !== null) {
            expiresAt = now + ttl * 1000;
            if (!Number.isSafeInteger(expiresAt) || expiresAt > MAX_TIME_MS) throw new Domain('invalid');
          }
        }
        this.settle(user.key, it.id, now);
        const cap = it.maxPerUser > 0 ? it.maxPerUser : MAX;
        // Nessuna confisca se il limite è sceso: si rifiutano solo le nuove entrate.
        if (this.available(user.key, it.id, now) + quantity > cap) throw new Domain('limit');
        this.p.ensureProfile(user.key, (typeof i.displayName === 'string' && i.displayName.trim()) || user.login, now);
        const id = ulid(now);
        const source = this.source(ctx);
        let result!: GrantResult;
        this.store.record(
          // L'esito si costruisce dentro `record()`, dopo i lotti e prima della riga dell'operazione: le operazioni restano in sola aggiunta.
          { id, idemKey: key, fingerprint, createdAt: now, kind: 'grant', ref: ref ?? (ctx.kind === 'automation' ? ctx.runId : null), actor, reason, result: () => (result = { v: 1, kind: 'grant', opId: id, itemId: it.id, itemName: it.name, user: user.key, quantity, expiresAt, lots: [{ expiresAt, quantity }], balance: this.available(user.key, it.id, now), source, createdAt: now }) },
          [{ user: user.key, itemId: it.id, itemName: it.name, expiresAt, delta: quantity }],
        );
        if (admin) this.p.audit?.('community.inventory_grant', user.key, { item: it.name, itemId: it.id, quantity, expiresAt, reason, ref, opId: id }, actor);
        return result;
      },
    });
  }

  // --- Consumo -----------------------------------------------------------------------------------

  /**
   * Consumo di oggetti attivi. Tre contesti: l'utente su sé stesso (chat, al massimo 100 unità),
   * un'automazione (`community.use_item`) o un amministratore per conto dell'utente (motivo
   * obbligatorio, audit). Il risultato persistito basta a pubblicare `community_item_used`.
   */
  use(ctx: InventoryContext, i: UseInput): InventoryOutcome<UseResult> {
    if (!isMinted(ctx)) return { ok: false, error: 'forbidden' };
    const key = cleanKey(i.idemKey);
    const user = normalizeUser(i.user);
    const item = cleanItemRef(i.item);
    const quantity = cleanQuantity(i.quantity, ctx.kind === 'viewer' ? INVENTORY_LIMITS.maxChatUse : MAX);
    const reason = cleanReason(i.reason, ctx.kind === 'admin');
    if (user && ((ctx.kind === 'viewer' && ctx.user !== user.key) || (ctx.kind === 'automation' && ctx.actingUser !== null && ctx.actingUser !== user.key))) return { ok: false, error: 'forbidden' };
    if (!key || !user || !item || !quantity || reason === undefined) return { ok: false, error: 'invalid' };
    const fingerprint = fingerprintOf({ op: 'use', ctx: ctx.kind, user: user.key, item: itemNameKey(item), quantity, reason: ctx.kind === 'admin' ? reason : undefined });
    const actor = actorOf(ctx);
    const prov = cleanProv(i.prov);
    return this.mutate({
      kind: 'use',
      key,
      fingerprint,
      actor,
      parties: [user],
      body: (now): UseResult => {
        const it = this.activeItem(item);
        const taken = this.take(this.store.availableLots(user.key, it.id, now), quantity);
        const id = ulid(now);
        const source = this.source(ctx);
        let result!: UseResult;
        this.store.record(
          { id, idemKey: key, fingerprint, createdAt: now, kind: 'use', ref: ctx.kind === 'automation' ? ctx.runId : null, actor, reason: reason ?? '', result: () => (result = { v: 1, kind: 'use', opId: id, itemId: it.id, itemName: it.name, user: user.key, platform: user.platform, login: user.login, quantity, lots: taken, remaining: this.available(user.key, it.id, now), source, createdAt: now, ...(prov ? { prov } : {}) }) },
          taken.map((t): InventoryChange => ({ user: user.key, itemId: it.id, itemName: it.name, expiresAt: t.expiresAt, delta: -t.quantity })),
        );
        if (ctx.kind === 'admin') this.p.audit?.('community.inventory_use', user.key, { item: it.name, itemId: it.id, quantity, reason, opId: id }, actor);
        return result;
      },
    });
  }

  // --- Revoca -----------------------------------------------------------------------------------

  /**
   * Revoca amministrativa (D-69): solo `adminContext`, motivo obbligatorio. Consentita per oggetti
   * disattivati o archiviati e per utenti bloccati. Non è un consumo: nessun evento, nessun rimborso,
   * nessuna conversione in punti; aggiunge movimenti e non modifica quelli precedenti.
   */
  revoke(ctx: InventoryContext, i: RevokeInput): InventoryOutcome<RevokeResult> {
    if (!isMinted(ctx) || ctx.kind !== 'admin') return { ok: false, error: 'forbidden' };
    const key = cleanKey(i.idemKey);
    const user = normalizeUser(i.user);
    const item = cleanItemRef(i.item);
    const quantity = cleanQuantity(i.quantity, MAX);
    const reason = cleanReason(i.reason, true);
    const ref = cleanRef(i.ref);
    if (!key || !user || !item || !quantity || reason === undefined || ref === undefined) return { ok: false, error: 'invalid' };
    const fingerprint = fingerprintOf({ op: 'revoke', ctx: 'admin', user: user.key, item: itemNameKey(item), quantity, reason, ref });
    const actor = actorOf(ctx);
    return this.mutate({
      kind: 'revoke',
      key,
      fingerprint,
      actor,
      parties: [],
      body: (now): RevokeResult => {
        const it = this.store.findItem(item);
        if (!it) throw new Domain('not_found');
        const taken = this.take(this.store.availableLots(user.key, it.id, now), quantity);
        const id = ulid(now);
        const source = this.source(ctx);
        let result!: RevokeResult;
        this.store.record(
          { id, idemKey: key, fingerprint, createdAt: now, kind: 'revoke', ref, actor, reason, result: () => (result = { v: 1, kind: 'revoke', opId: id, itemId: it.id, itemName: it.name, user: user.key, quantity, lots: taken, remaining: this.available(user.key, it.id, now), source, createdAt: now }) },
          taken.map((t): InventoryChange => ({ user: user.key, itemId: it.id, itemName: it.name, expiresAt: t.expiresAt, delta: -t.quantity })),
        );
        this.p.audit?.('community.inventory_revoke', user.key, { item: it.name, itemId: it.id, quantity, reason, ref, opId: id }, actor);
        return result;
      },
    });
  }

  // --- Trasferimento ------------------------------------------------------------------------------

  /**
   * Trasferimento (D-68): solo contesto di un'automazione, nessuna rotta pubblica, nessun limite
   * giornaliero. Una sola operazione per entrambe le parti: uscite ed entrate coincidono per
   * scadenza e il mittente consuma FEFO. Lo scenario avviato da uno spettatore (`actingUser`) non può
   * scegliere un mittente diverso da sé.
   */
  transfer(ctx: InventoryContext, i: TransferInput): InventoryOutcome<TransferResult> {
    if (!isMinted(ctx) || ctx.kind !== 'automation') return { ok: false, error: 'forbidden' };
    const key = cleanKey(i.idemKey);
    const from = normalizeUser(i.from);
    const to = normalizeUser(i.to);
    const item = cleanItemRef(i.item);
    const quantity = cleanQuantity(i.quantity, INVENTORY_LIMITS.maxTransfer);
    if (from && ctx.actingUser !== null && ctx.actingUser !== from.key) return { ok: false, error: 'forbidden' };
    // Stessa piattaforma e parti distinte dopo la normalizzazione (il confronto ignora le maiuscole).
    if (!key || !from || !to || !item || !quantity || from.platform !== to.platform || from.key === to.key) return { ok: false, error: 'invalid' };
    const fingerprint = fingerprintOf({ op: 'transfer', ctx: 'automation', from: from.key, to: to.key, item: itemNameKey(item), quantity });
    const actor = actorOf(ctx);
    return this.mutate({
      kind: 'transfer',
      key,
      fingerprint,
      actor,
      // Entrambe le parti si controllano prima del duplicato (D-73).
      parties: [from, to],
      body: (now): TransferResult => {
        const it = this.activeItem(item);
        if (!it.transferable) throw new Domain('not_transferable');
        if (!this.p.knownUser(to.key)) throw new Domain('not_found');
        this.settle(to.key, it.id, now);
        const taken = this.take(this.store.availableLots(from.key, it.id, now), quantity);
        const cap = it.maxPerUser > 0 ? it.maxPerUser : MAX;
        if (this.available(to.key, it.id, now) + quantity > cap) throw new Domain('limit');
        const id = ulid(now);
        const source = this.source(ctx);
        const changes: InventoryChange[] = taken.flatMap((t) => [
          { user: from.key, itemId: it.id, itemName: it.name, expiresAt: t.expiresAt, delta: -t.quantity },
          { user: to.key, itemId: it.id, itemName: it.name, expiresAt: t.expiresAt, delta: t.quantity },
        ]);
        let result!: TransferResult;
        this.store.record({ id, idemKey: key, fingerprint, createdAt: now, kind: 'transfer', ref: ctx.runId, actor, reason: '', result: () => (result = { v: 1, kind: 'transfer', opId: id, itemId: it.id, itemName: it.name, from: from.key, to: to.key, quantity, lots: taken, senderRemaining: this.available(from.key, it.id, now), recipientBalance: this.available(to.key, it.id, now), source, createdAt: now }) }, changes);
        this.p.audit?.('community.inventory_transfer', it.id, { item: it.name, from: from.key, to: to.key, quantity, actionId: ctx.actionId, runId: ctx.runId, opId: id }, actor);
        return result;
      },
    });
  }

  // --- Acquisti dello Shop (Step 4.5.4, D-67) ---------------------------------------------------

  /**
   * Verifica una configurazione `grants` di un premio `items`, senza scrivere. Si usa al salvataggio del
   * premio e di nuovo all'acquisto (catalogo e limiti possono essere cambiati nel frattempo).
   *
   * Riferimento per ID, non per nome: un premio conserva l'id stabile dell'oggetto, che il server non
   * riusa mai (D-66); il nome può cambiare e darebbe un riferimento instabile. Lo stesso vale per la
   * chiave di idempotenza e il fingerprint della consegna, che usano l'id. (Le assegnazioni e i consumi
   * delle automazioni risolvono invece id e poi nome: una stessa richiesta fatta una volta per id e
   * una per nome dà `conflict`, per via del fingerprint, che non cambia.)
   *
   * `requireActive`: un premio abilitato deve citare solo oggetti attivi. Un premio disabilitato deve
   * poter essere salvato anche se un oggetto citato è stato disattivato nel frattempo.
   */
  checkShopGrants(grants: unknown, o: { requireActive: boolean }): { ok: true; grants: ShopGrant[] } | { ok: false; error: 'invalid' | 'not_found' | 'disabled' | 'limit'; itemId?: string } {
    if (!Array.isArray(grants) || grants.length < 1 || grants.length > INVENTORY_LIMITS.maxShopGrants) return { ok: false, error: 'invalid' };
    const seen = new Set<string>();
    const out: ShopGrant[] = [];
    for (const g of grants as unknown[]) {
      if (typeof g !== 'object' || g === null) return { ok: false, error: 'invalid' };
      const itemId = (g as { itemId?: unknown }).itemId;
      const quantity = cleanQuantity((g as { quantity?: unknown }).quantity, INVENTORY_LIMITS.maxGrant);
      if (typeof itemId !== 'string' || !label(itemId, 200) || !quantity || seen.has(itemId)) return { ok: false, error: 'invalid' };
      seen.add(itemId);
      const it = this.store.item(itemId);
      if (!it) return { ok: false, error: 'not_found', itemId };
      if (o.requireActive && (!it.enabled || it.archivedAt !== null)) return { ok: false, error: 'disabled', itemId };
      if (quantity > (it.maxPerUser > 0 ? it.maxPerUser : MAX)) return { ok: false, error: 'limit', itemId };
      out.push({ itemId, quantity });
    }
    return { ok: true, grants: out };
  }

  private openPurchase: PurchaseContext | null = null;

  /**
   * Apre il contesto di un acquisto (unico punto di creazione). Rifiutato (`null`) se: non si è dentro
   * una transazione esterna; un altro acquisto è già aperto; il riscatto esiste già o ha già consegne
   * (un riscatto storico non si riapre: nessun nuovo contesto basta per consegnare altro); parametri non
   * validi. Non consegna nulla: la consegna resta `purchase()`. Chi apre deve chiudere con `endPurchase`.
   */
  beginPurchase(spec: { redemptionId: string; shopItemId: string; user: string; price: number; now: number; grants: readonly ShopGrant[] }): PurchaseContext | null {
    if (this.store.db.health.depth < 1 || this.openPurchase) return null;
    const redemptionId = label(spec?.redemptionId, 200);
    const shopItemId = label(spec?.shopItemId, 200);
    const user = normalizeUser(spec?.user);
    if (!redemptionId || !shopItemId || !user || !Number.isSafeInteger(spec.price) || spec.price < 0) return null;
    if (!Number.isSafeInteger(spec.now) || spec.now <= 0 || spec.now > MAX_TIME_MS) return null;
    if (!Array.isArray(spec.grants) || spec.grants.length < 1 || spec.grants.length > INVENTORY_LIMITS.maxShopGrants) return null;
    const grants: Readonly<ShopGrant>[] = [];
    const pending = new Map<string, number>();
    for (const g of spec.grants) {
      const itemId = typeof g?.itemId === 'string' ? label(g.itemId, 200) : null;
      const quantity = cleanQuantity(g?.quantity, INVENTORY_LIMITS.maxGrant);
      if (!itemId || !quantity || pending.has(itemId)) return null;
      pending.set(itemId, quantity);
      grants.push(Object.freeze({ itemId, quantity }));
    }
    if (this.p.redemption?.(redemptionId) || this.deliveredFor(redemptionId).length) return null;
    const ctx = Object.freeze<PurchaseContext>({ kind: 'shop', redemptionId, shopItemId, user: user.key, price: spec.price, now: spec.now, grants: Object.freeze(grants) });
    purchaseStates.set(ctx, { open: true, pending });
    this.openPurchase = ctx;
    return ctx;
  }

  /** Chiude il contesto (da chiamare in un `finally`): dopo commit, rollback o errore non si riattiva. */
  endPurchase(ctx: PurchaseContext): void {
    const st = isMintedPurchase(ctx) ? purchaseStates.get(ctx) : undefined;
    if (st) st.open = false;
    if (this.openPurchase === ctx) this.openPurchase = null;
  }

  /** Il riscatto e l'addebito sono quelli dell'acquisto in corso: stesso utente, premio, prezzo e createdAt; addebito coerente. */
  private purchaseBacked(ctx: PurchaseContext): { displayName: string } | null {
    const red = this.p.redemption?.(ctx.redemptionId) ?? null;
    if (!red || normalizeUser(red.user)?.key !== ctx.user || red.itemId !== ctx.shopItemId || red.status !== 'fulfilled' || red.cost !== ctx.price) return null;
    const created = this.store.db.get<{ created_at: number }>('SELECT created_at FROM community_redemptions WHERE id = ?', [ctx.redemptionId]);
    if (!created || created.created_at !== ctx.now) return null;
    const key = `buy:${ctx.redemptionId}`;
    if (ctx.price === 0) {
      if (red.ledgerId !== null || this.store.db.get('SELECT 1 FROM points_ledger WHERE idem_key = ?', [key])) return null;
      return red;
    }
    if (red.ledgerId === null) return null;
    const e = this.store.db.get<{ user: string; currency: string; delta: number; kind: string; idem_key: string | null; ref: string | null; reverses: string | null }>('SELECT user, currency, delta, kind, idem_key, ref, reverses FROM points_ledger WHERE id = ?', [red.ledgerId]);
    if (!e || e.user.toLowerCase() !== ctx.user || e.currency !== 'points' || e.delta !== -ctx.price || e.kind !== 'spend' || e.idem_key !== key || e.ref !== ctx.shopItemId || e.reverses !== null) return null;
    return red;
  }

  /**
   * Consegna di un oggetto dell'offerta, durante l'acquisto che ha aperto il contesto. Esige: contesto
   * aperto e corrente (non chiuso da commit, rollback o errore), transazione esterna, coppia
   * oggetto/quantità esattamente autorizzata e non ancora consegnata, riscatto dell'acquisto in corso
   * (stesso utente, premio, prezzo, timestamp) già evaso e con addebito coerente. Un `ok: false` NON
   * annulla l'acquisto da solo: chi chiama deve interrompere la transazione esterna (rilanciando).
   * Chiave `invbuy:<riscatto>:<oggetto>` (D-73) costruita qui, fingerprint senza timestamp; `ref` = id
   * del riscatto, il legame immutabile che il rimborso consulta. Un solo `now` (quello del contesto).
   */
  purchase(ctx: PurchaseContext, i: ShopGrant): InventoryOutcome<PurchaseResult> {
    if (!isMintedPurchase(ctx)) return { ok: false, error: 'forbidden' };
    const st = purchaseStates.get(ctx)!;
    if (!st.open || this.openPurchase !== ctx || this.store.db.health.depth < 1) return { ok: false, error: 'forbidden' };
    const itemId = typeof i?.itemId === 'string' ? i.itemId : '';
    const quantity = cleanQuantity(i?.quantity, INVENTORY_LIMITS.maxGrant);
    if (!quantity || st.pending.get(itemId) !== quantity) return { ok: false, error: 'forbidden' };
    const red = this.purchaseBacked(ctx);
    if (!red) return { ok: false, error: 'forbidden' };
    const key = cleanKey(`invbuy:${ctx.redemptionId}:${itemId}`);
    const user = normalizeUser(ctx.user);
    if (!key || !user) return { ok: false, error: 'invalid' };
    const fingerprint = fingerprintOf({ op: 'purchase', ctx: 'shop', user: user.key, redemption: ctx.redemptionId, itemId, quantity });
    const actor = `shop:${ctx.redemptionId}`;
    const out = this.mutate({
      kind: 'purchase',
      key,
      fingerprint,
      actor,
      parties: [user],
      now: ctx.now,
      body: (now): PurchaseResult => {
        const it = this.store.item(itemId);
        if (!it) throw new Domain('not_found');
        if (!it.enabled || it.archivedAt !== null) throw new Domain('disabled');
        let expiresAt = 0;
        if (it.ttlSec !== null) {
          expiresAt = now + it.ttlSec * 1000;
          if (!Number.isSafeInteger(expiresAt) || expiresAt > MAX_TIME_MS) throw new Domain('invalid');
        }
        this.settle(user.key, it.id, now);
        if (this.available(user.key, it.id, now) + quantity > (it.maxPerUser > 0 ? it.maxPerUser : MAX)) throw new Domain('limit');
        this.p.ensureProfile(user.key, red.displayName || user.login, now);
        const id = ulid(now);
        const source: OperationSource = { context: 'shop', actor, actionId: null, runId: null };
        let result!: PurchaseResult;
        this.store.record(
          { id, idemKey: key, fingerprint, createdAt: now, kind: 'purchase', ref: ctx.redemptionId, actor, reason: '', result: () => (result = { v: 1, kind: 'purchase', opId: id, itemId: it.id, itemName: it.name, user: user.key, redemptionId: ctx.redemptionId, quantity, expiresAt, lots: [{ expiresAt, quantity }], balance: this.available(user.key, it.id, now), source, createdAt: now }) },
          [{ user: user.key, itemId: it.id, itemName: it.name, expiresAt, delta: quantity }],
        );
        return result;
      },
    });
    if (out.ok) st.pending.delete(itemId);
    return out;
  }

  /**
   * Consegne registrate per un riscatto: operazioni `purchase` con `ref` = id del riscatto, in ordine di
   * registrazione. Dato storico immutabile: non dipende dalla configurazione corrente del premio né
   * dall'oggetto (rinominato, disattivato, archiviato, consumato, scaduto). Le operazioni amministrative
   * possono citare un riscatto in `ref` ma non sono mai `purchase`.
   */
  deliveredFor(redemptionId: string): PurchaseResult[] {
    return this.store.db
      .all<{ result: string }>("SELECT result FROM community_inventory_ops WHERE kind = 'purchase' AND ref = ? ORDER BY created_at, id", [redemptionId])
      .map((r) => JSON.parse(r.result) as PurchaseResult);
  }

  // --- Catalogo ------------------------------------------------------------------------------------

  /** Premi dello Shop che citano l'oggetto (id), al massimo `limit`. */
  shopRewardsReferencing(itemId: string, limit = 5): string[] {
    return this.store.db
      .all<{ id: string }>("SELECT id FROM community_shop_items WHERE json_extract(def, '$.fulfil.kind') = 'items' AND EXISTS (SELECT 1 FROM json_each(def, '$.fulfil.grants') WHERE json_extract(value, '$.itemId') = ?) ORDER BY id LIMIT ?", [itemId, limit])
      .map((r) => r.id);
  }

  /**
   * Archivia un oggetto (D-66): rifiutato (`referenced`) finché un premio dello Shop lo cita, anche se il
   * premio è disabilitato. Non cancella nulla: operazioni, movimenti e lotti restano. Solo amministratori.
   */
  archiveItem(ctx: InventoryContext, itemId: string): InventoryOutcome<{ itemId: string; archivedAt: number }> {
    if (!isMinted(ctx) || ctx.kind !== 'admin') return { ok: false, error: 'forbidden' };
    const ref = typeof itemId === 'string' && label(itemId, 200) ? itemId : null;
    if (!ref) return { ok: false, error: 'invalid' };
    const now = this.clock();
    return this.store.db.transaction((): InventoryOutcome<{ itemId: string; archivedAt: number }> => {
      const it = this.store.item(ref);
      if (!it) return { ok: false, error: 'not_found' };
      if (it.archivedAt !== null) return { ok: true, duplicate: true, result: { itemId: it.id, archivedAt: it.archivedAt } };
      if (this.shopRewardsReferencing(it.id, 1).length) return { ok: false, error: 'referenced' };
      this.store.archiveItem(it.id, now);
      this.p.audit?.('community.inventory_item_archived', it.id, { item: it.name }, actorOf(ctx));
      return { ok: true, duplicate: false, result: { itemId: it.id, archivedAt: now } };
    });
  }

  // --- Scadenze ------------------------------------------------------------------------------------

  /** Registra un blocco di scadenze (al massimo 500 lotti) in una transazione propria; senza chiave. */
  expireBlock(): { lots: number; units: number; operations: number } {
    return this.store.materializeExpired(this.clock());
  }

  /** Come `expireBlock()`, ma solo per una coppia (drain mirato). Mai un effetto diverso dalle scadenze. */
  expirePairBlock(pair: { user: string; itemId: string }): { lots: number; units: number; operations: number } {
    return this.store.materializeExpired(this.clock(), { pair });
  }

  // --- Letture (nessun effetto, nessuna materializzazione) ----------------------------------------

  /** Una pagina dell'inventario di un utente: solo lotti disponibili, con il confine `expires_at > now`. */
  inventoryOf(user: string, q: { after?: string; limit?: number } = {}): { items: HeldItem[]; nextAfter: string | null } | null {
    const u = normalizeUser(user);
    if (!u) return null;
    const limit = q.limit === undefined ? 100 : cleanQuantity(q.limit, 500);
    if (limit === null) throw new InventoryStoreError('invalid', 'Limite non valido');
    const rows = this.store.holdings(u.key, this.clock(), { ...(q.after !== undefined ? { after: q.after } : {}), limit: limit + 1 });
    const page = rows.slice(0, limit);
    const items = page.map((r): HeldItem => {
      const it = this.store.item(r.itemId);
      const active = !!it && it.enabled && it.archivedAt === null;
      return { itemId: r.itemId, name: it?.name ?? r.itemId, active, quantity: r.quantity, usable: active ? r.quantity : 0, lots: r.lots, nextExpiry: r.nextExpiry ?? 0 };
    });
    return { items, nextAfter: rows.length > limit ? page[page.length - 1]!.itemId : null };
  }

  /**
   * Una pagina dei lotti disponibili di un oggetto (solo per id esatto, anche disattivato o archiviato), a un
   * unico istante `asOf`. `null` se l'identità o l'oggetto non esistono; elenco vuoto se non ne possiede.
   */
  lotsOf(user: string, itemId: string, q: { after?: number; limit?: number } = {}): { user: string; itemId: string; asOf: number; lots: LotShare[]; nextAfter: number | null } | null {
    const u = normalizeUser(user);
    if (!u || !this.store.item(itemId)) return null;
    const asOf = this.clock();
    return { user: u.key, itemId, asOf, ...this.store.lotsPage(u.key, itemId, asOf, q) };
  }

  /** Disponibilità di un oggetto per un utente; `null` se l'identità o l'oggetto non esistono. */
  availability(user: string, itemRef: string): { itemId: string; name: string; active: boolean; quantity: number; usable: number; lots: LotShare[] } | null {
    const u = normalizeUser(user);
    const ref = cleanItemRef(itemRef);
    const it = u && ref ? this.store.findItem(ref) : null;
    if (!u || !it) return null;
    const lots = this.store.availableLots(u.key, it.id, this.clock());
    const quantity = sum(lots);
    const active = it.enabled && it.archivedAt === null;
    return { itemId: it.id, name: it.name, active, quantity, usable: active ? quantity : 0, lots: lots.map((l) => ({ expiresAt: l.expiresAt, quantity: l.quantity })) };
  }

  /** `has` è falso per oggetti disattivati o archiviati, anche se l'utente li possiede. */
  hasItem(user: string, itemRef: string, quantity = 1): { has: boolean; quantity: number } {
    const a = this.availability(user, itemRef);
    const q = cleanQuantity(quantity, MAX);
    return { has: !!a && !!q && a.active && a.quantity >= q, quantity: a?.quantity ?? 0 };
  }

  history(q: InventoryHistoryQuery = {}): InventoryHistoryPage {
    const u = q.user === undefined ? null : normalizeUser(q.user);
    if (q.user !== undefined && !u) throw new InventoryStoreError('invalid', 'Utente non valido');
    return this.store.history({ ...q, ...(u ? { user: u.key } : {}) });
  }
}
