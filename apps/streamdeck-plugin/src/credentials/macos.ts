import {
  CREDENTIAL_SERVICE_NAME,
  CredentialStoreError,
  accountForKey,
  validateSecret,
  type CommandResult,
  type CommandRunner,
  type CredentialStore,
} from './types.ts';

const SECURITY_BIN = '/usr/bin/security';
const DEFAULT_TIMEOUT_MS = 5000;
const HEX_PREFIX = 'sfhex:';
const HEX_VALUE_RE = /^sfhex:([0-9a-f]+)$/;

// Codici di uscita noti di /usr/bin/security (macOS Security.framework):
// - 44: errSecItemNotFound (-25300)
// - 36: errSecInteractionNotAllowed (-25308, Keychain bloccato o sessione non interattiva)
// - 51: errSecAuthFailed (-25293, autenticazione Keychain fallita/negata)
const EXIT_ITEM_NOT_FOUND = 44;
const EXIT_LOCKED_CODES = new Set([36, 51]);

function classifyMacError(res: CommandResult, op: string): CredentialStoreError {
  if (res.timedOut) {
    return new CredentialStoreError('timeout', `Timeout durante ${op} su macOS Keychain`);
  }
  if (res.spawnErrorCode === 'ENOENT' || res.spawnErrorCode === 'EACCES') {
    return new CredentialStoreError('vault_unavailable', 'macOS Keychain (/usr/bin/security) non disponibile');
  }
  if (res.code !== null && EXIT_LOCKED_CODES.has(res.code)) {
    return new CredentialStoreError('vault_locked', 'macOS Keychain bloccato o accesso negato');
  }
  if (/errSecInteractionNotAllowed|User interaction is not allowed|keychain.*locked/i.test(res.stderr)) {
    return new CredentialStoreError('vault_locked', 'macOS Keychain bloccato o accesso negato');
  }
  return new CredentialStoreError('io_error', `Operazione ${op} su macOS Keychain fallita (exit ${res.code ?? 'null'})`);
}

function encodeSecretHex(secret: string): string {
  return `${HEX_PREFIX}${Buffer.from(secret, 'utf8').toString('hex')}`;
}

function decodeSecretHex(raw: string): string {
  const trimmed = raw.trim();
  const m = HEX_VALUE_RE.exec(trimmed);
  if (!m || m[1]!.length % 2 !== 0) {
    throw new CredentialStoreError('io_error', 'Formato credenziale non riconosciuto nel Keychain');
  }
  return Buffer.from(m[1]!, 'hex').toString('utf8');
}

/**
 * Backend macOS Keychain basato su `/usr/bin/security` (shell: false).
 *
 * - `set`: usa `/usr/bin/security -i` passando via stdin `add-generic-password -U -s <service> -a <account> -w sfhex:<hex>\n`.
 *   L'encoding esadecimale contiene solo `[a-z0-9:]` (impossibile quoting/injection nel parser interattivo),
 *   il segreto non compare mai in argv/env/file temporanei, e `-U` aggiorna atomicamente l'elemento esistente
 *   senza cancellare la vecchia credenziale in caso di errore.
 * - `get`: usa `find-generic-password -s <service> -a <account> -w` (flag `-w` senza argomento segreto) e decodifica `sfhex:`.
 * - `has`: usa `find-generic-password -s <service> -a <account>` senza `-w` (non estrae il segreto).
 * - `delete`: usa `delete-generic-password -s <service> -a <account>`.
 */
export class MacOsCredentialStore implements CredentialStore {
  readonly backend = 'macos-keychain' as const;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(runner: CommandRunner, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.runner = runner;
    this.timeoutMs = timeoutMs;
  }

  async set(keyId: string, secret: string): Promise<void> {
    const account = accountForKey(keyId);
    const validSecret = validateSecret(secret);
    const encoded = encodeSecretHex(validSecret);
    // Solo caratteri sicuri (service costante, account api-key:<ULID>, encoded sfhex:[0-9a-f]+).
    const stdin = `add-generic-password -U -s ${CREDENTIAL_SERVICE_NAME} -a ${account} -w ${encoded}\n`;
    const res = await this.runner.exec(SECURITY_BIN, ['-i'], { stdin, timeoutMs: this.timeoutMs });
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyMacError(res, 'salvataggio');
    }
  }

  async get(keyId: string): Promise<string | null> {
    const account = accountForKey(keyId);
    const res = await this.runner.exec(
      SECURITY_BIN,
      ['find-generic-password', '-s', CREDENTIAL_SERVICE_NAME, '-a', account, '-w'],
      { timeoutMs: this.timeoutMs },
    );
    if (res.code === EXIT_ITEM_NOT_FOUND && !res.timedOut && !res.spawnErrorCode) {
      return null;
    }
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyMacError(res, 'lettura');
    }
    return decodeSecretHex(res.stdout);
  }

  async delete(keyId: string): Promise<boolean> {
    const account = accountForKey(keyId);
    const res = await this.runner.exec(
      SECURITY_BIN,
      ['delete-generic-password', '-s', CREDENTIAL_SERVICE_NAME, '-a', account],
      { timeoutMs: this.timeoutMs },
    );
    if (res.code === EXIT_ITEM_NOT_FOUND && !res.timedOut && !res.spawnErrorCode) {
      return false;
    }
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyMacError(res, 'cancellazione');
    }
    return true;
  }

  async has(keyId: string): Promise<boolean> {
    const account = accountForKey(keyId);
    const res = await this.runner.exec(
      SECURITY_BIN,
      ['find-generic-password', '-s', CREDENTIAL_SERVICE_NAME, '-a', account],
      { timeoutMs: this.timeoutMs },
    );
    if (res.code === EXIT_ITEM_NOT_FOUND && !res.timedOut && !res.spawnErrorCode) {
      return false;
    }
    if (res.timedOut || res.spawnErrorCode || res.code !== 0) {
      throw classifyMacError(res, 'verifica');
    }
    return true;
  }
}
