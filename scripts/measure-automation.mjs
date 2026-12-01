// Misura del motore di automazione: throughput, durata delle esecuzioni, attesa in coda e RAM.
//
//   npm run build && node scripts/measure-automation.mjs                 (JSON su stdout)
//   SF_SERVER_DIR=/percorso/altro/apps/server node scripts/measure-automation.mjs
//
// Usa solo API presenti dalla 0.2.0 (azioni, trigger, eventi di test): lo stesso script misura
// la 0.2.0, M1 e il commit corrente, sullo stesso runner (perf-compare.yml).
//
// Scenario: un'azione con ~106 passi (argomenti, condizione, un ciclo da 100, una variabile globale
// persistente) avviata dal trigger "Nuovo follower" su una coda parallela. Si inviano N eventi a
// raffica e si attende che tutte le esecuzioni siano concluse.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.SF_MEASURE_PORT ?? 39981);
const PASSWORD = 'misura-password-123';
const N = Number(process.env.SF_AUTOMATION_EVENTS ?? 1000);
const base = `http://127.0.0.1:${PORT}`;
const serverCwd = process.env.SF_SERVER_DIR ? pathToFileURL(resolve(process.env.SF_SERVER_DIR) + '/') : new URL('../apps/server/', import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (n) => Math.round(n * 10) / 10;
const pct = (a, p) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

const dataDir = mkdtempSync(join(tmpdir(), 'sf-automation-'));
const server = spawn(process.execPath, ['--max-old-space-size=192', '--expose-gc', 'dist/main.js'], {
  cwd: serverCwd,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'warn', API_RATE_LIMIT_PER_MINUTE: '10000000', TEST_EVENTS_PER_MINUTE: '10000000' },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const rss = () => Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(server.pid)]).toString().trim()) / 102.4) / 10;

async function main() {
  for (let end = Date.now() + 20_000; ; ) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {
      /* in avvio */
    }
    if (Date.now() > end) throw new Error('server non pronto');
    await sleep(50);
  }
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PASSWORD }) });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
  const h = { cookie, 'x-csrf-token': (await res.json()).csrfToken, 'content-type': 'application/json' };
  const post = async (path, body) => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: h, body: JSON.stringify(body) });
    if (r.status >= 400) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return r.json();
  };

  let k = 0;
  const n = (type, params, extra = {}) => ({ id: `m${++k}`, type, enabled: true, params, ...extra });
  await post('/api/v1/automation/actions', {
    name: 'misura',
    queueId: 'default',
    subActions: [
      n('core.set_argument', { name: 'a', value: '%user%' }),
      n('core.set_argument', { name: 'b', value: '$math(%amount% + 1)$' }),
      n('logic.if', { left: '%a%', op: 'not_empty', right: '' }, { children: [n('core.set_argument', { name: 'c', value: 'sì' })], elseChildren: [n('core.set_argument', { name: 'c', value: 'no' })] }),
      n('logic.repeat', { count: '100' }, { children: [n('core.set_argument', { name: 'i', value: '%loopIndex%' })] }),
      n('core.global_set', { name: 'misura_ultimo', value: '%a%', persisted: true, operation: 'set' }),
    ],
    triggers: [{ type: 'event.follow', enabled: true, criteria: {} }],
  });

  await sleep(2000);
  const rssBefore = rss();
  let peak = rssBefore;
  const sampler = setInterval(() => {
    try {
      peak = Math.max(peak, rss());
    } catch {
      /* processo terminato */
    }
  }, 200);
  const t0 = Date.now();
  // Invio a blocchi di 50 richieste in parallelo: la raffica arriva al motore in pochi secondi.
  for (let i = 0; i < N; i += 50) {
    await Promise.all(Array.from({ length: Math.min(50, N - i) }, (_, j) => post('/api/v1/events/test', { type: 'follow', displayName: `Misura${i + j}`, idempotencyKey: `misura-auto-${i + j}` })));
  }
  const sentMs = Date.now() - t0;

  const db = new DatabaseSync(join(dataDir, 'streamforge.db'), { readOnly: true });
  const count = (sql) => Object.values(db.prepare(sql).get())[0];
  const until = Date.now() + 180_000;
  while (count("SELECT COUNT(*) FROM automation_runs WHERE status IN ('done','failed')") < N && Date.now() < until) await sleep(100);
  const totalMs = Date.now() - t0;
  clearInterval(sampler);
  const rows = db.prepare("SELECT status, steps, queued_at, started_at, finished_at FROM automation_runs WHERE action_name = 'misura'").all();
  const hasTrace = db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('automation_runs') WHERE name = 'trace'").get().n > 0;
  const traceLen = hasTrace ? db.prepare("SELECT AVG(json_array_length(trace)) AS n FROM automation_runs WHERE action_name = 'misura' AND trace IS NOT NULL").get().n : null;
  db.close();
  const done = rows.filter((r) => r.status === 'done');
  const out = {
    host: { arch: process.arch, node: process.version, cpuModel: cpus()[0]?.model ?? '?' },
    events: N,
    runsDone: done.length,
    runsFailed: rows.filter((r) => r.status === 'failed').length,
    duplicates: rows.length - N,
    stepsPerRun: done.length ? r1(done.reduce((a, r) => a + r.steps, 0) / done.length) : 0,
    traceEntriesPerRun: traceLen === null ? null : r1(traceLen),
    sendMs: sentMs,
    totalMs,
    runsPerSec: r1((done.length / totalMs) * 1000),
    runMs: { p50: pct(done.map((r) => r.finished_at - r.started_at), 50), p95: pct(done.map((r) => r.finished_at - r.started_at), 95) },
    queueWaitMs: { p50: pct(done.map((r) => r.started_at - r.queued_at), 50), p95: pct(done.map((r) => r.started_at - r.queued_at), 95) },
    rssBeforeMb: rssBefore,
    rssPeakMb: peak,
    rssAfterMb: rss(),
  };
  out.ok = out.runsDone === N && out.runsFailed === 0 && out.duplicates === 0;
  return out;
}

try {
  const out = await main();
  console.log(JSON.stringify(out, null, 2));
  if (!out.ok) process.exitCode = 1;
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  const exited = new Promise((r) => server.once('exit', r));
  server.kill('SIGTERM');
  await exited;
  rmSync(dataDir, { recursive: true, force: true });
}
