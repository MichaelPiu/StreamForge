import type { OsAdapter } from './adapters/types.ts';
import type { BridgeEventType } from './protocol.ts';

export interface OsWatcherOptions {
  adapter: OsAdapter;
  pollIntervalMs?: number;
  idleThresholdSec?: number;
  canEmit: () => boolean;
  emit: (eventType: BridgeEventType, data: Record<string, string | number | boolean>) => void;
}

/**
 * Osservatore degli eventi del sistema operativo (finestra attiva, app avviate/chiuse,
 * inattività, volume/muto). Emette eventi solo al cambiamento di stato e solo quando il
 * dispositivo ha il permesso `events:emit`.
 */
export class OsEventWatcher {
  private readonly adapter: OsAdapter;
  private readonly pollIntervalMs: number;
  private readonly idleThresholdSec: number;
  private readonly canEmit: () => boolean;
  private readonly emit: OsWatcherOptions['emit'];
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  private lastWindowKey: string | null = null;
  private lastApps: Set<string> | null = null;
  private lastIdle: boolean | null = null;
  private lastAudioKey: string | null = null;

  constructor(opts: OsWatcherOptions) {
    this.adapter = opts.adapter;
    const minPoll = opts.adapter.platform === 'win32' ? 5000 : 500;
    const defPoll = opts.adapter.platform === 'win32' ? 5000 : 2000;
    this.pollIntervalMs = Math.max(minPoll, opts.pollIntervalMs ?? defPoll);
    this.idleThresholdSec = Math.max(5, opts.idleThresholdSec ?? 60);
    this.canEmit = opts.canEmit;
    this.emit = opts.emit;
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.ticking || !this.canEmit()) return;
    this.ticking = true;
    try {
      let win: { windowId?: string; app: string; title: string } | null | undefined;
      let runningApps: string[] | undefined;
      let idleSec: number | null | undefined;
      let audio: { volume: number; muted: boolean } | null | undefined;

      if (this.adapter.pollSnapshot) {
        try {
          const snap = await this.adapter.pollSnapshot();
          win = snap.window;
          runningApps = snap.apps;
          idleSec = snap.idleSec;
          audio = snap.audio;
        } catch {
          /* sonda combinata non disponibile */
        }
      } else {
        try {
          win = await this.adapter.getActiveWindow();
        } catch {
          /* */
        }
        try {
          runningApps = await this.adapter.getRunningApps();
        } catch {
          /* */
        }
        try {
          idleSec = await this.adapter.getIdleSeconds();
        } catch {
          /* */
        }
        try {
          audio = await this.adapter.getVolume();
        } catch {
          /* */
        }
      }

      if (win) {
        const key = `${win.windowId ?? ''}\u0000${win.app}\u0000${win.title}`;
        if (this.lastWindowKey !== null && this.lastWindowKey !== key) {
          this.emit('os.window_changed', {
            app: win.app.slice(0, 120),
            title: win.title.slice(0, 200),
            ...(win.windowId ? { windowId: win.windowId } : {}),
          });
        }
        this.lastWindowKey = key;
      }

      if (runningApps) {
        const apps = new Set(runningApps);
        if (this.lastApps !== null) {
          for (const app of apps) {
            if (!this.lastApps.has(app)) this.emit('os.app_started', { app: app.slice(0, 120) });
          }
          for (const app of this.lastApps) {
            if (!apps.has(app)) this.emit('os.app_stopped', { app: app.slice(0, 120) });
          }
        }
        this.lastApps = apps;
      }

      if (idleSec !== undefined && idleSec !== null) {
        const isIdle = idleSec >= this.idleThresholdSec;
        if (this.lastIdle !== null && this.lastIdle !== isIdle) {
          this.emit('os.idle', { state: isIdle ? 'idle' : 'active', idleSec });
        }
        this.lastIdle = isIdle;
      }

      if (audio) {
        const key = `${audio.volume}:${audio.muted}`;
        if (this.lastAudioKey !== null && this.lastAudioKey !== key) {
          this.emit('os.audio_changed', { volume: audio.volume, muted: audio.muted });
        }
        this.lastAudioKey = key;
      }
    } finally {
      this.ticking = false;
    }
  }
}
