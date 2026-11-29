import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Type } from 'typebox';
import type { Diagnostics } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { appliedCount } from '../../core/db/migrate.ts';
import { HttpError } from '../../api/http.ts';
import { ModuleError } from '../../core/module-registry.ts';

const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;
const LOOP_RESOLUTION_MS = 10;
/** L'istogramma misura il tempo reale tra due campioni: il ritardo è quanto supera l'intervallo di campionamento. */
const lagMs = (ns: number) => Math.max(0, Math.round((ns / 1e6 - LOOP_RESOLUTION_MS) * 10) / 10);

/** Diagnostica, log, audit log ed elenco integrazioni (Logging & Diagnostics). */
export function systemModule(ctx: AppContext, deps: { overlayClients: () => number }): AppModule {
  const loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  let lastCpu = process.cpuUsage();
  let lastAt = performance.now();
  let cpuPercent = 0;
  let live = false;
  let offClients: (() => void) | null = null;

  const sampleCpu = () => {
    const now = performance.now();
    const cpu = process.cpuUsage(lastCpu);
    const elapsedMs = now - lastAt;
    cpuPercent = elapsedMs > 0 ? Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 1000) / 10 : 0;
    lastCpu = process.cpuUsage();
    lastAt = now;
  };

  const diagnostics = (): Diagnostics => {
    const m = process.memoryUsage();
    return {
      version: ctx.config.version,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.round(process.uptime()),
      memory: { rssMb: mb(m.rss), heapUsedMb: mb(m.heapUsed), heapTotalMb: mb(m.heapTotal), externalMb: mb(m.external) },
      cpuPercent,
      eventLoopLagMs: {
        p50: lagMs(loop.percentile(50)),
        p99: lagMs(loop.percentile(99)),
        max: lagMs(loop.max),
      },
      db: { ...ctx.db.sizes(), schemaVersion: appliedCount(ctx.db) },
      deliveries: ctx.bus.stats(),
      overlays: { clients: deps.overlayClients() },
      modules: ctx.modules.enabledIds(),
      tasks: ctx.scheduler.list(),
      queues: ctx.queues.stats(),
      outbound: { ...ctx.outbound.stats },
    };
  };

  /**
   * Campionamento della CPU, monitor dell'event loop e statistiche live solo mentre almeno una
   * dashboard è collegata: a riposo nessun timer. Senza dashboard, la CPU si calcola sulla
   * finestra dall'ultima richiesta di diagnostica.
   */
  const setLive = (on: boolean) => {
    if (on === live) return;
    live = on;
    if (on) {
      loop.enable();
      ctx.scheduler.every('system', 'cpu-sample', 10_000, () => {
        sampleCpu();
        loop.reset();
      });
      ctx.scheduler.every('system', 'delivery-stats', 5000, () => ctx.adminHub.broadcast({ type: 'delivery_stats', stats: ctx.bus.stats() }));
    } else {
      ctx.scheduler.cancelOwner('system');
      loop.disable();
    }
  };

  return {
    name: 'system',
    dependsOn: ['auth'],
    init() {
      const { app, guards } = ctx;
      app.get('/api/v1/system/diagnostics', { preHandler: guards.auth }, async () => {
        if (!live) sampleCpu();
        return diagnostics();
      });
      app.get('/api/v1/system/modules', { preHandler: guards.auth }, async () => ctx.modules.list());
      app.put('/api/v1/system/modules/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ pattern: '^[a-z][a-z0-9-]{1,30}$' }) }), body: Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: string };
        const { enabled } = req.body as { enabled: boolean };
        let changed: boolean;
        try {
          changed = ctx.modules.set(id, enabled);
        } catch (e) {
          if (e instanceof ModuleError) throw new HttpError(e.code === 'unknown_module' ? 404 : 409, e.code, e.message);
          throw e;
        }
        ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action: enabled ? 'module.enabled' : 'module.disabled', ip: req.ip, details: { module: id } });
        // Il server si ricostruisce nello stesso processo: il modulo viene caricato o scaricato del tutto.
        if (changed) setImmediate(() => ctx.requestRestart(`Modulo ${id} ${enabled ? 'attivato' : 'disattivato'}`));
        return { ok: true, restarting: changed, modules: ctx.modules.list() };
      });
      app.get('/api/v1/system/logs', { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }) } }, async (req) =>
        ctx.logRing.list((req.query as { limit?: number }).limit ?? 200),
      );
      app.get('/api/v1/system/audit', { preHandler: guards.auth }, async () => ctx.audit.list(200));
      app.get('/api/v1/integrations', { preHandler: guards.auth }, async () => ctx.integrations.list());
    },
    start() {
      offClients = ctx.adminHub.onClients((n) => setLive(n > 0));
      setLive(ctx.adminHub.size > 0);
    },
    stop() {
      offClients?.();
      setLive(false);
    },
  };
}
