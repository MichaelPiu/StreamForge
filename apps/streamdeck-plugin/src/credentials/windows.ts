import {
  CREDENTIAL_SERVICE_NAME,
  CredentialStoreError,
  accountForKey,
  validateSecret,
  type CommandResult,
  type CommandRunner,
  type CredentialStore,
} from './types.ts';

const POWERSHELL_BIN = 'powershell.exe';
const PS_BASE_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] as const;
const DEFAULT_TIMEOUT_MS = 8000;

// Codici di uscita espliciti emessi dallo script PowerShell:
// 0  = successo
// 44 = ERROR_NOT_FOUND (Win32 1168)
// 36 = accesso negato / sessione bloccata (Win32 5 / 1312)
// 50 = Add-Type o API Win32 non disponibili (es. Constrained Language Mode)
const EXIT_NOT_FOUND = 44;
const EXIT_LOCKED = 36;
const EXIT_VAULT_UNAVAILABLE = 50;

/**
 * Definizione P/Invoke minimale per Windows Credential Manager (`Advapi32.dll`):
 * CredWriteW / CredReadW / CredDeleteW con CRED_TYPE_GENERIC (1) e CRED_PERSIST_LOCAL_MACHINE (2).
 * Il target contiene solo `service/account` (caratteri sicuri validati ULID);
 * il segreto transita esclusivamente via stdin (`[Console]::In.ReadToEnd()`), mai in argv o env.
 */
const CREDMAN_PINVOKE = `
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit ${EXIT_VAULT_UNAVAILABLE} }
try {
  if (-not ('StreamForgeCredMan' -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class StreamForgeCredMan {
  private const uint CRED_TYPE_GENERIC = 1;
  private const uint CRED_PERSIST_LOCAL_MACHINE = 2;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CredWriteW(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CredDeleteW(string target, uint type, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr buffer);

  public static int Write(string target, string userName, string secret) {
    byte[] bytes = Encoding.UTF8.GetBytes(secret);
    IntPtr blob = Marshal.AllocCoTaskMem(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      CREDENTIAL cred = new CREDENTIAL {
        Type = CRED_TYPE_GENERIC,
        TargetName = target,
        UserName = userName,
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = CRED_PERSIST_LOCAL_MACHINE
      };
      return CredWriteW(ref cred, 0) ? 0 : Marshal.GetLastWin32Error();
    } finally {
      for (int i = 0; i < bytes.Length; i++) Marshal.WriteByte(blob, i, 0);
      Marshal.FreeCoTaskMem(blob);
    }
  }

  public static int Read(string target, out string secret) {
    secret = null;
    IntPtr ptr;
    if (!CredReadW(target, CRED_TYPE_GENERIC, 0, out ptr)) {
      return Marshal.GetLastWin32Error();
    }
    try {
      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      byte[] bytes = new byte[cred.CredentialBlobSize];
      if (cred.CredentialBlobSize > 0 && cred.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      }
      secret = Encoding.UTF8.GetString(bytes);
      return 0;
    } finally {
      CredFree(ptr);
    }
  }

  public static int Exists(string target) {
    IntPtr ptr;
    if (!CredReadW(target, CRED_TYPE_GENERIC, 0, out ptr)) {
      return Marshal.GetLastWin32Error();
    }
    CredFree(ptr);
    return 0;
  }

  public static int Delete(string target) {
    return CredDeleteW(target, CRED_TYPE_GENERIC, 0) ? 0 : Marshal.GetLastWin32Error();
  }
}
"@
  }
} catch {
  exit ${EXIT_VAULT_UNAVAILABLE}
}
`;

function targetForKey(keyId: string): { target: string; userName: string } {
  const account = accountForKey(keyId);
  return { target: `${CREDENTIAL_SERVICE_NAME}/${account}`, userName: account };
}

function classifyWinError(res: CommandResult, op: string): CredentialStoreError {
  if (res.timedOut) {
    return new CredentialStoreError('timeout', `Timeout durante ${op} su Windows Credential Manager`);
  }
  if (res.spawnErrorCode === 'ENOENT' || res.spawnErrorCode === 'EACCES' || res.code === EXIT_VAULT_UNAVAILABLE) {
    return new CredentialStoreError('vault_unavailable', 'Windows Credential Manager o PowerShell Add-Type non disponibile (es. Constrained Language Mode)');
  }
  if (res.code === EXIT_LOCKED) {
    return new CredentialStoreError('vault_locked', 'Accesso a Windows Credential Manager negato o sessione bloccata');
  }
  return new CredentialStoreError('io_error', `Operazione ${op} su Windows Credential Manager fallita (exit ${res.code ?? 'null'})`);
}

function win32ExitBranch(varName: string): string {
  return `
if (${varName} -eq 0) { exit 0 }
if (${varName} -eq 1168) { exit ${EXIT_NOT_FOUND} }
if (${varName} -eq 5 -or ${varName} -eq 1312) { exit ${EXIT_LOCKED} }
exit 1
`;
}

/**
 * Backend Windows Credential Manager (Advapi32 CredWriteW / CredReadW / CredDeleteW).
 * Nessun file temporaneo, nessun fallback DPAPI su file o in chiaro, segreto solo via stdin.
 */
export class WindowsCredentialStore implements CredentialStore {
  readonly backend = 'windows-credman' as const;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(runner: CommandRunner, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.runner = runner;
    this.timeoutMs = timeoutMs;
  }

  async set(keyId: string, secret: string): Promise<void> {
    const { target, userName } = targetForKey(keyId);
    const validSecret = validateSecret(secret);
    const script = `${CREDMAN_PINVOKE}
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$secret = [Console]::In.ReadToEnd()
$err = [StreamForgeCredMan]::Write('${target}', '${userName}', $secret)
${win32ExitBranch('$err')}`;
    const res = await this.runner.exec(POWERSHELL_BIN, [...PS_BASE_ARGS, script], {
      stdin: validSecret,
      timeoutMs: this.timeoutMs,
    });
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyWinError(res, 'salvataggio');
    }
  }

  async get(keyId: string): Promise<string | null> {
    const { target } = targetForKey(keyId);
    const script = `${CREDMAN_PINVOKE}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$secret = $null
$err = [StreamForgeCredMan]::Read('${target}', [ref]$secret)
if ($err -eq 0) { [Console]::Out.Write($secret); exit 0 }
${win32ExitBranch('$err')}`;
    const res = await this.runner.exec(POWERSHELL_BIN, [...PS_BASE_ARGS, script], {
      timeoutMs: this.timeoutMs,
    });
    if (res.code === EXIT_NOT_FOUND && !res.timedOut && !res.spawnErrorCode) {
      return null;
    }
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyWinError(res, 'lettura');
    }
    return res.stdout;
  }

  async delete(keyId: string): Promise<boolean> {
    const { target } = targetForKey(keyId);
    const script = `${CREDMAN_PINVOKE}
$err = [StreamForgeCredMan]::Delete('${target}')
${win32ExitBranch('$err')}`;
    const res = await this.runner.exec(POWERSHELL_BIN, [...PS_BASE_ARGS, script], {
      timeoutMs: this.timeoutMs,
    });
    if (res.code === EXIT_NOT_FOUND && !res.timedOut && !res.spawnErrorCode) {
      return false;
    }
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyWinError(res, 'cancellazione');
    }
    return true;
  }

  async has(keyId: string): Promise<boolean> {
    const { target } = targetForKey(keyId);
    const script = `${CREDMAN_PINVOKE}
$err = [StreamForgeCredMan]::Exists('${target}')
${win32ExitBranch('$err')}`;
    const res = await this.runner.exec(POWERSHELL_BIN, [...PS_BASE_ARGS, script], {
      timeoutMs: this.timeoutMs,
    });
    if (res.code === EXIT_NOT_FOUND && !res.timedOut && !res.spawnErrorCode) {
      return false;
    }
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyWinError(res, 'verifica');
    }
    return true;
  }
}
