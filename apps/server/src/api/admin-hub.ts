import type { WebSocket } from 'ws';
import type { AdminServerMessage } from '@streamforge/shared';
import type { Config } from '../core/config.ts';
import { type App, originAllowed } from './http.ts';

/**
 * WebSocket della dashboard: aggiornamenti live (eventi, client overlay, code).
 * Solo in uscita: tutti i comandi passano dalle API REST, protette da CSRF.
 * L'upgrade richiede sessione valida e origine ammessa (anti cross-site WebSocket hijacking).
 */
export class AdminHub {
  private readonly sockets = new Map<WebSocket, string>();
  private readonly timer: NodeJS.Timeout;

  /** @param sessionAlive verifica periodica: una sessione chiusa (logout, revoca) perde subito anche il canale live. */
  private readonly sessionAlive: (sessionId: string) => boolean;

  constructor(sessionAlive: (sessionId: string) => boolean) {
    this.sessionAlive = sessionAlive;
    this.timer = setInterval(() => this.sweep(), 25_000);
    this.timer.unref();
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
        socket.on('close', () => this.sockets.delete(socket));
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
    clearInterval(this.timer);
    for (const s of this.sockets.keys()) s.close(1001, 'shutdown');
    this.sockets.clear();
  }

  get size(): number {
    return this.sockets.size;
  }
}
