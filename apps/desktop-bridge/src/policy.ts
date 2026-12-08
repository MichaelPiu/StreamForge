import { realpathSync } from 'node:fs';
import {
  BRIDGE_COMMAND_OPS,
  BRIDGE_MEDIA_ACTIONS,
  BRIDGE_OP_PERMISSION,
  BRIDGE_PERMISSIONS,
  type BridgeAppEntry,
  type BridgeCommandOp,
  type BridgeMediaAction,
  type BridgePermission,
} from './protocol.ts';

/**
 * Motore di policy locale del Desktop Bridge (difesa in profondità sull'host del PC).
 *
 * - localAllowlistOnly è true per impostazione predefinita: il server non può aggiungere eseguibili.
 * - Nessun comando arbitrario (accetta solo le 13 operazioni fisse in BRIDGE_COMMAND_OPS).
 * - Shell, interpreti e launcher generici sono bloccati anche con suffissi numerici/estensioni
 *   e dopo la risoluzione dei symlink (realpathSync).
 * - processName deve essere coerente con l'eseguibile autorizzato e non può essere un processo di sistema.
 */

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const PROCESS_NAME_RE = /^[A-Za-z0-9._ -]{1,80}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const OP_SET = new Set<string>(BRIDGE_COMMAND_OPS);
const PERM_SET = new Set<string>(BRIDGE_PERMISSIONS);
const MEDIA_SET = new Set<string>(BRIDGE_MEDIA_ACTIONS);

export const FORBIDDEN_SHELLS = new Set([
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

export class PolicyError extends Error {
  readonly code: 'invalid_op' | 'permission_denied' | 'not_allowlisted' | 'invalid_input';
  constructor(code: PolicyError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

function basenameLower(p: string): string {
  const parts = p.trim().split(/[/\\]/).filter(Boolean);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

export function isForbiddenExecutable(exec: string): boolean {
  const rawBase = basenameLower(exec).replace(/\.(exe|cmd|bat|com|sh|app|bin|lnk)$/i, '');
  const stem = rawBase.replace(/[-._]?\d+(?:\.\d+)*$/, '');
  return FORBIDDEN_SHELLS.has(rawBase) || FORBIDDEN_SHELLS.has(stem);
}

function normAlphaNum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isProcessNameAllowedForExecutable(processName: string, executable: string): boolean {
  const trimmed = processName.trim();
  if (!PROCESS_NAME_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (FORBIDDEN_PROCESS_NAMES.has(lower) || isForbiddenExecutable(trimmed)) return false;
  const execBase = basenameLower(executable).replace(/\.(exe|cmd|bat|com|sh|app|bin|lnk)$/i, '');
  const execNorm = normAlphaNum(execBase);
  const procNorm = normAlphaNum(trimmed);
  if (procNorm.length < 2 || execNorm.length < 2) return false;
  return execNorm.includes(procNorm) || procNorm.includes(execNorm);
}

export function validateAppEntry(raw: unknown): { ok: true; entry: BridgeAppEntry } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Voce allowlist non valida' };
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().toLowerCase() : '';
  if (!APP_ID_RE.test(id)) return { ok: false, error: 'Id app non valido' };
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name || name.length > 80 || CONTROL_CHAR_RE.test(name)) return { ok: false, error: `Nome app non valido per "${id}"` };
  const executable = typeof r.executable === 'string' ? r.executable.trim() : '';
  if (!executable || executable.length > 512 || CONTROL_CHAR_RE.test(executable)) return { ok: false, error: `Eseguibile non valido per "${id}"` };
  if (executable.split(/[/\\]/).includes('..')) return { ok: false, error: `Percorso con ".." non ammesso per "${id}"` };
  const isPosixAbs = executable.startsWith('/');
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(executable);
  const isMacBundle = /^[A-Za-z0-9._ -]{1,120}\.app$/.test(executable);
  if (!isPosixAbs && !isWinAbs && !isMacBundle) {
    return { ok: false, error: `Percorso eseguibile non assoluto per "${id}"` };
  }
  if (isForbiddenExecutable(executable)) {
    return { ok: false, error: `Shell, interprete o launcher vietato nella allowlist ("${id}")` };
  }
  let args: string[] | undefined;
  if (r.args !== undefined) {
    if (!Array.isArray(r.args) || r.args.length > 16) return { ok: false, error: `Troppi argomenti per "${id}"` };
    args = [];
    for (const a of r.args) {
      if (typeof a !== 'string' || a.length > 256 || CONTROL_CHAR_RE.test(a)) return { ok: false, error: `Argomento non valido per "${id}"` };
      args.push(a);
    }
  }
  let processName: string | undefined;
  if (r.processName !== undefined && r.processName !== '') {
    if (typeof r.processName !== 'string' || !isProcessNameAllowedForExecutable(r.processName, executable)) {
      return { ok: false, error: `Nome processo non coerente o non ammesso per "${id}"` };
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

export type AuthorizedCommand =
  | { op: 'app.launch'; entry: BridgeAppEntry }
  | { op: 'app.close'; entry: BridgeAppEntry }
  | { op: 'audio.get_volume'; device?: string }
  | { op: 'audio.set_volume'; volume: number; device?: string }
  | { op: 'audio.mute'; muted: boolean | 'toggle'; device?: string }
  | { op: 'audio.list_devices' }
  | { op: 'audio.set_device'; device: string }
  | { op: 'window.active' }
  | { op: 'window.list' }
  | { op: 'window.focus'; windowId?: string; app?: string; title?: string }
  | { op: 'media.control'; action: BridgeMediaAction }
  | { op: 'notify'; title: string; body?: string }
  | { op: 'speak'; text: string; lang?: string };

function defaultRealPath(p: string): string | null {
  if (!p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p)) return null;
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

export class BridgePolicyEngine {
  private readonly localAllowedPermissions: Set<BridgePermission>;
  private readonly localAllowlistOnly: boolean;
  private readonly localAllowlist: Map<string, BridgeAppEntry>;
  private readonly resolveRealPath: (p: string) => string | null;
  private serverPermissions = new Set<BridgePermission>();
  private serverAllowlist = new Map<string, BridgeAppEntry>();

  constructor(opts: {
    localAllowedPermissions?: readonly BridgePermission[];
    /** Predefinito true (sicuro): la allowlist remota viene ignorata salvo opt-in esplicito. */
    localAllowlistOnly?: boolean;
    localAllowlist?: readonly BridgeAppEntry[];
    resolveRealPath?: (p: string) => string | null;
  } = {}) {
    this.localAllowedPermissions = new Set(opts.localAllowedPermissions ?? BRIDGE_PERMISSIONS);
    this.localAllowlistOnly = opts.localAllowlistOnly !== false;
    this.resolveRealPath = opts.resolveRealPath ?? defaultRealPath;
    this.localAllowlist = new Map();
    for (const raw of opts.localAllowlist ?? []) {
      const v = validateAppEntry(raw);
      if (v.ok) this.localAllowlist.set(v.entry.id, v.entry);
    }
  }

  /** Aggiorna permessi e allowlist ricevuti dal server (dopo welcome o policy). */
  applyServerPolicy(permissions: readonly string[], allowlist: readonly unknown[]): void {
    const nextPerms = new Set<BridgePermission>();
    for (const p of permissions) {
      if (PERM_SET.has(p)) nextPerms.add(p as BridgePermission);
    }
    this.serverPermissions = nextPerms;

    const nextApps = new Map<string, BridgeAppEntry>();
    if (!this.localAllowlistOnly) {
      for (const raw of allowlist.slice(0, 50)) {
        const v = validateAppEntry(raw);
        if (v.ok) nextApps.set(v.entry.id, v.entry);
      }
    }
    this.serverAllowlist = nextApps;
  }

  hasPermission(perm: BridgePermission): boolean {
    return this.serverPermissions.has(perm) && this.localAllowedPermissions.has(perm);
  }

  effectivePermissions(): BridgePermission[] {
    return [...this.serverPermissions].filter((p) => this.localAllowedPermissions.has(p));
  }

  effectiveAllowlist(): BridgeAppEntry[] {
    const merged = new Map<string, BridgeAppEntry>();
    if (!this.localAllowlistOnly) {
      for (const [id, entry] of this.serverAllowlist) merged.set(id, entry);
    }
    for (const [id, entry] of this.localAllowlist) merged.set(id, entry);
    return [...merged.values()];
  }

  resolveApp(appId: string): BridgeAppEntry | null {
    const id = appId.trim().toLowerCase();
    if (!APP_ID_RE.test(id)) return null;
    if (this.localAllowlist.has(id)) return this.localAllowlist.get(id)!;
    if (this.localAllowlistOnly) return null;
    return this.serverAllowlist.get(id) ?? null;
  }

  /** Risolve eventuali symlink sull'eseguibile e verifica che la destinazione reale non sia vietata. */
  private verifyResolvedEntry(entry: BridgeAppEntry): BridgeAppEntry {
    const resolved = this.resolveRealPath(entry.executable);
    if (!resolved) return entry;
    if (isForbiddenExecutable(resolved)) {
      throw new PolicyError('not_allowlisted', `L'eseguibile risolto di "${entry.id}" punta a una shell, interprete o launcher vietato`);
    }
    if (entry.processName && !isProcessNameAllowedForExecutable(entry.processName, resolved)) {
      throw new PolicyError('not_allowlisted', `processName di "${entry.id}" non coerente con il percorso risolto`);
    }
    return { ...entry, executable: resolved };
  }

  /** Verifica operazione, permessi, allowlist, symlink e parametri prima di qualsiasi esecuzione OS. */
  authorize(rawOp: unknown, rawParams: unknown): AuthorizedCommand {
    if (typeof rawOp !== 'string' || !OP_SET.has(rawOp)) {
      throw new PolicyError('invalid_op', `Operazione non ammessa: ${String(rawOp)}`);
    }
    const op = rawOp as BridgeCommandOp;
    const reqPerm = BRIDGE_OP_PERMISSION[op];
    if (!this.hasPermission(reqPerm)) {
      throw new PolicyError('permission_denied', `Permesso locale o remoto mancante: ${reqPerm}`);
    }
    const p = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? (rawParams as Record<string, unknown>) : {};
    const cleanStr = (v: unknown, max: number) => {
      if (typeof v !== 'string') return '';
      const t = v.trim().slice(0, max);
      if (CONTROL_CHAR_RE.test(t)) throw new PolicyError('invalid_input', 'Caratteri di controllo non ammessi nei parametri');
      return t;
    };

    switch (op) {
      case 'app.launch':
      case 'app.close': {
        if (p.executable !== undefined || p.command !== undefined || p.args !== undefined || p.shell !== undefined) {
          throw new PolicyError('invalid_input', 'Parametri arbitrari non ammessi: è consentito solo appId dalla allowlist');
        }
        const appId = cleanStr(p.appId, 40).toLowerCase();
        const rawEntry = this.resolveApp(appId);
        if (!rawEntry) throw new PolicyError('not_allowlisted', `Applicazione "${appId}" non presente nella allowlist`);
        const entry = this.verifyResolvedEntry(rawEntry);
        return { op, entry };
      }
      case 'audio.get_volume': {
        const device = cleanStr(p.device, 120);
        return device ? { op, device } : { op };
      }
      case 'audio.set_volume': {
        const vol = typeof p.volume === 'number' ? p.volume : Number(p.volume);
        if (!Number.isFinite(vol) || vol < 0 || vol > 100) throw new PolicyError('invalid_input', 'Volume fuori intervallo (0–100)');
        const device = cleanStr(p.device, 120);
        return { op, volume: Math.round(vol), ...(device ? { device } : {}) };
      }
      case 'audio.mute': {
        const m = p.muted;
        const muted = m === 'toggle' ? 'toggle' : m === true || m === 'true' ? true : m === false || m === 'false' ? false : null;
        if (muted === null) throw new PolicyError('invalid_input', 'Parametro muted non valido');
        const device = cleanStr(p.device, 120);
        return { op, muted, ...(device ? { device } : {}) };
      }
      case 'audio.list_devices':
        return { op };
      case 'audio.set_device': {
        const device = cleanStr(p.device, 120);
        if (!device) throw new PolicyError('invalid_input', 'Dispositivo audio obbligatorio');
        return { op, device };
      }
      case 'window.active':
        return { op };
      case 'window.list':
        return { op };
      case 'window.focus': {
        const windowId = cleanStr(p.windowId, 64);
        const app = cleanStr(p.app, 120);
        const title = cleanStr(p.title, 200);
        if (!windowId && !app && !title) throw new PolicyError('invalid_input', 'Specifica windowId, app o title');
        return { op, ...(windowId ? { windowId } : {}), ...(app ? { app } : {}), ...(title ? { title } : {}) };
      }
      case 'media.control': {
        const action = cleanStr(p.action, 20);
        if (!MEDIA_SET.has(action)) throw new PolicyError('invalid_input', `Azione media non valida: ${action}`);
        return { op, action: action as BridgeMediaAction };
      }
      case 'notify': {
        const title = cleanStr(p.title, 200);
        const body = cleanStr(p.body, 500);
        if (!title) throw new PolicyError('invalid_input', 'Titolo notifica obbligatorio');
        return { op, title, ...(body ? { body } : {}) };
      }
      case 'speak': {
        const text = cleanStr(p.text, 500);
        const lang = cleanStr(p.lang, 20);
        if (!text) throw new PolicyError('invalid_input', 'Testo obbligatorio');
        return { op, text, ...(lang ? { lang } : {}) };
      }
    }
  }
}
