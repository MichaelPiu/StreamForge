/**
 * Community Center (M4, docs/M4_ARCHITECTURE.md): punti virtuali, XP, livelli, badge, quest, shop,
 * classifiche, giveaway, sondaggi e giochi. I punti sono esclusivamente virtuali: nessuna
 * conversione in denaro, nessun deposito né prelievo.
 */

export interface CommunitySettings {
  /** Nome dei punti mostrato in chat e nella dashboard. */
  currencyName: string;
  earning: {
    enabled: boolean;
    chatPoints: number;
    chatXp: number;
    /** Secondi minimi tra due messaggi che assegnano punti allo stesso utente. */
    minIntervalSec: number;
    /** Lunghezza minima del messaggio (caratteri, spazi esclusi ai bordi). */
    minLength: number;
    /** Punti massimi guadagnati in chat per utente al giorno (0 = senza limite). */
    dailyCap: number;
    /** Messaggio uguale al precedente dello stesso utente: nessun punto. */
    ignoreRepeats: boolean;
    /** I comandi (!...) non assegnano punti di chat. */
    ignoreCommands: boolean;
    excludeUsers: string[];
    /** Piattaforme che assegnano punti (vuoto = tutte quelle con chat). */
    platforms: string[];
    /** Bonus fissi per evento: non proporzionali a importi in denaro (D-39). */
    bonuses: { follow: number; sub: number; resub: number; giftSub: number; raid: number; bits: number; donation: number; channelPoints: number };
    xpBonuses: { follow: number; sub: number; raid: number };
    /** Eventi di prova contano (solo per provare la configurazione). */
    countTestEvents: boolean;
  };
  /**
   * Moltiplicatori dei punti (Step 4.3, decisioni M-1…M-9). Valgono solo per le fonti in
   * MULTIPLIER_SOURCES, mai per l'XP né per eventi legati al denaro (D-39): l'esclusione è nel codice.
   */
  multipliers: MultiplierSettings;
  /**
   * Punti per permanenza in chat (Step 4.4, decisioni W-1…W-6): accredito al messaggio successivo
   * dello stesso utente, senza timer (D-39). Mai moltiplicati, mai XP; tetti propri, indipendenti
   * dal `dailyCap` della chat.
   */
  presence: PresenceSettings;
  levels: { base: number; exponent: number; max: number };
  games: {
    /** Interruttore generale dei giochi (spento per impostazione predefinita, D-40). */
    enabled: boolean;
    dice: boolean;
    roulette: boolean;
    minBet: number;
    maxBet: number;
    cooldownSec: number;
    /** Perdita netta massima per utente al giorno (0 = senza limite). */
    dailyLossCap: number;
  };
}

/** Uniche fonti moltiplicabili (M-2). Bits, donazioni, superchat, sub e Channel Points: mai. */
export const MULTIPLIER_SOURCES = ['chat', 'follow', 'raid'] as const;
export type MultiplierSource = (typeof MULTIPLIER_SOURCES)[number];
/** Ruoli con fattore proprio (M-4: `subscriber` senza distinzione di tier). */
export const MULTIPLIER_ROLES = ['broadcaster', 'moderator', 'vip', 'subscriber'] as const;
export type MultiplierRole = (typeof MULTIPLIER_ROLES)[number];
export const MULTIPLIER_LIMITS = { minFactor: 1, maxFactor: 10, maxWindows: 20, maxWindowName: 40, maxTimeMs: 8_640_000_000_000_000 } as const;

/** Finestra a tempo con nome (M-5): inizio incluso, fine esclusa, ms UTC confrontati con `receivedAt`. */
export interface MultiplierWindow {
  id: string;
  name: string;
  start: number;
  end: number;
  factor: number;
  /** Fonti a cui si applica (vuoto = tutte le fonti moltiplicabili). */
  sources: MultiplierSource[];
}

export interface MultiplierSettings {
  enabled: boolean;
  /** Tetto del prodotto ruolo × finestra (M-1). */
  maxMultiplier: number;
  roles: Partial<Record<MultiplierRole, number>>;
  windows: MultiplierWindow[];
}

export interface PresenceSettings {
  enabled: boolean;
  /** Oltre questo scarto tra due messaggi (minuti) il tempo non conta. */
  idleMin: number;
  /** Durata di un blocco (minuti): fissa in questa versione. */
  blockMin: number;
  pointsPerBlock: number;
  /** Punti massimi di permanenza per utente in una live. */
  liveCap: number;
  /** Punti massimi di permanenza per utente al giorno (giorno locale del server). */
  dailyCap: number;
}

export const PRESENCE_LIMITS = {
  minIdleMin: 1,
  maxIdleMin: 30,
  blockMin: 5,
  minPointsPerBlock: 1,
  maxPointsPerBlock: 100,
  minCap: 1,
  maxCap: 100_000,
  /** Durata massima di una sessione: dall'inizio della live (Twitch) o dal primo messaggio dell'utente (YouTube). */
  maxSessionMs: 12 * 3_600_000,
} as const;

export const DEFAULT_COMMUNITY_SETTINGS: CommunitySettings = {
  currencyName: 'punti',
  earning: {
    enabled: true,
    chatPoints: 5,
    chatXp: 10,
    minIntervalSec: 60,
    minLength: 3,
    dailyCap: 500,
    ignoreRepeats: true,
    ignoreCommands: true,
    excludeUsers: [],
    platforms: [],
    bonuses: { follow: 50, sub: 200, resub: 200, giftSub: 100, raid: 100, bits: 0, donation: 0, channelPoints: 0 },
    xpBonuses: { follow: 25, sub: 100, raid: 50 },
    countTestEvents: false,
  },
  multipliers: { enabled: false, maxMultiplier: 3, roles: {}, windows: [] },
  presence: { enabled: false, idleMin: 10, blockMin: 5, pointsPerBlock: 1, liveCap: 60, dailyCap: 120 },
  levels: { base: 100, exponent: 1.5, max: 100 },
  games: { enabled: false, dice: true, roulette: true, minBet: 10, maxBet: 500, cooldownSec: 30, dailyLossCap: 2000 },
};

export const COMMUNITY_LIMITS = { maxBadges: 200, maxQuests: 200, maxItems: 300, maxOptions: 10, maxOpenGiveaways: 5, maxOpenPolls: 5, maxPoints: 1_000_000 } as const;

/** XP totale necessaria per raggiungere `level` (livello 1 = 0 XP). */
export function xpForLevel(level: number, l: CommunitySettings['levels']): number {
  if (level <= 1) return 0;
  let total = 0;
  for (let i = 1; i < level; i++) total += Math.round(l.base * Math.pow(i, l.exponent));
  return total;
}

export function levelForXp(xp: number, l: CommunitySettings['levels']): number {
  let level = 1;
  let need = 0;
  while (level < l.max) {
    need += Math.round(l.base * Math.pow(level, l.exponent));
    if (xp < need) break;
    level++;
  }
  return level;
}

export const BADGE_METRICS = ['messages', 'xp', 'level', 'earned', 'streak', 'quests', 'giveaways_won', 'purchases', 'sounds', 'votes'] as const;
export type BadgeMetric = (typeof BADGE_METRICS)[number];

export interface BadgeDef {
  id: string;
  name: string;
  description: string;
  icon: string;
  metric: BadgeMetric;
  threshold: number;
  enabled: boolean;
}

export const QUEST_METRICS = ['messages', 'earned', 'commands', 'sounds', 'purchases', 'votes', 'giveaways'] as const;
export type QuestMetric = (typeof QUEST_METRICS)[number];

export interface QuestDef {
  id: string;
  name: string;
  description: string;
  period: 'daily' | 'weekly' | 'custom';
  metric: QuestMetric;
  goal: number;
  rewardPoints: number;
  rewardXp: number;
  /** Solo per period = custom (ISO). */
  startsAt: string | null;
  endsAt: string | null;
  enabled: boolean;
}

/** Un oggetto consegnato da un premio `items`: id stabile del catalogo e quantità. */
export interface ShopGrant {
  itemId: string;
  quantity: number;
}

export interface ShopItem {
  id: string;
  name: string;
  description: string;
  cost: number;
  /** null = illimitato. */
  stock: number | null;
  /** 0 = senza limite. */
  perUserLimit: number;
  perUserWindow: 'day' | 'week' | 'ever';
  cooldownSec: number;
  minLevel: number;
  roles: string[];
  /**
   * `items` (Step 4.5.4, D-67): consegna oggetti dell'inventario con `grants` (1–5 oggetti diversi, per id).
   * `grants` è ammesso solo con `items`; un premio `items` non ha azione né suono.
   */
  fulfil: { kind: 'manual' | 'action' | 'sound' | 'items'; actionId?: string; soundId?: string; grants?: ShopGrant[] };
  enabled: boolean;
}

export type RedemptionStatus = 'pending' | 'fulfilled' | 'refunded';

export interface RedemptionDto {
  id: string;
  itemId: string;
  itemName: string;
  user: string;
  displayName: string;
  cost: number;
  status: RedemptionStatus;
  input: string;
  note: string;
  ledgerId: string | null;
  createdAt: number;
  updatedAt: number;
  actor: string | null;
}

export interface GiveawayDef {
  id: string;
  title: string;
  /** Parola o comando per partecipare dalla chat (es. !join), usato dal comando predefinito. */
  keyword: string;
  cost: number;
  roles: string[];
  minLevel: number;
  /** Biglietti per gli abbonati (1 = come gli altri). */
  subscriberTickets: number;
  winners: number;
  status: 'open' | 'closed' | 'drawn' | 'cancelled';
  createdAt: number;
  closesAt: number | null;
}

export interface GiveawayDto extends GiveawayDef {
  entries: number;
  tickets: number;
  drawn: { user: string; displayName: string; drawnAt: number; rerolled: boolean }[];
}

export interface PollDef {
  id: string;
  question: string;
  options: string[];
  status: 'open' | 'closed';
  createdAt: number;
  closesAt: number | null;
}

export interface PollDto extends PollDef {
  votes: number[];
  total: number;
}

export interface CommunityProfileDto {
  user: string;
  displayName: string;
  points: number;
  xp: number;
  level: number;
  xpToNext: number;
  messages: number;
  earned: number;
  streakDays: number;
  quests: number;
  purchases: number;
  giveawaysWon: number;
  sounds: number;
  votes: number;
  firstSeenAt: number;
  lastSeenAt: number;
  badges: { id: string; name: string; icon: string; awardedAt: number }[];
}

export type GameKind = 'dice' | 'roulette';

export interface GameResult {
  ok: boolean;
  reason?: string;
  game: GameKind;
  bet: number;
  choice: string;
  outcome: string;
  win: boolean;
  payout: number;
  balance: number;
  /** Nuovo tentativo di una giocata già registrata: esito ricostruito dal registro, nessun nuovo lancio. */
  duplicate?: boolean;
  /** La chiave è già registrata con dati diversi: nessun effetto. */
  conflict?: boolean;
}

/** Colori della roulette europea (0 verde). */
export const ROULETTE_RED = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36] as const;

// --- Inventario degli oggetti virtuali (Fase 4, Step 4.5, D-64…D-73) -------------------------
// Oggetti esclusivamente virtuali (D-72). Quantità, TTL e istanti sono interi; gli istanti in ms UTC.

export const INVENTORY_LIMITS = {
  /** Oggetti del catalogo, archiviati compresi. */
  maxItems: 300,
  /** Unità di un lotto e totale per utente e oggetto. */
  maxBalance: 1_000_000,
  maxGrant: 10_000,
  maxTransfer: 100,
  maxChatUse: 100,
  /** Oggetti diversi per premio dello Shop (D-67). */
  maxShopGrants: 5,
} as const;

export interface InventoryItemDef {
  name: string;
  description: string;
  icon: string;
  enabled: boolean;
  transferable: boolean;
  /** 0 = solo il limite generale. */
  maxPerUser: number;
  /** null = non scade. Vale per le assegnazioni successive. */
  ttlSec: number | null;
}

export interface InventoryItem extends InventoryItemDef {
  id: string;
  archivedAt: number | null;
}

export interface InventoryLot {
  /** "piattaforma:login" in minuscolo. */
  user: string;
  itemId: string;
  /** 0 = senza scadenza. */
  expiresAt: number;
  quantity: number;
}

export type InventoryOpKind = 'grant' | 'purchase' | 'use' | 'transfer' | 'expire' | 'revoke';

export interface InventoryOperation {
  id: string;
  /** null solo per le scadenze. */
  idemKey: string | null;
  fingerprint: string | null;
  kind: InventoryOpKind;
  ref: string | null;
  actor: string | null;
  reason: string;
  result: Record<string, unknown>;
  createdAt: number;
}

export interface InventoryMovement {
  seq: number;
  opId: string;
  user: string;
  itemId: string;
  itemName: string;
  expiresAt: number;
  delta: number;
  lotAfter: number;
  createdAt: number;
}

export interface InventoryHistoryEntry extends InventoryMovement {
  kind: InventoryOpKind;
  ref: string | null;
  actor: string | null;
  reason: string;
}

export interface InventoryHistoryPage {
  entries: InventoryHistoryEntry[];
  /** Cursore per la pagina successiva (più vecchia); null se è l'ultima. */
  nextBefore: number | null;
}

export type InventoryIssueCode =
  | 'balance_mismatch'
  | 'negative_running_balance'
  | 'lot_after_mismatch'
  | 'total_over_limit'
  | 'operation_without_moves'
  | 'move_without_operation'
  | 'unknown_item'
  | 'invalid_sign'
  | 'transfer_unbalanced'
  | 'transfer_item_mismatch'
  | 'transfer_expiry_mismatch'
  | 'transfer_parties'
  | 'invalid_expiry_move'
  | 'expired_lot_move';

/** Solo ciò che serve a individuare la riga: niente nomi, motivi, attori o esiti. */
export interface InventoryIssue {
  code: InventoryIssueCode;
  opId?: string;
  seq?: number;
  user?: string;
  itemId?: string;
  expiresAt?: number;
}

export interface InventoryVerifyResult {
  ok: boolean;
  issues: InventoryIssue[];
  /** true se per almeno un controllo ci sono più violazioni di quelle elencate. */
  truncated: boolean;
}

// --- API interne dell'inventario (Step 4.5.6, D-69) -------------------------------------------
// Rotte della dashboard sotto `/api/v1/community`. Nessuno scope dell'API esterna (L-6). Le richieste
// non contengono mai l'identità dell'operatore: la deriva il server dalla sessione.

/** `GET /api/v1/community/inventory-items`: catalogo in ordine di nome normalizzato. */
export interface InventoryCatalogResponse {
  items: InventoryItem[];
  /** Oggetti del catalogo, archiviati compresi: è il numero che conta per il limite. */
  total: number;
  max: number;
}

/** Corpo di `PUT /api/v1/community/inventory-items/:id` (`new` crea; l'id lo genera sempre il server). */
export interface InventoryItemRequest {
  name: string;
  description?: string;
  icon?: string;
  /** Predefinito: true. */
  enabled?: boolean;
  /** Predefinito: false. */
  transferable?: boolean;
  /** Predefinito: 0 (solo il limite generale). */
  maxPerUser?: number;
  /** Predefinito: null (non scade). Vale per le assegnazioni successive. */
  ttlSec?: number | null;
}

/** `DELETE /api/v1/community/inventory-items/:id`: archivia, non elimina. */
export interface InventoryArchiveResponse {
  itemId: string;
  archivedAt: number;
  /** true se l'oggetto era già archiviato: nessun effetto. */
  alreadyArchived: boolean;
}

/** Una voce dell'inventario di un profilo. Solo lotti disponibili (non scaduti). */
export interface InventoryHeldItem {
  itemId: string;
  name: string;
  /** Falso per oggetti disattivati o archiviati: restano consultabili ma non utilizzabili. */
  active: boolean;
  quantity: number;
  /** Quantità utilizzabile adesso (0 se l'oggetto non è attivo). */
  usable: number;
  lots: number;
  /** Prima scadenza tra i lotti disponibili (0 = nessuna). */
  nextExpiry: number;
}

/** `GET /api/v1/community/profiles/:user/inventory`. */
export interface ProfileInventoryResponse {
  user: string;
  displayName: string;
  items: InventoryHeldItem[];
  /** Cursore (`after`) della pagina successiva; null se è l'ultima. */
  nextAfter: string | null;
}

/** Un lotto disponibile (non scaduto) di un oggetto posseduto. */
export interface InventoryLotEntry {
  quantity: number;
  /** Istante UTC in ms, esclusivo: a `expiresAt` il lotto è già scaduto. 0 = senza scadenza. */
  expiresAt: number;
  permanent: boolean;
}

/**
 * `GET /api/v1/community/profiles/:user/inventory/:itemId/lots` (Step 4.5.8a): lotti attuali, letti dai saldi
 * e non dalla cronologia. Ordine di consumo: scadenza crescente, il lotto permanente per ultimo. Ogni pagina
 * usa un solo istante (`asOf`); tra due richieste i dati possono cambiare.
 */
export interface InventoryLotsResponse {
  user: string;
  itemId: string;
  asOf: number;
  lots: InventoryLotEntry[];
  /** Cursore (`after`) della pagina successiva: ultima scadenza letta; null se è l'ultima. */
  nextAfter: number | null;
}

export type InventoryAdjustOp = 'grant' | 'consume' | 'revoke';

/** Corpo di `POST /api/v1/community/profiles/:user/inventory/adjust`. */
export interface InventoryAdjustRequest {
  op: InventoryAdjustOp;
  /** Id o nome dell'oggetto. */
  item: string;
  quantity: number;
  /** Solo `grant`: scadenza assoluta futura in ms UTC. Senza, vale il TTL del catalogo. */
  expiresAt?: number;
  /** 3–300 caratteri. */
  reason: string;
  /** Identificativo della richiesta: 8–128 caratteri `A-Z a-z 0-9 . _ : -`. Ripresentare lo stesso per un nuovo tentativo. */
  requestId: string;
  /** Solo `grant` e `revoke`: riferimento facoltativo a un riscatto o a un'operazione. */
  ref?: string;
}

export interface InventoryAdjustResult {
  opId: string;
  op: InventoryAdjustOp;
  user: string;
  itemId: string;
  /** Nome al momento dell'operazione. */
  itemName: string;
  quantity: number;
  /** Lotti toccati, con scadenze assolute (0 = senza). */
  lots: { expiresAt: number; quantity: number }[];
  /** Disponibile dell'utente per l'oggetto dopo l'operazione. */
  balance: number;
  /** Solo `grant`: scadenza assoluta dei lotti creati (0 = senza). */
  expiresAt?: number;
  createdAt: number;
}

export interface InventoryAdjustResponse {
  ok: true;
  /** true se la richiesta era già stata eseguita: nessun nuovo effetto, risultato originale. */
  duplicate: boolean;
  result: InventoryAdjustResult;
}

/** `GET /api/v1/community/inventory/moves`. Dal più recente; `before` = `nextBefore` della pagina precedente. */
export interface InventoryMovesQuery {
  user?: string;
  itemId?: string;
  kind?: InventoryOpKind;
  before?: number;
  limit?: number;
}
export type InventoryMovesResponse = InventoryHistoryPage;

/** Codici di errore applicativi delle rotte dell'inventario (campo `error` della risposta). */
export type InventoryApiErrorCode =
  | 'invalid_input'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'item_disabled'
  | 'item_archived'
  | 'item_referenced'
  | 'name_taken'
  | 'catalog_full'
  | 'blocked'
  | 'insufficient'
  | 'inventory_limit'
  | 'conflict'
  | 'busy';
