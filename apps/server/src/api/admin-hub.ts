import type { WebSocket } from 'ws';
import { roleCan, type AdminServerMessage, type Capability } from '@streamforge/shared';
import type { Config } from '../core/config.ts';
import { type App, originAllowed } from './http.ts';
import type { Scheduler, TaskHandle } from '../core/scheduler.ts';

/**
 * Capability necessaria per ricevere ogni messaggio live: la stessa che serve per leggere gli
 * stessi dati via REST (core/permissions.ts). `null` = nessun dato (solo il ping).
 */
export const MESSAGE_CAPABILITY = {
  event: 'events:read',
  overlay_clients: 'overlays:read',
  delivery_stats: 'system:read',
  action_run: 'automation:read',
  automation_debug: 'automation:read',
  automation_loop: 'automation:read',
  effect_job: 'effects:read',
  integration: 'integrations:read',
  moderation: 'chat:read',
  community: 'community:read',
  soundboard: 'soundboard:read',
  creator: 'creator:read',
  bridge: 'bridge:use',
  bridge_device: 'bridge:use',
  ping: null,
} as const satisfies Record<AdminServerMessage['type'], Capability | null>;

/**
 * WebSocket della dashboard: aggiornamenti live (eventi, client overlay, code).
 * Solo in uscita: tutti i comandi passano dalle API REST, protette da CSRF.
 * L'upgrade richiede sessione valida e origine ammessa (anti cross-site WebSocket hijacking).
 * Ogni messaggio va solo alle sessioni il cui ruolo ha la capability corrispondente
 * (MESSAGE_CAPABILITY). Il ruolo si rilegge al cambio di ruolo e a ogni controllo periodico.
 */
export class AdminHub {
  private readonly sockets = new Map<WebSocket, { sid: string; role: string }>();
  private readonly scheduler: Scheduler | null;
  private sweepTask: TaskHandle | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(clients: number) => void>();

  /**
   * Ruolo attuale della sessione, `null` se la sessione è chiusa (logout, revoca, scadenza):
   * in quel caso il canale live si chiude.
   */
  private readonly sessionRole: (sessionId: string) => string | null;

  /** Il controllo periodico (sessione ancora valida, ruolo, ping) è attivo solo con almeno una dashboard collegata. */
  constructor(sessionRole: (sessionId: string) => string | null, scheduler?: Scheduler) {
    this.sessionRole = sessionRole;
    this.scheduler = scheduler ?? null;
  }

  /** Notifica quando il numero di dashboard collegate passa da 0 a >0 o viceversa. */
  onClients(fn: (clients: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    const n = this.sockets.size;
    if (n > 0 && !this.sweepTask && !this.timer) {
      if (this.scheduler) this.sweepTask = this.scheduler.every('admin-hub', 'sweep', 25_000, () => this.sweep());
      else {
        this.timer = setInterval(() => this.sweep(), 25_000);
        this.timer.unref();
      }
    } else if (n === 0) {
      this.sweepTask?.cancel();
      this.sweepTask = null;
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    }
    for (const fn of this.listeners) fn(n);
  }

  private sweep(): void {
    this.refreshRoles();
    this.broadcast({ type: 'ping', t: Date.now() });
  }

  /** Rilegge il ruolo di ogni canale (dopo un cambio di ruolo); chiude quelli di sessioni terminate. */
  refreshRoles(): void {
    for (const [s, entry] of this.sockets) {
      const role = this.sessionRole(entry.sid);
      if (role === null) s.close(4401, 'session_ended');
      else entry.role = role;
    }
  }

  /** Chiude subito i canali live di una sessione terminata. */
  endSession(sessionId: string): void {
    for (const [s, e] of this.sockets) if (e.sid === sessionId) s.close(4401, 'session_ended');
  }

  register(app: App, config: Config): void {
    app.get(
      '/ws/admin',
      {
        websocket: true,
        preValidation: async (req, reply) => {
          if (!req.session) return reply.code(401).send({ error: 'unauthenticated' });
          if (!req.headers.origin || !originAllowed(req, config.extraOrigins)) return reply.code(403).send({ error: 'bad_origin' });
        },
      },
      (socket, req) => {
        this.sockets.set(socket, { sid: req.session!.id, role: req.session!.user.role });
        this.changed();
        socket.on('close', () => {
          this.sockets.delete(socket);
          this.changed();
        });
        socket.on('message', () => {
          /* nessun comando via WebSocket */
        });
      },
    );
  }

  broadcast(msg: AdminServerMessage): void {
    const cap: Capability | null = MESSAGE_CAPABILITY[msg.type];
    let data: string | null = null;
    for (const [s, e] of this.sockets) {
      if (s.readyState !== s.OPEN || (cap && !roleCan(e.role, cap))) continue;
      s.send((data ??= JSON.stringify(msg)));
    }
  }

  close(): void {
    this.sweepTask?.cancel();
    this.sweepTask = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.sockets.keys()) s.close(1001, 'shutdown');
    this.sockets.clear();
    this.listeners.clear();
  }

  get size(): number {
    return this.sockets.size;
  }
}
