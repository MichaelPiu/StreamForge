import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BridgeAppEntry, BridgePermission } from './protocol.ts';
import { validateAppEntry } from './policy.ts';

export interface BridgeConfig {
  serverUrl: string;
  deviceId: string;
  name: string;
  token: string;
  /** Predefinito true: il Bridge ignora la allowlist remota e accetta solo voci locali. */
  localAllowlistOnly?: boolean;
  /** Opt-in esplicito per consentire http:// / ws:// verso host non-loopback (es. LAN). */
  allowInsecureLan?: boolean;
  localAllowlist?: BridgeAppEntry[];
  allowedPermissions?: BridgePermission[];
  osEvents?: {
    enabled: boolean;
    pollIntervalMs?: number;
    idleThresholdSec?: number;
  };
}

export const INSECURE_LAN_WARNING =
  'ATTENZIONE: connessione non cifrata (http:// / ws://) verso un host non locale abilitata con --allow-insecure-lan. ' +
  'Token, eventi e comandi viaggiano in chiaro sulla rete: un attaccante in LAN può intercettare il token, impersonare il server (MitM) ' +
  'e inviare comandi verso le applicazioni autorizzate sul PC. Usa https:// / wss:// (es. Tailscale o reverse proxy TLS) appena possibile.';

export function defaultConfigPath(platform: NodeJS.Platform = process.platform): string {
  const fromEnv = process.env.SF_BRIDGE_CONFIG?.trim();
  if (fromEnv) return fromEnv;
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'streamforge-bridge', 'config.json');
  if (platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'streamforge-bridge', 'config.json');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'streamforge-bridge', 'config.json');
}

/**
 * Verifica rigorosa se un hostname o indirizzo IP è loopback locale.
 * - IPv4: solo 127.0.0.0/8 (validato da net.isIP).
 * - IPv6: ::1, 0:0:0:0:0:0:0:1 e forme IPv4-mapped su 127.0.0.0/8 (::ffff:127.x.x.x, ::ffff:7fxx:xxxx).
 * - Nome DNS: solo esattamente "localhost" (rifiuta localhost.evil.com, 127.0.0.1.evil.com, ecc.).
 */
export function isLoopbackHost(rawHost: string): boolean {
  const stripped = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!stripped) return false;
  if (stripped === 'localhost') return true;
  const ipVer = isIP(stripped);
  if (ipVer === 4) {
    return stripped.startsWith('127.');
  }
  if (ipVer === 6) {
    if (stripped === '::1' || stripped === '0:0:0:0:0:0:0:1') return true;
    if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(stripped)) return true;
    if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(stripped)) return true;
    if (/^0:0:0:0:0:ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(stripped)) return true;
    return false;
  }
  return false;
}

export interface TransportPolicyOptions {
  allowInsecureLan?: boolean;
}

/**
 * Normalizza e verifica l'URL del server StreamForge:
 * - solo http:// o https://, nessuna credenziale nell'URL;
 * - http:// verso host non-loopback è rifiutato salvo allowInsecureLan: true.
 */
export function normalizeServerUrl(raw: string, opts: TransportPolicyOptions = {}): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('URL del server non valido');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('URL del server: sono ammessi solo http:// o https://');
  }
  if (u.username || u.password) throw new Error('Non inserire credenziali nell’URL del server');
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname) && opts.allowInsecureLan !== true) {
    throw new Error(
      `Trasporto non cifrato (http://) verso "${u.hostname}" rifiutato per sicurezza. ` +
        'Usa https:// oppure abilita esplicitamente --allow-insecure-lan se operi su una LAN fidata.',
    );
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

/** Restituisce true se l'URL usa trasporto non cifrato verso un host non-loopback. */
export function isInsecureRemoteUrl(serverUrl: string): boolean {
  try {
    const u = new URL(serverUrl.trim());
    return (u.protocol === 'http:' || u.protocol === 'ws:') && !isLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

export function toWebSocketUrl(serverUrl: string, opts: TransportPolicyOptions = {}): string {
  const norm = normalizeServerUrl(serverUrl, opts);
  const wsOrigin = norm.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
  return `${wsOrigin}/ws/bridge`;
}

export function loadConfig(path: string): BridgeConfig | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<BridgeConfig>;
  if (!raw.serverUrl || !raw.token || !raw.deviceId) return null;
  const allowInsecureLan = raw.allowInsecureLan === true;
  const localAllowlist: BridgeAppEntry[] = [];
  for (const a of raw.localAllowlist ?? []) {
    const v = validateAppEntry(a);
    if (v.ok) localAllowlist.push(v.entry);
  }
  return {
    serverUrl: normalizeServerUrl(raw.serverUrl, { allowInsecureLan }),
    deviceId: String(raw.deviceId),
    name: String(raw.name ?? 'Desktop Bridge'),
    token: String(raw.token),
    // Default sicuro: true anche se assente in file di configurazione precedenti.
    localAllowlistOnly: raw.localAllowlistOnly !== false,
    allowInsecureLan,
    localAllowlist,
    ...(Array.isArray(raw.allowedPermissions) ? { allowedPermissions: raw.allowedPermissions } : {}),
    ...(raw.osEvents ? { osEvents: raw.osEvents } : {}),
  };
}

/**
 * Salvataggio atomico della configurazione (file temporaneo 0600 + fsync + rename)
 * perché contiene il token dispositivo.
 */
export function saveConfig(path: string, config: BridgeConfig): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeSync(fd, payload, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      /* Windows non applica i bit POSIX */
    }
    renameSync(tmpPath, path);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* */
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* */
    }
    throw err;
  }
}
