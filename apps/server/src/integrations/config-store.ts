import { AsyncLocalStorage } from 'node:async_hooks';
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

const NOT_SYNC = 'La transazione dello store accetta solo callback sincrone';

/** Valore di una callback sincrona: una Promise non è ammessa (`never`). */
type Sync<T> = T & (T extends PromiseLike<unknown> ? never : unknown);

export class IntegrationConfigStore {
  private readonly db: Database;
  private readonly keys: KeyManager;
  /** Transazione in cui è nato il codice in esecuzione: dopo la chiusura le sue scritture sono rifiutate. */
  private readonly scope = new AsyncLocalStorage<{ open: boolean }>();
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

  /**
   * Più scritture dello store in un'unica transazione SQLite: tutte o nessuna. Restituisce il valore della callback e
   * ne propaga l'errore dopo il rollback. Annidabile (savepoint).
   * La callback è sincrona: niente attese né chiamate di rete. Una funzione `async` è rifiutata senza eseguirla; una
   * callback che restituisce una Promise viene annullata, e ciò che ha avviato non può più scrivere nello store.
   */
  transaction<T>(fn: () => Sync<T>): T {
    if (Object.prototype.toString.call(fn) === '[object AsyncFunction]') throw new TypeError(NOT_SYNC);
    const scope = { open: true };
    try {
      return this.db.transaction(() => {
        const out = this.scope.run(scope, fn) as T;
        if (typeof (out as { then?: unknown } | null | undefined)?.then === 'function') {
          void Promise.resolve(out).catch(() => undefined); // l'errore da riportare è l'uso non valido
          throw new TypeError(NOT_SYNC);
        }
        return out;
      });
    } finally {
      scope.open = false;
    }
  }

  private write(sql: string, params: string[]): void {
    if (this.scope.getStore()?.open === false) throw new Error('Scrittura rifiutata: la transazione da cui proviene è già conclusa');
    this.db.run(sql, params);
  }

  get<T extends object>(id: string, def: T): T {
    const r = this.db.get<{ config: string }>('SELECT config FROM integration_config WHERE id = ?', [id]);
    return r ? { ...def, ...(JSON.parse(r.config) as Partial<T>) } : def;
  }

  set(id: string, config: object): void {
    this.write('INSERT INTO integration_config (id, config, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at', [id, JSON.stringify(config), new Date().toISOString()]);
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
      this.write('DELETE FROM integration_secrets WHERE id = ?', [id]);
      return;
    }
    this.write('INSERT INTO integration_secrets (id, value_enc, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at', [id, this.keys.encrypt(value, `integration_secrets:value:${id}`), new Date().toISOString()]);
  }

  clear(integration: string): void {
    this.write('DELETE FROM integration_secrets WHERE id LIKE ?', [`${integration}:%`]);
    this.write('DELETE FROM integration_config WHERE id = ?', [integration]);
  }
}
