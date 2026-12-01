// Costo di Community e Soundboard (M4). Stampa JSON su stdout.
//
//   node --expose-gc scripts/measure-community.mjs [messaggi=10000] [utenti=2000]
//
// A. Motori (sorgenti TypeScript eseguiti da Node 26, database SQLite reale in WAL, porte simulate,
//    nessuna rete), con un orologio simulato: un messaggio ogni 20 ms (50 messaggi/s).
//    1. chat → punti/XP/badge/quest: il gestore del sottoscrittore durevole per ogni messaggio
//       (10 badge, 10 quest, regole anti-farming predefinite);
//    2. registro: acquisti nello shop (scorta, limiti, addebito, riscatto) e giocate ai dadi;
//    3. soundboard: richiesta con tutti i controlli + consegna simulata + ack.
// B. RAM e CPU a riposo del server compilato (apps/server/dist), con i due moduli spenti
//    (predefinito) e accesi, stessa macchina, SF_MEASURE_IDLE secondi (predefinito 20).

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawn, execFileSync } from 'node:child_process';
import { setImmediate } from 'node:timers';

const root = new URL('../apps/server/src/', import.meta.url);
const { Database } = await import(new URL('core/db/database.ts', root));
const { migrate } = await import(new URL('core/db/migrate.ts', root));
const { QueueManager } = await import(new URL('core/queue.ts', root));
const { AUTOMATION_MIGRATIONS, AutomationStore } = await import(new URL('modules/automation/store.ts', root));
const { COMMUNITY_MIGRATIONS, CommunityStore } = await import(new URL('modules/community/store.ts', root));
const { CommunityService } = await import(new URL('modules/community/service.ts', root));
const { SOUNDBOARD_MIGRATIONS, SoundboardStore } = await import(new URL('modules/soundboard/store.ts', root));
const { SoundboardEngine } = await import(new URL('modules/soundboard/engine.ts', root));
const shared = await import(new URL('../../../packages/shared/src/index.ts', root));

const N = Number(process.argv[2] ?? 10_000);
const USERS = Number(process.argv[3] ?? 2000);
const STEP_MS = 20;
const IDLE_S = Number(process.env.SF_MEASURE_IDLE ?? 20);

const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const r4 = (n) => Math.round(n * 10_000) / 10_000;
const summary = (ms) => ({ p50: r4(pct(ms, 50)), p95: r4(pct(ms, 95)), p99: r4(pct(ms, 99)), max: r4(Math.max(...ms)), opsPerSec: Math.round(ms.length / (ms.reduce((a, b) => a + b, 0) / 1000)) });
const gc = () => globalThis.gc?.();

async function engines() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-m4-'));
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS, ...SOUNDBOARD_MIGRATIONS], join(dir, 'bk'));
  const clock = { t: Date.UTC(2026, 11, 1, 10) };
  const auto = new AutomationStore(db, () => clock.t);
  const store = new CommunityStore(db);
  let published = 0;
  let seed = 7;
  const rnd = (max) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max);
  const svc = new CommunityService(store, { ledger: auto.ledger, publish: () => published++, blocked: () => false, runAction: () => 'r', notify: () => {}, audit: () => {}, random: rnd, now: () => clock.t });
  const metrics = ['messages', 'xp', 'level', 'earned', 'streak', 'quests', 'purchases', 'sounds', 'votes', 'giveaways_won'];
  metrics.forEach((m, i) => store.saveBadge({ id: `b${i}`, name: `B${i}`, description: '', icon: '🏅', metric: m, threshold: 5 + i * 5, enabled: true }));
  ['messages', 'earned', 'commands', 'messages', 'earned', 'sounds', 'purchases', 'votes', 'giveaways', 'messages'].forEach((m, i) => store.saveQuest({ id: `q${i}`, name: `Q${i}`, description: '', period: i % 2 ? 'weekly' : 'daily', metric: m, goal: 5 + i, rewardPoints: 10, rewardXp: 5, startsAt: null, endsAt: null, enabled: true }));
  const words = 'ciao come va bella live oggi gioco partita grande bravo forte grazie a tutti dai'.split(' ');
  const ledgerBefore = db.get('SELECT COUNT(*) AS n FROM points_ledger').n;
  gc();
  const chatMs = [];
  for (let i = 0; i < N; i++) {
    clock.t += STEP_MS;
    const u = `u${(i * 7919) % USERS}`;
    const text = i % 10 === 0 ? '!points' : Array.from({ length: 3 + (i % 8) }, (_, k) => words[(i + k * 3) % words.length]).join(' ');
    const e = { id: `E${i}`, platform: 'twitch', type: 'chat_message', sourceId: `s${i}`, occurredAt: '', receivedAt: '', user: { id: u, login: u, displayName: u }, amount: null, message: text, data: { roles: ['viewer'] }, test: false };
    const t0 = performance.now();
    svc.onEvent(e);
    chatMs.push(performance.now() - t0);
  }
  const ledgerRows = db.get('SELECT COUNT(*) AS n FROM points_ledger').n - ledgerBefore;
  const verify = auto.ledger.verify();

  // Shop: scorta illimitata, limite 1000 al giorno, punti sufficienti per tutti.
  store.saveItem({ id: 'i1', name: 'Premio', description: '', cost: 1, stock: null, perUserLimit: 1000, perUserWindow: 'day', cooldownSec: 0, minLevel: 1, roles: [], fulfil: { kind: 'manual' }, enabled: true });
  for (let u = 0; u < 200; u++) auto.ledger.post({ user: `twitch:b${u}`, delta: 100_000, kind: 'admin' });
  const buyMs = [];
  for (let i = 0; i < Math.min(N, 5000); i++) {
    const t0 = performance.now();
    svc.buy({ user: `twitch:b${i % 200}`, displayName: 'b', item: 'i1' });
    buyMs.push(performance.now() - t0);
  }
  const s = store.settings();
  store.saveSettings({ ...s, games: { ...s.games, enabled: true, cooldownSec: 0, dailyLossCap: 0 } });
  const gameMs = [];
  for (let i = 0; i < Math.min(N, 5000); i++) {
    const t0 = performance.now();
    svc.play({ user: `twitch:b${i % 200}`, displayName: 'b', game: 'dice', bet: 10, choice: String(1 + (i % 6)) });
    gameMs.push(performance.now() - t0);
  }

  // Soundboard: controlli completi, consegna simulata (1 client), ack subito dopo.
  const sbStore = new SoundboardStore(db);
  sbStore.saveSettings({ ...shared.DEFAULT_SOUNDBOARD_SETTINGS, globalCooldownSec: 0, userCooldownSec: 0, maxPerMinute: 0 });
  const sounds = shared.SYNTH_PRESETS.map((p) => ({ id: `synth-${p}`, name: p, pack: 'Synth', src: `synth:${p}`, volume: 80, tags: [] }));
  const queues = new QueueManager();
  let lastId = null;
  const sb = new SoundboardEngine(sbStore, { sounds: () => sounds, deliver: (c) => ((lastId = c.op === 'play' ? c.job.id : lastId), 1), ledger: auto.ledger, blocked: () => false, publish: () => {}, notify: () => {}, queues, now: () => clock.t });
  const sbMs = [];
  for (let i = 0; i < Math.min(N, 5000); i++) {
    const t0 = performance.now();
    const r = sb.play({ ref: sounds[i % sounds.length].id, user: { key: `twitch:u${i % USERS}`, name: 'u', roles: [] }, source: 'chat', checks: true });
    if (r.ok && lastId) sb.ack(lastId);
    sbMs.push(performance.now() - t0);
    await new Promise((x) => setImmediate(x));
  }
  sb.dispose();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  return {
    chat: { messages: N, users: USERS, badges: 10, quests: 10, perMessageMs: summary(chatMs), ledgerRows, eventsPublished: published, ledgerConsistent: verify.ok },
    shopBuy: summary(buyMs),
    diceGame: summary(gameMs),
    soundboardPlayAck: summary(sbMs),
  };
}

// --- B. RAM e CPU a riposo del server compilato -----------------------------------------------
const serverCwd = new URL('../apps/server/', import.meta.url);
async function idle(modulesOn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sf-m4-idle-'));
  const port = 39000 + Math.floor(Math.random() * 900);
  const start = () =>
    spawn(process.execPath, ['--max-old-space-size=192', '--expose-gc', 'dist/main.js'], {
      cwd: serverCwd,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: 'misura-community-123', PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'warn' },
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
  // Stessa procedura nei due casi (primo avvio con le migrazioni, arresto, secondo avvio misurato):
  // cambia solo lo stato dei due moduli nel database.
  await stop(p);
  if (modulesOn) {
    const db = new Database(join(dataDir, 'streamforge.db'));
    for (const m of ['community', 'soundboard']) db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, '')", [m]);
    db.close();
  }
  p = start();
  await ready();
  const cpu = () => {
    try {
      const f = readFileSync(`/proc/${p.pid}/stat`, 'utf8').split(') ')[1].split(' ');
      return (Number(f[11]) + Number(f[12])) / 100;
    } catch {
      const t = execFileSync('ps', ['-o', 'time=', '-p', String(p.pid)]).toString().trim().split(':').map(Number);
      return t.reduce((a, b) => a * 60 + b, 0);
    }
  };
  const rss = () => Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(p.pid)]).toString().trim()) / 102.4) / 10;
  const login = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'misura-community-123' }) });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('sf_session='))?.split(';')[0] ?? '';
  const getJson = async (path) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie } });
    return r.ok ? r.json() : null;
  };
  const mods = ((await getJson('/api/v1/system/modules')) ?? []).filter((m) => m.enabled).map((m) => m.id);
  await new Promise((r) => setTimeout(r, 2000));
  const c0 = cpu();
  // RSS campionata ogni secondo: la mediana non dipende dall'istante di una raccolta del GC.
  const samples = [];
  for (let s = 0; s < IDLE_S; s++) {
    await new Promise((r) => setTimeout(r, 1000));
    samples.push(rss());
  }
  const diag = await getJson('/api/v1/system/diagnostics');
  const out = { modulesOn, enabled: mods, rssMb: pct(samples, 50), rssMinMb: Math.min(...samples), rssMaxMb: Math.max(...samples), heapUsedMb: diag?.memory?.heapUsedMb ?? null, cpuPercentAvg: Math.round(((cpu() - c0) / IDLE_S) * 1000) / 10 };
  await stop(p);
  rmSync(dataDir, { recursive: true, force: true });
  return out;
}

const result = {
  host: { arch: process.arch, platform: process.platform, node: process.version, cpuModel: cpus()[0]?.model ?? '?', cpus: cpus().length },
  engines: await engines(),
  idle: process.env.SF_MEASURE_SKIP_IDLE ? null : [await idle(false), await idle(true)],
};
console.log(JSON.stringify(result, null, 2));
