import type { Database } from '../core/db/database.ts';
import type { Migration } from '../core/db/migrate.ts';
import { KeysLockedError, type KeyManager } from '../core/security/keys.ts';

/**
 * Configurazione delle integrazioni: impostazioni in chiaro (non segrete) e segreti cifrati con la
 * master key (token OAuth, password di OBS), con AAD legata a integrazione e nome del segreto.
 */

export const INTEGRATION_MIGRATIONS: Migration[] = [
  {
    id: 'integrations/0001_config',
    sql: `
      CREATE TABLE integration_config (
        id         TEXT PRIMARY KEY,
        config     TEXT NOT NULL CHECK (json_valid(config)),
        updated_at TEXT NOT NULL
      );
      CREATE TABLE integration_secrets (
        id         TEXT PRIMARY KEY,
        value_enc  TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
];

export class IntegrationConfigStore {
  private readonly db: Database;
  private readonly keys: KeyManager;
  constructor(db: Database, keys: KeyManager) {
    this.db = db;
    this.keys = keys;
    keys.registerField({
      name: 'segreti delle integrazioni',
      table: 'integration_secrets',
      idColumn: 'id',
      column: 'value_enc',
      aad: (id) => `integration_secrets:value:${id}`,
      onReset: () => this.db.run('DELETE FROM integration_secrets').changes,
    });
  }

  get<T extends object>(id: string, def: T): T {
    const r = this.db.get<{ config: string }>('SELECT config FROM integration_config WHERE id = ?', [id]);
    return r ? { ...def, ...(JSON.parse(r.config) as Partial<T>) } : def;
  }

  set(id: string, config: object): void {
    this.db.run('INSERT INTO integration_config (id, config, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at', [id, JSON.stringify(config), new Date().toISOString()]);
  }

  secret(integration: string, name: string): string | null {
    const id = `${integration}:${name}`;
    const r = this.db.get<{ value_enc: string }>('SELECT value_enc FROM integration_secrets WHERE id = ?', [id]);
    if (!r?.value_enc) return null;
    try {
      return this.keys.decrypt(r.value_enc, `integration_secrets:value:${id}`);
    } catch (e) {
      if (e instanceof KeysLockedError) return null;
      throw e;
    }
  }

  setSecret(integration: string, name: string, value: string | null): void {
    const id = `${integration}:${name}`;
    if (value === null) {
      this.db.run('DELETE FROM integration_secrets WHERE id = ?', [id]);
      return;
    }
    this.db.run('INSERT INTO integration_secrets (id, value_enc, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at', [id, this.keys.encrypt(value, `integration_secrets:value:${id}`), new Date().toISOString()]);
  }

  clear(integration: string): void {
    this.db.run('DELETE FROM integration_secrets WHERE id LIKE ?', [`${integration}:%`]);
    this.db.run('DELETE FROM integration_config WHERE id = ?', [integration]);
  }
}
