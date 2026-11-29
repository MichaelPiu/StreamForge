import type { WebSocket } from 'ws';
import type { AdminServerMessage } from '@streamforge/shared';
import type { Config } from '../core/config.ts';
import { type App, originAllowed } from './http.ts';
import type { Scheduler, TaskHandle } from '../core/scheduler.ts';

/**
 * WebSocket della dashboard: aggiornamenti live (eventi, client overlay, code).
 * Solo in uscita: tutti i comandi passano dalle API REST, protette da CSRF.
 * L'upgrade richiede sessione valida e origine ammessa (anti cross-site WebSocket hijacking).
 */
export class AdminHub {
  private readonly sockets = new Map<WebSocket, string>();
  private readonly scheduler: Scheduler | null;
  private sweepTask: TaskHandle | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(clients: number) => void>();

  /** @param sessionAlive verifica periodica: una sessione chiusa (logout, revoca) perde subito anche il canale live. */
  private readonly sessionAlive: (sessionId: string) => boolean;

  /** Il controllo periodico (sessione ancora valida, ping) è attivo solo con almeno una dashboard collegata. */
  constructor(sessionAlive: (sessionId: string) => boolean, scheduler?: Scheduler) {
    this.sessionAlive = sessionAlive;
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
    for (const [s, sid] of this.sockets) {
      if (!this.sessionAlive(sid)) s.close(4401, 'session_ended');
    }
    this.broadcast({ type: 'ping', t: Date.now() });
  }

  /** Chiude subito i canali live di una sessione terminata. */
  endSession(sessionId: string): void {
    for (const [s, sid] of this.sockets) if (sid === sessionId) s.close(4401, 'session_ended');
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
        this.sockets.set(socket, req.session!.id);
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
    const data = JSON.stringify(msg);
    for (const s of this.sockets.keys()) if (s.readyState === s.OPEN) s.send(data);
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
