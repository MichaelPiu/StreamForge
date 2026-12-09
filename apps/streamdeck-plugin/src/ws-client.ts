import type { Agent as HttpAgent, ClientRequestArgs, IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import { randomUUID } from 'node:crypto';
import WebSocket, { type ClientOptions, type RawData } from 'ws';
import { parseRetryAfterMs, type SecretProvider } from './api-client.ts';
import {
  TransportSecurityError,
  createPinnedLookup,
  validateTransportUrl,
  type DnsResolver,
  type TransportPolicyOptions,
} from './transport.ts';

export const MAX_WS_MESSAGE_BYTES = 16 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8000;
const DEFAULT_WELCOME_TIMEOUT_MS = 5000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;

export type WsAllowedMethod =
  | 'getStatus'
  | 'obsGetStatus'
  | 'obsGetScenes'
  | 'obsSelectScene'
  | 'obsSetMute'
  | 'obsControlOutput'
  | 'getActions'
  | 'doAction'
  | 'publish'
  | 'getGlobal';

export type ExternalWsErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'scope'
  | 'invalid_input'
  | 'unknown_method'
  | 'obs_unavailable'
  | 'server_error'
  | 'timeout'
  | 'aborted'
  | 'network_error'
  | 'message_too_big'
  | 'invalid_response'
  | 'missing_credentials'
  | 'transport_error';

export class ExternalWsError extends Error {
  readonly code: ExternalWsErrorCode;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(code: ExternalWsErrorCode, message: string, opts: { statusCode?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'ExternalWsError';
    this.code = code;
    if (opts.statusCode !== undefined) this.statusCode = opts.statusCode;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface WsWelcomePayload {
  name: string;
  scopes: string[];
  version: string;
}

export type WsCloseAction = 'stop_unauthorized' | 'stop_replaced' | 'rate_limited' | 'reconnect' | 'closed';

export interface WsCloseInfo {
  code: number;
  reason: string;
  action: WsCloseAction;
  retryAfterMs?: number;
}

export interface WsClientSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'unexpected-response', listener: (req: unknown, res: IncomingMessage) => void): this;
}

export type WsExtendedClientOptions = Omit<ClientOptions, 'agent'> & {
  lookup?: LookupFunction;
  agent?: HttpAgent | false;
};

export type WsSocketFactory = (url: string, options: WsExtendedClientOptions) => WsClientSocket;

export interface ExternalWsClientOptions extends TransportPolicyOptions {
  baseUrl: string;
  secretProvider: SecretProvider;
  sessionId?: string;
  handshakeTimeoutMs?: number;
  welcomeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  pongTimeoutMs?: number;
  requestTimeoutMs?: number;
  dnsResolver?: DnsResolver;
  socketFactory?: WsSocketFactory;
}

function rawByteLength(raw: RawData): number {
  if (Buffer.isBuffer(raw)) return raw.byteLength;
  if (Array.isArray(raw)) return raw.reduce((n, b) => n + b.byteLength, 0);
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  return Buffer.byteLength(String(raw), 'utf8');
}

function classifyCloseCode(code: number, locallyClosed: boolean): WsCloseAction {
  if (code === 4401) return 'stop_unauthorized';
  if (code === 4409) return 'stop_replaced';
  if (code === 4429) return 'rate_limited';
  if (locallyClosed) return 'closed';
  return 'reconnect';
}

function mapServerErrorCode(code: string | undefined, message: string): ExternalWsError {
  switch (code) {
    case 'scope':
      return new ExternalWsError('scope', message, { statusCode: 403 });
    case 'invalid_input':
      return new ExternalWsError('invalid_input', message, { statusCode: 400 });
    case 'unknown_method':
      return new ExternalWsError('unknown_method', message, { statusCode: 400 });
    case 'rate_limited':
    case 'auth_rate_limited':
      return new ExternalWsError('rate_limited', message, { statusCode: 429, retryAfterMs: 30_000 });
    case 'obs_unavailable':
      return new ExternalWsError('obs_unavailable', message, { statusCode: 503 });
    case 'obs_error':
      return new ExternalWsError('server_error', message, { statusCode: 502 });
    case 'message_too_big':
      return new ExternalWsError('message_too_big', message);
    default:
      return new ExternalWsError('server_error', message);
  }
}

const defaultSocketFactory: WsSocketFactory = (url, options) =>
  new WebSocket(url, options as ClientRequestArgs & ClientOptions) as unknown as WsClientSocket;

/**
 * Client WebSocket per `/ws/ext` (Fase 3, Step 3.3b.2).
 *
 * - Autentica tramite header `Authorization: Bearer` + `X-Session-Id` nell'handshake (senza `Origin`).
 * - Applica `validateTransportUrl()` e `createPinnedLookup()` (`agent: false`) senza fallback al resolver OS.
 * - Non implementa loop di riconnessione o backoff (delegati a `ConnectionManager` nella 3.3b.3).
 */
export class ExternalWsClient {
  private readonly baseUrl: string;
  private readonly allowInsecureLan: boolean;
  private readonly secretProvider: SecretProvider;
  private readonly sessionId: string;
  private readonly handshakeTimeoutMs: number;
  private readonly welcomeTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly dnsResolver?: DnsResolver;
  private readonly socketFactory: WsSocketFactory;

  private ws: WsClientSocket | null = null;
  private welcomed: WsWelcomePayload | null = null;
  private connectPromise: Promise<WsWelcomePayload> | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private welcomeTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private reqSeq = 0;
  private closingLocally = false;
  private disposed = false;

  private readonly pendingRequests = new Map<
    string,
    { resolve: (data: unknown) => void; reject: (err: ExternalWsError) => void; timer: NodeJS.Timeout }
  >();
  private pendingSubscribe: {
    resolve: (events: string[]) => void;
    reject: (err: ExternalWsError) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  private readonly eventListeners = new Set<(event: Record<string, unknown>) => void>();
  private readonly customListeners = new Set<(msg: { name: string; data: unknown }) => void>();
  private readonly closeListeners = new Set<(info: WsCloseInfo) => void>();
  private readonly errorListeners = new Set<(err: ExternalWsError) => void>();

  constructor(options: ExternalWsClientOptions) {
    this.baseUrl = options.baseUrl;
    this.allowInsecureLan = options.allowInsecureLan === true;
    this.secretProvider = options.secretProvider;
    this.sessionId = options.sessionId ?? randomUUID();
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.welcomeTimeoutMs = options.welcomeTimeoutMs ?? DEFAULT_WELCOME_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.dnsResolver = options.dnsResolver;
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.welcomed !== null && !this.disposed;
  }

  get welcomeInfo(): WsWelcomePayload | null {
    return this.welcomed;
  }

  onEvent(fn: (event: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onCustom(fn: (msg: { name: string; data: unknown }) => void): () => void {
    this.customListeners.add(fn);
    return () => this.customListeners.delete(fn);
  }

  onClose(fn: (info: WsCloseInfo) => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  onError(fn: (err: ExternalWsError) => void): () => void {
    this.errorListeners.add(fn);
    return () => this.errorListeners.delete(fn);
  }

  async connect(): Promise<WsWelcomePayload> {
    if (this.disposed) {
      throw new ExternalWsError('aborted', 'Client WebSocket arrestato');
    }
    if (this.welcomed && this.ws?.readyState === WebSocket.OPEN) {
      return this.welcomed;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.openConnection();
    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async openConnection(): Promise<WsWelcomePayload> {
    const validation = validateTransportUrl(this.baseUrl, { allowInsecureLan: this.allowInsecureLan });
    if (!validation.ok) {
      throw new ExternalWsError('transport_error', validation.message);
    }

    const headers: Record<string, string> = {
      'x-session-id': this.sessionId,
    };
    {
      let secret: string | null;
      try {
        secret = await this.secretProvider();
      } catch {
        throw new ExternalWsError('missing_credentials', 'Impossibile leggere la chiave API dal vault');
      }
      if (!secret) {
        throw new ExternalWsError('missing_credentials', 'Chiave API assente nel vault');
      }
      if (this.disposed) {
        throw new ExternalWsError('aborted', 'Client WebSocket arrestato');
      }
      headers.authorization = `Bearer ${secret}`;
    }

    const lookup = createPinnedLookup(validation.wsUrl, { allowInsecureLan: this.allowInsecureLan }, this.dnsResolver);
    const isTls = validation.encrypted;
    const wsOpts: WsExtendedClientOptions = {
      headers,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_WS_MESSAGE_BYTES,
      handshakeTimeout: this.handshakeTimeoutMs,
      agent: false,
      lookup,
      ...(isTls ? { rejectUnauthorized: true } : {}),
    };

    const socket = this.socketFactory(`${validation.wsUrl}/ws/ext`, wsOpts);
    this.ws = socket;
    this.welcomed = null;
    this.closingLocally = false;

    return new Promise<WsWelcomePayload>((resolve, reject) => {
      let connectPhase: 'pending' | 'welcomed' | 'failed' = 'pending';
      const failConnect = (err: ExternalWsError) => {
        if (connectPhase !== 'pending') return;
        connectPhase = 'failed';
        this.clearTimers();
        if (this.ws === socket) {
          this.ws = null;
        }
        try {
          socket.terminate();
        } catch {
          /* socket già chiuso */
        }
        reject(err);
      };

      // Fase 1: handshake HTTP/TLS fino a 'open' (distinto dalla fase welcome).
      this.handshakeTimer = setTimeout(() => {
        failConnect(new ExternalWsError('timeout', `Timeout handshake WebSocket (${this.handshakeTimeoutMs} ms)`));
      }, this.handshakeTimeoutMs);
      this.handshakeTimer.unref();

      socket.on('open', () => {
        if (connectPhase !== 'pending') return;
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        // Fase 2: attesa messaggio 'welcome' dopo apertura socket.
        if (!this.welcomeTimer) {
          this.welcomeTimer = setTimeout(() => {
            failConnect(new ExternalWsError('timeout', `Timeout welcome WebSocket (${this.welcomeTimeoutMs} ms)`));
          }, this.welcomeTimeoutMs);
          this.welcomeTimer.unref();
        }
      });

      socket.on('unexpected-response', (_req, res) => {
        const status = res.statusCode ?? 0;
        if (status === 401) {
          failConnect(new ExternalWsError('unauthorized', 'Chiave API non valida o revocata', { statusCode: 401 }));
        } else if (status === 403) {
          failConnect(new ExternalWsError('forbidden', 'Connessione WebSocket rifiutata (403)', { statusCode: 403 }));
        } else if (status === 429) {
          const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
          failConnect(new ExternalWsError('rate_limited', 'Troppe connessioni o tentativi falliti (429)', { statusCode: 429, retryAfterMs }));
        } else {
          failConnect(new ExternalWsError('network_error', `Handshake WebSocket rifiutato (HTTP ${status})`, { statusCode: status }));
        }
      });

      socket.on('error', (err) => {
        if (connectPhase === 'failed') return;
        const mapped =
          err instanceof TransportSecurityError
            ? new ExternalWsError('transport_error', err.message)
            : new ExternalWsError('network_error', 'Errore di connessione WebSocket');
        if (connectPhase === 'pending') {
          failConnect(mapped);
        } else {
          this.emitError(mapped);
        }
      });

      socket.on('message', (raw, isBinary) => {
        if (connectPhase === 'failed') return;
        if (isBinary) {
          this.emitError(new ExternalWsError('invalid_response', 'Frame binario non supportato su /ws/ext'));
          return;
        }
        if (rawByteLength(raw) > MAX_WS_MESSAGE_BYTES) {
          this.emitError(new ExternalWsError('message_too_big', 'Messaggio WebSocket oltre 16 KiB'));
          socket.close(1009, 'message_too_big');
          return;
        }

        let msg: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(String(raw));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not object');
          }
          msg = parsed as Record<string, unknown>;
        } catch {
          this.emitError(new ExternalWsError('invalid_response', 'Messaggio JSON malformato su /ws/ext'));
          return;
        }

        if (connectPhase === 'pending' && msg.type === 'welcome') {
          if (typeof msg.name !== 'string' || !Array.isArray(msg.scopes) || typeof msg.version !== 'string') {
            failConnect(new ExternalWsError('invalid_response', 'Payload welcome non valido'));
            return;
          }
          connectPhase = 'welcomed';
          if (this.handshakeTimer) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
          }
          if (this.welcomeTimer) {
            clearTimeout(this.welcomeTimer);
            this.welcomeTimer = null;
          }
          const payload: WsWelcomePayload = {
            name: msg.name,
            scopes: msg.scopes.filter((s): s is string => typeof s === 'string'),
            version: msg.version,
          };
          this.welcomed = payload;
          this.startHeartbeat(socket);
          resolve(payload);
          return;
        }

        this.handleMessage(msg);
      });

      socket.on('close', (code, reasonBuf) => {
        const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
        this.clearTimers();
        if (this.ws === socket) {
          this.ws = null;
        }
        this.welcomed = null;

        if (connectPhase === 'failed') {
          return;
        }

        if (connectPhase === 'pending') {
          if (this.disposed || this.closingLocally) {
            failConnect(new ExternalWsError('aborted', 'Client WebSocket arrestato'));
          } else if (code === 4401) {
            failConnect(new ExternalWsError('unauthorized', 'Chiave API non valida o revocata (4401)', { statusCode: 401 }));
          } else if (code === 4429) {
            failConnect(new ExternalWsError('rate_limited', 'Limite connessioni o autenticazioni superato (4429)', { statusCode: 429, retryAfterMs: 30_000 }));
          } else {
            failConnect(new ExternalWsError('network_error', `Connessione WebSocket chiusa prima di welcome (${code})`));
          }
          return;
        }

        this.rejectAllPending(new ExternalWsError('network_error', `Connessione WebSocket chiusa (${code})`));
        const action = classifyCloseCode(code, this.closingLocally);
        const info: WsCloseInfo = {
          code,
          reason,
          action,
          ...(action === 'rate_limited' ? { retryAfterMs: 30_000 } : {}),
        };
        for (const fn of this.closeListeners) fn(info);
      });
    });
  }

  async subscribe(events: string[]): Promise<string[]> {
    this.ensureOpen();
    if (this.pendingSubscribe) {
      throw new ExternalWsError('invalid_input', 'Sottoscrizione già in corso');
    }
    const cleanEvents = events.filter((e) => typeof e === 'string' && e.length > 0 && e.length <= 64).slice(0, 100);
    const payload = JSON.stringify({ type: 'subscribe', events: cleanEvents });

    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSubscribe = null;
        reject(new ExternalWsError('timeout', 'Timeout risposta subscribe WebSocket'));
      }, this.requestTimeoutMs);
      timer.unref();
      this.pendingSubscribe = { resolve, reject, timer };
      try {
        this.sendSerialized(payload);
      } catch (err) {
        clearTimeout(timer);
        if (this.pendingSubscribe?.timer === timer) {
          this.pendingSubscribe = null;
        }
        reject(err instanceof ExternalWsError ? err : new ExternalWsError('network_error', 'Invio subscribe fallito'));
      }
    });
  }

  async request<T = unknown>(method: WsAllowedMethod, params?: Record<string, unknown>): Promise<T> {
    this.ensureOpen();
    const id = `r_${++this.reqSeq}`;
    const payload = JSON.stringify({
      type: 'request',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new ExternalWsError('timeout', `Timeout richiesta WebSocket "${method}" (${this.requestTimeoutMs} ms)`));
      }, this.requestTimeoutMs);
      timer.unref();
      this.pendingRequests.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });
      try {
        this.sendSerialized(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err instanceof ExternalWsError ? err : new ExternalWsError('network_error', 'Invio richiesta WebSocket fallito'));
      }
    });
  }

  async close(code = 1000, reason = 'client_close'): Promise<void> {
    this.clearTimers();
    this.closingLocally = true;
    const sock = this.ws;
    if (!sock) return;
    this.rejectAllPending(new ExternalWsError('aborted', 'Connessione WebSocket chiusa dal client'));
    if (sock.readyState === WebSocket.CLOSED) {
      this.ws = null;
      this.welcomed = null;
      return;
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          sock.terminate();
        } catch {
          /* già chiuso */
        }
        resolve();
      }, 1000);
      t.unref();
      sock.on('close', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        sock.close(code, reason);
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.closingLocally = true;
    this.clearTimers();
    this.rejectAllPending(new ExternalWsError('aborted', 'Client WebSocket arrestato'));
    const sock = this.ws;
    this.ws = null;
    this.welcomed = null;
    if (sock) {
      try {
        sock.terminate();
      } catch {
        /* già chiuso */
      }
    }
    this.eventListeners.clear();
    this.customListeners.clear();
    this.closeListeners.clear();
    this.errorListeners.clear();
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new ExternalWsError('aborted', 'Client WebSocket arrestato');
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) {
      throw new ExternalWsError('network_error', 'WebSocket non connesso');
    }
  }

  private sendSerialized(payload: string): void {
    if (Buffer.byteLength(payload, 'utf8') > MAX_WS_MESSAGE_BYTES) {
      throw new ExternalWsError('message_too_big', 'Messaggio WebSocket oltre il limite di 16 KiB');
    }
    this.ws!.send(payload);
  }

  private startHeartbeat(socket: WsClientSocket): void {
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (this.pongTimer) return;
      try {
        socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        return;
      }
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        this.emitError(new ExternalWsError('timeout', 'Heartbeat pong timeout'));
        try {
          socket.terminate();
        } catch {
          /* già chiuso */
        }
      }, this.pongTimeoutMs);
      this.pongTimer.unref();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private clearTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.welcomeTimer) {
      clearTimeout(this.welcomeTimer);
      this.welcomeTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private rejectAllPending(err: ExternalWsError): void {
    if (this.pendingSubscribe) {
      clearTimeout(this.pendingSubscribe.timer);
      const p = this.pendingSubscribe;
      this.pendingSubscribe = null;
      p.reject(err);
    }
    for (const [id, p] of this.pendingRequests) {
      clearTimeout(p.timer);
      this.pendingRequests.delete(id);
      p.reject(err);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    switch (msg.type) {
      case 'pong':
        if (this.pongTimer) {
          clearTimeout(this.pongTimer);
          this.pongTimer = null;
        }
        return;
      case 'subscribed': {
        if (!this.pendingSubscribe) return;
        clearTimeout(this.pendingSubscribe.timer);
        const p = this.pendingSubscribe;
        this.pendingSubscribe = null;
        const evs = Array.isArray(msg.events) ? msg.events.filter((x): x is string => typeof x === 'string') : [];
        p.resolve(evs);
        return;
      }
      case 'error': {
        const code = typeof msg.code === 'string' ? msg.code : undefined;
        const errMsg = typeof msg.error === 'string' ? msg.error : 'Errore WebSocket';
        const mapped = mapServerErrorCode(code, errMsg);
        if (code === 'scope' && this.pendingSubscribe) {
          clearTimeout(this.pendingSubscribe.timer);
          const p = this.pendingSubscribe;
          this.pendingSubscribe = null;
          p.reject(mapped);
          return;
        }
        this.emitError(mapped);
        return;
      }
      case 'response': {
        const id = typeof msg.id === 'string' ? msg.id : '';
        const p = this.pendingRequests.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pendingRequests.delete(id);
        if (msg.ok === true) {
          p.resolve(msg.data);
        } else {
          const code = typeof msg.code === 'string' ? msg.code : undefined;
          const errMsg = typeof msg.error === 'string' ? msg.error : 'Richiesta WebSocket fallita';
          p.reject(mapServerErrorCode(code, errMsg));
        }
        return;
      }
      case 'event': {
        const ev = msg.event;
        if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
          for (const fn of this.eventListeners) fn(ev as Record<string, unknown>);
        }
        return;
      }
      case 'custom': {
        if (typeof msg.name === 'string') {
          for (const fn of this.customListeners) fn({ name: msg.name, data: msg.data });
        }
        return;
      }
    }
  }

  private emitError(err: ExternalWsError): void {
    for (const fn of this.errorListeners) fn(err);
  }
}
