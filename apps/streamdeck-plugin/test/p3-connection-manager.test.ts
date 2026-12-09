import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConnectionManager, DEFAULT_BACKOFF_DELAYS_MS } from '../src/connection-manager.ts';
import type { CredentialStore } from '../src/credentials/types.ts';
import type { HttpTransportRequest, HttpTransportResponse } from '../src/api-client.ts';
import type { WsClientSocket } from '../src/ws-client.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from '../../server/test/helpers.ts';

const KEY_ID_1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const KEY_ID_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SYNTHETIC_KEY_1 = `sfk_${KEY_ID_1}_syntheticSecretTokenValue0123456789abcdef`;
const SYNTHETIC_KEY_2 = `sfk_${KEY_ID_2}_syntheticSecretTokenValueFedcba9876543210`;

class MockWsSocket extends EventEmitter implements WsClientSocket {
  readyState = 1; // OPEN
  sent: string[] = [];
  terminated = false;
  closed = false;

  constructor() {
    super();
    this.on('close', () => {
      this.closed = true;
      this.readyState = 3;
    });
  }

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
    this.terminated = true;
    this.readyState = 3;
    this.emit('close', 1006, Buffer.alloc(0));
  }
}

function makeFakeStore(initial: Record<string, string> = { [KEY_ID_1]: SYNTHETIC_KEY_1, [KEY_ID_2]: SYNTHETIC_KEY_2 }): CredentialStore {
  const map = new Map(Object.entries(initial));
  return {
    backend: 'macos-keychain',
    async set(id, secret) { map.set(id, secret); },
    async get(id) { return map.get(id) ?? null; },
    async delete(id) { return map.delete(id); },
    async has(id) { return map.has(id); },
  };
}

function makeOkHttpTransport(overrides: Partial<Record<string, () => Promise<HttpTransportResponse>>> = {}) {
  return async (req: HttpTransportRequest): Promise<HttpTransportResponse> => {
    const pathname = new URL(req.url).pathname;
    const custom = overrides[pathname];
    if (custom) return custom();
    if (pathname === '/api/ext/v1/status') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          version: '0.4.0',
          uptimeSec: 120,
          modules: { enabled: ['automation'] },
          integrations: [{ id: 'obs', status: 'connected' }],
          obs: { connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false },
        }),
      };
    }
    if (pathname === '/api/ext/v1/obs/status') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }),
      };
    }
    if (pathname === '/api/ext/v1/obs/scenes') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ currentScene: 'Intro', scenes: [{ name: 'Intro', index: 0 }, { name: 'Game', index: 1 }] }),
      };
    }
    if (pathname === '/api/ext/v1/actions') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify([{ id: 'act-1', name: 'Scena', group: 'OBS', enabled: true }]),
      };
    }
    return { status: 404, headers: {}, body: '{}' };
  };
}

describe('ConnectionManager — unit test (single-flight, backoff, errori, snapshot, lifecycle)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('applica single-flight su chiamate concorrenti a start() senza creare socket duplicati', async () => {
    let socketsCreated = 0;
    const sock = new MockWsSocket();

    const manager = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport(),
      socketFactory: () => {
        socketsCreated++;
        queueMicrotask(() => {
          sock.emit('open');
          sock.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: 'Deck',
            scopes: ['status:read', 'obs:read', 'events:read'],
            version: '0.4.0',
          })), false);
        });
        return sock;
      },
    });

    await Promise.all([manager.start(), manager.start(), manager.start()]);

    expect(socketsCreated).toBe(1);
    const snap = manager.state.getSnapshot();
    expect(snap.connectionStatus).toBe('connected');
    expect(snap.isSyncing).toBe(false);
    expect(snap.lastSnapshotAtMs).not.toBeNull();
    expect(snap.obsScenes?.currentScene).toBe('Intro');
    expect(inspect(manager, { depth: 4 })).not.toContain(SYNTHETIC_KEY_1);
    expect(JSON.stringify(snap)).not.toContain(SYNTHETIC_KEY_1);

    manager.dispose();
  });

  it('esegue backoff esponenziale 1..30s con jitter deterministico, nessun timer duplicato e reset dopo welcome', async () => {
    vi.useFakeTimers();
    let now = 10_000;
    const sockets: MockWsSocket[] = [];
    let shouldWelcome = false;

    const manager = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport(),
      rng: () => 0.5, // fattore 0.75 + 0.5*0.5 = 1.0 -> ritardo esatto = baseMs
      now: () => now,
      socketFactory: () => {
        const s = new MockWsSocket();
        sockets.push(s);
        queueMicrotask(() => {
          if (shouldWelcome) {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({
              type: 'welcome',
              name: 'Deck',
              scopes: ['status:read'],
              version: '0.4.0',
            })), false);
          } else {
            s.emit('close', 1006, Buffer.alloc(0));
          }
        });
        return s;
      },
    });

    await manager.start();

    // Verifica tutti gli step 1, 2, 4, 8, 15, 30, 30 secondi senza timer duplicati
    const expectedDelays = [...DEFAULT_BACKOFF_DELAYS_MS, 30_000];
    for (let i = 0; i < expectedDelays.length; i++) {
      const snap = manager.state.getSnapshot();
      expect(snap.connectionStatus).toBe('reconnecting');
      expect(snap.nextRetryAtMs).toBe(now + expectedDelays[i]!);
      expect(vi.getTimerCount()).toBe(1);

      now += expectedDelays[i]!;
      await vi.advanceTimersByTimeAsync(expectedDelays[i]!);
    }

    // Al prossimo tentativo il server risponde welcome -> attempt si azzera
    shouldWelcome = true;
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(manager.state.getSnapshot().connectionStatus).toBe('connected');
    expect(manager.state.getSnapshot().nextRetryAtMs).toBeNull();

    // Caduta 1001 post-welcome -> riparte da 1000 ms (attempt resettato)
    shouldWelcome = false;
    sockets[sockets.length - 1]!.emit('close', 1001, Buffer.from('shutdown'));
    expect(manager.state.getSnapshot().connectionStatus).toBe('reconnecting');
    expect(manager.state.getSnapshot().nextRetryAtMs).toBe(now + 1000);

    manager.dispose();
  });

  it('gestisce 401/4401, 4409, 429/4429 e transport_error secondo la matrice autorizzata', async () => {
    vi.useFakeTimers();
    let now = 50_000;

    // 1. 4401 post-welcome -> unauthorized, nessun retry
    let sock = new MockWsSocket();
    const mgr1 = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport(),
      now: () => now,
      socketFactory: () => {
        queueMicrotask(() => {
          sock.emit('open');
          sock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
        });
        return sock;
      },
    });
    await mgr1.start();
    sock.emit('close', 4401, Buffer.from('key_revoked'));
    await Promise.resolve();
    expect(mgr1.state.getSnapshot().connectionStatus).toBe('unauthorized');
    expect(vi.getTimerCount()).toBe(0);
    mgr1.dispose();

    // 2. 4409 -> disconnected, nessun retry
    sock = new MockWsSocket();
    const mgr2 = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport(),
      now: () => now,
      socketFactory: () => {
        queueMicrotask(() => {
          sock.emit('open');
          sock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
        });
        return sock;
      },
    });
    await mgr2.start();
    sock.emit('close', 4409, Buffer.from('session_replaced'));
    expect(mgr2.state.getSnapshot().connectionStatus).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
    mgr2.dispose();

    // 3. 4429 -> rate_limited (>= 30s) e ripresa dopo cooldown
    let connectCount = 0;
    const mgr3 = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport(),
      now: () => now,
      socketFactory: () => {
        connectCount++;
        const s = new MockWsSocket();
        queueMicrotask(() => {
          if (connectCount === 1) {
            s.emit('close', 4429, Buffer.from('rate_limited'));
          } else {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          }
        });
        return s;
      },
    });
    await mgr3.start();
    expect(mgr3.state.getSnapshot().connectionStatus).toBe('rate_limited');
    expect(mgr3.state.getSnapshot().nextRetryAtMs).toBe(now + 30_000);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mgr3.state.getSnapshot().connectionStatus).toBe('connected');
    mgr3.dispose();

    // 4. transport_error (http:// remoto non consentito) -> error senza retry e teardown client
    const mgr4 = new ConnectionManager({
      baseUrl: 'http://remote.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
    });
    await mgr4.start();
    expect(mgr4.state.getSnapshot().connectionStatus).toBe('error');
    expect(mgr4.currentWsClient).toBeNull();
    expect(mgr4.currentApiClient).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    mgr4.dispose();
    expect(mgr2.currentWsClient).toBeNull();
    expect(mgr2.currentApiClient).toBeNull();
  });

  it('accoda gli eventi live OBS reali durante lo snapshot REST, ignora duplicati nel replay e preserva i dati più recenti', async () => {
    let resolveObsStatus!: (res: HttpTransportResponse) => void;
    const sock = new MockWsSocket();

    const manager = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport({
        '/api/ext/v1/obs/status': () => new Promise<HttpTransportResponse>((resolve) => {
          resolveObsStatus = resolve;
        }),
      }),
      socketFactory: () => {
        queueMicrotask(() => {
          sock.emit('open');
          sock.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: 'Deck',
            scopes: ['status:read', 'obs:read', 'events:read'],
            version: '0.4.0',
          })), false);
        });
        return sock;
      },
    });

    const startPromise = manager.start();
    await waitUntil(() => manager.state.getSnapshot().isSyncing === true, 2000);

    // Payload OBS conformi al contratto reale di apps/server/src/integrations/obs/connector.ts
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'event',
      event: { id: 'obs-ev-1', platform: 'obs', type: 'scene_changed', data: { scene: 'LiveScene' } },
    })), false);
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'event',
      event: { id: 'obs-ev-2', platform: 'obs', type: 'streaming', data: { state: 'started' } },
    })), false);
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'event',
      event: { id: 'obs-ev-3', platform: 'obs', type: 'scene_changed', data: { scene: 'FinalScene' } },
    })), false);
    // Duplicato di obs-ev-1 fuori ordine durante il buffering -> non deve sovrascrivere 'FinalScene'
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'event',
      event: { id: 'obs-ev-1', platform: 'obs', type: 'scene_changed', data: { scene: 'LiveScene' } },
    })), false);

    // Lo snapshot REST arriva con i dati vecchi (scene 'OldScene', streaming: false)
    resolveObsStatus({
      status: 200,
      headers: {},
      body: JSON.stringify({
        connected: true,
        status: 'connected',
        currentScene: 'OldScene',
        streaming: false,
        recording: false,
        recordingPaused: false,
        replayBuffer: false,
      }),
    });

    await startPromise;

    const snap = manager.state.getSnapshot();
    expect(snap.isSyncing).toBe(false);
    expect(snap.obsStatus?.currentScene).toBe('FinalScene');
    expect(snap.obsStatus?.streaming).toBe(true);
    expect(snap.recentEvents).toHaveLength(3);

    manager.dispose();
  });

  it('distingue 403 di scope mancante (connesso degradato) da altri 403 non recuperabili e preserva dati su errori 500/503 parziali', async () => {
    // Caso 1: 403 serverCode='scope' su actions + 503 obs_unavailable su obs/scenes -> connessione resta 'connected' e serverStatus/obsStatus sono preservati
    const sock1 = new MockWsSocket();
    const seenErrors: string[] = [];
    const mgrScope = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport({
        '/api/ext/v1/actions': async () => ({
          status: 403,
          headers: {},
          body: JSON.stringify({ error: 'scope', message: 'Permesso mancante: actions:read' }),
        }),
        '/api/ext/v1/obs/scenes': async () => ({
          status: 503,
          headers: {},
          body: JSON.stringify({ error: 'obs_unavailable', message: 'OBS non collegato' }),
        }),
      }),
      socketFactory: () => {
        queueMicrotask(() => {
          sock1.emit('open');
          sock1.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: 'Deck',
            scopes: ['status:read', 'obs:read', 'actions:read'],
            version: '0.4.0',
          })), false);
        });
        return sock1;
      },
    });
    mgrScope.state.subscribe((s) => {
      if (s.lastError) seenErrors.push(s.lastError.code);
    });

    await mgrScope.start();
    const snap1 = mgrScope.state.getSnapshot();
    expect(snap1.connectionStatus).toBe('connected');
    expect(snap1.serverStatus?.version).toBe('0.4.0');
    expect(snap1.obsStatus?.connected).toBe(true);
    expect(seenErrors).toContain('obs_unavailable');
    expect(seenErrors).toContain('scope');
    mgrScope.dispose();

    // Caso 2: 403 non-scope (es. policy/origin) -> entra in 'error' e dispone i client
    const sock2 = new MockWsSocket();
    const mgrForbidden = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport({
        '/api/ext/v1/status': async () => ({
          status: 403,
          headers: {},
          body: JSON.stringify({ error: 'ip_blocked', message: 'Accesso vietato' }),
        }),
      }),
      socketFactory: () => {
        queueMicrotask(() => {
          sock2.emit('open');
          sock2.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: 'Deck',
            scopes: ['status:read'],
            version: '0.4.0',
          })), false);
        });
        return sock2;
      },
    });

    await mgrForbidden.start();
    const snap2 = mgrForbidden.state.getSnapshot();
    expect(snap2.connectionStatus).toBe('error');
    expect(snap2.lastError?.code).toBe('forbidden');
    expect(mgrForbidden.currentWsClient).toBeNull();
    expect(mgrForbidden.currentApiClient).toBeNull();
    mgrForbidden.dispose();
  });

  it('supporta stop() riavviabile, dispose() irreversibile/idempotente e reconfigure() durante snapshot', async () => {
    let resolveSlowStatus!: (res: HttpTransportResponse) => void;
    let sockIdx = 0;

    const manager = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport({
        '/api/ext/v1/status': () => {
          if (sockIdx === 1) {
            return new Promise<HttpTransportResponse>((resolve) => {
              resolveSlowStatus = resolve;
            });
          }
          return makeOkHttpTransport()({
            url: 'https://streamforge.example.com/api/ext/v1/status',
            method: 'GET',
            headers: {},
            timeoutMs: 1000,
            signal: new AbortController().signal,
            lookup: undefined,
          });
        },
      }),
      socketFactory: () => {
        const idx = ++sockIdx;
        const s = new MockWsSocket();
        queueMicrotask(() => {
          s.emit('open');
          s.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: idx === 1 ? 'OldDeck' : 'NewDeck',
            scopes: ['status:read'],
            version: '0.4.0',
          })), false);
        });
        return s;
      },
    });

    // Avvia prima connessione e bloccala durante snapshot
    const p1 = manager.start();
    await waitUntil(() => manager.state.getSnapshot().isSyncing === true, 2000);

    // Reconfigure con nuova chiave mentre il vecchio snapshot è in volo
    await manager.reconfigure({ baseUrl: 'https://streamforge.example.com', keyId: KEY_ID_2 });
    // Sblocca il vecchio snapshot (non deve sovrascrivere i dati del nuovo)
    resolveSlowStatus({
      status: 200,
      headers: {},
      body: JSON.stringify({
        version: '0.0.1-stale',
        uptimeSec: 1,
        modules: { enabled: [] },
        integrations: [],
        obs: { connected: false, status: 'disconnected', currentScene: null, streaming: false, recording: false, recordingPaused: false, replayBuffer: false },
      }),
    });
    await p1;

    expect(manager.state.getSnapshot().keyId).toBe(KEY_ID_2);
    expect(manager.state.getSnapshot().connectedKeyName).toBe('NewDeck');
    expect(manager.state.getSnapshot().serverStatus?.version).toBe('0.4.0');

    // stop() è reversibile
    await manager.stop();
    expect(manager.state.getSnapshot().connectionStatus).toBe('disconnected');
    await manager.start();
    expect(manager.state.getSnapshot().connectionStatus).toBe('connected');

    // dispose() è irreversibile e idempotente; nessun socket né timer dopo dispose
    const socketsBeforeDispose = sockIdx;
    manager.dispose();
    manager.dispose();
    await manager.start();
    expect(sockIdx).toBe(socketsBeforeDispose);
    expect(manager.isDisposed).toBe(true);
    expect(manager.state.getSnapshot().connectionStatus).toBe('disconnected');
  });

  it('gestisce stop() durante recupero segreto, durante handshake, stop()->start() immediato e reconfigure() pre-welcome', async () => {
    // 1. stop() durante recupero lento del segreto
    let resolveSecret!: (val: string | null) => void;
    let socketsAfterStop = 0;
    const mgrSecret = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      secretProvider: () => new Promise<string | null>((r) => { resolveSecret = r; }),
      socketFactory: () => {
        socketsAfterStop++;
        return new MockWsSocket();
      },
    });
    const observedStatuses: string[] = [];
    mgrSecret.state.subscribe((s) => observedStatuses.push(s.connectionStatus));
    const pSecret = mgrSecret.start();
    expect(observedStatuses).not.toContain('authenticating');
    await mgrSecret.stop();
    resolveSecret(SYNTHETIC_KEY_1);
    await pSecret;
    expect(socketsAfterStop).toBe(0);
    expect(mgrSecret.state.getSnapshot().connectionStatus).toBe('disconnected');
    mgrSecret.dispose();

    // 2. stop() durante attesa welcome e stop() -> start() immediato
    let idx = 0;
    const mgrRace = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport(),
      socketFactory: () => {
        const current = ++idx;
        const s = new MockWsSocket();
        if (current === 2) {
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'FastNew', scopes: ['status:read'], version: '0.4.0' })), false);
          });
        }
        return s;
      },
    });

    const pHandshake = mgrRace.start();
    await waitUntil(() => idx === 1, 1000);
    const stopPromise = mgrRace.stop();
    const restartPromise = mgrRace.start();
    await Promise.all([pHandshake, stopPromise, restartPromise]);
    expect(mgrRace.state.getSnapshot().connectionStatus).toBe('connected');
    expect(mgrRace.state.getSnapshot().connectedKeyName).toBe('FastNew');

    // 3. reconfigure() durante connect() pre-welcome resetta dati precedenti e riparte con nuova chiave
    let reconfIdx = 0;
    const mgrReconf = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: makeOkHttpTransport(),
      socketFactory: () => {
        const c = ++reconfIdx;
        const s = new MockWsSocket();
        if (c === 1) {
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Initial', scopes: ['status:read', 'obs:read'], version: '0.4.0' })), false);
          });
        } else if (c === 3) {
          queueMicrotask(() => {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'UpdatedKey', scopes: ['status:read'], version: '0.4.0' })), false);
          });
        }
        return s;
      },
    });
    await mgrReconf.start();
    expect(mgrReconf.state.getSnapshot().obsStatus?.currentScene).toBe('Intro');

    await mgrReconf.stop();
    const pPendingPreWelcome = mgrReconf.start(); // sock 2 resta appeso pre-welcome
    await waitUntil(() => reconfIdx === 2, 1000);
    await mgrReconf.reconfigure({ baseUrl: 'https://streamforge.example.com', keyId: KEY_ID_2 });
    await pPendingPreWelcome;

    expect(mgrReconf.state.getSnapshot().keyId).toBe(KEY_ID_2);
    expect(mgrReconf.state.getSnapshot().connectedKeyName).toBe('UpdatedKey');
    expect(mgrReconf.state.getSnapshot().obsScenes).toBeNull();
    expect(mgrReconf.state.getSnapshot().recentEvents).toHaveLength(0);

    mgrRace.dispose();
    mgrReconf.dispose();
  });

  it('mantiene rate_limited >= 30s con un solo timer se arrivano nuovi rate limit o chiusura socket obsoleto', async () => {
    vi.useFakeTimers();
    const now = 100_000;
    const sock = new MockWsSocket();
    let resolveStatus!: (res: HttpTransportResponse) => void;

    const manager = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      now: () => now,
      httpTransport: async () => new Promise<HttpTransportResponse>((r) => { resolveStatus = r; }),
      socketFactory: () => {
        queueMicrotask(() => {
          sock.emit('open');
          sock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
        });
        return sock;
      },
    });

    const p = manager.start();
    await vi.waitFor(() => expect(resolveStatus).toBeDefined());

    // 429 nello snapshot REST -> entra in rate_limited (timer 45s) e invalida la vecchia generazione
    resolveStatus({ status: 429, headers: { 'retry-after': '45' }, body: '{"error":"rate_limited"}' });
    await p;

    expect(manager.state.getSnapshot().connectionStatus).toBe('rate_limited');
    expect(manager.state.getSnapshot().nextRetryAtMs).toBe(now + 45_000);
    expect(vi.getTimerCount()).toBe(1);

    // Una chiusura tardiva del vecchio socket (es. 1006) NON deve sovrascrivere rate_limited con reconnecting
    sock.emit('close', 1006, Buffer.alloc(0));
    expect(manager.state.getSnapshot().connectionStatus).toBe('rate_limited');
    expect(manager.state.getSnapshot().nextRetryAtMs).toBe(now + 45_000);
    expect(vi.getTimerCount()).toBe(1);

    manager.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('non permette al finally di syncAfterWelcome della vecchia generazione di azzerare il buffering della nuova generazione', async () => {
    let resolveGen1Status!: (res: HttpTransportResponse) => void;
    let resolveGen2ObsStatus!: (res: HttpTransportResponse) => void;
    let attemptNum = 0;
    let sock2!: MockWsSocket;

    const manager = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      httpTransport: async (req) => {
        const pathname = new URL(req.url).pathname;
        if (attemptNum === 1 && pathname === '/api/ext/v1/status') {
          return new Promise<HttpTransportResponse>((r) => { resolveGen1Status = r; });
        }
        if (attemptNum === 2 && pathname === '/api/ext/v1/obs/status') {
          return new Promise<HttpTransportResponse>((r) => { resolveGen2ObsStatus = r; });
        }
        return makeOkHttpTransport()(req);
      },
      socketFactory: () => {
        const current = ++attemptNum;
        const s = new MockWsSocket();
        if (current === 2) sock2 = s;
        queueMicrotask(() => {
          s.emit('open');
          s.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome',
            name: current === 1 ? 'Gen1' : 'Gen2',
            scopes: current === 1 ? ['status:read'] : ['status:read', 'obs:read', 'events:read'],
            version: '0.4.0',
          })), false);
        });
        return s;
      },
    });

    const pGen1 = manager.start();
    await waitUntil(() => typeof resolveGen1Status === 'function', 1000);

    // Reconfigure passa alla generazione 2 che entra anch'essa in syncAfterWelcome (in attesa su obs/status)
    const pGen2 = manager.reconfigure({ baseUrl: 'https://streamforge.example.com', keyId: KEY_ID_2 });
    await waitUntil(() => typeof resolveGen2ObsStatus === 'function', 1000);

    // La vecchia syncAfterWelcome completa ora -> il suo finally non deve azzerare isBufferingEvents di gen 2
    resolveGen1Status({
      status: 200,
      headers: {},
      body: JSON.stringify({
        version: '0.4.0',
        uptimeSec: 1,
        modules: { enabled: [] },
        integrations: [],
        obs: { connected: false, status: 'disconnected', currentScene: null, streaming: false, recording: false, recordingPaused: false, replayBuffer: false },
      }),
    });
    await pGen1;

    // Emettiamo evento OBS live su gen 2 mentre è ancora in syncAfterWelcome
    sock2.emit('message', Buffer.from(JSON.stringify({
      type: 'event',
      event: { id: 'gen2-ev-1', platform: 'obs', type: 'scene_changed', data: { scene: 'Gen2LiveScene' } },
    })), false);

    resolveGen2ObsStatus({
      status: 200,
      headers: {},
      body: JSON.stringify({
        connected: true,
        status: 'connected',
        currentScene: 'Gen2StaleSnapshotScene',
        streaming: false,
        recording: false,
        recordingPaused: false,
        replayBuffer: false,
      }),
    });
    await pGen2;

    expect(manager.state.getSnapshot().obsStatus?.currentScene).toBe('Gen2LiveScene');
    expect(manager.state.getSnapshot().isSyncing).toBe(false);
    manager.dispose();
  });

  it('rispetta il cooldown massimo su due rate limit 429/4429 consecutivi sovrapposti senza anticipare il timer', async () => {
    vi.useFakeTimers();
    let now = 200_000;
    let callIdx = 0;

    const manager = new ConnectionManager({
      baseUrl: 'https://streamforge.example.com',
      keyId: KEY_ID_1,
      credentialStore: makeFakeStore(),
      now: () => now,
      httpTransport: async () => {
        if (callIdx === 1) {
          return { status: 429, headers: { 'retry-after': '60' }, body: '{"error":"rate_limited"}' };
        }
        return { status: 429, headers: { 'retry-after': '90' }, body: '{"error":"rate_limited"}' };
      },
      socketFactory: () => {
        callIdx++;
        const s = new MockWsSocket();
        queueMicrotask(() => {
          if (callIdx === 2) {
            // Secondo tentativo fallisce con 4429 (cooldown nominale 30s) mentre ne restano 50s del primo
            s.emit('close', 4429, Buffer.from('rate_limited'));
          } else {
            s.emit('open');
            s.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
          }
        });
        return s;
      },
    });

    // 1. Primo 429 con Retry-After: 60 -> nextRetryAtMs = 260_000
    await manager.start();
    expect(manager.state.getSnapshot().connectionStatus).toBe('rate_limited');
    expect(manager.state.getSnapshot().nextRetryAtMs).toBe(260_000);
    expect(vi.getTimerCount()).toBe(1);

    // 2. Dopo 10s parte un nuovo tentativo (now = 210_000) che riceve 4429 (30s):
    // restano 50s del cooldown precedente (> 30s), quindi nextRetryAtMs NON viene anticipato a 240_000
    now += 10_000;
    await manager.start();
    expect(manager.state.getSnapshot().connectionStatus).toBe('rate_limited');
    expect(manager.state.getSnapshot().nextRetryAtMs).toBe(260_000);
    expect(vi.getTimerCount()).toBe(1);

    // 3. Dopo altri 5s (now = 215_000) arriva un 429 con Retry-After: 90 -> estende a 215_000 + 90_000 = 305_000
    now += 5_000;
    await manager.start();
    expect(manager.state.getSnapshot().connectionStatus).toBe('rate_limited');
    expect(manager.state.getSnapshot().nextRetryAtMs).toBe(305_000);
    expect(vi.getTimerCount()).toBe(1);

    manager.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ConnectionManager — integrazione con server StreamForge locale', () => {
  let dir: string;
  let srv: TestServer;
  let adminSession: Session;

  beforeAll(async () => {
    dir = tempDir();
    srv = await startServer({ dataDir: dir });
    adminSession = await login(srv.base);
  });

  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('connette, sincronizza snapshot REST, riceve eventi live e gestisce revoca 4401', async () => {
    const created = await call<{ id: string; key: string }>(srv.base, adminSession, 'POST', '/api/v1/extapi/keys', {
      name: 'Deck Manager Test',
      scopes: ['status:read', 'obs:read', 'events:read', 'events:write'],
    });
    expect(created.status).toBe(201);
    const { id: keyId, key: fullKey } = created.body;

    const store = makeFakeStore({ [keyId]: fullKey });
    const manager = new ConnectionManager({
      baseUrl: srv.base,
      keyId,
      credentialStore: store,
      backoffDelaysMs: [100, 200],
    });

    await manager.start();
    const connectedSnap = manager.state.getSnapshot();
    expect(connectedSnap.connectionStatus).toBe('connected');
    expect(connectedSnap.connectedKeyName).toBe('Deck Manager Test');
    expect(connectedSnap.serverStatus?.version).toBeTruthy();
    expect(connectedSnap.obsStatus).not.toBeNull();
    expect(JSON.stringify(connectedSnap)).not.toContain(fullKey);

    // Pubblica un evento custom e verifica che entri nel ring buffer via WS
    await manager.currentApiClient!.publishEvent('deck_ping', { hello: 'world' });
    await waitUntil(
      () => manager.state.getSnapshot().recentEvents.some((e) => (e.payload as { data?: { name?: string } })?.data?.name === 'deck_ping'),
      3000,
    );

    // Revoca la chiave dal pannello admin -> 4401 -> unauthorized
    const revoked = await call(srv.base, adminSession, 'DELETE', `/api/v1/extapi/keys/${keyId}`);
    expect(revoked.status).toBe(200);

    await waitUntil(() => manager.state.getSnapshot().connectionStatus === 'unauthorized', 3000);
    expect(manager.state.getSnapshot().lastError?.code).toBe('unauthorized');

    manager.dispose();
  });
});
