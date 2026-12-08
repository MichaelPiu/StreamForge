// Tipi, permessi e protocollo del Desktop Bridge (servizio locale separato + Bridge nel browser).
// Nessuna dipendenza: condiviso tra server e dashboard.

export const BRIDGE_PROTOCOL_VERSION = 1;

/** Permessi granulari assegnati a ciascun dispositivo Desktop Bridge abbinato. */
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

/** Permessi predefiniti al momento dell'abbinamento (principio del privilegio minimo). */
export const BRIDGE_DEFAULT_PERMISSIONS: readonly BridgePermission[] = ['audio:read', 'window:read', 'notify', 'events:emit'];

export const BRIDGE_PERMISSION_META: readonly { id: BridgePermission; label: string; description: string; risk: 'low' | 'medium' | 'high' }[] = [
  { id: 'app:launch', label: 'Avvia applicazioni (allowlist)', description: 'Avvia soltanto i programmi presenti nella allowlist del dispositivo.', risk: 'high' },
  { id: 'app:close', label: 'Chiudi applicazioni (allowlist)', description: 'Chiude soltanto i programmi presenti nella allowlist del dispositivo.', risk: 'high' },
  { id: 'audio:read', label: 'Leggi audio', description: 'Legge il volume attuale, lo stato muto e l’elenco dei dispositivi audio.', risk: 'low' },
  { id: 'audio:control', label: 'Controlla audio', description: 'Imposta volume, muto e dispositivo audio predefinito.', risk: 'medium' },
  { id: 'window:read', label: 'Leggi finestre', description: 'Legge la finestra attiva e l’elenco delle finestre aperte.', risk: 'low' },
  { id: 'window:focus', label: 'Porta finestra in primo piano', description: 'Porta in primo piano una finestra aperta sul PC.', risk: 'medium' },
  { id: 'media:control', label: 'Controllo media', description: 'Invia comandi play/pausa, traccia successiva, precedente e stop.', risk: 'low' },
  { id: 'notify', label: 'Notifiche desktop', description: 'Mostra notifiche di sistema sul PC.', risk: 'low' },
  { id: 'speak', label: 'Sintesi vocale', description: 'Legge testo tramite la sintesi vocale locale del sistema.', risk: 'low' },
  { id: 'events:emit', label: 'Invia eventi', description: 'Invia a StreamForge eventi OS, hotkey, MIDI e controller.', risk: 'low' },
];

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

/** Permesso minimo richiesto sul dispositivo per ciascun comando. */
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

/** Eventi normalizzati del protocollo unificato Bridge (browser e servizio locale). */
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

export const BRIDGE_MEDIA_ACTIONS = ['play_pause', 'next', 'previous', 'stop'] as const;
export type BridgeMediaAction = (typeof BRIDGE_MEDIA_ACTIONS)[number];

/** Codici di chiusura WebSocket per /ws/bridge. 4401 e 4403 fermano la riconnessione automatica. */
export const BRIDGE_CLOSE = {
  protocol: 4400,
  invalidToken: 4401,
  revoked: 4403,
  replaced: 4409,
  rateLimited: 4429,
  shutdown: 1001,
} as const;

export interface BridgeAppEntry {
  /** Identificativo univoco nella allowlist (es. "obs", "spotify"). */
  id: string;
  /** Nome leggibile mostrato nella dashboard. */
  name: string;
  /** Percorso assoluto dell'eseguibile o nome bundle .app su macOS. */
  executable: string;
  /** Argomenti fissi pre-approvati (mai interpolati da input di chat o eventi). */
  args?: string[];
  /** Nome del processo per la chiusura controllata (opzionale). */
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

export interface BridgeDeviceDto {
  id: string;
  name: string;
  tokenHint: string;
  platform: 'darwin' | 'win32' | 'linux' | null;
  hostname: string | null;
  version: string | null;
  permissions: BridgePermission[];
  allowlist: BridgeAppEntry[];
  connected: boolean;
  localAllowlistOnly: boolean;
  revokedAt: string | null;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface BridgePairingDto {
  id: string;
  name: string;
  permissions: BridgePermission[];
  allowlist: BridgeAppEntry[];
  expiresAt: string;
  usedAt: string | null;
  deviceId: string | null;
  createdAt: string;
}

export interface BridgeAuditEntryDto {
  id: string;
  at: string;
  actorType: string;
  actorId: string | null;
  action: string;
  target: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
}

// --- Protocollo WebSocket /ws/bridge ----------------------------------------

export type BridgeClientMessage =
  | {
      type: 'hello';
      protocol: number;
      token: string;
      platform: 'darwin' | 'win32' | 'linux';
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

// --- Validazione allowlist (usata da server e verificata anche lato client) -

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const PROCESS_NAME_RE = /^[A-Za-z0-9._ -]{1,80}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** Shell, interpreti e launcher generici vietati nella allowlist: impediscono l'esecuzione di comandi arbitrari. */
export const FORBIDDEN_SHELL_BASENAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'cmd',
  'powershell',
  'pwsh',
  'wscript',
  'cscript',
  'mshta',
  'osascript',
  'env',
  'sudo',
  'su',
  'doas',
  'python',
  'py',
  'pypy',
  'node',
  'deno',
  'bun',
  'perl',
  'ruby',
  'php',
  'lua',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'sed',
  'open',
  'xdg-open',
  'gio',
  'rundll32',
  'regsvr32',
  'msiexec',
  'certutil',
  'bitsadmin',
  'curl',
  'wget',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'xargs',
  'find',
  'exec',
  'nohup',
  'setsid',
  'start',
  'explorer',
]);

/** Processi critici di sistema che non possono mai essere indicati come target di chiusura. */
const FORBIDDEN_PROCESS_NAMES = new Set([
  'systemd',
  'init',
  'launchd',
  'windowserver',
  'loginwindow',
  'csrss',
  'lsass',
  'winlogon',
  'svchost',
  'services',
  'smss',
  'finder',
  'dock',
  'sshd',
  'dbus-daemon',
  'xorg',
  'xwayland',
]);

function executableBasename(exec: string): string {
  const parts = exec.trim().split(/[/\\]/).filter(Boolean);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

/** Normalizza il nome eseguibile rimuovendo estensioni e suffissi numerici di versione (es. python3.12.exe -> python). */
export function normalizeExecutableStem(exec: string): string {
  const base = executableBasename(exec).replace(/\.(exe|cmd|bat|com|sh|app|bin|lnk)$/i, '');
  return base.replace(/[-._]?\d+(?:\.\d+)*$/, '');
}

export function isForbiddenShellExecutable(exec: string): boolean {
  const rawBase = executableBasename(exec).replace(/\.(exe|cmd|bat|com|sh|app|bin|lnk)$/i, '');
  const stem = normalizeExecutableStem(exec);
  return FORBIDDEN_SHELL_BASENAMES.has(rawBase) || FORBIDDEN_SHELL_BASENAMES.has(stem);
}

function normAlphaNum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Verifica che processName corrisponda all'eseguibile autorizzato e non sia un processo critico/shell. */
export function isProcessNameAllowedForExecutable(processName: string, executable: string): boolean {
  const trimmed = processName.trim();
  if (!PROCESS_NAME_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (FORBIDDEN_PROCESS_NAMES.has(lower) || isForbiddenShellExecutable(trimmed)) return false;
  const execBase = executableBasename(executable).replace(/\.(exe|cmd|bat|com|sh|app|bin|lnk)$/i, '');
  const execNorm = normAlphaNum(execBase);
  const procNorm = normAlphaNum(trimmed);
  if (procNorm.length < 2 || execNorm.length < 2) return false;
  return execNorm.includes(procNorm) || procNorm.includes(execNorm);
}

/** Valida una voce della allowlist. Restituisce la voce normalizzata oppure un errore testuale. */
export function validateBridgeAppEntry(raw: unknown): { ok: true; entry: BridgeAppEntry } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Voce allowlist non valida' };
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().toLowerCase() : '';
  if (!APP_ID_RE.test(id)) return { ok: false, error: 'Id app non valido (usa minuscole, cifre, _ o -, max 40 caratteri)' };
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name || name.length > 80 || CONTROL_CHAR_RE.test(name)) return { ok: false, error: `Nome app non valido per "${id}"` };
  const executable = typeof r.executable === 'string' ? r.executable.trim() : '';
  if (!executable || executable.length > 512 || CONTROL_CHAR_RE.test(executable)) return { ok: false, error: `Eseguibile non valido per "${id}"` };
  if (executable.split(/[/\\]/).includes('..')) return { ok: false, error: `Percorso con ".." non ammesso per "${id}"` };
  const isPosixAbs = executable.startsWith('/');
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(executable);
  const isMacBundle = /^[A-Za-z0-9._ -]{1,120}\.app$/.test(executable);
  if (!isPosixAbs && !isWinAbs && !isMacBundle) {
    return { ok: false, error: `L'eseguibile di "${id}" deve essere un percorso assoluto o un bundle .app macOS` };
  }
  if (isForbiddenShellExecutable(executable)) {
    return { ok: false, error: `Shell, interpreti o launcher generici non sono ammessi nella allowlist ("${id}")` };
  }
  let args: string[] | undefined;
  if (r.args !== undefined) {
    if (!Array.isArray(r.args) || r.args.length > 16) return { ok: false, error: `Argomenti non validi per "${id}" (massimo 16)` };
    args = [];
    for (const a of r.args) {
      if (typeof a !== 'string' || a.length > 256 || CONTROL_CHAR_RE.test(a)) return { ok: false, error: `Argomento non valido per "${id}"` };
      args.push(a);
    }
  }
  let processName: string | undefined;
  if (r.processName !== undefined && r.processName !== '') {
    if (typeof r.processName !== 'string' || !isProcessNameAllowedForExecutable(r.processName, executable)) {
      return { ok: false, error: `Nome processo non coerente con l'eseguibile o non ammesso per "${id}"` };
    }
    processName = r.processName.trim();
  }
  return {
    ok: true,
    entry: {
      id,
      name,
      executable,
      ...(args && args.length ? { args } : {}),
      ...(processName ? { processName } : {}),
    },
  };
}
