// Misura per modulo e test prolungato (soak) sul server compilato.
//
//   npm run build && node scripts/measure-modules.mjs          (JSON su stdout)
//   SF_SOAK_MIN=30 node scripts/measure-modules.mjs            (soak più lungo)
//
// 1. RAM e CPU a riposo per scenario, ogni volta in un processo nuovo con dati nuovi:
//    - "core": tutti i moduli opzionali disattivati (STREAMFORGE_DISABLED_MODULES);
//    - "core+<modulo>": core più un solo modulo opzionale;
//    - "tutti": configurazione predefinita (come la 0.2.0).
//    Il costo incrementale di un modulo = RSS(core+modulo) − RSS(core). Per ogni scenario si
//    annotano anche i compiti periodici attivi a riposo (Scheduler unico).
// 2. Soak: eventi continui (SF_SOAK_RATE al secondo per SF_SOAK_MIN minuti) con un overlay
//    collegato e conferme; campioni di RSS e heap ogni 15 s. Criteri: nessun evento perso o
//    duplicato, heap stabile (pendenza della seconda metà sotto la soglia).

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OverlayConnection } from '../apps/overlay/src/connection.ts';

const PORT = Number(process.env.SF_MEASURE_PORT ?? 39978);
const PASSWORD = 'misura-password-123';
const IDLE_S = Number(process.env.SF_MODULES_IDLE ?? 20);
const SOAK_MIN = Number(process.env.SF_SOAK_MIN ?? 10);
const SOAK_RATE = Number(process.env.SF_SOAK_RATE ?? 20);
/** Ripetizioni per scenario: l'RSS di un singolo avvio varia di alcuni MB, si usa la mediana. */
const REPEAT = Number(process.env.SF_MODULES_REPEAT ?? 3);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const OPTIONAL = ['effects', 'extapi', 'twitch', 'obs', 'bridge'];
const base = `http://127.0.0.1:${PORT}`;
const serverCwd = new URL('../apps/server/', import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (n) => Math.round(n * 10) / 10;

let server = null;
let dataDir = '';
let session = null;

function start(disabled) {
  dataDir = mkdtempSync(join(tmpdir(), 'sf-modules-'));
  server = spawn(process.execPath, ['--max-old-space-size=192', '--expose-gc', 'dist/main.js'], {
    cwd: serverCwd,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'warn', API_RATE_LIMIT_PER_MINUTE: '10000000', TEST_EVENTS_PER_MINUTE: '10000000', STREAMFORGE_DISABLED_MODULES: disabled.join(',') },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}
async function stop() {
  if (!server) return;
  const p = new Promise((r) => server.once('exit', r));
  server.kill('SIGTERM');
  await p;
  server = null;
  rmSync(dataDir, { recursive: true, force: true });
}
async function waitHealthy(timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {
      /* non ancora pronto */
    }
    if (Date.now() > end) throw new Error('server non pronto');
    await sleep(20);
  }
}
const rss = () => Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(server.pid)]).toString().trim()) / 102.4) / 10;
const cpuSec = () => {
  const t = execFileSync('ps', ['-o', 'time=', '-p', String(server.pid)]).toString().trim();
  const [days, rest] = t.includes('-') ? t.split('-') : ['0', t];
  return Number(days) * 86400 + rest.split(':').map(Number).reduce((acc, v) => acc * 60 + v, 0);
};
async function login() {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PASSWORD }) });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
  session = { cookie, csrf: (await res.json()).csrfToken };
}
const get = async (path) => (await fetch(`${base}${path}`, { headers: { cookie: session.cookie } })).json();
const post = async (path, body) => {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (r.status >= 400) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};

const out = {
  host: { platform: process.platform, arch: process.arch, node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model ?? '?', ramGb: Math.round(totalmem() / 1073741824) },
  idleSeconds: IDLE_S,
  repeat: REPEAT,
  scenarios: [],
  incrementalMb: {},
  soak: null,
};

try {
  const scenarios = [
    { name: 'core', disabled: OPTIONAL },
    ...OPTIONAL.map((m) => ({ name: `core+${m}`, disabled: OPTIONAL.filter((x) => x !== m) })),
    { name: 'tutti', disabled: [] },
  ];
  for (const sc of scenarios) {
    const runs = [];
    for (let k = 0; k < REPEAT; k++) {
      start(sc.disabled);
      await waitHealthy();
      await login();
      // Il login e il primo avvio allocano: si misura dopo un periodo di riposo.
      await sleep(2000);
      const c0 = cpuSec();
      await sleep(IDLE_S * 1000);
      const cpu = ((cpuSec() - c0) / IDLE_S) * 100;
      const diag = await get('/api/v1/system/diagnostics');
      runs.push({ modules: diag.modules, rssMb: rss(), heapUsedMb: diag.memory.heapUsedMb, cpuPercentAvg: r1(cpu), periodicTasks: diag.tasks.map((t) => `${t.owner}/${t.name}`) });
      await stop();
    }
    out.scenarios.push({ name: sc.name, modules: runs[0].modules, rssMb: r1(median(runs.map((r) => r.rssMb))), rssRunsMb: runs.map((r) => r.rssMb), heapUsedMb: r1(median(runs.map((r) => r.heapUsedMb))), cpuPercentAvg: r1(median(runs.map((r) => r.cpuPercentAvg))), periodicTasks: runs[0].periodicTasks });
  }
  const core = out.scenarios.find((s) => s.name === 'core').rssMb;
  for (const s of out.scenarios) if (s.name !== 'core') out.incrementalMb[s.name] = r1(s.rssMb - core);

  // --- Soak ----------------------------------------------------------------------
  start([]);
  await waitHealthy();
  await login();
  const ov = await post('/api/v1/overlays', { name: 'soak' });
  const token = new URL(ov.url).pathname.split('/').pop();
  const storage = new Map();
  const received = new Set();
  let dup = 0;
  const conn = new OverlayConnection({
    url: `ws://127.0.0.1:${PORT}/ws/overlay`,
    token,
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    onEvent: (p) => {
      if (received.has(p.eventId)) dup++;
      received.add(p.eventId);
    },
    onState: () => {},
  });
  conn.start();
  await sleep(1000);
  const samples = [];
  const t0 = Date.now();
  const endAt = t0 + SOAK_MIN * 60_000;
  let sent = 0;
  let nextSample = t0;
  while (Date.now() < endAt) {
    const tick = Date.now();
    await Promise.all(
      Array.from({ length: SOAK_RATE }, () => {
        const i = sent++;
        return post('/api/v1/events/test', { type: 'follow', displayName: `Soak${i}`, idempotencyKey: `soak-event-${i}` });
      }),
    );
    if (Date.now() >= nextSample) {
      const d = await get('/api/v1/system/diagnostics');
      samples.push({ tSec: Math.round((Date.now() - t0) / 1000), rssMb: rss(), heapUsedMb: d.memory.heapUsedMb, pending: d.deliveries?.pending ?? null });
      nextSample += 15_000;
    }
    const wait = 1000 - (Date.now() - tick);
    if (wait > 0) await sleep(wait);
  }
  // Attesa della consegna degli ultimi eventi.
  const until = Date.now() + 30_000;
  while (received.size < sent && Date.now() < until) await sleep(50);
  conn.stop?.();
  const db = new DatabaseSync(join(dataDir, 'streamforge.db'), { readOnly: true });
  const one = (sql) => Object.values(db.prepare(sql).get())[0];
  const events = one("SELECT COUNT(*) FROM events WHERE platform <> 'system' OR type <> 'started'");
  const notDone = one("SELECT COUNT(*) FROM event_deliveries WHERE status <> 'done'");
  db.close();
  // Pendenza dell'heap nella seconda metà (MB/minuto), regressione lineare semplice.
  const half = samples.slice(Math.floor(samples.length / 2));
  const n = half.length;
  const mx = half.reduce((a, s) => a + s.tSec, 0) / n;
  const my = half.reduce((a, s) => a + s.heapUsedMb, 0) / n;
  const slope = half.reduce((a, s) => a + (s.tSec - mx) * (s.heapUsedMb - my), 0) / Math.max(1e-9, half.reduce((a, s) => a + (s.tSec - mx) ** 2, 0));
  const slopeMbPerMin = r1(slope * 60 * 10) / 10;
  out.soak = {
    minutes: SOAK_MIN,
    ratePerSec: SOAK_RATE,
    eventsSent: sent,
    eventsInDb: events,
    overlayReceived: received.size,
    duplicates: dup,
    deliveriesNotDone: notDone,
    rssStartMb: samples[0]?.rssMb ?? null,
    rssEndMb: samples.at(-1)?.rssMb ?? null,
    rssMaxMb: Math.max(...samples.map((s) => s.rssMb)),
    heapSlopeSecondHalfMbPerMin: slopeMbPerMin,
    samples,
    ok: events === sent && received.size === sent && dup === 0 && notDone === 0 && slopeMbPerMin < 0.5,
  };
  await stop();
  console.log(JSON.stringify(out, null, 2));
  if (!out.soak.ok) process.exitCode = 1;
} catch (e) {
  console.error(e);
  await stop().catch(() => {});
  process.exit(1);
}
