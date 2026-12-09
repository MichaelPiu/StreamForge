/**
 * Interfaccia multipiattaforma per la conservazione sicura delle credenziali
 * nel plugin Elgato Stream Deck (Fase 3, Step 3.3a).
 *
 * Vincoli:
 * - Nessun segreto in GlobalSettings, ActionSettings, argomenti CLI, env, log o file temporanei.
 * - Nessun fallback in chiaro: se il vault OS non è disponibile si fallisce esplicitamente.
 */

export const CREDENTIAL_SERVICE_NAME = 'com.michaelpiu.streamforge.streamdeck';
export const CREDENTIAL_ACCOUNT_PREFIX = 'api-key:';

/** ULID standard a 26 caratteri (Crockford Base32 maiuscolo), coerente con `sfk_<id>_<secret>`. */
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_SECRET_BYTES = 1024;

export type CredentialStoreErrorCode =
  | 'unsupported_platform'
  | 'vault_unavailable'
  | 'vault_locked'
  | 'invalid_key_id'
  | 'invalid_secret'
  | 'timeout'
  | 'io_error';

export class CredentialStoreError extends Error {
  readonly code: CredentialStoreErrorCode;

  constructor(code: CredentialStoreErrorCode, message: string) {
    super(message);
    this.name = 'CredentialStoreError';
    this.code = code;
  }
}

export type CredentialBackendKind = 'macos-keychain' | 'windows-credman' | 'unsupported';

export interface CredentialStore {
  readonly backend: CredentialBackendKind;
  set(keyId: string, secret: string): Promise<void>;
  get(keyId: string): Promise<string | null>;
  delete(keyId: string): Promise<boolean>;
  has(keyId: string): Promise<boolean>;
}

export interface CommandRunOptions {
  /** Dati sensibili passati esclusivamente via stdin (mai in argv o env). */
  stdin?: string;
  /** Timeout esplicito in millisecondi. */
  timeoutMs?: number;
  /** Ambiente minimo del processo figlio (nessun segreto). */
  env?: Record<string, string>;
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnErrorCode?: string;
}

/** Runner di processi iniettabile per test automatici senza vault reale. */
export interface CommandRunner {
  exec(file: string, args: readonly string[], options?: CommandRunOptions): Promise<CommandResult>;
}

export function validateKeyId(keyId: unknown): string {
  if (typeof keyId !== 'string' || !ULID_RE.test(keyId)) {
    throw new CredentialStoreError('invalid_key_id', 'keyId non valido: atteso identificativo ULID a 26 caratteri');
  }
  return keyId;
}

export function validateSecret(secret: unknown): string {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new CredentialStoreError('invalid_secret', 'Segreto mancante o non valido');
  }
  const bytes = Buffer.byteLength(secret, 'utf8');
  if (bytes > MAX_SECRET_BYTES) {
    throw new CredentialStoreError('invalid_secret', `Segreto oltre il limite di ${MAX_SECRET_BYTES} byte`);
  }
  return secret;
}

export function accountForKey(keyId: string): string {
  return `${CREDENTIAL_ACCOUNT_PREFIX}${validateKeyId(keyId)}`;
}
