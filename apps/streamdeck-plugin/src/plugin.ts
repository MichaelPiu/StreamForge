/**
 * Entrypoint del plugin Elgato Stream Deck per StreamForge (Fase 3, Step 3.3c.3b.1).
 *
 * Cablaggio fra SDK Elgato e moduli esistenti:
 * - una sola istanza condivisa di `PluginRuntime` per processo;
 * - adapter GlobalSettings (`streamDeck.settings`) e Property Inspector (`streamDeck.ui`);
 * - registrazione delle cinque azioni prima di `streamDeck.connect()`;
 * - `ui.onSendToPlugin` inoltrato a `runtime.handlePiMessage`;
 * - bootstrap della runtime solo dopo la connessione SDK;
 * - shutdown idempotente: rimuove il listener PI, rende inerti le azioni e arresta la runtime
 *   (le route registrate da `registerAction` non sono rimovibili nell'SDK: le azioni diventano no-op).
 *
 * Livello di log: deve restare `info`. Ai livelli `debug`/`trace` l'SDK registra i messaggi grezzi
 * in ingresso, compresi i `sendToPlugin` del Property Inspector che possono contenere l'API key.
 *
 * Il binding all'SDK è isolato dietro `StreamDeckSdk` per consentire test deterministici con SDK simulato.
 */
import streamDeck from '@elgato/streamdeck';
import { ObsMuteAction } from './actions/obs-mute.ts';
import { ObsOutputAction } from './actions/obs-output.ts';
import { ObsSceneAction } from './actions/obs-scene.ts';
import { RunStreamForgeAction } from './actions/run-action.ts';
import { StreamForgeStatusAction } from './actions/status.ts';
import type { ActionJsonObject, ActionJsonValue, BaseAction } from './actions/base-action.ts';
import type { PiUiAdapter } from './pi-bridge.ts';
import { PluginRuntime, type GlobalSettingsAdapter, type PluginRuntimeOptions } from './runtime.ts';
import type { PluginGlobalSettings } from './settings.ts';
import { sanitizeDiagnosticMessage } from './state.ts';

/** Oggetto restituito dai metodi `on*` dell'SDK: rimuove il listener. */
export interface SdkDisposable {
  dispose(): void;
}

/**
 * Sottoinsieme dell'SDK `@elgato/streamdeck` effettivamente usato dal plugin.
 * Membri in property-syntax per avere controlli di tipo stretti (non bivarianti) contro l'SDK reale.
 */
export interface StreamDeckSdk {
  readonly logger: {
    readonly setLevel: (level: 'info') => unknown;
    readonly info: (message: string) => unknown;
    readonly warn: (message: string) => unknown;
    readonly error: (message: string) => unknown;
  };
  readonly actions: {
    readonly registerAction: (action: BaseAction<ActionJsonObject>) => void;
  };
  readonly settings: {
    readonly getGlobalSettings: () => Promise<unknown>;
    readonly setGlobalSettings: (settings: { baseUrl: string; keyId: string | null; allowInsecureLan: boolean }) => Promise<void>;
    readonly onDidReceiveGlobalSettings: (listener: (ev: { readonly settings: unknown }) => void) => SdkDisposable;
  };
  readonly ui: {
    readonly onSendToPlugin: (listener: (ev: { readonly payload: unknown }) => void) => SdkDisposable;
    readonly sendToPropertyInspector: (payload: ActionJsonValue) => Promise<void>;
  };
  readonly connect: () => Promise<void>;
}

export interface StreamForgePluginOptions {
  /** Opzioni aggiuntive per la runtime (es. `credentialStore` simulato nei test). Gli adapter SDK non sono sovrascrivibili. */
  runtimeOptions?: Omit<PluginRuntimeOptions, 'settingsAdapter' | 'uiAdapter'>;
}

export interface StreamForgePlugin {
  readonly runtime: PluginRuntime;
  readonly actions: readonly BaseAction<ActionJsonObject>[];
  readonly isShutdown: boolean;
  /**
   * Registra azioni e listener, connette l'SDK e avvia la runtime. Single-flight e idempotente.
   * Rifiuta se la registrazione o la connessione falliscono (il plugin viene arrestato);
   * si risolve subito anche se `shutdown()` avviene mentre connessione o bootstrap sono in attesa.
   */
  start(): Promise<void>;
  /** Arresto irreversibile e idempotente. */
  shutdown(): void;
}

/**
 * Massimo di messaggi PI in attesa dei gate di avvio, contato separatamente per letture e modifiche;
 * oltre, i messaggi vengono scartati con un avviso (sono generati dall'utente, volume basso).
 */
export const MAX_PENDING_PI_MESSAGES = 32;

/** Messaggi PI che modificano credenziali o GlobalSettings: attendono il bootstrap completo. */
const MUTATING_PI_TYPES: ReadonlySet<string> = new Set(['saveConfig', 'clearCredentials']);

function isMutatingPiMessage(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const type = (payload as Record<string, unknown>).type;
  return typeof type === 'string' && MUTATING_PI_TYPES.has(type);
}

function describeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'errore sconosciuto';
  return sanitizeDiagnosticMessage(raw);
}

/**
 * Crea un plugin cablato sull'SDK indicato. Nessun effetto collaterale sull'SDK fino a `start()`.
 * In produzione usare `getStreamForgePlugin()` (una sola istanza per processo); la factory è esportata per i test.
 */
export function createStreamForgePlugin(sdk: StreamDeckSdk, options: StreamForgePluginOptions = {}): StreamForgePlugin {
  let shutdown = false;
  let startPromise: Promise<void> | null = null;
  let sendToPluginSub: SdkDisposable | null = null;

  // Si risolve allo shutdown: sblocca `start()` se connessione o bootstrap restano in attesa.
  let signalShutdown!: () => void;
  const shutdownSignal = new Promise<void>((resolve) => {
    signalShutdown = resolve;
  });

  // Gate di avvio per i messaggi PI (entrambi si risolvono anche allo shutdown):
  // - `ready`: bootstrap terminato. `saveConfig`/`clearCredentials` lo attendono in ordine FIFO, così non possono
  //   operare su impostazioni non ancora lette (es. lasciare orfana nel vault la chiave configurata).
  // - `settingsLoaded`: GlobalSettings lette e applicate a `runtime.settings`. Le letture (`getConnectionStatus`,
  //   `getOptions`, messaggi non validi) attendono solo questo, non il primo tentativo di connessione di rete
  //   che il bootstrap esegue tramite `ConnectionManager.reconfigure` e che può durare decine di secondi.
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let markSettingsLoaded!: () => void;
  const settingsLoaded = new Promise<void>((resolve) => {
    markSettingsLoaded = resolve;
  });
  void ready.then(() => markSettingsLoaded());
  const pendingPi = { read: 0, mutation: 0 };

  const settingsAdapter: GlobalSettingsAdapter = {
    getGlobalSettings: () => {
      const result = sdk.settings.getGlobalSettings();
      // Assunto sulla runtime (runtime.ts, runBootstrap/applyParsedGlobalSettings): dopo il proprio `await` essa
      // - con impostazioni valide assegna `currentSettings` in modo sincrono, prima di `await reconfigure`;
      // - con lettura rifiutata registra l'errore in modo sincrono;
      // - con impostazioni non valide registra l'errore dopo `await connectionManager.stop()`, che senza client
      //   attivi (sempre vero al bootstrap) si completa in soli microtask.
      // Un macrotask dopo la risoluzione lo stato è quindi coerente. Se l'SDK non risponde mai a getGlobalSettings
      // (nessun timeout nell'SDK) i gate restano chiusi: i messaggi PI oltre il tetto vengono scartati con avviso.
      void result
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
        .then(() => markSettingsLoaded());
      return result;
    },
    // Copia esplicita dei soli campi ammessi: nessun campo estraneo (né segreti) può raggiungere GlobalSettings.
    setGlobalSettings: (settings: PluginGlobalSettings) =>
      sdk.settings.setGlobalSettings({
        baseUrl: settings.baseUrl,
        keyId: settings.keyId,
        allowInsecureLan: settings.allowInsecureLan,
      }),
    onDidReceiveGlobalSettings: (listener) => {
      const sub = sdk.settings.onDidReceiveGlobalSettings((ev) => {
        if (shutdown) return;
        try {
          listener(ev.settings);
        } catch (err: unknown) {
          sdk.logger.error(`StreamForge: errore aggiornamento GlobalSettings: ${describeError(err)}`);
        }
      });
      return () => sub.dispose();
    },
  };

  const uiAdapter: PiUiAdapter = {
    sendToPropertyInspector: async (payload) => {
      if (shutdown) return;
      // I messaggi del bridge sono oggetti di soli dati JSON (stringhe, numeri, booleani, null, array, oggetti):
      // il tipo `PiOutboundMessage` manca solo della index signature richiesta da `JsonValue`.
      await sdk.ui.sendToPropertyInspector(payload as unknown as ActionJsonValue);
    },
  };

  const runtime = new PluginRuntime({
    ...options.runtimeOptions,
    settingsAdapter,
    uiAdapter,
  });

  const actions: readonly BaseAction<ActionJsonObject>[] = Object.freeze([
    new StreamForgeStatusAction(runtime),
    new ObsSceneAction(runtime),
    new ObsOutputAction(runtime),
    new ObsMuteAction(runtime),
    new RunStreamForgeAction(runtime),
  ] as BaseAction<ActionJsonObject>[]);

  const doShutdown = (): void => {
    if (shutdown) return;
    shutdown = true;
    if (sendToPluginSub) {
      try {
        sendToPluginSub.dispose();
      } catch {
        /* ignore */
      }
      sendToPluginSub = null;
    }
    for (const action of actions) {
      try {
        action.dispose();
      } catch {
        /* ignore */
      }
    }
    try {
      runtime.shutdown();
    } finally {
      markReady();
      signalShutdown();
    }
  };

  const runStart = async (): Promise<void> => {
    try {
      // Mai `debug`/`trace`: vedi nota sul livello di log in testa al file.
      sdk.logger.setLevel('info');

      // Le azioni devono essere registrate prima di `connect()` per ricevere gli eventi iniziali (willAppear).
      for (const action of actions) {
        sdk.actions.registerAction(action);
      }

      sendToPluginSub = sdk.ui.onSendToPlugin((ev) => {
        if (shutdown) return;
        const payload = ev.payload;
        const kind = isMutatingPiMessage(payload) ? 'mutation' : 'read';
        if (pendingPi[kind] >= MAX_PENDING_PI_MESSAGES) {
          sdk.logger.warn('StreamForge: troppi messaggi PI in attesa dell\'avvio, messaggio scartato');
          return;
        }
        const gate = kind === 'mutation' ? ready : settingsLoaded;
        pendingPi[kind]++;
        gate
          .then(() => {
            pendingPi[kind]--;
            return shutdown ? undefined : runtime.handlePiMessage(payload);
          })
          .catch((err: unknown) => {
            sdk.logger.error(`StreamForge: errore gestione messaggio PI: ${describeError(err)}`);
          });
      });
    } catch (err: unknown) {
      sdk.logger.error(`StreamForge: registrazione azioni non riuscita: ${describeError(err)}`);
      doShutdown();
      throw err;
    }

    try {
      await Promise.race([sdk.connect(), shutdownSignal]);
    } catch (err: unknown) {
      sdk.logger.error(`StreamForge: connessione a Stream Deck non riuscita: ${describeError(err)}`);
      doShutdown();
      throw err;
    }

    if (shutdown) return;

    try {
      await Promise.race([runtime.bootstrap(), shutdownSignal]);
    } catch (err: unknown) {
      // La runtime registra già gli errori di configurazione nel proprio stato; qui solo errori imprevisti.
      sdk.logger.error(`StreamForge: avvio runtime non riuscito: ${describeError(err)}`);
    } finally {
      markReady();
    }

    if (!shutdown) {
      sdk.logger.info('StreamForge Stream Deck plugin avviato');
    }
  };

  return {
    runtime,
    actions,
    get isShutdown() {
      return shutdown;
    },
    start(): Promise<void> {
      if (startPromise) return startPromise;
      if (shutdown) return Promise.resolve();
      startPromise = runStart();
      return startPromise;
    },
    shutdown: doShutdown,
  };
}

/** Sottoinsieme di `process` usato per gli hook di processo (iniettabile nei test). */
export interface PluginProcess {
  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  exit(code?: number): unknown;
}

/**
 * Hook di processo best-effort per l'entrypoint:
 * - SIGINT/SIGTERM eseguono lo shutdown e terminano il processo (su Windows Node non consegna SIGTERM);
 * - le promise rifiutate non gestite vengono registrate in forma sanificata invece di terminare il processo
 *   (registrare il listener disattiva il crash predefinito di Node, come già fa l'SDK per `uncaughtException`).
 * Restituisce una funzione che rimuove gli hook.
 */
export function installProcessHooks(plugin: StreamForgePlugin, sdk: StreamDeckSdk, proc: PluginProcess = process): () => void {
  const remove = (): void => {
    proc.off('SIGINT', onSignal);
    proc.off('SIGTERM', onSignal);
    proc.off('unhandledRejection', onRejection);
  };
  const onSignal = (): void => {
    remove();
    try {
      plugin.shutdown();
    } finally {
      proc.exit(0);
    }
  };
  const onRejection = (reason: unknown): void => {
    try {
      sdk.logger.error(`StreamForge: promise rifiutata non gestita: ${describeError(reason)}`);
    } catch {
      /* ignore */
    }
  };
  proc.once('SIGINT', onSignal);
  proc.once('SIGTERM', onSignal);
  proc.on('unhandledRejection', onRejection);
  return remove;
}

let activePlugin: { sdk: StreamDeckSdk; plugin: StreamForgePlugin } | null = null;

/** Restituisce l'unica istanza del plugin per processo, creandola al primo uso. Un SDK diverso è un errore. */
export function getStreamForgePlugin(sdk: StreamDeckSdk = streamDeck, options?: StreamForgePluginOptions): StreamForgePlugin {
  if (activePlugin) {
    if (activePlugin.sdk !== sdk) {
      throw new Error('StreamForge: il plugin è già stato creato con un altro SDK');
    }
    return activePlugin.plugin;
  }
  const plugin = createStreamForgePlugin(sdk, options);
  activePlugin = { sdk, plugin };
  return plugin;
}

export async function startPlugin(sdk: StreamDeckSdk = streamDeck, options?: StreamForgePluginOptions): Promise<StreamForgePlugin> {
  const plugin = getStreamForgePlugin(sdk, options);
  await plugin.start();
  return plugin;
}

// Avvio automatico solo quando eseguito direttamente come entrypoint del processo Elgato.
const isDirectRun = process.argv[1]?.endsWith('plugin.js') || process.argv[1]?.endsWith('plugin.mjs');
if (isDirectRun) {
  const plugin = getStreamForgePlugin();
  installProcessHooks(plugin, streamDeck);
  void plugin.start().catch(() => {
    // Errore già registrato (sanificato) e plugin arrestato: senza connessione a Stream Deck il processo è inutile.
    process.exit(1);
  });
}
