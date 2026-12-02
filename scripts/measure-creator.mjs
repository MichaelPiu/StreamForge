// Costo del modulo Creator (M5, decisione C7). Stampa JSON su stdout.
//
//   node --expose-gc scripts/measure-creator.mjs [eventi=10000] [utenti=2000] [obiettivi=20]
//
// A. Motore (sorgenti TypeScript eseguiti da Node 26, SQLite reale in WAL, porte simulate, nessuna rete):
//    il gestore del sottoscrittore durevole per ogni evento di piattaforma (follow, sub, regali, bits,
//    donazioni, Super Chat; i messaggi di chat sono ignorati), 20 obiettivi (metriche e periodi misti,
//    traguardi) e i supporter. Un evento ogni 20 ms di orologio simulato (50 eventi/s).
//    Il tempo per evento è diviso in tre parti, misurate e non stimate:
//      - elaborazione: tutto ciò che non è SQLite (logica, cache in memoria, preparazione);
//      - persistenza: istruzioni SQL eseguite + BEGIN/COMMIT (la scrittura nel WAL avviene al COMMIT);
//      - checkpoint del WAL: con l'impostazione predefinita SQLite lo esegue dentro un COMMIT ogni
//        ~1000 pagine. La stessa sequenza viene ripetuta con `wal_autocheckpoint = 0` (solo sul
//        database del benchmark): la differenza tra le due è il checkpoint; poi un checkpoint esplicito
//        cronometrato misura il suo costo da solo.
// B. RAM e CPU a riposo del server compilato (apps/server/dist) con il modulo spento (predefinito) e
//    acceso, stessa procedura di avvio, SF_MEASURE_IDLE secondi (predefinito 20).

import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawn, execFileSync } from 'node:child_process';

const root = new URL('../apps/server/src/', import.meta.url);
const { Database } = await import(new URL('core/db/database.ts', root));
const { migrate } = await import(new URL('core/db/migrate.ts', root));
const { EVENT_BUS_MIGRATIONS } = await import(new URL('core/events/bus.ts', root));
const { AUTOMATION_MIGRATIONS, AutomationStore } = await import(new URL('modules/automation/store.ts', root));
const { CREATOR_MIGRATIONS, CreatorStore } = await import(new URL('modules/creator/store.ts', root));
const { CreatorService } = await import(new URL('modules/creator/service.ts', root));

const N = Number(process.argv[2] ?? 10_000);
const USERS = Number(process.argv[3] ?? 2000);
const GOALS = Number(process.argv[4] ?? 20);
const STEP_MS = 20;
const IDLE_S = Number(process.env.SF_MEASURE_IDLE ?? 20);

const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};
const r4 = (n) => Math.round(n * 10_000) / 10_000;
const summary = (ms) => ({ p50: r4(pct(ms, 50)), p95: r4(pct(ms, 95)), p99: r4(pct(ms, 99)), max: r4(Math.max(...ms)), mean: r4(ms.reduce((a, b) => a + b, 0) / Math.max(1, ms.length)) });
const gc = () => globalThis.gc?.();

/** Strumentazione: tempo delle istruzioni SQL e di BEGIN/COMMIT, senza toccare il codice dell'app. */
function instrument(db) {
  const t = { sql: 0, tx: 0, inner: 0 };
  for (const m of ['run', 'get', 'all']) {
    const orig = db[m].bind(db);
    db[m] = (...a) => {
      const s = performance.now();
      try {
        return orig(...a);
      } finally {
        t.sql += performance.now() - s;
      }
    };
  }
  const tx = db.transaction.bind(db);
  let depth = 0;
  db.transaction = (fn) => {
    if (depth > 0) return tx(fn);
    depth++;
    const s = performance.now();
    let inner = 0;
    try {
      return tx(() => {
        const i0 = performance.now();
        try {
          return fn();
        } finally {
          inner = performance.now() - i0;
        }
      });
    } finally {
      depth--;
      t.tx += performance.now() - s - inner;
      t.inner += inner;
    }
  };
  return t;
}

function makeEvent(i, clockMs) {
  const u = `u${(i * 7919) % USERS}`;
  const at = new Date(clockMs).toISOString();
  const base = { id: `E${String(i).padStart(10, '0')}`, platform: 'twitch', sourceId: `s${i}`, occurredAt: at, receivedAt: at, user: { id: u, login: u, displayName: u }, amount: null, message: null, data: {}, test: false };
  const k = i % 20;
  if (k < 6) return { ...base, type: 'follow' };
  if (k < 10) return { ...base, type: 'sub' };
  if (k < 12) return { ...base, type: 'gift_sub', data: { count: 1 + (i % 5) } };
  if (k < 15) return { ...base, type: 'bits', amount: { value: 100 * (1 + (i % 10)), currency: 'BIT' } };
  if (k < 17) return { ...base, type: 'donation', amount: { value: 1 + (i % 50), currency: 'EUR' } };
  if (k < 18) return { ...base, type: 'donation', amount: { value: 5, currency: 'USD' } };
  if (k < 19) return { ...base, type: 'superchat', amount: { value: 2, currency: 'EUR' } };
  return { ...base, type: 'chat_message', message: 'ciao' };
}

async function engine(autocheckpoint) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-m5-'));
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...EVENT_BUS_MIGRATIONS, ...AUTOMATION_MIGRATIONS, ...CREATOR_MIGRATIONS], join(dir, 'bk'));
  if (!autocheckpoint) db.exec('PRAGMA wal_autocheckpoint = 0');
  const clock = { t: Date.UTC(2026, 11, 1, 10) };
  const auto = new AutomationStore(db, () => clock.t);
  void auto;
  const store = new CreatorStore(db);
  let published = 0;
  const svc = new CreatorService(store, { db, publish: () => published++, hasTrigger: () => false, notify: () => {}, refreshOverlays: () => {}, now: () => clock.t });
  const metrics = ['follows', 'subs', 'donations', 'bits', 'points', 'custom'];
  const periods = ['stream', 'since', 'range', 'all'];
  for (let g = 0; g < GOALS; g++) {
    const metric = metrics[g % metrics.length];
    const period = periods[g % periods.length];
    const target = 1000 * (1 + (g % 5));
    svc.saveGoal({ id: `g${g}`, name: `Obiettivo ${g}`, metric, currency: metric === 'donations' ? 'EUR' : null, target, period, startsAt: period === 'since' || period === 'range' ? new Date(clock.t - 3600_000).toISOString() : null, endsAt: period === 'range' ? new Date(clock.t + 365 * 86400_000).toISOString() : null, milestones: [target / 4, target / 2, (3 * target) / 4], showInOverlay: true, enabled: true }, 'bench');
  }
  const t = instrument(db);
  gc();
  const total = [];
  const processing = [];
  const persistence = [];
  const commit = [];
  for (let i = 0; i < N; i++) {
    clock.t += STEP_MS;
    const e = makeEvent(i, clock.t);
    const sql0 = t.sql;
    const tx0 = t.tx;
    const t0 = performance.now();
    svc.onEvent(e);
    const dt = performance.now() - t0;
    const p = t.sql - sql0 + (t.tx - tx0);
    total.push(dt);
    persistence.push(p);
    processing.push(Math.max(0, dt - p));
    commit.push(t.tx - tx0);
  }
  // Stato per gli overlay:
  //  - full: tutto dal database (primo calcolo, dopo una cancellazione o un cambio di impostazioni);
  //  - live: dopo un evento di supporto (classifica della live in memoria; le lunghe restano in cache ≤ 10 s, D-57);
  //  - cached: nessun cambiamento.
  // Tutti i periodi richiesti, come con overlay che mostrano le classifiche a 7 giorni, 30 giorni e totale.
  const ALL = ['stream', 'week', 'month', 'all'];
  const stateFull = [];
  const stateLive = [];
  const stateCached = [];
  for (let i = 0; i < 100; i++) {
    svc.invalidateSupporters();
    let s0 = performance.now();
    svc.overlayState(ALL);
    stateFull.push(performance.now() - s0);
    svc.markSupportersDirty();
    s0 = performance.now();
    svc.overlayState(ALL);
    stateLive.push(performance.now() - s0);
  }
  for (let i = 0; i < 100; i++) {
    const s0 = performance.now();
    svc.overlayState(ALL);
    stateCached.push(performance.now() - s0);
  }
  const walBytes = (() => {
    try {
      return statSync(join(dir, 'db.sqlite-wal')).size;
    } catch {
      return 0;
    }
  })();
  // Checkpoint esplicito, da solo (senza autocheckpoint tutto il WAL è ancora da riportare nel database).
  const c0 = performance.now();
  db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  const checkpointMs = performance.now() - c0;
  const counted = svc.goals().reduce((a, g) => a + g.value, 0);
  const supporterRows = store.countSupporterRows();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  const slow = (a, ms) => a.filter((x) => x > ms).length;
  return {
    autocheckpoint: autocheckpoint ? 'predefinito (1000 pagine)' : 'disattivato (0)',
    events: N,
    users: USERS,
    goals: GOALS,
    perEventMs: { total: summary(total), processing: summary(processing), persistence: summary(persistence), beginCommit: summary(commit) },
    eventsOver1ms: { total: slow(total, 1), persistence: slow(persistence, 1), beginCommit: slow(commit, 1) },
    overlayStateMs: { fullFromDatabase: summary(stateFull), afterSupportEvent: summary(stateLive), noChange: summary(stateCached) },
    walBytesAtEnd: walBytes,
    explicitCheckpointMs: r4(checkpointMs),
    goalEventsPublished: published,
    supporterRows,
    sanity: { goalTotal: Math.round(counted) },
  };
}

// --- B. RAM e CPU a riposo del server compilato -----------------------------------------------
const serverCwd = new URL('../apps/server/', import.meta.url);
async function idle(creatorOn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sf-m5-idle-'));
  const port = 39000 + Math.floor(Math.random() * 900);
  const start = () =>
    spawn(process.execPath, ['--max-old-space-size=192', '--expose-gc', 'dist/main.js'], {
      cwd: serverCwd,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: 'misura-creator-123', PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'warn' },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
  const ready = async () => {
    for (let i = 0; i < 300; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return;
      } catch {
        /* */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('server non pronto');
  };
  const stop = (p) => new Promise((r) => (p.once('exit', r), p.kill('SIGTERM')));
  let p = start();
  await ready();
  // Stessa procedura nei due casi: primo avvio con le migrazioni, arresto, secondo avvio misurato.
  await stop(p);
  if (creatorOn) {
    const db = new Database(join(dataDir, 'streamforge.db'));
    db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('creator', 1, '')");
    db.close();
  }
  p = start();
  await ready();
  const cpu = () => {
    try {
      const f = readFileSync(`/proc/${p.pid}/stat`, 'utf8').split(') ')[1].split(' ');
      return (Number(f[11]) + Number(f[12])) / 100;
    } catch {
      const tt = execFileSync('ps', ['-o', 'time=', '-p', String(p.pid)]).toString().trim().split(':').map(Number);
      return tt.reduce((a, b) => a * 60 + b, 0);
    }
  };
  const rss = () => Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(p.pid)]).toString().trim()) / 102.4) / 10;
  const login = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'misura-creator-123' }) });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('sf_session='))?.split(';')[0] ?? '';
  const getJson = async (path) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie } });
    return r.ok ? r.json() : null;
  };
  const mods = ((await getJson('/api/v1/system/modules')) ?? []).filter((m) => m.enabled).map((m) => m.id);
  const diag0 = await getJson('/api/v1/system/diagnostics');
  await new Promise((r) => setTimeout(r, 2000));
  const c0 = cpu();
  const samples = [];
  for (let s = 0; s < IDLE_S; s++) {
    await new Promise((r) => setTimeout(r, 1000));
    samples.push(rss());
  }
  const diag = await getJson('/api/v1/system/diagnostics');
  const out = {
    creatorOn,
    enabled: mods,
    rssMb: pct(samples, 50),
    rssMinMb: Math.min(...samples),
    rssMaxMb: Math.max(...samples),
    heapUsedMb: diag?.memory?.heapUsedMb ?? null,
    cpuPercentAvg: Math.round(((cpu() - c0) / IDLE_S) * 1000) / 10,
    creatorTasks: (diag0?.tasks ?? []).filter((x) => x.owner === 'creator').map((x) => x.name),
  };
  await stop(p);
  rmSync(dataDir, { recursive: true, force: true });
  return out;
}

const result = {
  host: { arch: process.arch, platform: process.platform, node: process.version, cpuModel: cpus()[0]?.model ?? '?', cpus: cpus().length },
  engine: [await engine(true), await engine(false)],
  idle: process.env.SF_MEASURE_SKIP_IDLE ? null : [await idle(false), await idle(true)],
};
console.log(JSON.stringify(result, null, 2));
