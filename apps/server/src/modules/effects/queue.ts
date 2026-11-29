import type { EffectCommand, EffectDef, EffectJob, EffectsSettings, GifProviderId, SoundRef } from '@streamforge/shared';
import { ulid } from '../../core/ids.ts';
import { Lane, PriorityBacklog, type QueueManager } from '../../core/queue.ts';

/**
 * GIF Queue Manager.
 *
 * Modalità: sequential (uno alla volta), stack (più insieme, max N), random-position (come stack,
 * posizione casuale), fullscreen (uno alla volta, a tutto schermo), chaos (sovrapposizioni con
 * limite di contemporanei e di effetti al minuto). Ordine: priorità decrescente, poi arrivo (FIFO).
 * Protezioni: cooldown globale e per utente, deduplicazione, coda massima (scarta o sostituisce il
 * meno prioritario), durata massima, effetti esclusivi, pausa/ripresa, svuota, salta, stop.
 * La fine di un effetto arriva dall'ack dell'overlay; un timeout di sicurezza chiude i job orfani.
 */

export interface EnqueueRequest {
  effect: EffectDef;
  search?: { provider: GifProviderId; query: string; rating: string } | null;
  user?: string | null;
  platform?: string | null;
  source: string;
  priority?: number;
  vars?: Record<string, string>;
  /** Salta cooldown e deduplicazione (test dalla dashboard, broadcaster). */
  bypassLimits?: boolean;
  /** Richiede approvazione di un moderatore prima di entrare in coda. */
  needsApproval?: boolean;
}

export type EnqueueResult = { ok: true; job: EffectJob } | { ok: false; reason: string; job?: EffectJob };

export interface QueueDeps {
  settings: () => EffectsSettings;
  /** Invia il comando agli overlay effetti; ritorna quanti client lo hanno ricevuto. */
  deliver: (cmd: EffectCommand, job: EffectJob) => number;
  persist: (job: EffectJob) => void;
  onChange?: (job: EffectJob) => void;
  now?: () => number;
  /** Queue Manager comune: la coda degli effetti è una sua lane (statistiche in Diagnostica). */
  queues?: QueueManager;
}

const SAFETY_MS = 10_000;

export class EffectQueue {
  private readonly d: QueueDeps;
  private readonly now: () => number;
  private readonly backlog: PriorityBacklog<EffectJob>;
  private readonly lane: Lane<EffectJob>;
  private playing = new Map<string, { job: EffectJob; timer: NodeJS.Timeout | null; done: () => void }>();
  private pendingApproval = new Map<string, EffectJob>();
  private lastStart = 0;
  private lastAccepted = -Infinity;
  private lastByUser = new Map<string, number>();
  private recentKeys = new Map<string, number>();
  private startsLastMinute: number[] = [];
  private seqIndex = new Map<string, number>();
  private soundIndex = new Map<string, number>();

  constructor(d: QueueDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.backlog = new PriorityBacklog<EffectJob>({ maxSize: () => this.d.settings().maxQueue, overflow: () => this.d.settings().overflow, lane: () => this.lane });
    const opts = {
      backlog: this.backlog,
      capacity: () => this.capacity(this.d.settings()),
      paused: () => this.d.settings().paused,
      canStart: (next: EffectJob, running: number) => {
        const s = this.d.settings();
        // Un effetto esclusivo in riproduzione blocca tutto il resto.
        if ([...this.playing.values()].some((p) => p.job.effect.exclusive)) return false;
        if (s.mode === 'chaos') {
          const t = this.now();
          this.startsLastMinute = this.startsLastMinute.filter((x) => t - x < 60_000);
          if (this.startsLastMinute.length >= s.chaos.maxPerMinute) return false;
        }
        // L'esclusivo aspetta che lo schermo sia libero.
        return !(next.effect.exclusive && running > 0);
      },
      stopAfter: (j: EffectJob) => j.effect.exclusive,
      start: (j: EffectJob, done: () => void) => this.start(j, this.d.settings(), done),
    };
    this.lane = d.queues ? d.queues.lane('effects', opts) : new Lane('effects', opts);
  }

  private update(job: EffectJob, patch: Partial<EffectJob>) {
    Object.assign(job, patch);
    this.d.persist(job);
    this.d.onChange?.(job);
  }

  /** Sceglie media e suoni secondo le regole dell'effetto (casuale, in sequenza, tutti). */
  private resolve(e: EffectDef): EffectDef {
    const media = [...e.media];
    let pick = media;
    if (media.length > 1) {
      if (e.mediaPick === 'sequential') {
        const i = (this.seqIndex.get(e.id) ?? -1) + 1;
        this.seqIndex.set(e.id, i % media.length);
        pick = [media[i % media.length]!];
      } else pick = [media[Math.floor(Math.random() * media.length)]!];
    }
    let sounds: SoundRef[] = e.sounds;
    if (e.sounds.length > 1 && e.soundPick !== 'all') {
      if (e.soundPick === 'sequential') {
        const i = (this.soundIndex.get(e.id) ?? -1) + 1;
        this.soundIndex.set(e.id, i % e.sounds.length);
        sounds = [e.sounds[i % e.sounds.length]!];
      } else sounds = [e.sounds[Math.floor(Math.random() * e.sounds.length)]!];
    }
    const s = this.d.settings();
    return { ...e, media: pick, sounds, durationMs: Math.min(Math.max(500, e.durationMs || s.defaultDurationMs), s.maxDurationMs) };
  }

  enqueue(r: EnqueueRequest): EnqueueResult {
    const s = this.d.settings();
    const t = this.now();
    const user = r.user?.toLowerCase() ?? null;
    const job: EffectJob = {
      id: ulid(t),
      effectId: r.effect.id,
      effectName: r.effect.name,
      effect: this.resolve(r.effect),
      search: r.search ?? null,
      user,
      platform: r.platform ?? null,
      source: r.source.slice(0, 120),
      priority: Math.min(Math.max(Math.round(r.priority ?? r.effect.priority ?? s.defaultPriority), 0), 100),
      status: 'queued',
      reason: null,
      queuedAt: t,
      startedAt: null,
      finishedAt: null,
      vars: Object.fromEntries(Object.entries(r.vars ?? {}).slice(0, 30).map(([k, v]) => [k.slice(0, 40), String(v).slice(0, 200)])),
    };
    const reject = (reason: string): EnqueueResult => {
      job.status = 'dropped';
      job.reason = reason;
      job.finishedAt = t;
      this.d.persist(job);
      this.d.onChange?.(job);
      return { ok: false, reason, job };
    };
    if (!r.effect.enabled) return reject('Effetto disattivato');
    if (!r.bypassLimits) {
      if (s.globalCooldownMs > 0 && t - this.lastAccepted < s.globalCooldownMs) return reject('Cooldown globale');
      if (user && s.userCooldownMs > 0) {
        const last = this.lastByUser.get(user);
        if (last !== undefined && t - last < s.userCooldownMs) return reject('Cooldown per utente');
      }
      if (s.dedupWindowMs > 0) {
        const key = `${r.effect.id}|${user ?? '-'}|${r.search?.query ?? ''}`;
        for (const [k, at] of this.recentKeys) if (t - at > s.dedupWindowMs) this.recentKeys.delete(k);
        if (this.recentKeys.has(key)) return reject('Richiesta duplicata');
        this.recentKeys.set(key, t);
      }
    }
    if (user) this.lastByUser.set(user, t);
    this.lastAccepted = t;
    if (this.lastByUser.size > 5000) this.lastByUser.clear();
    if (r.needsApproval) {
      job.status = 'pending_approval';
      this.pendingApproval.set(job.id, job);
      this.d.persist(job);
      this.d.onChange?.(job);
      return { ok: true, job };
    }
    return this.admit(job, s);
  }

  private admit(job: EffectJob, _s: EffectsSettings): EnqueueResult {
    job.status = 'queued';
    const r = this.backlog.admit(job);
    if (!r.ok) {
      job.status = 'dropped';
      job.reason = 'Coda piena';
      job.finishedAt = this.now();
      this.d.persist(job);
      this.d.onChange?.(job);
      return { ok: false, reason: 'Coda piena', job };
    }
    if (r.displaced) this.update(r.displaced, { status: 'dropped', reason: 'Sostituito da un effetto più prioritario', finishedAt: this.now() });
    this.d.persist(job);
    this.d.onChange?.(job);
    this.pump();
    return { ok: true, job };
  }

  approve(id: string, ok: boolean): boolean {
    const job = this.pendingApproval.get(id);
    if (!job) return false;
    this.pendingApproval.delete(id);
    if (!ok) {
      this.update(job, { status: 'rejected', reason: 'Rifiutato dal moderatore', finishedAt: this.now() });
      return true;
    }
    this.admit(job, this.d.settings());
    return true;
  }

  private capacity(s: EffectsSettings): number {
    switch (s.mode) {
      case 'sequential':
      case 'fullscreen':
        return 1;
      case 'chaos':
        return Math.max(1, Math.min(s.chaos.maxConcurrent, 12));
      default:
        return Math.max(1, Math.min(s.maxConcurrent, 10));
    }
  }

  pump(): void {
    this.lane.pump();
  }

  private start(job: EffectJob, s: EffectsSettings, done: () => void) {
    const t = this.now();
    this.lastStart = t;
    this.startsLastMinute.push(t);
    job.startedAt = t;
    job.status = 'playing';
    const cmd: EffectCommand = { op: 'play', job: { id: job.id, effect: job.effect, search: job.search, vars: { ...job.vars, sentAt: String(t) }, priority: job.priority }, mode: s.mode };
    const clients = this.d.deliver(cmd, job);
    if (clients === 0) {
      this.update(job, { status: 'dropped', reason: 'Nessun overlay Interactive GIF & Sound collegato', finishedAt: t });
      done();
      return;
    }
    const timer = setTimeout(() => this.complete(job.id, 'done', 'Fine per timeout di sicurezza'), Math.min(job.effect.durationMs, s.maxDurationMs) + SAFETY_MS);
    timer.unref();
    this.playing.set(job.id, { job, timer, done });
    this.d.persist(job);
    this.d.onChange?.(job);
  }

  /** Ack dell'overlay (effetto finito) o stop. */
  complete(id: string, status: 'done' | 'skipped' | 'failed', reason: string | null = null): boolean {
    const p = this.playing.get(id);
    if (!p) return false;
    if (p.timer) clearTimeout(p.timer);
    this.playing.delete(id);
    this.update(p.job, { status, reason, finishedAt: this.now() });
    p.done();
    return true;
  }

  /** Salta l'effetto in corso (il più recente) o uno specifico. */
  skip(id?: string): EffectJob | null {
    const target = id ? this.playing.get(id) : [...this.playing.values()].pop();
    if (!target) return null;
    this.d.deliver({ op: 'stop', jobId: target.job.id }, target.job);
    this.complete(target.job.id, 'skipped', 'Saltato');
    return target.job;
  }

  stopAll(): number {
    const n = this.playing.size;
    const any = [...this.playing.values()][0];
    if (any) this.d.deliver({ op: 'stop_all' }, any.job);
    for (const id of [...this.playing.keys()]) this.complete(id, 'skipped', 'Stop immediato');
    return n;
  }

  clear(): number {
    const all = this.backlog.drain();
    for (const j of all) this.update(j, { status: 'dropped', reason: 'Coda svuotata', finishedAt: this.now() });
    return all.length;
  }

  remove(id: string): boolean {
    const j = this.backlog.remove((x) => x.id === id);
    if (!j) return false;
    this.update(j, { status: 'dropped', reason: 'Rimosso dalla coda', finishedAt: this.now() });
    return true;
  }

  setPriority(id: string, priority: number): boolean {
    const j = this.backlog.reprioritize((x) => x.id === id, Math.min(Math.max(Math.round(priority), 0), 100));
    if (!j) return false;
    this.d.persist(j);
    return true;
  }

  snapshot(): { queued: EffectJob[]; playing: EffectJob[]; pendingApproval: EffectJob[] } {
    return { queued: this.backlog.list(), playing: [...this.playing.values()].map((p) => p.job), pendingApproval: [...this.pendingApproval.values()] };
  }

  dispose(): void {
    for (const p of this.playing.values()) if (p.timer) clearTimeout(p.timer);
    this.playing.clear();
    this.backlog.drain();
    this.lane.dispose();
  }
}
