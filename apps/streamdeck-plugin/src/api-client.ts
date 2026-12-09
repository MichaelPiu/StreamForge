import http from 'node:http';
import https from 'node:https';
import {
  TransportSecurityError,
  createPinnedLookup,
  validateTransportUrl,
  type DnsResolver,
  type TransportPolicyOptions,
} from './transport.ts';

export type SecretProvider = () => Promise<string | null>;

export type ObsOutputTarget = 'stream' | 'record' | 'replay';
export type ObsOutputAction = 'start' | 'stop' | 'toggle' | 'pause' | 'resume' | 'save';

const ALLOWED_OUTPUT_ACTIONS: Readonly<Record<ObsOutputTarget, readonly ObsOutputAction[]>> = {
  stream: ['start', 'stop', 'toggle'],
  record: ['start', 'stop', 'toggle', 'pause', 'resume'],
  replay: ['save'],
};

const EVENT_NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export type ExternalApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid_input'
  | 'rate_limited'
  | 'obs_unavailable'
  | 'server_error'
  | 'network_error'
  | 'timeout'
  | 'aborted'
  | 'invalid_response'
  | 'missing_credentials'
  | 'transport_error';

export class ExternalApiError extends Error {
  readonly code: ExternalApiErrorCode;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly serverCode?: string;

  constructor(
    code: ExternalApiErrorCode,
    message: string,
    opts: { statusCode?: number; retryAfterMs?: number; serverCode?: string } = {},
  ) {
    super(message);
    this.name = 'ExternalApiError';
    this.code = code;
    if (opts.statusCode !== undefined) this.statusCode = opts.statusCode;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.serverCode !== undefined) this.serverCode = opts.serverCode;
  }
}

export interface ExtStatusResponse {
  version: string;
  uptimeSec: number;
  modules: { enabled: string[] };
  integrations: { id: string; status: string }[];
  obs: ExtObsStatusResponse;
}

export interface ExtObsStatusResponse {
  connected: boolean;
  status: string;
  currentScene: string | null;
  streaming: boolean;
  recording: boolean;
  recordingPaused: boolean;
  replayBuffer: boolean;
}

export interface ExtObsScenesResponse {
  currentScene: string | null;
  scenes: { name: string; index: number }[];
}

export interface ExtActionSummary {
  id: string;
  name: string;
  group: string;
  enabled: boolean;
}

export interface HttpTransportRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal: AbortSignal;
  lookup: http.RequestOptions['lookup'];
}

export interface HttpTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type HttpTransport = (req: HttpTransportRequest) => Promise<HttpTransportResponse>;

export interface ExternalApiClientOptions extends TransportPolicyOptions {
  baseUrl: string;
  secretProvider: SecretProvider;
  timeoutMs?: number;
  dnsResolver?: DnsResolver;
  httpTransport?: HttpTransport;
}

/**
 * Converte l'header HTTP `Retry-After` (secondi interi o HTTP-date) in millisecondi.
 * Se assente o non valido restituisce il cooldown conservativo predefinito (>= 30 s).
 */
export function parseRetryAfterMs(raw: string | string[] | undefined, nowMs = Date.now()): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || value.trim() === '') {
    return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Math.max(DEFAULT_RATE_LIMIT_COOLDOWN_MS, secs * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(DEFAULT_RATE_LIMIT_COOLDOWN_MS, dateMs - nowMs);
  }
  return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
}

function validateName(raw: string, label: string, maxLen = 128): string {
  if (typeof raw !== 'string') {
    throw new ExternalApiError('invalid_input', `${label} non valido`);
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > maxLen) {
    throw new ExternalApiError('invalid_input', `${label} deve avere tra 1 e ${maxLen} caratteri`);
  }
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) {
      throw new ExternalApiError('invalid_input', `${label} contiene caratteri non ammessi`);
    }
  }
  return trimmed;
}

const defaultHttpTransport: HttpTransport = (req) =>
  new Promise((resolve, reject) => {
    const parsed = new URL(req.url);
    const isTls = parsed.protocol === 'https:';
    const mod = isTls ? https : http;
    let settled = false;

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const clientReq = mod.request(
      parsed,
      {
        method: req.method,
        headers: req.headers,
        lookup: req.lookup,
        signal: req.signal,
        agent: false,
        ...(isTls ? { rejectUnauthorized: true } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            clientReq.destroy(new ExternalApiError('invalid_response', 'Risposta del server troppo grande'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => finishErr(err));
      },
    );

    clientReq.on('error', (err) => finishErr(err));
    if (req.body !== undefined) {
      clientReq.write(req.body, 'utf8');
    }
    clientReq.end();
  });

/**
 * Client REST tipizzato per `/api/ext/v1/*` (Fase 3, Step 3.3b.1).
 *
 * - Legge la credenziale solo al momento della chiamata tramite `secretProvider` senza salvarla.
 * - Applica `validateTransportUrl()` e `createPinnedLookup()` contro DNS rebinding/TOCTOU.
 * - Non effettua mai retry automatici (in particolare su operazioni POST non idempotenti / toggle).
 */
export class ExternalApiClient {
  private readonly baseUrl: string;
  private readonly allowInsecureLan: boolean;
  private readonly secretProvider: SecretProvider;
  private readonly timeoutMs: number;
  private readonly dnsResolver?: DnsResolver;
  private readonly httpTransport: HttpTransport;
  private readonly inflight = new Set<AbortController>();
  private disposed = false;

  constructor(options: ExternalApiClientOptions) {
    this.baseUrl = options.baseUrl;
    this.allowInsecureLan = options.allowInsecureLan === true;
    this.secretProvider = options.secretProvider;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.dnsResolver = options.dnsResolver;
    this.httpTransport = options.httpTransport ?? defaultHttpTransport;
  }

  /** Cancella tutte le richieste HTTP in corso (usato su `stop()` / cleanup). */
  dispose(): void {
    this.disposed = true;
    for (const ac of this.inflight) {
      ac.abort(new ExternalApiError('aborted', 'Client REST arrestato'));
    }
    this.inflight.clear();
  }

  stop(): void {
    this.dispose();
  }

  getStatus(): Promise<ExtStatusResponse> {
    return this.request('GET', '/api/ext/v1/status');
  }

  getObsStatus(): Promise<ExtObsStatusResponse> {
    return this.request('GET', '/api/ext/v1/obs/status');
  }

  getObsScenes(): Promise<ExtObsScenesResponse> {
    return this.request('GET', '/api/ext/v1/obs/scenes');
  }

  async selectObsScene(sceneName: string): Promise<{ ok: true; sceneName: string }> {
    const clean = validateName(sceneName, 'sceneName', 128);
    return this.request('POST', '/api/ext/v1/obs/scene', { sceneName: clean });
  }

  /** Nota: se `muted` è omesso esegue `toggle` lato server (mai ritentato automaticamente). */
  async setObsMute(inputName: string, muted?: boolean): Promise<{ ok: true; inputName: string; muted: boolean }> {
    const clean = validateName(inputName, 'inputName', 128);
    if (muted !== undefined && typeof muted !== 'boolean') {
      throw new ExternalApiError('invalid_input', 'muted deve essere booleano');
    }
    return this.request('POST', '/api/ext/v1/obs/mute', muted === undefined ? { inputName: clean } : { inputName: clean, muted });
  }

  /** Nota: `action: 'toggle'` non è idempotente e non viene mai ritentata automaticamente. */
  async controlObsOutput(
    target: ObsOutputTarget,
    action: ObsOutputAction,
  ): Promise<{ ok: true; target: ObsOutputTarget; action: ObsOutputAction; active?: boolean }> {
    const allowed = ALLOWED_OUTPUT_ACTIONS[target];
    if (!allowed || !allowed.includes(action)) {
      throw new ExternalApiError('invalid_input', `Operazione OBS "${action}" non valida per "${target}"`);
    }
    return this.request('POST', '/api/ext/v1/obs/output', { target, action });
  }

  listActions(): Promise<ExtActionSummary[]> {
    return this.request('GET', '/api/ext/v1/actions');
  }

  async runAction(
    idOrName: string,
    args?: Record<string, string | number | boolean>,
  ): Promise<{ runId: string }> {
    const cleanId = validateName(idOrName, 'action', 100);
    if (args !== undefined) {
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        throw new ExternalApiError('invalid_input', 'args deve essere un oggetto');
      }
      for (const [k, v] of Object.entries(args)) {
        if (!/^[A-Za-z_]\w{0,39}$/.test(k)) {
          throw new ExternalApiError('invalid_input', 'Nome argomento non valido');
        }
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
          throw new ExternalApiError('invalid_input', 'Valore argomento non valido');
        }
      }
    }
    return this.request('POST', `/api/ext/v1/actions/${encodeURIComponent(cleanId)}/run`, args ? { args } : {});
  }

  async publishEvent(
    name: string,
    data?: Record<string, unknown>,
    user?: string,
  ): Promise<{ eventId: string }> {
    if (typeof name !== 'string' || !EVENT_NAME_RE.test(name)) {
      throw new ExternalApiError('invalid_input', 'Nome evento non valido');
    }
    if (user !== undefined && (typeof user !== 'string' || user.length > 64)) {
      throw new ExternalApiError('invalid_input', 'Utente evento non valido');
    }
    return this.request('POST', '/api/ext/v1/events', {
      name,
      ...(data !== undefined ? { data } : {}),
      ...(user !== undefined ? { user } : {}),
    });
  }

  async getGlobal(name: string): Promise<{ name: string; value: unknown }> {
    const clean = validateName(name, 'name', 80);
    if (clean.startsWith('__')) {
      throw new ExternalApiError('invalid_input', 'Variabile globale riservata');
    }
    return this.request('GET', `/api/ext/v1/globals/${encodeURIComponent(clean)}`);
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    if (this.disposed) {
      throw new ExternalApiError('aborted', 'Client REST arrestato');
    }

    const validation = validateTransportUrl(this.baseUrl, { allowInsecureLan: this.allowInsecureLan });
    if (!validation.ok) {
      throw new ExternalApiError('transport_error', validation.message);
    }

    const serialized = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(serialized !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(serialized, 'utf8')) } : {}),
    };
    {
      let secret: string | null;
      try {
        secret = await this.secretProvider();
      } catch {
        throw new ExternalApiError('missing_credentials', 'Impossibile leggere la chiave API dal vault');
      }
      if (!secret) {
        throw new ExternalApiError('missing_credentials', 'Chiave API assente nel vault');
      }
      if (this.disposed) {
        throw new ExternalApiError('aborted', 'Client REST arrestato');
      }
      headers.authorization = `Bearer ${secret}`;
    }

    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new ExternalApiError('timeout', `Timeout richiesta HTTP (${this.timeoutMs} ms)`));
    }, this.timeoutMs);
    timer.unref();
    this.inflight.add(ac);

    let res: HttpTransportResponse;
    try {
      const lookup = createPinnedLookup(validation.httpUrl, { allowInsecureLan: this.allowInsecureLan }, this.dnsResolver);
      res = await this.httpTransport({
        url: `${validation.httpUrl}${path}`,
        method,
        headers,
        body: serialized,
        timeoutMs: this.timeoutMs,
        signal: ac.signal,
        lookup,
      });
    } catch (err: unknown) {
      if (err instanceof ExternalApiError) throw err;
      if (err instanceof TransportSecurityError) {
        throw new ExternalApiError('transport_error', err.message);
      }
      if (timedOut) {
        throw new ExternalApiError('timeout', `Timeout richiesta HTTP (${this.timeoutMs} ms)`);
      }
      if (ac.signal.aborted) {
        throw new ExternalApiError('aborted', 'Richiesta HTTP annullata');
      }
      throw new ExternalApiError('network_error', 'Errore di rete durante la comunicazione con StreamForge');
    } finally {
      clearTimeout(timer);
      this.inflight.delete(ac);
    }

    let parsed: unknown = null;
    if (res.body.trim() !== '') {
      try {
        parsed = JSON.parse(res.body);
      } catch {
        throw new ExternalApiError('invalid_response', `Risposta non JSON dal server (HTTP ${res.status})`, { statusCode: res.status });
      }
    }

    if (res.status >= 200 && res.status < 300) {
      if (parsed === null || typeof parsed !== 'object') {
        throw new ExternalApiError('invalid_response', 'Risposta JSON vuota o non valida', { statusCode: res.status });
      }
      return parsed as T;
    }

    const errObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    const rawServerCode = typeof errObj.error === 'string' ? errObj.error.trim() : '';
    const serverCode = /^[A-Za-z0-9_.:-]{1,64}$/.test(rawServerCode) ? rawServerCode : undefined;

    if (res.status === 401) {
      throw new ExternalApiError('unauthorized', 'Chiave API non valida o revocata', {
        statusCode: 401,
        ...(serverCode ? { serverCode } : {}),
      });
    }
    if (res.status === 403) {
      const msg = serverCode === 'scope'
        ? 'Permesso (scope) insufficiente per questa operazione'
        : 'Accesso negato dal server (HTTP 403)';
      throw new ExternalApiError('forbidden', msg, {
        statusCode: 403,
        ...(serverCode ? { serverCode } : {}),
      });
    }
    if (res.status === 404) {
      throw new ExternalApiError('not_found', 'Risorsa non trovata su StreamForge', {
        statusCode: 404,
        ...(serverCode ? { serverCode } : {}),
      });
    }
    if (res.status === 400 || res.status === 413) {
      throw new ExternalApiError('invalid_input', 'Richiesta rifiutata per parametri non validi', {
        statusCode: res.status,
        ...(serverCode ? { serverCode } : {}),
      });
    }
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
      throw new ExternalApiError('rate_limited', 'Limite richieste superato su StreamForge', {
        statusCode: 429,
        retryAfterMs,
        ...(serverCode ? { serverCode } : {}),
      });
    }
    if (res.status === 503 && serverCode === 'obs_unavailable') {
      throw new ExternalApiError('obs_unavailable', 'OBS non collegato su StreamForge', {
        statusCode: 503,
        serverCode,
      });
    }
    if (res.status >= 500) {
      throw new ExternalApiError('server_error', `Errore server StreamForge (HTTP ${res.status})`, {
        statusCode: res.status,
        ...(serverCode ? { serverCode } : {}),
      });
    }
    throw new ExternalApiError('invalid_response', `Risposta HTTP inattesa (${res.status})`, {
      statusCode: res.status,
      ...(serverCode ? { serverCode } : {}),
    });
  }
}
