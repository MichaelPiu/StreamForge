import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import type { Config } from './core/config.ts';
import { Database } from './core/db/database.ts';
import { migrate } from './core/db/migrate.ts';
import { EVENT_BUS_MIGRATIONS, EventBus } from './core/events/bus.ts';
import { AUDIT_MIGRATIONS, AuditLog } from './core/audit.ts';
import { IntegrationRegistry } from './core/integrations.ts';
import { type Logger, LogRing, createLogger } from './core/logger.ts';
import { ModuleHost } from './core/modules.ts';
import { KEY_MIGRATIONS, KeyManager } from './core/security/keys.ts';
import { applyPendingRestore } from './core/backup.ts';
import { createHttp, type App } from './api/http.ts';
import { AdminHub } from './api/admin-hub.ts';
import type { AppContext } from './app-context.ts';
import { AUTH_MIGRATIONS, AuthService } from './modules/auth/service.ts';
import { registerAuthRoutes } from './modules/auth/routes.ts';
import { eventsModule } from './modules/events/module.ts';
import { overlaysModule, registerOverlaySubActions, type OverlaysModule } from './modules/overlays/module.ts';
import { systemModule } from './modules/system/module.ts';
import { securityModule } from './modules/security/module.ts';
import { automationModule, type AutomationModule } from './modules/automation/module.ts';
import { effectsModule, type EffectsModule } from './modules/effects/module.ts';
import { integrationsModule, registerIntegrationSubActions, type IntegrationsModule } from './modules/integrations/module.ts';
import { extApiModule } from './modules/extapi/module.ts';
import { createConnectors } from './integrations/index.ts';

export interface StreamForge {
  app: App;
  ctx: AppContext;
  /** Avvia moduli, dispatcher eventi e integrazioni (senza aprire la porta). */
  start(): Promise<void>;
  listen(): Promise<string>;
  close(): Promise<void>;
  /** Si risolve quando un modulo chiede il riavvio (main.ts chiude e ricostruisce l'app). */
  restartRequested: Promise<string>;
  /** Moduli della milestone, per diagnostica e test. */
  modules: { automation: AutomationModule; overlays: OverlaysModule; effects: EffectsModule; integrations: IntegrationsModule };
}

/**
 * Punto di composizione: l'unico file che conosce tutti i moduli concreti.
 * Usato sia da main.ts sia dai test (che passano config e logger propri).
 */
export async function buildApp(config: Config, opts: { log?: Logger; logRing?: LogRing } = {}): Promise<StreamForge> {
  const logRing = opts.logRing ?? new LogRing();
  const log = opts.log ?? createLogger({ level: config.logLevel, ring: logRing });

  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  // Un ripristino preparato si applica qui, prima di aprire il database.
  const restore = applyPendingRestore(config.dataDir, log);
  const db = new Database(join(config.dataDir, 'streamforge.db'));
  const keys = new KeyManager({ dataDir: config.dataDir, db, log });
  let restartReason: (r: string) => void = () => {};
  const restartRequested = new Promise<string>((resolve) => (restartReason = resolve));

  const audit = new AuditLog(db);
  const bus = new EventBus({ db, log });
  const integrations = new IntegrationRegistry({ bus, log });
  const auth = new AuthService(db, audit, log.child({ module: 'auth' }));
  const { app, guards } = await createHttp({ config, log, auth });
  const adminHub = new AdminHub((id) => auth.sessionExists(id));
  adminHub.register(app, config);

  const ctx: AppContext = {
    config,
    db,
    log,
    logRing,
    bus,
    keys,
    audit,
    integrations,
    auth,
    app,
    guards,
    adminHub,
    requestRestart: (reason) => {
      log.warn({ reason }, 'Riavvio richiesto');
      restartReason(reason);
    },
  };

  const host = new ModuleHost(log);
  host.add({
    name: 'auth',
    migrations: AUTH_MIGRATIONS,
    init: () => registerAuthRoutes(app, { auth, guards, config, audit, onSessionEnded: (id) => adminHub.endSession(id) }),
  });
  host.add(eventsModule(ctx));
  const overlays = overlaysModule(ctx);
  host.add(overlays);
  const automation = automationModule(ctx);
  host.add(automation);
  registerOverlaySubActions(automation.engine, overlays);
  const effects = effectsModule(ctx, { overlays, automation });
  host.add(effects);
  const integrationsMod = integrationsModule(ctx);
  host.add(integrationsMod);
  registerIntegrationSubActions(automation.engine, ctx);
  host.add(extApiModule(ctx, { automation }));
  host.add(systemModule(ctx, { overlayClients: () => overlays.gateway.count() }));
  const allMigrations = () => [...EVENT_BUS_MIGRATIONS, ...AUDIT_MIGRATIONS, ...KEY_MIGRATIONS, ...host.migrations()];
  host.add(securityModule(ctx, { knownMigrations: () => new Set(allMigrations().map((m) => m.id)) }));

  const result = await migrate(db, allMigrations(), join(config.dataDir, 'backups'));
  if (result.applied.length) log.info({ applied: result.applied, backup: result.backupFile }, 'Migrazioni del database applicate');

  // Dopo le migrazioni (key_state) e dopo che i moduli hanno registrato i propri campi cifrati.
  keys.open();
  if (restore.restored) {
    const revoked = auth.revokeAllSessions();
    audit.record({ actorType: 'system', action: 'backup.restored', details: { backupCreatedAt: restore.backupCreatedAt, preRestoreDir: restore.preRestoreDir, sessionsRevoked: revoked } });
  }

  await host.init();
  for (const c of createConnectors(ctx)) integrations.register(c);

  if (config.publicDir) registerStatic(app, config.publicDir, log);

  await auth.bootstrapFromEnv(config.adminUsername, config.adminPassword);

  let started = false;
  let closed = false;
  const start = async () => {
    if (started) return;
    started = true;
    await host.start();
    bus.start();
    await integrations.startAll();
    auth.pruneExpired();
    audit.prune();
  };

  return {
    app,
    ctx,
    start,
    restartRequested,
    modules: { automation, overlays, effects, integrations: integrationsMod },
    async listen() {
      await start();
      const addr = await app.listen({ host: config.host, port: config.port });
      log.info({ address: addr, version: config.version }, 'StreamForge in ascolto');
      return addr;
    },
    async close() {
      if (closed) return;
      closed = true;
      adminHub.close();
      overlays.gateway.close();
      await app.close();
      await integrations.stopAll();
      await bus.stop();
      await host.stop();
      try {
        db.checkpoint();
      } catch {
        /* */
      }
      db.close();
    },
  };
}

function registerStatic(app: App, publicDir: string, log: Logger): void {
  const dashboard = join(publicDir, 'dashboard');
  const overlay = join(publicDir, 'overlay');
  if (!existsSync(join(dashboard, 'index.html')) || !existsSync(join(overlay, 'index.html'))) {
    log.warn({ publicDir }, 'Interfaccia web non trovata: esegui "npm run build"');
    return;
  }
  const setHeaders = (reply: { header(k: string, v: string): unknown }, path: string) => {
    reply.header('Cache-Control', path.endsWith('.html') ? 'no-store' : 'public, max-age=31536000, immutable');
  };
  app.register(fastifyStatic, { root: dashboard, prefix: '/', wildcard: false, index: false, setHeaders });
  app.register(fastifyStatic, { root: overlay, prefix: '/overlay-assets/', decorateReply: false, index: false, setHeaders });

  // Pagina overlay per OBS: lo stesso HTML per ogni token; il token viene verificato via WebSocket.
  app.get('/overlay/:kind/:token', async (_req, reply) => reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').sendFile('index.html', overlay));

  // Applicazione a pagina singola: le rotte del client restituiscono index.html.
  app.setNotFoundHandler((req, reply) => {
    const reserved = ['/api/', '/ws/', '/overlay/', '/overlay-assets/'].some((p) => req.url.startsWith(p));
    if (req.method === 'GET' && !reserved) {
      return reply.header('Cache-Control', 'no-store').sendFile('index.html', dashboard);
    }
    return reply.code(404).send({ statusCode: 404, error: 'not_found', message: 'Risorsa non trovata' });
  });
}
