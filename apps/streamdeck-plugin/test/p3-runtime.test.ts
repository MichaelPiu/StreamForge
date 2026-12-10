import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { HttpTransportRequest, HttpTransportResponse } from '../src/api-client.ts';
import { CredentialStoreError, type CredentialStore } from '../src/credentials/types.ts';
import type { PiOutboundMessage, PiUiAdapter } from '../src/pi-bridge.ts';
import { PluginRuntime, type GlobalSettingsAdapter } from '../src/runtime.ts';
import { EMPTY_GLOBAL_SETTINGS, parseApiKey, parseGlobalSettings, type PluginGlobalSettings } from '../src/settings.ts';
import type { WsClientSocket } from '../src/ws-client.ts';

const KEY_ID_1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const KEY_ID_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SYNTHETIC_KEY_1 = `sfk_${KEY_ID_1}_syntheticSecretTokenValue0123456789abcdef`;
const SYNTHETIC_KEY_2 = `sfk_${KEY_ID_2}_syntheticSecretTokenValueFedcba9876543210`;

class MockWsSocket extends EventEmitter implements WsClientSocket {
  readyState = 1;
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
    try {
      const parsed = JSON.parse(data) as { type?: string; events?: string[] };
      if (parsed.type === 'subscribe') {
        queueMicrotask(() => {
          if (this.readyState === 1) {
            this.emit('message', Buffer.from(JSON.stringify({ type: 'subscribed', events: parsed.events ?? ['*'] })), false);
          }
        });
      }
    } catch {
      /* ignore */
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }

  terminate(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', 1006, Buffer.alloc(0));
  }
}

function makeFakeStore(initial: Record<string, string> = {}, failWith?: CredentialStoreError): CredentialStore {
  const map = new Map(Object.entries(initial));
  return {
    backend: 'macos-keychain',
    async set(id, secret) {
      if (failWith) throw failWith;
      map.set(id, secret);
    },
    async get(id) {
      if (failWith) throw failWith;
      return map.get(id) ?? null;
    },
    async delete(id) {
      if (failWith) throw failWith;
      return map.delete(id);
    },
    async has(id) {
      return map.has(id);
    },
  };
}

function makeSettingsAdapter(initial: unknown = undefined): GlobalSettingsAdapter & {
  savedHistory: PluginGlobalSettings[];
  emitUpdate(next: unknown): void;
  listenerCount(): number;
} {
  let current: unknown = initial;
  const savedHistory: PluginGlobalSettings[] = [];
  const listeners = new Set<(raw: unknown) => void>();

  return {
    savedHistory,
    async getGlobalSettings() {
      return current;
    },
    async setGlobalSettings(next) {
      current = next;
      savedHistory.push(next);
    },
    onDidReceiveGlobalSettings(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emitUpdate(next) {
      current = next;
      for (const fn of [...listeners]) fn(next);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function makeUiAdapter(): PiUiAdapter & { sent: PiOutboundMessage[] } {
  const sent: PiOutboundMessage[] = [];
  return {
    sent,
    async sendToPropertyInspector(payload) {
      sent.push(payload);
    },
  };
}

function makeOkHttpTransport() {
  return async (req: HttpTransportRequest): Promise<HttpTransportResponse> => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/api/ext/v1/status') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          version: '0.4.0',
          uptimeSec: 100,
          modules: { enabled: ['automation'] },
          integrations: [{ id: 'obs', status: 'connected' }],
          obs: { connected: true, status: 'connected', currentScene: 'Main', streaming: false, recording: false, recordingPaused: false, replayBuffer: false },
        }),
      };
    }
    if (pathname === '/api/ext/v1/obs/status') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'Main', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }),
      };
    }
    if (pathname === '/api/ext/v1/obs/scenes') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ currentScene: 'Main', scenes: [{ name: 'Main', index: 0 }, { name: 'BRB', index: 1 }] }),
      };
    }
    if (pathname === '/api/ext/v1/actions') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify([{ id: 'act-1', name: 'Clip', group: 'Core', enabled: true }]),
      };
    }
    return { status: 404, headers: {}, body: '{}' };
  };
}

describe('Step 3.3c.1 — Settings, PropertyInspectorBridge e PluginRuntime', () => {
  it('valida parseApiKey e parseGlobalSettings rifiutando URL HTTP remoti non sicuri e keyId malformati', () => {
    expect(parseApiKey(SYNTHETIC_KEY_1)).toEqual({
      ok: true,
      parsed: { keyId: KEY_ID_1, fullKey: SYNTHETIC_KEY_1 },
    });

    const badKey = parseApiKey('not-a-valid-key-secret');
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.code).toBe('invalid_api_key');
      expect(badKey.message).not.toContain('not-a-valid-key-secret');
    }

    expect(parseGlobalSettings(undefined)).toEqual({
      ok: true,
      settings: EMPTY_GLOBAL_SETTINGS,
      configured: false,
    });

    // Scarta eventuali campi segreti residui nelle impostazioni lette
    const stripped = parseGlobalSettings({
      baseUrl: 'https://streamforge.example.com/',
      keyId: KEY_ID_1,
      allowInsecureLan: false,
      apiKey: SYNTHETIC_KEY_1,
      secret: SYNTHETIC_KEY_1,
    });
    expect(stripped.ok).toBe(true);
    if (stripped.ok) {
      expect(stripped.configured).toBe(true);
      expect(stripped.settings).toEqual({
        baseUrl: 'https://streamforge.example.com',
        keyId: KEY_ID_1,
        allowInsecureLan: false,
      });
      expect(JSON.stringify(stripped.settings)).not.toContain(SYNTHETIC_KEY_1);
    }

    // Nessun fallback HTTP non sicuro per host remoti o LAN senza opt-in
    const remoteHttp = parseGlobalSettings({ baseUrl: 'http://streamforge.example.com', keyId: KEY_ID_1 });
    expect(remoteHttp.ok).toBe(false);
    if (!remoteHttp.ok) expect(remoteHttp.code).toBe('transport_error');

    const lanNoOptIn = parseGlobalSettings({ baseUrl: 'http://192.168.1.50:3990', keyId: KEY_ID_1, allowInsecureLan: false });
    expect(lanNoOptIn.ok).toBe(false);
    if (!lanNoOptIn.ok) expect(lanNoOptIn.code).toBe('transport_error');

    const badKeyId = parseGlobalSettings({ baseUrl: 'https://streamforge.example.com', keyId: 'invalid-ulid' });
    expect(badKeyId.ok).toBe(false);
    if (!badKeyId.ok) expect(badKeyId.code).toBe('invalid_key_id');
  });

  it('esegue bootstrap senza configurazione senza aprire socket e riporta opzioni offline', async () => {
    let socketsOpened = 0;
    const settingsAdapter = makeSettingsAdapter(undefined);
    const uiAdapter = makeUiAdapter();
    const runtime = new PluginRuntime({
      settingsAdapter,
      uiAdapter,
      credentialStore: makeFakeStore(),
      socketFactory: () => {
        socketsOpened++;
        return new MockWsSocket();
      },
    });

    await runtime.bootstrap();
    expect(socketsOpened).toBe(0);
    expect(runtime.state.getSnapshot().connectionStatus).toBe('disconnected');

    await runtime.handlePiMessage({ type: 'getOptions' });
    expect(uiAdapter.sent[0]).toEqual({
      type: 'options',
      connected: false,
      obsConnected: false,
      currentScene: null,
      scenes: [],
      actions: [],
    });

    await runtime.handlePiMessage({ type: 'getConnectionStatus' });
    expect(uiAdapter.sent[1]).toMatchObject({
      type: 'connectionStatus',
      configured: false,
      connectionStatus: 'disconnected',
      keyId: null,
    });

    runtime.shutdown();
  });

  it('esegue bootstrap con configurazione valida e previene connessioni duplicate su bootstrap concorrenti', async () => {
    let socketsCreated = 0;
    const settingsAdapter = makeSettingsAdapter({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      allowInsecureLan: false,
    });
    const uiAdapter = makeUiAdapter();
    const runtime = new PluginRuntime({
      settingsAdapter,
      uiAdapter,
      credentialStore: makeFakeStore({ [KEY_ID_1]: SYNTHETIC_KEY_1 }),
      httpTransport: makeOkHttpTransport(),
      socketFactory: () => {
        socketsCreated++;
        const s = new MockWsSocket();
        queueMicrotask(() => {
          s.emit('open');
          s.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: 'Deck',
            scopes: ['status:read', 'obs:read', 'actions:read', 'events:read'],
            version: '0.4.0',
          })), false);
        });
        return s;
      },
    });

    await Promise.all([runtime.bootstrap(), runtime.bootstrap(), runtime.bootstrap()]);
    expect(socketsCreated).toBe(1);
    expect(runtime.state.getSnapshot().connectionStatus).toBe('connected');

    await runtime.handlePiMessage({ type: 'getOptions' });
    const opts = uiAdapter.sent.find((m) => m.type === 'options');
    expect(opts).toEqual({
      type: 'options',
      connected: true,
      obsConnected: true,
      currentScene: 'Main',
      scenes: [{ name: 'Main', index: 0 }, { name: 'BRB', index: 1 }],
      actions: [{ id: 'act-1', name: 'Clip', group: 'Core', enabled: true }],
    });

    runtime.shutdown();
  });

  it('salva e rimuove credenziali tramite CredentialStore senza esporre segreti in GlobalSettings, log o risposte PI', async () => {
    const store = makeFakeStore();
    const settingsAdapter = makeSettingsAdapter(undefined);
    const uiAdapter = makeUiAdapter();
    let socketsCreated = 0;

    const runtime = new PluginRuntime({
      settingsAdapter,
      uiAdapter,
      credentialStore: store,
      httpTransport: makeOkHttpTransport(),
      socketFactory: () => {
        socketsCreated++;
        const s = new MockWsSocket();
        queueMicrotask(() => {
          s.emit('open');
          s.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: 'Deck',
            scopes: ['status:read', 'obs:read'],
            version: '0.4.0',
          })), false);
        });
        return s;
      },
    });

    await runtime.bootstrap();
    await runtime.handlePiMessage({
      type: 'saveConfig',
      baseUrl: 'https://streamforge.example.com/',
      allowInsecureLan: false,
      apiKey: SYNTHETIC_KEY_1,
    });

    expect(await store.get(KEY_ID_1)).toBe(SYNTHETIC_KEY_1);
    expect(settingsAdapter.savedHistory).toEqual([
      { baseUrl: 'https://streamforge.example.com', keyId: KEY_ID_1, allowInsecureLan: false },
    ]);
    expect(socketsCreated).toBe(1);
    expect(runtime.state.getSnapshot().connectionStatus).toBe('connected');

    // Nessun segreto in GlobalSettings, risposte PI o ispezione dell'oggetto runtime
    expect(JSON.stringify(settingsAdapter.savedHistory)).not.toContain(SYNTHETIC_KEY_1);
    expect(JSON.stringify(uiAdapter.sent)).not.toContain(SYNTHETIC_KEY_1);
    expect(inspect(runtime, { depth: 5 })).not.toContain(SYNTHETIC_KEY_1);

    // Verifica risposta operationResult e connectionStatus sanitizzato
    expect(uiAdapter.sent[0]).toEqual({
      type: 'operationResult',
      op: 'saveConfig',
      ok: true,
      keyId: KEY_ID_1,
      configured: true,
    });

    // Rimozione credenziali via PI -> delete dal vault, keyId: null in GlobalSettings, disconnected
    await runtime.handlePiMessage({ type: 'clearCredentials' });
    expect(await store.has(KEY_ID_1)).toBe(false);
    expect(settingsAdapter.savedHistory[1]).toEqual({
      baseUrl: 'https://streamforge.example.com',
      keyId: null,
      allowInsecureLan: false,
    });
    expect(runtime.state.getSnapshot().connectionStatus).toBe('disconnected');

    runtime.shutdown();
  });

  it('rifiuta saveConfig senza fallback in chiaro quando il vault nativo non è disponibile o è bloccato', async () => {
    const lockedStore = makeFakeStore({}, new CredentialStoreError('vault_locked', 'macOS Keychain bloccato'));
    const settingsAdapter = makeSettingsAdapter(undefined);
    const uiAdapter = makeUiAdapter();
    let socketsOpened = 0;

    const runtime = new PluginRuntime({
      settingsAdapter,
      uiAdapter,
      credentialStore: lockedStore,
      socketFactory: () => {
        socketsOpened++;
        return new MockWsSocket();
      },
    });

    await runtime.bootstrap();
    await runtime.handlePiMessage({
      type: 'saveConfig',
      baseUrl: 'https://streamforge.example.com',
      allowInsecureLan: false,
      apiKey: SYNTHETIC_KEY_1,
    });

    expect(settingsAdapter.savedHistory).toEqual([]);
    expect(socketsOpened).toBe(0);
    expect(uiAdapter.sent[0]).toEqual({
      type: 'operationResult',
      op: 'saveConfig',
      ok: false,
      code: 'vault_locked',
      message: 'macOS Keychain bloccato',
    });
    expect(JSON.stringify(uiAdapter.sent)).not.toContain(SYNTHETIC_KEY_1);

    runtime.shutdown();
  });

  it('gestisce aggiornamenti GlobalSettings (no-op se identici, reconfigure se cambiati) e input PI malformati', async () => {
    const store = makeFakeStore({
      [KEY_ID_1]: SYNTHETIC_KEY_1,
      [KEY_ID_2]: SYNTHETIC_KEY_2,
    });
    const settingsAdapter = makeSettingsAdapter({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      allowInsecureLan: false,
    });
    const uiAdapter = makeUiAdapter();
    let socketsCreated = 0;

    const runtime = new PluginRuntime({
      settingsAdapter,
      uiAdapter,
      credentialStore: store,
      httpTransport: makeOkHttpTransport(),
      socketFactory: () => {
        socketsCreated++;
        const s = new MockWsSocket();
        queueMicrotask(() => {
          s.emit('open');
          s.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: `Deck-${socketsCreated}`,
            scopes: ['status:read'],
            version: '0.4.0',
          })), false);
        });
        return s;
      },
    });

    await runtime.bootstrap();
    expect(socketsCreated).toBe(1);

    // Aggiornamento identico -> no-op (nessun reconnect duplicato)
    await runtime.handleGlobalSettingsUpdate({
      baseUrl: 'https://streamforge.example.com/',
      keyId: KEY_ID_1,
      allowInsecureLan: false,
    });
    expect(socketsCreated).toBe(1);

    // Aggiornamento con nuova chiave -> reconfigure
    settingsAdapter.emitUpdate({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_2,
      allowInsecureLan: false,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(socketsCreated).toBe(2);
    expect(runtime.state.getSnapshot().keyId).toBe(KEY_ID_2);

    // Messaggio PI malformato con campo extra non autorizzato
    await runtime.handlePiMessage({
      type: 'saveConfig',
      baseUrl: 'https://streamforge.example.com',
      unexpectedField: SYNTHETIC_KEY_1,
    });
    expect(uiAdapter.sent[0]).toMatchObject({
      type: 'operationResult',
      op: 'saveConfig',
      ok: false,
      code: 'invalid_message',
    });
    expect(JSON.stringify(uiAdapter.sent)).not.toContain(SYNTHETIC_KEY_1);

    // Messaggio PI con tipo sconosciuto
    await runtime.handlePiMessage({ type: 'runShellCommand' });
    expect(uiAdapter.sent[1]).toMatchObject({
      type: 'operationResult',
      op: 'unknown',
      ok: false,
      code: 'unknown_message',
    });

    // Shutdown ripetuto e cleanup completo di listener e ConnectionManager
    expect(settingsAdapter.listenerCount()).toBe(1);
    runtime.shutdown();
    runtime.shutdown();
    expect(runtime.isDisposed).toBe(true);
    expect(runtime.connectionManager.isDisposed).toBe(true);
    expect(settingsAdapter.listenerCount()).toBe(0);

    const postShutdown = await runtime.saveConfig({
      baseUrl: 'https://streamforge.example.com',
      allowInsecureLan: false,
    });
    expect(postShutdown).toMatchObject({ ok: false, code: 'disposed' });
    await runtime.bootstrap();
    expect(socketsCreated).toBe(2);
  });

  it('serializza operazioni concorrenti (echo GlobalSettings, doppio saveConfig, save+clear, bootstrap+save, shutdown in coda)', async () => {
    function createDeferred<T>() {
      let resolve!: (val: T | PromiseLike<T>) => void;
      let reject!: (err?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    // 1. Echo onDidReceiveGlobalSettings dentro setGlobalSettings durante saveConfig -> esattamente 1 riconfigurazione/socket
    {
      const store = makeFakeStore();
      const listeners = new Set<(raw: unknown) => void>();
      let saved: PluginGlobalSettings | undefined;
      let socketsCreated = 0;

      const settingsAdapter: GlobalSettingsAdapter = {
        async getGlobalSettings() {
          return saved;
        },
        async setGlobalSettings(next) {
          saved = next;
          // Simula l'app Stream Deck che emette immediatamente echo di onDidReceiveGlobalSettings
          for (const fn of [...listeners]) fn(next);
        },
        onDidReceiveGlobalSettings(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };

      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          socketsCreated++;
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'EchoDeck', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      await runtime.bootstrap();
      const res = await runtime.saveConfig({
        baseUrl: 'https://streamforge.example.com',
        allowInsecureLan: false,
        apiKey: SYNTHETIC_KEY_1,
      });
      expect(res).toEqual({ ok: true, keyId: KEY_ID_1, configured: true });
      // Svuota eventuali microtask dell'echo accodato su opQueue
      await runtime.handleGlobalSettingsUpdate(saved);
      expect(socketsCreated).toBe(1);
      expect(runtime.state.getSnapshot().connectionStatus).toBe('connected');
      runtime.shutdown();
    }

    // 2. Due saveConfig concorrenti (primo lento su credentialStore.set) -> prevale il secondo in ordine deterministico
    {
      const slowSetGate = createDeferred<void>();
      const setStartedGate = createDeferred<void>();
      const vault = new Map<string, string>();
      const store: CredentialStore = {
        backend: 'macos-keychain',
        async set(id, secret) {
          if (id === KEY_ID_1) {
            setStartedGate.resolve();
            await slowSetGate.promise;
          }
          vault.set(id, secret);
        },
        async get(id) {
          return vault.get(id) ?? null;
        },
        async delete(id) {
          return vault.delete(id);
        },
        async has(id) {
          return vault.has(id);
        },
      };

      const settingsAdapter = makeSettingsAdapter(undefined);
      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      await runtime.bootstrap();
      const pFirst = runtime.saveConfig({ baseUrl: 'https://first.example.com', allowInsecureLan: false, apiKey: SYNTHETIC_KEY_1 });
      await setStartedGate.promise;
      const pSecond = runtime.saveConfig({ baseUrl: 'https://second.example.com', allowInsecureLan: false, apiKey: SYNTHETIC_KEY_2 });

      slowSetGate.resolve();
      const [r1, r2] = await Promise.all([pFirst, pSecond]);
      expect(r1).toEqual({ ok: true, keyId: KEY_ID_1, configured: true });
      expect(r2).toEqual({ ok: true, keyId: KEY_ID_2, configured: true });
      expect(runtime.settings).toEqual({ baseUrl: 'https://second.example.com', keyId: KEY_ID_2, allowInsecureLan: false });
      expect(await store.has(KEY_ID_1)).toBe(false);
      expect(await store.get(KEY_ID_2)).toBe(SYNTHETIC_KEY_2);
      runtime.shutdown();
    }

    // 3. saveConfig concorrente con clearCredentials -> clearCredentials esegue dopo saveConfig, nessuna chiave riattivata
    {
      const slowSetGate = createDeferred<void>();
      const setStartedGate = createDeferred<void>();
      const vault = new Map<string, string>();
      let socketsCreated = 0;

      const store: CredentialStore = {
        backend: 'macos-keychain',
        async set(id, secret) {
          setStartedGate.resolve();
          await slowSetGate.promise;
          vault.set(id, secret);
        },
        async get(id) {
          return vault.get(id) ?? null;
        },
        async delete(id) {
          return vault.delete(id);
        },
        async has(id) {
          return vault.has(id);
        },
      };

      const settingsAdapter = makeSettingsAdapter(undefined);
      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          socketsCreated++;
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      await runtime.bootstrap();
      const pSave = runtime.saveConfig({ baseUrl: 'https://streamforge.example.com', allowInsecureLan: false, apiKey: SYNTHETIC_KEY_1 });
      await setStartedGate.promise;
      const pClear = runtime.clearCredentials();
      slowSetGate.resolve();
      const [saveRes, clearRes] = await Promise.all([pSave, pClear]);

      expect(saveRes).toEqual({ ok: true, keyId: KEY_ID_1, configured: true });
      expect(clearRes).toEqual({ ok: true, keyId: null, configured: false });
      expect(await store.has(KEY_ID_1)).toBe(false);
      expect(runtime.settings.keyId).toBeNull();
      expect(runtime.state.getSnapshot().connectionStatus).toBe('disconnected');
      expect(socketsCreated).toBe(1);
      runtime.shutdown();
    }

    // 4. bootstrap() concorrente con saveConfig() -> saveConfig prevale e stato finale coerente
    {
      const getSettingsGate = createDeferred<unknown>();
      const getStartedGate = createDeferred<void>();
      const store = makeFakeStore({ [KEY_ID_1]: SYNTHETIC_KEY_1 });
      const settingsAdapter: GlobalSettingsAdapter = {
        async getGlobalSettings() {
          getStartedGate.resolve();
          return getSettingsGate.promise;
        },
        async setGlobalSettings() {
          return;
        },
      };

      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      const pBoot = runtime.bootstrap();
      await getStartedGate.promise;
      const pSave = runtime.saveConfig({ baseUrl: 'https://new.example.com', allowInsecureLan: false, apiKey: SYNTHETIC_KEY_2 });

      getSettingsGate.resolve({ baseUrl: 'https://old.example.com', keyId: KEY_ID_1, allowInsecureLan: false });
      await Promise.all([pBoot, pSave]);

      expect(runtime.settings).toEqual({ baseUrl: 'https://new.example.com', keyId: KEY_ID_2, allowInsecureLan: false });
      expect(runtime.state.getSnapshot().keyId).toBe(KEY_ID_2);
      runtime.shutdown();
    }

    // 11. shutdown() durante un'operazione saveConfig() in coda -> nessuna riconnessione o socket dopo shutdown
    {
      const slowSetGate = createDeferred<void>();
      const setStartedGate = createDeferred<void>();
      const vault = new Map<string, string>();
      let socketsAfterShutdown = 0;

      const store: CredentialStore = {
        backend: 'macos-keychain',
        async set(id, secret) {
          setStartedGate.resolve();
          await slowSetGate.promise;
          vault.set(id, secret);
        },
        async get(id) {
          return vault.get(id) ?? null;
        },
        async delete(id) {
          return vault.delete(id);
        },
        async has(id) {
          return vault.has(id);
        },
      };

      const runtime = new PluginRuntime({
        settingsAdapter: makeSettingsAdapter(undefined),
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        socketFactory: () => {
          socketsAfterShutdown++;
          return new MockWsSocket();
        },
      });

      await runtime.bootstrap();
      const pSave = runtime.saveConfig({ baseUrl: 'https://streamforge.example.com', allowInsecureLan: false, apiKey: SYNTHETIC_KEY_1 });
      await setStartedGate.promise;
      const pQueuedSave = runtime.saveConfig({ baseUrl: 'https://queued.example.com', allowInsecureLan: false, apiKey: SYNTHETIC_KEY_2 });
      runtime.shutdown();
      slowSetGate.resolve();

      const [res1, res2] = await Promise.all([pSave, pQueuedSave]);
      expect(res1).toMatchObject({ ok: false, code: 'disposed' });
      expect(res2).toMatchObject({ ok: false, code: 'disposed' });
      // La prima credenziale parziale deve essere stata ripulita in sicurezza dopo lo shutdown
      expect(await store.has(KEY_ID_1)).toBe(false);
      expect(await store.has(KEY_ID_2)).toBe(false);
      expect(socketsAfterShutdown).toBe(0);
    }
  });

  it('gestisce atomicità, rollback su errore setGlobalSettings, rotazione chiavi, update senza apiKey e PI chiuso', async () => {
    // 5. setGlobalSettings() fallisce dopo credentialStore.set(KEY_ID_2) -> rollback KEY_ID_2, KEY_ID_1 conservata, nessuna attivazione
    {
      const store = makeFakeStore({ [KEY_ID_1]: SYNTHETIC_KEY_1 });
      let failPersist = false;
      const initialSettings: PluginGlobalSettings = {
        baseUrl: 'https://initial.example.com',
        keyId: KEY_ID_1,
        allowInsecureLan: false,
      };
      const settingsAdapter: GlobalSettingsAdapter = {
        async getGlobalSettings() {
          return initialSettings;
        },
        async setGlobalSettings() {
          if (failPersist) throw new Error(`IPC failure with ${SYNTHETIC_KEY_2}`);
        },
      };
      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Initial', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      await runtime.bootstrap();
      expect(runtime.state.getSnapshot().connectionStatus).toBe('connected');

      failPersist = true;
      const res = await runtime.saveConfig({
        baseUrl: 'https://failed-new.example.com',
        allowInsecureLan: false,
        apiKey: SYNTHETIC_KEY_2,
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('settings_persist_failed');
        expect(res.message).not.toContain(SYNTHETIC_KEY_2);
      }
      // Rollback di KEY_ID_2 eseguito, KEY_ID_1 intatta e configurazione attiva invariata
      expect(await store.has(KEY_ID_2)).toBe(false);
      expect(await store.get(KEY_ID_1)).toBe(SYNTHETIC_KEY_1);
      expect(runtime.settings).toEqual(initialSettings);
      expect(runtime.state.getSnapshot().connectionStatus).toBe('connected');
      runtime.shutdown();
    }

    // 6. setGlobalSettings() fallisce durante clearCredentials() -> ConnectionManager disattivato in stato sicuro + errore strutturato
    {
      const store = makeFakeStore({ [KEY_ID_1]: SYNTHETIC_KEY_1 });
      const settingsAdapter: GlobalSettingsAdapter = {
        async getGlobalSettings() {
          return { baseUrl: 'https://initial.example.com', keyId: KEY_ID_1, allowInsecureLan: false };
        },
        async setGlobalSettings() {
          throw new Error('GlobalSettings write failed');
        },
      };
      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Initial', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      await runtime.bootstrap();
      const res = await runtime.clearCredentials();
      expect(res).toEqual({ ok: false, code: 'settings_persist_failed', message: 'GlobalSettings write failed' });
      expect(await store.has(KEY_ID_1)).toBe(false);
      expect(runtime.settings.keyId).toBeNull();
      expect(runtime.state.getSnapshot().connectionStatus).toBe('disconnected');
      expect(runtime.connectionManager.currentWsClient).toBeNull();
      runtime.shutdown();
    }

    // 7 & 8 & 9. Rotazione KEY_ID_1 -> KEY_ID_2 (ordine operazioni), fallimento cleanup vecchia chiave e saveConfig senza apiKey
    {
      const callOrder: string[] = [];
      const vault = new Map<string, string>([[KEY_ID_1, SYNTHETIC_KEY_1]]);
      let failDeleteOfKey1 = false;
      const store: CredentialStore = {
        backend: 'macos-keychain',
        async set(id, secret) {
          callOrder.push(`vault.set:${id}`);
          vault.set(id, secret);
        },
        async get(id) {
          return vault.get(id) ?? null;
        },
        async delete(id) {
          callOrder.push(`vault.delete:${id}`);
          if (id === KEY_ID_1 && failDeleteOfKey1) {
            throw new CredentialStoreError('io_error', 'Impossibile cancellare vecchia chiave');
          }
          return vault.delete(id);
        },
        async has(id) {
          return vault.has(id);
        },
      };

      let persisted: PluginGlobalSettings = { baseUrl: 'https://one.example.com', keyId: KEY_ID_1, allowInsecureLan: false };
      const settingsAdapter: GlobalSettingsAdapter = {
        async getGlobalSettings() {
          return persisted;
        },
        async setGlobalSettings(next) {
          callOrder.push(`settings.set:${next.keyId}`);
          persisted = next;
        },
      };

      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      await runtime.bootstrap();
      const rot1 = await runtime.saveConfig({
        baseUrl: 'https://two.example.com',
        allowInsecureLan: false,
        apiKey: SYNTHETIC_KEY_2,
      });
      expect(rot1).toEqual({ ok: true, keyId: KEY_ID_2, configured: true });
      // Ordine rigoroso: vault.set(KEY_ID_2) -> settings.set(KEY_ID_2) -> vault.delete(KEY_ID_1)
      expect(callOrder).toEqual([
        `vault.set:${KEY_ID_2}`,
        `settings.set:${KEY_ID_2}`,
        `vault.delete:${KEY_ID_1}`,
      ]);
      expect(await store.has(KEY_ID_1)).toBe(false);
      expect(await store.get(KEY_ID_2)).toBe(SYNTHETIC_KEY_2);

      // 9. saveConfig() senza apiKey mantiene KEY_ID_2 esistente e aggiorna baseUrl
      const noKeyUpdate = await runtime.saveConfig({
        baseUrl: 'https://updated-host.example.com',
        allowInsecureLan: false,
      });
      expect(noKeyUpdate).toEqual({ ok: true, keyId: KEY_ID_2, configured: true });
      expect(runtime.settings.baseUrl).toBe('https://updated-host.example.com');
      expect(await store.get(KEY_ID_2)).toBe(SYNTHETIC_KEY_2);

      // 8. Rotazione KEY_ID_2 -> KEY_ID_1 con delete di KEY_ID_2 che fallisce: la nuova configurazione resta attiva e funzionante
      const storeFailDelete: CredentialStore = {
        ...store,
        async delete(id) {
          if (id === KEY_ID_2) {
            throw new CredentialStoreError('io_error', 'cleanup old failed');
          }
          return vault.delete(id);
        },
      };
      const rtFailDelete = new PluginRuntime({
        settingsAdapter,
        uiAdapter: makeUiAdapter(),
        credentialStore: storeFailDelete,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });
      await rtFailDelete.bootstrap();
      const rotBack = await rtFailDelete.saveConfig({
        baseUrl: 'https://final.example.com',
        allowInsecureLan: false,
        apiKey: SYNTHETIC_KEY_1,
      });
      expect(rotBack).toEqual({ ok: true, keyId: KEY_ID_1, configured: true });
      expect(rtFailDelete.state.getSnapshot().connectionStatus).toBe('connected');
      expect(await storeFailDelete.get(KEY_ID_1)).toBe(SYNTHETIC_KEY_1);

      failDeleteOfKey1 = false;
      runtime.shutdown();
      rtFailDelete.shutdown();
    }

    // 10. sendToPropertyInspector() rigetta sia su successo che su errore -> nessuna unhandled rejection e nessun mascheramento
    {
      const store = makeFakeStore();
      const settingsAdapter = makeSettingsAdapter(undefined);
      const throwingUi: PiUiAdapter = {
        async sendToPropertyInspector() {
          throw new Error(`UI closed while handling ${SYNTHETIC_KEY_1}`);
        },
      };

      const runtime = new PluginRuntime({
        settingsAdapter,
        uiAdapter: throwingUi,
        credentialStore: store,
        httpTransport: makeOkHttpTransport(),
        socketFactory: () => {
          const s = new MockWsSocket();
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          });
          return s;
        },
      });

      await runtime.bootstrap();
      // Percorso successo saveConfig con UI che rigetta -> non lancia e salva regolarmente
      await expect(
        runtime.handlePiMessage({
          type: 'saveConfig',
          baseUrl: 'https://streamforge.example.com',
          allowInsecureLan: false,
          apiKey: SYNTHETIC_KEY_1,
        }),
      ).resolves.toBeUndefined();
      expect(await store.get(KEY_ID_1)).toBe(SYNTHETIC_KEY_1);
      expect(runtime.state.getSnapshot().connectionStatus).toBe('connected');

      // Percorso errore (input invalido + errore interno nel hook) con UI che rigetta -> nessuna unhandled rejection
      await expect(runtime.handlePiMessage({ type: 'invalidPiOp' })).resolves.toBeUndefined();
      runtime.shutdown();
    }
  });
});
