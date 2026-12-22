import { createHash } from 'node:crypto';
import {
  COMMUNITY_LIMITS,
  MULTIPLIER_LIMITS,
  MULTIPLIER_ROLES,
  PRESENCE_LIMITS,
  ROULETTE_RED,
  levelForXp,
  xpForLevel,
  type CommunityProfileDto,
  type CommunitySettings,
  type GameKind,
  type GameResult,
  type GiveawayDef,
  type GiveawayDto,
  type MultiplierSettings,
  type MultiplierSource,
  type PollDef,
  type PollDto,
  type QuestMetric,
  type RedemptionDto,
  type ShopItem,
  type StreamEvent,
} from '@streamforge/shared';
import type { EventInput } from '../../core/events/bus.ts';
import { ulid } from '../../core/ids.ts';
import { sameEffect, type PointsLedger } from '../automation/ledger.ts';
import { OFFER_CODE_PATTERN, OfferStore, type OfferSnapshot } from './inventory-offers.ts';
import { normalizeUser, type InventoryErrorCode, type InventoryService, type PurchaseResult } from './inventory-service.ts';
import type { CommunityStore, Counter, ProfileRow } from './store.ts';

/**
 * Logica del Community Center (M4). Ogni operazione che tocca punti o contatori è una transazione
 * SQLite; gli eventi sul bus (level up, badge, quest…) partono dopo il commit.
 * I punti sono virtuali: nessun importo in denaro entra nei calcoli (D-39, D-40).
 */

export interface CommunityPorts {
  ledger: PointsLedger;
  publish(e: EventInput): void;
  /** Utente bloccato dalla moderazione (M3): non guadagna, non compra, non gioca. */
  blocked(platform: string, login: string): boolean;
  runAction(actionId: string, args: Record<string, unknown>, source: string): string | null;
  /** Fornito dal modulo Soundboard quando è attivo. */
  playSound?: (soundRef: string, o: { user: string; displayName: string; source: string }) => { ok: boolean; reason?: string };
  notify(topic: 'profile' | 'redemption' | 'giveaway' | 'poll' | 'settings', id?: string): void;
  audit(action: string, target: string | null, details: Record<string, unknown>, actor?: string | null): void;
  /** Intero casuale in [0, max): crypto.randomInt in produzione, deterministico nei test. */
  random(max: number): number;
  now(): number;
  /** Servizio dell'inventario (Step 4.5.4): serve ai premi `items`. Senza, quei premi non si salvano né si comprano. */
  inventory?: InventoryService;
}

export class CommunityError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface BuyInput {
  user: string;
  displayName: string;
  item: string;
  roles?: string[];
  input?: string;
  idemKey?: string | null;
  platform?: string;
}
/** Offerta di un premio `items` presentata in chat: identifica il contenuto esatto e porta il codice di conferma. */
export interface InventoryOffer {
  itemId: string;
  name: string;
  cost: number;
  currency: string;
  grants: { itemId: string; name: string; quantity: number }[];
  /** Codice casuale (16 caratteri base64url) da riscrivere nella conferma. */
  code: string;
  createdAt: number;
  expiresAt: number;
}
export type ChatInventoryBuy =
  | { kind: 'offer'; offer: InventoryOffer; changed: boolean }
  | { kind: 'purchased'; result: BuyResult }
  | { kind: 'rejected'; reason: 'invalid' | 'expired' | 'unavailable' };
export interface BuyResult {
  ok: true;
  redemption: RedemptionDto;
  duplicate: boolean;
  /** Solo per i premi `items`: consegne registrate (quantità, scadenze assolute), identiche in ogni nuovo tentativo. */
  delivered?: PurchaseResult[];
}

/** Errore di consegna → errore Shop: la transazione esterna si annulla rilanciando. `busy` è ritentabile con la stessa chiave. */
function deliveryError(code: InventoryErrorCode): CommunityError {
  switch (code) {
    case 'busy':
      return new CommunityError(503, 'busy', 'Inventario occupato: nessun addebito, riprova con la stessa richiesta');
    case 'limit':
      return new CommunityError(409, 'inventory_limit', 'Limite per utente dell’oggetto raggiunto');
    case 'blocked':
      return new CommunityError(403, 'blocked', 'Utente bloccato');
    case 'conflict':
      return new CommunityError(409, 'conflict', 'Conflitto di idempotenza: consegna già registrata con dati diversi');
    case 'not_found':
    case 'disabled':
      return new CommunityError(409, 'item_unavailable', 'Oggetto non disponibile');
    default:
      return new CommunityError(500, 'inventory_error', 'Consegna non riuscita');
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Giorno locale del server (TZ): base dei limiti giornalieri e delle quest giornaliere. */
export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function dayStart(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
/** Settimana ISO (lunedì–domenica), es. 2026-W49. */
export function weekKey(t: number): string {
  const d = new Date(t);
  const day = (d.getDay() + 6) % 7;
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - day + 3);
  const firstThu = new Date(d.getFullYear(), 0, 4);
  const week = 1 + Math.round(((d.getTime() - firstThu.getTime()) / 86400000 - 3 + ((firstThu.getDay() + 6) % 7)) / 7);
  return `${d.getFullYear()}-W${pad(week)}`;
}
export function weekStart(t: number): number {
  const d = new Date(dayStart(t));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

/**
 * Fonti moltiplicabili, fissate nel codice (M-2, D-39): bits, donazioni, superchat, sub, resub,
 * gift_sub, membership e Channel Points non compaiono qui e restano sempre a fattore 1.
 */
const MULTIPLIABLE: Readonly<Record<string, MultiplierSource>> = Object.freeze({ chat_message: 'chat', follow: 'follow', raid: 'raid' });

export interface Multiplier {
  /** Fattore in centesimi (100 = ×1): aritmetica intera, nessun errore di arrotondamento. */
  hundredths: number;
  /** Etichette per la motivazione: ruolo e/o finestra che hanno deciso il fattore. */
  labels: string[];
}
const NO_MULTIPLIER: Multiplier = Object.freeze({ hundredths: 100, labels: [] }) as Multiplier;

/** Fattore in centesimi, da 100 a 1000; valori non validi o sotto 1 valgono 100 (M-7). */
const hundredths = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.floor(v * 100 + 1e-9), MULTIPLIER_LIMITS.minFactor * 100), MULTIPLIER_LIMITS.maxFactor * 100) : 100;

/**
 * Funzione pura (Step 4.3): massimo tra i ruoli dell'evento × massimo tra le finestre attive,
 * limitato da `maxMultiplier` (M-1). Le finestre si confrontano con `receivedAt`, assegnato dal
 * server all'ingresso nel bus: un replay dà lo stesso risultato dell'elaborazione originale (M-5).
 */
export function multiplierFor(e: Pick<StreamEvent, 'type' | 'receivedAt' | 'data'>, m: MultiplierSettings | undefined): Multiplier {
  const source = Object.hasOwn(MULTIPLIABLE, e.type) ? MULTIPLIABLE[e.type] : undefined;
  if (!source || !m || m.enabled !== true) return NO_MULTIPLIER;
  const labels: string[] = [];
  let role = 100;
  const roles = Array.isArray(e.data?.roles) ? e.data.roles.map((r) => String(r).toLowerCase()) : [];
  let roleName = '';
  for (const r of MULTIPLIER_ROLES) {
    if (!roles.includes(r)) continue;
    const f = hundredths(m.roles?.[r]);
    if (f > role) [role, roleName] = [f, r];
  }
  if (roleName) labels.push(roleName);
  let win = 100;
  let winName = '';
  const t = Date.parse(e.receivedAt);
  if (Number.isFinite(t) && Array.isArray(m.windows)) {
    for (const w of m.windows) {
      if (!(t >= w.start && t < w.end)) continue;
      if (Array.isArray(w.sources) && w.sources.length && !w.sources.includes(source)) continue;
      const f = hundredths(w.factor);
      if (f > win) [win, winName] = [f, String(w.name ?? '')];
    }
  }
  if (winName) labels.push(winName);
  const total = Math.min(Math.floor((role * win) / 100), hundredths(m.maxMultiplier));
  return total > 100 ? { hundredths: total, labels } : NO_MULTIPLIER;
}

/** Applica il fattore a un importo base, arrotondando per difetto (M-7). */
export function applyMultiplier(base: number, m: Multiplier): number {
  return Math.floor((base * m.hundredths) / 100);
}

/** Motivazione nel registro (M-8): solo testo fisso, nome del ruolo e nome della finestra. */
export function multiplierReason(base: string, m: Multiplier): string {
  if (m.hundredths <= 100) return base;
  const f = String(m.hundredths / 100).replace('.', ',');
  const tail = m.labels.length ? ` (${m.labels.join(', ')})` : '';
  return `${base} ×${f}${tail}`.slice(0, 120);
}

/** Righe di presenza ferme da più di 30 giorni: eliminate insieme alla pulizia di `community_seen`. */
const PRESENCE_RETENTION_MS = 30 * 86400_000;
const CHAT_PLATFORMS = new Set(['twitch', 'youtube', 'kick']);
const userKey = (platform: string, login: string) => `${platform === 'system' ? 'twitch' : platform}:${login.toLowerCase()}`;
const hashMsg = (s: string) => createHash('sha1').update(s.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 16);

export class CommunityService {
  readonly store: CommunityStore;
  readonly p: CommunityPorts;
  private pending: EventInput[] = [];
  private depth = 0;
  private seenSincePrune = 0;
  /** Offerte di acquisto dalla chat (modello A): solo in memoria, orologio del servizio. */
  readonly offers = new OfferStore(() => this.p.now());

  constructor(store: CommunityStore, ports: CommunityPorts) {
    this.store = store;
    this.p = ports;
    // Saldo XP nel profilo: il registro scrive qui le variazioni di XP (stessa transazione).
    ports.ledger.xp = {
      get: (user) => this.store.profile(user)?.xp ?? 0,
      set: (user, name, xp) => this.store.setXp(user, name, Math.max(0, xp), levelForXp(Math.max(0, xp), this.settings().levels), this.p.now()),
    };
  }

  settings(): CommunitySettings {
    return this.store.settings();
  }

  /** Esegue fn in una transazione e pubblica gli eventi raccolti solo dopo il commit. */
  private tx<T>(fn: () => T): T {
    const outer = this.depth === 0;
    this.depth++;
    let out: T;
    try {
      out = this.store.db.transaction(fn);
    } catch (e) {
      this.depth--;
      if (outer) this.pending = [];
      throw e;
    }
    // Il commit è avvenuto: da qui in poi nulla può far apparire fallita l'operazione (D-67).
    this.depth--;
    if (outer) this.flush();
    return out;
  }
  /**
   * Pubblica gli eventi raccolti, solo dopo il commit esterno. Un evento che non si riesce a
   * pubblicare non ferma gli altri e non cambia l'esito dell'operazione già registrata (nessun
   * rimborso, nessun errore al chiamante): si lascia traccia nel registro di audit. Senza un nuovo
   * tentativo l'evento può andare perso (crash o errore tra commit e pubblicazione), come per gli
   * altri eventi della Community; nessun outbox transazionale.
   */
  private flush() {
    const list = this.pending;
    this.pending = [];
    for (const e of list) {
      try {
        this.p.publish(e);
      } catch (err) {
        try {
          this.p.audit('community.event_publish_failed', e.sourceId ?? null, { type: e.type, error: err instanceof Error ? err.message : 'errore' }, 'system');
        } catch {
          // Anche la traccia è best effort: l'operazione è già salva.
        }
      }
    }
  }
  private emit(type: string, sourceId: string, user: { key: string; name: string } | null, data: Record<string, unknown>) {
    const login = user?.key.split(':').pop() ?? '';
    this.pending.push({ platform: 'system', type, sourceId, user: user ? { id: user.key, login, displayName: user.name } : null, data: { ...data, ...(user ? { userKey: user.key } : {}) } });
  }

  // --- XP, livelli, badge -----------------------------------------------------------
  /**
   * Esito: `ok` (effetto eseguito o già eseguito con la stessa chiave), `duplicate` (nuovo tentativo
   * riconosciuto, nessun nuovo effetto), `error` (dominio: insufficient/invalid; `conflict` se la
   * chiave è già registrata con utente o importo diversi: nessun effetto).
   */
  addXp(user: string, displayName: string, amount: number, o: { idemKey?: string | null; reason?: string; actor?: string | null } = {}): { xp: number; level: number; leveledUp: boolean; ok: boolean; duplicate: boolean; error: 'insufficient' | 'invalid' | 'conflict' | null } {
    return this.tx(() => {
      this.store.touch(user, displayName, this.p.now());
      const before = this.store.profile(user)!.level;
      const r = this.p.ledger.post({ user, displayName, delta: amount, currency: 'xp', kind: amount > 0 ? 'earn' : 'admin', idemKey: o.idemKey, reason: o.reason, actor: o.actor, requireBalance: amount < 0 });
      const after = this.store.profile(user)!;
      const leveledUp = r.ok && !r.duplicate && after.level > before;
      if (leveledUp) this.emit('community_level_up', `lvl:${user}:${after.level}`, { key: user, name: displayName }, { level: after.level, previous: before, xp: after.xp });
      if (r.ok && !r.duplicate) this.checkBadges(user);
      const conflict = r.ok && r.duplicate && !sameEffect(r.entry, user, 'xp', amount);
      return { xp: after.xp, level: after.level, leveledUp, ok: r.ok && !conflict, duplicate: r.ok && r.duplicate && !conflict, error: !r.ok ? r.reason : conflict ? 'conflict' : null };
    });
  }

  private metricValue(p: ProfileRow, metric: string, points: number): number {
    switch (metric) {
      case 'messages':
        return p.messages;
      case 'xp':
        return p.xp;
      case 'level':
        return p.level;
      case 'earned':
        return p.earned;
      case 'streak':
        return p.streak_days;
      case 'quests':
        return p.quests;
      case 'giveaways_won':
        return p.giveaways_won;
      case 'purchases':
        return p.purchases;
      case 'sounds':
        return p.sounds;
      case 'votes':
        return p.votes;
      default:
        return points;
    }
  }

  checkBadges(user: string): string[] {
    const p = this.store.profile(user);
    if (!p) return [];
    const got: string[] = [];
    for (const b of this.store.badges()) {
      if (!b.enabled || this.metricValue(p, b.metric, 0) < b.threshold) continue;
      if (this.store.award(user, b.id, this.p.now())) {
        got.push(b.id);
        this.emit('community_badge', `badge:${user}:${b.id}`, { key: user, name: p.display_name }, { badgeId: b.id, badgeName: b.name, icon: b.icon });
      }
    }
    return got;
  }

  private bump(user: string, counter: Counter, by = 1) {
    this.store.bump(user, counter, by);
  }

  // --- Quest -----------------------------------------------------------------------
  private periodOf(q: { period: string; startsAt: string | null; endsAt: string | null }, now: number): string | null {
    if (q.period === 'daily') return dayKey(now);
    if (q.period === 'weekly') return weekKey(now);
    const from = q.startsAt ? Date.parse(q.startsAt) : -Infinity;
    const to = q.endsAt ? Date.parse(q.endsAt) : Infinity;
    return now >= from && now <= to ? 'custom' : null;
  }

  questProgress(user: string, displayName: string, metric: QuestMetric, by: number): void {
    if (by <= 0) return;
    const now = this.p.now();
    for (const q of this.store.quests()) {
      if (!q.enabled || q.metric !== metric) continue;
      const period = this.periodOf(q, now);
      if (!period) continue;
      const r = this.store.progress(q.id, user, period, by);
      if (r.completedAt !== null || r.progress < q.goal) continue;
      if (!this.store.completeQuest(q.id, user, period, now)) continue;
      const key = `quest:${q.id}:${user}:${period}`;
      if (q.rewardPoints > 0) this.p.ledger.post({ user, displayName, delta: q.rewardPoints, kind: 'reward', idemKey: key, ref: q.id, reason: `Quest: ${q.name}` });
      this.bump(user, 'quests');
      if (q.rewardXp > 0) this.addXp(user, displayName, q.rewardXp, { idemKey: `${key}:xp`, reason: `Quest: ${q.name}` });
      this.emit('community_quest_completed', key, { key: user, name: displayName }, { questId: q.id, questName: q.name, period, rewardPoints: q.rewardPoints, rewardXp: q.rewardXp });
      this.checkBadges(user);
    }
  }

  // --- Guadagno dagli eventi (sottoscrittore durevole) --------------------------------
  /** Idempotente: un evento conta una sola volta anche se consegnato di nuovo. */
  onEvent(e: StreamEvent): void {
    if (e.type === 'stream_online' || e.type === 'stream_offline') return this.liveEvent(e);
    const s = this.settings();
    if (e.test && !s.earning.countTestEvents) return;
    if (e.platform === 'system' && !e.test && e.type !== 'soundboard_played') return;
    if (!e.user?.login) return;
    const now = this.p.now();
    if (++this.seenSincePrune >= 1000) {
      this.seenSincePrune = 0;
      this.store.pruneSeen(now - 7 * 86400_000);
      this.store.prunePresence(now - PRESENCE_RETENTION_MS);
    }
    this.tx(() => {
      if (!this.store.markSeen(e.id, now)) return;
      if (e.type === 'soundboard_played') {
        const key = String(e.data.userKey ?? '');
        if (!key || !this.store.profile(key)) return;
        this.bump(key, 'sounds');
        this.questProgress(key, e.user!.displayName, 'sounds', 1);
        this.checkBadges(key);
        return;
      }
      const platform = e.platform === 'system' ? 'twitch' : e.platform;
      const login = e.user!.login.toLowerCase();
      if (this.p.blocked(platform, login)) return;
      if (s.earning.excludeUsers.some((u) => u.toLowerCase().replace(/^@/, '') === login)) return;
      if (s.earning.platforms.length && !s.earning.platforms.includes(platform)) return;
      const key = userKey(platform, login);
      const name = e.user!.displayName || login;
      if (e.type === 'chat_message') {
        if (e.data.isBot === true || (!CHAT_PLATFORMS.has(platform) && !e.test)) return;
        this.chat(e, s, key, name, now);
        return;
      }
      const b = s.earning.bonuses;
      const xb = s.earning.xpBonuses;
      const bonus: Record<string, [number, number]> = {
        follow: [b.follow, xb.follow],
        sub: [b.sub, xb.sub],
        resub: [b.resub, xb.sub],
        gift_sub: [b.giftSub, xb.sub],
        membership: [b.sub, xb.sub],
        raid: [b.raid, xb.raid],
        bits: [b.bits, 0],
        donation: [b.donation, 0],
        superchat: [b.donation, 0],
        channel_points: [b.channelPoints, 0],
      };
      const pair = bonus[e.type];
      if (!pair || !s.earning.enabled) return;
      const [base, xp] = pair;
      // Solo follow e raid sono moltiplicabili; l'XP mai (M-2, M-3).
      const mult = multiplierFor(e, s.multipliers);
      const pts = base > 0 ? applyMultiplier(base, mult) : base;
      this.store.touch(key, name, now);
      if (pts > 0) {
        const r = this.p.ledger.post({ user: key, displayName: name, delta: pts, kind: 'reward', idemKey: `bonus:${e.id}`, ref: e.type, reason: multiplierReason(`Bonus ${e.type}`, mult) });
        if (r.ok && !r.duplicate) {
          this.bump(key, 'earned', pts);
          this.questProgress(key, name, 'earned', pts);
        }
      }
      if (xp > 0) this.addXp(key, name, xp, { idemKey: `bonusxp:${e.id}`, reason: `Bonus ${e.type}` });
      this.checkBadges(key);
    });
    this.p.notify('profile');
  }

  private chat(e: StreamEvent, s: CommunitySettings, key: string, name: string, now: number) {
    const text = (e.message ?? '').trim();
    const p = this.store.touch(key, name, now);
    this.bump(key, 'messages');
    // Serie di giorni consecutivi con almeno un messaggio.
    const today = dayKey(now);
    if (p.last_day !== today) {
      const yesterday = dayKey(dayStart(now) - 1);
      this.store.setStreak(key, today, p.last_day === yesterday ? p.streak_days + 1 : 1);
    }
    this.questProgress(key, name, 'messages', 1);
    const isCommand = text.startsWith('!');
    if (isCommand) this.questProgress(key, name, 'commands', 1);
    const hash = hashMsg(text);
    const repeated = s.earning.ignoreRepeats && p.last_msg_hash === hash;
    // Permanenza: stessi filtri dell'earning (bot, esclusi e piattaforme già applicati sopra),
    // ma non `minIntervalSec`, che è solo il ritmo dei punti per messaggio.
    if (!(isCommand && s.earning.ignoreCommands) && text.length >= s.earning.minLength && !repeated) this.presence(e, s, key, name);
    const ok =
      s.earning.enabled &&
      s.earning.chatPoints + s.earning.chatXp > 0 &&
      !(isCommand && s.earning.ignoreCommands) &&
      text.length >= s.earning.minLength &&
      !repeated &&
      now - p.last_earn_at >= s.earning.minIntervalSec * 1000;
    if (!ok) {
      this.store.setMsgHash(key, hash);
      this.checkBadges(key);
      return;
    }
    // Moltiplicatore prima del tetto giornaliero (M-6); il tetto resta sul giorno locale del server.
    const mult = multiplierFor(e, s.multipliers);
    let pts = applyMultiplier(s.earning.chatPoints, mult);
    if (s.earning.dailyCap > 0) pts = Math.max(0, Math.min(pts, s.earning.dailyCap - this.p.ledger.sumSince(key, dayStart(now), ['earn'])));
    if (pts > 0) {
      const r = this.p.ledger.post({ user: key, displayName: name, delta: pts, kind: 'earn', idemKey: `earn:${e.id}`, ref: 'chat', reason: multiplierReason('Messaggio in chat', mult) });
      if (r.ok && !r.duplicate) {
        this.bump(key, 'earned', pts);
        this.questProgress(key, name, 'earned', pts);
      }
    }
    this.store.setEarnState(key, now, hash);
    if (s.earning.chatXp > 0) this.addXp(key, name, s.earning.chatXp, { idemKey: `xp:${e.id}`, reason: 'Messaggio in chat' });
    this.checkBadges(key);
  }

  // --- Permanenza (Step 4.4.2, decisioni W-1…W-6) -----------------------------------------
  /**
   * Inizio e fine della live Twitch, salvati su disco anche a permanenza spenta. Mai gli eventi di
   * prova. Una `stream_online` più vecchia della live salvata (consegna in ritardo) non la sostituisce.
   */
  private liveEvent(e: StreamEvent): void {
    if (e.platform !== 'twitch' || e.test) return;
    const at = Date.parse(e.receivedAt);
    if (!Number.isFinite(at)) return;
    const now = this.p.now();
    this.tx(() => {
      if (!this.store.markSeen(e.id, now)) return;
      if (e.type === 'stream_offline') return this.store.endLive('twitch', at, now);
      const occurred = Date.parse(e.occurredAt);
      const start = Number.isFinite(occurred) ? occurred : at;
      const cur = this.store.live('twitch');
      if (cur && (cur.session === `twitch:${start}` || start < cur.started_at)) return;
      this.store.startLive('twitch', `twitch:${start}`, start, now);
    });
  }

  /** Sessione valida per il messaggio all'istante `t`, o null (nessun accredito). */
  private presenceSession(e: StreamEvent, t: number): string | null {
    if (e.platform === 'twitch') {
      const l = this.store.live('twitch');
      if (!l) return null;
      const end = Math.min(l.ended_at ?? Infinity, l.started_at + PRESENCE_LIMITS.maxSessionMs);
      return t >= l.started_at && t < end ? l.session : null;
    }
    if (e.platform === 'youtube') {
      const id = e.data?.liveChatId;
      return typeof id === 'string' && id.length > 0 && id.length <= 200 ? `youtube:${id}` : null;
    }
    return null;
  }

  /**
   * Accredito lazy al messaggio successivo dello stesso utente. Tempi da `receivedAt` (mai l'ora
   * di elaborazione), così una riconsegna dà lo stesso risultato. Gira nella transazione di
   * `onEvent`: presenza, registro e saldo si salvano insieme oppure nessuno dei tre.
   */
  private presence(e: StreamEvent, s: CommunitySettings, key: string, name: string): void {
    const ps = s.presence;
    if (!ps?.enabled || e.test) return;
    const t = Date.parse(e.receivedAt);
    if (!Number.isFinite(t)) return;
    const session = this.presenceSession(e, t);
    if (!session) return;
    const now = this.p.now();
    const day = dayKey(t);
    const row = this.store.presence(key);
    // Fuori ordine (riconsegna tardiva, orologio indietro): nessun accredito, l'ancora resta.
    if (row && t <= row.anchor_at) return;
    if (!row || row.session !== session) {
      // Nuova sessione: il tempo riparte da zero; i punti del giorno restano se il giorno è lo stesso.
      this.store.savePresence({ user: key, session, first_at: t, anchor_at: t, carry_ms: 0, session_points: 0, day, day_points: row?.day === day ? row.day_points : 0, updated_at: now });
      return;
    }
    const next = { ...row, anchor_at: t, updated_at: now, ...(row.day === day ? {} : { day, day_points: 0 }) };
    const gap = t - row.anchor_at;
    // Oltre la soglia di inattività o la durata massima: nessun accredito; il carry già maturato resta.
    if (gap > ps.idleMin * 60_000 || t - row.first_at >= PRESENCE_LIMITS.maxSessionMs) return this.store.savePresence(next);
    const blockMs = PRESENCE_LIMITS.blockMin * 60_000;
    const ms = row.carry_ms + gap;
    const blocks = Math.floor(ms / blockMs);
    next.carry_ms = ms - blocks * blockMs;
    // Tetti propri della permanenza: il tempo oltre il tetto è perso (nessun arretrato).
    const credit = Math.max(0, Math.min(blocks * ps.pointsPerBlock, ps.liveCap - next.session_points, ps.dailyCap - next.day_points));
    if (credit > 0) {
      const r = this.p.ledger.post({ user: key, displayName: name, delta: credit, kind: 'watch', idemKey: `watch:${e.id}`, ref: session, reason: 'Permanenza in chat' });
      if (!r.ok) throw new CommunityError(500, 'presence_failed', 'Accredito della permanenza non riuscito');
      if (!r.duplicate) {
        next.session_points += credit;
        next.day_points += credit;
        this.bump(key, 'earned', credit);
        this.questProgress(key, name, 'earned', credit);
      }
    }
    this.store.savePresence(next);
  }

  // --- Profili e classifiche ------------------------------------------------------------
  profile(user: string): CommunityProfileDto | null {
    const p = this.store.profile(user);
    const points = this.p.ledger.balance(user);
    if (!p && points === 0) return null;
    const l = this.settings().levels;
    const xp = p?.xp ?? 0;
    const level = p?.level ?? 1;
    const badges = this.store.badges();
    return {
      user,
      displayName: p?.display_name ?? user.split(':').pop() ?? user,
      points,
      xp,
      level,
      xpToNext: level >= l.max ? 0 : Math.max(0, xpForLevel(level + 1, l) - xp),
      messages: p?.messages ?? 0,
      earned: p?.earned ?? 0,
      streakDays: p?.streak_days ?? 0,
      quests: p?.quests ?? 0,
      purchases: p?.purchases ?? 0,
      giveawaysWon: p?.giveaways_won ?? 0,
      sounds: p?.sounds ?? 0,
      votes: p?.votes ?? 0,
      firstSeenAt: p?.first_seen_at ?? 0,
      lastSeenAt: p?.last_seen_at ?? 0,
      badges: this.store.userBadges(user).map((ub) => {
        const b = badges.find((x) => x.id === ub.badge_id);
        return { id: ub.badge_id, name: b?.name ?? ub.badge_id, icon: b?.icon ?? '🏅', awardedAt: ub.awarded_at };
      }),
    };
  }

  // --- Shop ------------------------------------------------------------------------
  /**
   * Acquisto di un premio dello Shop. I premi `items` (oggetti dell'inventario, D-67) NON si comprano da
   * qui: sono non rimborsabili dopo la consegna e richiedono una conferma esplicita che si progetta nello
   * Step 4.5.7. Finché non c'è, `community.buy` e ogni altro chiamante li rifiutano senza addebito.
   * Nessun parametro, flag o testo dell'utente può sbloccarli: l'unica via è `buyInventoryReward()`.
   */
  buy(o: BuyInput): BuyResult {
    return this.purchase(o, false);
  }

  /**
   * Percorso interno controllato dei premi `items` (Step 4.5.4): atomico, senza conferma. Non è
   * raggiunto da nessuna sotto-azione, rotta HTTP o comando di chat: il codice di produzione non lo
   * chiama ancora (lo farà lo Step 4.5.7 dopo la conferma legata all'identità, al premio, al prezzo e
   * al contenuto dell'offerta). Un test verifica che nessun altro file di `src` lo citi.
   */
  buyInventoryReward(o: BuyInput): BuyResult {
    return this.purchase(o, true);
  }

  /**
   * Acquisto di un premio `items` dalla chat con conferma esplicita (Step 4.5.7b, D-67, modello A). Chiamato SOLO dalla
   * sotto-azione `community.buy` quando la run è un comando di chat con l'identità autentica dello spettatore e con il
   * testo autentico del comando (`input`).
   * - `!buy <premio>`: presenta un'offerta con codice CASUALE (in memoria, 120 s, una per spettatore e premio): nessun
   *   addebito, riscatto, consegna, scorta o riserva;
   * - `!buy <premio> conferma <codice>`: stessa identità, stesso premio, offerta non scaduta e condizioni invariate →
   *   `buyInventoryReward()` con la chiave idempotente esatta `invc:<codice>`. Un acquisto già completato con quel codice
   *   restituisce l'esito originale anche dopo scadenza, riavvio o modifica del premio (dopo identità e blocco);
   * - un codice sconosciuto, di un altro spettatore o premio, scaduto o non più disponibile è rifiutato senza effetti;
   *   se le condizioni sono cambiate l'offerta è invalidata e se ne presenta una nuova.
   * Un errore di dominio o `busy` non consuma l'offerta. Ritorna `null` se il testo non indica un premio `items`.
   */
  chatInventoryBuy(o: { user: string; displayName: string; item: string; input: string; roles?: string[]; present?: (offer: InventoryOffer, changed: boolean) => boolean }): ChatInventoryBuy | null {
    // `item` è il premio come lo configura la sotto-azione (di norma `%rawInput%`); `input` è il testo autentico del comando.
    const text = o.input.trim();
    const confirm = new RegExp(`^(?:(.*\\S)\\p{White_Space}+)?conferma\\p{White_Space}+(${OFFER_CODE_PATTERN})$`, 'iu');
    const find = (ref: string) => {
      const r = ref.trim().toLowerCase();
      return r ? this.store.items().find((i) => i.id.toLowerCase() === r || i.name.toLowerCase() === r) : undefined;
    };
    const ref = o.item.trim();
    let item = find(ref);
    if (!item) {
      const m = confirm.exec(ref);
      if (m?.[1]) item = find(m[1]);
    }
    const typed = confirm.exec(text);
    const code: string | null = typed ? typed[2]! : null;
    if (!item || item.fulfil.kind !== 'items') return null;
    const inv = this.p.inventory;
    if (!inv) throw new CommunityError(503, 'inventory_unavailable', 'Inventario non disponibile');
    if (!normalizeUser(o.user)) throw new CommunityError(400, 'invalid_user', 'Serve l’identità completa piattaforma:login');
    const [platform, login] = [o.user.split(':')[0]!, o.user.split(':').slice(1).join(':')];
    if (this.p.blocked(platform, login)) throw new CommunityError(403, 'blocked', 'Utente bloccato');
    const present = (changed: boolean): ChatInventoryBuy => {
      if (!item.enabled) throw new CommunityError(404, 'not_found', 'Premio non trovato');
      const roles = o.roles ?? [];
      if (item.roles.length && !item.roles.some((r) => roles.includes(r)) && !roles.includes('broadcaster')) throw new CommunityError(403, 'permission', 'Premio riservato');
      const snap = this.offerSnapshot(item, o.user);
      const draft = this.offers.draft(snap);
      if (o.present && !o.present(draft, changed)) throw new CommunityError(409, 'offer_too_long', 'Offerta troppo lunga per la chat: nessun addebito, nessuna conferma possibile');
      return { kind: 'offer', offer: this.offers.add(draft), changed };
    };
    if (code === null) return present(false);
    // Il premio scritto dallo spettatore deve essere quello configurato: nessuna conferma «per un altro premio».
    const typedItem = typed![1] ? find(typed![1]) : undefined;
    if (typedItem && typedItem.id !== item.id) return { kind: 'rejected', reason: 'invalid' };
    // Acquisto già completato con questo codice: esito originale, senza rivalidare lo stato attuale (D-73: dopo identità e blocco).
    const prior = this.store.redemptionByKey(`invc:${code}`);
    if (prior) {
      if (prior.user !== o.user || prior.itemId !== item.id) return { kind: 'rejected', reason: 'invalid' };
      this.offers.remove(code);
      const delivered = inv.deliveredFor(prior.id);
      return { kind: 'purchased', result: { ok: true, redemption: prior, duplicate: true, ...(delivered.length ? { delivered } : {}) } };
    }
    const found = this.offers.lookup(code);
    if (found.state === 'expired') return { kind: 'rejected', reason: 'expired' };
    if (found.state === 'unknown') return { kind: 'rejected', reason: 'invalid' };
    const offer = found.offer;
    if (offer.user !== o.user || offer.itemId !== item.id) return { kind: 'rejected', reason: 'invalid' };
    if (!item.enabled) {
      this.offers.remove(code);
      return { kind: 'rejected', reason: 'unavailable' };
    }
    if (this.offerSnapshot(item, o.user).conditions !== offer.conditions) {
      this.offers.remove(code);
      return present(true);
    }
    // L'offerta resta valida se l'acquisto fallisce (errore di dominio, `busy`): si consuma solo dopo il commit.
    const result = this.buyInventoryReward({ user: o.user, displayName: o.displayName, item: item.id, roles: o.roles ?? [], input: text, idemKey: `invc:${code}` });
    this.offers.remove(code);
    return { kind: 'purchased', result };
  }

  /** Istantanea canonica dell'offerta attuale di un premio `items` per uno spettatore. */
  private offerSnapshot(item: ShopItem, user: string): Omit<OfferSnapshot, 'code' | 'createdAt' | 'expiresAt'> {
    const inv = this.p.inventory;
    const grants = [...(item.fulfil.grants ?? [])].sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
    const named = grants.map((g) => ({ itemId: g.itemId, name: inv?.availability(user, g.itemId)?.name ?? g.itemId, quantity: g.quantity }));
    const conditions = JSON.stringify(['sf-inv-offer', 1, item.id, item.cost, named.map((g) => [g.itemId, g.name, g.quantity]), item.minLevel, item.perUserLimit, item.perUserWindow, item.cooldownSec, [...item.roles].sort(), item.stock]);
    return { user, itemId: item.id, name: item.name, cost: item.cost, currency: this.settings().currencyName, grants: named, conditions };
  }

  /**
   * Salva un premio dopo aver verificato la configurazione `items` contro il catalogo (D-67): oggetti
   * esistenti per id, attivi se il premio è abilitato, quantità entro i limiti dell'oggetto. La forma
   * (da 1 a 5 oggetti diversi, nessun premio misto) è già garantita da `cleanItem`.
   */
  saveShopItem(i: ShopItem): void {
    if (i.fulfil.kind === 'items') {
      const inv = this.p.inventory;
      if (!inv) throw new CommunityError(503, 'inventory_unavailable', 'Inventario non disponibile');
      const c = inv.checkShopGrants(i.fulfil.grants, { requireActive: i.enabled });
      if (!c.ok) throw new CommunityError(400, 'invalid_input', c.error === 'not_found' ? 'Oggetto inesistente' : c.error === 'disabled' ? 'Oggetto disattivato o archiviato' : c.error === 'limit' ? 'Quantità oltre il limite per utente dell’oggetto' : 'Oggetti del premio non validi');
    } else if (i.fulfil.grants !== undefined) {
      throw new CommunityError(400, 'invalid_input', 'Gli oggetti sono ammessi solo nei premi di tipo oggetti');
    }
    this.store.saveItem(i);
  }

  private purchase(o: BuyInput, allowItems: boolean): BuyResult {
    const ref = o.item.trim().toLowerCase();
    const item = this.store.items().find((i) => i.id.toLowerCase() === ref || i.name.toLowerCase() === ref);
    if (!item || !item.enabled) throw new CommunityError(404, 'not_found', 'Premio non trovato');
    const isItems = item.fulfil.kind === 'items';
    if (isItems && !allowItems) throw new CommunityError(409, 'confirmation_required', 'Questo premio richiede una conferma di acquisto non ancora disponibile');
    // Contratto del percorso items: questo servizio gestisce la transazione dell'acquisto e pubblica
    // l'evento solo dopo il suo commit. Dentro una transazione SQLite aperta da un chiamante esterno
    // il commit effettivo non è osservabile (l'evento uscirebbe prima): rifiutato prima di ogni effetto.
    // (Limite preesistente dei percorsi tradizionali, che non cambia.)
    if (isItems && (this.depth > 0 || this.store.db.health.depth > 0)) throw new CommunityError(409, 'external_transaction', 'L’acquisto di oggetti non può essere eseguito dentro una transazione esterna');
    const inv = this.p.inventory;
    if (isItems && !normalizeUser(o.user)) throw new CommunityError(400, 'invalid_user', 'Serve l’identità completa piattaforma:login');
    if (isItems && !inv) throw new CommunityError(503, 'inventory_unavailable', 'Inventario non disponibile');
    const [platform, login] = o.user.includes(':') ? [o.user.split(':')[0]!, o.user.split(':').slice(1).join(':')] : ['twitch', o.user];
    if (this.p.blocked(platform, login)) throw new CommunityError(403, 'blocked', 'Utente bloccato');
    const roles = o.roles ?? [];
    if (item.roles.length && !item.roles.some((r) => roles.includes(r)) && !roles.includes('broadcaster')) throw new CommunityError(403, 'permission', 'Premio riservato');
    const now = this.p.now();
    const res = this.tx(() => {
      if (o.idemKey) {
        const prev = this.store.redemptionByKey(o.idemKey);
        // Stessa chiave: è un nuovo tentativo solo se utente e premio coincidono; mai il riscatto di un altro premio.
        if (prev && (prev.user !== o.user || prev.itemId !== item.id)) throw new CommunityError(409, 'conflict', 'Conflitto di idempotenza: operazione già registrata con dati diversi');
        if (prev) return { redemption: prev, duplicate: true };
      }
      const prof = this.store.touch(o.user, o.displayName, now);
      if (prof.level < item.minLevel) throw new CommunityError(403, 'level', `Serve il livello ${item.minLevel}`);
      if (item.stock !== null && this.store.activeRedemptions(item.id) >= item.stock) throw new CommunityError(409, 'sold_out', 'Premio esaurito');
      if (item.perUserLimit > 0) {
        const since = item.perUserWindow === 'day' ? dayStart(now) : item.perUserWindow === 'week' ? weekStart(now) : 0;
        if (this.store.activeRedemptions(item.id, o.user, since) >= item.perUserLimit) throw new CommunityError(409, 'limit', 'Limite per utente raggiunto');
      }
      if (item.cooldownSec > 0) {
        const last = this.store.lastRedemption(item.id, o.user);
        if (last !== null && now - last < item.cooldownSec * 1000) throw new CommunityError(429, 'cooldown', `Riprova tra ${Math.ceil((item.cooldownSec * 1000 - (now - last)) / 1000)} s`);
      }
      // D-67: prima i controlli sugli oggetti, poi addebito, riscatto, consegna ed evasione.
      if (isItems) {
        const c = inv!.checkShopGrants(item.fulfil.grants, { requireActive: true });
        if (!c.ok) throw new CommunityError(409, c.error === 'limit' ? 'inventory_limit' : c.error === 'invalid' ? 'invalid_reward' : 'item_unavailable', 'Oggetti del premio non disponibili');
      }
      const id = ulid(now);
      const debit = item.cost > 0 ? this.p.ledger.post({ user: o.user, displayName: o.displayName, delta: -item.cost, kind: 'spend', requireBalance: true, idemKey: `buy:${id}`, ref: item.id, reason: `Shop: ${item.name}` }) : null;
      if (debit && !debit.ok) throw new CommunityError(402, 'insufficient', `Punti insufficienti (servono ${item.cost})`);
      // Un premio `items` nasce già evaso: la consegna è nella stessa transazione e `fulfilAutomatic` non interviene.
      const red: RedemptionDto = { id, itemId: item.id, itemName: item.name, user: o.user, displayName: o.displayName, cost: item.cost, status: isItems ? 'fulfilled' : 'pending', input: (o.input ?? '').slice(0, 200), note: isItems ? 'Oggetti consegnati' : '', ledgerId: debit?.ok ? (debit.entry?.id ?? null) : null, createdAt: now, updatedAt: now, actor: isItems ? 'system' : null };
      if (isItems) {
        // Il contesto si apre PRIMA che la riga del riscatto esista e si chiude nel `finally`: vale solo per
        // questo acquisto (offerta esatta, un solo `now`), mai per un riscatto già registrato.
        const pc = inv!.beginPurchase({ redemptionId: id, shopItemId: item.id, user: o.user, price: item.cost, now, grants: item.fulfil.grants ?? [] });
        if (!pc) throw new CommunityError(500, 'inventory_error', 'Consegna non avviabile');
        try {
          this.store.insertRedemption(red, o.idemKey ?? null);
          for (const g of pc.grants) {
            const r = inv!.purchase(pc, g);
            // Un `ok: false` non annulla da solo la transazione esterna: si interrompe qui (rollback di addebito,
            // riscatto, scorta, profilo, audit e consegne già fatte). `busy` ha già chiesto il drain mirato,
            // che parte dopo la fine della transazione e sopravvive a questo rollback.
            if (!r.ok) throw deliveryError(r.error);
          }
        } finally {
          inv!.endPurchase(pc);
        }
      } else {
        this.store.insertRedemption(red, o.idemKey ?? null);
      }
      this.bump(o.user, 'purchases');
      this.questProgress(o.user, o.displayName, 'purchases', 1);
      this.checkBadges(o.user);
      this.emit('community_redemption', `red:${id}`, { key: o.user, name: o.displayName }, { itemId: item.id, itemName: item.name, cost: item.cost, redemptionId: id, input: red.input });
      return { redemption: red, duplicate: false };
    });
    if (!res.duplicate && !isItems) this.fulfilAutomatic(res.redemption, item.fulfil);
    this.p.notify('redemption', res.redemption.id);
    // Consegne dal dato storico (operazioni `purchase`): valgono anche per un nuovo tentativo, qualunque sia
    // la configurazione attuale del premio e dell'oggetto.
    const delivered = inv ? inv.deliveredFor(res.redemption.id) : [];
    return { ok: true, ...res, redemption: this.store.redemption(res.redemption.id) ?? res.redemption, ...(delivered.length ? { delivered } : {}) };
  }

  private fulfilAutomatic(r: RedemptionDto, f: { kind: string; actionId?: string; soundId?: string }) {
    if (f.kind === 'action' && f.actionId) {
      const run = this.p.runAction(f.actionId, { user: r.displayName, userLogin: r.user.split(':').pop(), userKey: r.user, input: r.input, rawInput: r.input, itemId: r.itemId, itemName: r.itemName, redemptionId: r.id, cost: r.cost }, `community:${r.id}`);
      if (run) this.store.setRedemption(r.id, 'fulfilled', 'Azione avviata', 'system', this.p.now());
      else this.refund(r.id, 'system', 'Azione non trovata: rimborso automatico');
    } else if (f.kind === 'sound' && f.soundId) {
      const out = this.p.playSound?.(f.soundId, { user: r.user, displayName: r.displayName, source: `community:${r.id}` }) ?? { ok: false, reason: 'Soundboard disattivata' };
      if (out.ok) this.store.setRedemption(r.id, 'fulfilled', 'Suono in coda', 'system', this.p.now());
      else this.refund(r.id, 'system', `Suono non riprodotto (${out.reason ?? 'errore'}): rimborso automatico`);
    }
  }

  fulfil(id: string, actor: string, note = ''): RedemptionDto {
    const r = this.store.redemption(id);
    if (!r) throw new CommunityError(404, 'not_found', 'Riscatto non trovato');
    this.assertNotDelivered(id);
    if (r.status !== 'pending') throw new CommunityError(409, 'conflict', 'Il riscatto non è in attesa');
    this.store.setRedemption(id, 'fulfilled', note, actor, this.p.now());
    this.p.audit('community.redemption_fulfilled', id, { item: r.itemName, user: r.user }, actor);
    this.p.notify('redemption', id);
    return this.store.redemption(id)!;
  }

  /**
   * D-67: un riscatto con oggetti consegnati non si rimborsa né si evade di nuovo. La decisione si basa
   * sulle operazioni `purchase` con `ref` = id del riscatto (dato storico immutabile), non sulla
   * configurazione corrente del premio: resta valida se il premio cambia tipo, è modificato o eliminato,
   * e se gli oggetti sono stati usati, trasferiti, revocati o sono scaduti.
   */
  private assertNotDelivered(redemptionId: string): void {
    if (this.p.inventory?.deliveredFor(redemptionId).length) throw new CommunityError(409, 'items_delivered', 'Oggetti già consegnati: il riscatto non è rimborsabile né evadibile. Usa una rettifica esplicita');
  }

  refund(id: string, actor: string, note = ''): RedemptionDto {
    this.tx(() => {
      const r = this.store.redemption(id);
      if (!r) throw new CommunityError(404, 'not_found', 'Riscatto non trovato');
      if (r.status === 'refunded') throw new CommunityError(409, 'conflict', 'Già rimborsato');
      this.assertNotDelivered(id);
      if (r.cost > 0) this.p.ledger.post({ user: r.user, displayName: r.displayName, delta: r.cost, kind: 'refund', idemKey: `refund:${id}`, ref: r.ledgerId, actor, reason: `Rimborso: ${r.itemName}` });
      this.store.setRedemption(id, 'refunded', note, actor, this.p.now());
    });
    const r = this.store.redemption(id)!;
    this.p.audit('community.redemption_refunded', id, { item: r.itemName, user: r.user, cost: r.cost, note }, actor);
    this.p.notify('redemption', id);
    return r;
  }

  // --- Giveaway ------------------------------------------------------------------------
  giveawayDto(g: GiveawayDef): GiveawayDto {
    const entries = this.store.entries(g.id);
    return { ...g, entries: entries.length, tickets: entries.reduce((a, e) => a + e.tickets, 0), drawn: this.store.winners(g.id).map((w) => ({ user: w.user, displayName: w.display_name, drawnAt: w.drawn_at, rerolled: w.rerolled === 1 })) };
  }

  createGiveaway(g: Omit<GiveawayDef, 'id' | 'status' | 'createdAt'>, actor: string): GiveawayDef {
    if (this.store.openGiveaways().length >= COMMUNITY_LIMITS.maxOpenGiveaways) throw new CommunityError(409, 'limit', `Massimo ${COMMUNITY_LIMITS.maxOpenGiveaways} giveaway aperti`);
    const def: GiveawayDef = { ...g, id: ulid(this.p.now()), status: 'open', createdAt: this.p.now() };
    this.store.saveGiveaway(def);
    this.p.audit('community.giveaway_created', def.id, { title: def.title, cost: def.cost, winners: def.winners }, actor);
    this.p.notify('giveaway', def.id);
    return def;
  }

  enterGiveaway(o: { user: string; displayName: string; roles?: string[]; giveawayId?: string }): { ok: boolean; reason?: string; giveaway?: GiveawayDef } {
    const g = o.giveawayId ? this.store.giveaway(o.giveawayId) : this.store.openGiveaways().at(-1) ?? null;
    if (!g || g.status !== 'open') return { ok: false, reason: 'Nessun giveaway aperto' };
    if (g.closesAt && this.p.now() > g.closesAt) return { ok: false, reason: 'Giveaway chiuso' };
    const [platform, login] = [o.user.split(':')[0]!, o.user.split(':').slice(1).join(':')];
    if (this.p.blocked(platform, login)) return { ok: false, reason: 'Utente bloccato' };
    const roles = o.roles ?? [];
    if (g.roles.length && !g.roles.some((r) => roles.includes(r)) && !roles.includes('broadcaster')) return { ok: false, reason: 'Giveaway riservato' };
    const now = this.p.now();
    try {
      return this.tx(() => {
        const prof = this.store.touch(o.user, o.displayName, now);
        if (prof.level < g.minLevel) return { ok: false, reason: `Serve il livello ${g.minLevel}` };
        const tickets = roles.includes('subscriber') ? Math.max(1, g.subscriberTickets) : 1;
        if (!this.store.addEntry(g.id, o.user, o.displayName, tickets, g.cost, now)) return { ok: false, reason: 'Già iscritto' };
        if (g.cost > 0) {
          const r = this.p.ledger.post({ user: o.user, displayName: o.displayName, delta: -g.cost, kind: 'spend', requireBalance: true, idemKey: `gw:${g.id}:${o.user}`, ref: g.id, reason: `Giveaway: ${g.title}` });
          if (!r.ok) throw new CommunityError(402, 'insufficient', `Punti insufficienti (servono ${g.cost})`);
        }
        this.questProgress(o.user, o.displayName, 'giveaways', 1);
        return { ok: true, giveaway: g };
      });
    } catch (e) {
      if (e instanceof CommunityError) return { ok: false, reason: e.message };
      throw e;
    } finally {
      this.p.notify('giveaway', g.id);
    }
  }

  closeGiveaway(id: string, actor: string): GiveawayDef {
    const g = this.store.giveaway(id);
    if (!g) throw new CommunityError(404, 'not_found', 'Giveaway non trovato');
    if (g.status !== 'open') return g;
    this.store.saveGiveaway({ ...g, status: 'closed' });
    this.p.audit('community.giveaway_closed', id, {}, actor);
    this.p.notify('giveaway', id);
    return this.store.giveaway(id)!;
  }

  /** Estrazione pesata per biglietti tra i partecipanti non ancora estratti (crypto.randomInt). */
  drawGiveaway(id: string, actor: string, count?: number): GiveawayDto {
    const g = this.store.giveaway(id);
    if (!g) throw new CommunityError(404, 'not_found', 'Giveaway non trovato');
    if (g.status === 'cancelled') throw new CommunityError(409, 'conflict', 'Giveaway annullato');
    const want = Math.min(Math.max(count ?? g.winners, 1), 50);
    const drawn: string[] = [];
    this.tx(() => {
      const already = new Set(this.store.winners(id).map((w) => w.user.toLowerCase()));
      let pool = this.store.entries(id).filter((e) => !already.has(e.user.toLowerCase()));
      for (let i = 0; i < want && pool.length; i++) {
        const total = pool.reduce((a, e) => a + e.tickets, 0);
        let pick = this.p.random(total);
        const w = pool.find((e) => (pick -= e.tickets) < 0)!;
        pool = pool.filter((e) => e !== w);
        this.store.addWinner(id, w.user, w.display_name, this.p.now());
        this.bump(w.user, 'giveaways_won');
        this.checkBadges(w.user);
        drawn.push(w.user);
        this.emit('community_giveaway_winner', `gwwin:${id}:${w.user}`, { key: w.user, name: w.display_name }, { giveawayId: id, title: g.title });
      }
      this.store.saveGiveaway({ ...g, status: 'drawn' });
    });
    this.p.audit('community.giveaway_drawn', id, { winners: drawn, count: want }, actor);
    this.p.notify('giveaway', id);
    return this.giveawayDto(this.store.giveaway(id)!);
  }

  rerollGiveaway(id: string, user: string, actor: string): GiveawayDto {
    if (!this.store.markRerolled(id, user)) throw new CommunityError(404, 'not_found', 'Vincitore non trovato o già sostituito');
    this.p.audit('community.giveaway_rerolled', id, { replaced: user }, actor);
    return this.drawGiveaway(id, actor, 1);
  }

  cancelGiveaway(id: string, actor: string): GiveawayDef {
    const g = this.store.giveaway(id);
    if (!g) throw new CommunityError(404, 'not_found', 'Giveaway non trovato');
    if (g.status === 'cancelled') return g;
    let refunded = 0;
    this.tx(() => {
      for (const e of this.store.entries(id)) {
        if (e.paid > 0) {
          const r = this.p.ledger.post({ user: e.user, displayName: e.display_name, delta: e.paid, kind: 'refund', idemKey: `gwrefund:${id}:${e.user}`, ref: id, actor, reason: `Giveaway annullato: ${g.title}` });
          if (r.ok && !r.duplicate) refunded++;
        }
      }
      this.store.saveGiveaway({ ...g, status: 'cancelled' });
    });
    this.p.audit('community.giveaway_cancelled', id, { refunded }, actor);
    this.p.notify('giveaway', id);
    return this.store.giveaway(id)!;
  }

  // --- Sondaggi ----------------------------------------------------------------------
  pollDto(p: PollDef): PollDto {
    const votes = this.store.tally(p.id, p.options.length);
    return { ...p, votes, total: votes.reduce((a, b) => a + b, 0) };
  }

  createPoll(question: string, options: string[], durationSec: number | null, actor: string): PollDef {
    if (this.store.openPolls().length >= COMMUNITY_LIMITS.maxOpenPolls) throw new CommunityError(409, 'limit', `Massimo ${COMMUNITY_LIMITS.maxOpenPolls} sondaggi aperti`);
    const opts = options.map((o) => o.trim().slice(0, 80)).filter(Boolean).slice(0, COMMUNITY_LIMITS.maxOptions);
    if (opts.length < 2) throw new CommunityError(400, 'invalid_input', 'Servono almeno due opzioni');
    const now = this.p.now();
    const p: PollDef = { id: ulid(now), question: question.trim().slice(0, 200), options: opts, status: 'open', createdAt: now, closesAt: durationSec ? now + durationSec * 1000 : null };
    this.store.savePoll(p);
    this.p.audit('community.poll_created', p.id, { question: p.question, options: opts.length }, actor);
    this.p.notify('poll', p.id);
    return p;
  }

  vote(o: { user: string; displayName: string; option: number; pollId?: string }): { ok: boolean; reason?: string } {
    const p = o.pollId ? this.store.poll(o.pollId) : this.store.openPolls().at(-1) ?? null;
    if (!p || p.status !== 'open' || (p.closesAt && this.p.now() > p.closesAt)) return { ok: false, reason: 'Nessun sondaggio aperto' };
    const idx = Math.trunc(o.option) - 1;
    if (!(idx >= 0 && idx < p.options.length)) return { ok: false, reason: `Scegli un numero da 1 a ${p.options.length}` };
    const [platform, login] = [o.user.split(':')[0]!, o.user.split(':').slice(1).join(':')];
    if (this.p.blocked(platform, login)) return { ok: false, reason: 'Utente bloccato' };
    const ok = this.tx(() => {
      this.store.touch(o.user, o.displayName, this.p.now());
      if (!this.store.vote(p.id, o.user, idx, this.p.now())) return false;
      this.bump(o.user, 'votes');
      this.questProgress(o.user, o.displayName, 'votes', 1);
      this.checkBadges(o.user);
      return true;
    });
    this.p.notify('poll', p.id);
    return ok ? { ok: true } : { ok: false, reason: 'Hai già votato' };
  }

  closePoll(id: string, actor: string): PollDto {
    const p = this.store.poll(id);
    if (!p) throw new CommunityError(404, 'not_found', 'Sondaggio non trovato');
    if (p.status === 'open') {
      this.tx(() => {
        this.store.savePoll({ ...p, status: 'closed' });
        const dto = this.pollDto({ ...p, status: 'closed' });
        const best = Math.max(...dto.votes);
        const winners = dto.options.filter((_, i) => dto.votes[i] === best && best > 0);
        this.emit('community_poll_closed', `poll:${id}`, null, { pollId: id, question: p.question, winner: winners.join(' / '), total: dto.total, results: dto.options.map((o, i) => `${o}: ${dto.votes[i]}`).join(' · ') });
      });
      this.p.audit('community.poll_closed', id, {}, actor);
      this.p.notify('poll', id);
    }
    return this.pollDto(this.store.poll(id)!);
  }

  // --- Giochi (solo punti virtuali, D-40) ----------------------------------------------
  play(o: { user: string; displayName: string; game: GameKind; bet: number; choice: string; idemKey?: string | null }): GameResult {
    const g = this.settings().games;
    const base = { game: o.game, bet: Math.trunc(o.bet), choice: o.choice, outcome: '', win: false, payout: 0, balance: this.p.ledger.balance(o.user) };
    const fail = (reason: string): GameResult => ({ ok: false, reason, ...base });
    // Nuovo tentativo della stessa giocata (G-1): chiave esatta della puntata, prima di ogni altro
    // controllo (cooldown, limite di perdita) e senza mai un nuovo lancio.
    if (o.idemKey) {
      const replay = this.replayGame(o.user, o.game, o.idemKey, base);
      if (replay) return replay;
    }
    if (!g.enabled || (o.game === 'dice' && !g.dice) || (o.game === 'roulette' && !g.roulette)) return fail('Giochi disattivati');
    if (!Number.isFinite(o.bet) || base.bet < g.minBet || base.bet > g.maxBet) return fail(`Puntata tra ${g.minBet} e ${g.maxBet}`);
    const [platform, login] = [o.user.split(':')[0]!, o.user.split(':').slice(1).join(':')];
    if (this.p.blocked(platform, login)) return fail('Utente bloccato');
    const choice = o.choice.trim().toLowerCase();
    let wins: (n: number) => boolean;
    let mult: number;
    if (o.game === 'dice') {
      const n = Number(choice);
      if (!Number.isInteger(n) || n < 1 || n > 6) return fail('Scegli un numero da 1 a 6');
      wins = (x) => x === n;
      mult = 6;
    } else {
      const red = new Set<number>(ROULETTE_RED);
      const alias: Record<string, (x: number) => boolean> = { red: (x) => red.has(x), rosso: (x) => red.has(x), black: (x) => x > 0 && !red.has(x), nero: (x) => x > 0 && !red.has(x), even: (x) => x > 0 && x % 2 === 0, pari: (x) => x > 0 && x % 2 === 0, odd: (x) => x % 2 === 1, dispari: (x) => x % 2 === 1 };
      const num = /^\d{1,2}$/.test(choice) ? Number(choice) : NaN;
      if (alias[choice]) {
        wins = alias[choice]!;
        mult = 2;
      } else if (Number.isInteger(num) && num >= 0 && num <= 36) {
        wins = (x) => x === num;
        mult = 36;
      } else return fail('Scegli rosso, nero, pari, dispari o un numero da 0 a 36');
    }
    const now = this.p.now();
    if (g.cooldownSec > 0) {
      const last = this.p.ledger.list({ user: o.user, kind: 'game', limit: 1 })[0];
      if (last && now - last.createdAt < g.cooldownSec * 1000) return fail(`Riprova tra ${Math.ceil((g.cooldownSec * 1000 - (now - last.createdAt)) / 1000)} s`);
    }
    if (g.dailyLossCap > 0) {
      const net = this.p.ledger.sumSince(o.user, dayStart(now), ['game']);
      if (-net + base.bet > g.dailyLossCap) return fail('Limite giornaliero di perdita raggiunto');
    }
    const id = o.idemKey ?? ulid(now);
    return this.tx(() => {
      const bet = this.p.ledger.post({ user: o.user, displayName: o.displayName, delta: -base.bet, kind: 'game', requireBalance: true, idemKey: `game:${id}:bet`, ref: o.game, reason: `${o.game}: puntata su ${choice}` });
      if (!bet.ok) return fail('Punti insufficienti');
      // Difesa nella transazione: una puntata già registrata non porta mai a un nuovo lancio né a una vincita.
      if (bet.duplicate) return this.replayGame(o.user, o.game, id, base) ?? fail('Giocata già registrata');
      const roll = o.game === 'dice' ? this.p.random(6) + 1 : this.p.random(37);
      const win = wins(roll);
      const outcome = o.game === 'dice' ? String(roll) : `${roll} ${roll === 0 ? 'verde' : new Set<number>(ROULETTE_RED).has(roll) ? 'rosso' : 'nero'}`;
      let balance = bet.balance;
      const payout = win ? base.bet * mult : 0;
      if (win) balance = this.p.ledger.post({ user: o.user, displayName: o.displayName, delta: payout, kind: 'game', idemKey: `game:${id}:win`, ref: o.game, reason: `${o.game}: vincita (${outcome})` }).balance;
      return { ok: true, game: o.game, bet: base.bet, choice, outcome, win, payout, balance };
    });
  }

  /**
   * Esito di una giocata già registrata con la chiave `key`, ricostruito dalle sue righe del
   * registro (puntata ed eventuale vincita, scritte nella stessa transazione). null se la puntata non
   * esiste. Vincita dichiarata solo se la riga di vincita esiste; l'esito testuale è ricostruibile
   * solo per le vincite (la riga di puntata non lo contiene). Dati diversi: conflitto, nessun effetto.
   */
  private replayGame(user: string, game: GameKind, key: string, base: Omit<GameResult, 'ok' | 'reason'>): GameResult | null {
    const bet = this.p.ledger.entryByKey(`game:${key}:bet`);
    if (!bet) return null;
    if (bet.user !== user || bet.ref !== game || bet.delta !== -base.bet) return { ok: false, reason: 'Conflitto di idempotenza: giocata già registrata con dati diversi', conflict: true, ...base };
    const win = this.p.ledger.entryByKey(`game:${key}:win`);
    const won = win !== null && win.user === user && win.delta > 0;
    const outcome = won ? (/\(([^()]*)\)$/.exec(win.reason)?.[1] ?? '') : '';
    return { ...base, ok: true, duplicate: true, outcome, win: won, payout: won ? win.delta : 0, balance: this.p.ledger.balance(user) };
  }
}
