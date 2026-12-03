import { newEffect, type EffectCommand, type SoundboardPlayDto, type SoundboardSettings, type SoundboardSoundDto, type SoundDef, type SoundRule } from '@streamforge/shared';
import { ulid } from '../../core/ids.ts';
import type { Lane} from '../../core/queue.ts';
import { PriorityBacklog, type QueueManager } from '../../core/queue.ts';
import type { EventInput } from '../../core/events/bus.ts';
import type { StreamForgeOrigin } from '../../core/origin.ts';
import type { PointsLedger } from '../automation/ledger.ts';
import type { SoundboardStore } from './store.ts';

/**
 * Motore della Soundboard (M4, D-41): una lane `soundboard` del Queue Manager comune (nessuna
 * seconda coda), consegna sul canale dell'overlay effetti (stessa Browser Source), fine dal suo ack.
 *
 * Controlli, in ordine: kill switch, suono attivo, utente silenziato o bloccato (M3), ruoli, cooldown
 * globale/per suono/per utente, suoni al minuto, coda piena, costo in punti virtuali (registro).
 * Un suono che non suona (kill switch, coda svuotata, nessun overlay, riavvio) viene rimborsato.
 */

export interface SoundboardPorts {
  sounds(): SoundDef[];
  /** Consegna un comando all'overlay effetti; ritorna quanti client lo hanno ricevuto. */
  deliver(cmd: EffectCommand): number;
  ledger: PointsLedger;
  blocked(platform: string, login: string): boolean;
  /** `origin`: provenienza della riproduzione (null = nessuna), per la protezione dai cicli. */
  publish(e: EventInput, origin: StreamForgeOrigin | null): void;
  /** Origine attiva al momento della richiesta (esecuzione di automazione), se c'è. */
  origin?: () => StreamForgeOrigin | undefined;
  notify(topic: 'play' | 'state', play?: SoundboardPlayDto): void;
  queues: QueueManager;
  now(): number;
}

export interface PlayRequest {
  /** Id, nome o comando del suono. */
  ref: string;
  user?: { key: string; name: string; roles?: string[] } | null;
  source: string;
  /** false = test dalla dashboard o azione con controlli disattivati (nessun cooldown né costo). */
  checks: boolean;
  /** Limita la scelta ai suoni con questi id (token della soundboard web). */
  allowed?: string[] | null;
  remote?: boolean;
  /** false = nessun costo in punti virtuali (es. ricompensa Twitch già pagata con i punti canale); i cooldown restano. */
  charge?: boolean;
}

export type PlayResult = { ok: true; play: SoundboardPlayDto } | { ok: false; reason: string; play?: SoundboardPlayDto };

interface Job extends SoundboardPlayDto {
  queuedAtMs: number;
  durationMs: number;
  src: string;
  volume: number;
  timer?: NodeJS.Timeout | null;
  done?: () => void;
  /** Chi ha chiesto la riproduzione: l'evento soundboard_played ne porta l'origine. */
  origin?: StreamForgeOrigin;
}

const SAFETY_MS = 5_000;
export const defaultRule = (s: SoundDef): SoundRule => ({
  soundId: s.id,
  enabled: true,
  command: s.name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '').slice(0, 30) || s.id.toLowerCase().slice(0, 30),
  volume: s.volume,
  cost: 0,
  cooldownSec: 0,
  userCooldownSec: 0,
  roles: [],
  priority: 50,
  durationMs: s.src.startsWith('synth:') ? 2000 : 5000,
  remote: false,
});

export class SoundboardEngine {
  readonly store: SoundboardStore;
  private readonly p: SoundboardPorts;
  private readonly backlog: PriorityBacklog<Job>;
  private readonly lane: Lane<Job>;
  private readonly playing = new Map<string, Job>();
  private lastGlobal = -Infinity;
  private readonly lastBySound = new Map<string, number>();
  private readonly lastByUser = new Map<string, number>();
  private readonly lastByUserSound = new Map<string, number>();
  private recent: number[] = [];

  constructor(store: SoundboardStore, ports: SoundboardPorts) {
    this.store = store;
    this.p = ports;
    this.backlog = new PriorityBacklog<Job>({ maxSize: () => this.settings().maxQueue, overflow: () => 'reject', lane: () => this.lane });
    this.lane = ports.queues.lane<Job>('soundboard', {
      backlog: this.backlog,
      capacity: () => {
        const s = this.settings();
        return s.overlap === 'overlap' ? Math.min(Math.max(s.maxConcurrent, 1), 8) : 1;
      },
      paused: () => this.settings().killed,
      start: (j, done) => this.start(j, done),
    });
  }

  settings(): SoundboardSettings {
    return this.store.settings();
  }

  /** Libreria: suoni degli effetti con le regole della soundboard (predefinite se mancano). */
  sounds(): SoundboardSoundDto[] {
    const rules = new Map(this.store.rules().map((r) => [r.soundId, r]));
    return this.p.sounds().map((s) => ({ ...(rules.get(s.id) ?? defaultRule(s)), name: s.name, pack: s.pack, src: s.src, tags: s.tags }));
  }

  find(ref: string): SoundboardSoundDto | null {
    const r = ref.trim().toLowerCase().replace(/^!/, '');
    if (!r) return null;
    const all = this.sounds();
    return all.find((s) => s.soundId.toLowerCase() === r) ?? all.find((s) => s.command === r) ?? all.find((s) => s.name.toLowerCase() === r) ?? null;
  }

  private persist(j: Job) {
    const dto: SoundboardPlayDto = { id: j.id, soundId: j.soundId, soundName: j.soundName, user: j.user, source: j.source, status: j.status, reason: j.reason, priority: j.priority, cost: j.cost, queuedAt: j.queuedAt, startedAt: j.startedAt, finishedAt: j.finishedAt };
    this.store.savePlay(dto);
    this.p.notify('play', dto);
    return dto;
  }

  private refund(j: { id: string; user: string | null; cost: number; soundName: string }) {
    if (j.cost > 0 && j.user) this.p.ledger.post({ user: j.user, delta: j.cost, kind: 'refund', idemKey: `sbrefund:${j.id}`, ref: j.id, reason: `Suono non riprodotto: ${j.soundName}` });
  }

  private finish(j: Job, status: 'done' | 'dropped' | 'stopped', reason: string | null) {
    if (j.timer) clearTimeout(j.timer);
    j.timer = null;
    j.status = status;
    j.reason = reason;
    j.finishedAt = this.p.now();
    if (status !== 'done' && !j.startedAt) this.refund(j);
    this.persist(j);
    if (status === 'done') {
      const login = j.user?.split(':').pop() ?? '';
      this.p.publish({ platform: 'system', type: 'soundboard_played', sourceId: `sb:${j.id}`, user: j.user ? { id: j.user, login, displayName: login } : null, data: { soundId: j.soundId, soundName: j.soundName, playId: j.id, userKey: j.user ?? '' } }, j.origin ?? null);
    }
  }

  play(r: PlayRequest): PlayResult {
    const s = this.settings();
    const now = this.p.now();
    if (s.killed) return { ok: false, reason: 'Soundboard ferma (kill switch)' };
    const snd = this.find(r.ref);
    if (!snd || (r.allowed && !r.allowed.includes(snd.soundId)) || (r.remote && !snd.remote)) return { ok: false, reason: 'Suono non trovato' };
    if (!snd.enabled) return { ok: false, reason: 'Suono disattivato' };
    const user = r.user ?? null;
    if (user) {
      const [platform, ...rest] = user.key.split(':');
      if (this.store.muted(user.key)) return { ok: false, reason: 'Utente silenziato nella soundboard' };
      if (this.p.blocked(platform!, rest.join(':'))) return { ok: false, reason: 'Utente bloccato' };
    }
    const roles = user?.roles ?? [];
    const broadcaster = roles.includes('broadcaster');
    if (r.checks && !broadcaster) {
      if (snd.roles.length && !snd.roles.some((x) => roles.includes(x))) return { ok: false, reason: 'Suono riservato' };
      const wait = (last: number | undefined, sec: number) => (last !== undefined && sec > 0 && now - last < sec * 1000 ? Math.ceil((sec * 1000 - (now - last)) / 1000) : 0);
      const w = Math.max(wait(this.lastGlobal, s.globalCooldownSec), wait(this.lastBySound.get(snd.soundId), snd.cooldownSec), user ? wait(this.lastByUser.get(user.key), s.userCooldownSec) : 0, user ? wait(this.lastByUserSound.get(`${user.key}|${snd.soundId}`), snd.userCooldownSec) : 0);
      if (w > 0) return { ok: false, reason: `Cooldown: riprova tra ${w} s` };
      this.recent = this.recent.filter((t) => now - t < 60_000);
      if (s.maxPerMinute > 0 && this.recent.length >= s.maxPerMinute) return { ok: false, reason: 'Troppi suoni in questo minuto' };
    }
    if (this.backlog.size() >= s.maxQueue) {
      this.lane.counters.rejected++;
      return { ok: false, reason: 'Coda piena' };
    }
    const id = ulid(now);
    const cost = r.checks && r.charge !== false && !broadcaster && user ? snd.cost : 0;
    if (cost > 0) {
      const debit = this.p.ledger.post({ user: user!.key, displayName: user!.name, delta: -cost, kind: 'spend', requireBalance: true, idemKey: `sb:${id}`, ref: snd.soundId, reason: `Suono: ${snd.name}` });
      if (!debit.ok) return { ok: false, reason: `Punti insufficienti (servono ${cost})` };
    }
    const maxMs = s.maxDurationSec * 1000;
    const job: Job = {
      id,
      soundId: snd.soundId,
      soundName: snd.name,
      user: user?.key ?? null,
      source: r.source,
      status: 'queued',
      reason: null,
      priority: Math.min(Math.max(snd.priority, 0), 100),
      cost,
      queuedAt: now,
      queuedAtMs: now,
      startedAt: null,
      finishedAt: null,
      durationMs: Math.min(Math.max(snd.durationMs, 200), maxMs),
      src: snd.src,
      volume: Math.round((snd.volume * s.volume) / 100),
      origin: this.p.origin?.(),
    };
    if (r.checks) {
      this.lastGlobal = now;
      this.lastBySound.set(snd.soundId, now);
      if (user) {
        this.lastByUser.set(user.key, now);
        this.lastByUserSound.set(`${user.key}|${snd.soundId}`, now);
      }
      this.recent.push(now);
      if (this.lastByUser.size > 5000) this.lastByUser.clear();
      if (this.lastByUserSound.size > 5000) this.lastByUserSound.clear();
    }
    this.backlog.admit(job);
    const dto = this.persist(job);
    // Interruzione: il nuovo suono ferma quelli in riproduzione (con dissolvenza nell'overlay).
    if (s.overlap === 'interrupt') for (const p of [...this.playing.values()]) this.stopOne(p.id, 'Interrotto da un nuovo suono');
    this.lane.pump();
    return { ok: true, play: dto };
  }

  private start(j: Job, done: () => void) {
    const now = this.p.now();
    j.startedAt = now;
    j.status = 'playing';
    const cmd: EffectCommand = {
      op: 'play',
      job: { id: `sb-${j.id}`, effect: newEffect({ id: `sb-${j.soundId}`, name: `Soundboard: ${j.soundName}`, media: [], sounds: [{ src: j.src, volume: j.volume, delayMs: 0, fadeInMs: 0, fadeOutMs: 150 }], durationMs: j.durationMs }), search: null, vars: {}, priority: j.priority },
      mode: 'stack',
    };
    const clients = this.p.deliver(cmd);
    if (clients === 0) {
      j.startedAt = null;
      this.finish(j, 'dropped', 'Nessun overlay Interactive GIF & Sound collegato');
      done();
      return;
    }
    j.done = done;
    j.timer = setTimeout(() => this.ack(`sb-${j.id}`), j.durationMs + SAFETY_MS);
    j.timer.unref();
    this.playing.set(j.id, j);
    this.persist(j);
  }

  /** Ack dell'overlay (id del job `sb-<id>`): true se era un suono della soundboard. */
  ack(eventId: string): boolean {
    if (!eventId.startsWith('sb-')) return false;
    const j = this.playing.get(eventId.slice(3));
    if (!j) return false;
    this.playing.delete(j.id);
    this.finish(j, 'done', null);
    j.done?.();
    return true;
  }

  private stopOne(id: string, reason: string): boolean {
    const j = this.playing.get(id);
    if (!j) return false;
    this.p.deliver({ op: 'stop', jobId: `sb-${id}` });
    this.playing.delete(id);
    this.finish(j, 'stopped', reason);
    j.done?.();
    return true;
  }

  /** Ferma ciò che suona e svuota la coda (i suoni non partiti vengono rimborsati). */
  stopAll(reason = 'Fermato'): number {
    let n = 0;
    for (const id of [...this.playing.keys()]) if (this.stopOne(id, reason)) n++;
    for (const j of this.backlog.drain()) {
      this.finish(j, 'dropped', reason);
      n++;
    }
    return n;
  }

  /** Kill switch globale: attivo = stop immediato e nessun nuovo suono finché non viene spento. */
  setKilled(on: boolean): number {
    this.store.saveSettings({ ...this.settings(), killed: on });
    const n = on ? this.stopAll('Kill switch') : 0;
    if (!on) this.lane.pump();
    this.p.notify('state');
    return n;
  }

  /** Silenzia un utente: i suoi suoni in coda o in riproduzione si fermano. */
  mute(user: string, muted: boolean, actor: string | null): number {
    this.store.setMuted(user, muted, actor);
    if (!muted) return 0;
    let n = 0;
    for (const j of [...this.playing.values()]) if (j.user?.toLowerCase() === user.toLowerCase() && this.stopOne(j.id, 'Utente silenziato')) n++;
    let q: Job | undefined;
    while ((q = this.backlog.remove((x) => x.user?.toLowerCase() === user.toLowerCase()))) {
      this.finish(q, 'dropped', 'Utente silenziato');
      n++;
    }
    return n;
  }

  snapshot(): { queued: SoundboardPlayDto[]; playing: SoundboardPlayDto[]; killed: boolean } {
    const strip = (j: Job): SoundboardPlayDto => ({ id: j.id, soundId: j.soundId, soundName: j.soundName, user: j.user, source: j.source, status: j.status, reason: j.reason, priority: j.priority, cost: j.cost, queuedAt: j.queuedAt, startedAt: j.startedAt, finishedAt: j.finishedAt });
    return { queued: this.backlog.list().map(strip), playing: [...this.playing.values()].map(strip), killed: this.settings().killed };
  }

  /** Dopo un riavvio: i suoni rimasti aperti si chiudono e i costi tornano agli utenti. */
  recover(): number {
    const stale = this.store.stalePlays();
    for (const p of stale) {
      if (!p.startedAt) this.refund({ id: p.id, user: p.user, cost: p.cost, soundName: p.soundName });
      this.store.savePlay({ ...p, status: p.startedAt ? 'done' : 'dropped', reason: 'Riavvio del server', finishedAt: this.p.now() });
    }
    return stale.length;
  }

  dispose(): void {
    for (const j of this.playing.values()) if (j.timer) clearTimeout(j.timer);
    this.playing.clear();
    this.lane.dispose();
    this.p.queues.remove('soundboard');
  }
}
