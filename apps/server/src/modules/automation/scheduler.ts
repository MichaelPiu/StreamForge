import type { ScheduleDef, TimerDef } from '@streamforge/shared';
import type { Logger } from '../../core/logger.ts';
import type { Scheduler as TaskScheduler, TaskHandle } from '../../core/scheduler.ts';

/**
 * Timer (intervallo fisso o casuale, con requisito di messaggi in chat) e pianificazioni cron.
 * Allo scatto pubblicano un evento sul bus (system/timer, system/schedule): i trigger fanno il resto,
 * con persistenza e deduplicazione dell'Event Bus.
 */

export function parseCron(expr: string): ((d: Date) => boolean) | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  const sets: Set<number>[] = [];
  for (let i = 0; i < 5; i++) {
    const [lo, hi] = ranges[i]!;
    const set = new Set<number>();
    for (const item of parts[i]!.split(',')) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
      if (!m) return null;
      const step = m[2] ? Number(m[2]) : 1;
      if (step < 1) return null;
      let a = lo;
      let b = hi;
      if (m[1] !== '*') {
        const [x, y] = m[1]!.split('-').map(Number);
        a = x!;
        b = y ?? (m[2] ? hi : x!);
      }
      if (a < lo || b > hi || a > b) return null;
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    sets.push(set);
  }
  const domAny = parts[2] === '*';
  const dowAny = parts[4] === '*';
  return (d) => {
    if (!sets[0]!.has(d.getMinutes()) || !sets[1]!.has(d.getHours()) || !sets[3]!.has(d.getMonth() + 1)) return false;
    const dom = sets[2]!.has(d.getDate());
    const dow = sets[4]!.has(d.getDay());
    // Regola cron classica: se entrambi i campi sono vincolati basta uno dei due.
    return domAny && dowAny ? true : domAny ? dow : dowAny ? dom : dom || dow;
  };
}

export interface SchedulerDeps {
  timers: () => TimerDef[];
  schedules: () => ScheduleDef[];
  fire: (kind: 'timer' | 'schedule', id: string, name: string, at: number) => void;
  disableTimer: (id: string) => void;
  log: Logger;
  /** Scheduler unico del server: ogni timer e il controllo del cron sono suoi compiti singoli. */
  tasks: TaskScheduler;
}

export class Scheduler {
  private readonly deps: SchedulerDeps;
  private readonly timers = new Map<string, { handle: TaskHandle | null; due: boolean; lines: number }>();
  private cronTimer: TaskHandle | null = null;
  private lastCronMinute = -1;
  private running = false;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    this.running = true;
    this.reload();
  }

  stop(): void {
    this.running = false;
    for (const t of this.timers.values()) t.handle?.cancel();
    this.timers.clear();
    this.cronTimer?.cancel();
    this.cronTimer = null;
  }

  /** Riprogramma i timer dopo una modifica (mantiene i contatori di righe). */
  reload(): void {
    if (!this.running) return;
    const defs = this.deps.timers();
    for (const [id, t] of this.timers) {
      if (!defs.some((d) => d.id === id && d.enabled)) {
        t.handle?.cancel();
        this.timers.delete(id);
      }
    }
    for (const d of defs) if (d.enabled && !this.timers.has(d.id)) this.arm(d);
    this.syncCron();
  }

  /** Il controllo del cron gira (una volta al minuto) solo se esiste almeno una pianificazione attiva. */
  private syncCron(): void {
    const any = this.deps.schedules().some((s) => s.enabled);
    if (any && !this.cronTimer) this.armCron();
    else if (!any && this.cronTimer) {
      this.cronTimer.cancel();
      this.cronTimer = null;
    }
  }

  private armCron(): void {
    const now = Date.now();
    this.cronTimer = this.deps.tasks.after('automation', 'cron', 60_000 - (now % 60_000) + 50, () => {
      this.cronTimer = null;
      this.tickCron();
    });
  }

  /** True se il controllo del cron è armato (test). */
  get cronArmed(): boolean {
    return this.cronTimer !== null;
  }

  private arm(d: TimerDef): void {
    const st = this.timers.get(d.id) ?? { handle: null, due: false, lines: 0 };
    this.timers.set(d.id, st);
    st.handle?.cancel();
    const min = Math.max(1, d.intervalSec);
    const max = d.randomMaxSec > min ? d.randomMaxSec : min;
    const sec = min + Math.random() * (max - min);
    if (d.intervalSec <= 0 && d.lines > 0) {
      st.handle = null;
      st.due = true;
      return;
    }
    st.handle = this.deps.tasks.after('automation', `timer:${d.name}`, sec * 1000, () => {
      st.handle = null;
      st.due = true;
      this.tryFire(d.id);
    });
  }

  private tryFire(id: string): void {
    const d = this.deps.timers().find((x) => x.id === id);
    const st = this.timers.get(id);
    if (!d || !st || !d.enabled) return;
    // Entrambi i requisiti: intervallo trascorso e righe di chat sufficienti.
    if (!st.due || (d.lines > 0 && st.lines < d.lines)) return;
    st.due = false;
    st.lines = 0;
    this.deps.fire('timer', d.id, d.name, Date.now());
    if (d.repeat) this.arm(d);
    else {
      this.timers.delete(d.id);
      this.deps.disableTimer(d.id);
    }
  }

  /** Un messaggio di chat: conta per i timer con requisito di righe. */
  chatLine(): void {
    for (const [id, st] of this.timers) {
      st.lines++;
      if (st.due) this.tryFire(id);
    }
  }

  private tickCron(): void {
    if (!this.running) return;
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60_000);
    if (minute !== this.lastCronMinute) {
      this.lastCronMinute = minute;
      for (const s of this.deps.schedules()) {
        if (!s.enabled) continue;
        const match = parseCron(s.cron);
        if (match?.(now)) this.deps.fire('schedule', s.id, s.name, minute * 60_000);
      }
    }
    if (this.deps.schedules().some((s) => s.enabled)) this.armCron();
  }
}
