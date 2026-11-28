import pino, { type Logger } from 'pino';
import { Writable } from 'node:stream';
import type { LogEntry } from '@streamforge/shared';

export type { Logger };

/** Chiavi oscurate ovunque compaiano nei log (SECURITY_PLAN §4). */
export const REDACT_PATHS = [
  'password',
  '*.password',
  'newPassword',
  '*.newPassword',
  'currentPassword',
  '*.currentPassword',
  'token',
  '*.token',
  'secret',
  '*.secret',
  'csrfToken',
  '*.csrfToken',
  'recoveryKey',
  '*.recoveryKey',
  'masterKey',
  '*.masterKey',
  'key',
  '*.key',
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
];

/** Il token degli overlay è nel percorso: va mascherato anche negli URL registrati. */
export function maskUrl(url: string): string {
  return url.replace(/(\/overlay\/[a-z0-9-]+\/)[A-Za-z0-9_-]{8,}/gi, '$1***');
}

/** Ultime righe di log in memoria, mostrate nella pagina Diagnostica. */
export class LogRing {
  private readonly items: LogEntry[] = [];
  private readonly max: number;
  constructor(max = 500) {
    this.max = max;
  }
  push(e: LogEntry) {
    this.items.push(e);
    if (this.items.length > this.max) this.items.shift();
  }
  list(limit = 200): LogEntry[] {
    return this.items.slice(-limit);
  }
}

const LEVELS: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };

export function createLogger(opts: { level: string; ring?: LogRing; destination?: NodeJS.WritableStream }): Logger {
  const streams: pino.StreamEntry[] = [{ level: opts.level as pino.Level, stream: opts.destination ?? process.stdout }];
  if (opts.ring) {
    const ring = opts.ring;
    streams.push({
      level: 'info',
      stream: new Writable({
        write(chunk, _enc, cb) {
          try {
            const o = JSON.parse(String(chunk));
            ring.push({ time: o.time, level: LEVELS[o.level] ?? String(o.level), msg: o.msg, module: o.module });
          } catch {
            /* riga non JSON: ignorata */
          }
          cb();
        },
      }),
    });
  }
  return pino(
    {
      level: opts.level,
      base: undefined,
      redact: { paths: REDACT_PATHS, censor: '[oscurato]' },
      serializers: {
        req: (req: { method: string; url: string; ip?: string }) => ({ method: req.method, url: maskUrl(req.url), ip: req.ip }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
        err: pino.stdSerializers.err,
      },
    },
    pino.multistream(streams),
  );
}
