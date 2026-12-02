import {
  CREATOR_LIMITS,
  type CreatorOverlayState,
  type CreatorSettings,
  type GoalDef,
  type GoalDto,
  type GoalMetric,
  type NowPlaying,
  type StreamEvent,
  type SupporterDto,
  type SupporterPeriod,
} from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { EventInput } from '../../core/events/bus.ts';
import type { LedgerEntry } from '../automation/ledger.ts';
import { type CreatorStore, type GoalState, hourBucket } from './store.ts';

/**
 * Logica del modulo Creator (M5, docs/M5_ARCHITECTURE.md §4.2).
 *
 * - Gli obiettivi si aggiornano evento per evento (nessuna scansione della tabella events nel
 *   percorso caldo). Il valore completo si ricalcola solo alla creazione, al cambio di periodo o
 *   con "Ricalcola"; gli eventi fino all'ultimo id presente (`baselineEvent`, ULID monotoni) sono
 *   già inclusi: nessun evento si perde o si conta due volte, nemmeno nello stesso millisecondo.
 * - Idempotenza: ogni evento e ogni movimento del registro punti si conta una volta sola
 *   (`creator_seen`), anche se l'Event Bus lo riconsegna dopo un riavvio.
 * - I traguardi scattano una volta per epoca; azzerare l'obiettivo apre un'epoca nuova.
 * - Gli eventi pubblicati (traguardo, obiettivo raggiunto, avanzamento) portano `__chain`:
 *   un'azione M2 che modifica un obiettivo da un trigger di obiettivo non può ripetersi all'infinito.
 */

export class CreatorError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface CreatorPorts {
  db: Database;
  publish(e: EventInput): void;
  /** Almeno un trigger attivo di questo tipo (evita eventi di avanzamento inutili sul bus). */
  hasTrigger(type: string): boolean;
  notify(topic: 'goal' | 'supporters' | 'now_playing' | 'profile' | 'settings', id?: string): void;
  /** Lo stato degli overlay va ricalcolato (debounce dello Studio). */
  refreshOverlays(): void;
  /** Compito singolo nello Scheduler unico (D-57: aggiornamento rinviato di una classifica). Assente negli script di misura. */
  later?(delayMs: number, fn: () => void): void;
  now(): number;
}

/** Catene di eventi Creator → azione → Creator oltre questo limite vengono interrotte. */
export const MAX_CREATOR_CHAIN = 16;
const SEEN_RETENTION_MS = 8 * 86400_000;
/**
 * D-57: una classifica i cui dati sono cambiati si ricalcola per gli overlay al massimo una volta ogni 10 s
 * per periodo (protezione contro query ripetute durante le raffiche); il valore aggiornato arriva comunque,
 * con un unico compito rinviato nello Scheduler. Cancellazioni e cambi d'impostazioni valgono subito.
 */
export const RANKING_MIN_GAP_MS = 10_000;
/** Righe tenute in cache per periodo: quelle che mostrano il widget, la sotto-azione e la dashboard (≤ 10). */
export const RANKING_SIZE = 10;
const LONG_PERIODS = ['week', 'month', 'all'] as const;

/** Quanto vale un evento per una metrica (0 = non conta). */
export function contribution(metric: GoalMetric, e: Pick<StreamEvent, 'type' | 'amount' | 'data'>, currency: string | null): number {
  switch (metric) {
    case 'follows':
      return e.type === 'follow' ? 1 : 0;
    case 'subs':
      if (e.type === 'sub' || e.type === 'resub' || e.type === 'membership') return 1;
      if (e.type === 'gift_sub') return Math.max(1, Math.trunc(Number(e.data.count ?? 1)) || 1);
      return 0;
    case 'donations':
      if ((e.type !== 'donation' && e.type !== 'superchat') || !e.amount || !currency) return 0;
      return e.amount.currency.toUpperCase() === currency.toUpperCase() ? e.amount.value : 0;
    case 'bits':
      return e.type === 'bits' ? (e.amount?.value ?? Number(e.data.bits ?? 0)) : 0;
    default:
      return 0;
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const iso = (ms: number) => new Date(ms).toISOString();

export class CreatorService {
  readonly store: CreatorStore;
  private readonly p: CreatorPorts;
  private pending: EventInput[] = [];
  private depth = 0;
  private seenSincePrune = 0;
  private supportersDirty = true;
  private supportersCache: CreatorOverlayState['supporters'] = [];
  /** Classifica della live corrente in memoria (solo gli utenti di questa live), aggiornata per evento. */
  private streamTotals: Map<string, Omit<SupporterDto, 'score'>> | null = null;
  /**
   * D-57: classifiche calcolate in SQL solo su richiesta (un overlay connesso che le mostra, la sotto-azione,
   * la dashboard) e condivise fra tutti tramite questa cache. Una voce vale finché non cambiano i dati
   * (`rankVersion`) e l'inizio del periodo (`from`, ora UTC del bucket).
   */
  private rankings = new Map<SupporterPeriod, { version: number; from: string; at: number; list: SupporterDto[] }>();
  private rankVersion = 0;
  private rankRefreshPending = false;
  /** Classifiche lunghe chieste dall'ultima lettura degli overlay (cambia → si ricalcola lo stato). */
  private longNeedKey = '';

  constructor(store: CreatorStore, ports: CreatorPorts) {
    this.store = store;
    this.p = ports;
  }

  private tx<T>(fn: () => T): T {
    const outer = this.depth === 0;
    this.depth++;
    try {
      const out = this.p.db.transaction(fn);
      this.depth--;
      if (outer) this.flush();
      return out;
    } catch (e) {
      this.depth--;
      if (outer) {
        this.pending = [];
        // La transazione è stata annullata: la cache in memoria potrebbe essere avanti.
        this.store.invalidate();
      }
      throw e;
    }
  }
  private flush() {
    const list = this.pending;
    this.pending = [];
    for (const e of list) this.p.publish(e);
  }

  settings(): CreatorSettings {
    return this.store.settings();
  }

  // --- Periodo -------------------------------------------------------------------------
  /** Inizio e fine della finestra di conteggio (ISO); null = senza limite. */
  window(d: GoalDef, createdAt: string): { from: string | null; to: string | null } {
    switch (d.period) {
      case 'stream':
        return { from: this.store.streamStart() ?? createdAt, to: null };
      case 'since':
        return { from: d.startsAt, to: null };
      case 'range':
        return { from: d.startsAt, to: d.endsAt };
      default:
        return { from: null, to: null };
    }
  }
  private inWindow(g: GoalState, at: string): boolean {
    const w = this.window(g.def, g.createdAt);
    return (!w.from || at >= w.from) && (!w.to || at <= w.to);
  }
  active(g: GoalState, now = this.p.now()): boolean {
    return g.def.enabled && this.inWindow(g, iso(now));
  }

  dto(g: GoalState): GoalDto {
    return { ...g.def, value: round2(g.value), milestonesHit: g.milestonesHit, reachedAt: g.reachedAt, epoch: g.epoch, active: this.active(g), updatedAt: g.updatedAt };
  }
  goals(): GoalDto[] {
    return this.store.goals().map((g) => this.dto(g));
  }

  // --- Ricalcolo dalla cronologia -----------------------------------------------------
  /** Valore completo del periodo, dalla tabella events (o dal registro punti), fino agli id `heads`. */
  computeValue(d: GoalDef, createdAt: string, heads: { event: string; ledger: string }): number {
    const w = this.window(d, createdAt);
    const countTest = this.settings().goals.countTestEvents;
    if (d.metric === 'custom') return 0;
    if (d.metric === 'points') {
      const from = w.from ? Date.parse(w.from) : 0;
      const to = w.to ? Date.parse(w.to) : Number.MAX_SAFE_INTEGER;
      return (
        this.p.db.get<{ s: number | null }>("SELECT SUM(delta) AS s FROM points_ledger WHERE currency = 'points' AND delta > 0 AND kind IN ('earn','reward') AND created_at >= ? AND created_at <= ? AND id <= ?", [from, to, heads.ledger])?.s ?? 0
      );
    }
    const where: string[] = ['id <= ?'];
    const params: (string | number)[] = [heads.event];
    if (!countTest) where.push('is_test = 0');
    if (w.from) {
      where.push('occurred_at >= ?');
      params.push(w.from);
    }
    if (w.to) {
      where.push('occurred_at <= ?');
      params.push(w.to);
    }
    let expr: string;
    switch (d.metric) {
      case 'follows':
        expr = "SUM(type = 'follow')";
        break;
      case 'subs':
        expr = "SUM(CASE WHEN type IN ('sub','resub','membership') THEN 1 WHEN type = 'gift_sub' THEN MAX(1, COALESCE(CAST(json_extract(data, '$.count') AS INTEGER), 1)) ELSE 0 END)";
        break;
      case 'donations':
        expr = "SUM(CASE WHEN type IN ('donation','superchat') AND UPPER(amount_currency) = ? THEN amount_value ELSE 0 END)";
        params.unshift((d.currency ?? '').toUpperCase());
        break;
      default:
        expr = "SUM(CASE WHEN type = 'bits' THEN COALESCE(amount_value, 0) ELSE 0 END)";
    }
    return this.p.db.get<{ s: number | null }>(`SELECT ${expr} AS s FROM events WHERE ${where.join(' AND ')}`, params)?.s ?? 0;
  }

  /** Crea o aggiorna un obiettivo. Se cambiano metrica, periodo o valuta il valore si ricalcola. */
  saveGoal(d: GoalDef, by: string): GoalDto {
    return this.tx(() => {
      const now = iso(this.p.now());
      const prev = this.store.goal(d.id);
      if (!prev && this.store.goals().length >= CREATOR_LIMITS.maxGoals) throw new CreatorError(400, 'invalid_input', `Massimo ${CREATOR_LIMITS.maxGoals} obiettivi`);
      const createdAt = prev?.createdAt ?? now;
      const recount = !prev || prev.def.metric !== d.metric || prev.def.period !== d.period || prev.def.startsAt !== d.startsAt || prev.def.endsAt !== d.endsAt || (prev.def.currency ?? '') !== (d.currency ?? '');
      const g: GoalState = prev
        ? { ...prev, def: d, updatedAt: now }
        : { def: d, value: 0, epoch: 0, milestonesHit: [], reachedAt: null, baselineEvent: '', baselineLedger: '', createdAt, updatedAt: now };
      if (recount) {
        const heads = this.store.heads();
        g.value = this.computeValue(d, createdAt, heads);
        g.baselineEvent = heads.event;
        g.baselineLedger = heads.ledger;
        // I traguardi già superati dalla cronologia si segnano senza far partire ricompense arretrate.
        g.milestonesHit = d.milestones.filter((m) => m <= g.value);
        g.reachedAt = g.value >= d.target ? (prev?.reachedAt ?? now) : null;
      } else {
        g.milestonesHit = g.milestonesHit.filter((m) => d.milestones.includes(m));
        if (g.reachedAt && g.value < d.target) g.reachedAt = null;
      }
      this.store.putGoal(g);
      if (recount) this.store.log({ goalId: d.id, kind: 'recount', value: g.value, delta: null, by, at: now });
      this.p.notify('goal', d.id);
      this.p.refreshOverlays();
      return this.dto(g);
    });
  }

  deleteGoal(id: string): boolean {
    const ok = this.store.deleteGoal(id);
    if (ok) {
      this.p.notify('goal', id);
      this.p.refreshOverlays();
    }
    return ok;
  }

  recount(id: string, by: string): GoalDto {
    return this.tx(() => {
      const g = this.must(id);
      const now = iso(this.p.now());
      if (g.def.metric === 'custom') throw new CreatorError(409, 'not_countable', 'Un obiettivo personalizzato non ha una cronologia da ricalcolare');
      const heads = this.store.heads();
      g.value = this.computeValue(g.def, g.createdAt, heads);
      g.baselineEvent = heads.event;
      g.baselineLedger = heads.ledger;
      g.milestonesHit = [...new Set([...g.milestonesHit, ...g.def.milestones.filter((m) => m <= g.value)])].sort((a, b) => a - b);
      if (!g.reachedAt && g.value >= g.def.target) g.reachedAt = now;
      g.updatedAt = now;
      this.store.putGoal(g);
      this.store.log({ goalId: id, kind: 'recount', value: g.value, delta: null, by, at: now });
      this.p.notify('goal', id);
      this.p.refreshOverlays();
      return this.dto(g);
    });
  }

  private must(id: string): GoalState {
    const g = this.store.goal(id);
    if (!g) throw new CreatorError(404, 'not_found', 'Obiettivo non trovato');
    return g;
  }

  /** Avanzamento: aggiorna il valore e prepara gli eventi dei traguardi superati. */
  private advance(g: GoalState, delta: number, chain: number, at: string, why: { by?: string | null; kind?: 'adjust' } = {}): void {
    const before = g.value;
    g.value = Math.max(0, round2(g.value + delta));
    g.updatedAt = at;
    if (g.value === before && !why.kind) return;
    const base = { goalId: g.def.id, goalName: g.def.name, metric: g.def.metric, target: g.def.target, value: round2(g.value), previous: round2(before), percent: g.def.target > 0 ? Math.min(100, Math.floor((g.value / g.def.target) * 100)) : 0, epoch: g.epoch, __chain: chain };
    for (const m of g.def.milestones) {
      if (m > before && m <= g.value && !g.milestonesHit.includes(m)) {
        g.milestonesHit.push(m);
        this.store.log({ goalId: g.def.id, kind: 'milestone', value: g.value, delta: m, by: why.by ?? null, at });
        this.pending.push({ platform: 'system', type: 'creator_goal_milestone', sourceId: `goal:${g.def.id}:${g.epoch}:m:${m}`, data: { ...base, milestone: m } });
      }
    }
    g.milestonesHit.sort((a, b) => a - b);
    if (!g.reachedAt && g.value >= g.def.target) {
      g.reachedAt = at;
      this.store.log({ goalId: g.def.id, kind: 'reached', value: g.value, delta: null, by: why.by ?? null, at });
      this.pending.push({ platform: 'system', type: 'creator_goal_reached', sourceId: `goal:${g.def.id}:${g.epoch}:reached`, data: base });
    }
    if (g.value !== before && this.p.hasTrigger('creator_goal_progress')) this.pending.push({ platform: 'system', type: 'creator_goal_progress', data: base });
    if (why.kind) this.store.log({ goalId: g.def.id, kind: why.kind, value: g.value, delta, by: why.by ?? null, at });
    this.store.putProgress(g);
  }

  /** Correzione manuale o da azione (registrata). Negativa: i traguardi già scattati restano. */
  adjust(id: string, delta: number, by: string, chain = 0): GoalDto {
    if (chain > MAX_CREATOR_CHAIN) throw new CreatorError(409, 'recursion', `Catena di obiettivi troppo lunga (${MAX_CREATOR_CHAIN}): possibile ricorsione`);
    if (!Number.isFinite(delta) || Math.abs(delta) > CREATOR_LIMITS.maxTarget) throw new CreatorError(400, 'invalid_input', 'Valore non valido');
    return this.tx(() => {
      const g = this.must(id);
      this.advance(g, delta, chain + 1, iso(this.p.now()), { by, kind: 'adjust' });
      this.p.notify('goal', id);
      this.p.refreshOverlays();
      return this.dto(g);
    });
  }

  /** Azzera (nuova epoca): i traguardi potranno scattare di nuovo. */
  reset(id: string, by: string, chain = 0): GoalDto {
    if (chain > MAX_CREATOR_CHAIN) throw new CreatorError(409, 'recursion', `Catena di obiettivi troppo lunga (${MAX_CREATOR_CHAIN}): possibile ricorsione`);
    return this.tx(() => {
      const g = this.must(id);
      this.resetState(g, by);
      this.p.notify('goal', id);
      this.p.refreshOverlays();
      return this.dto(g);
    });
  }
  private resetState(g: GoalState, by: string) {
    const now = iso(this.p.now());
    g.value = 0;
    g.epoch++;
    g.milestonesHit = [];
    g.reachedAt = null;
    g.updatedAt = now;
    this.store.putGoal(g);
    this.store.log({ goalId: g.def.id, kind: 'reset', value: 0, delta: null, by, at: now });
  }

  // --- Eventi -------------------------------------------------------------------------
  onEvent(e: StreamEvent): void {
    const s = this.settings();
    const now = this.p.now();
    if (++this.seenSincePrune >= 1000) {
      this.seenSincePrune = 0;
      this.store.pruneSeen(now - SEEN_RETENTION_MS);
    }
    const relevant = e.type === 'stream_online' || ['follow', 'sub', 'resub', 'gift_sub', 'membership', 'donation', 'superchat', 'bits'].includes(e.type);
    if (!relevant) return;
    let changed = false;
    let support = false;
    this.tx(() => {
      if (!this.store.markSeen(`ev:${e.id}`, now)) return;
      if (e.type === 'stream_online') {
        if (e.test) return;
        this.store.setStreamStart(e.occurredAt);
        this.streamTotals = new Map();
        for (const g of this.store.goals()) if (g.def.period === 'stream') this.resetState(g, 'stream_online');
        changed = true;
        support = true;
        return;
      }
      if (!e.test || s.goals.countTestEvents) {
        for (const g of this.store.goals()) {
          if (!g.def.enabled || g.def.metric === 'custom' || g.def.metric === 'points') continue;
          if (e.id <= g.baselineEvent) continue;
          if (!this.inWindow(g, e.occurredAt)) continue;
          const v = contribution(g.def.metric, e, g.def.currency);
          if (!v) continue;
          this.advance(g, v, Number(e.data.__chain ?? 0) + 1, iso(now));
          changed = true;
        }
      }
      if ((!e.test || s.supporters.countTestEvents) && e.user?.login) support = this.addSupport(e, now) || support;
    });
    if (changed) this.p.notify('goal');
    if (support) {
      this.supportersDirty = true;
      this.rankVersion++;
      this.p.notify('supporters');
    }
    if (changed || support) this.p.refreshOverlays();
  }

  /** Movimento del registro punti (M4): conta per gli obiettivi `points` (punti guadagnati). */
  onLedger(entry: LedgerEntry): void {
    if (entry.currency !== 'points' || entry.delta <= 0 || !['earn', 'reward'].includes(entry.kind)) return;
    if (!this.store.goals().some((g) => g.def.enabled && g.def.metric === 'points')) return;
    let changed = false;
    const now = this.p.now();
    this.tx(() => {
      if (!this.store.markSeen(`ledger:${entry.id}`, now)) return;
      const at = iso(entry.createdAt);
      for (const g of this.store.goals()) {
        if (!g.def.enabled || g.def.metric !== 'points' || entry.id <= g.baselineLedger || !this.inWindow(g, at)) continue;
        this.advance(g, entry.delta, 1, iso(now));
        changed = true;
      }
    });
    if (changed) {
      this.p.notify('goal');
      this.p.refreshOverlays();
    }
  }

  // --- Supporter ----------------------------------------------------------------------
  private addSupport(e: StreamEvent, now: number): boolean {
    const platform = e.platform === 'system' ? 'twitch' : e.platform;
    const user = `${platform}:${e.user!.login.toLowerCase()}`;
    const name = e.user!.displayName || e.user!.login;
    const bucket = hourBucket(Date.parse(e.occurredAt) || now);
    let c: { currency?: string; amount?: number; bits?: number; subs?: number; gifts?: number };
    switch (e.type) {
      case 'donation':
      case 'superchat':
        if (!e.amount || e.amount.value <= 0) return false;
        c = { currency: e.amount.currency.toUpperCase(), amount: e.amount.value };
        break;
      case 'bits':
        c = { bits: Math.max(0, Math.trunc(e.amount?.value ?? Number(e.data.bits ?? 0))) };
        break;
      case 'sub':
      case 'resub':
      case 'membership':
        c = { subs: 1 };
        break;
      case 'gift_sub':
        c = { gifts: Math.max(1, Math.trunc(Number(e.data.count ?? 1)) || 1) };
        break;
      default:
        return false;
    }
    this.store.addSupport(user, name, bucket, c);
    // Classifica della live in memoria: aggiornata solo se già caricata e se l'evento è della live.
    if (this.streamTotals && bucket >= this.fromBucket('stream', now)) {
      const t = this.streamTotals.get(user) ?? { user, displayName: name, donations: {}, bits: 0, subs: 0, gifts: 0 };
      t.displayName = name;
      if (c.currency && c.amount) t.donations[c.currency] = round2((t.donations[c.currency] ?? 0) + c.amount);
      t.bits += c.bits ?? 0;
      t.subs += c.subs ?? 0;
      t.gifts += c.gifts ?? 0;
      this.streamTotals.set(user, t);
    }
    return true;
  }

  private scoreOf(s: Omit<SupporterDto, 'score'>, set: CreatorSettings['supporters']): number {
    const w = set.weights;
    return round2((s.donations[set.currency.toUpperCase()] ?? 0) * w.donationUnit + (s.bits / 100) * w.bitsPer100 + s.subs * w.sub + s.gifts * w.gift);
  }

  fromBucket(period: SupporterPeriod, now = this.p.now()): string {
    const retention = hourBucket(now - this.settings().supporters.retentionDays * 86400_000);
    let b: string;
    switch (period) {
      case 'stream': {
        const s = this.store.streamStart();
        b = s ? hourBucket(Date.parse(s)) : hourBucket(now - 86400_000);
        break;
      }
      case 'week':
        b = hourBucket(now - 7 * 86400_000);
        break;
      case 'month':
        b = hourBucket(now - 30 * 86400_000);
        break;
      default:
        b = retention;
    }
    return b > retention ? b : retention;
  }

  /** Dashboard, API e sotto-azione: dati sempre aggiornati; senza cambiamenti nessuna nuova query (D-57). */
  topSupporters(period: SupporterPeriod, limit = 10): SupporterDto[] {
    return this.ranking(period, limit, false).list;
  }

  /**
   * Classifica di un periodo dalla cache condivisa. Oltre `RANKING_SIZE` righe la query è diretta. Con
   * `allowStale` (solo overlay) una voce cambiata da meno di `RANKING_MIN_GAP_MS` resta in uso e si
   * programma un solo aggiornamento al termine dell'intervallo.
   */
  private ranking(period: SupporterPeriod, limit: number, allowStale: boolean): { list: SupporterDto[]; stale: boolean } {
    const set = this.settings().supporters;
    const now = this.p.now();
    const from = this.fromBucket(period, now);
    const query = (n: number) => this.store.topSupporters(from, set.currency.toUpperCase(), set.weights, n);
    if (limit > RANKING_SIZE) return { list: query(limit), stale: false };
    const e = this.rankings.get(period);
    if (e && e.version === this.rankVersion && e.from === from) return { list: e.list.slice(0, limit), stale: false };
    if (allowStale && e && now - e.at < RANKING_MIN_GAP_MS) {
      this.refreshLater(e.at + RANKING_MIN_GAP_MS - now);
      return { list: e.list.slice(0, limit), stale: true };
    }
    const list = query(RANKING_SIZE);
    this.rankings.set(period, { version: this.rankVersion, from, at: now, list });
    return { list: list.slice(0, limit), stale: false };
  }

  private refreshLater(delayMs: number): void {
    if (this.rankRefreshPending || !this.p.later) return;
    this.rankRefreshPending = true;
    this.p.later(Math.max(1, delayMs), () => {
      this.rankRefreshPending = false;
      this.supportersDirty = true;
      this.p.refreshOverlays();
    });
  }

  /** Cancellazione automatica: i bucket più vecchi della conservazione configurata. */
  pruneSupporters(): number {
    const n = this.store.pruneSupporters(hourBucket(this.p.now() - this.settings().supporters.retentionDays * 86400_000));
    if (n) {
      this.invalidateSupporters();
      this.p.refreshOverlays();
    }
    return n;
  }
  deleteSupporter(user: string): number {
    const n = user === '*' ? this.store.deleteAllSupporters() : this.store.deleteSupporter(user);
    this.invalidateSupporters();
    this.p.notify('supporters');
    this.p.refreshOverlays();
    return n;
  }
  markSupportersDirty(): void {
    this.supportersDirty = true;
  }
  /** Dopo cancellazioni o cambi di impostazioni: tutto si ricalcola dal database alla prossima lettura. */
  invalidateSupporters(): void {
    this.supportersDirty = true;
    this.streamTotals = null;
    this.rankVersion++;
    this.rankings.clear();
  }

  // --- Now Playing --------------------------------------------------------------------
  setNowPlaying(n: Omit<NowPlaying, 'startedAt'> | null): NowPlaying | null {
    const v = n ? { ...n, startedAt: iso(this.p.now()) } : null;
    this.store.setNowPlaying(v);
    this.p.notify('now_playing');
    this.p.refreshOverlays();
    return v;
  }

  // --- Stato per gli overlay ----------------------------------------------------------
  /**
   * Letto a ogni aggiornamento degli overlay: in memoria; i supporter si ricalcolano solo se cambiati.
   * `need`: periodi mostrati dagli overlay connessi (D-57). La classifica della live è sempre presente
   * (in memoria); quelle lunghe solo se richieste, altrimenti nessuna query.
   */
  overlayState(need: readonly SupporterPeriod[] = []): CreatorOverlayState {
    const longs = LONG_PERIODS.filter((p) => need.includes(p));
    const key = longs.join(',');
    if (key !== this.longNeedKey) {
      this.longNeedKey = key;
      this.supportersDirty = true;
    }
    if (this.supportersDirty) {
      this.supportersDirty = false;
      const set = this.settings().supporters;
      const now = this.p.now();
      if (!this.streamTotals) {
        // Caricata una volta dal database (dall'ora d'inizio della live), poi aggiornata in memoria.
        this.streamTotals = new Map(this.store.topSupporters(this.fromBucket('stream', now), set.currency.toUpperCase(), set.weights, 100_000).map((x) => [x.user.toLowerCase(), { user: x.user, displayName: x.displayName, donations: x.donations, bits: x.bits, subs: x.subs, gifts: x.gifts }]));
      }
      const stream = [...this.streamTotals.values()]
        .map((x) => ({ displayName: x.displayName, score: this.scoreOf(x, set), any: Object.keys(x.donations).length > 0 }))
        .filter((x) => x.score > 0 || x.any)
        .sort((a, b) => b.score - a.score || a.displayName.localeCompare(b.displayName))
        .slice(0, 10)
        .map(({ displayName, score }) => ({ displayName, score }));
      const lists = longs.map((period) => {
        const r = this.ranking(period, RANKING_SIZE, true);
        if (r.stale) this.supportersDirty = true; // da aggiornare alla prossima lettura (o al compito rinviato)
        return { period, list: r.list.map((x) => ({ displayName: x.displayName, score: x.score })) };
      });
      this.supportersCache = [{ period: 'stream', list: stream }, ...lists];
    }
    return {
      goals: this.store
        .goals()
        .filter((g) => g.def.enabled && g.def.showInOverlay)
        .map((g) => ({ id: g.def.id, name: g.def.name, metric: g.def.metric, currency: g.def.currency, target: g.def.target, value: round2(g.value), milestones: g.def.milestones, milestonesHit: g.milestonesHit, reachedAt: g.reachedAt })),
      supporters: this.supportersCache,
      nowPlaying: this.store.nowPlaying(),
      profile: this.store.profile(),
    };
  }
}
