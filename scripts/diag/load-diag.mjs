// Diagnosi del comportamento sotto carico (Sprint 1b, revisione: picchi di p95 su Linux).
//
//   npm run build && node scripts/diag/load-diag.mjs > diag.json
//
// Differenze rispetto a scripts/measure.mjs:
//  - il server gira con scripts/diag/preload.mjs: ELU, ritardo dell'event loop, tempo in SQLite,
//    durata HTTP lato server, coda dei WebSocket, per ogni fase (SIGUSR2)
//  - carico progressivo a ritmo fisso ("open loop"): la latenza parte dall'istante PREVISTO di
//    invio, così la coda del generatore non nasconde quella del server (coordinated omission)
//  - scomposizione della latenza: risposta HTTP (evento salvato) e consegna (salvato → overlay),
//    più il ritardo del dispatcher letto dal database (overlay_messages.created_at − received_at)
//  - CPU del generatore di carico misurata: sulla stessa macchina compete con il server
//  - nessun `ps` sincrono durante le fasi (bloccava il generatore ogni 100 ms)
//
// Varianti (variabili d'ambiente):
//   SF_DIAG_RATES=50,100,...    ritmi progressivi (eventi/s), SF_DIAG_STEP_S durata di ogni passo
//   SF_DIAG_BURSTS=1000,5000    raffiche con 32 richieste in parallelo
//   SF_DIAG_DATA=/dev/shm        cartella dati su tmpfs (esclude il disco)
//   SF_DIAG_SERVER_CPUS=0        server su una CPU fissa (taskset), il generatore va lanciato con taskset su un'altra
//   SF_DIAG_CPU_PROF=<dir>       profilo CPU del server (--cpu-prof) in <dir>

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir, cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { OverlayConnection } from '../../apps/overlay/src/connection.ts';

const PORT = Number(process.env.SF_DIAG_PORT ?? 39988);
const PASSWORD = 'diagnosi-password-123';
const RATES = (process.env.SF_DIAG_RATES ?? '50,100,200,400,800,1600,3200').split(',').map(Number);
const STEP_S = Number(process.env.SF_DIAG_STEP_S ?? 4);
const BURSTS = (process.env.SF_DIAG_BURSTS ?? '1000,5000').split(',').filter(Boolean).map(Number);
const MAX_INFLIGHT = 512;
const base = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(join(process.env.SF_DIAG_DATA ?? tmpdir(), 'sf-diag-'));
const diagOut = join(dataDir, '..', `${dataDir.split('/').pop()}-diag.jsonl`);
const serverDir = fileURLToPath(new URL('../../apps/server/', import.meta.url));
const preload = fileURLToPath(new URL('./preload.mjs', import.meta.url));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (n) => Math.round(n * 10) / 10;
const pct = (s, p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
const dist = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return { n: s.length, p50: r1(pct(s, 50)), p95: r1(pct(s, 95)), p99: r1(pct(s, 99)), max: r1(s[s.length - 1]) };
};

let server;
function startServer() {
  const nodeArgs = ['--max-old-space-size=192', '--import', preload];
  if (process.env.SF_DIAG_CPU_PROF) nodeArgs.push('--cpu-prof', `--cpu-prof-dir=${process.env.SF_DIAG_CPU_PROF}`);
  nodeArgs.push('dist/main.js');
  const pin = process.env.SF_DIAG_SERVER_CPUS;
  const [cmd, args] = pin ? ['taskset', ['-c', pin, process.execPath, ...nodeArgs]] : [process.execPath, nodeArgs];
  server = spawn(cmd, args, {
    cwd: serverDir,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'warn', API_RATE_LIMIT_PER_MINUTE: '100000000', TEST_EVENTS_PER_MINUTE: '100000000', SF_DIAG_OUT: diagOut },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}
const snapshots = [];
/** Chiude una fase lato server: chiede al preload le statistiche e le rilegge. */
async function snapshot(label) {
  const before = existsSync(diagOut) ? readFileSync(diagOut, 'utf8').split('\n').filter(Boolean).length : 0;
  server.kill('SIGUSR2');
  for (let i = 0; i < 200; i++) {
    const lines = existsSync(diagOut) ? readFileSync(diagOut, 'utf8').split('\n').filter(Boolean) : [];
    if (lines.length > before) {
      const s = { phase: label, ...JSON.parse(lines.at(-1)) };
      snapshots.push(s);
      return s;
    }
    await sleep(10);
  }
  throw new Error('snapshot del server non ricevuto');
}
async function until(pred, timeoutMs = 120_000, step = 5) {
  const end = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > end) return false;
    await sleep(step);
  }
  return true;
}

let session;
async function login() {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PASSWORD }) });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
  session = { cookie, csrf: (await res.json()).csrfToken };
}
async function post(path, body) {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (r.status >= 400) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

const arrivals = new Map(); // eventId → istante di arrivo all'overlay
const storage = new Map();
let conn;

/** Un evento: t0 = istante previsto (open loop) o di invio; registra risposta HTTP e arrivo. */
const sent = new Map(); // eventId → { t0, tHttp, phase }
async function sendOne(phase, name, t0) {
  const r = await post('/api/v1/events/test', { type: 'gift_sub', displayName: name, idempotencyKey: `diag-${name}` });
  sent.set(r.event.id, { t0, tHttp: performance.now(), phase });
  return r.event.id;
}
function phaseLatency(phase) {
  const e2e = [];
  const httpL = [];
  const delivery = [];
  for (const [id, s] of sent) {
    if (s.phase !== phase) continue;
    httpL.push(s.tHttp - s.t0);
    const a = arrivals.get(id);
    if (a !== undefined) {
      e2e.push(a - s.t0);
      delivery.push(Math.max(0, a - s.tHttp));
    }
  }
  return { endToEnd: dist(e2e), httpResponse: dist(httpL), savedToOverlay: dist(delivery) };
}
const cpuPct = (c, ms) => r1(((c.user + c.system) / 1000 / ms) * 100);

/** Ritmo fisso: invia `rate` eventi/s per STEP_S secondi, a intervalli regolari. */
async function openLoop(rate) {
  const phase = `rate-${rate}`;
  const n = rate * STEP_S;
  const interval = 1000 / rate;
  let inflight = 0;
  let skipped = 0;
  let errors = 0;
  const pending = [];
  const ids = [];
  const c0 = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < n; i++) {
    const due = start + i * interval;
    const wait = due - performance.now();
    if (wait > 1) await sleep(wait);
    if (inflight >= MAX_INFLIGHT) {
      skipped++;
      continue;
    }
    inflight++;
    pending.push(
      sendOne(phase, `${phase}-${i}`, due)
        .then((id) => ids.push(id))
        .catch(() => errors++)
        .finally(() => inflight--),
    );
  }
  const sendWindowMs = performance.now() - start;
  await Promise.all(pending);
  const drained = await until(() => ids.every((id) => arrivals.has(id)));
  const totalMs = performance.now() - start;
  const loaderCpu = cpuPct(process.cpuUsage(c0), totalMs);
  const srv = await snapshot(phase);
  return { phase, targetRate: rate, planned: n, sent: ids.length, skippedByLoader: skipped, errors, sendWindowMs: Math.round(sendWindowMs), allDeliveredMs: Math.round(totalMs), drained, achievedRate: Math.round(ids.length / (totalMs / 1000)), loaderCpuPct: loaderCpu, ...phaseLatency(phase), server: srv };
}

/** Raffica come in measure.mjs: `size` richieste, 32 in parallelo. */
async function burst(size) {
  const phase = `burst-${size}`;
  let next = 0;
  const ids = [];
  const c0 = process.cpuUsage();
  const start = performance.now();
  await Promise.all(
    Array.from({ length: 32 }, async () => {
      while (next < size) {
        const i = next++;
        ids.push(await sendOne(phase, `${phase}-${i}`, performance.now()));
      }
    }),
  );
  const acceptedMs = performance.now() - start;
  await until(() => ids.every((id) => arrivals.has(id)));
  const totalMs = performance.now() - start;
  const loaderCpu = cpuPct(process.cpuUsage(c0), totalMs);
  const srv = await snapshot(phase);
  return { phase, events: size, acceptedMs: Math.round(acceptedMs), allDeliveredMs: Math.round(totalMs), acceptRate: Math.round(size / (acceptedMs / 1000)), deliveredRate: Math.round(size / (totalMs / 1000)), loaderCpuPct: loaderCpu, ...phaseLatency(phase), server: srv };
}

/** Ritardo del dispatcher per fase, dal database: evento salvato → messaggio overlay creato. */
function dispatcherLag() {
  const db = new DatabaseSync(join(dataDir, 'streamforge.db'), { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT e.user_display_name AS name, e.received_at AS rec, m.created_at AS created FROM events e JOIN overlay_messages m ON m.event_id = e.id`)
      .all();
    const by = new Map();
    for (const r of rows) {
      const phase = r.name.replace(/-\d+$/, '');
      if (!by.has(phase)) by.set(phase, []);
      by.get(phase).push(r.created - Date.parse(r.rec));
    }
    const out = {};
    for (const [k, v] of by) out[k] = dist(v);
    const checks = {
      events: db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
      overlayMessages: db.prepare('SELECT COUNT(*) AS n FROM overlay_messages').get().n,
      duplicates: db.prepare('SELECT COUNT(*) - COUNT(DISTINCT overlay_id || event_id) AS n FROM overlay_messages').get().n,
      notDone: db.prepare("SELECT COUNT(*) AS n FROM event_deliveries WHERE status <> 'done'").get().n,
    };
    return { lagMsByPhase: out, checks };
  } finally {
    db.close();
  }
}

const result = {
  when: new Date().toISOString(),
  machine: { platform: process.platform, arch: process.arch, node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model, ramGb: Math.round(totalmem() / 1e9) },
  variant: { dataDir: process.env.SF_DIAG_DATA ?? tmpdir(), serverCpus: process.env.SF_DIAG_SERVER_CPUS ?? null, loaderAffinity: process.platform === 'linux' ? execFileSync('taskset', ['-pc', String(process.pid)]).toString().trim().split(': ')[1] : null, cpuProfile: Boolean(process.env.SF_DIAG_CPU_PROF) },
  phases: [],
};
try {
  if (process.platform === 'linux') {
    try {
      result.machine.dataFs = execFileSync('stat', ['-f', '-c', '%T', dataDir]).toString().trim();
    } catch {
      /* */
    }
  }
  startServer();
  await sleep(300);
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {
      /* */
    }
    if (i > 500) throw new Error('server non pronto');
    await sleep(20);
  }
  await login();
  const ov = await post('/api/v1/overlays', { name: 'Diagnosi' });
  conn = new OverlayConnection({
    url: `ws://127.0.0.1:${PORT}/ws/overlay`,
    token: ov.url.split('/').pop(),
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    onEvent: (p) => {
      if (!arrivals.has(p.eventId)) arrivals.set(p.eventId, performance.now());
    },
    onState: () => {},
  });
  conn.start();
  await until(() => conn.state === 'open', 10_000);
  await sleep(2000);
  result.phases.push({ phase: 'idle', server: await snapshot('idle') });

  for (const rate of RATES) {
    const p = await openLoop(rate);
    result.phases.push(p);
    await sleep(500);
    await snapshot(`pause-after-${rate}`);
    if (!p.drained || (p.endToEnd && p.endToEnd.p95 > 5000)) break; // oltre la saturazione: inutile salire
  }
  for (const size of BURSTS) {
    result.phases.push(await burst(size));
    await sleep(500);
    await snapshot(`pause-after-burst-${size}`);
  }
  Object.assign(result, dispatcherLag());
} finally {
  conn?.stop();
  server?.kill('SIGTERM');
  await new Promise((r) => (server ? server.once('exit', r) : r()));
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(diagOut, { force: true });
}
console.log(JSON.stringify(result, null, 2));
