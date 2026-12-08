import type { Migration } from '../../core/db/migrate.ts';

/**
 * Schema additivo per il Desktop Bridge (fase 2, 0.4.0).
 * - bridge_devices: dispositivi abbinati con token in hash SHA-256, permessi granulari, allowlist e stato di revoca.
 * - bridge_pairings: codici di abbinamento monouso a scadenza, salvati solo come hash SHA-256.
 */
export const BRIDGE_MIGRATIONS: Migration[] = [
  {
    id: 'bridge/0001_desktop_bridge',
    sql: `
      CREATE TABLE bridge_devices (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        token_hash   TEXT NOT NULL,
        token_hint   TEXT NOT NULL,
        platform     TEXT,
        hostname     TEXT,
        version      TEXT,
        permissions  TEXT NOT NULL CHECK (json_valid(permissions)),
        allowlist    TEXT NOT NULL CHECK (json_valid(allowlist)),
        revoked_at   TEXT,
        created_at   TEXT NOT NULL,
        last_seen_at TEXT
      );
      CREATE INDEX bridge_devices_revoked ON bridge_devices(revoked_at);

      CREATE TABLE bridge_pairings (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        code_hash    TEXT NOT NULL UNIQUE,
        permissions  TEXT NOT NULL CHECK (json_valid(permissions)),
        allowlist    TEXT NOT NULL CHECK (json_valid(allowlist)),
        expires_at   TEXT NOT NULL,
        used_at      TEXT,
        device_id    TEXT,
        created_by   TEXT,
        created_at   TEXT NOT NULL
      );
      CREATE INDEX bridge_pairings_expires ON bridge_pairings(expires_at);
    `,
  },
];
