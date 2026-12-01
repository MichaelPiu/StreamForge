import {
  type ModLogEntry,
  type ModMatch,
  type ModMode,
  type ModRule,
  type ModSettings,
  type ModStep,
  type ModTestResult,
  type StreamEvent,
  TRUSTED_SKIPS,
  describeStep,
  stepSeverity,
} from '@streamforge/shared';
import type { Logger } from '../../core/logger.ts';
import { Lane, PriorityBacklog, type QueueManager } from '../../core/queue.ts';
import { checkFilter, normalize } from './filters.ts';
import type { ModerationStore } from './store.ts';

/**
 * Moderation engine (M3, docs/M3_ARCHITECTURE.md §3).
 *
 * - Reads chat from an ephemeral bus listener: nothing is written for a message that matches no
 *   rule, and messages older than STALE_MS are ignored (no late timeouts after a reconnect).
 * - Safe by default: global observe mode, rules in observe, breaker, cap on automatic timeouts,
 *   ban only as an explicit ladder step, test events and StreamForge's own messages never acted on.
 * - Actions go through one Queue Manager lane to the platform adapter (Integration Registry),
 *   with fallback to a weaker supported action and a bounded retry on 429.
 */

export const STALE_MS = 30_000;
const HISTORY_PER_USER = 20;
const HISTORY_MS = 10 * 60_000;
const MAX_USERS = 10_000;
const RETRY_429 = [2000, 5000];

export type ChatAction = 'chat.delete_message' | 'chat.warn' | 'chat.timeout' | 'chat.ban' | 'chat.unban';

export interface ModerationPorts {
  /** Chat actions the platform's connected adapter declares (e.g. ["chat.timeout", …]). */
  capabilities(platform: string): string[];
  invoke(platform: string, action: ChatAction, params: Record<string, unknown>): Promise<unknown>;
  publish(e: { type: string; sourceId: string; user: StreamEvent['user']; message: string | null; test: boolean; data: Record<string, unknown> }): void;
  notify(m: { entry?: ModLogEntry; settings?: ModSettings }): void;
  audit(action: string, target: string | null, details: Record<string, unknown>): void;
}

interface Job {
  priority: number;
  queuedAt: number;
  logId: string;
  platform: string;
  login: string;
  step: ModStep;
  messageId: string | null;
  reason: string;
}

/** Map with insertion-order eviction: bounded memory for per-user state. */
class BoundedMap<V> extends Map<string, V> {
  private readonly max: number;
  constructor(max: number) {
    super();
    this.max = max;
  }
  override set(k: string, v: V): this {
    if (super.has(k)) super.delete(k);
    else if (this.size >= this.max) super.delete(super.keys().next().value!);
    return super.set(k, v);
  }
}

export const actionFor = (k: ModStep['kind']): ChatAction | null => (k === 'delete' ? 'chat.delete_message' : k === 'warn' ? 'chat.warn' : k === 'timeout' ? 'chat.timeout' : k === 'ban' ? 'chat.ban' : null);

export class ModerationEngine {
  private readonly store: ModerationStore;
  private readonly ports: ModerationPorts;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly history = new BoundedMap<{ at: number; normalized: string }[]>(MAX_USERS);
  private readonly strikes = new BoundedMap<number[]>(MAX_USERS * 2);
  private readonly permits = new BoundedMap<number>(MAX_USERS);
  private enforcedAt: number[] = [];
  private readonly backlog = new PriorityBacklog<Job>({ maxSize: () => 500, overflow: () => 'reject' });
  private readonly lane: Lane<Job>;
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  private stopped = false;
  readonly since = new Date().toISOString();
  messagesSeen = 0;
  breakerTrips = 0;

  constructor(o: { store: ModerationStore; ports: ModerationPorts; log: Logger; queues?: QueueManager; now?: () => number }) {
    this.store = o.store;
    this.ports = o.ports;
    this.log = o.log.child({ module: 'moderation' });
    this.now = o.now ?? Date.now;
    const opts = { backlog: this.backlog, capacity: () => 1, start: (j: Job, done: () => void) => void this.run(j, 0).finally(done) };
    this.lane = o.queues ? o.queues.lane('moderation', opts) : new Lane('moderation', opts);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    this.lane.dispose();
  }

  // --- Evaluation -------------------------------------------------------------------
  private userKey(platform: string, login: string) {
    return `${platform}:${login.toLowerCase()}`;
  }

  /**
   * Evaluates a message. With `record` the user's history and the strikes are updated (live
   * path); without it the call has no side effects (test box in the dashboard).
   */
  evaluate(e: Pick<StreamEvent, 'platform' | 'user' | 'message' | 'data' | 'test'>, record: boolean): ModTestResult {
    const text = e.message ?? '';
    const normalized = normalize(text);
    const settings = this.store.settings();
    const login = (e.user?.login ?? '').toLowerCase();
    const roles = Array.isArray(e.data.roles) ? e.data.roles.map((r) => String(r).toLowerCase()) : [];
    const result: ModTestResult = { exempt: null, matches: [], decision: null, normalized };
    if (!login) return { ...result, exempt: 'utente sconosciuto' };
    if (roles.includes('broadcaster')) return { ...result, exempt: 'broadcaster' };
    if (roles.includes('moderator')) return { ...result, exempt: 'moderatore' };
    if (settings.exemptVip && roles.includes('vip')) return { ...result, exempt: 'VIP (impostazione)' };
    const trust = this.store.trust(e.platform, login);
    if (trust === 'exempt') return { ...result, exempt: 'utente esente (whitelist)' };

    const key = this.userKey(e.platform, login);
    const now = this.now();
    const hist = (this.history.get(key) ?? []).filter((h) => now - h.at <= HISTORY_MS);
    const view = { text, normalized, emotes: Number(e.data.emotes ?? 0) || 0, history: hist, now, permitted: (this.permits.get(key) ?? 0) > now };
    const globalObserve = settings.mode === 'observe' || !!settings.trippedAt || e.test;

    const matches: ModMatch[] = [];
    if (trust === 'blocked') {
      matches.push({ ruleId: '', ruleName: 'Utente bloccato', filter: 'blocked', detail: 'utente nella blacklist', step: settings.blockedAction, mode: globalObserve ? 'observe' : 'enforce', strikes: 0 });
    }
    for (const r of this.store.rules()) {
      if (!r.enabled) continue;
      if (r.platforms.length && !r.platforms.includes(e.platform)) continue;
      if (r.exemptRoles.some((x) => roles.includes(x))) continue;
      if (trust === 'trusted' && TRUSTED_SKIPS.includes(r.filter)) continue;
      const detail = checkFilter(r.filter, r.params, view);
      if (!detail) continue;
      const mode = globalObserve || r.mode === 'observe' ? 'observe' : 'enforce';
      // Strikes are kept apart per mode: observed matches show the ladder but never push a user up
      // the enforced ladder, so switching to enforce always starts from the first step.
      const sk = `${key}:${r.id}:${mode}`;
      const prev = (this.strikes.get(sk) ?? []).filter((t) => now - t <= r.windowSec * 1000);
      const step = r.steps[Math.min(prev.length, r.steps.length - 1)] ?? { kind: 'log' };
      if (record) this.strikes.set(sk, [...prev, now].slice(-10));
      matches.push({ ruleId: r.id, ruleName: r.name, filter: r.filter, detail, step, mode, strikes: prev.length });
    }
    if (record) this.history.set(key, [...hist, { at: now, normalized }].slice(-HISTORY_PER_USER));
    result.matches = matches;
    if (!matches.length) return result;

    // The most severe enforced step wins; with none enforced, the most severe observed one.
    const pick = (ms: ModMatch[]) => ms.reduce<ModMatch | null>((best, m) => (!best || stepSeverity(m.step) > stepSeverity(best.step) ? m : best), null);
    const chosen = pick(matches.filter((m) => m.mode === 'enforce' && m.step.kind !== 'log')) ?? pick(matches);
    if (chosen) {
      let step = chosen.step;
      let capped = false;
      if (step.kind === 'timeout') {
        const s = Math.max(1, Math.trunc(step.seconds ?? 60));
        if (s > settings.maxAutoTimeoutSec) {
          step = { kind: 'timeout', seconds: settings.maxAutoTimeoutSec };
          capped = true;
        } else step = { kind: 'timeout', seconds: s };
      }
      result.decision = { ...chosen, step, ...(capped ? { capped } : {}) };
    }
    return result;
  }

  // --- Live path ----------------------------------------------------------------------
  /** Ephemeral bus listener. */
  onEvent(e: StreamEvent): void {
    if (this.stopped || e.type !== 'chat_message' || !e.user) return;
    if (e.data.isBot === true) return;
    if (this.now() - Date.parse(e.receivedAt) > STALE_MS) return;
    this.messagesSeen++;
    let res: ModTestResult;
    try {
      res = this.evaluate(e, true);
    } catch (err) {
      this.log.error({ err, eventId: e.id }, 'Valutazione della moderazione fallita');
      return;
    }
    if (!res.matches.length || !res.decision) return;
    const d = res.decision;
    const messageId = typeof e.data.messageId === 'string' ? e.data.messageId : null;
    const excerpt = (e.message ?? '').slice(0, 300);
    let applied = false;
    let actionLogId: string | null = null;

    let enforce = d.mode === 'enforce' && d.step.kind !== 'log';
    if (enforce && !this.breakerAllows()) enforce = false;

    // One transaction for all the rows of this message: with many matching rules, one commit instead of one per row.
    const chosenMatch = res.matches.find((x) => x.ruleId === d.ruleId && x.filter === d.filter);
    let pump = false;
    const user = e.user;
    this.store.batch(() => {
      for (const m of res.matches) {
        const isChosen = m === chosenMatch;
        const step = isChosen ? d.step : m.step;
        const base = { platform: e.platform, userLogin: user.login, userName: user.displayName, ruleId: m.ruleId || null, ruleName: m.ruleName, filter: m.filter, action: step.kind, seconds: step.kind === 'timeout' ? (step.seconds ?? 60) : null, excerpt, eventId: e.id, messageId, actor: null } as const;
        if (isChosen && enforce) {
          const entry = this.store.addLog({ ...base, mode: 'enforce', status: 'pending', detail: m.detail + (d.capped ? ` · timeout ridotto al massimo automatico (${d.step.seconds} s)` : '') });
          actionLogId = entry.id;
          this.ports.notify({ entry });
          // Same priority for every job: actions run in arrival order, so a user's ladder stays in order.
          const admitted = this.backlog.admit({ priority: 0, queuedAt: this.now(), logId: entry.id, platform: e.platform, login: user.login, step, messageId, reason: this.store.rule(m.ruleId)?.reason || m.ruleName });
          if (!admitted.ok) this.finish(entry.id, 'error', 'coda della moderazione piena');
          else {
            applied = true;
            pump = true;
          }
        } else {
          const why = e.test ? 'evento di prova: mai applicato' : m.mode === 'observe' ? 'modalità osservazione' : d.mode === 'enforce' && !enforce && isChosen ? 'interruttore di sicurezza: nessuna azione' : step.kind === 'log' ? 'solo registro' : 'superata da un’azione più severa';
          const entry = this.store.addLog({ ...base, mode: m.mode, status: 'skipped', detail: `${m.detail} · ${why}` });
          this.ports.notify({ entry });
        }
      }
    });
    if (pump) this.lane.pump();

    this.ports.publish({
      type: 'moderation_match',
      sourceId: `mod:${e.id}`,
      user: e.user,
      message: e.message,
      test: e.test,
      data: {
        sourcePlatform: e.platform,
        sourceEventId: e.id,
        messageId,
        ruleId: d.ruleId || null,
        ruleName: d.ruleName,
        filter: d.filter,
        modAction: d.step.kind,
        seconds: d.step.kind === 'timeout' ? (d.step.seconds ?? 60) : 0,
        mode: enforce ? 'enforce' : 'observe',
        applied,
        logId: actionLogId,
        matchedRules: res.matches.map((m) => m.ruleName),
        strikes: d.strikes,
        detail: d.detail,
      },
    });
  }

  /** Counts an enforced action; trips the breaker (engine back to observe) above the limit. */
  private breakerAllows(): boolean {
    const now = this.now();
    this.enforcedAt = this.enforcedAt.filter((t) => now - t < 60_000);
    const s = this.store.settings();
    if (this.enforcedAt.length >= s.breakerPerMinute) {
      if (!s.trippedAt) {
        this.breakerTrips++;
        const settings = this.store.saveSettings({ mode: 'observe', trippedAt: new Date(now).toISOString() });
        this.log.warn({ limit: s.breakerPerMinute }, 'Moderazione: interruttore di sicurezza scattato, torno in osservazione');
        this.ports.audit('moderation.breaker_tripped', null, { perMinute: s.breakerPerMinute });
        this.ports.notify({ settings });
      }
      return false;
    }
    this.enforcedAt.push(now);
    return true;
  }

  // --- Dispatch -----------------------------------------------------------------------
  private finish(logId: string, status: ModLogEntry['status'], detail: string | null, ref?: string | null) {
    this.store.updateLog(logId, { status, ...(detail !== null ? { detail } : {}), ...(ref !== undefined ? { ref } : {}) });
    const entry = this.store.logEntry(logId);
    if (entry) this.ports.notify({ entry });
  }

  /**
   * Resolves the action the platform supports: ban → timeout → delete, timeout → delete.
   * Returns null when nothing applicable is supported.
   */
  resolve(platform: string, step: ModStep, messageId: string | null): { step: ModStep; fallback: string | null } | null {
    const caps = this.ports.capabilities(platform);
    const max = this.store.settings().maxAutoTimeoutSec;
    const chain: ModStep[] = step.kind === 'ban' ? [step, { kind: 'timeout', seconds: max }, { kind: 'delete' }] : step.kind === 'timeout' ? [step, { kind: 'delete' }] : [step];
    for (const s of chain) {
      const a = actionFor(s.kind);
      if (!a || !caps.includes(a)) continue;
      if (s.kind === 'delete' && !messageId) continue;
      return { step: s, fallback: s === step ? null : `${platform} non supporta «${describeStep(step)}»: applicato «${describeStep(s)}»` };
    }
    return null;
  }

  private async run(j: Job, attempt: number): Promise<void> {
    const r = this.resolve(j.platform, j.step, j.messageId);
    if (!r) return this.finish(j.logId, 'unsupported', `${j.platform}: azione «${describeStep(j.step)}» non disponibile${j.step.kind === 'delete' && !j.messageId ? ' (messaggio senza id)' : ''}`);
    try {
      const out = await this.ports.invoke(j.platform, actionFor(r.step.kind)!, this.params(r.step, j.login, j.messageId, j.reason));
      this.finish(j.logId, 'ok', r.fallback, refOf(out));
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 429 && attempt < RETRY_429.length && !this.stopped) {
        const t = setTimeout(() => {
          this.retryTimers.delete(t);
          void this.run(j, attempt + 1);
        }, RETRY_429[attempt]);
        t.unref();
        this.retryTimers.add(t);
        return;
      }
      this.finish(j.logId, 'error', err instanceof Error ? err.message : String(err));
    }
  }

  private params(step: ModStep, login: string, messageId: string | null, reason: string): Record<string, unknown> {
    if (step.kind === 'delete') return { messageId };
    if (step.kind === 'timeout') return { user: login, seconds: step.seconds ?? 60, reason };
    return { user: login, reason };
  }

  // --- Manual actions, undo, permits -------------------------------------------------
  async manual(o: { platform: string; login: string; displayName?: string; step: ModStep | { kind: 'unban' }; messageId?: string | null; reason?: string; actor: string; ref?: string | null }): Promise<ModLogEntry> {
    const isUnban = o.step.kind === 'unban';
    const step = o.step as ModStep;
    const entry = this.store.addLog({ platform: o.platform, userLogin: o.login, userName: o.displayName ?? o.login, ruleId: null, ruleName: null, filter: null, action: o.step.kind, seconds: !isUnban && step.kind === 'timeout' ? (step.seconds ?? 60) : null, mode: 'manual', status: 'pending', detail: o.reason ?? null, excerpt: null, eventId: null, messageId: o.messageId ?? null, actor: o.actor });
    const action: ChatAction | null = isUnban ? 'chat.unban' : actionFor(step.kind);
    if (!action || !this.ports.capabilities(o.platform).includes(action)) {
      this.finish(entry.id, 'unsupported', `${o.platform}: azione non disponibile`);
      return this.store.logEntry(entry.id)!;
    }
    try {
      const params = isUnban ? { user: o.login, ref: o.ref ?? null } : this.params(step, o.login, o.messageId ?? null, o.reason ?? '');
      const out = await this.ports.invoke(o.platform, action, params);
      this.finish(entry.id, 'ok', null, refOf(out));
    } catch (err) {
      this.finish(entry.id, 'error', err instanceof Error ? err.message : String(err));
    }
    return this.store.logEntry(entry.id)!;
  }

  /** Undo of an applied timeout or ban: unban, linked to the original entry. */
  async undo(logId: string, actor: string): Promise<ModLogEntry> {
    const e = this.store.logEntry(logId);
    if (!e) throw new ModerationError(404, 'Voce del registro non trovata');
    if (!['timeout', 'ban'].includes(e.action) || e.status !== 'ok' || e.mode === 'observe') throw new ModerationError(409, 'Solo un timeout o un ban applicato si può annullare');
    if (e.undoneBy) throw new ModerationError(409, 'Già annullato');
    const u = await this.manual({ platform: e.platform, login: e.userLogin, displayName: e.userName, step: { kind: 'unban' }, reason: `annulla ${e.id}`, actor, ref: e.ref });
    if (u.status === 'ok') {
      this.store.updateLog(e.id, { undoneBy: u.id });
      const updated = this.store.logEntry(e.id);
      if (updated) this.ports.notify({ entry: updated });
    }
    return u;
  }

  permit(platform: string, login: string, seconds: number): void {
    this.permits.set(this.userKey(platform, login), this.now() + Math.min(Math.max(seconds, 1), 3600) * 1000);
  }

  resetStrikes(platform: string, login: string): number {
    const prefix = `${this.userKey(platform, login)}:`;
    let n = 0;
    for (const k of [...this.strikes.keys()]) {
      if (!k.startsWith(prefix)) continue;
      this.strikes.delete(k);
      n++;
    }
    return n;
  }

  /** Memory held by per-user state (for the diagnostics page and the measurements). */
  stateSize(): { users: number; strikes: number; permits: number; queued: number } {
    return { users: this.history.size, strikes: this.strikes.size, permits: this.permits.size, queued: this.backlog.size() };
  }
}

function refOf(out: unknown): string | null {
  // YouTube returns the ban resource: its id is needed to lift the ban later.
  if (out && typeof out === 'object' && typeof (out as { banId?: unknown }).banId === 'string') return (out as { banId: string }).banId;
  return null;
}

export class ModerationError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function effectiveMode(settings: ModSettings, rule: Pick<ModRule, 'mode'>): ModMode {
  return settings.mode === 'enforce' && !settings.trippedAt && rule.mode === 'enforce' ? 'enforce' : 'observe';
}
