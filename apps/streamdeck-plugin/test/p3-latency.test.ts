import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { KeyAction, WillAppearEvent, WillDisappearEvent } from '@elgato/streamdeck';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ActionJsonObject } from '../src/actions/base-action.ts';
import { ObsOutputAction, type ObsOutputActionSettings } from '../src/actions/obs-output.ts';
import { ObsSceneAction, type ObsSceneActionSettings } from '../src/actions/obs-scene.ts';
import type { CredentialStore } from '../src/credentials/types.ts';
import { PluginRuntime, type GlobalSettingsAdapter } from '../src/runtime.ts';
import type { PluginGlobalSettings } from '../src/settings.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from '../../server/test/helpers.ts';

/**
 * Fase 3, Step 3.4 — criterio d'uscita «pulsanti aggiornati entro 1 s da un evento OBS/stato».
 *
 * Catena misurata, tutta reale tranne OBS e l'app Stream Deck:
 *   OBS simulato (evento obs-websocket `op: 5`) → connettore OBS del server StreamForge
 *   → bus eventi → API esterna `/ws/ext` → ExternalWsClient → StreamDeckState
 *   → sottoscrizione di BaseAction → renderView → `KeyAction.setImage()`.
 *
 * - t0: `performance.now()` subito prima che l'OBS simulato invii il frame dell'evento.
 * - t1: `performance.now()` dentro `setImage()`, alla prima immagine che mostra il nuovo stato.
 *   È il punto in cui il plugin consegna il rendering all'SDK Elgato: il tratto SDK → app Stream Deck
 *   → dispositivo NON è misurato qui e resta nel piano di prova manuale (docs/STREAMDECK.md).
 * - Nessuna attesa fissa nella misura: t1 arriva da un callback; il timer di 5 s serve solo a far
 *   fallire il test con una diagnosi invece di restare appeso.
 */

const LATENCY_LIMIT_MS = 1000;
const FAIL_GUARD_MS = 5000;
const ITERATIONS = 3;
/**
 * Ogni passaggio usa una scena diversa: il connettore OBS del server identifica l'evento con
 * `scene:<Date.now()>:<nome>`, quindi due cambi verso la stessa scena nello stesso millisecondo
 * verrebbero fusi in uno (vedi docs/STREAMDECK.md, limiti). Con nomi distinti nessun evento si perde.
 */
const TARGETS = ['Target 1', 'Target 2', 'Target 3'] as const;
const AWAY = ['Away 1', 'Away 2', 'Away 3'] as const;
const SCENES = ['Live', ...TARGETS, ...AWAY];

interface LatencyObs {
  port: number;
  emit(eventType: string, eventData: Record<string, unknown>): void;
  setScene(name: string): void;
  setStreaming(active: boolean): void;
  close(): Promise<void>;
}

/** obs-websocket 5.x minimo: risponde alle letture iniziali del server ed emette eventi su richiesta del test. */
async function startLatencyObs(): Promise<LatencyObs> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const port = (wss.address() as AddressInfo).port;
  const sockets = new Set<WebSocket>();
  const state = { currentScene: 'Live', streaming: false };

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
      if (m.op !== 6) return;
      const requestType = String(m.d.requestType ?? '');
      const requestId = String(m.d.requestId ?? '');
      let responseData: Record<string, unknown>;
      switch (requestType) {
        case 'GetCurrentProgramScene':
          responseData = { currentProgramSceneName: state.currentScene };
          break;
        case 'GetSceneList':
          responseData = {
            currentProgramSceneName: state.currentScene,
            scenes: SCENES.map((sceneName, sceneIndex) => ({ sceneName, sceneIndex })),
          };
          break;
        case 'GetStreamStatus':
          responseData = { outputActive: state.streaming };
          break;
        case 'GetRecordStatus':
          responseData = { outputActive: false, outputPaused: false };
          break;
        case 'GetReplayBufferStatus':
          responseData = { outputActive: false };
          break;
        default:
          ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result: false, code: 204, comment: 'Unknown request' } } }));
          return;
      }
      ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result: true, code: 100 }, responseData } }));
    });
  });

  return {
    port,
    emit(eventType, eventData) {
      const frame = JSON.stringify({ op: 5, d: { eventType, eventData } });
      for (const c of sockets) if (c.readyState === 1) c.send(frame);
    },
    setScene(name) {
      state.currentScene = name;
    },
    setStreaming(active) {
      state.streaming = active;
    },
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}

function memoryCredentialStore(): CredentialStore {
  const map = new Map<string, string>();
  return {
    backend: 'macos-keychain',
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

function staticSettings(initial: PluginGlobalSettings): GlobalSettingsAdapter {
  let current: unknown = initial;
  return {
    async getGlobalSettings() {
      return current;
    },
    async setGlobalSettings(next: PluginGlobalSettings) {
      current = next;
    },
  };
}

const SVG_PREFIX = 'data:image/svg+xml;charset=utf8,';

interface RenderProbe<TSettings extends ActionJsonObject> {
  readonly action: KeyAction<TSettings>;
  /** Promessa risolta con il tempo monotono della prima immagine (successiva alla chiamata) che soddisfa `match`. */
  nextRender(match: (svg: string) => boolean): Promise<number>;
  lastSvg(): string;
}

/** Tasto finto: registra ogni `setImage` con `performance.now()` preso al momento della chiamata. */
function renderProbe<TSettings extends ActionJsonObject>(id: string, manifestId: string, describeState: () => string): RenderProbe<TSettings> {
  let last = '';
  let waiter: { match: (svg: string) => boolean; resolve: (t: number) => void } | null = null;
  const action = {
    id,
    manifestId,
    controllerType: 'Keypad',
    isKey: () => true,
    isDial: () => false,
    async setImage(image?: string) {
      const t = performance.now();
      const svg = image?.startsWith(SVG_PREFIX) ? decodeURIComponent(image.slice(SVG_PREFIX.length)) : '';
      last = svg;
      if (waiter && waiter.match(svg)) {
        const w = waiter;
        waiter = null;
        w.resolve(t);
      }
    },
    async setTitle() {},
    async showOk() {},
    async showAlert() {},
  } as unknown as KeyAction<TSettings>;
  return {
    action,
    nextRender(match) {
      return new Promise<number>((resolve, reject) => {
        const guard = setTimeout(() => {
          waiter = null;
          const badges = [...last.matchAll(/>([^<>]+)<\/text>/g)].map((m) => m[1]).join(' | ');
          reject(new Error(`nessun rendering atteso entro ${FAIL_GUARD_MS} ms; testi dell'ultima immagine: ${badges}; ${describeState()}`));
        }, FAIL_GUARD_MS);
        waiter = {
          match,
          resolve: (t) => {
            clearTimeout(guard);
            resolve(t);
          },
        };
      });
    },
    lastSvg: () => last,
  };
}

function appear<TSettings extends ActionJsonObject>(probe: RenderProbe<TSettings>, settings: TSettings): WillAppearEvent<TSettings> {
  return {
    type: 'willAppear',
    action: probe.action,
    payload: { settings, coordinates: { column: 0, row: 0 }, controller: 'Keypad', isInMultiAction: false },
  } as unknown as WillAppearEvent<TSettings>;
}

function disappear<TSettings extends ActionJsonObject>(probe: RenderProbe<TSettings>, settings: TSettings): WillDisappearEvent<TSettings> {
  return {
    type: 'willDisappear',
    action: probe.action,
    payload: { settings, coordinates: { column: 0, row: 0 }, controller: 'Keypad', isInMultiAction: false },
  } as unknown as WillDisappearEvent<TSettings>;
}

/** Stato del plugin al momento di un fallimento, senza segreti (solo campi diagnostici). */
function stateDiagnostics(rt: PluginRuntime): string {
  const s = rt.state.getSnapshot();
  const events = s.recentEvents.slice(-6).map((e) => e.type).join(',');
  return `stato=${s.connectionStatus} syncing=${s.isSyncing} scena=${s.obsStatus?.currentScene ?? '-'} streaming=${String(s.obsStatus?.streaming)} ultimi eventi=[${events}]`;
}

const badge = (text: string) => (svg: string) => svg.includes(`>${text}</text>`);

describe('Step 3.4 — latenza evento OBS → rendering del tasto (criterio ≤ 1 s)', () => {
  let dir: string;
  let srv: TestServer;
  let sess: Session;
  let obs: LatencyObs;
  let runtime: PluginRuntime;

  beforeAll(async () => {
    dir = tempDir();
    srv = await startServer({ dataDir: dir });
    sess = await login(srv.base);
    obs = await startLatencyObs();
    const cfg = await call(srv.base, sess, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: obs.port, enabled: true });
    expect(cfg.status).toBe(200);
    await waitUntil(() => srv.sf.ctx.integrations.status('obs') === 'connected', 5000);

    const created = await call<{ id: string; key: string }>(srv.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'Latency probe',
      scopes: ['status:read', 'obs:read', 'obs:control', 'events:read'],
    });
    expect(created.status).toBe(201);
    const store = memoryCredentialStore();
    await store.set(created.body.id, created.body.key);

    runtime = new PluginRuntime({
      settingsAdapter: staticSettings({ baseUrl: srv.base, keyId: created.body.id, allowInsecureLan: false }),
      uiAdapter: { async sendToPropertyInspector() {} },
      credentialStore: store,
      sessionId: 'latency-probe',
    });
    await runtime.bootstrap();
    await waitUntil(() => {
      const s = runtime.state.getSnapshot();
      return s.connectionStatus === 'connected' && s.obsScenes?.currentScene === 'Live' && s.obsStatus?.streaming === false;
    }, 5000);
  });

  afterAll(async () => {
    runtime?.dispose();
    await obs?.close();
    await srv?.close();
    if (dir) cleanup(dir);
  });

  it(`OBS Switch Scene: CurrentProgramSceneChanged → tasto «ATTIVA»/«SCENA» entro ${LATENCY_LIMIT_MS} ms (${ITERATIONS} cicli)`, async () => {
    const samples: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const target = TARGETS[i]!;
      const away = AWAY[i]!;
      const action = new ObsSceneAction(runtime);
      const probe = renderProbe<ObsSceneActionSettings>(`latency-scene-${i}`, ObsSceneAction.UUID, () => stateDiagnostics(runtime));
      const settings: ObsSceneActionSettings = { sceneName: target };
      await action.onWillAppear(appear(probe, settings));
      expect(badge('SCENA')(probe.lastSvg())).toBe(true);
      try {
        for (const [scene, expected] of [[target, (svg: string) => badge('ATTIVA')(svg)], [away, (svg: string) => badge('SCENA')(svg) && svg.includes(`>${away}</text>`)]] as const) {
          const rendered = probe.nextRender(expected);
          obs.setScene(scene);
          const t0 = performance.now();
          obs.emit('CurrentProgramSceneChanged', { sceneName: scene });
          samples.push((await rendered) - t0);
        }
      } finally {
        await action.onWillDisappear(disappear(probe, settings));
        action.dispose();
      }
    }

    const report = samples.map((ms) => ms.toFixed(1)).join(', ');
    console.info(`[latenza] scena OBS → tasto (ms): ${report}; max ${Math.max(...samples).toFixed(1)}`);
    expect(samples).toHaveLength(ITERATIONS * 2);
    for (const ms of samples) {
      expect(ms, `latenze misurate (ms): ${report}`).toBeGreaterThanOrEqual(0);
      expect(ms, `latenze misurate (ms): ${report}`).toBeLessThanOrEqual(LATENCY_LIMIT_MS);
    }
  });

  it(`OBS Stream: StreamStateChanged → tasto «LIVE»/«STREAM» entro ${LATENCY_LIMIT_MS} ms (${ITERATIONS} cicli)`, async () => {
    const action = new ObsOutputAction(runtime);
    const probe = renderProbe<ObsOutputActionSettings>('latency-stream', ObsOutputAction.UUID, () => stateDiagnostics(runtime));
    const settings = { target: 'stream', action: 'toggle' } as ObsOutputActionSettings;
    await action.onWillAppear(appear(probe, settings));
    expect(badge('STREAM')(probe.lastSvg())).toBe(true);

    const samples: number[] = [];
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        for (const [active, expected] of [[true, 'LIVE'], [false, 'STREAM']] as const) {
          const rendered = probe.nextRender(badge(expected));
          obs.setStreaming(active);
          const t0 = performance.now();
          obs.emit('StreamStateChanged', {
            outputActive: active,
            outputState: active ? 'OBS_WEBSOCKET_OUTPUT_STARTED' : 'OBS_WEBSOCKET_OUTPUT_STOPPED',
          });
          samples.push((await rendered) - t0);
        }
      }
    } finally {
      await action.onWillDisappear(disappear(probe, settings));
      action.dispose();
    }

    const report = samples.map((ms) => ms.toFixed(1)).join(', ');
    console.info(`[latenza] stream OBS → tasto (ms): ${report}; max ${Math.max(...samples).toFixed(1)}`);
    expect(samples).toHaveLength(ITERATIONS * 2);
    for (const ms of samples) {
      expect(ms, `latenze misurate (ms): ${report}`).toBeGreaterThanOrEqual(0);
      expect(ms, `latenze misurate (ms): ${report}`).toBeLessThanOrEqual(LATENCY_LIMIT_MS);
    }
  });
});
