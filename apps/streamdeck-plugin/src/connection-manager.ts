import {
  ExternalApiClient,
  ExternalApiError,
  type ExternalApiClientOptions,
  type HttpTransport,
  type SecretProvider,
} from './api-client.ts';
import type { CredentialStore } from './credentials/types.ts';
import { StreamDeckState, sanitizeDiagnosticMessage } from './state.ts';
import type { DnsResolver, TransportPolicyOptions } from './transport.ts';
import {
  ExternalWsClient,
  ExternalWsError,
  type ExternalWsClientOptions,
  type WsCloseInfo,
  type WsSocketFactory,
  type WsWelcomePayload,
} from './ws-client.ts';

export const DEFAULT_BACKOFF_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 15_000, 30_000];
const MIN_RATE_LIMIT_COOLDOWN_MS = 30_000;
const MIN_JITTERED_BACKOFF_MS = 500;

export interface ConnectionConfig extends TransportPolicyOptions {
  baseUrl: string;
  keyId: string | null;
  secretProvider?: SecretProvider;
}

export interface ConnectionManagerOptions extends ConnectionConfig {
  credentialStore?: CredentialStore;
  state?: StreamDeckState;
  sessionId?: string;
  dnsResolver?: DnsResolver;
  httpTransport?: HttpTransport;
  socketFactory?: WsSocketFactory;
  apiClientFactory?: (opts: ExternalApiClientOptions) => ExternalApiClient;
  wsClientFactory?: (opts: ExternalWsClientOptions) => ExternalWsClient;
  backoffDelaysMs?: readonly number[];
  rng?: () => number;
  now?: () => number;
}

/**
 * Orchestratore della connessione tra Stream Deck Plugin e StreamForge (Fase 3, Step 3.3b.3).
 *
 * - Gestisce single-flight e `generation` per prevenire socket duplicati e callback obsoleti.
 * - Coordina `CredentialStore`, `ExternalWsClient`, `ExternalApiClient` e `StreamDeckState`.
 * - Non memorizza né espone mai il segreto della API key.
 */
export class ConnectionManager {
  readonly state: StreamDeckState;

  private baseUrl: string;
  private keyId: string | null;
  private allowInsecureLan: boolean;
  private customSecretProvider?: SecretProvider;

  private readonly credentialStore?: CredentialStore;
  private readonly sessionId?: string;
  private readonly dnsResolver?: DnsResolver;
  private readonly httpTransport?: HttpTransport;
  private readonly socketFactory?: WsSocketFactory;
  private readonly apiClientFactory: (opts: ExternalApiClientOptions) => ExternalApiClient;
  private readonly wsClientFactory: (opts: ExternalWsClientOptions) => ExternalWsClient;
  private readonly backoffDelaysMs: readonly number[];
  private readonly rng: () => number;
  private readonly now: () => number;

  private generation = 0;
  private attempt = 0;
  private disposed = false;
  private stopped = true;
  private activeStartPromise: Promise<void> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private rateLimitUntilMs: number | null = null;

  private wsClient: ExternalWsClient | null = null;
  private apiClient: ExternalApiClient | null = null;
  private wsUnsubs: (() => void)[] = [];

  private isBufferingEvents = false;
  private bufferedLiveEvents: Record<string, unknown>[] = [];

  constructor(options: ConnectionManagerOptions) {
    this.baseUrl = options.baseUrl;
    this.keyId = options.keyId;
    this.allowInsecureLan = options.allowInsecureLan ?? false;
    this.customSecretProvider = options.secretProvider;
    this.credentialStore = options.credentialStore;
    this.sessionId = options.sessionId;
    this.dnsResolver = options.dnsResolver;
    this.httpTransport = options.httpTransport;
    this.socketFactory = options.socketFactory;
    this.apiClientFactory = options.apiClientFactory ?? ((opts) => new ExternalApiClient(opts));
    this.wsClientFactory = options.wsClientFactory ?? ((opts) => new ExternalWsClient(opts));
    this.backoffDelaysMs = options.backoffDelaysMs?.length ? options.backoffDelaysMs : DEFAULT_BACKOFF_DELAYS_MS;
    this.rng = options.rng ?? Math.random;
    this.now = options.now ?? (() => Date.now());

    this.state = options.state ?? new StreamDeckState(this.now);
    this.state.setKeyId(this.keyId);
  }

  get currentApiClient(): ExternalApiClient | null {
    return this.apiClient;
  }

  get currentWsClient(): ExternalWsClient | null {
    return this.wsClient;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Avvia la connessione in modalità single-flight (idempotente se già connesso o in corso). */
  start(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const status = this.state.getSnapshot().connectionStatus;
    if (!this.stopped && status === 'connected' && this.wsClient?.connected) {
      return Promise.resolve();
    }
    if (!this.stopped && this.activeStartPromise) {
      return this.activeStartPromise;
    }

    this.stopped = false;
    this.clearRetryTimer();
    const gen = ++this.generation;
    const p = this.runConnectAttempt(gen).finally(() => {
      if (this.activeStartPromise === p) {
        this.activeStartPromise = null;
      }
    });
    this.activeStartPromise = p;
    return p;
  }

  /**
   * Arresta la sessione corrente in modo reversibile: cancella timer, listener e richieste in corso.
   * Il manager può essere riavviato successivamente con `start()`.
   */
  async stop(): Promise<void> {
    const myGen = ++this.generation;
    this.stopped = true;
    this.activeStartPromise = null;
    this.rateLimitUntilMs = null;
    this.clearRetryTimer();
    this.isBufferingEvents = false;
    this.bufferedLiveEvents = [];
    this.state.setSyncing(false);
    this.state.setConnectionState('disconnected', { nextRetryAtMs: null });
    await this.teardownClients(true);
    if (this.disposed || this.generation !== myGen) return;
  }

  /**
   * Aggiorna credenziali/configurazione, invalidando la generazione precedente,
   * chiudendo la vecchia sessione, resettando i dati obsoleti e riavviando con la nuova config.
   */
  async reconfigure(next: ConnectionConfig, autoStart = true): Promise<void> {
    if (this.disposed) return;
    const myGen = ++this.generation;
    this.stopped = true;
    this.activeStartPromise = null;
    this.rateLimitUntilMs = null;
    this.clearRetryTimer();
    this.isBufferingEvents = false;
    this.bufferedLiveEvents = [];
    this.disposeCurrentClientsSync();
    if (this.disposed || this.generation !== myGen) return;

    this.baseUrl = next.baseUrl;
    this.keyId = next.keyId;
    this.allowInsecureLan = next.allowInsecureLan ?? false;
    this.customSecretProvider = next.secretProvider;
    this.attempt = 0;

    this.state.resetData({ keyId: this.keyId });
    this.state.setConnectionState('disconnected', { nextRetryAtMs: null });

    if (autoStart && !this.disposed && this.generation === myGen) {
      await this.start();
    }
  }

  /** Arresto irreversibile e idempotente del manager e di tutti i client/listener. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopped = true;
    this.generation++;
    this.activeStartPromise = null;
    this.rateLimitUntilMs = null;
    this.clearRetryTimer();
    this.isBufferingEvents = false;
    this.bufferedLiveEvents = [];

    this.disposeCurrentClientsSync();

    this.state.setSyncing(false);
    this.state.setConnectionState('disconnected', { nextRetryAtMs: null });
    this.state.clearListeners();
  }

  private isStale(gen: number): boolean {
    return this.disposed || this.stopped || gen !== this.generation;
  }

  private buildSecretProvider(): SecretProvider {
    if (this.customSecretProvider) {
      return this.customSecretProvider;
    }
    const store = this.credentialStore;
    const keyId = this.keyId;
    return async () => {
      if (!store || !keyId) return null;
      return store.get(keyId);
    };
  }

  private async runConnectAttempt(gen: number): Promise<void> {
    if (this.isStale(gen)) return;

    this.disposeCurrentClientsSync();
    if (this.isStale(gen)) return;

    if (!this.baseUrl || this.baseUrl.trim() === '') {
      this.state.setError({ code: 'invalid_input', message: 'URL StreamForge non configurato' });
      this.state.setConnectionState('error');
      return;
    }
    if (!this.customSecretProvider && (!this.credentialStore || !this.keyId)) {
      this.state.setError({ code: 'missing_credentials', message: 'Chiave API non configurata nel vault' });
      this.state.setConnectionState('unauthorized');
      return;
    }

    const secretProvider = this.buildSecretProvider();
    const apiClient = this.apiClientFactory({
      baseUrl: this.baseUrl,
      allowInsecureLan: this.allowInsecureLan,
      secretProvider,
      dnsResolver: this.dnsResolver,
      httpTransport: this.httpTransport,
    });
    const wsClient = this.wsClientFactory({
      baseUrl: this.baseUrl,
      allowInsecureLan: this.allowInsecureLan,
      secretProvider,
      sessionId: this.sessionId,
      dnsResolver: this.dnsResolver,
      socketFactory: this.socketFactory,
    });

    this.apiClient = apiClient;
    this.wsClient = wsClient;
    this.bindWsListeners(gen, wsClient);

    this.state.clearError();
    // Resta in `connecting` per tutta la fase di recupero credenziali + handshake/attesa welcome:
    // ExternalWsClient.connect() incapsula apertura TCP e welcome senza esporre hook `onOpen`.
    this.state.setConnectionState('connecting', { nextRetryAtMs: null });

    let welcome: WsWelcomePayload;
    try {
      welcome = await wsClient.connect();
    } catch (err: unknown) {
      if (this.isStale(gen)) return;
      this.handleConnectFailure(gen, err);
      return;
    }

    if (this.isStale(gen)) {
      wsClient.dispose();
      apiClient.dispose();
      return;
    }

    this.attempt = 0;
    this.rateLimitUntilMs = null;
    this.state.setWelcome(welcome);
    this.state.setConnectionState('connected', { nextRetryAtMs: null });

    await this.syncAfterWelcome(gen, wsClient, apiClient, welcome);
  }

  private bindWsListeners(gen: number, wsClient: ExternalWsClient): void {
    this.wsUnsubs.push(
      wsClient.onEvent((ev) => {
        if (this.isStale(gen)) return;
        if (this.isBufferingEvents) {
          if (this.state.pushServerEvent(ev, false)) {
            this.bufferedLiveEvents.push(ev);
          }
        } else {
          this.state.pushServerEvent(ev, true);
        }
      }),
      wsClient.onCustom((msg) => {
        if (this.isStale(gen)) return;
        this.state.pushCustomEvent(msg);
      }),
      wsClient.onError((err) => {
        if (this.isStale(gen)) return;
        if (err.code === 'rate_limited') {
          this.enterRateLimited(gen, err.retryAfterMs ?? MIN_RATE_LIMIT_COOLDOWN_MS, err.message);
          return;
        }
        this.state.setError({
          code: err.code,
          message: sanitizeDiagnosticMessage(err.message),
          ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
          ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        });
      }),
      wsClient.onClose((info) => {
        if (this.isStale(gen)) return;
        this.handleWsClose(gen, info);
      }),
    );
  }

  private async syncAfterWelcome(
    gen: number,
    wsClient: ExternalWsClient,
    apiClient: ExternalApiClient,
    welcome: WsWelcomePayload,
  ): Promise<void> {
    if (this.isStale(gen)) return;

    const scopes = new Set(welcome.scopes);
    this.isBufferingEvents = true;
    this.bufferedLiveEvents = [];
    this.state.setSyncing(true);

    try {
      if (scopes.has('events:read')) {
        try {
          await wsClient.subscribe(['*']);
        } catch (err: unknown) {
          if (this.isStale(gen)) return;
          if (err instanceof ExternalWsError && err.code === 'scope') {
            this.state.setError({
              code: 'scope',
              message: 'Scope events:read non autorizzato per la sottoscrizione eventi',
              statusCode: 403,
            });
          } else if (err instanceof ExternalWsError && err.code === 'rate_limited') {
            this.enterRateLimited(gen, err.retryAfterMs ?? MIN_RATE_LIMIT_COOLDOWN_MS, err.message);
            return;
          }
        }
      }

      if (this.isStale(gen)) return;

      const tasks: { key: 'status' | 'obsStatus' | 'obsScenes' | 'actions'; promise: Promise<unknown> }[] = [];
      if (scopes.has('status:read')) {
        tasks.push({ key: 'status', promise: apiClient.getStatus() });
      }
      if (scopes.has('obs:read')) {
        tasks.push({ key: 'obsStatus', promise: apiClient.getObsStatus() });
        tasks.push({ key: 'obsScenes', promise: apiClient.getObsScenes() });
      }
      if (scopes.has('actions:read')) {
        tasks.push({ key: 'actions', promise: apiClient.listActions() });
      }

      const settled = await Promise.allSettled(tasks.map((t) => t.promise));
      if (this.isStale(gen)) return;

      const obsStatusTaskIdx = tasks.findIndex((t) => t.key === 'obsStatus');
      const obsStatusResolved = obsStatusTaskIdx >= 0 && settled[obsStatusTaskIdx]?.status === 'fulfilled';

      for (let i = 0; i < tasks.length; i++) {
        const res = settled[i]!;
        const taskKey = tasks[i]!.key;
        if (res.status === 'fulfilled') {
          if (taskKey === 'status') {
            this.state.setServerStatus(res.value as Parameters<StreamDeckState['setServerStatus']>[0], {
              syncObs: !obsStatusResolved,
            });
          } else if (taskKey === 'obsStatus') {
            this.state.setObsStatus(res.value as Parameters<StreamDeckState['setObsStatus']>[0]);
          } else if (taskKey === 'obsScenes') {
            this.state.setObsScenes(res.value as Parameters<StreamDeckState['setObsScenes']>[0]);
          } else if (taskKey === 'actions') {
            this.state.setActions(res.value as Parameters<StreamDeckState['setActions']>[0]);
          }
          continue;
        }

        const err = res.reason;
        if (err instanceof ExternalApiError) {
          if (err.code === 'unauthorized') {
            this.enterUnauthorized(gen, err.message, err.statusCode);
            return;
          }
          if (err.code === 'rate_limited') {
            this.enterRateLimited(gen, err.retryAfterMs ?? MIN_RATE_LIMIT_COOLDOWN_MS, err.message);
            return;
          }
          if (err.code === 'forbidden') {
            if (err.serverCode === 'scope') {
              this.state.setError({
                code: 'scope',
                message: sanitizeDiagnosticMessage(err.message),
                statusCode: 403,
              });
              continue;
            }
            this.generation++;
            this.stopped = true;
            this.rateLimitUntilMs = null;
            this.clearRetryTimer();
            this.disposeCurrentClientsSync();
            this.state.setSyncing(false);
            this.state.setError({
              code: 'forbidden',
              message: sanitizeDiagnosticMessage(err.message),
              statusCode: 403,
            });
            this.state.setConnectionState('error', { nextRetryAtMs: null });
            return;
          }
          this.state.setError({
            code: err.code,
            message: sanitizeDiagnosticMessage(err.message),
            ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
          });
        }
      }

      if (this.isStale(gen)) return;

      const replay = this.bufferedLiveEvents;
      this.bufferedLiveEvents = [];
      this.isBufferingEvents = false;
      for (const ev of replay) {
        this.state.applyEventSideEffects(ev);
      }
      this.state.setSyncing(false, this.now());
    } finally {
      if (!this.isStale(gen)) {
        this.isBufferingEvents = false;
        this.bufferedLiveEvents = [];
        if (this.state.getSnapshot().isSyncing) {
          this.state.setSyncing(false);
        }
      }
    }
  }

  private handleConnectFailure(gen: number, err: unknown): void {
    if (this.isStale(gen)) return;

    if (err instanceof ExternalWsError) {
      if (err.code === 'unauthorized' || err.code === 'missing_credentials') {
        this.enterUnauthorized(gen, err.message, err.statusCode);
        return;
      }
      if (err.code === 'rate_limited') {
        this.enterRateLimited(gen, err.retryAfterMs ?? MIN_RATE_LIMIT_COOLDOWN_MS, err.message);
        return;
      }
      if (err.code === 'transport_error' || err.code === 'forbidden') {
        this.generation++;
        this.stopped = true;
        this.rateLimitUntilMs = null;
        this.clearRetryTimer();
        this.disposeCurrentClientsSync();
        this.state.setSyncing(false);
        this.state.setError({
          code: err.code,
          message: sanitizeDiagnosticMessage(err.message),
          ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
        });
        this.state.setConnectionState('error', { nextRetryAtMs: null });
        return;
      }
      if (err.code === 'aborted') {
        this.disposeCurrentClientsSync();
        return;
      }
      const retryGen = ++this.generation;
      this.disposeCurrentClientsSync();
      this.scheduleBackoffReconnect(retryGen, err.code, err.message, err.statusCode);
      return;
    }

    const msg = err instanceof Error ? err.message : 'Errore di connessione WebSocket';
    const retryGen = ++this.generation;
    this.disposeCurrentClientsSync();
    this.scheduleBackoffReconnect(retryGen, 'network_error', msg);
  }

  private handleWsClose(gen: number, info: WsCloseInfo): void {
    if (this.isStale(gen)) return;
    this.isBufferingEvents = false;
    this.bufferedLiveEvents = [];
    this.state.setSyncing(false);

    switch (info.action) {
      case 'stop_unauthorized':
        this.enterUnauthorized(gen, 'Chiave API revocata o non autorizzata (4401)', 401);
        return;
      case 'stop_replaced':
        this.generation++;
        this.stopped = true;
        this.rateLimitUntilMs = null;
        this.clearRetryTimer();
        this.disposeCurrentClientsSync();
        this.state.setError({
          code: 'session_replaced',
          message: 'Sessione sostituita da un altro client con lo stesso ID (4409)',
        });
        this.state.setConnectionState('disconnected', { nextRetryAtMs: null });
        return;
      case 'rate_limited':
        this.enterRateLimited(
          gen,
          info.retryAfterMs ?? MIN_RATE_LIMIT_COOLDOWN_MS,
          'Limite connessioni superato su StreamForge (4429)',
        );
        return;
      case 'closed':
        this.disposeCurrentClientsSync();
        this.state.setConnectionState('disconnected', { nextRetryAtMs: null });
        return;
      case 'reconnect':
      default: {
        const retryGen = ++this.generation;
        this.disposeCurrentClientsSync();
        this.scheduleBackoffReconnect(
          retryGen,
          'network_error',
          `Connessione WebSocket interrotta (${info.code})`,
        );
      }
    }
  }

  private enterUnauthorized(gen: number, message: string, statusCode?: number): void {
    if (this.isStale(gen)) return;
    this.generation++;
    this.stopped = true;
    this.activeStartPromise = null;
    this.rateLimitUntilMs = null;
    this.clearRetryTimer();
    this.isBufferingEvents = false;
    this.bufferedLiveEvents = [];
    this.disposeCurrentClientsSync();
    this.state.setSyncing(false);
    this.state.setError({
      code: 'unauthorized',
      message: sanitizeDiagnosticMessage(message),
      ...(statusCode !== undefined ? { statusCode } : {}),
    });
    this.state.setConnectionState('unauthorized', { nextRetryAtMs: null });
  }

  private enterRateLimited(gen: number, retryAfterMs: number, message: string): void {
    if (this.isStale(gen)) return;
    const retryGen = ++this.generation;
    this.activeStartPromise = null;
    this.isBufferingEvents = false;
    this.bufferedLiveEvents = [];
    this.disposeCurrentClientsSync();
    this.state.setSyncing(false);

    const nowMs = this.now();
    const requestedCooldown = Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, retryAfterMs);
    const remaining = this.rateLimitUntilMs ? Math.max(0, this.rateLimitUntilMs - nowMs) : 0;
    const effectiveCooldown = Math.max(requestedCooldown, remaining);
    const nextRetryAtMs = nowMs + effectiveCooldown;
    this.rateLimitUntilMs = nextRetryAtMs;

    this.state.setError({
      code: 'rate_limited',
      message: sanitizeDiagnosticMessage(message),
      statusCode: 429,
      retryAfterMs: effectiveCooldown,
    });
    this.state.setConnectionState('rate_limited', { nextRetryAtMs });
    this.scheduleRetryTimer(retryGen, effectiveCooldown);
  }

  private scheduleBackoffReconnect(gen: number, code: string, message: string, statusCode?: number): void {
    if (this.isStale(gen)) return;
    const idx = Math.min(this.attempt, this.backoffDelaysMs.length - 1);
    const baseMs = this.backoffDelaysMs[idx]!;
    this.attempt++;
    const rawSample = this.rng();
    const boundedSample = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 0.5;
    const delayMs = Math.max(MIN_JITTERED_BACKOFF_MS, Math.round(baseMs * (0.75 + boundedSample * 0.5)));

    this.state.setError({
      code,
      message: sanitizeDiagnosticMessage(message),
      ...(statusCode !== undefined ? { statusCode } : {}),
    });
    this.state.setConnectionState('reconnecting', { nextRetryAtMs: this.now() + delayMs });
    this.scheduleRetryTimer(gen, delayMs);
  }

  private scheduleRetryTimer(gen: number, delayMs: number): void {
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.isStale(gen)) return;
      const p = this.runConnectAttempt(gen).finally(() => {
        if (this.activeStartPromise === p) {
          this.activeStartPromise = null;
        }
      });
      this.activeStartPromise = p;
    }, delayMs);
    this.retryTimer.unref();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private disposeCurrentClientsSync(): void {
    for (const unsub of this.wsUnsubs) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.wsUnsubs = [];

    const ws = this.wsClient;
    this.wsClient = null;
    if (ws) {
      try {
        ws.dispose();
      } catch {
        /* ignore */
      }
    }

    const api = this.apiClient;
    this.apiClient = null;
    if (api) {
      try {
        api.dispose();
      } catch {
        /* ignore */
      }
    }
  }

  private async teardownClients(gracefulWsClose: boolean): Promise<void> {
    for (const unsub of this.wsUnsubs) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.wsUnsubs = [];

    const ws = this.wsClient;
    this.wsClient = null;
    const api = this.apiClient;
    this.apiClient = null;

    if (api) {
      try {
        api.dispose();
      } catch {
        /* ignore */
      }
    }
    if (ws) {
      try {
        if (gracefulWsClose) {
          await ws.close();
        }
      } catch {
        /* ignore */
      }
      try {
        ws.dispose();
      } catch {
        /* ignore */
      }
    }
  }
}
