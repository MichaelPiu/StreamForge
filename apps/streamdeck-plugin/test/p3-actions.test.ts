import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import {
  SingletonAction,
  type DidReceiveSettingsEvent,
  type KeyAction,
  type KeyDownEvent,
  type WillAppearEvent,
  type WillDisappearEvent,
} from '@elgato/streamdeck';
import { describe, expect, it, vi } from 'vitest';
import { ObsMuteAction, type ObsMuteActionSettings } from '../src/actions/obs-mute.ts';
import { ObsOutputAction, type ObsOutputActionSettings } from '../src/actions/obs-output.ts';
import { ObsSceneAction, type ObsSceneActionSettings } from '../src/actions/obs-scene.ts';
import { RunStreamForgeAction, type RunActionSettings } from '../src/actions/run-action.ts';
import { StreamForgeStatusAction, type StatusActionSettings } from '../src/actions/status.ts';
import type { ActionJsonObject } from '../src/actions/base-action.ts';
import { ExternalApiError, type HttpTransportRequest, type HttpTransportResponse } from '../src/api-client.ts';
import type { CredentialStore } from '../src/credentials/types.ts';
import type { PiOutboundMessage, PiUiAdapter } from '../src/pi-bridge.ts';
import { escapeXml, renderConnectionStateView, renderKeyView, sanitizeRenderText } from '../src/render.ts';
import { PluginRuntime, type GlobalSettingsAdapter } from '../src/runtime.ts';
import type { PluginGlobalSettings } from '../src/settings.ts';
import type { ConnectionStatus } from '../src/state.ts';
import type { WsClientSocket } from '../src/ws-client.ts';

const KEY_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SYNTHETIC_KEY = `sfk_${KEY_ID}_syntheticSecretTokenValue0123456789abcdef`;
const SYNTHETIC_BEARER = `Bearer ${SYNTHETIC_KEY}`;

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

function makeFakeStore(initial: Record<string, string> = { [KEY_ID]: SYNTHETIC_KEY }): CredentialStore {
  const map = new Map(Object.entries(initial));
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

function makeSettingsAdapter(initial: unknown = { baseUrl: 'http://127.0.0.1:8787', keyId: KEY_ID, allowInsecureLan: false }): GlobalSettingsAdapter {
  let current: unknown = initial;
  const listeners = new Set<(raw: unknown) => void>();
  return {
    async getGlobalSettings() {
      return current;
    },
    async setGlobalSettings(next: PluginGlobalSettings) {
      current = next;
    },
    onDidReceiveGlobalSettings(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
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

interface FakeKeyMock<TSettings extends ActionJsonObject> {
  readonly action: KeyAction<TSettings>;
  readonly images: (string | undefined)[];
  readonly titles: (string | undefined)[];
  readonly okCount: () => number;
  readonly alertCount: () => number;
  readonly lastSvg: () => string | null;
  readonly lastTitle: () => string | undefined;
}

function decodeSvgDataUri(uri: string | undefined): string | null {
  if (!uri) return null;
  const prefix = 'data:image/svg+xml;charset=utf8,';
  if (!uri.startsWith(prefix)) return null;
  return decodeURIComponent(uri.slice(prefix.length));
}

function makeFakeKeyAction<TSettings extends ActionJsonObject>(
  id: string,
  manifestId: string,
  opts: { isKey?: boolean; failSdk?: boolean } = {},
): FakeKeyMock<TSettings> {
  const images: (string | undefined)[] = [];
  const titles: (string | undefined)[] = [];
  let okCalls = 0;
  let alertCalls = 0;
  const isKey = opts.isKey ?? true;

  const action = {
    id,
    manifestId,
    controllerType: isKey ? 'Keypad' : 'Encoder',
    device: { id: 'dev-1', name: 'Stream Deck', size: { columns: 5, rows: 3 }, type: 0 },
    isKey: () => isKey,
    isDial: () => !isKey,
    isNeoInfobar: () => false,
    async getSettings() {
      return {} as TSettings;
    },
    async setSettings() {
      /* noop */
    },
    async getResources() {
      return {};
    },
    async setResources() {
      /* noop */
    },
    async setImage(image?: string) {
      if (opts.failSdk) throw new Error('Key disconnected');
      images.push(image);
    },
    async setTitle(title?: string) {
      if (opts.failSdk) throw new Error('Key disconnected');
      titles.push(title);
    },
    async setState() {
      /* noop */
    },
    async showOk() {
      if (opts.failSdk) throw new Error('Key disconnected');
      okCalls++;
    },
    async showAlert() {
      if (opts.failSdk) throw new Error('Key disconnected');
      alertCalls++;
    },
    toJSON() {
      return { id, manifestId };
    },
  } as unknown as KeyAction<TSettings>;

  return {
    action,
    images,
    titles,
    okCount: () => okCalls,
    alertCount: () => alertCalls,
    lastSvg: () => decodeSvgDataUri(images[images.length - 1]),
    lastTitle: () => titles[titles.length - 1],
  };
}

function makeWillAppearEvent<TSettings extends ActionJsonObject>(
  mock: FakeKeyMock<TSettings>,
  settings: Record<string, unknown> = {},
): WillAppearEvent<TSettings> {
  return {
    type: 'willAppear',
    action: mock.action,
    payload: {
      settings: settings as TSettings,
      coordinates: { column: 0, row: 0 },
      controller: 'Keypad',
      isInMultiAction: false,
    },
  } as unknown as WillAppearEvent<TSettings>;
}

function makeDidReceiveSettingsEvent<TSettings extends ActionJsonObject>(
  mock: FakeKeyMock<TSettings>,
  settings: Record<string, unknown> = {},
): DidReceiveSettingsEvent<TSettings> {
  return {
    type: 'didReceiveSettings',
    action: mock.action,
    payload: {
      settings: settings as TSettings,
      coordinates: { column: 0, row: 0 },
      controller: 'Keypad',
      isInMultiAction: false,
    },
  } as unknown as DidReceiveSettingsEvent<TSettings>;
}

function makeWillDisappearEvent<TSettings extends ActionJsonObject>(
  mock: FakeKeyMock<TSettings>,
): WillDisappearEvent<TSettings> {
  return {
    type: 'willDisappear',
    action: mock.action,
    payload: {
      settings: {} as TSettings,
      coordinates: { column: 0, row: 0 },
      controller: 'Keypad',
      isInMultiAction: false,
    },
  } as unknown as WillDisappearEvent<TSettings>;
}

function makeKeyDownEvent<TSettings extends ActionJsonObject>(
  mock: FakeKeyMock<TSettings>,
  settings: Record<string, unknown> = {},
): KeyDownEvent<TSettings> {
  return {
    type: 'keyDown',
    action: mock.action,
    payload: {
      settings: settings as TSettings,
      coordinates: { column: 0, row: 0 },
      isInMultiAction: false,
      state: 0,
      userDesiredState: 0,
    },
  } as unknown as KeyDownEvent<TSettings>;
}

interface HarnessOptions {
  scopes?: string[];
  httpHandler?: (req: HttpTransportRequest) => Promise<HttpTransportResponse>;
  configured?: boolean;
}

async function createConnectedHarness(opts: HarnessOptions = {}) {
  const scopes = opts.scopes ?? ['status:read', 'obs:read', 'obs:control', 'actions:read', 'actions:run', 'events:read'];
  const sockets: MockWsSocket[] = [];
  const httpCalls: { method: string; path: string; body?: unknown }[] = [];

  const defaultHttp = async (req: HttpTransportRequest): Promise<HttpTransportResponse> => {
    const path = new URL(req.url).pathname;
    const parsedBody = req.body ? JSON.parse(req.body) : undefined;
    httpCalls.push({ method: req.method, path, body: parsedBody });

    if (opts.httpHandler) {
      return opts.httpHandler(req);
    }

    if (path === '/api/ext/v1/status') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          version: '0.4.0',
          uptimeSec: 42,
          modules: { enabled: ['automation'] },
          integrations: [{ id: 'obs', status: 'connected' }],
          obs: {
            connected: true,
            status: 'connected',
            currentScene: 'Intro',
            streaming: false,
            recording: false,
            recordingPaused: false,
            replayBuffer: true,
          },
        }),
      };
    }
    if (path === '/api/ext/v1/obs/status') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          connected: true,
          status: 'connected',
          currentScene: 'Intro',
          streaming: false,
          recording: false,
          recordingPaused: false,
          replayBuffer: true,
        }),
      };
    }
    if (path === '/api/ext/v1/obs/scenes') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          currentScene: 'Intro',
          scenes: [
            { name: 'Intro', index: 0 },
            { name: 'Game', index: 1 },
          ],
        }),
      };
    }
    if (path === '/api/ext/v1/actions') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify([
          { id: 'act-1', name: 'Shoutout', group: 'Chat', enabled: true },
          { id: 'act-off', name: 'Disabled', group: 'Test', enabled: false },
        ]),
      };
    }
    if (path === '/api/ext/v1/obs/scene') {
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, sceneName: parsedBody.sceneName }) };
    }
    if (path === '/api/ext/v1/obs/mute') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          inputName: parsedBody.inputName,
          muted: typeof parsedBody.muted === 'boolean' ? parsedBody.muted : true,
        }),
      };
    }
    if (path === '/api/ext/v1/obs/output') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          target: parsedBody.target,
          action: parsedBody.action,
          ...(parsedBody.target !== 'replay' ? { active: parsedBody.action !== 'stop' } : {}),
        }),
      };
    }
    if (path.startsWith('/api/ext/v1/actions/') && path.endsWith('/run')) {
      return { status: 200, headers: {}, body: JSON.stringify({ runId: 'run-123' }) };
    }
    return { status: 404, headers: {}, body: JSON.stringify({ error: 'not_found' }) };
  };

  const runtime = new PluginRuntime({
    settingsAdapter: makeSettingsAdapter(
      opts.configured === false
        ? undefined
        : { baseUrl: 'http://127.0.0.1:8787', keyId: KEY_ID, allowInsecureLan: false },
    ),
    uiAdapter: makeUiAdapter(),
    credentialStore: makeFakeStore(),
    httpTransport: defaultHttp,
    socketFactory: () => {
      const sock = new MockWsSocket();
      sockets.push(sock);
      queueMicrotask(() => {
        sock.emit('open');
        sock.emit(
          'message',
          Buffer.from(JSON.stringify({ type: 'welcome', id: KEY_ID, name: 'Deck', version: '0.4.0', scopes })),
          false,
        );
      });
      return sock;
    },
  });

  await runtime.bootstrap();
  return { runtime, sockets, httpCalls };
}

describe('Phase 3 Step 3.3c.2 — ActionViewRenderer & Stream Deck Actions', () => {
  it('ActionViewRenderer esegue escaping XML completo, redazione segreti e rende tutti gli 8 stati di connessione', () => {
    const escaped = escapeXml(`A & B <tag attr="x" single='y'>`);
    expect(escaped).toBe('A &amp; B &lt;tag attr=&quot;x&quot; single=&#39;y&#39;&gt;');

    const unsafeText = sanitizeRenderText(`Hi ${SYNTHETIC_KEY} <script>\n\r\t${SYNTHETIC_BEARER}`, 60);
    expect(unsafeText).not.toContain(SYNTHETIC_KEY);
    expect(unsafeText).not.toContain(SYNTHETIC_BEARER);
    expect([...unsafeText].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)).toBe(false);

    // Troncamento Unicode code-point safe su emoji esattamente sul confine di maxLen
    const emojiBoundary = sanitizeRenderText('123456789012345🔴XYZ', 16);
    expect(Array.from(emojiBoundary).length).toBe(16);
    expect(emojiBoundary.isWellFormed()).toBe(true);
    expect(emojiBoundary).toBe('123456789012345…');

    const emojiKept = sanitizeRenderText('12345678901234🔴XYZ', 16);
    expect(emojiKept.isWellFormed()).toBe(true);
    expect(emojiKept).toBe('12345678901234🔴…');

    const emojiRender = renderKeyView({
      badge: '🔴LIVE',
      label: 'Scena 🎮 Stream 🔴 Test',
      subtitle: 'Audio 🎙️ Mic 🔴 Channel',
      tone: 'live',
    });
    expect(emojiRender.svg.isWellFormed()).toBe(true);
    expect(emojiRender.title.isWellFormed()).toBe(true);

    const view = renderKeyView({
      badge: 'A&B',
      label: `<A&B "C" 'D'>`,
      subtitle: `${SYNTHETIC_KEY} ok`,
      tone: 'active',
    });
    expect(view.svg).toContain('&lt;A&amp;B &quot;C&quot; &#39;D&#39;&gt;');
    expect(view.svg).toContain('A&amp;B');
    expect(view.svg).not.toContain(SYNTHETIC_KEY);
    expect(view.image.startsWith('data:image/svg+xml;charset=utf8,')).toBe(true);

    const statuses: ConnectionStatus[] = [
      'disconnected',
      'connecting',
      'authenticating',
      'connected',
      'reconnecting',
      'unauthorized',
      'rate_limited',
      'error',
    ];
    for (const st of statuses) {
      const fakeSnap = {
        connectionStatus: st,
        isSyncing: false,
        keyId: st === 'disconnected' ? KEY_ID : null,
        connectedKeyName: null,
        serverVersion: null,
        scopes: [],
        nextRetryAtMs: null,
        serverStatus: null,
        obsStatus: null,
        obsScenes: null,
        actions: [],
        recentEvents: [],
        lastSnapshotAtMs: null,
        lastUpdatedAtMs: null,
        lastError: st === 'error' ? { code: 'network_error', message: `Fail ${SYNTHETIC_KEY}`, occurredAtMs: 1 } : null,
      };
      const rendered = renderConnectionStateView(fakeSnap, { actionLabel: 'Test' });
      if (st === 'connected') {
        expect(rendered).toBeNull();
      } else {
        expect(rendered).not.toBeNull();
        expect(rendered!.svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
        expect(rendered!.svg).not.toContain(SYNTHETIC_KEY);
        expect(rendered!.title).not.toContain(SYNTHETIC_KEY);
      }
    }
  });

  it('registrazione SingletonAction, manifestId univoci, contesto visibile condiviso e cleanup subscription', async () => {
    const { runtime, sockets } = await createConnectedHarness();
    const subscribeSpy = vi.spyOn(runtime.state, 'subscribe');

    const actions = [
      new StreamForgeStatusAction(runtime),
      new ObsSceneAction(runtime),
      new ObsOutputAction(runtime),
      new ObsMuteAction(runtime),
      new RunStreamForgeAction(runtime),
    ];

    const uuids = new Set(actions.map((a) => a.manifestId));
    expect(uuids.size).toBe(5);
    for (const a of actions) {
      expect(a).toBeInstanceOf(SingletonAction);
    }

    const sceneAction = actions[1] as ObsSceneAction;
    const k1 = makeFakeKeyAction<ObsSceneActionSettings>('ctx-1', sceneAction.manifestId);
    const k2 = makeFakeKeyAction<ObsSceneActionSettings>('ctx-2', sceneAction.manifestId);
    const dialIgnored = makeFakeKeyAction<ObsSceneActionSettings>('ctx-dial', sceneAction.manifestId, { isKey: false });

    await sceneAction.onWillAppear(makeWillAppearEvent(dialIgnored, { sceneName: 'Intro' }));
    expect(sceneAction.getVisibleContextCount()).toBe(0);

    await sceneAction.onWillAppear(makeWillAppearEvent(k1, { sceneName: 'Intro' }));
    await sceneAction.onWillAppear(makeWillAppearEvent(k2, { sceneName: 'Game' }));
    expect(sceneAction.getVisibleContextCount()).toBe(2);
    // Una sola subscription condivisa per tutti i tasti visibili della stessa azione
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(k1.lastSvg()).toContain('ATTIVA');
    expect(k2.lastSvg()).toContain('SCENA');

    await sceneAction.onWillDisappear(makeWillDisappearEvent(k1));
    expect(sceneAction.getVisibleContextCount()).toBe(1);

    await sceneAction.onWillDisappear(makeWillDisappearEvent(k2));
    expect(sceneAction.getVisibleContextCount()).toBe(0);

    // Dopo la scomparsa dell'ultimo tasto, un nuovo appear riattiva la subscription
    await sceneAction.onWillAppear(makeWillAppearEvent(k1, { sceneName: 'Intro' }));
    expect(subscribeSpy).toHaveBeenCalledTimes(2);

    // Nessuna connessione duplicata creata dalle 5 azioni
    expect(sockets).toHaveLength(1);

    for (const a of actions) a.dispose();
    expect(sceneAction.isDisposed).toBe(true);
    expect(sceneAction.getVisibleContextCount()).toBe(0);
    await sceneAction.onWillAppear(makeWillAppearEvent(k1, { sceneName: 'Intro' }));
    expect(sceneAction.getVisibleContextCount()).toBe(0);
    runtime.dispose();
  });

  it('protezione doppio click / richieste concorrenti e tolleranza errori SDK su tasto disconnesso', async () => {
    let releaseRequest!: () => void;
    let scenePostCount = 0;

    const { runtime } = await createConnectedHarness({
      httpHandler: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/api/ext/v1/obs/scene') {
          scenePostCount++;
          await new Promise<void>((resolve) => {
            releaseRequest = resolve;
          });
          return { status: 200, headers: {}, body: JSON.stringify({ ok: true, sceneName: 'Game' }) };
        }
        if (path === '/api/ext/v1/status') {
          return { status: 200, headers: {}, body: JSON.stringify({ version: '0.4.0', uptimeSec: 1, modules: { enabled: [] }, integrations: [], obs: { connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false } }) };
        }
        if (path === '/api/ext/v1/obs/status') {
          return { status: 200, headers: {}, body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }) };
        }
        if (path === '/api/ext/v1/obs/scenes') {
          return { status: 200, headers: {}, body: JSON.stringify({ currentScene: 'Intro', scenes: [{ name: 'Intro', index: 0 }, { name: 'Game', index: 1 }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify([]) };
      },
    });

    const sceneAction = new ObsSceneAction(runtime);
    const keyMock = makeFakeKeyAction<ObsSceneActionSettings>('ctx-scene', sceneAction.manifestId);
    await sceneAction.onWillAppear(makeWillAppearEvent(keyMock, { sceneName: 'Game' }));

    const p1 = sceneAction.onKeyDown(makeKeyDownEvent(keyMock, { sceneName: 'Game' }));
    // Seconda pressione ravvicinata mentre la prima è in corso
    const p2 = sceneAction.onKeyDown(makeKeyDownEvent(keyMock, { sceneName: 'Game' }));
    await p2;

    await vi.waitFor(() => expect(scenePostCount).toBe(1));
    expect(keyMock.lastSvg()).toContain('ATTENDI');

    releaseRequest();
    await p1;

    expect(keyMock.okCount()).toBe(1);
    expect(keyMock.alertCount()).toBe(0);
    expect(keyMock.lastSvg()).toContain('ATTIVA');

    // SDK mock che lancia su setImage/showAlert non provoca unhandled rejection
    const failingKey = makeFakeKeyAction<ObsSceneActionSettings>('ctx-fail-sdk', sceneAction.manifestId, { failSdk: true });
    await expect(sceneAction.onWillAppear(makeWillAppearEvent(failingKey, { sceneName: 'Game' }))).resolves.toBeUndefined();
    await expect(sceneAction.onKeyDown(makeKeyDownEvent(failingKey, { sceneName: 'Missing' }))).resolves.toBeUndefined();

    sceneAction.dispose();
    runtime.dispose();
  });

  it('StreamForgeStatusAction: refresh non distruttivo e gestione scope mancante', async () => {
    const { runtime, httpCalls } = await createConnectedHarness();
    const statusAction = new StreamForgeStatusAction(runtime);
    const key = makeFakeKeyAction<StatusActionSettings>('ctx-status', statusAction.manifestId);

    await statusAction.onWillAppear(makeWillAppearEvent(key, { label: 'Studio' }));
    expect(key.lastSvg()).toContain('ONLINE');
    expect(key.lastSvg()).toContain('Intro');

    const beforeCalls = httpCalls.length;
    await statusAction.onKeyDown(makeKeyDownEvent(key, { label: 'Studio' }));
    expect(key.okCount()).toBe(1);
    expect(httpCalls.slice(beforeCalls)).toEqual([{ method: 'GET', path: '/api/ext/v1/status', body: undefined }]);

    // Verifica cambio stato con evento live OBS streaming
    runtime.state.pushServerEvent({
      id: 'ev-stream-1',
      platform: 'obs',
      type: 'streaming',
      data: { state: 'started' },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(key.lastSvg()).toContain('LIVE');

    statusAction.dispose();
    runtime.dispose();

    // Senza scope status:read mostra avviso scope e rifiuta onKeyDown con showAlert
    const noScopeHarness = await createConnectedHarness({ scopes: ['obs:read'] });
    const restrictedStatus = new StreamForgeStatusAction(noScopeHarness.runtime);
    const keyNoScope = makeFakeKeyAction<StatusActionSettings>('ctx-status-noscope', restrictedStatus.manifestId);
    await restrictedStatus.onWillAppear(makeWillAppearEvent(keyNoScope));
    expect(keyNoScope.lastSvg()).toContain('NO SCOPE');
    expect(keyNoScope.lastSvg()).toContain('status:read');

    await restrictedStatus.onKeyDown(makeKeyDownEvent(keyNoScope));
    expect(keyNoScope.alertCount()).toBe(1);
    expect(noScopeHarness.runtime.state.getSnapshot().connectionStatus).toBe('connected');

    restrictedStatus.dispose();
    noScopeHarness.runtime.dispose();
  });

  it('ObsSceneAction: gestione scena assente, cambio scena, evento WS e errori 401/403/429/503/network/timeout', async () => {
    const { runtime } = await createConnectedHarness();
    const sceneAction = new ObsSceneAction(runtime);
    const key = makeFakeKeyAction<ObsSceneActionSettings>('ctx-scene-1', sceneAction.manifestId);

    // Scena non presente nell'elenco OBS
    await sceneAction.onWillAppear(makeWillAppearEvent(key, { sceneName: 'RemovedScene' }));
    expect(key.lastSvg()).toContain('ASSENTE');
    await sceneAction.onKeyDown(makeKeyDownEvent(key, { sceneName: 'RemovedScene' }));
    expect(key.alertCount()).toBe(1);

    // Aggiornamento impostazioni a scena valida
    await sceneAction.onDidReceiveSettings(makeDidReceiveSettingsEvent(key, { sceneName: 'Game' }));
    expect(key.lastSvg()).toContain('SCENA');
    await sceneAction.onKeyDown(makeKeyDownEvent(key, { sceneName: 'Game' }));
    expect(key.okCount()).toBe(1);
    expect(key.lastSvg()).toContain('ATTIVA');

    // Evento live riporta Intro attiva
    runtime.state.pushServerEvent({
      id: 'ev-scene-2',
      platform: 'obs',
      type: 'scene_changed',
      data: { scene: 'Intro' },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(key.lastSvg()).toContain('SCENA');

    sceneAction.dispose();
    runtime.dispose();

    // Errori HTTP controllati su onKeyDown
    const errorMatrix: { status: number; body: unknown; expectedText: string; mode?: 'network' | 'timeout' }[] = [
      { status: 401, body: { error: 'invalid_key' }, expectedText: 'Chiave non valida o revocata' },
      { status: 403, body: { error: 'scope' }, expectedText: 'Scope insufficiente' },
      { status: 403, body: { error: 'forbidden' }, expectedText: 'Accesso negato' },
      { status: 429, body: { error: 'rate_limited' }, expectedText: 'Limite richieste superato' },
      { status: 503, body: { error: 'obs_unavailable' }, expectedText: 'OBS non collegato' },
      { status: 0, body: null, expectedText: 'Errore di rete', mode: 'network' },
      { status: 0, body: null, expectedText: 'Timeout richiesta', mode: 'timeout' },
    ];

    for (const item of errorMatrix) {
      let failPost = false;
      const h = await createConnectedHarness({
        httpHandler: async (req) => {
          const path = new URL(req.url).pathname;
          if (path === '/api/ext/v1/obs/scene' && failPost) {
            if (item.mode === 'network') throw new Error('ECONNRESET');
            if (item.mode === 'timeout') {
              throw new ExternalApiError('timeout', 'Timeout richiesta HTTP (8000 ms)');
            }
            return {
              status: item.status,
              headers: item.status === 429 ? { 'retry-after': '45' } : {},
              body: JSON.stringify(item.body),
            };
          }
          if (path === '/api/ext/v1/status') {
            return { status: 200, headers: {}, body: JSON.stringify({ version: '0.4.0', uptimeSec: 1, modules: { enabled: [] }, integrations: [], obs: { connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false } }) };
          }
          if (path === '/api/ext/v1/obs/status') {
            return { status: 200, headers: {}, body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }) };
          }
          if (path === '/api/ext/v1/obs/scenes') {
            return { status: 200, headers: {}, body: JSON.stringify({ currentScene: 'Intro', scenes: [{ name: 'Intro', index: 0 }, { name: 'Game', index: 1 }] }) };
          }
          return { status: 200, headers: {}, body: JSON.stringify([]) };
        },
      });

      const act = new ObsSceneAction(h.runtime);
      const km = makeFakeKeyAction<ObsSceneActionSettings>(`ctx-err-${item.status}-${item.mode ?? 'http'}`, act.manifestId);
      await act.onWillAppear(makeWillAppearEvent(km, { sceneName: 'Game' }));
      failPost = true;
      await act.onKeyDown(makeKeyDownEvent(km, { sceneName: 'Game' }));

      expect(km.alertCount()).toBe(1);
      expect(km.lastSvg()).toContain(escapeXml(sanitizeRenderText(item.expectedText, 20)));
      // 403 scope su singola operazione non abbatte la connessione condivisa
      expect(h.runtime.state.getSnapshot().connectionStatus).toBe('connected');

      act.dispose();
      h.runtime.dispose();
    }
  });

  it('ObsOutputAction: supporta stream/record/replay save e rifiuta operazioni replay non esposte dal server', async () => {
    const { runtime, httpCalls } = await createConnectedHarness();
    const outAction = new ObsOutputAction(runtime);

    // Stream toggle
    const kStream = makeFakeKeyAction<ObsOutputActionSettings>('ctx-stream', outAction.manifestId);
    await outAction.onWillAppear(makeWillAppearEvent(kStream, { target: 'stream', action: 'toggle' }));
    await outAction.onKeyDown(makeKeyDownEvent(kStream, { target: 'stream', action: 'toggle' }));
    expect(kStream.okCount()).toBe(1);
    expect(kStream.lastSvg()).toContain('LIVE');

    // Record pause / resume
    const kRecord = makeFakeKeyAction<ObsOutputActionSettings>('ctx-record', outAction.manifestId);
    await outAction.onWillAppear(makeWillAppearEvent(kRecord, { target: 'record', action: 'pause' }));
    await outAction.onKeyDown(makeKeyDownEvent(kRecord, { target: 'record', action: 'pause' }));
    expect(kRecord.okCount()).toBe(1);
    expect(kRecord.lastSvg()).toContain('PAUSA');

    // Replay save (supportato)
    const kReplaySave = makeFakeKeyAction<ObsOutputActionSettings>('ctx-replay-save', outAction.manifestId);
    await outAction.onWillAppear(makeWillAppearEvent(kReplaySave, { target: 'replay', action: 'save' }));
    expect(kReplaySave.lastSvg()).toContain('REPLAY');
    await outAction.onKeyDown(makeKeyDownEvent(kReplaySave, { target: 'replay', action: 'save' }));
    expect(kReplaySave.okCount()).toBe(1);

    // Replay toggle/start/stop (NON supportato dal server: nessuna chiamata HTTP inventata)
    for (const badAction of ['toggle', 'start', 'stop']) {
      const callsBefore = httpCalls.length;
      const kReplayBad = makeFakeKeyAction<ObsOutputActionSettings>(`ctx-replay-${badAction}`, outAction.manifestId);
      await outAction.onWillAppear(makeWillAppearEvent(kReplayBad, { target: 'replay', action: badAction }));
      expect(kReplayBad.lastSvg()).toContain('NON SUPP.');
      await outAction.onKeyDown(makeKeyDownEvent(kReplayBad, { target: 'replay', action: badAction }));
      expect(kReplayBad.alertCount()).toBe(1);
      expect(httpCalls).toHaveLength(callsBefore);
    }

    outAction.dispose();
    runtime.dispose();
  });

  it('ObsMuteAction: gestisce stato sconosciuto, cursore eventi, risposta REST autorevole e reset su riconnessione', async () => {
    let toggleResult = true;
    const { runtime, sockets, httpCalls } = await createConnectedHarness({
      scopes: ['obs:control', 'events:read'],
      httpHandler: async (req) => {
        const path = new URL(req.url).pathname;
        const body = req.body ? JSON.parse(req.body) : undefined;
        if (path === '/api/ext/v1/obs/mute') {
          const muted = typeof body.muted === 'boolean' ? body.muted : toggleResult;
          toggleResult = !muted;
          return { status: 200, headers: {}, body: JSON.stringify({ ok: true, inputName: body.inputName, muted }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({}) };
      },
    });

    const muteAction = new ObsMuteAction(runtime);
    const key = makeFakeKeyAction<ObsMuteActionSettings>('ctx-mute', muteAction.manifestId);
    await muteAction.onWillAppear(makeWillAppearEvent(key, { inputName: 'Mic/Aux', mode: 'toggle' }));

    // Stato iniziale deve essere sconosciuto ("MUTE ?" / "Stato ignoto"), mai assunto muted/unmuted
    expect(key.lastSvg()).toContain('MUTE ?');
    expect(key.lastSvg()).toContain('Stato ignoto');

    // Evento live porta mute = true
    runtime.state.pushServerEvent({
      id: 'ev-mute-1',
      platform: 'obs',
      type: 'input_mute_changed',
      data: { inputName: 'Mic/Aux', muted: true },
    });
    expect(key.lastSvg()).toContain('MUTED');

    // Risposta REST autorevole più recente imposta muted = false
    await muteAction.onKeyDown(makeKeyDownEvent(key, { inputName: 'Mic/Aux', mode: 'unmute' }));
    expect(key.okCount()).toBe(1);
    expect(httpCalls.at(-1)?.body).toEqual({ inputName: 'Mic/Aux', muted: false });
    expect(key.lastSvg()).toContain('AUDIO ON');

    // Un successivo aggiornamento di stato non deve rigiocare il vecchio ev-mute-1 sovrascrivendo la risposta REST
    runtime.state.pushServerEvent({
      id: 'ev-unrelated-1',
      platform: 'obs',
      type: 'scene_changed',
      data: { scene: 'Game' },
    });
    expect(key.lastSvg()).toContain('AUDIO ON');

    // Toggle senza campo `muted` esplicito -> passa a MUTED
    await muteAction.onKeyDown(makeKeyDownEvent(key, { inputName: 'Mic/Aux', mode: 'toggle' }));
    expect(key.okCount()).toBe(2);
    expect(httpCalls.at(-1)?.body).toEqual({ inputName: 'Mic/Aux' });
    expect(key.lastSvg()).toContain('MUTED');

    // Disconnessione invalida lo stato mute della sessione
    sockets[0]!.close(1000, 'test_close');
    expect(key.lastSvg()).toContain('RETRY');

    // Nuova connessione con stessa keyId: ev-mute-1 precedente non viene riutilizzato
    await runtime.connectionManager.reconfigure(
      { baseUrl: 'http://127.0.0.1:8787', keyId: KEY_ID, allowInsecureLan: false },
      true,
    );
    expect(key.lastSvg()).toContain('MUTE ?');
    expect(key.lastSvg()).toContain('Stato ignoto');

    muteAction.dispose();
    runtime.dispose();
  });

  it('RunStreamForgeAction: valida id/argomenti, gestisce azioni mancanti/disabilitate e blocca segreti', async () => {
    const { runtime, httpCalls } = await createConnectedHarness();
    const runAction = new RunStreamForgeAction(runtime);

    // Argomento non valido (chiave vietata o valore oggetto) -> rifiuto prima del POST
    const kBadArgs = makeFakeKeyAction<RunActionSettings>('ctx-run-bad-args', runAction.manifestId);
    const badSettings = JSON.parse('{"actionId":"act-1","args":{"bad-key":"ok"}}') as Record<string, unknown>;
    await runAction.onWillAppear(makeWillAppearEvent(kBadArgs, badSettings));
    expect(kBadArgs.lastSvg()).toContain('Argomento non valido');
    const callsBeforeBad = httpCalls.length;
    await runAction.onKeyDown(makeKeyDownEvent(kBadArgs, badSettings));
    expect(kBadArgs.alertCount()).toBe(1);
    expect(httpCalls).toHaveLength(callsBeforeBad);

    // Chiave __proto__ vietata esplicitamente
    const protoSettings = JSON.parse('{"actionId":"act-1","args":{"__proto__":"pollute"}}') as Record<string, unknown>;
    await runAction.onDidReceiveSettings(makeDidReceiveSettingsEvent(kBadArgs, protoSettings));
    await runAction.onKeyDown(makeKeyDownEvent(kBadArgs, protoSettings));
    expect(kBadArgs.alertCount()).toBe(2);
    expect(httpCalls).toHaveLength(callsBeforeBad);

    // Azione non esistente nell'elenco caricato
    const kMissing = makeFakeKeyAction<RunActionSettings>('ctx-run-missing', runAction.manifestId);
    await runAction.onWillAppear(makeWillAppearEvent(kMissing, { actionId: 'does-not-exist' }));
    expect(kMissing.lastSvg()).toContain('ASSENTE');
    await runAction.onKeyDown(makeKeyDownEvent(kMissing, { actionId: 'does-not-exist' }));
    expect(kMissing.alertCount()).toBe(1);

    // Azione disabilitata
    const kDisabled = makeFakeKeyAction<RunActionSettings>('ctx-run-disabled', runAction.manifestId);
    await runAction.onWillAppear(makeWillAppearEvent(kDisabled, { actionId: 'act-off' }));
    expect(kDisabled.lastSvg()).toContain('DISATTIVA');
    await runAction.onKeyDown(makeKeyDownEvent(kDisabled, { actionId: 'act-off' }));
    expect(kDisabled.alertCount()).toBe(1);

    // Azione valida con args validi ed eventuali campi extra segreti ignorati e redatti
    const kValid = makeFakeKeyAction<RunActionSettings>('ctx-run-valid', runAction.manifestId);
    const validSettingsWithExtraSecret = {
      actionId: 'act-1',
      label: `Run ${SYNTHETIC_KEY}`,
      args: { target: 'alice', count: 2, silent: true },
      apiKey: SYNTHETIC_KEY,
      token: SYNTHETIC_BEARER,
    };
    await runAction.onWillAppear(makeWillAppearEvent(kValid, validSettingsWithExtraSecret));
    expect(kValid.lastSvg()).not.toContain(SYNTHETIC_KEY);
    expect(kValid.lastSvg()).not.toContain(SYNTHETIC_BEARER);
    expect(kValid.lastTitle()).not.toContain(SYNTHETIC_KEY);
    expect(inspect(runAction)).not.toContain(SYNTHETIC_KEY);

    await runAction.onKeyDown(makeKeyDownEvent(kValid, validSettingsWithExtraSecret));
    expect(kValid.okCount()).toBe(1);
    expect(httpCalls.at(-1)).toEqual({
      method: 'POST',
      path: '/api/ext/v1/actions/act-1/run',
      body: { args: { target: 'alice', count: 2, silent: true } },
    });

    // actionId vuoto ("") viene trattato come azione non configurata, non come ID malformato
    const kEmpty = makeFakeKeyAction<RunActionSettings>('ctx-run-empty', runAction.manifestId);
    await runAction.onWillAppear(makeWillAppearEvent(kEmpty, { actionId: '' }));
    expect(kEmpty.lastSvg()).toContain('Configura');
    expect(kEmpty.lastSvg()).toContain('Seleziona azione');
    expect(kEmpty.lastSvg()).not.toContain('ID azione non valido');
    const callsBeforeEmpty = httpCalls.length;
    await runAction.onKeyDown(makeKeyDownEvent(kEmpty, { actionId: '' }));
    expect(kEmpty.alertCount()).toBe(1);
    expect(httpCalls).toHaveLength(callsBeforeEmpty);

    runAction.dispose();
    runtime.dispose();
  });

  it('BaseAction: token in-flight dopo disappear/reappear e didReceiveSettings ignorato su contesto non visibile', async () => {
    const resolvers: (() => void)[] = [];
    const { runtime } = await createConnectedHarness({
      httpHandler: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/api/ext/v1/obs/scene') {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return { status: 200, headers: {}, body: JSON.stringify({ ok: true, sceneName: 'Game' }) };
        }
        if (path === '/api/ext/v1/status') {
          return { status: 200, headers: {}, body: JSON.stringify({ version: '0.4.0', uptimeSec: 1, modules: { enabled: [] }, integrations: [], obs: { connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false } }) };
        }
        if (path === '/api/ext/v1/obs/status') {
          return { status: 200, headers: {}, body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }) };
        }
        if (path === '/api/ext/v1/obs/scenes') {
          return { status: 200, headers: {}, body: JSON.stringify({ currentScene: 'Intro', scenes: [{ name: 'Intro', index: 0 }, { name: 'Game', index: 1 }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify([]) };
      },
    });

    const sceneAction = new ObsSceneAction(runtime);
    const subscribeSpy = vi.spyOn(runtime.state, 'subscribe');

    // didReceiveSettings per un contesto mai apparso non deve registrare contesti né sottoscriversi
    const orphanKey = makeFakeKeyAction<ObsSceneActionSettings>('ctx-orphan', sceneAction.manifestId);
    await sceneAction.onDidReceiveSettings(makeDidReceiveSettingsEvent(orphanKey, { sceneName: 'Game' }));
    expect(sceneAction.getVisibleContextCount()).toBe(0);
    expect(subscribeSpy).not.toHaveBeenCalled();

    // Race in-flight: req #1 -> disappear -> appear -> req #2 -> req #1 completa -> req #3 bloccata -> req #2 completa
    const key1 = makeFakeKeyAction<ObsSceneActionSettings>('ctx-race', sceneAction.manifestId);
    await sceneAction.onWillAppear(makeWillAppearEvent(key1, { sceneName: 'Game' }));
    const req1 = sceneAction.onKeyDown(makeKeyDownEvent(key1, { sceneName: 'Game' }));
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));

    await sceneAction.onWillDisappear(makeWillDisappearEvent(key1));
    await sceneAction.onWillAppear(makeWillAppearEvent(key1, { sceneName: 'Game' }));

    const req2 = sceneAction.onKeyDown(makeKeyDownEvent(key1, { sceneName: 'Game' }));
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    // Completa #1: non deve chiamare showOk/showAlert né sbloccare #2
    resolvers[0]!();
    await req1;
    expect(key1.okCount()).toBe(0);
    expect(key1.alertCount()).toBe(0);

    // Terza pressione deve essere ancora bloccata dal lock di #2
    await sceneAction.onKeyDown(makeKeyDownEvent(key1, { sceneName: 'Game' }));
    expect(resolvers).toHaveLength(2);

    // Completa #2: showOk chiamato una sola volta per la richiesta attiva
    resolvers[1]!();
    await req2;
    expect(key1.okCount()).toBe(1);
    expect(key1.alertCount()).toBe(0);

    sceneAction.dispose();
    runtime.dispose();
  });

  it('risposte REST obsolete dopo stop/reconfigure non contaminano stato condiviso o cache locale', async () => {
    let armDeferred = false;
    let newSessionMode = false;
    const pendingRest: { path: string; resolve: (res: HttpTransportResponse) => void }[] = [];

    const h = await createConnectedHarness({
      httpHandler: async (req) => {
        const path = new URL(req.url).pathname;
        if (armDeferred) {
          return new Promise<HttpTransportResponse>((resolve) => {
            pendingRest.push({ path, resolve });
          });
        }
        if (newSessionMode) {
          if (path === '/api/ext/v1/status') {
            return { status: 200, headers: {}, body: JSON.stringify({ version: '0.9.9-new', uptimeSec: 5, modules: { enabled: [] }, integrations: [], obs: { connected: true, status: 'connected', currentScene: 'NewScene', streaming: false, recording: false, recordingPaused: false, replayBuffer: false } }) };
          }
          if (path === '/api/ext/v1/obs/status') {
            return { status: 200, headers: {}, body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'NewScene', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }) };
          }
          if (path === '/api/ext/v1/obs/scenes') {
            return { status: 200, headers: {}, body: JSON.stringify({ currentScene: 'NewScene', scenes: [{ name: 'NewScene', index: 0 }] }) };
          }
          return { status: 200, headers: {}, body: JSON.stringify([]) };
        }
        if (path === '/api/ext/v1/status') {
          return { status: 200, headers: {}, body: JSON.stringify({ version: '0.4.0', uptimeSec: 1, modules: { enabled: [] }, integrations: [], obs: { connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false } }) };
        }
        if (path === '/api/ext/v1/obs/status') {
          return { status: 200, headers: {}, body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'Intro', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }) };
        }
        if (path === '/api/ext/v1/obs/scenes') {
          return { status: 200, headers: {}, body: JSON.stringify({ currentScene: 'Intro', scenes: [{ name: 'Intro', index: 0 }, { name: 'Game', index: 1 }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify([]) };
      },
    });

    const statusAction = new StreamForgeStatusAction(h.runtime);
    const sceneAction = new ObsSceneAction(h.runtime);
    const outputAction = new ObsOutputAction(h.runtime);
    const muteAction = new ObsMuteAction(h.runtime);

    const kStatus = makeFakeKeyAction<StatusActionSettings>('k-st', statusAction.manifestId);
    const kScene = makeFakeKeyAction<ObsSceneActionSettings>('k-sc', sceneAction.manifestId);
    const kOutput = makeFakeKeyAction<ObsOutputActionSettings>('k-out', outputAction.manifestId);
    const kMute = makeFakeKeyAction<ObsMuteActionSettings>('k-mu', muteAction.manifestId);

    await statusAction.onWillAppear(makeWillAppearEvent(kStatus));
    await sceneAction.onWillAppear(makeWillAppearEvent(kScene, { sceneName: 'Game' }));
    await outputAction.onWillAppear(makeWillAppearEvent(kOutput, { target: 'stream', action: 'start' }));
    await muteAction.onWillAppear(makeWillAppearEvent(kMute, { inputName: 'Mic/Aux', mode: 'mute' }));

    armDeferred = true;
    const pStatus = statusAction.onKeyDown(makeKeyDownEvent(kStatus));
    const pScene = sceneAction.onKeyDown(makeKeyDownEvent(kScene, { sceneName: 'Game' }));
    const pOutput = outputAction.onKeyDown(makeKeyDownEvent(kOutput, { target: 'stream', action: 'start' }));
    const pMute = muteAction.onKeyDown(makeKeyDownEvent(kMute, { inputName: 'Mic/Aux', mode: 'mute' }));

    await vi.waitFor(() => expect(pendingRest).toHaveLength(4));

    // Riconfigura verso una nuova sessione prima che le vecchie risposte arrivino
    armDeferred = false;
    newSessionMode = true;
    await h.runtime.connectionManager.reconfigure(
      { baseUrl: 'http://127.0.0.1:8787', keyId: KEY_ID, allowInsecureLan: false },
      true,
    );

    // Sblocca le vecchie risposte REST della sessione precedente
    for (const req of pendingRest) {
      if (req.path === '/api/ext/v1/status') {
        req.resolve({
          status: 200,
          headers: {},
          body: JSON.stringify({ version: '0.1.0-OLD', uptimeSec: 999, modules: { enabled: [] }, integrations: [], obs: { connected: true, status: 'connected', currentScene: 'OldScene', streaming: true, recording: true, recordingPaused: false, replayBuffer: false } }),
        });
      } else if (req.path === '/api/ext/v1/obs/scene') {
        req.resolve({ status: 200, headers: {}, body: JSON.stringify({ ok: true, sceneName: 'Game' }) });
      } else if (req.path === '/api/ext/v1/obs/output') {
        req.resolve({ status: 200, headers: {}, body: JSON.stringify({ ok: true, target: 'stream', action: 'start', active: true }) });
      } else if (req.path === '/api/ext/v1/obs/mute') {
        req.resolve({ status: 200, headers: {}, body: JSON.stringify({ ok: true, inputName: 'Mic/Aux', muted: true }) });
      }
    }

    await Promise.all([pStatus, pScene, pOutput, pMute]);

    // Nessun dato della vecchia sessione è stato scritto nello stato nuovo
    const snapAfter = h.runtime.state.getSnapshot();
    expect(snapAfter.obsStatus?.currentScene).toBe('NewScene');
    expect(snapAfter.obsStatus?.streaming).toBe(false);
    expect(snapAfter.serverStatus?.version).toBe('0.9.9-new');
    expect(kMute.lastSvg()).toContain('Sessione chiusa');
    h.runtime.state.setObsStatus(snapAfter.obsStatus!);
    expect(kMute.lastSvg()).toContain('MUTE ?');
    expect(kMute.lastSvg()).not.toContain('MUTED');

    statusAction.dispose();
    sceneAction.dispose();
    outputAction.dispose();
    muteAction.dispose();
    h.runtime.dispose();
  });

  it('pre-check scope mancanti su ObsOutputAction, ObsMuteAction e RunStreamForgeAction', async () => {
    // 1. ObsOutputAction: senza obs:read (render NO SCOPE) e con solo obs:read senza obs:control (onKeyDown alert)
    const hNoObsRead = await createConnectedHarness({ scopes: ['obs:control'] });
    const outNoRead = new ObsOutputAction(hNoObsRead.runtime);
    const kOut1 = makeFakeKeyAction<ObsOutputActionSettings>('k-out-noread', outNoRead.manifestId);
    await outNoRead.onWillAppear(makeWillAppearEvent(kOut1, { target: 'stream', action: 'toggle' }));
    expect(kOut1.lastSvg()).toContain('NO SCOPE');
    expect(kOut1.lastSvg()).toContain('obs:read');
    outNoRead.dispose();
    hNoObsRead.runtime.dispose();

    const hObsReadOnly = await createConnectedHarness({ scopes: ['obs:read'] });
    const outReadOnly = new ObsOutputAction(hObsReadOnly.runtime);
    const kOut2 = makeFakeKeyAction<ObsOutputActionSettings>('k-out-readonly', outReadOnly.manifestId);
    await outReadOnly.onWillAppear(makeWillAppearEvent(kOut2, { target: 'stream', action: 'toggle' }));
    expect(kOut2.lastSvg()).toContain('SOLO LETT.');
    expect(kOut2.lastSvg()).toContain('obs:control');
    const outCallsBefore = hObsReadOnly.httpCalls.length;
    await outReadOnly.onKeyDown(makeKeyDownEvent(kOut2, { target: 'stream', action: 'toggle' }));
    expect(kOut2.alertCount()).toBe(1);
    expect(hObsReadOnly.httpCalls).toHaveLength(outCallsBefore);
    outReadOnly.dispose();
    hObsReadOnly.runtime.dispose();

    // 2. ObsMuteAction senza obs:control
    const hNoMuteScope = await createConnectedHarness({ scopes: ['obs:read'] });
    const muteNoScope = new ObsMuteAction(hNoMuteScope.runtime);
    const kMuteNoScope = makeFakeKeyAction<ObsMuteActionSettings>('k-mute-noscope', muteNoScope.manifestId);
    await muteNoScope.onWillAppear(makeWillAppearEvent(kMuteNoScope, { inputName: 'Mic/Aux', mode: 'toggle' }));
    expect(kMuteNoScope.lastSvg()).toContain('NO SCOPE');
    expect(kMuteNoScope.lastSvg()).toContain('obs:control');
    const muteCallsBefore = hNoMuteScope.httpCalls.length;
    await muteNoScope.onKeyDown(makeKeyDownEvent(kMuteNoScope, { inputName: 'Mic/Aux', mode: 'toggle' }));
    expect(kMuteNoScope.alertCount()).toBe(1);
    expect(hNoMuteScope.httpCalls).toHaveLength(muteCallsBefore);
    muteNoScope.dispose();
    hNoMuteScope.runtime.dispose();

    // 3. RunStreamForgeAction senza actions:run
    const hNoRunScope = await createConnectedHarness({ scopes: ['actions:read'] });
    const runNoScope = new RunStreamForgeAction(hNoRunScope.runtime);
    const kRunNoScope = makeFakeKeyAction<RunActionSettings>('k-run-noscope', runNoScope.manifestId);
    await runNoScope.onWillAppear(makeWillAppearEvent(kRunNoScope, { actionId: 'act-1' }));
    expect(kRunNoScope.lastSvg()).toContain('NO SCOPE');
    expect(kRunNoScope.lastSvg()).toContain('actions:run');
    const runCallsBefore = hNoRunScope.httpCalls.length;
    await runNoScope.onKeyDown(makeKeyDownEvent(kRunNoScope, { actionId: 'act-1' }));
    expect(kRunNoScope.alertCount()).toBe(1);
    expect(hNoRunScope.httpCalls).toHaveLength(runCallsBefore);
    runNoScope.dispose();
    hNoRunScope.runtime.dispose();
  });
});
