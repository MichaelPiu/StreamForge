import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { build as esbuild } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ExternalApiError } from '../src/api-client.ts';
import { ConnectionManager } from '../src/connection-manager.ts';
import {
  CREDENTIAL_SERVICE_NAME,
  createCredentialStore,
  type CommandResult,
  type CommandRunner,
  type CredentialStore,
} from '../src/credentials/index.ts';
import { ExternalWsClient } from '../src/ws-client.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from '../../server/test/helpers.ts';

interface MockObsWithEvents {
  port: number;
  requests: { requestType: string; requestData: Record<string, unknown> }[];
  currentScene: string;
  streaming: boolean;
  recording: boolean;
  muted: Record<string, boolean>;
  close(): Promise<void>;
}

/** Server obs-websocket 5.x locale con emissione eventi reali `op: 5` (nessun OBS fisico). */
async function startMockObsWithEvents(): Promise<MockObsWithEvents> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const port = (wss.address() as AddressInfo).port;
  const sockets = new Set<WebSocket>();

  const broadcastObsEvent = (eventType: string, eventData: Record<string, unknown>) => {
    const frame = JSON.stringify({ op: 5, d: { eventType, eventData } });
    for (const c of sockets) {
      if (c.readyState === 1) c.send(frame);
    }
  };

  const state: MockObsWithEvents = {
    port,
    requests: [],
    currentScene: 'Live',
    streaming: false,
    recording: false,
    muted: { Mic: false },
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };

  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1 } }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { op: number; d: Record<string, unknown> };
      if (m.op === 1) {
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (m.op === 6) {
        const requestType = String(m.d.requestType ?? '');
        const requestId = String(m.d.requestId ?? '');
        const requestData = (m.d.requestData ?? {}) as Record<string, unknown>;
        state.requests.push({ requestType, requestData });
        let responseData: Record<string, unknown> = {};
        let pendingEvent: [string, Record<string, unknown>] | null = null;

        switch (requestType) {
          case 'GetCurrentProgramScene':
            responseData = { currentProgramSceneName: state.currentScene };
            break;
          case 'GetSceneList':
            responseData = {
              currentProgramSceneName: state.currentScene,
              scenes: [
                { sceneName: 'Live', sceneIndex: 0 },
                { sceneName: 'BRB', sceneIndex: 1 },
              ],
            };
            break;
          case 'GetStreamStatus':
            responseData = { outputActive: state.streaming };
            break;
          case 'GetRecordStatus':
            responseData = { outputActive: state.recording, outputPaused: false };
            break;
          case 'GetReplayBufferStatus':
            responseData = { outputActive: false };
            break;
          case 'SetCurrentProgramScene':
            state.currentScene = String(requestData.sceneName ?? state.currentScene);
            pendingEvent = ['CurrentProgramSceneChanged', { sceneName: state.currentScene }];
            break;
          case 'SetInputMute':
            state.muted[String(requestData.inputName)] = requestData.inputMuted === true;
            break;
          case 'ToggleInputMute': {
            const name = String(requestData.inputName);
            state.muted[name] = !state.muted[name];
            responseData = { inputMuted: state.muted[name] };
            break;
          }
          case 'StartStream':
            state.streaming = true;
            pendingEvent = ['StreamStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }];
            break;
          case 'StopStream':
            state.streaming = false;
            pendingEvent = ['StreamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' }];
            break;
          case 'ToggleStream':
            state.streaming = !state.streaming;
            responseData = { outputActive: state.streaming };
            pendingEvent = [
              'StreamStateChanged',
              { outputActive: state.streaming, outputState: state.streaming ? 'OBS_WEBSOCKET_OUTPUT_STARTED' : 'OBS_WEBSOCKET_OUTPUT_STOPPED' },
            ];
            break;
          case 'StartRecord':
            state.recording = true;
            pendingEvent = ['RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', outputPath: '/tmp/rec.mkv' }];
            break;
          case 'StopRecord':
            state.recording = false;
            pendingEvent = ['RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath: '/tmp/rec.mkv' }];
            break;
          case 'ToggleRecord':
            state.recording = !state.recording;
            responseData = { outputActive: state.recording };
            pendingEvent = [
              'RecordStateChanged',
              { outputActive: state.recording, outputState: state.recording ? 'OBS_WEBSOCKET_OUTPUT_STARTED' : 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath: '/tmp/rec.mkv' },
            ];
            break;
          case 'SaveReplayBuffer':
            break;
          default:
            ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result: false, code: 204, comment: 'Unknown request' } } }));
            return;
        }
        ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result: true, code: 100 }, responseData } }));
        if (pendingEvent) {
          const [evType, evData] = pendingEvent;
          queueMicrotask(() => broadcastObsEvent(evType, evData));
        }
      }
    });
  });

  return state;
}

/**
 * Crea un `CredentialStore` reale (`MacOsCredentialStore`) appoggiato su un `CommandRunner`
 * in memoria che implementa il protocollo `/usr/bin/security` senza toccare il Keychain OS.
 */
function createMemoryBackedCredentialStore(): { store: CredentialStore; argHistory: string[][] } {
  const vault = new Map<string, string>();
  const argHistory: string[][] = [];

  const runner: CommandRunner = {
    async exec(_file, args, options): Promise<CommandResult> {
      argHistory.push([...args]);
      if (args[0] === '-i' && options?.stdin) {
        const m = /^add-generic-password -U -s (\S+) -a (\S+) -w (sfhex:[0-9a-f]+)\n$/.exec(options.stdin);
        if (!m) {
          return { code: 1, stdout: '', stderr: 'invalid syntax', timedOut: false };
        }
        if (m[1] !== CREDENTIAL_SERVICE_NAME) {
          return { code: 1, stdout: '', stderr: 'unexpected service', timedOut: false };
        }
        vault.set(m[2]!, m[3]!);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }

      const accountIdx = args.indexOf('-a');
      const account = accountIdx >= 0 ? args[accountIdx + 1] : undefined;
      if (args[0] === 'find-generic-password' && account) {
        const stored = vault.get(account);
        if (!stored) {
          return { code: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.', timedOut: false };
        }
        const withSecret = args.includes('-w');
        return { code: 0, stdout: withSecret ? `${stored}\n` : '', stderr: '', timedOut: false };
      }

      if (args[0] === 'delete-generic-password' && account) {
        if (!vault.has(account)) {
          return { code: 44, stdout: '', stderr: 'not found', timedOut: false };
        }
        vault.delete(account);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }

      return { code: 1, stdout: '', stderr: 'unsupported command', timedOut: false };
    },
  };

  return {
    store: createCredentialStore({ platform: 'darwin', runner }),
    argHistory,
  };
}

describe('StreamDeck Plugin — Integrazione end-to-end contro StreamForge e OBS simulato', () => {
  let dir: string;
  let srv: TestServer;
  let sess: Session;
  let mockObs: MockObsWithEvents;

  beforeAll(async () => {
    dir = tempDir();
    srv = await startServer({ dataDir: dir });
    sess = await login(srv.base);
    mockObs = await startMockObsWithEvents();

    const cfgRes = await call(srv.base, sess, 'PUT', '/api/v1/integrations/obs', {
      host: '127.0.0.1',
      port: mockObs.port,
      enabled: true,
    });
    expect(cfgRes.status).toBe(200);
    await waitUntil(() => srv.sf.ctx.integrations.status('obs') === 'connected', 5000);
  });

  afterAll(async () => {
    await mockObs.close();
    await srv.close();
    cleanup(dir);
  });

  it('Scenario A: flusso completo OBS (chiave reale, CredentialStore, snapshot REST, comandi e eventi reali in StreamDeckState)', async () => {
    const created = await call<{ id: string; key: string }>(srv.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'E2E OBS Full',
      scopes: ['status:read', 'obs:read', 'obs:control', 'events:read', 'actions:read'],
    });
    expect(created.status).toBe(201);
    const { id: keyId, key: fullKey } = created.body;

    const { store, argHistory } = createMemoryBackedCredentialStore();
    await store.set(keyId, fullKey);
    // Il segreto non deve mai apparire negli argomenti CLI del processo CredentialStore
    expect(JSON.stringify(argHistory)).not.toContain(fullKey);

    const manager = new ConnectionManager({
      baseUrl: srv.base,
      keyId,
      credentialStore: store,
      sessionId: 'e2e-scenario-a',
    });

    try {
      await manager.start();
      const initialSnap = manager.state.getSnapshot();
      expect(initialSnap.connectionStatus).toBe('connected');
      expect(initialSnap.isSyncing).toBe(false);
      expect(initialSnap.lastSnapshotAtMs).not.toBeNull();
      expect(initialSnap.serverStatus?.version).toBeTruthy();
      expect(initialSnap.obsStatus?.connected).toBe(true);
      expect(initialSnap.obsStatus?.currentScene).toBe('Live');
      expect(initialSnap.obsScenes?.scenes.map((s) => s.name)).toEqual(['Live', 'BRB']);

      const api = manager.currentApiClient!;
      await api.selectObsScene('BRB');
      await api.controlObsOutput('stream', 'start');
      await api.controlObsOutput('record', 'start');

      await waitUntil(() => {
        const s = manager.state.getSnapshot();
        return s.obsStatus?.currentScene === 'BRB'
          && s.obsScenes?.currentScene === 'BRB'
          && s.obsStatus?.streaming === true
          && s.obsStatus?.recording === true;
      }, 4000);

      await api.controlObsOutput('stream', 'stop');
      await api.controlObsOutput('record', 'stop');

      await waitUntil(() => {
        const s = manager.state.getSnapshot();
        return s.obsStatus?.streaming === false && s.obsStatus?.recording === false;
      }, 4000);

      const finalSnap = manager.state.getSnapshot();
      const eventTypes = finalSnap.recentEvents.map((e) => e.type);
      expect(eventTypes).toContain('scene_changed');
      expect(eventTypes).toContain('streaming');
      expect(eventTypes).toContain('recording');
      expect(JSON.stringify(finalSnap)).not.toContain(fullKey);
      expect(inspect(manager, { depth: 5 })).not.toContain(fullKey);
    } finally {
      manager.dispose();
    }
  });

  it('Scenario C: sessione duplicata (4409) ferma la prima istanza senza ping-pong e mantiene la seconda connessa', async () => {
    const created = await call<{ id: string; key: string }>(srv.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'E2E Duplicate Session',
      scopes: ['status:read', 'events:read'],
    });
    expect(created.status).toBe(201);
    const { id: keyId, key: fullKey } = created.body;

    const { store } = createMemoryBackedCredentialStore();
    await store.set(keyId, fullKey);

    const sharedSessionId = 'e2e-shared-session-4409';
    const mgr1 = new ConnectionManager({
      baseUrl: srv.base,
      keyId,
      credentialStore: store,
      sessionId: sharedSessionId,
      backoffDelaysMs: [50, 50],
    });
    const mgr2 = new ConnectionManager({
      baseUrl: srv.base,
      keyId,
      credentialStore: store,
      sessionId: sharedSessionId,
      backoffDelaysMs: [50, 50],
    });

    try {
      await mgr1.start();
      expect(mgr1.state.getSnapshot().connectionStatus).toBe('connected');

      await mgr2.start();
      await waitUntil(() => mgr1.state.getSnapshot().connectionStatus === 'disconnected', 3000);
      expect(mgr1.state.getSnapshot().lastError?.code).toBe('session_replaced');
      expect(mgr1.currentWsClient).toBeNull();

      // Verifica assenza di ping-pong di riconnessione su mgr1 per un intervallo > backoff
      await new Promise((r) => setTimeout(r, 250));
      expect(mgr1.state.getSnapshot().connectionStatus).toBe('disconnected');
      expect(mgr2.state.getSnapshot().connectionStatus).toBe('connected');
    } finally {
      mgr1.dispose();
      mgr2.dispose();
    }
  });

  it('Scenario D: scope parziali (solo status:read) popolano obsStatus da status.obs e rifiutano 403 serverCode=scope', async () => {
    const created = await call<{ id: string; key: string }>(srv.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'E2E Status Only',
      scopes: ['status:read'],
    });
    expect(created.status).toBe(201);
    const { id: keyId, key: fullKey } = created.body;

    const { store } = createMemoryBackedCredentialStore();
    await store.set(keyId, fullKey);

    const manager = new ConnectionManager({
      baseUrl: srv.base,
      keyId,
      credentialStore: store,
      sessionId: 'e2e-partial-scopes',
    });

    try {
      await manager.start();
      const snap = manager.state.getSnapshot();
      expect(snap.connectionStatus).toBe('connected');
      expect(snap.obsScenes).toBeNull();
      expect(snap.obsStatus?.connected).toBe(true);
      expect(snap.obsStatus?.currentScene).toBe(mockObs.currentScene);

      await expect(manager.currentApiClient!.getObsScenes()).rejects.toMatchObject({
        name: 'ExternalApiError',
        code: 'forbidden',
        statusCode: 403,
        serverCode: 'scope',
      } satisfies Partial<ExternalApiError>);

      await expect(manager.currentApiClient!.selectObsScene('Live')).rejects.toMatchObject({
        name: 'ExternalApiError',
        code: 'forbidden',
        statusCode: 403,
        serverCode: 'scope',
      } satisfies Partial<ExternalApiError>);

      expect(manager.state.getSnapshot().connectionStatus).toBe('connected');
    } finally {
      manager.dispose();
    }
  });

  it('Scenario E: revoca live (4401 -> unauthorized), zero-leak e rate limit reale (429)', async () => {
    const created = await call<{ id: string; key: string }>(srv.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'E2E Revoke Check',
      scopes: ['status:read', 'events:read'],
    });
    expect(created.status).toBe(201);
    const { id: keyId, key: fullKey } = created.body;

    const { store } = createMemoryBackedCredentialStore();
    await store.set(keyId, fullKey);

    const manager = new ConnectionManager({
      baseUrl: srv.base,
      keyId,
      credentialStore: store,
      sessionId: 'e2e-revoke-session',
      backoffDelaysMs: [50, 100],
    });

    try {
      await manager.start();
      expect(manager.state.getSnapshot().connectionStatus).toBe('connected');

      const del = await call(srv.base, sess, 'DELETE', `/api/v1/extapi/keys/${keyId}`);
      expect(del.status).toBe(200);

      await waitUntil(() => manager.state.getSnapshot().connectionStatus === 'unauthorized', 3000);
      await new Promise((r) => setTimeout(r, 150));
      expect(manager.state.getSnapshot().connectionStatus).toBe('unauthorized');
      expect(manager.currentWsClient).toBeNull();
      expect(JSON.stringify(manager.state.getSnapshot())).not.toContain(fullKey);
      expect(inspect(manager, { depth: 5 })).not.toContain(fullKey);
      expect(srv.logs.text).not.toContain(fullKey);
    } finally {
      manager.dispose();
    }

    // Rate limit reale su server isolato dopo 10 tentativi di autenticazione falliti (auth_rate_limited -> 429)
    const rlDir = tempDir();
    const rlSrv = await startServer({ dataDir: rlDir });
    try {
      const badKey = 'sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_syntheticInvalidSecretTokenForRateLimit012345';
      const { store: badStore } = createMemoryBackedCredentialStore();
      await badStore.set('01ARZ3NDEKTSV4RRFFQ69G5FAV', badKey);

      // 1. Handshake HTTP 401 con ConnectionManager reale -> unauthorized senza retry
      const authErrMgr = new ConnectionManager({
        baseUrl: rlSrv.base,
        keyId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        credentialStore: badStore,
        sessionId: 'e2e-401-session',
        backoffDelaysMs: [50, 50],
      });
      await authErrMgr.start();
      await new Promise((r) => setTimeout(r, 80));
      expect(authErrMgr.state.getSnapshot().connectionStatus).toBe('unauthorized');
      expect(authErrMgr.state.getSnapshot().lastError?.statusCode).toBe(401);
      expect(authErrMgr.currentWsClient).toBeNull();
      authErrMgr.dispose();

      // 2. Ulteriori 9 tentativi falliti -> 11° tentativo reale su /ws/ext riceve HTTP 429 rate_limited
      const probe = new ExternalWsClient({
        baseUrl: rlSrv.base,
        secretProvider: () => badStore.get('01ARZ3NDEKTSV4RRFFQ69G5FAV'),
      });
      for (let i = 0; i < 9; i++) {
        await expect(probe.connect()).rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 });
      }
      probe.dispose();

      const rlManager = new ConnectionManager({
        baseUrl: rlSrv.base,
        keyId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        credentialStore: badStore,
        sessionId: 'e2e-rl-session',
        backoffDelaysMs: [50, 50],
      });
      await rlManager.start();
      await new Promise((r) => setTimeout(r, 80));
      const rlSnap = rlManager.state.getSnapshot();
      expect(rlSnap.connectionStatus).toBe('rate_limited');
      expect(rlSnap.lastError?.code).toBe('rate_limited');
      expect(rlSnap.lastError?.statusCode).toBe(429);
      expect(rlSnap.lastError?.retryAfterMs).toBeGreaterThanOrEqual(30_000);
      expect(rlManager.currentWsClient).toBeNull();
      expect(JSON.stringify(rlSnap)).not.toContain(badKey);
      expect(inspect(rlManager, { depth: 5 })).not.toContain(badKey);
      rlManager.dispose();

      // 3. Handshake HTTP 403 con ConnectionManager -> stato 'error' senza retry
      const forbiddenSrv = http.createServer((_req, res) => {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'origin_not_allowed' }));
      });
      await new Promise<void>((r) => forbiddenSrv.listen(0, '127.0.0.1', r));
      const forbiddenPort = (forbiddenSrv.address() as AddressInfo).port;
      try {
        const forbiddenMgr = new ConnectionManager({
          baseUrl: `http://127.0.0.1:${forbiddenPort}`,
          keyId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          credentialStore: badStore,
          sessionId: 'e2e-403-session',
          backoffDelaysMs: [50, 50],
        });
        await forbiddenMgr.start();
        await new Promise((r) => setTimeout(r, 80));
        expect(forbiddenMgr.state.getSnapshot().connectionStatus).toBe('error');
        expect(forbiddenMgr.state.getSnapshot().lastError?.code).toBe('forbidden');
        expect(forbiddenMgr.state.getSnapshot().lastError?.statusCode).toBe(403);
        expect(forbiddenMgr.currentWsClient).toBeNull();
        forbiddenMgr.dispose();
      } finally {
        await new Promise<void>((r) => forbiddenSrv.close(() => r()));
      }
    } finally {
      await rlSrv.close();
      cleanup(rlDir);
    }
  });
});

describe('StreamDeck Plugin — Scenario B (restart server) e Scenario F (bundling esbuild Node 24)', () => {
  it('Scenario B: arresta il server (reconnecting) e si riconnette su stessa porta e dataDir con nuovo snapshot e sottoscrizione', async () => {
    const dir = tempDir();
    let srv: TestServer | null = await startServer({ dataDir: dir });
    const fixedPort = Number(new URL(srv.base).port);

    const sess = await login(srv.base);
    const created = await call<{ id: string; key: string }>(srv.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'E2E Restart Server',
      scopes: ['status:read', 'events:read', 'events:write'],
    });
    expect(created.status).toBe(201);
    const { id: keyId, key: fullKey } = created.body;

    const { store } = createMemoryBackedCredentialStore();
    await store.set(keyId, fullKey);

    const manager = new ConnectionManager({
      baseUrl: srv.base,
      keyId,
      credentialStore: store,
      sessionId: 'e2e-restart-session',
      backoffDelaysMs: [120, 150, 200],
      rng: () => 0.5, // deterministico (fattore 1.0 -> nessun jitter casuale)
    });

    try {
      await manager.start();
      const firstSnap = manager.state.getSnapshot();
      expect(firstSnap.connectionStatus).toBe('connected');
      const firstSnapshotAt = firstSnap.lastSnapshotAtMs!;
      expect(firstSnapshotAt).toBeGreaterThan(0);

      // Arresta il server -> chiusura 1001 shutdown -> ConnectionManager entra in reconnecting
      await srv.close();
      srv = null;
      await waitUntil(() => manager.state.getSnapshot().connectionStatus === 'reconnecting', 3000);

      // Riavvia il server sulla stessa porta e sullo stesso dataDir
      srv = await startServer({ dataDir: dir, port: fixedPort });

      await waitUntil(() => {
        const s = manager.state.getSnapshot();
        return s.connectionStatus === 'connected'
          && !s.isSyncing
          && s.lastSnapshotAtMs !== null
          && s.lastSnapshotAtMs > firstSnapshotAt;
      }, 5000);

      // Verifica nuova sottoscrizione funzionante dopo riconnessione
      await manager.currentApiClient!.publishEvent('after_restart', { restored: true });
      await waitUntil(
        () => manager.state.getSnapshot().recentEvents.some(
          (e) => (e.payload as { data?: { name?: string } })?.data?.name === 'after_restart',
        ),
        3000,
      );
    } finally {
      manager.dispose();
      if (srv) await srv.close();
      cleanup(dir);
    }
  });

  it('Scenario F: esbuild bundla l intero layer client (CredentialStore, transport, api/ws, state, ConnectionManager, ws@8.23.1) per Node 24 ESM', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const srcDir = resolve(here, '..', 'src');

    const result = await esbuild({
      stdin: {
        contents: `
          export { createCredentialStore } from './credentials/index.ts';
          export { validateTransportUrl, createPinnedLookup } from './transport.ts';
          export { ExternalApiClient, ExternalApiError } from './api-client.ts';
          export { ExternalWsClient, ExternalWsError } from './ws-client.ts';
          export { StreamDeckState } from './state.ts';
          export { ConnectionManager } from './connection-manager.ts';
        `,
        resolveDir: srcDir,
        sourcefile: 'virtual-client-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      logLevel: 'silent',
    });

    expect(result.errors).toEqual([]);
    expect(result.outputFiles).toHaveLength(1);
    const bundled = result.outputFiles![0]!.text;
    expect(bundled.length).toBeGreaterThan(10_000);
    expect(bundled).toContain('ConnectionManager');
    expect(bundled).toContain('StreamDeckState');
  });
});
