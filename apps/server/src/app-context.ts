import type { Config } from './core/config.ts';
import type { Database } from './core/db/database.ts';
import type { EventBus } from './core/events/bus.ts';
import type { Logger, LogRing } from './core/logger.ts';
import type { KeyManager } from './core/security/keys.ts';
import type { AuditLog } from './core/audit.ts';
import type { IntegrationRegistry } from './core/integrations.ts';
import type { App, Guards } from './api/http.ts';
import type { AdminHub } from './api/admin-hub.ts';
import type { AuthService } from './modules/auth/service.ts';

/** Servizi condivisi passati ai moduli dal punto di composizione. */
export interface AppContext {
  config: Config;
  db: Database;
  log: Logger;
  logRing: LogRing;
  bus: EventBus;
  keys: KeyManager;
  audit: AuditLog;
  integrations: IntegrationRegistry;
  auth: AuthService;
  app: App;
  guards: Guards;
  adminHub: AdminHub;
  /** Riavvio ordinato del server nello stesso processo (es. dopo aver preparato un ripristino). */
  requestRestart(reason: string): void;
}
