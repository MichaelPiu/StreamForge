import type { BridgeAppEntry, BridgeAudioDevice, BridgeMediaAction, BridgePlatform, BridgeWindowInfo } from '../protocol.ts';

export interface OsSnapshot {
  window?: BridgeWindowInfo | null;
  apps?: string[];
  idleSec?: number | null;
  audio?: { volume: number; muted: boolean } | null;
}

export interface OsAdapter {
  readonly platform: BridgePlatform;
  launchApp(entry: BridgeAppEntry): Promise<{ launched: true; appId: string; pid?: number }>;
  closeApp(entry: BridgeAppEntry): Promise<{ closed: true; appId: string }>;
  getVolume(device?: string): Promise<{ volume: number; muted: boolean; device?: string }>;
  setVolume(volume: number, device?: string): Promise<{ volume: number; device?: string }>;
  setMute(muted: boolean | 'toggle', device?: string): Promise<{ muted: boolean; device?: string }>;
  listAudioDevices(): Promise<{ devices: BridgeAudioDevice[] }>;
  setAudioDevice(device: string): Promise<{ device: string }>;
  getActiveWindow(): Promise<BridgeWindowInfo | null>;
  listWindows(): Promise<{ windows: BridgeWindowInfo[] }>;
  focusWindow(target: { windowId?: string; app?: string; title?: string }): Promise<{ focused: boolean }>;
  mediaControl(action: BridgeMediaAction): Promise<{ ok: true; action: BridgeMediaAction }>;
  notify(title: string, body?: string): Promise<{ sent: true }>;
  speak(text: string, lang?: string): Promise<{ sent: true }>;
  getRunningApps(): Promise<string[]>;
  getIdleSeconds(): Promise<number | null>;
  /** Sonda combinata opzionale per ridurre l'avvio di processi multipli (usata da Windows). */
  pollSnapshot?(): Promise<OsSnapshot>;
}

/** Ricava il nome processo predefinito dal percorso dell'eseguibile in allowlist. */
export function defaultProcessName(entry: BridgeAppEntry): string {
  if (entry.processName) return entry.processName;
  const parts = entry.executable.split(/[/\\]/).filter(Boolean);
  const last = parts[parts.length - 1] ?? entry.id;
  return last.replace(/\.(app|exe|lnk)$/i, '');
}
