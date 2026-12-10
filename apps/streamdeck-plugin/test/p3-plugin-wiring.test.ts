import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { CredentialStore } from '../src/credentials/types.ts';
import {
  createStreamForgePlugin,
  installProcessHooks,
  MAX_PENDING_PI_MESSAGES,
  type PluginProcess,
  type SdkDisposable,
  type StreamDeckSdk,
  type StreamForgePluginOptions,
} from '../src/plugin.ts';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, '..', 'plugin', 'manifest.json'), 'utf8')) as {
  Actions: { UUID: string }[];
};

const KEY_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SYNTHETIC_KEY = `sfk_${KEY_ID}_syntheticSecretTokenValue0123456789abcdef`;
const BASE_URL = 'https://streamforge.example.test';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function makeFakeStore(): CredentialStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    backend: 'macos-keychain',
    map,
    async set(id, secret) {
      map.set(id, secret);
    },
    async get(id) {
      return map.get(id) ?? null;
    },
    async delete(id) {
      return map.delete(id);
    },
    async has(id) {
      return map.has(id);
    },
  };
}

/** SDK Elgato simulato: registra l'ordine delle chiamate e i listener attivi. */
function makeFakeSdk(
  opts: {
    connect?: () => Promise<void>;
    getGlobalSettings?: () => Promise<unknown>;
    globalSettings?: unknown;
    piVisible?: boolean;
  } = {},
) {
  const manifestIds = new Set(manifest.Actions.map((a) => a.UUID));
  let piVisible = opts.piVisible ?? true;
  const log: string[] = [];
  const levels: string[] = [];
  const logs: { level: string; message: string }[] = [];
  const registered: { manifestId: string }[] = [];
  const sentToPi: unknown[] = [];
  const savedSettings: unknown[] = [];
  let globalSettings: unknown = opts.globalSettings ?? {};
  const sendToPluginListeners = new Set<(ev: { payload: unknown }) => void>();
  const globalSettingsListeners = new Set<(ev: { settings: unknown }) => void>();
  let sendToPluginDisposeCount = 0;

  const sdk: StreamDeckSdk = {
    logger: {
      setLevel: (level) => {
        log.push('setLevel');
        levels.push(level);
      },
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message) => logs.push({ level: 'warn', message }),
      error: (message) => logs.push({ level: 'error', message }),
    },
    actions: {
      registerAction: (action) => {
        // Come l'SDK reale (actions/service.js): rifiuta manifestId assenti dal manifest.
        if (!manifestIds.has(action.manifestId)) {
          throw new Error(`The action's manifestId was not found within the manifest: ${action.manifestId}`);
        }
        log.push(`registerAction:${action.manifestId}`);
        registered.push(action);
      },
    },
    settings: {
      getGlobalSettings: async () => {
        log.push('getGlobalSettings');
        if (opts.getGlobalSettings) return opts.getGlobalSettings();
        return globalSettings;
      },
      setGlobalSettings: async (settings) => {
        log.push('setGlobalSettings');
        savedSettings.push(settings);
        globalSettings = settings;
      },
      onDidReceiveGlobalSettings: (listener): SdkDisposable => {
        log.push('onDidReceiveGlobalSettings');
        globalSettingsListeners.add(listener);
        return { dispose: () => globalSettingsListeners.delete(listener) };
      },
    },
    ui: {
      onSendToPlugin: (listener): SdkDisposable => {
        log.push('onSendToPlugin');
        sendToPluginListeners.add(listener);
        return {
          dispose: () => {
            sendToPluginDisposeCount++;
            sendToPluginListeners.delete(listener);
          },
        };
      },
      // Come l'SDK reale (ui.js): invia solo se un Property Inspector è visibile.
      sendToPropertyInspector: async (payload) => {
        if (piVisible) sentToPi.push(payload);
      },
    },
    connect: async () => {
      log.push('connect');
      if (opts.connect) await opts.connect();
    },
  };

  return {
    sdk,
    log,
    levels,
    logs,
    setPiVisible(v: boolean) {
      piVisible = v;
    },
    registered,
    sentToPi,
    savedSettings,
    emitSendToPlugin(payload: unknown) {
      for (const l of [...sendToPluginListeners]) l({ payload });
    },
    emitGlobalSettings(settings: unknown) {
      for (const l of [...globalSettingsListeners]) l({ settings });
    },
    get sendToPluginListenerCount() {
      return sendToPluginListeners.size;
    },
    get globalSettingsListenerCount() {
      return globalSettingsListeners.size;
    },
    get sendToPluginDisposeCount() {
      return sendToPluginDisposeCount;
    },
  };
}

/** Dipendenze di rete sempre offline: nessuna connessione reale durante i test. */
function offlineOptions(store: CredentialStore = makeFakeStore()): StreamForgePluginOptions {
  return {
    runtimeOptions: {
      credentialStore: store,
      dnsResolver: async () => {
        throw new Error('dns offline (test)');
      },
      httpTransport: async () => {
        throw new Error('http offline (test)');
      },
      socketFactory: () => {
        throw new Error('ws offline (test)');
      },
      backoffDelaysMs: [60_000],
      sessionId: 'test-session',
    },
  };
}

describe('Step 3.3c.3b.1 — cablaggio plugin.ts', () => {
  it('registra le cinque azioni con gli UUID del manifest prima di connect, poi esegue il bootstrap', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());

    // Nessun effetto sull'SDK prima di start().
    expect(fake.log).toEqual([]);

    await plugin.start();

    const registeredIds = fake.registered.map((a) => a.manifestId);
    expect(registeredIds).toHaveLength(5);
    expect(new Set(registeredIds).size).toBe(5);
    expect([...registeredIds].sort()).toEqual(manifest.Actions.map((a) => a.UUID).sort());

    const connectIdx = fake.log.indexOf('connect');
    const lastRegisterIdx = Math.max(...registeredIds.map((id) => fake.log.indexOf(`registerAction:${id}`)));
    const sendToPluginIdx = fake.log.indexOf('onSendToPlugin');
    const getGlobalIdx = fake.log.indexOf('getGlobalSettings');
    const globalListenerIdx = fake.log.indexOf('onDidReceiveGlobalSettings');

    expect(lastRegisterIdx).toBeLessThan(connectIdx);
    expect(sendToPluginIdx).toBeLessThan(connectIdx);
    expect(getGlobalIdx).toBeGreaterThan(connectIdx);
    expect(globalListenerIdx).toBeGreaterThan(connectIdx);
    expect(fake.log.filter((e) => e === 'connect')).toHaveLength(1);

    plugin.shutdown();
  });

  it('non esegue il bootstrap finché connect non è risolto', async () => {
    const gate = deferred();
    const fake = makeFakeSdk({ connect: () => gate.promise });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());

    const started = plugin.start();
    await flush();
    expect(fake.log).toContain('connect');
    expect(fake.log).not.toContain('getGlobalSettings');

    gate.resolve();
    await started;
    expect(fake.log).toContain('getGlobalSettings');

    plugin.shutdown();
  });

  it('start è single-flight e idempotente: una sola registrazione e una sola connect', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());

    const p1 = plugin.start();
    const p2 = plugin.start();
    expect(p1).toBe(p2);
    await p1;
    await plugin.start();

    expect(fake.registered).toHaveLength(5);
    expect(fake.log.filter((e) => e === 'connect')).toHaveLength(1);
    expect(fake.log.filter((e) => e === 'onSendToPlugin')).toHaveLength(1);
    expect(fake.globalSettingsListenerCount).toBe(1);

    plugin.shutdown();
  });

  it('tutte le azioni condividono la stessa istanza di PluginRuntime', () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    for (const action of plugin.actions) {
      expect((action as unknown as { runtime: unknown }).runtime).toBe(plugin.runtime);
    }
    plugin.shutdown();
  });

  it('getStreamForgePlugin/startPlugin restituiscono sempre la stessa istanza; un SDK diverso è rifiutato', async () => {
    vi.resetModules();
    const mod = await import('../src/plugin.ts');
    const fake = makeFakeSdk();
    const a = mod.getStreamForgePlugin(fake.sdk, offlineOptions());
    const b = mod.getStreamForgePlugin(fake.sdk, offlineOptions());
    const c = await mod.startPlugin(fake.sdk, offlineOptions());
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(fake.registered).toHaveLength(5);
    expect(() => mod.getStreamForgePlugin(makeFakeSdk().sdk)).toThrow(/altro SDK/);
    a.shutdown();
  });

  it('il livello di log impostato è solo info (debug/trace esporrebbero i payload PI grezzi)', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    await plugin.start();
    expect(fake.levels).toEqual(['info']);
    plugin.shutdown();
  });

  it('inoltra sendToPlugin al bridge PI; l\'invio avviene solo con PI visibile', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    await plugin.start();

    fake.emitSendToPlugin({ type: 'getConnectionStatus' });
    await vi.waitFor(() => expect(fake.sentToPi).toHaveLength(1));
    expect(fake.sentToPi[0]).toMatchObject({ type: 'connectionStatus', configured: false });

    fake.emitSendToPlugin({ type: 'nonEsiste' });
    await vi.waitFor(() => expect(fake.sentToPi).toHaveLength(2));
    expect(fake.sentToPi[1]).toMatchObject({ type: 'operationResult', ok: false, code: 'unknown_message' });

    // PI non visibile: il messaggio è elaborato ma l'SDK non lo recapita; nessun errore.
    fake.setPiVisible(false);
    fake.emitSendToPlugin({ type: 'getOptions' });
    await flush();
    await flush();
    expect(fake.sentToPi).toHaveLength(2);
    expect(fake.logs.filter((l) => l.level === 'error')).toHaveLength(0);

    plugin.shutdown();
  });

  it('messaggi PI arrivati prima del bootstrap vengono elaborati solo dopo la lettura delle GlobalSettings', async () => {
    const store = makeFakeStore();
    store.map.set(KEY_ID, SYNTHETIC_KEY);
    const connectGate = deferred();
    const fake = makeFakeSdk({
      connect: () => connectGate.promise,
      globalSettings: { baseUrl: BASE_URL, keyId: KEY_ID, allowInsecureLan: false },
    });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions(store));

    const started = plugin.start();
    await flush();
    // Connessione ancora pendente: un clearCredentials precoce non deve operare su impostazioni vuote.
    fake.emitSendToPlugin({ type: 'clearCredentials' });
    fake.emitSendToPlugin({ type: 'getConnectionStatus' });
    await flush();
    expect(fake.log).not.toContain('setGlobalSettings');
    expect(fake.sentToPi).toHaveLength(0);

    connectGate.resolve();
    await started;
    await vi.waitFor(() => expect(fake.sentToPi.length).toBeGreaterThanOrEqual(3));

    expect(fake.log.indexOf('getGlobalSettings')).toBeLessThan(fake.log.indexOf('setGlobalSettings'));
    // La chiave letta dal bootstrap è stata davvero rimossa dal vault (nessuna credenziale orfana).
    expect(store.map.has(KEY_ID)).toBe(false);
    expect(fake.savedSettings[0]).toEqual({ baseUrl: BASE_URL, keyId: null, allowInsecureLan: false });
    // Lo stato restituito riflette le impostazioni già caricate dal bootstrap (non quelle vuote iniziali).
    // Nota: l'ordine delle risposte dipende dal bridge esistente (getConnectionStatus non passa dalla coda runtime).
    const status = fake.sentToPi.find((m) => (m as { type: string }).type === 'connectionStatus');
    expect(status).toMatchObject({ baseUrl: BASE_URL });
    const result = fake.sentToPi.find((m) => (m as { type: string }).type === 'operationResult');
    expect(result).toMatchObject({ op: 'clearCredentials', ok: true });

    plugin.shutdown();
  });

  it('durante il primo tentativo di rete del bootstrap le letture PI rispondono subito, le modifiche attendono', async () => {
    const store = makeFakeStore();
    store.map.set(KEY_ID, SYNTHETIC_KEY);
    // Socket che non si apre mai: il bootstrap resta nel primo tentativo di connessione (timeout handshake).
    class HangingSocket extends EventEmitter {
      readyState = 0;
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
      terminate(): void {
        this.readyState = 3;
      }
    }
    let socketsCreated = 0;
    const fake = makeFakeSdk({ globalSettings: { baseUrl: BASE_URL, keyId: KEY_ID, allowInsecureLan: false } });
    const plugin = createStreamForgePlugin(fake.sdk, {
      runtimeOptions: {
        ...offlineOptions(store).runtimeOptions,
        dnsResolver: async () => [{ address: '203.0.113.10', family: 4 }],
        socketFactory: () => {
          socketsCreated++;
          return new HangingSocket() as never;
        },
      },
    });

    let startDone = false;
    void plugin.start().then(() => {
      startDone = true;
    });
    await vi.waitFor(() => expect(fake.log).toContain('getGlobalSettings'));

    fake.emitSendToPlugin({ type: 'clearCredentials' });
    fake.emitSendToPlugin({ type: 'getConnectionStatus' });
    await vi.waitFor(() => expect(fake.sentToPi).toHaveLength(1), { timeout: 1000 });

    expect(startDone).toBe(false);
    // Il bootstrap è davvero fermo nell'handshake WebSocket (non altrove, es. DNS).
    expect(socketsCreated).toBe(1);
    expect(fake.sentToPi[0]).toMatchObject({ type: 'connectionStatus', baseUrl: BASE_URL, keyId: KEY_ID, configured: true });
    // La modifica non è ancora partita: credenziale e GlobalSettings intatte.
    expect(fake.log).not.toContain('setGlobalSettings');
    expect(store.map.has(KEY_ID)).toBe(true);

    plugin.shutdown();
    await flush();
    await flush();
    // Messaggi accodati e scartati allo shutdown: nessuna risposta ulteriore e nessuna modifica.
    expect(fake.sentToPi).toHaveLength(1);
    expect(fake.log).not.toContain('setGlobalSettings');
    expect(store.map.has(KEY_ID)).toBe(true);
  });

  it('GlobalSettings non valide: una lettura PI in coda riceve lo stato di errore, non uno stato vuoto', async () => {
    const connectGate = deferred();
    const fake = makeFakeSdk({ connect: () => connectGate.promise, globalSettings: { baseUrl: 42 } });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    const started = plugin.start();
    await flush();
    fake.emitSendToPlugin({ type: 'getConnectionStatus' });
    connectGate.resolve();
    await started;
    await vi.waitFor(() => expect(fake.sentToPi).toHaveLength(1));
    expect(fake.sentToPi[0]).toMatchObject({ type: 'connectionStatus', connectionStatus: 'error' });
    expect((fake.sentToPi[0] as { lastError: { code: string } | null }).lastError?.code).toBeTruthy();
    plugin.shutdown();
  });

  it('getGlobalSettings rifiutata: una lettura PI in coda riceve lo stato di errore invalid_settings', async () => {
    const connectGate = deferred();
    const fake = makeFakeSdk({
      connect: () => connectGate.promise,
      getGlobalSettings: async () => {
        throw new Error('lettura impossibile');
      },
    });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    const started = plugin.start();
    await flush();
    fake.emitSendToPlugin({ type: 'getConnectionStatus' });
    connectGate.resolve();
    await started;
    await vi.waitFor(() => expect(fake.sentToPi).toHaveLength(1));
    expect(fake.sentToPi[0]).toMatchObject({
      type: 'connectionStatus',
      connectionStatus: 'error',
      lastError: { code: 'invalid_settings' },
    });
    plugin.shutdown();
  });

  it('tetti separati: modifiche in attesa non bloccano le letture', async () => {
    const connectGate = deferred();
    const fake = makeFakeSdk({ connect: () => connectGate.promise });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    const started = plugin.start();
    await flush();

    for (let i = 0; i < MAX_PENDING_PI_MESSAGES + 2; i++) {
      fake.emitSendToPlugin({ type: 'clearCredentials' });
    }
    expect(fake.logs.filter((l) => l.level === 'warn')).toHaveLength(2);
    fake.emitSendToPlugin({ type: 'getOptions' });
    expect(fake.logs.filter((l) => l.level === 'warn')).toHaveLength(2);

    connectGate.resolve();
    await started;
    await vi.waitFor(() => {
      expect(fake.sentToPi.some((m) => (m as { type: string }).type === 'options')).toBe(true);
    });
    plugin.shutdown();
  });

  it('oltre MAX_PENDING_PI_MESSAGES i messaggi in attesa dell\'avvio vengono scartati con un avviso', async () => {
    const connectGate = deferred();
    const fake = makeFakeSdk({ connect: () => connectGate.promise });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    const started = plugin.start();
    await flush();

    for (let i = 0; i < MAX_PENDING_PI_MESSAGES + 5; i++) {
      fake.emitSendToPlugin({ type: 'getConnectionStatus' });
    }
    expect(fake.logs.filter((l) => l.level === 'warn')).toHaveLength(5);

    connectGate.resolve();
    await started;
    await vi.waitFor(() => expect(fake.sentToPi).toHaveLength(MAX_PENDING_PI_MESSAGES));

    // Dopo l'avvio la coda si svuota e i nuovi messaggi sono accettati.
    fake.emitSendToPlugin({ type: 'getOptions' });
    await vi.waitFor(() => expect(fake.sentToPi).toHaveLength(MAX_PENDING_PI_MESSAGES + 1));
    plugin.shutdown();
  });

  it('saveConfig via PI: GlobalSettings contengono solo baseUrl/keyId/allowInsecureLan, nessun segreto', async () => {
    const store = makeFakeStore();
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions(store));
    await plugin.start();

    fake.emitSendToPlugin({ type: 'saveConfig', baseUrl: BASE_URL, allowInsecureLan: false, apiKey: SYNTHETIC_KEY });
    await vi.waitFor(() => {
      expect(fake.sentToPi.some((m) => (m as { type?: string }).type === 'operationResult')).toBe(true);
    });

    expect(fake.savedSettings).toHaveLength(1);
    const saved = fake.savedSettings[0] as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(['allowInsecureLan', 'baseUrl', 'keyId']);
    expect(saved.keyId).toBe(KEY_ID);
    expect(store.map.get(KEY_ID)).toBe(SYNTHETIC_KEY);

    const everything = JSON.stringify({ saved: fake.savedSettings, pi: fake.sentToPi, logs: fake.logs });
    expect(everything).not.toContain('sfk_');
    expect(everything).not.toContain('syntheticSecretTokenValue');

    const result = fake.sentToPi.find((m) => (m as { type?: string }).type === 'operationResult');
    expect(result).toMatchObject({ op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });

    plugin.shutdown();
  });

  it('applica gli aggiornamenti di GlobalSettings ricevuti dall\'SDK', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    await plugin.start();
    expect(plugin.runtime.settings.baseUrl).toBe('');

    fake.emitGlobalSettings({ baseUrl: BASE_URL, keyId: null, allowInsecureLan: false });
    await vi.waitFor(() => {
      expect(plugin.runtime.settings.baseUrl).toBe(BASE_URL);
    });

    plugin.shutdown();
  });

  it('shutdown è idempotente, rimuove i listener e rende inerti azioni, runtime e messaggi PI successivi', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    await plugin.start();
    expect(fake.sendToPluginListenerCount).toBe(1);
    expect(fake.globalSettingsListenerCount).toBe(1);

    plugin.shutdown();
    plugin.shutdown();

    expect(plugin.isShutdown).toBe(true);
    expect(fake.sendToPluginDisposeCount).toBe(1);
    expect(fake.sendToPluginListenerCount).toBe(0);
    expect(fake.globalSettingsListenerCount).toBe(0);
    expect(plugin.runtime.isDisposed).toBe(true);
    for (const action of plugin.actions) {
      expect(action.isDisposed).toBe(true);
    }

    // Messaggi e aggiornamenti dopo lo shutdown non producono effetti.
    fake.emitSendToPlugin({ type: 'getConnectionStatus' });
    fake.emitGlobalSettings({ baseUrl: BASE_URL, keyId: null, allowInsecureLan: false });
    await flush();
    expect(fake.sentToPi).toHaveLength(0);
    expect(plugin.runtime.settings.baseUrl).toBe('');

    const before = fake.log.length;
    await plugin.start();
    expect(fake.log.length).toBe(before);
  });

  it('shutdown prima di start: start non tocca l\'SDK', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    plugin.shutdown();
    await plugin.start();
    expect(fake.log).toEqual([]);
  });

  it('shutdown durante una connect che non si risolve mai: start si risolve, nessun bootstrap', async () => {
    const fake = makeFakeSdk({ connect: () => new Promise<void>(() => undefined) });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());

    const started = plugin.start();
    await flush();
    plugin.shutdown();
    await started;

    expect(fake.log).not.toContain('getGlobalSettings');
    expect(fake.globalSettingsListenerCount).toBe(0);
  });

  it('shutdown durante getGlobalSettings pendente: start si risolve e la runtime resta arrestata', async () => {
    const fake = makeFakeSdk({ getGlobalSettings: () => new Promise<unknown>(() => undefined) });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());

    const started = plugin.start();
    await vi.waitFor(() => expect(fake.log).toContain('getGlobalSettings'));
    plugin.shutdown();
    await started;

    expect(plugin.runtime.isDisposed).toBe(true);
    expect(fake.logs.some((l) => l.message.includes('avviato'))).toBe(false);
  });

  it('registerAction che lancia: start rifiuta, errore registrato, plugin arrestato, nessuna connect', async () => {
    const fake = makeFakeSdk();
    const failing: StreamDeckSdk = {
      ...fake.sdk,
      actions: {
        // Registrazione parziale: le prime due azioni passano, la terza fallisce (come un UUID assente dal manifest).
        registerAction: (action) => {
          if (fake.registered.length >= 2) {
            throw new Error('Failed to read manifest.json as the file does not exist.');
          }
          fake.sdk.actions.registerAction(action);
        },
      },
    };
    const plugin = createStreamForgePlugin(failing, offlineOptions());

    await expect(plugin.start()).rejects.toThrow(/manifest/);
    expect(plugin.isShutdown).toBe(true);
    expect(plugin.runtime.isDisposed).toBe(true);
    expect(fake.registered).toHaveLength(2);
    for (const action of plugin.actions) {
      expect(action.isDisposed).toBe(true);
    }
    expect(fake.log).not.toContain('connect');
    expect(fake.sendToPluginListenerCount).toBe(0);
    expect(fake.logs.filter((l) => l.level === 'error')).toHaveLength(1);
  });

  it('connect fallita: start rifiuta, plugin arrestato, log sanificato', async () => {
    const fake = makeFakeSdk({
      connect: async () => {
        throw new Error(`socket chiuso ${SYNTHETIC_KEY}`);
      },
    });
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());

    await expect(plugin.start()).rejects.toThrow();
    expect(plugin.isShutdown).toBe(true);
    expect(fake.log).not.toContain('getGlobalSettings');
    expect(fake.sendToPluginListenerCount).toBe(0);

    const errorLogs = fake.logs.filter((l) => l.level === 'error');
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]!.message).not.toContain('sfk_');
    expect(errorLogs[0]!.message).toContain('[REDACTED_KEY]');
  });

  it('bootstrap completato registra il log di avvio una sola volta', async () => {
    const fake = makeFakeSdk();
    const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
    await plugin.start();
    await plugin.start();
    expect(fake.logs.filter((l) => l.level === 'info' && l.message.includes('avviato'))).toHaveLength(1);
    plugin.shutdown();
  });

  describe('installProcessHooks', () => {
    function makeProc() {
      const listeners = new Map<string, Set<(arg?: unknown) => void>>();
      const exits: (number | undefined)[] = [];
      const add = (name: string, l: (arg?: unknown) => void) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(l);
      };
      const proc: PluginProcess = {
        once: (name: string, l: () => void) => add(name, l),
        on: (name: string, l: (reason: unknown) => void) => add(name, l as (arg?: unknown) => void),
        off: (name: string, l: (arg: never) => void) => {
          listeners.get(name)?.delete(l as (arg?: unknown) => void);
        },
        exit: (code?: number) => {
          exits.push(code);
        },
      } as PluginProcess;
      const count = (name: string) => listeners.get(name)?.size ?? 0;
      const fire = (name: string, arg?: unknown) => {
        for (const l of [...(listeners.get(name) ?? [])]) l(arg);
      };
      return { proc, exits, count, fire };
    }

    it('SIGTERM esegue shutdown ed exit(0) e rimuove tutti gli hook', () => {
      const p = makeProc();
      const fake = makeFakeSdk();
      const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
      installProcessHooks(plugin, fake.sdk, p.proc);
      expect(p.count('SIGTERM')).toBe(1);
      expect(p.count('SIGINT')).toBe(1);
      expect(p.count('unhandledRejection')).toBe(1);

      p.fire('SIGTERM');
      expect(plugin.isShutdown).toBe(true);
      expect(p.exits).toEqual([0]);
      expect(p.count('SIGTERM')).toBe(0);
      expect(p.count('SIGINT')).toBe(0);
      expect(p.count('unhandledRejection')).toBe(0);
    });

    it('exit(0) avviene anche se shutdown lancia', () => {
      const p = makeProc();
      const fake = makeFakeSdk();
      const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
      const throwing = {
        ...plugin,
        shutdown: () => {
          throw new Error('boom');
        },
      } as unknown as typeof plugin;
      installProcessHooks(throwing, fake.sdk, p.proc);
      expect(() => p.fire('SIGINT')).toThrow('boom');
      expect(p.exits).toEqual([0]);
      plugin.shutdown();
    });

    it('le promise rifiutate non gestite vengono registrate sanificate', () => {
      const p = makeProc();
      const fake = makeFakeSdk();
      const plugin = createStreamForgePlugin(fake.sdk, offlineOptions());
      const remove = installProcessHooks(plugin, fake.sdk, p.proc);

      p.fire('unhandledRejection', new Error(`fallito con ${SYNTHETIC_KEY}`));
      const err = fake.logs.filter((l) => l.level === 'error');
      expect(err).toHaveLength(1);
      expect(err[0]!.message).toContain('[REDACTED_KEY]');
      expect(err[0]!.message).not.toContain('sfk_');
      expect(plugin.isShutdown).toBe(false);
      expect(p.exits).toEqual([]);

      remove();
      expect(p.count('unhandledRejection')).toBe(0);
      expect(p.count('SIGTERM')).toBe(0);
      plugin.shutdown();
    });
  });
});
