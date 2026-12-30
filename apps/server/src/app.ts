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
import { requireHolds } from './core/restore-holds.ts';
import { RESTORE_SAFETY_MIGRATIONS, RestoreSafetyError, finalizeRestore, restoreToFinalize, verifyRestoredDatabase } from './core/restore-safety.ts';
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
import type { EffectsModule } from './modules/effects/module.ts';
import { EFFECTS_MIGRATIONS } from './modules/effects/store.ts';
import { registerEffectsStatic } from './modules/effects/static.ts';
import { integrationsModule, registerIntegrationSubActions, type IntegrationsModule } from './modules/integrations/module.ts';
import { bridgeModule, type BridgeModule } from './modules/bridge/module.ts';
import { EXTAPI_MIGRATIONS } from './modules/extapi/migrations.ts';
import { MODERATION_MIGRATIONS } from './modules/moderation/store.ts';
import { COMMUNITY_MIGRATIONS } from './modules/community/store.ts';
import { holdChannelRewards } from './modules/community/channel-rewards-restore.ts';
import { holdAutomation } from './modules/community/channel-rewards-restore-runs.ts';
import { ChannelRewardsStore } from './modules/community/channel-rewards-store.ts';
import { recoveryModule } from './modules/recovery/module.ts';
import { SOUNDBOARD_MIGRATIONS } from './modules/soundboard/store.ts';
import { CREATOR_MIGRATIONS } from './modules/creator/store.ts';
import type { CreatorModule } from './modules/creator/module.ts';
import { MODULE_REGISTRY_MIGRATIONS, ModuleRegistry, parseDisabledEnv } from './core/module-registry.ts';
import { Scheduler } from './core/scheduler.ts';
import { QueueManager } from './core/queue.ts';
import { OutboundHttp } from './core/net/outbound.ts';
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
  /** Moduli, per diagnostica e test. `effects` è null se il modulo è disattivato. */
  modules: { automation: AutomationModule; overlays: OverlaysModule; effects: EffectsModule | null; integrations: IntegrationsModule; bridge: BridgeModule; creator: CreatorModule | null };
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
  applyPendingRestore(config.dataDir, log);
  // Letto dal disco, non dal risultato qui sopra: il ripristino può essere stato applicato da un avvio precedente, poi interrotto.
  const toFinalize = restoreToFinalize(config.dataDir);
  const db = new Database(join(config.dataDir, 'streamforge.db'));
  if (toFinalize) verifyRestoredDatabase(db, toFinalize);
  const keys = new KeyManager({ dataDir: config.dataDir, db, log });
  let restartReason: (r: string) => void = () => {};
  const restartRequested = new Promise<string>((resolve) => (restartReason = resolve));

  const scheduler = new Scheduler({ log });
  const queues = new QueueManager();
  const audit = new AuditLog(db);
  const bus = new EventBus({ db, log });
  const integrations = new IntegrationRegistry({ bus, log });
  const auth = new AuthService(db, audit, log.child({ module: 'auth' }));
  const { app, guards } = await createHttp({ config, log, auth });
  const adminHub = new AdminHub((id) => auth.sessionRole(id), scheduler);
  const registry = new ModuleRegistry({ db, forcedOff: parseDisabledEnv(process.env.STREAMFORGE_DISABLED_MODULES) });
  const outbound = new OutboundHttp({ log: log.child({ module: 'outbound' }) });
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
    scheduler,
    queues,
    modules: registry,
    outbound,
    requestRestart: (reason) => {
      log.warn({ reason }, 'Riavvio richiesto');
      restartReason(reason);
    },
  };

  const host = new ModuleHost(log);
  host.add({
    name: 'auth',
    migrations: AUTH_MIGRATIONS,
    init: () => registerAuthRoutes(app, { auth, guards, config, audit, onSessionEnded: (id) => adminHub.endSession(id), onRoleChanged: () => adminHub.refreshRoles(), enabledModules: () => registry.enabledIds() }),
  });
  host.add(eventsModule(ctx));
  const overlays = overlaysModule(ctx);
  host.add(overlays);
  const automation = automationModule(ctx);
  host.add(automation);
  registerOverlaySubActions(automation.engine, overlays);
  // Parte statica dei moduli opzionali (campi cifrati), attiva anche con il modulo spento.
  registerEffectsStatic(ctx);
  const integrationsMod = integrationsModule(ctx, { enabled: (id) => registry.isEnabled(id) });
  host.add(integrationsMod);
  registerIntegrationSubActions(automation.engine, ctx);
  const bridgeMod = bridgeModule(ctx, { automation: automation.engine, enabled: () => registry.isEnabled('bridge') });
  host.add(bridgeMod);
  // Sempre attivo: le sospensioni si devono poter consultare e rilasciare anche con Community o Twitch spenti.
  const rewards = new ChannelRewardsStore(db);
  host.add(
    recoveryModule(ctx, {
      automation,
      link: (id) => rewards.link(id),
      redemption: (ref) => {
        const [platform, broadcasterId, redemptionId] = ref.split(':');
        return platform === 'twitch' && broadcasterId && redemptionId ? rewards.redemption({ platform, broadcasterId, redemptionId }) : null;
      },
    }),
  );
  host.add(systemModule(ctx, { overlayClients: () => overlays.gateway.count() }));
  // Schema di tutti i moduli, anche di quelli disattivati: il database resta coerente e i dati di
  // un modulo spento tornano disponibili quando lo si riattiva.
  const optionalMigrations = [...EFFECTS_MIGRATIONS, ...EXTAPI_MIGRATIONS, ...MODERATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS, ...SOUNDBOARD_MIGRATIONS, ...CREATOR_MIGRATIONS];
  const allMigrations = () => [...EVENT_BUS_MIGRATIONS, ...AUDIT_MIGRATIONS, ...KEY_MIGRATIONS, ...MODULE_REGISTRY_MIGRATIONS, ...RESTORE_SAFETY_MIGRATIONS, ...host.migrations(), ...optionalMigrations];
  host.add(securityModule(ctx, { knownMigrations: () => new Set(allMigrations().map((m) => m.id)) }));

  const result = await migrate(db, allMigrations(), join(config.dataDir, 'backups'));
  if (result.applied.length) log.info({ applied: result.applied, backup: result.backupFile }, 'Migrazioni del database applicate');
  registry.load();

  // Moduli opzionali: importati solo se attivi (il codice di un modulo spento non viene caricato).
  let effects: EffectsModule | null = null;
  if (registry.isEnabled('effects')) {
    const { effectsModule } = await import('./modules/effects/module.ts');
    effects = effectsModule(ctx, { overlays, automation });
    host.add(effects);
  } else automation.engine.markUnavailable('effects.', 'Il modulo «Effetti interattivi» è disattivato');
  if (registry.isEnabled('moderation')) {
    const { moderationModule } = await import('./modules/moderation/module.ts');
    host.add(moderationModule(ctx, { automation }));
  } else automation.engine.markUnavailable('moderation.', 'Il modulo «Moderazione» è disattivato');
  if (registry.isEnabled('community')) {
    const { communityModule } = await import('./modules/community/module.ts');
    host.add(communityModule(ctx, { automation, overlays }));
  } else automation.engine.markUnavailable('community.', 'Il modulo «Community» è disattivato');
  if (registry.isEnabled('soundboard') && effects) {
    const { soundboardModule } = await import('./modules/soundboard/module.ts');
    host.add(soundboardModule(ctx, { automation, effects, overlays }));
  } else automation.engine.markUnavailable('soundboard.', 'Il modulo «Soundboard» è disattivato');
  let creator: CreatorModule | null = null;
  if (registry.isEnabled('creator')) {
    const { creatorModule } = await import('./modules/creator/module.ts');
    creator = creatorModule(ctx, { automation, overlays });
    host.add(creator);
  } else automation.engine.markUnavailable('creator.', 'Il modulo «Creator Tools» è disattivato');
  if (registry.isEnabled('youtube')) {
    const { youtubeModule } = await import('./modules/youtube/module.ts');
    host.add(youtubeModule(ctx, { config: integrationsMod.config }));
  } else integrations.markDisabled('youtube', 'YouTube');
  if (registry.isEnabled('extapi')) {
    const { extApiModule } = await import('./modules/extapi/module.ts');
    host.add(extApiModule(ctx, { automation }));
  }
  // Rotte delle integrazioni con il modulo spento: 404 come per i moduli non caricati.
  const integrationPrefixes: [string, 'twitch' | 'youtube' | 'obs' | 'bridge'][] = [
    ['/api/v1/integrations/youtube', 'youtube'],
    ['/api/v1/integrations/twitch', 'twitch'],
    ['/api/v1/integrations/obs', 'obs'],
    ['/api/v1/bridge/', 'bridge'],
    ['/api/bridge/v1/', 'bridge'],
    ['/ws/bridge', 'bridge'],
  ];
  const offPrefixes = integrationPrefixes.filter(([, id]) => !registry.isEnabled(id)).map(([p]) => p);
  if (offPrefixes.length) {
    // SR-08: si confronta la rotta trovata dal router (percorso già decodificato e normalizzato),
    // non `req.url` grezzo: `/api/v1/integrations/%74witch` arriva alla rotta di Twitch ma non
    // inizia con il prefisso. Le richieste senza rotta finiscono comunque in 404.
    // Si controlla anche il percorso decodificato, per una futura rotta con parametri (`/:id`).
    const decoded = (raw: string) => {
      const path = raw.split('?')[0] ?? '';
      try {
        return decodeURIComponent(path);
      } catch {
        return path;
      }
    };
    app.addHook('onRequest', async (req, reply) => {
      const paths = [req.routeOptions?.url, decoded(req.url)].filter((x): x is string => !!x);
      if (paths.some((u) => offPrefixes.some((p) => u.startsWith(p)))) return reply.code(404).send({ statusCode: 404, error: 'module_disabled', message: 'Modulo disattivato' });
    });
  }
  log.info({ modules: registry.enabledIds() }, 'Moduli attivi');

  // Dopo le migrazioni (key_state) e dopo che i moduli hanno registrato i propri campi cifrati.
  keys.open();
  // Le protezioni dopo un ripristino vanno confermate prima di avviare qualunque modulo: se falliscono, il server non parte.
  if (toFinalize) {
    finalizeRestore(db, config.dataDir, toFinalize, {
      log,
      audit,
      revokeSessions: () => auth.revokeAllSessions(),
      // Revoca anche i dispositivi Desktop Bridge presenti nel backup: impedisce che un ripristino
      // riattivi dispositivi revocati dopo la creazione del backup.
      revokeBridgeDevices: () => db.run('UPDATE bridge_devices SET revoked_at = ? WHERE revoked_at IS NULL', [new Date().toISOString()]).changes,
      // Anche con Community spento o Twitch non configurato: le tabelle esistono sempre.
      // Prima di `host.init()`: il motore e il bus riprendono solo ciò che trovano ancora in coda o in corso.
      hold: (restoreId, at) => ({
        ...holdChannelRewards(db, restoreId, at),
        ...holdAutomation(db, automation.store, (id) => bus.getEvent(id), restoreId, at),
        // Tutte, non solo quelle revocate dopo il backup: il backup non può saperlo. Quelle già revocate conservano la loro data.
        apiKeysRevoked: db.run('UPDATE api_keys SET revoked_at = ? WHERE revoked_at IS NULL', [at]).changes,
        // Lo stesso vale per i webhook in entrata. Un'impronta è esadecimale: questo valore non corrisponde a nessun indirizzo, neppure
        // riaccendendo la riga, che resta con il suo nome per sapere quali ricreare.
        webhooksRevoked: db.run("UPDATE webhooks SET enabled = 0, hash = 'revoked:' || id, hint = 'revocato' WHERE hash NOT LIKE 'revoked:%'").changes,
      }),
    });
  }

  // Con o senza un ripristino: un server che non può leggere le sospensioni non deve credere che non ce ne siano.
  try {
    requireHolds(db);
  } catch (e) {
    throw new RestoreSafetyError('holds_unavailable', `Sospensioni dopo un ripristino non verificabili (${e instanceof Error ? e.message : String(e)})`);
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
    modules: { automation, overlays, effects, integrations: integrationsMod, bridge: bridgeMod, creator },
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
      scheduler.stop();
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
