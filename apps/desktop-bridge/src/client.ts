import { hostname as osHostname } from 'node:os';
import type { OsAdapter } from './adapters/types.ts';
import { INSECURE_LAN_WARNING, isInsecureRemoteUrl, normalizeServerUrl, toWebSocketUrl } from './config.ts';
import { BridgePolicyEngine, PolicyError } from './policy.ts';
import {
  BRIDGE_CLOSE,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_VERSION,
  type BridgeAppEntry,
  type BridgeClientMessage,
  type BridgeEventType,
  type BridgePermission,
  type BridgePlatform,
  type BridgeServerMessage,
} from './protocol.ts';
import { OsEventWatcher } from './watcher.ts';

export interface PairResult {
  deviceId: string;
  name: string;
  token: string;
  permissions: BridgePermission[];
  allowlist: BridgeAppEntry[];
}

/** Abbinamento autenticato tramite codice monouso (nessuna porta aperta sul PC). */
export async function pairWithServer(opts: {
  serverUrl: string;
  code: string;
  platform: BridgePlatform;
  hostname?: string;
  version?: string;
  allowInsecureLan?: boolean;
  onWarn?: (msg: string) => void;
}): Promise<PairResult> {
  const base = normalizeServerUrl(opts.serverUrl, { allowInsecureLan: opts.allowInsecureLan });
  if (isInsecureRemoteUrl(base)) opts.onWarn?.(INSECURE_LAN_WARNING);
  const res = await fetch(`${base}/api/bridge/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: opts.code.trim(),
      platform: opts.platform,
      hostname: (opts.hostname ?? osHostname()).slice(0, 120),
      version: opts.version ?? BRIDGE_VERSION,
    }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* */
  }
  if (!res.ok) {
    throw new Error(typeof body.message === 'string' ? body.message : `Abbinamento rifiutato (HTTP ${res.status})`);
  }
  return body as unknown as PairResult;
}

export interface BridgeClientOptions {
  serverUrl: string;
  token: string;
  adapter: OsAdapter;
  hostname?: string;
  version?: string;
  localAllowlistOnly?: boolean;
  allowInsecureLan?: boolean;
  localAllowlist?: readonly BridgeAppEntry[];
  allowedPermissions?: readonly BridgePermission[];
  osEvents?: { enabled: boolean; pollIntervalMs?: number; idleThresholdSec?: number };
  reconnect?: boolean;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  onConnected?: (info: { deviceId: string; name: string; permissions: BridgePermission[]; allowlist: BridgeAppEntry[] }) => void;
  onRevoked?: (code: number, reason: string) => void;
  onDisconnected?: (code: number, reason: string) => void;
}

/**
 * Client Desktop Bridge: apre esclusivamente una connessione WebSocket in uscita verso il
 * server StreamForge. Non apre alcuna porta locale in ascolto.
 */
export class BridgeClient {
  readonly policy: BridgePolicyEngine;
  private readonly opts: BridgeClientOptions;
  private readonly wsUrl: string;
  private readonly watcher: OsEventWatcher | null;
  private ws: WebSocket | null = null;
  private connected = false;
  private stopped = false;
  private revoked = false;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(opts: BridgeClientOptions) {
    this.opts = opts;
    this.wsUrl = toWebSocketUrl(opts.serverUrl, { allowInsecureLan: opts.allowInsecureLan });
    if (isInsecureRemoteUrl(opts.serverUrl)) {
      this.opts.onLog?.('warn', INSECURE_LAN_WARNING);
    }
    this.policy = new BridgePolicyEngine({
      localAllowedPermissions: opts.allowedPermissions,
      localAllowlistOnly: opts.localAllowlistOnly !== false,
      localAllowlist: opts.localAllowlist,
    });
    this.watcher = opts.osEvents?.enabled
      ? new OsEventWatcher({
          adapter: opts.adapter,
          pollIntervalMs: opts.osEvents.pollIntervalMs,
          idleThresholdSec: opts.osEvents.idleThresholdSec,
          canEmit: () => this.connected && this.policy.hasPermission('events:emit'),
          emit: (eventType, data) => this.sendEvent(eventType, data),
        })
      : null;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get isRevoked(): boolean {
    return this.revoked;
  }

  start(): void {
    if (this.stopped) return;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    this.watcher?.stop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(BRIDGE_CLOSE.shutdown, 'client_stop');
      } catch {
        /* */
      }
      this.ws = null;
    }
  }

  sendEvent(eventType: BridgeEventType, data: Record<string, string | number | boolean>): boolean {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.policy.hasPermission('events:emit')) return false;
    this.send({ type: 'event', eventType, data });
    return true;
  }

  /** Esegue un tick manuale dell'osservatore OS (utile per test deterministici). */
  async pollOsEventsNow(): Promise<void> {
    await this.watcher?.tick();
  }

  private log(level: 'info' | 'warn' | 'error', msg: string): void {
    this.opts.onLog?.(level, msg);
  }

  private send(msg: BridgeClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private connect(): void {
    if (this.stopped || this.revoked) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.send({
        type: 'hello',
        protocol: BRIDGE_PROTOCOL_VERSION,
        token: this.opts.token,
        platform: this.opts.adapter.platform,
        hostname: (this.opts.hostname ?? osHostname()).slice(0, 120),
        version: this.opts.version ?? BRIDGE_VERSION,
        localAllowlistOnly: this.opts.localAllowlistOnly !== false,
      });
    });

    ws.addEventListener('message', (ev) => {
      let msg: BridgeServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as BridgeServerMessage;
      } catch {
        return;
      }
      void this.handleMessage(msg);
    });

    ws.addEventListener('error', () => {
      this.log('warn', 'Errore di connessione verso il server StreamForge');
    });

    ws.addEventListener('close', (ev) => {
      const code = ev.code;
      const reason = ev.reason || '';
      const wasConnected = this.connected;
      this.connected = false;
      this.watcher?.stop();
      if (this.ws === ws) this.ws = null;

      if (code === BRIDGE_CLOSE.revoked || code === BRIDGE_CLOSE.invalidToken) {
        this.revoked = true;
        this.stopped = true;
        this.log('error', `Connessione chiusa dal server (${code}): dispositivo revocato o token non valido. Riconnessione arrestata.`);
        this.opts.onRevoked?.(code, reason);
        return;
      }
      if (wasConnected) this.log('warn', `Scollegato dal server (${code}${reason ? `: ${reason}` : ''})`);
      this.opts.onDisconnected?.(code, reason);

      if (!this.stopped && this.opts.reconnect !== false) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt++, 5)) * (0.8 + Math.random() * 0.4);
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, Math.round(delay));
        this.reconnectTimer.unref();
      }
    });
  }

  private async handleMessage(msg: BridgeServerMessage): Promise<void> {
    if (msg.type === 'welcome') {
      this.attempt = 0;
      this.connected = true;
      this.policy.applyServerPolicy(msg.permissions, msg.allowlist);
      this.log('info', `Collegato come "${msg.name}" (${msg.deviceId}) — permessi effettivi: ${this.policy.effectivePermissions().join(', ') || 'nessuno'}`);
      this.opts.onConnected?.({
        deviceId: msg.deviceId,
        name: msg.name,
        permissions: this.policy.effectivePermissions(),
        allowlist: this.policy.effectiveAllowlist(),
      });
      this.watcher?.start();
      return;
    }

    if (msg.type === 'policy') {
      this.policy.applyServerPolicy(msg.permissions, msg.allowlist);
      this.log('info', `Policy aggiornata — permessi effettivi: ${this.policy.effectivePermissions().join(', ') || 'nessuno'}`);
      return;
    }

    if (msg.type === 'ping') {
      this.send({ type: 'pong', t: msg.t });
      return;
    }

    if (msg.type === 'error') {
      this.log('warn', `Avviso dal server (${msg.code}): ${msg.message}`);
      return;
    }

    if (msg.type === 'cmd') {
      try {
        const cmd = this.policy.authorize(msg.op, msg.params);
        const data = await this.execute(cmd);
        this.send({ type: 'result', id: msg.id, ok: true, data });
      } catch (err) {
        const code = err instanceof PolicyError ? err.code : 'adapter_error';
        const message = err instanceof Error ? err.message : String(err);
        this.send({ type: 'result', id: msg.id, ok: false, code, error: message });
      }
    }
  }

  private async execute(cmd: ReturnType<BridgePolicyEngine['authorize']>): Promise<unknown> {
    const a = this.opts.adapter;
    switch (cmd.op) {
      case 'app.launch':
        return a.launchApp(cmd.entry);
      case 'app.close':
        return a.closeApp(cmd.entry);
      case 'audio.get_volume':
        return a.getVolume(cmd.device);
      case 'audio.set_volume':
        return a.setVolume(cmd.volume, cmd.device);
      case 'audio.mute':
        return a.setMute(cmd.muted, cmd.device);
      case 'audio.list_devices':
        return a.listAudioDevices();
      case 'audio.set_device':
        return a.setAudioDevice(cmd.device);
      case 'window.active':
        return (await a.getActiveWindow()) ?? { app: '', title: '' };
      case 'window.list':
        return a.listWindows();
      case 'window.focus':
        return a.focusWindow({ windowId: cmd.windowId, app: cmd.app, title: cmd.title });
      case 'media.control':
        return a.mediaControl(cmd.action);
      case 'notify':
        return a.notify(cmd.title, cmd.body);
      case 'speak':
        return a.speak(cmd.text, cmd.lang);
    }
  }
}
