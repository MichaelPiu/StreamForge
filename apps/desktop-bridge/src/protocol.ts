// Protocollo del Desktop Bridge (autonomo, zero dipendenze esterne).
// Allineato a packages/shared/src/bridge.ts (protocollo versione 1).

export const BRIDGE_VERSION = '0.4.0-dev';
export const BRIDGE_PROTOCOL_VERSION = 1;

export type BridgePlatform = 'darwin' | 'win32' | 'linux';

export const BRIDGE_PERMISSIONS = [
  'app:launch',
  'app:close',
  'audio:read',
  'audio:control',
  'window:read',
  'window:focus',
  'media:control',
  'notify',
  'speak',
  'events:emit',
] as const;

export type BridgePermission = (typeof BRIDGE_PERMISSIONS)[number];

export const BRIDGE_COMMAND_OPS = [
  'app.launch',
  'app.close',
  'audio.get_volume',
  'audio.set_volume',
  'audio.mute',
  'audio.list_devices',
  'audio.set_device',
  'window.active',
  'window.list',
  'window.focus',
  'media.control',
  'notify',
  'speak',
] as const;

export type BridgeCommandOp = (typeof BRIDGE_COMMAND_OPS)[number];

export const BRIDGE_OP_PERMISSION: Readonly<Record<BridgeCommandOp, BridgePermission>> = {
  'app.launch': 'app:launch',
  'app.close': 'app:close',
  'audio.get_volume': 'audio:read',
  'audio.set_volume': 'audio:control',
  'audio.mute': 'audio:control',
  'audio.list_devices': 'audio:read',
  'audio.set_device': 'audio:control',
  'window.active': 'window:read',
  'window.list': 'window:read',
  'window.focus': 'window:focus',
  'media.control': 'media:control',
  notify: 'notify',
  speak: 'speak',
};

export const BRIDGE_MEDIA_ACTIONS = ['play_pause', 'next', 'previous', 'stop'] as const;
export type BridgeMediaAction = (typeof BRIDGE_MEDIA_ACTIONS)[number];

export const BRIDGE_EVENT_TYPES = [
  'midi',
  'voice',
  'hotkey',
  'gamepad',
  'os.window_changed',
  'os.app_started',
  'os.app_stopped',
  'os.idle',
  'os.audio_changed',
] as const;
export type BridgeEventType = (typeof BRIDGE_EVENT_TYPES)[number];

export const BRIDGE_CLOSE = {
  protocol: 4400,
  invalidToken: 4401,
  revoked: 4403,
  replaced: 4409,
  rateLimited: 4429,
  shutdown: 1001,
} as const;

export interface BridgeAppEntry {
  id: string;
  name: string;
  executable: string;
  args?: string[];
  processName?: string;
}

export interface BridgeAudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
  kind?: 'output' | 'input';
}

export interface BridgeWindowInfo {
  windowId?: string;
  app: string;
  title: string;
}

export type BridgeClientMessage =
  | {
      type: 'hello';
      protocol: number;
      token: string;
      platform: BridgePlatform;
      hostname: string;
      version: string;
      capabilities?: string[];
      localAllowlistOnly?: boolean;
    }
  | { type: 'result'; id: string; ok: boolean; data?: unknown; error?: string; code?: string }
  | { type: 'event'; eventType: BridgeEventType; data: Record<string, string | number | boolean> }
  | { type: 'pong'; t: number };

export type BridgeServerMessage =
  | {
      type: 'welcome';
      protocol: number;
      deviceId: string;
      name: string;
      permissions: BridgePermission[];
      allowlist: BridgeAppEntry[];
      serverVersion: string;
    }
  | { type: 'policy'; permissions: BridgePermission[]; allowlist: BridgeAppEntry[] }
  | { type: 'cmd'; id: string; op: BridgeCommandOp; params: Record<string, unknown> }
  | { type: 'ping'; t: number }
  | { type: 'error'; code: string; message: string };
