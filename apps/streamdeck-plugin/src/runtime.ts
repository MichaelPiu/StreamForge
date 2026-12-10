import type { HttpTransport } from './api-client.ts';
import { ConnectionManager, type ConnectionManagerOptions } from './connection-manager.ts';
import {
  CredentialStoreError,
  createCredentialStore,
  type CredentialStore,
} from './credentials/index.ts';
import {
  PropertyInspectorBridge,
  type PiConnectionStatusMessage,
  type PiOptionsMessage,
  type PiUiAdapter,
} from './pi-bridge.ts';
import {
  EMPTY_GLOBAL_SETTINGS,
  areGlobalSettingsEqual,
  classifyUrlErrorCode,
  parseApiKey,
  parseGlobalSettings,
  toSafeGlobalSettingsPayload,
  type PluginGlobalSettings,
} from './settings.ts';
import { StreamDeckState, sanitizeDiagnosticMessage } from './state.ts';
import type { DnsResolver } from './transport.ts';
import { validateTransportUrl } from './transport.ts';
import type { WsSocketFactory } from './ws-client.ts';

export interface GlobalSettingsAdapter {
  getGlobalSettings(): Promise<unknown>;
  setGlobalSettings(settings: PluginGlobalSettings): Promise<void>;
  onDidReceiveGlobalSettings?(listener: (raw: unknown) => void): () => void;
}

export interface PluginRuntimeOptions {
  settingsAdapter: GlobalSettingsAdapter;
  uiAdapter: PiUiAdapter;
  credentialStore?: CredentialStore;
  connectionManagerFactory?: (opts: ConnectionManagerOptions) => ConnectionManager;
  state?: StreamDeckState;
  sessionId?: string;
  dnsResolver?: DnsResolver;
  httpTransport?: HttpTransport;
  socketFactory?: WsSocketFactory;
  backoffDelaysMs?: readonly number[];
  rng?: () => number;
  now?: () => number;
}

/**
 * Orchestratore runtime del plugin Elgato Stream Deck (Fase 3, Step 3.3c.1).
 *
 * - Possiede una sola istanza condivisa di `CredentialStore`, `StreamDeckState` e `ConnectionManager`.
 * - Mantiene i segreti esclusivamente nel `CredentialStore` nativo (mai in GlobalSettings o risposte PI).
 * - Disaccoppiato dal binding diretto di `@elgato/streamdeck` per testabilità deterministica.
 */
export class PluginRuntime {
  readonly credentialStore: CredentialStore;
  readonly state: StreamDeckState;
  readonly connectionManager: ConnectionManager;
  readonly piBridge: PropertyInspectorBridge;

  private readonly settingsAdapter: GlobalSettingsAdapter;
  private currentSettings: PluginGlobalSettings = EMPTY_GLOBAL_SETTINGS;
  private settingsUnsub: (() => void) | null = null;
  private bootstrapPromise: Promise<void> | null = null;
  private opQueue: Promise<void> = Promise.resolve();
  private bootstrapped = false;
  private disposed = false;

  constructor(options: PluginRuntimeOptions) {
    this.settingsAdapter = options.settingsAdapter;
    this.credentialStore = options.credentialStore ?? createCredentialStore();
    this.state = options.state ?? new StreamDeckState(options.now);

    const cmFactory = options.connectionManagerFactory ?? ((opts) => new ConnectionManager(opts));
    this.connectionManager = cmFactory({
      baseUrl: '',
      keyId: null,
      allowInsecureLan: false,
      credentialStore: this.credentialStore,
      state: this.state,
      sessionId: options.sessionId,
      dnsResolver: options.dnsResolver,
      httpTransport: options.httpTransport,
      socketFactory: options.socketFactory,
      backoffDelaysMs: options.backoffDelaysMs,
      rng: options.rng,
      now: options.now,
    });

    this.piBridge = new PropertyInspectorBridge(options.uiAdapter, {
      saveConfig: (input) => this.saveConfig(input),
      clearCredentials: () => this.clearCredentials(),
      getSanitizedStatus: () => this.getSanitizedStatus(),
      getSanitizedOptions: () => this.getSanitizedOptions(),
    });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get settings(): PluginGlobalSettings {
    return this.currentSettings;
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Avvia il runtime in modalità single-flight (idempotente):
   * registra il listener GlobalSettings, legge e valida la configurazione e avvia `ConnectionManager` solo se configurato.
   */
  bootstrap(): Promise<void> {
    if (this.disposed || this.bootstrapped) {
      return Promise.resolve();
    }
    if (this.bootstrapPromise) {
      return this.bootstrapPromise;
    }

    const p = this.runBootstrap().finally(() => {
      if (this.bootstrapPromise === p) {
        this.bootstrapPromise = null;
      }
    });
    this.bootstrapPromise = p;
    return p;
  }

  private async runBootstrap(): Promise<void> {
    if (this.disposed) return;

    if (!this.settingsUnsub && this.settingsAdapter.onDidReceiveGlobalSettings) {
      this.settingsUnsub = this.settingsAdapter.onDidReceiveGlobalSettings((raw) => {
        void this.handleGlobalSettingsUpdate(raw);
      });
    }

    await this.enqueueOp(async () => {
      if (this.disposed || this.bootstrapped) return;

      let rawSettings: unknown;
      try {
        rawSettings = await this.settingsAdapter.getGlobalSettings();
      } catch (err: unknown) {
        if (this.disposed) return;
        const msg = err instanceof Error ? err.message : 'Impossibile leggere GlobalSettings';
        this.state.setError({ code: 'invalid_settings', message: sanitizeDiagnosticMessage(msg) });
        this.state.setConnectionState('error', { nextRetryAtMs: null });
        this.bootstrapped = true;
        return;
      }

      if (this.disposed) return;
      this.bootstrapped = true;
      await this.applyParsedGlobalSettings(rawSettings, true);
    });
  }

  /** Gestisce gli aggiornamenti provenienti da `onDidReceiveGlobalSettings` in coda serializzata. */
  handleGlobalSettingsUpdate(raw: unknown): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.enqueueOp(async () => {
      await this.applyParsedGlobalSettings(raw, false);
    });
  }

  private async applyParsedGlobalSettings(raw: unknown, forceApply: boolean): Promise<void> {
    if (this.disposed) return;
    const parsed = parseGlobalSettings(raw);
    if (!parsed.ok) {
      await this.connectionManager.stop();
      if (this.disposed) return;
      this.state.setError({ code: parsed.code, message: sanitizeDiagnosticMessage(parsed.message) });
      this.state.setConnectionState('error', { nextRetryAtMs: null });
      return;
    }

    if (!forceApply && areGlobalSettingsEqual(this.currentSettings, parsed.settings)) {
      return;
    }

    this.currentSettings = parsed.settings;
    if (this.disposed) return;

    await this.connectionManager.reconfigure(
      {
        baseUrl: parsed.settings.baseUrl,
        keyId: parsed.settings.keyId,
        allowInsecureLan: parsed.settings.allowInsecureLan,
      },
      parsed.configured,
    );
  }

  /**
   * Salva configurazione e (opzionalmente) nuova API key in coda serializzata.
   *
   * Matrice di recovery tra vault (`CredentialStore`) e `GlobalSettings`:
   * 1. `credentialStore.set(newKeyId)` fallisce -> abort immediato; GlobalSettings e ConnectionManager invariati; nessun fallback in chiaro.
   * 2. `credentialStore.set(newKeyId)` ok, `setGlobalSettings` fallisce -> rollback best-effort di `newKeyId` (se diverso da `previousKeyId`),
   *    vecchia credenziale preservata, stato/connessione attivi non alterati, ritorno `{ ok: false, code: 'settings_persist_failed' }`.
   * 3. `credentialStore.set(newKeyId)` ok, `setGlobalSettings` ok, rotazione (`previousKeyId !== newKeyId`) ->
   *    aggiorna `currentSettings` (così eventuali echo `onDidReceiveGlobalSettings` risultano no-op), rimuove best-effort `previousKeyId`
   *    (eventuali errori di delete su `previousKeyId` non invalidano la nuova config) e riconfigura `ConnectionManager`.
   */
  saveConfig(input: {
    baseUrl: string;
    allowInsecureLan: boolean;
    apiKey?: string;
  }): Promise<
    | { ok: true; keyId: string | null; configured: boolean }
    | { ok: false; code: string; message: string }
  > {
    if (this.disposed) {
      return Promise.resolve({ ok: false, code: 'disposed', message: 'Runtime arrestato' });
    }

    return this.enqueueOp(async () => {
      if (this.disposed) {
        return { ok: false, code: 'disposed', message: 'Runtime arrestato' };
      }

      const urlCheck = validateTransportUrl(input.baseUrl, { allowInsecureLan: input.allowInsecureLan });
      if (!urlCheck.ok) {
        return {
          ok: false,
          code: classifyUrlErrorCode(urlCheck.code),
          message: urlCheck.message,
        };
      }

      const previousKeyId = this.currentSettings.keyId;
      let nextKeyId = previousKeyId;
      let wroteNewCredential = false;

      if (input.apiKey !== undefined && input.apiKey.trim().length > 0) {
        const keyCheck = parseApiKey(input.apiKey);
        if (!keyCheck.ok) {
          return { ok: false, code: keyCheck.code, message: keyCheck.message };
        }

        try {
          await this.credentialStore.set(keyCheck.parsed.keyId, keyCheck.parsed.fullKey);
        } catch (err: unknown) {
          if (err instanceof CredentialStoreError) {
            return { ok: false, code: err.code, message: sanitizeDiagnosticMessage(err.message) };
          }
          return {
            ok: false,
            code: 'vault_unavailable',
            message: 'Impossibile salvare la credenziale nel vault di sistema',
          };
        }
        nextKeyId = keyCheck.parsed.keyId;
        wroteNewCredential = true;
      }

      if (this.disposed) {
        if (wroteNewCredential && nextKeyId && nextKeyId !== previousKeyId) {
          await this.credentialStore.delete(nextKeyId).catch(() => undefined);
        }
        return { ok: false, code: 'disposed', message: 'Runtime arrestato' };
      }

      const nextSettings = Object.freeze(
        toSafeGlobalSettingsPayload({
          baseUrl: urlCheck.httpUrl,
          keyId: nextKeyId,
          allowInsecureLan: input.allowInsecureLan,
        }),
      );

      try {
        await this.settingsAdapter.setGlobalSettings(toSafeGlobalSettingsPayload(nextSettings));
      } catch (err: unknown) {
        if (wroteNewCredential && nextKeyId && nextKeyId !== previousKeyId) {
          await this.credentialStore.delete(nextKeyId).catch(() => undefined);
        }
        const rawMsg = err instanceof Error ? err.message : 'Impossibile persistere GlobalSettings';
        return {
          ok: false,
          code: 'settings_persist_failed',
          message: sanitizeDiagnosticMessage(rawMsg),
        };
      }

      if (this.disposed) {
        return { ok: false, code: 'disposed', message: 'Runtime arrestato' };
      }

      // Aggiornato subito dopo persistenza riuscita: eventuali echo `onDidReceiveGlobalSettings` accodati risultano no-op.
      this.currentSettings = nextSettings;
      this.bootstrapped = true;

      if (wroteNewCredential && previousKeyId && nextKeyId && previousKeyId !== nextKeyId) {
        await this.credentialStore.delete(previousKeyId).catch(() => undefined);
      }

      if (this.disposed) {
        return { ok: false, code: 'disposed', message: 'Runtime arrestato' };
      }

      const configured = nextKeyId !== null;
      await this.connectionManager.reconfigure(
        {
          baseUrl: nextSettings.baseUrl,
          keyId: nextKeyId,
          allowInsecureLan: nextSettings.allowInsecureLan,
        },
        configured,
      );

      return { ok: true, keyId: nextKeyId, configured };
    });
  }

  /**
   * Rimuove le credenziali dal vault nativo, azzera `keyId` nelle GlobalSettings e arresta la connessione.
   *
   * Matrice di recovery tra vault e `GlobalSettings`:
   * 1. `credentialStore.delete` fallisce -> nessuna modifica a GlobalSettings o ConnectionManager; ritorna errore vault.
   * 2. `credentialStore.delete` ok, `setGlobalSettings` fallisce -> poiché la credenziale non è più nel vault,
   *    disattiva comunque ConnectionManager (`keyId: null`, autoStart `false`) e aggiorna `currentSettings.keyId = null`,
   *    ma restituisce `{ ok: false, code: 'settings_persist_failed' }` senza dichiarare riuscita la cancellazione completa.
   * 3. `credentialStore.delete` ok, `setGlobalSettings` ok -> ConnectionManager disattivato e `{ ok: true, keyId: null, configured: false }`.
   */
  clearCredentials(): Promise<
    | { ok: true; keyId: null; configured: false }
    | { ok: false; code: string; message: string }
  > {
    if (this.disposed) {
      return Promise.resolve({ ok: false, code: 'disposed', message: 'Runtime arrestato' });
    }

    return this.enqueueOp(async () => {
      if (this.disposed) {
        return { ok: false, code: 'disposed', message: 'Runtime arrestato' };
      }

      const previousKeyId = this.currentSettings.keyId;
      if (previousKeyId) {
        try {
          await this.credentialStore.delete(previousKeyId);
        } catch (err: unknown) {
          if (err instanceof CredentialStoreError) {
            return { ok: false, code: err.code, message: sanitizeDiagnosticMessage(err.message) };
          }
          return {
            ok: false,
            code: 'vault_unavailable',
            message: 'Impossibile rimuovere la credenziale dal vault di sistema',
          };
        }
      }

      if (this.disposed) {
        return { ok: false, code: 'disposed', message: 'Runtime arrestato' };
      }

      const nextSettings = Object.freeze(
        toSafeGlobalSettingsPayload({
          baseUrl: this.currentSettings.baseUrl,
          keyId: null,
          allowInsecureLan: this.currentSettings.allowInsecureLan,
        }),
      );

      let persistErr: unknown = null;
      try {
        await this.settingsAdapter.setGlobalSettings(toSafeGlobalSettingsPayload(nextSettings));
      } catch (err: unknown) {
        persistErr = err;
      }

      if (this.disposed) {
        return { ok: false, code: 'disposed', message: 'Runtime arrestato' };
      }

      // La credenziale nel vault è già stata rimossa: disattiviamo sempre il ConnectionManager per evitare riferimenti orfani.
      this.currentSettings = nextSettings;
      this.bootstrapped = true;
      await this.connectionManager.reconfigure(
        {
          baseUrl: nextSettings.baseUrl,
          keyId: null,
          allowInsecureLan: nextSettings.allowInsecureLan,
        },
        false,
      );

      if (persistErr !== null) {
        const rawMsg = persistErr instanceof Error ? persistErr.message : 'Impossibile aggiornare GlobalSettings';
        const sanitized = sanitizeDiagnosticMessage(rawMsg);
        this.state.setError({ code: 'settings_persist_failed', message: sanitized });
        return {
          ok: false,
          code: 'settings_persist_failed',
          message: sanitized,
        };
      }

      return { ok: true, keyId: null, configured: false };
    });
  }

  handlePiMessage(raw: unknown): Promise<void> {
    return this.piBridge.handleMessage(raw);
  }

  getSanitizedStatus(): PiConnectionStatusMessage {
    const snap = this.state.getSnapshot();
    return {
      type: 'connectionStatus',
      configured: this.currentSettings.baseUrl.length > 0 && this.currentSettings.keyId !== null,
      baseUrl: this.currentSettings.baseUrl,
      allowInsecureLan: this.currentSettings.allowInsecureLan,
      keyId: this.currentSettings.keyId,
      connectionStatus: snap.connectionStatus,
      isSyncing: snap.isSyncing,
      connectedKeyName: snap.connectedKeyName,
      serverVersion: snap.serverVersion,
      scopes: snap.scopes,
      nextRetryAtMs: snap.nextRetryAtMs,
      lastSnapshotAtMs: snap.lastSnapshotAtMs,
      lastError: snap.lastError,
    };
  }

  getSanitizedOptions(): PiOptionsMessage {
    const snap = this.state.getSnapshot();
    return {
      type: 'options',
      connected: snap.connectionStatus === 'connected',
      obsConnected: snap.obsStatus?.connected === true,
      currentScene: snap.obsScenes?.currentScene ?? snap.obsStatus?.currentScene ?? null,
      scenes: snap.obsScenes?.scenes ?? [],
      actions: snap.actions,
    };
  }

  /** Arresto irreversibile e idempotente: rimuove listener, timer e client attivi. */
  shutdown(): void {
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.bootstrapPromise = null;
    if (this.settingsUnsub) {
      try {
        this.settingsUnsub();
      } catch {
        /* ignore */
      }
      this.settingsUnsub = null;
    }
    this.connectionManager.dispose();
  }
}
