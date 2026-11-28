// Strumentazione di diagnosi, caricata nel server SOLO dagli script di misura:
//   node --import ./scripts/diag/preload.mjs apps/server/dist/main.js
// Non modifica il codice del server. Misura, per finestre separate da SIGUSR2:
//  - event loop: utilizzo (ELU) e ritardo (p50/p99/max)
//  - SQLite: tempo e numero di chiamate (run/get/all/exec), COMMIT separati, checkpoint del WAL
//  - HTTP: durata delle richieste lato server (diagnostics_channel di node:http)
//  - WebSocket: byte in coda nel socket (bufferedAmount) al momento di ogni send
// A ogni SIGUSR2 aggiunge una riga JSON a $SF_DIAG_OUT e azzera i contatori.
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const out = process.env.SF_DIAG_OUT;
if (!out) throw new Error('SF_DIAG_OUT non impostata');

const loop = monitorEventLoopDelay({ resolution: 1 });
loop.enable();
let elu0 = performance.eventLoopUtilization();
let t0 = performance.now();
let cpu0 = process.cpuUsage();

const sql = { calls: 0, ms: 0, writeCalls: 0, writeMs: 0, commits: 0, commitMs: 0, maxMs: 0 };
const slow = []; // chiamate > 20 ms
const wrap = (proto, name, isWrite) => {
  const orig = proto[name];
  proto[name] = function (...args) {
    const s = performance.now();
    try {
      return orig.apply(this, args);
    } finally {
      const d = performance.now() - s;
      sql.calls++;
      sql.ms += d;
      if (d > sql.maxMs) sql.maxMs = d;
      const text = name === 'exec' ? String(args[0]) : this.sourceSQL ?? '';
      const w = isWrite || /^\s*(INSERT|UPDATE|DELETE|COMMIT|BEGIN|PRAGMA wal_checkpoint)/i.test(text);
      if (w) {
        sql.writeCalls++;
        sql.writeMs += d;
      }
      if (/^\s*COMMIT/i.test(text)) {
        sql.commits++;
        sql.commitMs += d;
      }
      if (d > 20 && slow.length < 50) slow.push({ ms: Math.round(d * 10) / 10, sql: text.trim().slice(0, 60) });
    }
  };
};
wrap(StatementSync.prototype, 'run', false);
wrap(StatementSync.prototype, 'get', false);
wrap(StatementSync.prototype, 'all', false);
wrap(DatabaseSync.prototype, 'exec', false);

const httpMs = [];
const starts = new WeakMap();
subscribe('http.server.request.start', ({ request }) => starts.set(request, performance.now()));
subscribe('http.server.response.finish', ({ request }) => {
  const s = starts.get(request);
  if (s !== undefined && httpMs.length < 200_000) httpMs.push(performance.now() - s);
});

const ws = { sends: 0, maxBuffered: 0, sumBuffered: 0 };
try {
  const req = createRequire(new URL('../../apps/server/package.json', import.meta.url));
  const WebSocket = req('ws');
  const orig = WebSocket.prototype.send;
  WebSocket.prototype.send = function (...args) {
    ws.sends++;
    const b = this.bufferedAmount;
    ws.sumBuffered += b;
    if (b > ws.maxBuffered) ws.maxBuffered = b;
    return orig.apply(this, args);
  };
} catch (e) {
  ws.error = String(e);
}

const q = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] * 100) / 100;
};
const r2 = (n) => Math.round(n * 100) / 100;

process.on('SIGUSR2', () => {
  const now = performance.now();
  const elu = performance.eventLoopUtilization(elu0);
  const cpu = process.cpuUsage(cpu0);
  const wall = now - t0;
  const line = {
    label: process.env.SF_DIAG_LABEL ?? null,
    wallMs: Math.round(wall),
    elu: r2(elu.utilization),
    cpu: { userPct: r2((cpu.user / 1000 / wall) * 100), systemPct: r2((cpu.system / 1000 / wall) * 100) },
    loopDelayMs: { p50: r2(loop.percentile(50) / 1e6), p99: r2(loop.percentile(99) / 1e6), max: r2(loop.max / 1e6) },
    sqlite: { ...sql, ms: r2(sql.ms), writeMs: r2(sql.writeMs), commitMs: r2(sql.commitMs), maxMs: r2(sql.maxMs), slow: slow.splice(0) },
    http: { n: httpMs.length, p50: q(httpMs, 50), p95: q(httpMs, 95), p99: q(httpMs, 99), max: q(httpMs, 100) },
    ws: { ...ws, avgBuffered: ws.sends ? Math.round(ws.sumBuffered / ws.sends) : 0 },
    rssMb: Math.round(process.memoryUsage.rss() / 1048576),
    heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
  };
  appendFileSync(out, JSON.stringify(line) + '\n');
  elu0 = performance.eventLoopUtilization();
  t0 = now;
  cpu0 = process.cpuUsage();
  loop.reset();
  Object.assign(sql, { calls: 0, ms: 0, writeCalls: 0, writeMs: 0, commits: 0, commitMs: 0, maxMs: 0 });
  httpMs.length = 0;
  Object.assign(ws, { sends: 0, maxBuffered: 0, sumBuffered: 0 });
});
