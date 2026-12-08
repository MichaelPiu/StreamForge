import { Type } from 'typebox';
import type { WebSocket } from 'ws';
import {
  BRIDGE_CLOSE,
  BRIDGE_COMMAND_OPS,
  BRIDGE_EVENT_TYPES,
  BRIDGE_MEDIA_ACTIONS,
  BRIDGE_OP_PERMISSION,
  BRIDGE_PERMISSIONS,
  BRIDGE_PROTOCOL_VERSION,
  type BridgeAuditEntryDto,
  type BridgeClientMessage,
  type BridgeCommandOp,
  type BridgeEventType,
  type BridgePermission,
  type BridgeServerMessage,
} from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import type { Connector, ConnectorContext } from '../../core/integrations.ts';
import { HttpError } from '../../api/http.ts';
import { ulid } from '../../core/ids.ts';
import { stripReserved } from '../../core/origin.ts';
import type { AutomationEngine } from '../automation/engine.ts';
import { BRIDGE_MIGRATIONS } from './migrations.ts';
import { BridgeStore, toDeviceDto, type DeviceRecord } from './store.ts';

export { BRIDGE_MIGRATIONS };

const EVENT_TYPE_SET = new Set<string>(BRIDGE_EVENT_TYPES);
const OP_SET = new Set<string>(BRIDGE_COMMAND_OPS);
const MEDIA_ACTION_SET = new Set<string>(BRIDGE_MEDIA_ACTIONS);

const EVENT_RATE_LIMIT = 300;
const EVENT_RATE_WINDOW_MS = 60_000;
const WS_HANDSHAKE_LIMIT = 30;
const WS_AUTH_FAIL_LIMIT = 10;
const WS_RATE_WINDOW_MS = 60_000;
const AUTH_AUDIT_COOLDOWN_MS = 60_000;
const TOUCH_THROTTLE_MS = 30_000;
const DEFAULT_CMD_TIMEOUT_MS = 10_000;
const MAX_CMD_TIMEOUT_MS = 30_000;

interface ConnectedDevice {
  socket: WebSocket;
  deviceId: string;
  name: string;
  alive: boolean;
  localAllowlistOnly: boolean;
  lastTouchedAt: number;
}

interface PendingCmd {
  deviceId: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface BridgeActor {
  type: 'user' | 'system';
  id: string | null;
  source: string;
  ip?: string | null;
}

export interface BridgeModule extends AppModule {
  store: BridgeStore;
  connector: BridgeConnector;
  executeCommand(deviceRef: string | null, op: BridgeCommandOp, params: Record<string, unknown>, actor: BridgeActor, timeoutMs?: number): Promise<unknown>;
}

/** Valida e restringe rigorosamente i parametri di ciascun comando: nessun campo arbitrario viene inoltrato. */
function validateCommandParams(op: BridgeCommandOp, raw: Record<string, unknown>, device: DeviceRecord): Record<string, unknown> {
  const strOpt = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  switch (op) {
    case 'app.launch':
    case 'app.close': {
      const appId = strOpt(raw.appId, 40).toLowerCase();
      if (!appId) throw new HttpError(400, 'invalid_input', 'appId obbligatorio');
      if (!device.allowlist.some((a) => a.id === appId)) {
        throw new HttpError(403, 'not_allowlisted', `Applicazione "${appId}" non presente nella allowlist del dispositivo`);
      }
      return { appId };
    }
    case 'audio.get_volume': {
      const audioDevice = strOpt(raw.audioDevice ?? raw.device, 120);
      return audioDevice ? { device: audioDevice } : {};
    }
    case 'audio.set_volume': {
      const vol = typeof raw.volume === 'number' ? raw.volume : Number(raw.volume);
      if (!Number.isFinite(vol) || vol < 0 || vol > 100) throw new HttpError(400, 'invalid_input', 'Il volume deve essere un numero tra 0 e 100');
      const audioDevice = strOpt(raw.audioDevice ?? raw.device, 120);
      return { volume: Math.round(vol), ...(audioDevice ? { device: audioDevice } : {}) };
    }
    case 'audio.mute': {
      const m = raw.muted;
      const muted = m === 'toggle' ? 'toggle' : m === true || m === 'true' ? true : m === false || m === 'false' ? false : null;
      if (muted === null) throw new HttpError(400, 'invalid_input', 'muted deve essere true, false o "toggle"');
      const audioDevice = strOpt(raw.audioDevice ?? raw.device, 120);
      return { muted, ...(audioDevice ? { device: audioDevice } : {}) };
    }
    case 'audio.list_devices':
      return {};
    case 'audio.set_device': {
      const audioDevice = strOpt(raw.audioDevice ?? raw.device, 120);
      if (!audioDevice) throw new HttpError(400, 'invalid_input', 'Dispositivo audio obbligatorio');
      return { device: audioDevice };
    }
    case 'window.active':
    case 'window.list':
      return {};
    case 'window.focus': {
      const windowId = strOpt(raw.windowId, 64);
      const app = strOpt(raw.app, 120);
      const title = strOpt(raw.title, 200);
      if (!windowId && !app && !title) throw new HttpError(400, 'invalid_input', 'Specifica almeno windowId, app o title');
      return { ...(windowId ? { windowId } : {}), ...(app ? { app } : {}), ...(title ? { title } : {}) };
    }
    case 'media.control': {
      const action = strOpt(raw.action, 20);
      if (!MEDIA_ACTION_SET.has(action)) throw new HttpError(400, 'invalid_input', `Azione media non valida: "${action}"`);
      return { action };
    }
    case 'notify': {
      const title = strOpt(raw.title, 200);
      const body = strOpt(raw.body, 500);
      if (!title) throw new HttpError(400, 'invalid_input', 'Titolo notifica obbligatorio');
      return { title, ...(body ? { body } : {}) };
    }
    case 'speak': {
      const text = strOpt(raw.text, 500);
      const lang = strOpt(raw.lang, 20);
      if (!text) throw new HttpError(400, 'invalid_input', 'Testo obbligatorio');
      return { text, ...(lang ? { lang } : {}) };
    }
  }
}

/**
 * Connettore Desktop Bridge nell'Integration Registry: unifica lo stato del Bridge nel browser
 * (0.3.0) e dei dispositivi nativi collegati su /ws/bridge (0.4.0).
 */
export class BridgeConnector implements Connector {
  manifest = {
    id: 'bridge',
    name: 'Desktop Bridge',
    capabilities: [
      'events:midi',
      'events:voice',
      'events:hotkey',
      'events:gamepad',
      'events:os.window_changed',
      'events:os.app_started',
      'events:os.app_stopped',
      'events:os.idle',
      'events:os.audio_changed',
      'actions:bridge.notify',
      'actions:bridge.midi_out',
      'actions:bridge.speak',
      ...BRIDGE_COMMAND_OPS.filter((op) => op !== 'notify' && op !== 'speak').map((op) => `actions:bridge.${op.replace('.', '_')}`),
    ],
  };
  ctx: ConnectorContext | null = null;
  browserLastSeen = 0;
  browserFeatures: string[] = [];
  private browserTimer: NodeJS.Timeout | null = null;
  private nativeCount: () => number;
  private nativeNames: () => string[];
  private dispatchBrowser: (cmd: { op: 'notify' | 'midi_out' | 'speak'; params: Record<string, string | number> }) => void;
  private dispatchNative: (action: string, params: Record<string, unknown>) => Promise<unknown>;

  constructor(opts: {
    nativeCount: () => number;
    nativeNames: () => string[];
    dispatchBrowser: (cmd: { op: 'notify' | 'midi_out' | 'speak'; params: Record<string, string | number> }) => void;
    dispatchNative: (action: string, params: Record<string, unknown>) => Promise<unknown>;
  }) {
    this.nativeCount = opts.nativeCount;
    this.nativeNames = opts.nativeNames;
    this.dispatchBrowser = opts.dispatchBrowser;
    this.dispatchNative = opts.dispatchNative;
  }

  start(ctx: ConnectorContext) {
    this.ctx = ctx;
    this.syncStatus();
  }

  stop() {
    if (this.browserTimer) clearTimeout(this.browserTimer);
    this.browserTimer = null;
    this.browserLastSeen = 0;
  }

  syncStatus(): void {
    if (!this.ctx) return;
    const native = this.nativeCount();
    const browserOn = this.browserLastSeen > 0;
    if (native > 0 || browserOn) {
      const parts: string[] = [];
      if (native > 0) parts.push(`${native} ${native === 1 ? 'dispositivo' : 'dispositivi'}: ${this.nativeNames().join(', ')}`);
      if (browserOn) parts.push(this.browserFeatures.length ? `Browser (${this.browserFeatures.join(', ')})` : 'Browser');
      this.ctx.setStatus('connected', parts.join(' · '));
    } else {
      this.ctx.setStatus('disconnected', 'Collega il Desktop Bridge o apri la pagina Bridge sul PC');
    }
  }

  /** Ogni heartbeat del Bridge nel browser riarma un solo timeout (nessun timer a riposo). */
  heartbeat(features: string[]) {
    this.browserLastSeen = Date.now();
    this.browserFeatures = features;
    if (this.browserTimer) clearTimeout(this.browserTimer);
    this.browserTimer = setTimeout(() => {
      this.browserTimer = null;
      this.browserLastSeen = 0;
      this.syncStatus();
    }, 45_000);
    this.browserTimer.unref();
    this.syncStatus();
  }

  info() {
    const parts = [...this.nativeNames(), ...this.browserFeatures];
    return { account: parts.length ? parts.join(', ') : null, configured: true };
  }

  async invoke(action: string, p: Record<string, unknown>) {
    if (action === 'bridge.midi_out') {
      const params: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(p)) if (typeof v === 'string' || typeof v === 'number') params[k] = typeof v === 'string' ? v.slice(0, 1000) : v;
      this.dispatchBrowser({ op: 'midi_out', params });
      return { sent: true };
    }
    if (action === 'bridge.notify' || action === 'bridge.speak') {
      const op = action.replace('bridge.', '') as 'notify' | 'speak';
      const hasExplicitDevice = typeof p.device === 'string' && p.device.trim().length > 0;
      if (hasExplicitDevice || this.nativeCount() > 0) {
        // Instradamento deterministico: se è collegato un Bridge nativo (o indicato un dispositivo),
        // invia solo al Bridge nativo senza duplicare sul browser e senza sopprimere gli errori.
        return this.dispatchNative(action, p);
      }
      const params: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(p)) if (typeof v === 'string' || typeof v === 'number') params[k] = typeof v === 'string' ? v.slice(0, 1000) : v;
      this.dispatchBrowser({ op, params });
      return { sent: true };
    }
    return this.dispatchNative(action, p);
  }
}

export function bridgeModule(ctx: AppContext, deps: { automation: AutomationEngine; enabled: () => boolean }): BridgeModule {
  const { automation } = deps;
  const isEnabled = deps.enabled;
  const store = new BridgeStore(ctx.db);
  const connected = new Map<string, ConnectedDevice>();
  const pending = new Map<string, PendingCmd>();
  const eventWindows = new Map<string, number[]>();
  const handshakeWindows = new Map<string, number[]>();
  const authFailWindows = new Map<string, number[]>();
  const authAuditThrottle = new Map<string, { at: number; suppressed: number }>();
  let pingTask: { cancel(): void } | null = null;

  const sendWs = (ws: WebSocket, msg: BridgeServerMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  const allowWindow = (map: Map<string, number[]>, key: string, limit: number, windowMs: number): boolean => {
    const now = Date.now();
    const list = (map.get(key) ?? []).filter((t) => now - t < windowMs);
    if (list.length >= limit) {
      map.set(key, list);
      return false;
    }
    list.push(now);
    map.set(key, list);
    for (const [k, v] of map) if (!v.length || now - v[v.length - 1]! >= windowMs) map.delete(k);
    return true;
  };

  const allowEvent = (deviceId: string): boolean => allowWindow(eventWindows, deviceId, EVENT_RATE_LIMIT, EVENT_RATE_WINDOW_MS);

  const recordAuthRejected = (ip: string, target: string | null, reason: string): void => {
    const now = Date.now();
    const key = `${ip}|${reason}|${target ?? ''}`;
    const prev = authAuditThrottle.get(key);
    if (prev && now - prev.at < AUTH_AUDIT_COOLDOWN_MS) {
      prev.suppressed++;
      return;
    }
    const suppressed = prev?.suppressed ?? 0;
    authAuditThrottle.set(key, { at: now, suppressed: 0 });
    for (const [k, v] of authAuditThrottle) if (now - v.at >= AUTH_AUDIT_COOLDOWN_MS * 2) authAuditThrottle.delete(k);
    ctx.audit.record({
      actorType: 'anonymous',
      action: 'bridge.auth_rejected',
      target,
      details: { reason, ...(suppressed > 0 ? { suppressed } : {}) },
      ip,
    });
  };

  const rejectPendingFor = (deviceId: string, reason: string) => {
    for (const [id, p] of pending) {
      if (p.deviceId !== deviceId) continue;
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new HttpError(409, 'disconnected', reason));
    }
  };

  const syncPing = () => {
    if (connected.size && !pingTask) {
      pingTask = ctx.scheduler.every('bridge', 'ws-ping', 30_000, () => {
        const now = Date.now();
        for (const [id, c] of connected) {
          if (!c.alive) {
            c.socket.terminate();
            connected.delete(id);
            rejectPendingFor(id, 'Dispositivo non raggiungibile (timeout ping)');
            continue;
          }
          c.alive = false;
          sendWs(c.socket, { type: 'ping', t: now });
          c.socket.ping();
        }
        if (!connected.size && pingTask) {
          pingTask.cancel();
          pingTask = null;
        }
        connector.syncStatus();
      });
    } else if (!connected.size && pingTask) {
      pingTask.cancel();
      pingTask = null;
    }
  };

  const auditBridge = (actor: BridgeActor, action: string, target: string | null, details?: Record<string, unknown>) => {
    ctx.audit.record({ actorType: actor.type, actorId: actor.id, action, target, details, ip: actor.ip ?? null });
  };

  const executeCommand = async (
    deviceRef: string | null,
    op: BridgeCommandOp,
    rawParams: Record<string, unknown>,
    actor: BridgeActor,
    timeoutMs = DEFAULT_CMD_TIMEOUT_MS,
  ): Promise<unknown> => {
    if (!OP_SET.has(op)) throw new HttpError(400, 'invalid_op', `Operazione sconosciuta: ${String(op)}`);
    const requiredPerm: BridgePermission = BRIDGE_OP_PERMISSION[op];
    let device: DeviceRecord | null = null;
    let conn: ConnectedDevice | undefined;

    if (deviceRef && deviceRef.trim()) {
      device = store.getDeviceByIdOrName(deviceRef);
      if (!device) throw new HttpError(404, 'not_found', `Dispositivo Bridge "${deviceRef}" non trovato`);
      if (device.revokedAt) {
        auditBridge(actor, 'bridge.command_denied', device.id, { deviceName: device.name, op, reason: 'revoked', source: actor.source });
        throw new HttpError(403, 'revoked', `Il dispositivo "${device.name}" è stato revocato`);
      }
      conn = connected.get(device.id);
      if (!conn || conn.socket.readyState !== conn.socket.OPEN) {
        throw new HttpError(409, 'disconnected', `Il dispositivo "${device.name}" non è collegato`);
      }
    } else {
      // Selezione automatica: primo dispositivo collegato, non revocato, con il permesso (e l'app in allowlist se app.*).
      const connectedIds = [...connected.keys()];
      if (!connectedIds.length) throw new HttpError(409, 'disconnected', 'Nessun dispositivo Desktop Bridge collegato');
      const requestedApp = (op === 'app.launch' || op === 'app.close') && typeof rawParams.appId === 'string' ? rawParams.appId.trim().toLowerCase() : null;
      let firstActive: DeviceRecord | null = null;
      for (const id of connectedIds) {
        const d = store.getDevice(id);
        if (!d || d.revokedAt) continue;
        if (!firstActive) firstActive = d;
        if (!d.permissions.includes(requiredPerm)) continue;
        if (requestedApp && !d.allowlist.some((a) => a.id === requestedApp)) continue;
        device = d;
        conn = connected.get(id);
        break;
      }
      if (!device) {
        // Nessuno soddisfa il requisito: segnala il motivo preciso (permesso o allowlist) sul primo dispositivo attivo.
        device = firstActive;
        if (!device) throw new HttpError(409, 'disconnected', 'Nessun dispositivo Desktop Bridge attivo');
        conn = connected.get(device.id);
      }
    }

    if (!device.permissions.includes(requiredPerm)) {
      auditBridge(actor, 'bridge.command_denied', device.id, { deviceName: device.name, op, reason: 'permission_denied', required: requiredPerm, source: actor.source });
      throw new HttpError(403, 'permission_denied', `Il dispositivo "${device.name}" non ha il permesso ${requiredPerm}`);
    }

    let cleanParams: Record<string, unknown>;
    try {
      cleanParams = validateCommandParams(op, rawParams, device);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'not_allowlisted') {
        auditBridge(actor, 'bridge.command_denied', device.id, {
          deviceName: device.name,
          op,
          appId: typeof rawParams.appId === 'string' ? rawParams.appId.slice(0, 60) : undefined,
          reason: 'not_allowlisted',
          source: actor.source,
        });
      }
      throw err;
    }

    if (!conn || conn.socket.readyState !== conn.socket.OPEN) {
      throw new HttpError(409, 'disconnected', `Il dispositivo "${device.name}" non è collegato`);
    }

    const cmdId = ulid();
    const boundedTimeout = Math.min(Math.max(Math.trunc(timeoutMs), 500), MAX_CMD_TIMEOUT_MS);
    const targetDevice = device;
    const targetConn = conn;
    const appId = typeof cleanParams.appId === 'string' ? cleanParams.appId : undefined;

    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(cmdId);
          reject(new HttpError(504, 'timeout', `Timeout comando ${op} su "${targetDevice.name}"`));
        }, boundedTimeout);
        timer.unref();
        pending.set(cmdId, { deviceId: targetDevice.id, resolve, reject, timer });
        sendWs(targetConn.socket, { type: 'cmd', id: cmdId, op, params: cleanParams });
      });
      auditBridge(actor, 'bridge.command', targetDevice.id, { deviceName: targetDevice.name, op, ...(appId ? { appId } : {}), ok: true, source: actor.source });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      auditBridge(actor, 'bridge.command', targetDevice.id, { deviceName: targetDevice.name, op, ...(appId ? { appId } : {}), ok: false, error: message.slice(0, 200), source: actor.source });
      throw err;
    }
  };

  const opFromSubAction = (action: string): BridgeCommandOp => {
    const map: Record<string, BridgeCommandOp> = {
      'bridge.notify': 'notify',
      'bridge.speak': 'speak',
      'bridge.app_launch': 'app.launch',
      'bridge.app_close': 'app.close',
      'bridge.audio_get_volume': 'audio.get_volume',
      'bridge.audio_set_volume': 'audio.set_volume',
      'bridge.audio_mute': 'audio.mute',
      'bridge.audio_list_devices': 'audio.list_devices',
      'bridge.audio_set_device': 'audio.set_device',
      'bridge.window_active': 'window.active',
      'bridge.window_list': 'window.list',
      'bridge.window_focus': 'window.focus',
      'bridge.media_control': 'media.control',
    };
    const op = map[action];
    if (!op) throw new HttpError(400, 'invalid_op', `Azione Bridge sconosciuta: ${action}`);
    return op;
  };

  const connector = new BridgeConnector({
    nativeCount: () => connected.size,
    nativeNames: () => [...connected.values()].map((c) => c.name),
    dispatchBrowser: (command) => ctx.adminHub.broadcast({ type: 'bridge', command }),
    dispatchNative: (action, params) => {
      const op = opFromSubAction(action);
      const { device, ...rest } = params;
      const deviceRef = typeof device === 'string' ? device : null;
      return executeCommand(deviceRef, op, rest, { type: 'system', id: null, source: 'automation' });
    },
  });

  const revokeActiveSocket = (deviceId: string, code: number, reason: string) => {
    const c = connected.get(deviceId);
    rejectPendingFor(deviceId, 'Dispositivo revocato');
    if (c) {
      connected.delete(deviceId);
      sendWs(c.socket, { type: 'error', code: 'revoked', message: 'Dispositivo revocato' });
      c.socket.close(code, reason);
      syncPing();
      connector.syncStatus();
    }
  };

  const appEntrySchema = Type.Object(
    {
      id: Type.String({ minLength: 1, maxLength: 40 }),
      name: Type.String({ minLength: 1, maxLength: 80 }),
      executable: Type.String({ minLength: 1, maxLength: 512 }),
      args: Type.Optional(Type.Array(Type.String({ maxLength: 256 }), { maxItems: 16 })),
      processName: Type.Optional(Type.String({ maxLength: 80 })),
    },
    { additionalProperties: false },
  );

  const permSchema = Type.Array(Type.Union(BRIDGE_PERMISSIONS.map((p) => Type.Literal(p))), { maxItems: BRIDGE_PERMISSIONS.length });

  return {
    name: 'bridge',
    dependsOn: ['auth', 'automation'],
    migrations: BRIDGE_MIGRATIONS,
    store,
    connector,
    executeCommand,

    init() {
      const { app, guards, integrations } = ctx;
      const enabled = isEnabled();
      if (enabled) integrations.register(connector);
      else integrations.markDisabled('bridge', 'Desktop Bridge');

      // --- Sub-action Desktop Bridge (registrate sempre quando il modulo è attivo) ---
      if (enabled) {
        const inv = (action: string, params: Record<string, unknown>) => integrations.invoke('bridge', action, params);
        for (const op of ['notify', 'midi_out', 'speak'] as const) {
          automation.register(`bridge.${op}`, async (c, p) => {
            const params: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(p)) params[k] = typeof v === 'string' ? c.sub(v) : v;
            await inv(`bridge.${op}`, params);
          });
        }
        automation.register('bridge.app_launch', async (c, p) => {
          await inv('bridge.app_launch', { device: c.sub(p.device), appId: c.sub(p.appId) });
        });
        automation.register('bridge.app_close', async (c, p) => {
          await inv('bridge.app_close', { device: c.sub(p.device), appId: c.sub(p.appId) });
        });
        automation.register('bridge.audio_get_volume', async (c, p) => {
          const r = await inv('bridge.audio_get_volume', { device: c.sub(p.device), audioDevice: c.sub(p.audioDevice) });
          const into = c.sub(p.into) || 'bridgeAudio';
          c.args.set(into, r);
        });
        automation.register('bridge.audio_set_volume', async (c, p) => {
          await inv('bridge.audio_set_volume', { device: c.sub(p.device), volume: c.num(p.volume, 50), audioDevice: c.sub(p.audioDevice) });
        });
        automation.register('bridge.audio_mute', async (c, p) => {
          await inv('bridge.audio_mute', { device: c.sub(p.device), muted: p.muted ?? 'toggle', audioDevice: c.sub(p.audioDevice) });
        });
        automation.register('bridge.audio_list_devices', async (c, p) => {
          const r = await inv('bridge.audio_list_devices', { device: c.sub(p.device) });
          const into = c.sub(p.into) || 'bridgeAudioDevices';
          c.args.set(into, r);
        });
        automation.register('bridge.audio_set_device', async (c, p) => {
          await inv('bridge.audio_set_device', { device: c.sub(p.device), audioDevice: c.sub(p.audioDevice) });
        });
        automation.register('bridge.window_active', async (c, p) => {
          const r = await inv('bridge.window_active', { device: c.sub(p.device) });
          const into = c.sub(p.into) || 'bridgeWindow';
          c.args.set(into, r);
        });
        automation.register('bridge.window_list', async (c, p) => {
          const r = await inv('bridge.window_list', { device: c.sub(p.device) });
          const into = c.sub(p.into) || 'bridgeWindows';
          c.args.set(into, r);
        });
        automation.register('bridge.window_focus', async (c, p) => {
          await inv('bridge.window_focus', { device: c.sub(p.device), windowId: c.sub(p.windowId), app: c.sub(p.app), title: c.sub(p.title) });
        });
        automation.register('bridge.media_control', async (c, p) => {
          await inv('bridge.media_control', { device: c.sub(p.device), action: c.sub(p.action) || 'play_pause' });
        });
      } else {
        automation.markUnavailable('bridge.', 'Il modulo «Desktop Bridge» è disattivato');
      }

      // --- Bridge nel browser (retrocompatibilità 0.3.0) ----------------------------
      app.post(
        '/api/v1/bridge/heartbeat',
        { preHandler: guards.mutate, schema: { body: Type.Object({ features: Type.Array(Type.String({ maxLength: 20 }), { maxItems: 10 }) }, { additionalProperties: false }) } },
        async (req) => {
          connector.heartbeat((req.body as { features: string[] }).features);
          return { ok: true };
        },
      );
      app.post(
        '/api/v1/bridge/event',
        {
          preHandler: guards.mutate,
          config: { rateLimit: { max: 300, timeWindow: '1 minute' } },
          schema: {
            body: Type.Object(
              {
                type: Type.Union([Type.Literal('midi'), Type.Literal('voice'), Type.Literal('hotkey'), Type.Literal('gamepad')]),
                data: Type.Record(Type.String({ maxLength: 20 }), Type.Union([Type.String({ maxLength: 200 }), Type.Number(), Type.Boolean()])),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const b = req.body as { type: string; data: Record<string, unknown> };
          connector.heartbeat(connector.browserFeatures);
          ctx.bus.publish({
            platform: 'bridge',
            type: b.type,
            user: { id: req.session!.user.id, login: req.session!.user.username, displayName: req.session!.user.username },
            data: stripReserved(b.data),
          });
          return { ok: true };
        },
      );

      // --- Gestione dispositivi, abbinamento, permessi, allowlist, revoca, audit ----
      app.get('/api/v1/bridge/devices', { preHandler: guards.auth }, async () =>
        store.listDevices().map((d) => {
          const c = connected.get(d.id);
          return toDeviceDto(d, { connected: !!c && c.socket.readyState === c.socket.OPEN, localAllowlistOnly: c?.localAllowlistOnly ?? false });
        }),
      );

      app.patch(
        '/api/v1/bridge/devices/:id',
        {
          preHandler: guards.mutate,
          schema: {
            params: Type.Object({ id: Type.String({ maxLength: 40 }) }),
            body: Type.Object(
              {
                name: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
                permissions: Type.Optional(permSchema),
                allowlist: Type.Optional(Type.Array(appEntrySchema, { maxItems: 50 })),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const { id } = req.params as { id: string };
          const b = req.body as { name?: string; permissions?: BridgePermission[]; allowlist?: unknown[] };
          const updated = store.updateDevice(id, b);
          if (!updated) throw new HttpError(404, 'not_found', 'Dispositivo non trovato');
          const c = connected.get(id);
          if (c) {
            c.name = updated.name;
            sendWs(c.socket, { type: 'policy', permissions: updated.permissions, allowlist: updated.allowlist });
            connector.syncStatus();
          }
          auditBridge(
            { type: 'user', id: req.session!.user.id, source: 'dashboard', ip: req.ip },
            'bridge.device_updated',
            updated.id,
            { name: updated.name, permissions: updated.permissions, allowlistCount: updated.allowlist.length },
          );
          ctx.adminHub.broadcast({ type: 'bridge_device', topic: 'updated', deviceId: updated.id });
          return toDeviceDto(updated, { connected: !!c && c.socket.readyState === c.socket.OPEN, localAllowlistOnly: c?.localAllowlistOnly ?? false });
        },
      );

      app.post(
        '/api/v1/bridge/devices/:id/revoke',
        { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } },
        async (req) => {
          const { id } = req.params as { id: string };
          const revoked = store.revokeDevice(id);
          if (!revoked) throw new HttpError(404, 'not_found', 'Dispositivo non trovato');
          revokeActiveSocket(id, BRIDGE_CLOSE.revoked, 'device_revoked');
          auditBridge({ type: 'user', id: req.session!.user.id, source: 'dashboard', ip: req.ip }, 'bridge.device_revoked', revoked.id, { name: revoked.name });
          ctx.adminHub.broadcast({ type: 'bridge_device', topic: 'revoked', deviceId: revoked.id });
          return toDeviceDto(revoked, { connected: false, localAllowlistOnly: false });
        },
      );

      app.delete(
        '/api/v1/bridge/devices/:id',
        { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } },
        async (req) => {
          const { id } = req.params as { id: string };
          const existing = store.getDevice(id);
          if (!existing) throw new HttpError(404, 'not_found', 'Dispositivo non trovato');
          revokeActiveSocket(id, BRIDGE_CLOSE.revoked, 'device_deleted');
          store.deleteDevice(id);
          auditBridge({ type: 'user', id: req.session!.user.id, source: 'dashboard', ip: req.ip }, 'bridge.device_deleted', id, { name: existing.name });
          ctx.adminHub.broadcast({ type: 'bridge_device', topic: 'revoked', deviceId: id });
          return { ok: true };
        },
      );

      app.post(
        '/api/v1/bridge/devices/:id/command',
        {
          preHandler: guards.mutate,
          config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
          schema: {
            params: Type.Object({ id: Type.String({ maxLength: 40 }) }),
            body: Type.Object(
              {
                op: Type.Union(BRIDGE_COMMAND_OPS.map((o) => Type.Literal(o))),
                params: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Unknown())),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const { id } = req.params as { id: string };
          const b = req.body as { op: BridgeCommandOp; params?: Record<string, unknown> };
          const data = await executeCommand(id, b.op, b.params ?? {}, { type: 'user', id: req.session!.user.id, source: 'dashboard', ip: req.ip });
          return { ok: true, data };
        },
      );

      app.get('/api/v1/bridge/pairings', { preHandler: guards.auth }, async () => store.listPairings());

      app.post(
        '/api/v1/bridge/pairings',
        {
          preHandler: guards.mutate,
          config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
          schema: {
            body: Type.Object(
              {
                name: Type.String({ minLength: 1, maxLength: 60 }),
                permissions: Type.Optional(permSchema),
                allowlist: Type.Optional(Type.Array(appEntrySchema, { maxItems: 50 })),
                ttlSec: Type.Optional(Type.Integer({ minimum: 30, maximum: 900 })),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req, reply) => {
          const b = req.body as { name: string; permissions?: BridgePermission[]; allowlist?: unknown[]; ttlSec?: number };
          const { pairing, code } = store.createPairing({ ...b, createdBy: req.session!.user.id });
          auditBridge(
            { type: 'user', id: req.session!.user.id, source: 'dashboard', ip: req.ip },
            'bridge.pairing_created',
            pairing.id,
            { name: pairing.name, permissions: pairing.permissions, allowlistCount: pairing.allowlist.length },
          );
          return reply.code(201).header('Cache-Control', 'no-store').send({ pairing, code });
        },
      );

      app.delete(
        '/api/v1/bridge/pairings/:id',
        { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } },
        async (req) => {
          const { id } = req.params as { id: string };
          const ok = store.deletePairing(id);
          if (!ok) throw new HttpError(404, 'not_found', 'Abbinamento non trovato');
          auditBridge({ type: 'user', id: req.session!.user.id, source: 'dashboard', ip: req.ip }, 'bridge.pairing_deleted', id);
          return { ok: true };
        },
      );

      app.get('/api/v1/bridge/audit', { preHandler: guards.auth }, async () => {
        const rows = ctx.db.all<{ id: string; at: string; actor_type: string; actor_id: string | null; action: string; target: string | null; details: string | null; ip: string | null }>(
          "SELECT * FROM audit_log WHERE action LIKE 'bridge.%' ORDER BY id DESC LIMIT 100",
        );
        return rows.map(
          (r): BridgeAuditEntryDto => ({
            id: r.id,
            at: r.at,
            actorType: r.actor_type,
            actorId: r.actor_id,
            action: r.action,
            target: r.target,
            details: r.details ? (JSON.parse(r.details) as Record<string, unknown>) : null,
            ip: r.ip,
          }),
        );
      });

      // --- Endpoint di abbinamento chiamato dal servizio Desktop Bridge sul PC -------
      app.post(
        '/api/bridge/v1/pair',
        {
          config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
          schema: {
            body: Type.Object(
              {
                code: Type.String({ minLength: 10, maxLength: 150 }),
                platform: Type.Union([Type.Literal('darwin'), Type.Literal('win32'), Type.Literal('linux')]),
                hostname: Type.String({ minLength: 1, maxLength: 120 }),
                version: Type.String({ minLength: 1, maxLength: 40 }),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req, reply) => {
          if (!enabled) throw new HttpError(404, 'module_disabled', 'Modulo disattivato');
          const b = req.body as { code: string; platform: 'darwin' | 'win32' | 'linux'; hostname: string; version: string };
          try {
            const { device, token } = store.consumePairing(b.code, { platform: b.platform, hostname: b.hostname, version: b.version });
            ctx.audit.record({
              actorType: 'system',
              action: 'bridge.device_paired',
              target: device.id,
              details: { name: device.name, platform: device.platform, hostname: device.hostname, version: device.version },
              ip: req.ip,
            });
            ctx.adminHub.broadcast({ type: 'bridge_device', topic: 'paired', deviceId: device.id });
            return reply.code(201).header('Cache-Control', 'no-store').send({
              deviceId: device.id,
              name: device.name,
              token,
              permissions: device.permissions,
              allowlist: device.allowlist,
            });
          } catch (err) {
            ctx.audit.record({
              actorType: 'anonymous',
              action: 'bridge.pair_failed',
              details: { reason: err instanceof HttpError ? err.code : 'error', platform: b.platform },
              ip: req.ip,
            });
            throw err;
          }
        },
      );

      // --- Canale WebSocket autenticato in uscita dal PC (/ws/bridge) ---------------
      app.get(
        '/ws/bridge',
        {
          websocket: true,
          preValidation: async (req, reply) => {
            if (!enabled) return reply.code(404).send({ statusCode: 404, error: 'module_disabled', message: 'Modulo disattivato' });
            // Il Desktop Bridge nativo non invia mai Origin: rifiutare Origin impedisce
            // connessioni cross-site da pagine browser. Non costituisce autenticazione.
            if (req.headers.origin) {
              return reply.code(403).send({ statusCode: 403, error: 'origin_not_allowed', message: 'Origine browser non ammessa su /ws/bridge' });
            }
            if (!allowWindow(handshakeWindows, req.ip, WS_HANDSHAKE_LIMIT, WS_RATE_WINDOW_MS)) {
              return reply.code(429).send({ statusCode: 429, error: 'rate_limited', message: 'Troppi tentativi di connessione Desktop Bridge' });
            }
          },
        },
        (socket, req) => {
          if (!enabled) {
            socket.close(BRIDGE_CLOSE.protocol, 'module_disabled');
            return;
          }
          let deviceId: string | null = null;
          const authTimer = setTimeout(() => socket.close(BRIDGE_CLOSE.invalidToken, 'auth_timeout'), 5000);
          authTimer.unref();

          socket.on('message', (raw, bin) => {
            let m: BridgeClientMessage;
            try {
              if (bin) throw new Error('binary');
              m = JSON.parse(String(raw)) as BridgeClientMessage;
            } catch {
              socket.close(BRIDGE_CLOSE.protocol, 'bad_message');
              return;
            }

            if (!deviceId) {
              if (m.type !== 'hello' || m.protocol !== BRIDGE_PROTOCOL_VERSION || typeof m.token !== 'string') {
                sendWs(socket, { type: 'error', code: 'protocol', message: 'Handshake hello non valido' });
                socket.close(BRIDGE_CLOSE.protocol, 'bad_hello');
                return;
              }
              const curFails = (authFailWindows.get(req.ip) ?? []).filter((t) => Date.now() - t < WS_RATE_WINDOW_MS);
              if (curFails.length >= WS_AUTH_FAIL_LIMIT) {
                recordAuthRejected(req.ip, null, 'rate_limited');
                sendWs(socket, { type: 'error', code: 'rate_limited', message: 'Troppi tentativi di autenticazione falliti' });
                socket.close(BRIDGE_CLOSE.rateLimited, 'rate_limited');
                return;
              }
              const verified = store.verifyDeviceToken(m.token);
              if (verified.status !== 'ok') {
                const isRevoked = verified.status === 'revoked';
                const withinFailLimit = allowWindow(authFailWindows, req.ip, WS_AUTH_FAIL_LIMIT, WS_RATE_WINDOW_MS);
                recordAuthRejected(req.ip, isRevoked ? verified.device.id : null, withinFailLimit ? verified.status : 'rate_limited');
                if (!withinFailLimit) {
                  sendWs(socket, { type: 'error', code: 'rate_limited', message: 'Troppi tentativi di autenticazione falliti' });
                  socket.close(BRIDGE_CLOSE.rateLimited, 'rate_limited');
                  return;
                }
                sendWs(socket, { type: 'error', code: isRevoked ? 'revoked' : 'invalid_token', message: isRevoked ? 'Dispositivo revocato' : 'Token non valido' });
                socket.close(isRevoked ? BRIDGE_CLOSE.revoked : BRIDGE_CLOSE.invalidToken, verified.status);
                return;
              }
              clearTimeout(authTimer);
              const dev = verified.device;
              const prev = connected.get(dev.id);
              if (prev) {
                rejectPendingFor(dev.id, 'Connessione sostituita da una nuova sessione');
                connected.delete(dev.id);
                prev.socket.close(BRIDGE_CLOSE.replaced, 'replaced');
              }
              const platform = m.platform === 'darwin' || m.platform === 'win32' || m.platform === 'linux' ? m.platform : undefined;
              const hostname = typeof m.hostname === 'string' ? m.hostname.slice(0, 120) : undefined;
              const version = typeof m.version === 'string' ? m.version.slice(0, 40) : undefined;
              store.touchDevice(dev.id, { platform, hostname, version });

              deviceId = dev.id;
              connected.set(dev.id, { socket, deviceId: dev.id, name: dev.name, alive: true, localAllowlistOnly: m.localAllowlistOnly === true, lastTouchedAt: Date.now() });
            syncPing();
            connector.syncStatus();
            sendWs(socket, {
              type: 'welcome',
              protocol: BRIDGE_PROTOCOL_VERSION,
              deviceId: dev.id,
              name: dev.name,
              permissions: dev.permissions,
              allowlist: dev.allowlist,
              serverVersion: ctx.config.version,
            });
            ctx.audit.record({
              actorType: 'system',
              action: 'bridge.device_connected',
              target: dev.id,
              details: { name: dev.name, platform: platform ?? dev.platform, version: version ?? dev.version, localAllowlistOnly: m.localAllowlistOnly === true },
              ip: req.ip,
            });
            ctx.adminHub.broadcast({ type: 'bridge_device', topic: 'connected', deviceId: dev.id });
            return;
          }

          const entry = connected.get(deviceId);
          if (!entry || entry.socket !== socket) return;
          entry.alive = true;

          if (m.type === 'pong') return;

          if (m.type === 'result' && typeof m.id === 'string') {
            const p = pending.get(m.id);
            if (!p || p.deviceId !== deviceId) return;
            clearTimeout(p.timer);
            pending.delete(m.id);
            if (m.ok) p.resolve(m.data ?? {});
            else p.reject(new HttpError(m.code === 'permission_denied' || m.code === 'not_allowlisted' ? 403 : 502, m.code ?? 'bridge_error', m.error ?? 'Errore del Desktop Bridge'));
            return;
          }

          if (m.type === 'event') {
            const fresh = store.getDevice(deviceId);
            if (!fresh || fresh.revokedAt) {
              revokeActiveSocket(deviceId, BRIDGE_CLOSE.revoked, 'device_revoked');
              return;
            }
            if (!fresh.permissions.includes('events:emit')) {
              sendWs(socket, { type: 'error', code: 'permission_denied', message: 'Permesso events:emit mancante' });
              return;
            }
            if (!allowEvent(deviceId)) {
              sendWs(socket, { type: 'error', code: 'rate_limited', message: 'Limite di 300 eventi/min superato' });
              return;
            }
            const evType = m.eventType;
            if (typeof evType !== 'string' || !EVENT_TYPE_SET.has(evType)) {
              sendWs(socket, { type: 'error', code: 'invalid_event', message: `Tipo evento non ammesso: ${String(evType)}` });
              return;
            }
            const rawData = m.data && typeof m.data === 'object' && !Array.isArray(m.data) ? m.data : {};
            const cleanData: Record<string, string | number | boolean> = {};
            for (const [k, v] of Object.entries(stripReserved(rawData)).slice(0, 20)) {
              if (!/^[A-Za-z_][\w.-]{0,39}$/.test(k)) continue;
              if (typeof v === 'string') cleanData[k] = v.slice(0, 256);
              else if (typeof v === 'number' && Number.isFinite(v)) cleanData[k] = v;
              else if (typeof v === 'boolean') cleanData[k] = v;
            }
            const now = Date.now();
            if (now - entry.lastTouchedAt >= TOUCH_THROTTLE_MS) {
              entry.lastTouchedAt = now;
              store.touchDevice(deviceId);
            }
            ctx.bus.publish({
              platform: 'bridge',
              type: evType as BridgeEventType,
              user: null,
              data: { ...cleanData, deviceId: fresh.id, deviceName: fresh.name },
            });
            return;
          }
        });

        socket.on('pong', () => {
          if (deviceId) {
            const c = connected.get(deviceId);
            if (c && c.socket === socket) c.alive = true;
          }
        });

        socket.on('close', () => {
          clearTimeout(authTimer);
          if (!deviceId) return;
          const cur = connected.get(deviceId);
          if (cur && cur.socket === socket) {
            connected.delete(deviceId);
            rejectPendingFor(deviceId, 'Dispositivo Desktop Bridge scollegato');
            syncPing();
            connector.syncStatus();
            ctx.adminHub.broadcast({ type: 'bridge_device', topic: 'disconnected', deviceId });
          }
        });
      });
    },

    stop() {
      for (const [id, c] of connected) {
        rejectPendingFor(id, 'Server in arresto');
        c.socket.close(BRIDGE_CLOSE.shutdown, 'shutdown');
      }
      connected.clear();
      ctx.scheduler.cancelOwner('bridge');
      pingTask = null;
      connector.stop();
    },
  };
}
