import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Type } from 'typebox';
import type { Diagnostics } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { appliedCount } from '../../core/db/migrate.ts';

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
  let cpuTimer: NodeJS.Timeout | null = null;
  let statsTimer: NodeJS.Timeout | null = null;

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
    };
  };

  return {
    name: 'system',
    dependsOn: ['auth'],
    init() {
      const { app, guards } = ctx;
      app.get('/api/v1/system/diagnostics', { preHandler: guards.auth }, async () => diagnostics());
      app.get('/api/v1/system/logs', { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }) } }, async (req) =>
        ctx.logRing.list((req.query as { limit?: number }).limit ?? 200),
      );
      app.get('/api/v1/system/audit', { preHandler: guards.auth }, async () => ctx.audit.list(200));
      app.get('/api/v1/integrations', { preHandler: guards.auth }, async () => ctx.integrations.list());
    },
    start() {
      loop.enable();
      cpuTimer = setInterval(() => {
        sampleCpu();
        loop.reset();
      }, 10_000);
      cpuTimer.unref();
      statsTimer = setInterval(() => ctx.adminHub.broadcast({ type: 'delivery_stats', stats: ctx.bus.stats() }), 5000);
      statsTimer.unref();
    },
    stop() {
      loop.disable();
      if (cpuTimer) clearInterval(cpuTimer);
      if (statsTimer) clearInterval(statsTimer);
    },
  };
}
