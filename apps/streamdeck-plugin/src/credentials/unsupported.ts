import { CredentialStoreError, type CredentialStore } from './types.ts';

/**
 * Backend esplicitamente non supportato per Linux e altre piattaforme non coperte
 * dall'app Elgato Stream Deck. Nessun fallback in chiaro su disco.
 */
export class UnsupportedCredentialStore implements CredentialStore {
  readonly backend = 'unsupported' as const;
  private readonly platform: string;

  constructor(platform: string) {
    this.platform = platform;
  }

  private fail(): never {
    throw new CredentialStoreError(
      'unsupported_platform',
      `Conservazione sicura delle credenziali non supportata sulla piattaforma "${this.platform}" (supportate: macOS Keychain e Windows Credential Manager)`,
    );
  }

  async set(_keyId: string, _secret: string): Promise<void> {
    this.fail();
  }

  async get(_keyId: string): Promise<string | null> {
    this.fail();
  }

  async delete(_keyId: string): Promise<boolean> {
    this.fail();
  }

  async has(_keyId: string): Promise<boolean> {
    this.fail();
  }
}
