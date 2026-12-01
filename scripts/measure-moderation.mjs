// Costo del motore di moderazione (M3) per messaggio di chat: il codice reale del modulo (sorgenti
// TypeScript eseguiti da Node 26 senza build), database SQLite reale in WAL, porte della
// piattaforma simulate (nessuna rete). Stampa JSON su stdout.
//
//   node scripts/measure-moderation.mjs [messaggi=10000] [utenti=2000]
//
// Scenari: nessuna regola; 20 regole in osservazione; 20 regole applicate (ogni azione passa dalla
// coda della moderazione fino all'adapter simulato). Circa il 5% dei messaggi fa scattare una regola.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Writable } from 'node:stream';

const root = new URL('../apps/server/src/', import.meta.url);
const { Database } = await import(new URL('core/db/database.ts', root));
const { createLogger, LogRing } = await import(new URL('core/logger.ts', root));
const { ModerationEngine } = await import(new URL('modules/moderation/engine.ts', root));
const { MODERATION_MIGRATIONS, ModerationStore } = await import(new URL('modules/moderation/store.ts', root));

const N = Number(process.argv[2] ?? 10_000);
const USERS = Number(process.argv[3] ?? 2000);
const words = 'ciao come va bella live oggi gioco partita grande bravo forte grazie a tutti dai su andiamo che bello'.split(' ');
const pick = (i, k) => words[(i * 7 + k * 13) % words.length];

function message(i) {
  const r = i % 100;
  if (r === 0) return 'compra spam qui subito';
  if (r === 1) return 'vai su evil.com per i premi';
  if (r === 2) return 'QUESTO MESSAGGIO È TUTTO MAIUSCOLO DAVVERO';
  if (r === 3) return '!!!!!!!!!!!!!!!!!!!!!!!!';
  if (r === 4) return `@a @b @c @d @e @f ${pick(i, 1)}`;
  return Array.from({ length: 3 + (i % 9) }, (_, k) => pick(i, k)).join(' ');
}

function rules() {
  const base = { enabled: true, mode: 'enforce', windowSec: 600, exemptRoles: [], platforms: [], priority: 0, reason: '', createdAt: 'x', updatedAt: 'x' };
  const list = [
    { filter: 'words', params: { terms: ['spam', 'truffa', 'scam', 'idiota', 'stupido', 'bot', 'follow4follow', 'onlyfans', 'cheap viewers', 'free bits'], wholeWord: true } },
    { filter: 'links', params: { allowDomains: ['twitch.tv', 'youtube.com'] } },
    { filter: 'caps', params: { minLetters: 15, percent: 70 } },
    { filter: 'symbols', params: { minChars: 15, percent: 50 } },
    { filter: 'length', params: { max: 400 } },
    { filter: 'emotes', params: { max: 15 } },
    { filter: 'mentions', params: { max: 5 } },
    { filter: 'flood', params: { messages: 6, seconds: 10 } },
    { filter: 'repeat', params: { times: 3, seconds: 60 } },
    { filter: 'regex', params: { pattern: 'free\\s+v-?bucks', ignoreCase: true } },
  ];
  // 20 regole: le 10 sopra e 10 liste di parole in più.
  for (let j = 0; j < 10; j++) list.push({ filter: 'words', params: { terms: Array.from({ length: 20 }, (_, k) => `termine${j}x${k}`), wholeWord: true } });
  return list.map((r, j) => ({ ...base, id: `R${j}`, name: `${r.filter} ${j}`, steps: [{ kind: 'delete' }, { kind: 'timeout', seconds: 60 }], ...r }));
}

const sink = new Writable({ write: (_c, _e, cb) => cb() });
const log = createLogger({ level: 'silent', destination: sink, ring: new LogRing() });

async function scenario(name, ruleList, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-modbench-'));
  const db = new Database(join(dir, 'm.db'));
  for (const m of MODERATION_MIGRATIONS) db.exec(m.sql);
  const store = new ModerationStore(db);
  for (const r of ruleList) store.saveRule({ ...r, mode });
  // Interruttore alto: si misura il costo, non la protezione.
  store.saveSettings({ mode, breakerPerMinute: 120 });
  let invoked = 0;
  let published = 0;
  const engine = new ModerationEngine({
    store,
    log,
    ports: {
      capabilities: () => ['chat.delete_message', 'chat.warn', 'chat.timeout', 'chat.ban', 'chat.unban'],
      invoke: async () => {
        invoked++;
        return {};
      },
      publish: () => {
        published++;
      },
      notify: () => undefined,
      audit: () => undefined,
    },
  });
  const changes0 = db.get('SELECT total_changes() AS n').n;
  globalThis.gc?.();
  const rss0 = process.memoryUsage().rss;
  const times = new Float64Array(N);
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    const login = `utente${i % USERS}`;
    const now = new Date().toISOString();
    const e = { id: `E${i}`, platform: 'twitch', type: 'chat_message', sourceId: `s${i}`, occurredAt: now, receivedAt: now, user: { id: login, login, displayName: login }, amount: null, message: message(i), data: { messageId: `m${i}`, roles: ['viewer'], emotes: i % 50 === 0 ? 20 : 0 }, test: false };
    const a = performance.now();
    engine.onEvent(e);
    times[i] = performance.now() - a;
  }
  const totalMs = performance.now() - t0;
  // Attende che la coda delle azioni si svuoti.
  for (let k = 0; k < 2000 && engine.stateSize().queued > 0; k++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 50));
  const rss1 = process.memoryUsage().rss;
  const sorted = [...times].sort((x, y) => x - y);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const logRows = db.get('SELECT COUNT(*) AS n FROM mod_log').n;
  const out = {
    scenario: name,
    rules: ruleList.length,
    mode,
    messages: N,
    users: USERS,
    perMessageMs: { p50: +q(0.5).toFixed(4), p95: +q(0.95).toFixed(4), p99: +q(0.99).toFixed(4), max: +sorted.at(-1).toFixed(3) },
    messagesPerSec: Math.round(N / (totalMs / 1000)),
    logRows,
    dbWrites: db.get('SELECT total_changes() AS n').n - changes0,
    published,
    invoked,
    state: engine.stateSize(),
    rssDeltaMb: +((rss1 - rss0) / 1048576).toFixed(1),
  };
  engine.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  return out;
}

const results = [];
results.push(await scenario('nessuna regola', [], 'observe'));
results.push(await scenario('20 regole in osservazione', rules(), 'observe'));
results.push(await scenario('20 regole applicate', rules(), 'enforce'));
console.log(JSON.stringify({ host: { cpuModel: cpus()[0]?.model, arch: process.arch, node: process.version }, results }, null, 2));
