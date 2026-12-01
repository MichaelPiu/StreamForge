// Costo del motore di moderazione (M3) per messaggio di chat: il codice reale del modulo (sorgenti
// TypeScript eseguiti da Node 26 senza build), database SQLite reale in WAL, porte della
// piattaforma simulate (nessuna rete). Stampa JSON su stdout.
//
//   node scripts/measure-moderation.mjs [messaggi=10000] [utenti=2000] [regole=20,100,500,1000]
//
// Scenari: nessuna regola; poi, per ogni numero di regole, osservazione e applicazione (ogni azione
// passa dalla coda della moderazione fino all'adapter simulato). L'API accetta al massimo 200 regole
// (MOD_LIMITS.maxRules): 500 e 1.000 sono una prova di carico oltre il limite, inserite direttamente
// nello store.
//
// Orologio simulato: un messaggio ogni 20 ms (50 messaggi/s, una chat molto attiva), così flood,
// ripetizioni, finestre delle sanzioni e interruttore si comportano come in una live vera e non come
// in un ciclo stretto. L'interruttore è alzato (100.000/min) per misurare il costo di tutte le azioni:
// con il valore predefinito (20/min) scatterebbe e il resto sarebbe solo osservato.
//
// Messaggi di tipo diverso, in proporzioni fisse e deterministiche: normali brevi e lunghi, emoji e
// alfabeti non latini, link consentiti, vietati e offuscati, maiuscole, simboli, menzioni, emote,
// parole vietate in chiaro, in leet e spaziate, regex, raffiche dallo stesso utente (flood e ripetizioni).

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
const RULE_COUNTS = (process.argv[4] ?? '20,100,500,1000').split(',').map(Number);
const STEP_MS = 20;
const WARMUP = 50;

const words = 'ciao come va bella live oggi gioco partita grande bravo forte grazie a tutti dai su andiamo che bello'.split(' ');
const pick = (i, k) => words[(i * 7 + k * 13) % words.length];
const normal = (i, n) => Array.from({ length: n }, (_, k) => pick(i, k)).join(' ');

/** Tipi di messaggio: [nome, peso su 100, generatore]. */
const KINDS = [
  ['normale breve', 55, (i) => normal(i, 3 + (i % 9))],
  ['normale lungo', 4, (i) => normal(i, 60 + (i % 40))],
  ['emoji e non latino', 5, (i) => `${pick(i, 1)} 😀🔥🎉 привет 你好 ${pick(i, 2)} ¡olé! ñandú`],
  ['link consentito', 3, (i) => `guarda https://www.twitch.tv/clip/${i} ${pick(i, 3)}`],
  ['link vietato', 2, () => 'vai su evil.com per i premi'],
  ['link offuscato', 1, () => 'premi su evil . com o e v i l (dot) com'],
  ['maiuscole', 3, () => 'QUESTO MESSAGGIO È TUTTO MAIUSCOLO DAVVERO'],
  ['simboli', 2, () => '!!!!!!!!!!!!!!!!!!!!!!!!$$$$$$$$'],
  ['menzioni', 2, (i) => `@a @b @c @d @e @f @g ${pick(i, 1)}`],
  ['emote', 2, () => 'Kappa Kappa Kappa PogChamp PogChamp LUL'],
  ['parola vietata', 2, () => 'compra spam qui subito'],
  ['parola vietata leet', 1, () => 'che 5p4m questo, una truff4'],
  ['parola vietata spaziata', 1, () => 'è una t r u f f a, s.p.a.m'],
  ['regex', 1, () => 'free v-bucks qui'],
  ['falso positivo (parole simili)', 6, () => 'spammare no, lo spamming è vietato; scampato pericolo, truffaldino'],
  ['raffica stesso utente', 10, () => 'dai dai dai'],
];
const TOTAL_WEIGHT = KINDS.reduce((a, k) => a + k[1], 0);
const kindAt = (i) => {
  let r = (i * 37) % TOTAL_WEIGHT;
  for (const k of KINDS) if ((r -= k[1]) < 0) return k;
  return KINDS[0];
};

function messageAt(i) {
  const [kind, , gen] = kindAt(i);
  // Le raffiche vengono da 10 utenti fissi, che così superano le soglie di flood e ripetizioni.
  const login = kind === 'raffica stesso utente' ? `raffica${i % 10}` : `utente${(i * 7919) % USERS}`;
  return { kind, login, text: gen(i), emotes: kind === 'emote' ? 20 : 0 };
}

const TERMS0 = ['spam', 'truffa', 'scam', 'idiota', 'stupido', 'follow4follow', 'onlyfans', 'cheap viewers', 'free bits', 'compra follower'];

/** Le prime 10 regole: un filtro per tipo, come nella configurazione di una live tipica. */
const CANONICAL = [
  { filter: 'words', params: { terms: TERMS0, wholeWord: true } },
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

/** N regole: le 10 di base, poi ~60% liste di parole, 10% regex e il resto sugli altri filtri con soglie diverse. */
function rules(n) {
  const base = { enabled: true, mode: 'enforce', windowSec: 600, exemptRoles: [], platforms: [], priority: 0, reason: '', createdAt: 'x', updatedAt: 'x' };
  const list = [];
  for (let j = 0; j < n; j++) {
    const s = j % 20;
    let r;
    if (j < CANONICAL.length) r = CANONICAL[j];
    else if (s < 12) r = { filter: 'words', params: { terms: Array.from({ length: 20 }, (_, k) => `termine${j}x${k}`), wholeWord: j % 3 !== 1 } };
    else if (s < 14) r = { filter: 'regex', params: { pattern: `(?:compra|vendo)\\s+(?:follower|viewer)s?\\s*${j}`, ignoreCase: true } };
    else if (s === 14) r = { filter: 'links', params: { allowDomains: ['twitch.tv', 'youtube.com', `sito${j}.it`] } };
    else if (s === 15) r = { filter: 'caps', params: { minLetters: 12 + (j % 8), percent: 65 + (j % 25) } };
    else if (s === 16) r = { filter: 'symbols', params: { minChars: 12 + (j % 8), percent: 45 + (j % 30) } };
    else if (s === 17) r = Math.floor(j / 20) % 2 ? { filter: 'mentions', params: { max: 5 + (j % 4) } } : { filter: 'emotes', params: { max: 12 + (j % 6) } };
    else if (s === 18) r = Math.floor(j / 20) % 2 ? { filter: 'flood', params: { messages: 6 + (j % 5), seconds: 10 } } : { filter: 'repeat', params: { times: 3 + (j % 3), seconds: 60 } };
    else r = Math.floor(j / 20) % 2 ? { filter: 'flood', params: { messages: 6 + (j % 5), seconds: 10 } } : { filter: 'length', params: { max: 350 + (j % 100) } };
    const steps = j % 5 === 4 ? [{ kind: 'log' }] : [{ kind: 'delete' }, { kind: 'timeout', seconds: 60 }];
    list.push({ ...base, id: `R${j}`, name: `${r.filter} ${j}`, steps, ...r });
  }
  return list;
}

const sink = new Writable({ write: (_c, _e, cb) => cb() });
const log = createLogger({ level: 'silent', destination: sink, ring: new LogRing() });
const q = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

async function scenario(name, ruleList, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-modbench-'));
  const db = new Database(join(dir, 'm.db'));
  for (const m of MODERATION_MIGRATIONS) db.exec(m.sql);
  const store = new ModerationStore(db);
  // Messaggi che hanno fatto scattare almeno una regola, contati prima della potatura del registro.
  const matchedIds = new Set();
  const addLog = store.addLog.bind(store);
  store.addLog = (x) => (matchedIds.add(x.eventId), addLog(x));
  for (const r of ruleList) store.saveRule({ ...r, mode });
  store.saveSettings({ mode, breakerPerMinute: 100_000 });
  let clock = Date.now();
  let invoked = 0;
  const engine = new ModerationEngine({
    store,
    log,
    now: () => clock,
    ports: {
      capabilities: () => ['chat.delete_message', 'chat.warn', 'chat.timeout', 'chat.ban', 'chat.unban'],
      invoke: async () => {
        invoked++;
        return {};
      },
      publish: () => undefined,
      notify: () => undefined,
      audit: () => undefined,
    },
  });
  const changes0 = db.get('SELECT total_changes() AS n').n;
  globalThis.gc?.();
  const rss0 = process.memoryUsage().rss;
  const times = new Float64Array(N);
  const byKind = new Map();
  const kindOf = new Array(N);
  let busy = 0;
  for (let i = 0; i < N; i++) {
    // Ogni secondo simulato (50 messaggi) l'event loop gira una volta, come in una chat vera: la coda
    // delle azioni si svuota verso l'adapter. Si misura solo onEvent.
    if (i % 50 === 0) await new Promise((r) => setTimeout(r, 0));
    clock += STEP_MS;
    const m = messageAt(i);
    kindOf[i] = m.kind;
    const at = new Date(clock).toISOString();
    const e = { id: `E${i}`, platform: 'twitch', type: 'chat_message', sourceId: `s${i}`, occurredAt: at, receivedAt: at, user: { id: m.login, login: m.login, displayName: m.login }, amount: null, message: m.text, data: { messageId: `m${i}`, roles: ['viewer'], emotes: m.emotes }, test: false };
    const a = performance.now();
    engine.onEvent(e);
    const dt = performance.now() - a;
    busy += dt;
    times[i] = dt;
    let k = byKind.get(m.kind);
    if (!k) byKind.set(m.kind, (k = []));
    k.push(dt);
  }
  for (let k = 0; k < 4000 && engine.stateSize().queued > 0; k++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 50));
  const rss1 = process.memoryUsage().rss;
  const sorted = [...times].sort((x, y) => x - y);
  const matchedKinds = new Map();
  for (const id of matchedIds) {
    const kind = kindOf[Number(String(id).slice(1))];
    matchedKinds.set(kind, (matchedKinds.get(kind) ?? 0) + 1);
  }
  const kinds = [...byKind].map(([kind, arr]) => {
    const s = arr.sort((x, y) => x - y);
    return { kind, messages: arr.length, matched: matchedKinds.get(kind) ?? 0, p50: +q(s, 0.5).toFixed(4), p95: +q(s, 0.95).toFixed(4) };
  });
  const out = {
    scenario: name,
    rules: ruleList.length,
    mode,
    messages: N,
    users: USERS,
    perMessageMs: { p50: +q(sorted, 0.5).toFixed(4), p95: +q(sorted, 0.95).toFixed(4), p99: +q(sorted, 0.99).toFixed(4), p999: +q(sorted, 0.999).toFixed(4), max: +sorted.at(-1).toFixed(3), maxAfterWarmup: +Math.max(...times.subarray(WARMUP)).toFixed(3) },
    // Riscaldamento: V8 compila ogni espressione regolare alla prima esecuzione, e di nuovo al primo
    // testo con caratteri fuori da Latin-1 (emoji, alfabeti non latini; qui il messaggio n. 7). È un
    // costo una tantum per regola, che cresce col numero di regole; dopo resta il regime (maxAfterWarmup).
    warmupMaxMs: +Math.max(...times.subarray(0, WARMUP)).toFixed(3),
    // Capacità: messaggi al secondo che il solo motore riesce a valutare (tempo di onEvent sommato).
    messagesPerSec: Math.round(N / (busy / 1000)),
    queueRejected: db.get("SELECT COUNT(*) AS n FROM mod_log WHERE detail LIKE '%coda della moderazione piena%'").n,
    matchedMessages: matchedIds.size,
    logRowsKept: db.get('SELECT COUNT(*) AS n FROM mod_log').n,
    dbWrites: db.get('SELECT total_changes() AS n').n - changes0,
    invoked,
    breakerTrips: engine.breakerTrips,
    state: engine.stateSize(),
    rssDeltaMb: +((rss1 - rss0) / 1048576).toFixed(1),
    byKind: kinds,
  };
  engine.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  return out;
}

const results = [];
results.push(await scenario('nessuna regola', [], 'observe'));
for (const n of RULE_COUNTS) {
  const list = rules(n);
  results.push(await scenario(`${n} regole in osservazione`, list, 'observe'));
  results.push(await scenario(`${n} regole applicate`, list, 'enforce'));
}
console.log(JSON.stringify({ host: { cpuModel: cpus()[0]?.model, arch: process.arch, node: process.version }, stepMs: STEP_MS, results }, null, 2));
