/**
 * Persistenza dell'inventario (Step 4.5.2, D-64…D-66). Qui stanno solo le invarianti dei dati;
 * permessi, blocco, disattivazione, `maxPerUser`, idempotenza e trasferimenti sono del servizio
 * (Step 4.5.3).
 *
 * I saldi cambiano solo con `record()`, che scrive insieme operazione, movimenti e lotti: non
 * esiste un modo di toccare un saldo senza il suo movimento. Ogni scrittura usa
 * `Database.transaction()`, quindi partecipa a una transazione esterna già aperta.
 */
import {
  INVENTORY_LIMITS,
  type InventoryHistoryEntry,
  type InventoryHistoryPage,
  type InventoryItem,
  type InventoryItemDef,
  type InventoryLot,
  type InventoryMovement,
  type InventoryOpKind,
  type InventoryOperation,
} from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { ulid } from '../../core/ids.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import { checkItemName, itemNameKey } from './inventory-names.ts';

const MAX = INVENTORY_LIMITS.maxBalance;

/**
 * Solo aggiunte. Il testo è congelato una volta applicata (il migratore ne confronta il checksum):
 * i limiti sono scritti come letterali, così non cambiano insieme alle costanti del codice.
 * Le modifiche vanno in una nuova migrazione.
 */
export const INVENTORY_MIGRATION: Migration = {
  id: 'community/0003_inventory',
  sql: `
    CREATE TABLE community_inventory_items (
      id          TEXT NOT NULL PRIMARY KEY CHECK (id <> ''),
      name_key    TEXT NOT NULL UNIQUE CHECK (name_key <> ''),
      def         TEXT NOT NULL CHECK (CASE WHEN json_valid(def) THEN json_type(def) = 'object' ELSE 0 END),
      archived_at INTEGER CHECK (archived_at IS NULL OR (typeof(archived_at) = 'integer' AND archived_at BETWEEN 0 AND 8640000000000000))
    );
    -- Saldo per lotto di scadenza (0 = senza scadenza). Un lotto a zero si elimina.
    CREATE TABLE community_inventory (
      user       TEXT NOT NULL COLLATE NOCASE CHECK (user <> ''),
      item_id    TEXT NOT NULL CHECK (item_id <> ''),
      expires_at INTEGER NOT NULL DEFAULT 0 CHECK (typeof(expires_at) = 'integer' AND expires_at BETWEEN 0 AND 8640000000000000),
      quantity   INTEGER NOT NULL CHECK (typeof(quantity) = 'integer' AND quantity BETWEEN 1 AND 1000000),
      PRIMARY KEY (user, item_id, expires_at)
    );
    CREATE INDEX community_inventory_item ON community_inventory(item_id);
    CREATE INDEX community_inventory_expiry ON community_inventory(expires_at) WHERE expires_at > 0;
    CREATE TABLE community_inventory_ops (
      id          TEXT NOT NULL PRIMARY KEY CHECK (id <> ''),
      idem_key    TEXT UNIQUE CHECK (idem_key IS NULL OR length(idem_key) BETWEEN 1 AND 200),
      fingerprint TEXT CHECK (fingerprint IS NULL OR (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*')),
      kind        TEXT NOT NULL CHECK (kind IN ('grant','purchase','use','transfer','expire','revoke')),
      ref         TEXT,
      actor       TEXT,
      reason      TEXT NOT NULL DEFAULT '',
      result      TEXT NOT NULL CHECK (CASE WHEN json_valid(result) THEN json_type(result) = 'object' ELSE 0 END),
      created_at  INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 8640000000000000),
      -- D-73: chiave e fingerprint obbligatori; le sole scadenze non ne hanno.
      CHECK (CASE WHEN kind = 'expire' THEN idem_key IS NULL AND fingerprint IS NULL ELSE idem_key IS NOT NULL AND fingerprint IS NOT NULL END)
    );
    CREATE INDEX community_inventory_ops_ref ON community_inventory_ops(ref) WHERE ref IS NOT NULL;
    CREATE TABLE community_inventory_moves (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      op_id      TEXT NOT NULL REFERENCES community_inventory_ops(id),
      user       TEXT NOT NULL COLLATE NOCASE CHECK (user <> ''),
      item_id    TEXT NOT NULL CHECK (item_id <> ''),
      item_name  TEXT NOT NULL,
      expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at BETWEEN 0 AND 8640000000000000),
      delta      INTEGER NOT NULL CHECK (typeof(delta) = 'integer' AND delta BETWEEN -1000000 AND 1000000 AND delta <> 0),
      lot_after  INTEGER NOT NULL CHECK (typeof(lot_after) = 'integer' AND lot_after BETWEEN 0 AND 1000000),
      created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 8640000000000000)
    );
    CREATE INDEX community_inventory_moves_user ON community_inventory_moves(user, seq);
    CREATE INDEX community_inventory_moves_item ON community_inventory_moves(item_id, seq);
    CREATE INDEX community_inventory_moves_op ON community_inventory_moves(op_id);
  `,
};

export type InventoryStoreErrorCode = 'invalid' | 'name_taken' | 'catalog_full' | 'archived' | 'not_found' | 'insufficient' | 'limit' | 'expired' | 'duplicate_key';

export class InventoryStoreError extends Error {
  readonly code: InventoryStoreErrorCode;
  constructor(code: InventoryStoreErrorCode, message: string = code) {
    super(message);
    this.name = 'InventoryStoreError';
    this.code = code;
  }
}

/** Variazione di un lotto richiesta a `record()`. */
export interface InventoryChange {
  user: string;
  itemId: string;
  itemName: string;
  expiresAt: number;
  delta: number;
}

export type InventoryOperationInput = Omit<InventoryOperation, 'result'> & {
  /** L'esito può dipendere dai saldi risultanti: in tal caso si passa una funzione. */
  result: Record<string, unknown> | ((moves: Omit<InventoryMovement, 'seq'>[]) => Record<string, unknown>);
};

export interface InventoryHistoryQuery {
  user?: string;
  itemId?: string;
  /** Solo movimenti con `seq` minore. */
  before?: number;
  limit?: number;
}

/** Lotti scaduti elaborati per transazione (D-65). */
export const EXPIRY_BATCH = 500;

// Testi delle query di accesso principali: esportati per verificarne il piano.
export const INVENTORY_SQL = {
  available: 'SELECT user, item_id AS itemId, expires_at AS expiresAt, quantity FROM community_inventory WHERE user = ? AND item_id = ? AND (expires_at = 0 OR expires_at > ?) ORDER BY expires_at = 0, expires_at',
  userAvailable: 'SELECT user, item_id AS itemId, expires_at AS expiresAt, quantity FROM community_inventory WHERE user = ? AND (expires_at = 0 OR expires_at > ?) ORDER BY item_id, expires_at = 0, expires_at',
  due: 'SELECT user, item_id AS itemId, expires_at AS expiresAt, quantity FROM community_inventory WHERE expires_at > 0 AND expires_at <= ? ORDER BY expires_at, rowid LIMIT ?',
  dueOfPair: 'SELECT user, item_id AS itemId, expires_at AS expiresAt, quantity FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at > 0 AND expires_at <= ? ORDER BY expires_at LIMIT ?',
  pairTotal: 'SELECT SUM(quantity) AS total FROM community_inventory WHERE user = ? AND item_id = ?',
  holdings: 'SELECT item_id AS itemId, SUM(quantity) AS quantity, COUNT(*) AS lots, MIN(CASE WHEN expires_at > 0 THEN expires_at END) AS nextExpiry FROM community_inventory WHERE user = ? AND (expires_at = 0 OR expires_at > ?) AND item_id > ? GROUP BY item_id ORDER BY item_id LIMIT ?',
  // Pagina di lotti di una coppia: la chiave primaria (user, item_id, expires_at) dà intervallo e ordine, senza ordinamenti.
  lotsPage: 'SELECT expires_at AS expiresAt, quantity FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at > ? ORDER BY expires_at LIMIT ?',
  permanentLot: 'SELECT expires_at AS expiresAt, quantity FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at = 0',
} as const;

const userKey = (u: string) => u.toLowerCase();
/** Intero sicuro in [min, max]; altrimenti `invalid` (mai un arrotondamento silenzioso). */
const bounded = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new InventoryStoreError('invalid', `${what} non valido`);
  return v;
};
/** Dimensione di pagina o di blocco: un intero sicuro >= 1 (NaN, frazioni e zero si rifiutano); oltre il massimo si limita. */
const pageSize = (v: unknown, max: number, what: string): number => Math.min(bounded(v, 1, Number.MAX_SAFE_INTEGER, what), max);
const time = (v: number, what: string) => {
  if (!Number.isSafeInteger(v) || v < 0 || v > MAX_TIME_MS) throw new InventoryStoreError('invalid', `${what} non valido`);
  return v;
};

function cleanDef(d: InventoryItemDef): { key: string; def: InventoryItemDef } {
  const n = checkItemName(d.name);
  if (!n.ok) throw new InventoryStoreError('invalid', `Nome non valido: ${n.problem}`);
  if (!Number.isSafeInteger(d.maxPerUser) || d.maxPerUser < 0 || d.maxPerUser > MAX) throw new InventoryStoreError('invalid', 'maxPerUser non valido');
  // La scadenza (now + ttlSec * 1000) deve restare un istante valido.
  if (d.ttlSec !== null && (!Number.isSafeInteger(d.ttlSec) || d.ttlSec <= 0 || d.ttlSec > MAX_TIME_MS / 1000)) throw new InventoryStoreError('invalid', 'ttlSec non valido');
  return { key: n.key, def: { name: n.name, description: d.description, icon: d.icon, enabled: d.enabled === true, transferable: d.transferable === true, maxPerUser: d.maxPerUser, ttlSec: d.ttlSec } };
}

interface ItemRow {
  id: string;
  def: string;
  archived_at: number | null;
}
const toItem = (r: ItemRow): InventoryItem => ({ ...(JSON.parse(r.def) as InventoryItemDef), id: r.id, archivedAt: r.archived_at });

interface OpRow {
  id: string;
  idem_key: string | null;
  fingerprint: string | null;
  kind: InventoryOpKind;
  ref: string | null;
  actor: string | null;
  reason: string;
  result: string;
  created_at: number;
}
const toOp = (r: OpRow): InventoryOperation => ({ id: r.id, idemKey: r.idem_key, fingerprint: r.fingerprint, kind: r.kind, ref: r.ref, actor: r.actor, reason: r.reason, result: JSON.parse(r.result) as Record<string, unknown>, createdAt: r.created_at });

/**
 * Invarianti strutturali, indipendenti dalle regole commerciali (Step 4.5.3): segni coerenti con il
 * tipo di operazione, nessun movimento ordinario su un lotto già scaduto, trasferimenti bilanciati.
 * Funzione pura: si esegue prima di toccare il database.
 */
function assertStructure(op: { kind: InventoryOpKind }, at: number, changes: InventoryChange[]): void {
  for (const c of changes) {
    const expiresAt = time(c.expiresAt, 'Scadenza');
    if (!Number.isSafeInteger(c.delta) || c.delta === 0) throw new InventoryStoreError('invalid', 'Quantità non valida');
    if (op.kind === 'expire') {
      if (!(c.delta < 0 && expiresAt > 0 && expiresAt <= at)) throw new InventoryStoreError('invalid', 'Scadenza non valida');
      continue;
    }
    // Entrate solo per assegnazioni e acquisti, uscite per consumi e revoche; il trasferimento ha entrambe.
    if ((op.kind === 'grant' || op.kind === 'purchase') && c.delta < 0) throw new InventoryStoreError('invalid', 'Segno non coerente con il tipo di operazione');
    if ((op.kind === 'use' || op.kind === 'revoke') && c.delta > 0) throw new InventoryStoreError('invalid', 'Segno non coerente con il tipo di operazione');
    // Un lotto scaduto si può solo registrare come scaduto: né entrate, né consumi, né trasferimenti.
    if (expiresAt > 0 && expiresAt <= at) throw new InventoryStoreError('expired');
  }
  if (op.kind !== 'transfer') return;
  const users = new Set(changes.map((c) => userKey(c.user)));
  const items = new Set(changes.map((c) => c.itemId));
  if (users.size !== 2 || items.size !== 1) throw new InventoryStoreError('invalid', 'Trasferimento non valido');
  const out = new Set(changes.filter((c) => c.delta < 0).map((c) => userKey(c.user)));
  const inn = new Set(changes.filter((c) => c.delta > 0).map((c) => userKey(c.user)));
  if (out.size !== 1 || inn.size !== 1 || [...out][0] === [...inn][0]) throw new InventoryStoreError('invalid', 'Trasferimento senza un mittente e un destinatario');
  const perExpiry = new Map<number, number>();
  for (const c of changes) perExpiry.set(c.expiresAt, (perExpiry.get(c.expiresAt) ?? 0) + c.delta);
  if ([...perExpiry.values()].some((v) => v !== 0)) throw new InventoryStoreError('invalid', 'Trasferimento non bilanciato per scadenza');
}

export class InventoryStore {
  readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  // --- Catalogo (nessuna eliminazione fisica, D-66) --------------------------------
  countItems(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_items')!.n;
  }
  item(id: string): InventoryItem | null {
    const r = this.db.get<ItemRow>('SELECT id, def, archived_at FROM community_inventory_items WHERE id = ?', [id]);
    return r ? toItem(r) : null;
  }
  itemByName(name: string): InventoryItem | null {
    const r = this.db.get<ItemRow>('SELECT id, def, archived_at FROM community_inventory_items WHERE name_key = ?', [itemNameKey(name)]);
    return r ? toItem(r) : null;
  }
  /** Riferimento di un oggetto: prima l'id esatto, poi il nome (D-66). */
  findItem(ref: string): InventoryItem | null {
    return this.item(ref) ?? this.itemByName(ref);
  }
  items(q: { includeArchived?: boolean } = {}): InventoryItem[] {
    return this.db.all<ItemRow>(`SELECT id, def, archived_at FROM community_inventory_items ${q.includeArchived ? '' : 'WHERE archived_at IS NULL'} ORDER BY name_key`).map(toItem);
  }
  /** L'id è sempre generato qui. Limite e unicità del nome comprendono gli archiviati. */
  createItem(input: InventoryItemDef): InventoryItem {
    const { key, def } = cleanDef(input);
    return this.db.transaction(() => {
      if (this.countItems() >= INVENTORY_LIMITS.maxItems) throw new InventoryStoreError('catalog_full');
      this.assertNameFree(key, null);
      const id = ulid();
      this.db.run('INSERT INTO community_inventory_items (id, name_key, def, archived_at) VALUES (?, ?, ?, NULL)', [id, key, JSON.stringify(def)]);
      return { ...def, id, archivedAt: null };
    });
  }
  /** Un oggetto archiviato non si modifica: il suo nome resta riservato. */
  updateItem(id: string, input: InventoryItemDef): InventoryItem {
    const { key, def } = cleanDef(input);
    return this.db.transaction(() => {
      const cur = this.item(id);
      if (!cur) throw new InventoryStoreError('not_found');
      if (cur.archivedAt !== null) throw new InventoryStoreError('archived');
      this.assertNameFree(key, id);
      this.db.run('UPDATE community_inventory_items SET name_key = ?, def = ? WHERE id = ?', [key, JSON.stringify(def), id]);
      return { ...def, id, archivedAt: null };
    });
  }
  /** true se archiviato ora. Il rifiuto per gli oggetti citati da un premio è del servizio. */
  archiveItem(id: string, now: number): boolean {
    return this.db.run('UPDATE community_inventory_items SET archived_at = ? WHERE id = ? AND archived_at IS NULL', [time(now, 'Istante'), id]).changes > 0;
  }
  private assertNameFree(key: string, except: string | null): void {
    const r = this.db.get<{ id: string }>('SELECT id FROM community_inventory_items WHERE name_key = ?', [key]);
    if (r && r.id !== except) throw new InventoryStoreError('name_taken');
  }

  // --- Saldi (sola lettura) ---------------------------------------------------------
  /** Tutti i lotti di una coppia, compresi gli scaduti non ancora registrati. */
  lots(user: string, itemId: string): InventoryLot[] {
    return this.db.all<InventoryLot>('SELECT user, item_id AS itemId, expires_at AS expiresAt, quantity FROM community_inventory WHERE user = ? AND item_id = ? ORDER BY expires_at = 0, expires_at', [userKey(user), itemId]);
  }
  /** Lotti disponibili a `now`, nell'ordine di consumo (D-65). */
  availableLots(user: string, itemId: string, now: number): InventoryLot[] {
    return this.db.all<InventoryLot>(INVENTORY_SQL.available, [userKey(user), itemId, time(now, 'Istante')]);
  }
  userLots(user: string, now: number): InventoryLot[] {
    return this.db.all<InventoryLot>(INVENTORY_SQL.userAvailable, [userKey(user), time(now, 'Istante')]);
  }
  /** Lotti scaduti a `now` (al massimo `limit`), dal più vecchio. */
  dueLots(now: number, limit: number = EXPIRY_BATCH): InventoryLot[] {
    return this.db.all<InventoryLot>(INVENTORY_SQL.due, [time(now, 'Istante'), pageSize(limit, EXPIRY_BATCH, 'Blocco')]);
  }
  /** Lotti scaduti a `now` di una sola coppia utente-oggetto (al massimo `limit`). */
  dueLotsOfPair(user: string, itemId: string, now: number, limit: number = EXPIRY_BATCH): InventoryLot[] {
    return this.db.all<InventoryLot>(INVENTORY_SQL.dueOfPair, [userKey(user), itemId, time(now, 'Istante'), pageSize(limit, EXPIRY_BATCH, 'Blocco')]);
  }
  /**
   * Una pagina di oggetti posseduti (solo lotti disponibili a `now`), per `item_id`; il cursore è
   * l'ultimo `itemId` letto. Un lotto scaduto non ancora registrato non compare e non conta.
   */
  holdings(user: string, now: number, q: { after?: string; limit?: number } = {}): { itemId: string; quantity: number; lots: number; nextExpiry: number }[] {
    const limit = q.limit === undefined ? 100 : pageSize(q.limit, 501, 'Limite');
    return this.db.all<{ itemId: string; quantity: number; lots: number; nextExpiry: number }>(INVENTORY_SQL.holdings, [userKey(user), time(now, 'Istante'), q.after ?? '', limit]);
  }
  /**
   * Una pagina dei lotti di una coppia disponibili a `now`, in ordine di consumo (D-65): scadenza crescente,
   * il permanente (al massimo uno) per ultimo. Il cursore è l'ultima scadenza letta. Sola lettura: un lotto
   * scaduto non ancora registrato non compare e non viene materializzato.
   */
  lotsPage(user: string, itemId: string, now: number, q: { after?: number; limit?: number } = {}): { lots: { expiresAt: number; quantity: number }[]; nextAfter: number | null } {
    const limit = q.limit === undefined ? 50 : pageSize(q.limit, 200, 'Limite');
    const from = Math.max(time(now, 'Istante'), q.after === undefined ? 0 : time(q.after, 'Cursore'));
    const u = userKey(user);
    type Row = { expiresAt: number; quantity: number };
    const rows = this.db.all<Row>(INVENTORY_SQL.lotsPage, [u, itemId, from, limit + 1]);
    if (rows.length <= limit) {
      const permanent = this.db.get<Row>(INVENTORY_SQL.permanentLot, [u, itemId]);
      if (permanent) rows.push(permanent);
    }
    const lots = rows.slice(0, limit);
    return { lots, nextAfter: rows.length > limit ? lots[lots.length - 1]!.expiresAt : null };
  }
  /** Lotti il cui oggetto non esiste: corruzione, mai un errore di business (segnala, non ripara). */
  orphanLots(limit = 20): InventoryLot[] {
    return this.db.all<InventoryLot>('SELECT user, item_id AS itemId, expires_at AS expiresAt, quantity FROM community_inventory WHERE item_id NOT IN (SELECT id FROM community_inventory_items) ORDER BY expires_at, rowid LIMIT ?', [pageSize(limit, 100, 'Limite')]);
  }

  // --- Scrittura ---------------------------------------------------------------------
  /**
   * Registra un'operazione con i suoi movimenti e aggiorna i lotti, tutto o niente. Controlla solo
   * le invarianti dei dati: oggetto esistente (anche disattivato o archiviato), saldo mai negativo,
   * limite del lotto, totale per utente e oggetto entro 1.000.000 (tutti i lotti, anche scaduti e
   * non ancora registrati), niente entrate già scadute. Una scadenza (`expire`) può solo svuotare
   * per intero un lotto esistente e già scaduto.
   */
  record(op: InventoryOperationInput, changes: InventoryChange[]): InventoryMovement[] {
    if (!changes.length) throw new InventoryStoreError('invalid', 'Operazione senza movimenti');
    const at = time(op.createdAt, 'Istante');
    assertStructure(op, at, changes);
    return this.db.transaction(() => {
      if (op.idemKey !== null && this.operationByKey(op.idemKey)) throw new InventoryStoreError('duplicate_key');
      const moves = changes.map((c) => {
        const user = userKey(c.user);
        const expiresAt = time(c.expiresAt, 'Scadenza');
        if (!this.item(c.itemId)) throw new InventoryStoreError('not_found');
        const cur = this.db.get<{ quantity: number }>('SELECT quantity FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at = ?', [user, c.itemId, expiresAt])?.quantity ?? 0;
        const lotAfter = cur + c.delta;
        if (lotAfter < 0) throw new InventoryStoreError('insufficient');
        if (lotAfter > MAX) throw new InventoryStoreError('limit');
        if (op.kind === 'expire' && lotAfter !== 0) throw new InventoryStoreError('invalid', 'La scadenza svuota il lotto');
        if (lotAfter === 0) this.db.run('DELETE FROM community_inventory WHERE user = ? AND item_id = ? AND expires_at = ?', [user, c.itemId, expiresAt]);
        else this.db.run('INSERT INTO community_inventory (user, item_id, expires_at, quantity) VALUES (?, ?, ?, ?) ON CONFLICT(user, item_id, expires_at) DO UPDATE SET quantity = excluded.quantity', [user, c.itemId, expiresAt, lotAfter]);
        return { opId: op.id, user, itemId: c.itemId, itemName: c.itemName, expiresAt, delta: c.delta, lotAfter, createdAt: at };
      });
      this.assertPairTotals(moves);
      const result = typeof op.result === 'function' ? op.result(moves) : op.result;
      this.db.run('INSERT INTO community_inventory_ops (id, idem_key, fingerprint, kind, ref, actor, reason, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [op.id, op.idemKey, op.fingerprint, op.kind, op.ref, op.actor, op.reason, JSON.stringify(result), at]);
      return moves.map((m) => {
        const r = this.db.run('INSERT INTO community_inventory_moves (op_id, user, item_id, item_name, expires_at, delta, lot_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [m.opId, m.user, m.itemId, m.itemName, m.expiresAt, m.delta, m.lotAfter, m.createdAt]);
        return { seq: r.lastInsertRowid, ...m };
      });
    });
  }

  /**
   * Totale assoluto di ogni coppia che l'operazione aumenta, dopo tutti i suoi movimenti. Le coppie
   * che non crescono non si controllano: uscite e scadenze restano sempre possibili.
   */
  private assertPairTotals(moves: { user: string; itemId: string; delta: number }[]): void {
    const net = new Map<string, { user: string; itemId: string; delta: number }>();
    for (const m of moves) {
      const k = JSON.stringify([m.user, m.itemId]);
      net.set(k, { user: m.user, itemId: m.itemId, delta: (net.get(k)?.delta ?? 0) + m.delta });
    }
    for (const p of net.values()) {
      if (p.delta > 0 && this.db.get<{ total: number }>(INVENTORY_SQL.pairTotal, [p.user, p.itemId])!.total > MAX) throw new InventoryStoreError('limit');
    }
  }

  /**
   * Registra le scadenze di un blocco di lotti (di tutti, o di una coppia utente-oggetto):
   * un'operazione `expire` per coppia, senza chiave. Una transazione per chiamata; il chiamante
   * ripete finché `lots` raggiunge il limite del blocco (`limit`, al massimo `EXPIRY_BATCH`): un
   * blocco incompleto significa che non resta altro. Nessuno la avvia da solo: né timer né avvio del modulo.
   */
  materializeExpired(now: number, q: { pair?: { user: string; itemId: string }; limit?: number } = {}): { lots: number; units: number; operations: number } {
    const limit = q.limit === undefined ? EXPIRY_BATCH : pageSize(q.limit, EXPIRY_BATCH, 'Blocco');
    return this.db.transaction(() => {
      const due = q.pair ? this.dueLotsOfPair(q.pair.user, q.pair.itemId, now, limit) : this.dueLots(now, limit);
      const pairs = new Map<string, InventoryLot[]>();
      for (const l of due) {
        const k = JSON.stringify([userKey(l.user), l.itemId]);
        const list = pairs.get(k);
        if (list) list.push(l);
        else pairs.set(k, [l]);
      }
      const names = new Map<string, string>();
      let units = 0;
      for (const lots of pairs.values()) {
        const itemId = lots[0]!.itemId;
        let name = names.get(itemId);
        if (name === undefined) names.set(itemId, (name = this.item(itemId)?.name ?? itemId));
        const quantity = lots.reduce((n, l) => n + l.quantity, 0);
        units += quantity;
        this.record(
          { id: ulid(), idemKey: null, fingerprint: null, kind: 'expire', ref: null, actor: null, reason: '', result: { itemId, quantity, lots: lots.map((l) => ({ expiresAt: l.expiresAt, quantity: l.quantity })) }, createdAt: now },
          lots.map((l) => ({ user: l.user, itemId, itemName: name, expiresAt: l.expiresAt, delta: -l.quantity })),
        );
      }
      return { lots: due.length, units, operations: pairs.size };
    });
  }

  // --- Operazioni e storico ------------------------------------------------------------
  operation(id: string): InventoryOperation | null {
    const r = this.db.get<OpRow>('SELECT * FROM community_inventory_ops WHERE id = ?', [id]);
    return r ? toOp(r) : null;
  }
  operationByKey(key: string): InventoryOperation | null {
    const r = this.db.get<OpRow>('SELECT * FROM community_inventory_ops WHERE idem_key = ?', [key]);
    return r ? toOp(r) : null;
  }
  operationsByRef(ref: string): InventoryOperation[] {
    // `ref IS NOT NULL` è implicato dall'uguaglianza: SQLite usa l'indice parziale.
    return this.db.all<OpRow>('SELECT * FROM community_inventory_ops WHERE ref = ? ORDER BY created_at, id', [ref]).map(toOp);
  }
  /** Dal più recente. Il cursore è `seq`: le nuove righe non spostano le pagine successive. */
  history(q: InventoryHistoryQuery = {}): InventoryHistoryPage {
    const where: string[] = [];
    const p: (string | number)[] = [];
    const limit = q.limit === undefined ? 100 : pageSize(q.limit, 500, 'Limite');
    if (q.before !== undefined) bounded(q.before, 1, Number.MAX_SAFE_INTEGER, 'Cursore');
    if (q.user !== undefined) {
      where.push('m.user = ?');
      p.push(userKey(q.user));
    }
    if (q.itemId !== undefined) {
      where.push('m.item_id = ?');
      p.push(q.itemId);
    }
    if (q.before !== undefined) {
      where.push('m.seq < ?');
      p.push(q.before);
    }
    p.push(limit + 1);
    const rows = this.db.all<InventoryHistoryEntry>(
      `SELECT m.seq, m.op_id AS opId, m.user, m.item_id AS itemId, m.item_name AS itemName, m.expires_at AS expiresAt, m.delta, m.lot_after AS lotAfter, m.created_at AS createdAt, o.kind, o.ref, o.actor, o.reason
       FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.seq DESC LIMIT ?`,
      p,
    );
    const entries = rows.slice(0, limit);
    return { entries, nextBefore: rows.length > limit ? entries[entries.length - 1]!.seq : null };
  }
}
