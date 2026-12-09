import type { Migration } from '../../core/db/migrate.ts';

/** Schema del modulo API esterna: sempre applicato, anche con il modulo disattivato (schema coerente). */
export const EXTAPI_MIGRATIONS: Migration[] = [
  {
    id: 'extapi/0001_keys_hooks',
    sql: `
      CREATE TABLE api_keys (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        hash       TEXT NOT NULL,
        scopes     TEXT NOT NULL CHECK (json_valid(scopes)),
        created_at TEXT NOT NULL,
        last_used  TEXT
      );
      CREATE TABLE webhooks (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        hash       TEXT NOT NULL UNIQUE,
        hint       TEXT NOT NULL,
        enabled    INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_used  TEXT
      );
    `,
  },
  {
    id: 'extapi/0002_key_revocation',
    sql: `
      ALTER TABLE api_keys ADD COLUMN revoked_at TEXT;
      CREATE INDEX idx_api_keys_revoked ON api_keys(revoked_at);
    `,
  },
];
