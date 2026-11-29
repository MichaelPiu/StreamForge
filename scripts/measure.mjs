// Misura reale di RAM, CPU, latenza, throughput, riconnessione e recupero, sul server compilato.
//
//   npm run build && node scripts/measure.mjs            (risultato JSON su stdout)
//   SF_MEASURE_IDLE=10 SF_MEASURE_BURSTS=100,300 node scripts/measure.mjs   (versione rapida)
//
// Avvia apps/server/dist/main.js in un processo separato con una cartella dati temporanea.
// Un client overlay (la stessa classe OverlayConnection usata in OBS) resta collegato e
// conferma ogni evento ricevuto. Misure:
//  1. riposo: RSS e CPU media dopo SF_MEASURE_IDLE secondi, con un overlay collegato
//  2. latenza a ritmo costante (20 eventi/s): POST → evento ricevuto dall'overlay, p50/p95/p99/max
//  3. raffiche di 100/300/1000/5000 eventi (32 richieste in parallelo): eventi/s, latenza,
//     RSS di picco, CPU, e verifica che database e overlay abbiano TUTTI gli eventi, senza
//     duplicati, con la coda di consegna tornata a zero
//  4. riavvio del server: tempo di arresto, tempo di avvio, tempo di riconnessione dell'overlay
//  5. recupero: overlay scollegato, 1000 eventi, riconnessione → tempo per ricevere tutti i persi
// I numeri dipendono dalla macchina: il JSON riporta piattaforma, CPU e versione di Node.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { OverlayConnection } from '../apps/overlay/src/connection.ts';

const PORT = Number(process.env.SF_MEASURE_PORT ?? 39977);
const PASSWORD = 'misura-password-123';
const LAT_N = Number(process.env.SF_MEASURE_EVENTS ?? 200);
const BURSTS = (process.env.SF_MEASURE_BURSTS ?? '100,300,1000,5000').split(',').map(Number);
const RECOVERY_N = Number(process.env.SF_MEASURE_RECOVERY ?? 1000);
const IDLE_S = Number(process.env.SF_MEASURE_IDLE ?? 30);
const CONCURRENCY = 32;
const base = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(join(tmpdir(), 'sf-measure-'));
// SF_SERVER_DIR: misura un altro build (per esempio la 0.2.0 in un worktree) con lo stesso script.
const serverCwd = process.env.SF_SERVER_DIR ? pathToFileURL(resolve(process.env.SF_SERVER_DIR) + '/') : new URL('../apps/server/', import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (n) => Math.round(n * 10) / 10;
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const dist = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return { p50Ms: r1(pct(s, 50)), p95Ms: r1(pct(s, 95)), p99Ms: r1(pct(s, 99)), maxMs: r1(s[s.length - 1]) };
};

let server = null;
function startServer() {
  server = spawn(process.execPath, ['--max-old-space-size=192', '--expose-gc', 'dist/main.js'], {
    cwd: serverCwd,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'warn', API_RATE_LIMIT_PER_MINUTE: '10000000', TEST_EVENTS_PER_MINUTE: '10000000' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return server;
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
const ps = () => {
  const [rss] = execFileSync('ps', ['-o', 'rss=', '-p', String(server.pid)]).toString().trim().split(/\s+/);
  return Math.round(Number(rss) / 102.4) / 10;
};
const CLK_TCK = process.platform === 'linux' ? Number(execFileSync('getconf', ['CLK_TCK']).toString().trim()) || 100 : 0;
/** Tempo CPU cumulativo (s). Su Linux da /proc (risoluzione 10 ms): `ps -o time` arrotonda al secondo. */
const cpuTime = () => {
  if (CLK_TCK) {
    const fields = readFileSync(`/proc/${server.pid}/stat`, 'utf8').split(') ')[1].split(' ');
    return (Number(fields[11]) + Number(fields[12])) / CLK_TCK; // utime + stime
  }
  const t = execFileSync('ps', ['-o', 'time=', '-p', String(server.pid)]).toString().trim();
  // macOS: [[dd-]hh:]mm:ss.cc
  const [days, rest] = t.includes('-') ? t.split('-') : ['0', t];
  return Number(days) * 86400 + rest.split(':').map(Number).reduce((acc, v) => acc * 60 + v, 0);
};

let session = null;
async function login() {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PASSWORD }) });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
  session = { cookie, csrf: (await res.json()).csrfToken };
}
const post = async (path, body) => {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (r.status >= 400) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};

/** Overlay reale (OverlayConnection) con arrivi e seq registrati. */
function overlayClient(token) {
  const arrivals = new Map();
  const seqs = [];
  const storage = new Map();
  const conn = new OverlayConnection({
    url: `ws://127.0.0.1:${PORT}/ws/overlay`,
    token,
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    onEvent: (p) => {
      if (!arrivals.has(p.eventId)) arrivals.set(p.eventId, performance.now());
      seqs.push(p.eventId);
    },
    onState: () => {},
  });
  return { conn, arrivals, seqs };
}

const until = async (pred, ms = 120_000, step = 2) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout in attesa della condizione');
    await sleep(step);
  }
};

async function pool(n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, n) }, async () => {
    while (next < n) await fn(next++);
  }));
}

function dbCounts() {
  const db = new DatabaseSync(join(dataDir, 'streamforge.db'), { readOnly: true });
  try {
    const one = (sql) => Object.values(db.prepare(sql).get())[0];
    return {
      // Solo gli eventi iniettati dalla misura: il server registra anche i propri eventi di sistema (es. system.started a ogni avvio).
      events: one("SELECT COUNT(*) FROM events WHERE NOT (platform = 'system' AND type = 'started')"),
      overlayMessages: one('SELECT COUNT(*) FROM overlay_messages'),
      duplicateMessages: one('SELECT COUNT(*) - COUNT(DISTINCT overlay_id || event_id) FROM overlay_messages'),
      deliveriesNotDone: one("SELECT COUNT(*) FROM event_deliveries WHERE status <> 'done'"),
    };
  } finally {
    db.close();
  }
}

const out = {
  host: { platform: process.platform, arch: process.arch, node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model, ramGb: Math.round(totalmem() / 1e9) },
};
let client = null;
try {
  startServer();
  await waitHealthy();
  await login();
  const ov = await post('/api/v1/overlays', { name: 'Misura' });
  const token = ov.url.split('/').pop();
  client = overlayClient(token);
  client.conn.start();
  await until(() => client.conn.state === 'open', 10_000);

  // 1. Riposo
  const rssStart = ps();
  const c0 = cpuTime();
  await sleep(IDLE_S * 1000);
  out.idle = { seconds: IDLE_S, rssAtStartMb: rssStart, rssMb: ps(), cpuPercentAvg: r1(((cpuTime() - c0) / IDLE_S) * 100) };

  // 2. Latenza a ritmo costante
  const lat = [];
  for (let i = 0; i < LAT_N; i++) {
    const t0 = performance.now();
    const r = await post('/api/v1/events/test', { type: 'follow', displayName: `L${i}`, idempotencyKey: `latency-${i}` });
    await until(() => client.arrivals.has(r.event.id), 10_000, 1);
    lat.push(client.arrivals.get(r.event.id) - t0);
    await sleep(50);
  }
  out.latencySteady = { events: LAT_N, ratePerSec: 20, ...dist(lat) };

  // 3. Raffiche
  out.bursts = [];
  let total = LAT_N;
  for (const size of BURSTS) {
    const sent = new Map();
    let peak = ps();
    const sampler = setInterval(() => {
      try {
        peak = Math.max(peak, ps());
      } catch {
        /* */
      }
    }, 100);
    const c1 = cpuTime();
    const tb = performance.now();
    await pool(size, async (i) => {
      const t0 = performance.now();
      const r = await post('/api/v1/events/test', { type: 'gift_sub', displayName: `B${size}-${i}`, idempotencyKey: `burst-${size}-${i}` });
      sent.set(r.event.id, t0);
    });
    const acceptedMs = performance.now() - tb;
    await until(() => [...sent.keys()].every((id) => client.arrivals.has(id)));
    const allMs = performance.now() - tb;
    clearInterval(sampler);
    const cpu = r1(((cpuTime() - c1) / (allMs / 1000)) * 100);
    total += size;
    await sleep(1000);
    const counts = dbCounts();
    const e2e = [...sent].map(([id, t0]) => client.arrivals.get(id) - t0);
    out.bursts.push({
      events: size,
      acceptedMs: Math.round(acceptedMs),
      allDeliveredMs: Math.round(allMs),
      eventsPerSec: Math.round(size / (allMs / 1000)),
      latency: dist(e2e),
      peakRssMb: peak,
      cpuPercentDuring: cpu,
      rssAfter1sMb: ps(),
      check: {
        eventsInDb: counts.events,
        expectedInDb: total,
        overlayMessages: counts.overlayMessages,
        duplicateOverlayMessages: counts.duplicateMessages,
        deliveriesNotDone: counts.deliveriesNotDone,
        receivedByOverlay: [...sent.keys()].filter((id) => client.arrivals.has(id)).length,
        ok: counts.events === total && counts.duplicateMessages === 0 && counts.deliveriesNotDone === 0,
      },
    });
  }
  await sleep(5000);
  out.afterBurstsRssMb = ps();

  // 4. Riavvio del server con l'overlay collegato
  const tStop = performance.now();
  server.kill('SIGTERM');
  await new Promise((r) => server.once('exit', r));
  const stopMs = performance.now() - tStop;
  const tStart = performance.now();
  startServer();
  await waitHealthy();
  const startMs = performance.now() - tStart;
  const ready = performance.now();
  await until(() => client.conn.state === 'open', 60_000, 5);
  out.restart = { gracefulStopMs: Math.round(stopMs), startToHealthyMs: Math.round(startMs), overlayReconnectAfterReadyMs: Math.round(performance.now() - ready), note: 'il client riprova con backoff 0,5–30 s: il tempo dipende da quanti tentativi sono falliti durante il riavvio' };
  await login();

  // 5. Recupero degli eventi persi durante una disconnessione
  client.conn.stop();
  await sleep(200);
  const missed = [];
  await pool(RECOVERY_N, async (i) => {
    const r = await post('/api/v1/events/test', { type: 'raid', displayName: `R${i}`, idempotencyKey: `recovery-${i}` });
    missed.push(r.event.id);
  });
  total += RECOVERY_N;
  await until(() => dbCounts().deliveriesNotDone === 0, 60_000, 50);
  const tr = performance.now();
  const seqsBefore = client.seqs.length;
  client.conn.start();
  await until(() => missed.every((id) => client.arrivals.has(id)), 60_000, 2);
  const replayed = client.seqs.slice(seqsBefore);
  out.recovery = {
    missedEvents: RECOVERY_N,
    allRecoveredMs: Math.round(performance.now() - tr),
    received: replayed.length,
    duplicates: replayed.length - new Set(replayed).size,
    ok: replayed.length === RECOVERY_N && new Set(replayed).size === RECOVERY_N,
  };
  const finalCounts = dbCounts();
  out.final = { ...finalCounts, expectedEvents: total, rssMb: ps(), ok: finalCounts.events === total && finalCounts.duplicateMessages === 0 && finalCounts.deliveriesNotDone === 0 };
  console.log(JSON.stringify(out, null, 2));
} finally {
  client?.conn.stop();
  server?.kill('SIGTERM');
  await sleep(500);
  rmSync(dataDir, { recursive: true, force: true });
}
