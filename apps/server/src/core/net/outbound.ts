import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import type { Logger } from '../logger.ts';

/**
 * Richieste HTTP in uscita: un solo punto per tutte le integrazioni e le automazioni.
 *
 * Protezioni:
 * - **SSRF**: con la politica `public` (predefinita) sono bloccati loopback, reti private,
 *   link-local, CGNAT, multicast, indirizzi riservati e i loro equivalenti IPv6/IPv4-mapped.
 *   Il controllo avviene **nella risoluzione DNS usata dalla connessione** (lookup del socket):
 *   un nome che risolve prima in un IP pubblico e poi in uno privato (DNS rebinding) viene
 *   bloccato al momento della connessione, non solo in un controllo preliminare.
 * - `lan`: ammessa anche la rete locale (dispositivi smart, OBS), mai i metadati cloud
 *   (169.254.169.254), `0.0.0.0` né il loopback (127.0.0.0/8, ::1): il loopback è StreamForge
 *   stesso o il suo container, e raggiungerlo darebbe accesso alle sue API interne e a cicli HTTP
 *   (azione → webhook in entrata → azione) che nessuna catena di automazione vede.
 * - `trusted`: endpoint fissi decisi dal codice (per esempio le API ufficiali di Twitch o un
 *   server simulato nei test), senza controllo degli indirizzi ma con gli altri limiti.
 * - Solo `http:` e `https:`, niente credenziali nell'URL.
 * - Redirect seguiti al massimo `maxRedirects` volte, **ricontrollando** ogni destinazione
 *   (predefinito: nessun redirect).
 * - Timeout totale, dimensione massima della risposta letta in streaming (la connessione viene
 *   chiusa oltre il limite), dimensione massima del corpo inviato.
 * - Limite di richieste al minuto per host.
 */

export type OutboundPolicy = 'public' | 'lan' | 'trusted';

export interface OutboundRequest {
  url: string | URL;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  policy?: OutboundPolicy;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface OutboundResponse {
  status: number;
  headers: IncomingHttpHeaders;
  url: string;
  /** Corpo come testo UTF-8 (già limitato a maxResponseBytes). */
  text(): string;
  json<T = unknown>(): T;
  bytes: Uint8Array;
  ok: boolean;
}

export class OutboundError extends Error {
  readonly code: 'blocked' | 'invalid_url' | 'timeout' | 'too_large' | 'rate_limited' | 'network' | 'redirect';
  constructor(code: OutboundError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const PRIVATE_V4 = [/^10\./, /^127\./, /^0\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^192\.0\.0\./, /^192\.0\.2\./, /^198\.1[89]\./, /^198\.51\.100\./, /^203\.0\.113\./, /^22[4-9]\./, /^2[3-5]\d\./];

/** Indirizzo non pubblico (privato, loopback, link-local, riservato, multicast). */
export function isNonPublicAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return PRIVATE_V4.some((r) => r.test(ip));
  if (fam !== 6) return true;
  const v = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return isNonPublicAddress(mapped[1]!);
  // ::ffff:7f00:1 (forma esadecimale dell'IPv4-mapped)
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v);
  if (hexMapped) {
    const n = (parseInt(hexMapped[1]!, 16) << 16) | parseInt(hexMapped[2]!, 16);
    return isNonPublicAddress([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
  }
  return v === '::1' || v === '::' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff') || v.startsWith('64:ff9b:') || v.startsWith('2001:db8') || v.startsWith('100::');
}

/** Sempre bloccati, anche in LAN: metadati delle istanze cloud e indirizzo "qualsiasi". */
function alwaysBlocked(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, '');
  return v === '169.254.169.254' || v === '0.0.0.0' || v === '::' || v === 'fd00:ec2::254';
}

/** Loopback, anche nelle forme IPv4-mapped (::ffff:127.0.0.1, ::ffff:7f00:1, ::127.0.0.1). */
export function isLoopbackAddress(ip: string): boolean {
  const v = ip.toLowerCase();
  if (isIP(v) === 4) return v.startsWith('127.');
  if (v === '::1') return true;
  const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return mapped[1]!.startsWith('127.');
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v);
  return !!hexMapped && parseInt(hexMapped[1]!, 16) >> 8 === 127;
}

export function checkAddress(ip: string, policy: OutboundPolicy): string | null {
  if (policy === 'trusted') return null;
  if (alwaysBlocked(ip)) return 'Indirizzo bloccato (metadati o indirizzo non valido)';
  if (policy === 'public' && isNonPublicAddress(ip)) return 'Indirizzo della rete locale bloccato';
  if (isLoopbackAddress(ip)) return 'Indirizzo locale (loopback) bloccato anche con la rete locale ammessa';
  return null;
}

const MAX_BODY_BYTES = 1024 * 1024;

export interface OutboundOptions {
  log?: Logger;
  /** Risolutore DNS (sostituibile nei test, per esempio per simulare il DNS rebinding). */
  lookup?: (host: string) => Promise<LookupAddress[]>;
  perHostPerMinute?: number;
  now?: () => number;
}

export class OutboundHttp {
  private readonly log: Logger | null;
  private readonly resolve: (host: string) => Promise<LookupAddress[]>;
  private readonly perHost: number;
  private readonly now: () => number;
  private readonly windows = new Map<string, number[]>();
  readonly stats = { requests: 0, blocked: 0, errors: 0 };

  constructor(o: OutboundOptions = {}) {
    this.log = o.log ?? null;
    this.resolve = o.lookup ?? ((host) => new Promise((res, rej) => dnsLookup(host, { all: true }, (err, addrs) => (err ? rej(err) : res(addrs)))));
    this.perHost = o.perHostPerMinute ?? 120;
    this.now = o.now ?? Date.now;
  }

  /** Valida un URL secondo la politica (senza connettersi). */
  async checkUrl(raw: string | URL, policy: OutboundPolicy = 'public'): Promise<URL> {
    const u = this.parse(raw, policy);
    if (policy === 'trusted') return u;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await this.resolve(host).catch(() => []);
    if (!addrs.length) throw new OutboundError('network', `Impossibile risolvere ${host}`);
    for (const a of addrs) {
      const why = checkAddress(a.address, policy);
      if (why) {
        this.stats.blocked++;
        throw new OutboundError('blocked', why);
      }
    }
    return u;
  }

  private parse(raw: string | URL, _policy: OutboundPolicy): URL {
    let u: URL;
    try {
      u = new URL(String(raw));
    } catch {
      throw new OutboundError('invalid_url', 'URL non valido');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new OutboundError('invalid_url', 'Sono ammessi solo URL http e https');
    if (u.username || u.password) throw new OutboundError('invalid_url', 'Credenziali nell’URL non ammesse');
    return u;
  }

  private rateLimit(host: string): void {
    const t = this.now();
    const w = (this.windows.get(host) ?? []).filter((x) => t - x < 60_000);
    if (w.length >= this.perHost) throw new OutboundError('rate_limited', `Troppe richieste verso ${host}: riprova tra poco`);
    w.push(t);
    this.windows.set(host, w);
    if (this.windows.size > 500) for (const [k, v] of this.windows) if (!v.some((x) => t - x < 60_000)) this.windows.delete(k);
  }

  async request(r: OutboundRequest): Promise<OutboundResponse> {
    const policy = r.policy ?? 'public';
    const timeoutMs = Math.min(Math.max(r.timeoutMs ?? 10_000, 100), 60_000);
    const maxBytes = Math.min(Math.max(r.maxResponseBytes ?? 256 * 1024, 1), 16 * 1024 * 1024);
    const maxRedirects = Math.min(Math.max(r.maxRedirects ?? 0, 0), 5);
    const body = r.body == null ? null : typeof r.body === 'string' ? Buffer.from(r.body) : Buffer.from(r.body);
    if (body && body.length > MAX_BODY_BYTES) throw new OutboundError('too_large', 'Corpo della richiesta troppo grande');
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = r.signal ? AbortSignal.any([r.signal, deadline]) : deadline;
    let url = this.parse(r.url, policy);
    let method = (r.method ?? 'GET').toUpperCase();
    let sendBody = body;
    this.stats.requests++;
    for (let hop = 0; ; hop++) {
      this.rateLimit(url.host);
      const res = await this.once(url, method, r.headers ?? {}, sendBody, policy, maxBytes, signal, timeoutMs);
      const loc = res.headers.location;
      if (res.status >= 300 && res.status < 400 && typeof loc === 'string' && maxRedirects > 0) {
        if (hop >= maxRedirects) throw new OutboundError('redirect', 'Troppi redirect');
        url = this.parse(new URL(loc, url), policy);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          sendBody = null;
        }
        continue;
      }
      return res;
    }
  }

  private once(url: URL, method: string, headers: Record<string, string>, body: Buffer | null, policy: OutboundPolicy, maxBytes: number, signal: AbortSignal, timeoutMs: number): Promise<OutboundResponse> {
    // Il controllo degli indirizzi avviene nella lookup usata dal socket: niente finestra tra controllo e connessione.
    const lookup: LookupFunction = (hostname, options, cb) => {
      const done = cb as unknown as (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
      this.resolve(hostname).then(
        (addrs) => {
          for (const a of addrs) {
            const why = checkAddress(a.address, policy);
            if (why) {
              this.stats.blocked++;
              return done(new OutboundError('blocked', why) as unknown as NodeJS.ErrnoException, '', 4);
            }
          }
          if (!addrs.length) return done(Object.assign(new Error(`Impossibile risolvere ${hostname}`), { code: 'ENOTFOUND' }), '', 4);
          if ((options as { all?: boolean }).all) return done(null, addrs);
          const a = addrs[0]!;
          done(null, a.address, a.family);
        },
        (err: NodeJS.ErrnoException) => done(err, '', 4),
      );
    };
    return new Promise((resolve, reject) => {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host)) {
        const why = checkAddress(host, policy);
        if (why) {
          this.stats.blocked++;
          return reject(new OutboundError('blocked', why));
        }
      }
      const opts: RequestOptions = {
        method,
        headers: { 'user-agent': 'StreamForge', ...headers, ...(body ? { 'content-length': String(body.length) } : {}) },
        signal,
        timeout: timeoutMs,
        ...(isIP(host) ? {} : { lookup }),
      };
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, opts, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            req.destroy(new OutboundError('too_large', `Risposta oltre ${maxBytes} byte`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const bytes = new Uint8Array(Buffer.concat(chunks));
          const status = res.statusCode ?? 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: res.headers,
            url: url.toString(),
            bytes,
            text: () => Buffer.from(bytes).toString('utf8'),
            json: <T>() => JSON.parse(Buffer.from(bytes).toString('utf8')) as T,
          });
        });
        res.on('error', (e) => reject(this.wrap(e, signal)));
      });
      req.on('timeout', () => req.destroy(new OutboundError('timeout', 'Tempo scaduto')));
      req.on('error', (e) => {
        this.stats.errors++;
        reject(this.wrap(e, signal));
      });
      if (body) req.write(body);
      req.end();
    });
  }

  private wrap(e: unknown, signal: AbortSignal): Error {
    if (e instanceof OutboundError) return e;
    if (signal.aborted) {
      const reason = signal.reason as Error | undefined;
      if (reason?.name === 'TimeoutError') return new OutboundError('timeout', 'Tempo scaduto');
      return reason instanceof Error ? reason : new OutboundError('network', 'Richiesta annullata');
    }
    const err = e as NodeJS.ErrnoException;
    const blocked = (err as { cause?: unknown }).cause;
    if (blocked instanceof OutboundError) return blocked;
    this.log?.debug({ err }, 'Richiesta in uscita fallita');
    return new OutboundError('network', err.code ? `Errore di rete (${err.code})` : 'Errore di rete');
  }
}
