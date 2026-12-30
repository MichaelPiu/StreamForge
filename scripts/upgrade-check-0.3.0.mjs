// Aggiornamento e rollback con partenza dalla 0.3.0 (pubblicata) e arrivo alla 0.4.0.
// Per la partenza dalla 0.2.0 c'è upgrade-check.mjs, che resta invariato.
//
//   SF_BASE=… SF_PASSWORD=… [SF_DB=/data/streamforge.db] node upgrade-check-0.3.0.mjs <fase> <file-stato>
//
// Fasi (usano l'API e, in sola lettura, il database; solo dati sintetici, nessun servizio esterno):
//   seed          sulla 0.3.0: Community, Soundboard e Creator accesi; coda in pausa con 3 esecuzioni in attesa,
//                 macro, globale, contatore, punti con registro, badge, quest, premio, giveaway, regola di
//                 moderazione, obiettivo, overlay; una chiave API e un webhook che funzionano; backup .sfbak.
//   upgraded      sulla 0.4.0: sette migrazioni, dati identici, chiave API e webhook ancora validi (un
//                 aggiornamento non è un ripristino), attese che ripartono; poi oggetti, premio con oggetti
//                 e uno script nella sandbox. Con SF_ROTATE=1 ruota anche la master key.
//   restarted     sulla 0.4.0 dopo un riavvio.
//   rolled-back   sulla 0.3.0 con la copia pre-migration: dati di prima; i file e i backup 0.4.0 sono rifiutati.
//   sfbak-restore sulla 0.3.0: ripristino del .sfbak fatto prima dell'aggiornamento.
//   no-copy       sulla 0.3.0 con database nuovo e stessa cartella keys/: ripristino dello stesso .sfbak.
//   sfbak-forward sulla 0.4.0 con database nuovo: lo stesso .sfbak si ripristina con le protezioni di D-93
//                 (chiavi API e webhook revocati; le esecuzioni ordinarie in attesa ripartono).

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PHASES = ['seed', 'upgraded', 'restarted', 'rolled-back', 'sfbak-restore', 'no-copy', 'sfbak-forward'];
const [phase, stateFile] = process.argv.slice(2);
const base = process.env.SF_BASE ?? 'http://127.0.0.1:3990';
const password = process.env.SF_PASSWORD;
const dbPath = process.env.SF_DB ?? '/data/streamforge.db';
if (!password || !PHASES.includes(phase) || !stateFile) {
  console.error(`Uso: SF_PASSWORD=… node upgrade-check-0.3.0.mjs ${PHASES.join('|')} <file-stato>`);
  process.exit(2);
}
const NEW_MIGRATIONS = [
  'automation/0006_ledger_history_index',
  'bridge/0001_desktop_bridge',
  'community/0002_presence',
  'community/0003_inventory',
  'community/0004_channel_rewards',
  'core/0011_restore_safety',
  'extapi/0002_key_revocation',
];
const ANNA = 'twitch:agg_anna';
const A = '/api/v1/automation';
const CM = '/api/v1/community';

const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => {
  console.error(`✗ ${m}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v));
/** Attende una condizione; gli errori di rete durante un riavvio contano come «non ancora». */
const until = async (pred, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    try {
      if (await pred()) return true;
    } catch {
      /* server in riavvio */
    }
  }
  return false;
};

let cookie;
let csrfToken;
async function signIn() {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: process.env.SF_USERNAME ?? 'admin', password }) });
  if (res.status !== 200) return res.status;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
  csrfToken = (await res.json()).csrfToken;
  return 200;
}
const raw = (method, path, body, type) => fetch(`${base}${path}`, { method, headers: { cookie, 'x-csrf-token': csrfToken, ...(body !== undefined ? { 'content-type': type } : {}) }, body });
const api = async (method, path, body) => {
  const r = await raw(method, path, body === undefined ? undefined : JSON.stringify(body), 'application/json');
  const text = await r.text();
  try {
    return { status: r.status, body: text ? JSON.parse(text) : null };
  } catch {
    return { status: r.status, body: text };
  }
};
const must = async (method, path, body) => {
  const r = await api(method, path, body);
  if (r.status < 200 || r.status > 299) fail(`${method} ${path}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};
const query = (sql, ...args) => {
  const d = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return d.prepare(sql).all(...args);
  } finally {
    d.close();
  }
};
const migrations = () => query('SELECT id FROM schema_migrations ORDER BY id').map((r) => r.id);
const checkIntegrity = () => {
  if (query('PRAGMA integrity_check')[0].integrity_check !== 'ok') fail('integrity_check del database fallito');
};
const version = async () => (await must('GET', '/api/v1/system/diagnostics')).version;
const queuedRuns = async (id) => (await must('GET', `${A}/runs?actionId=${id}&limit=100`)).filter((r) => r.status === 'queued').map((r) => r.id).sort();
const runDone = (runId) => until(async () => (await api('GET', `${A}/runs/${runId}`)).body?.status === 'done', 15_000);
/** Chiave API e webhook usati come farebbe un programma esterno (senza sessione). I valori non si stampano mai. */
const external = async (st) => ({
  key: (await fetch(`${base}/api/ext/v1/actions`, { headers: { authorization: `Bearer ${st.apiKey}` } })).status,
  hook: (await fetch(`${base}${st.hookPath}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"prova":"aggiornamento"}' })).status,
});
const works = (e) => e.key === 200 && e.hook >= 200 && e.hook < 300;

const PLAIN = ['id', 'name', 'group', 'enabled', 'kind', 'queueId', 'alwaysRun', 'random', 'concurrent', 'onError', 'maxAttempts', 'retryDelayMs', 'timeoutMs', 'priority', 'cooldownSec', 'subActions'];
/** Fotografia dei dati che devono restare identici: solo campi già presenti nella 0.3.0. */
async function snapshot(st) {
  const actions = {};
  for (const id of st.actionIds) {
    const a = await must('GET', `${A}/actions/${id}`);
    actions[id] = { ...Object.fromEntries(PLAIN.map((k) => [k, a[k]])), triggers: (a.triggers ?? []).map((t) => ({ type: t.type, enabled: t.enabled, criteria: t.criteria })) };
  }
  const c = await must('GET', CM);
  const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
  const mod = await must('GET', '/api/v1/moderation');
  const creator = await must('GET', '/api/v1/creator');
  return {
    actionIds: (await must('GET', `${A}/actions`)).map((x) => x.id).sort(),
    actions,
    global: (await must('GET', `${A}/globals`)).persisted.find((g) => g.name === 'agg_g')?.value,
    counter: (await must('GET', `${A}/counters`)).find((x) => x.name === 'agg_c')?.value,
    paused: (await must('GET', `${A}/queues`)).find((q) => q.id === st.queueId)?.paused,
    queued: await queuedRuns(st.a),
    points: (await must('GET', `${A}/points?limit=100`)).map((p) => [p.user.toLowerCase(), p.points]).sort(),
    ledger: query('SELECT id, user, currency, delta, balance_after, kind, reason, created_at FROM points_ledger ORDER BY rowid'),
    badges: c.badges.map((b) => pick(b, ['id', 'name', 'icon', 'metric', 'threshold'])),
    quests: c.quests.map((q) => pick(q, ['id', 'name', 'metric', 'goal', 'rewardPoints', 'period'])),
    items: c.items.map((i) => pick(i, ['id', 'name', 'cost', 'stock'])),
    giveaways: (await must('GET', `${CM}/giveaways`)).map((g) => pick(g, ['id', 'title', 'cost', 'status', 'entries'])),
    moderation: { mode: mod.settings.mode, rules: mod.rules.map((r) => pick(r, ['id', 'name', 'filter', 'mode'])) },
    goals: creator.goals.map((g) => pick(g, ['id', 'name', 'metric', 'target', 'value'])),
    overlay: (await must('GET', `/api/v1/studio/overlays/${st.overlay}`)).doc,
  };
}
async function sameAsBefore(st, label) {
  const now = await snapshot(st);
  for (const k of Object.keys(st.snapshot)) if (stable(now[k]) !== stable(st.snapshot[k])) fail(`${label}: «${k}» diverso da prima dell'aggiornamento\n  prima: ${stable(st.snapshot[k]).slice(0, 600)}\n  ora:   ${stable(now[k]).slice(0, 600)}`);
  if (!(await must('GET', `${A}/points/verify`)).ok) fail(`${label}: registro dei punti incoerente`);
  checkIntegrity();
  ok(`${label}: ${Object.keys(st.snapshot).length} gruppi di dati identici a prima dell'aggiornamento, registro coerente, integrità ok`);
}
const uploadBackup = async (b64) => {
  const r = await raw('POST', '/api/v1/backup/restore/upload', Buffer.from(b64, 'base64'), 'application/octet-stream');
  return { status: r.status, body: await r.json() };
};
const downloadBackup = async () => {
  const r = await raw('POST', '/api/v1/backup', JSON.stringify({ password }), 'application/json');
  const buf = Buffer.from(await r.arrayBuffer());
  if (r.status !== 200 || !buf.subarray(0, 5).equals(Buffer.from('SFBAK'))) fail(`download del backup: HTTP ${r.status}`);
  return buf.toString('base64');
};
/** Ripristino del .sfbak della seed; il server si riavvia nello stesso processo. */
async function restore(st, label) {
  const fresh = (await must('GET', `${A}/actions`)).map((x) => x.id);
  if (label.includes('database nuovo') && st.actionIds.some((id) => fresh.includes(id))) fail('il database non è vuoto: la prova richiede un database nuovo');
  const up = await uploadBackup(st.sfbak);
  if (up.status !== 200 || !up.body.restorable) fail(`${label}: backup non ripristinabile: HTTP ${up.status} ${JSON.stringify(up.body).slice(0, 300)}`);
  const ap = await api('POST', '/api/v1/backup/restore/apply', { password, ...(up.body.needsRecoveryKey ? { recoveryKey: st.recoveryKey } : {}) });
  if (ap.status !== 200 || !ap.body?.restartRequired) fail(`${label}: applicazione del ripristino: HTTP ${ap.status}`);
  await sleep(1500);
  if (!(await until(async () => (await signIn()) === 200, 60_000))) fail(`${label}: il server non torna disponibile`);
  if (!readdirSync(join(dirname(dbPath), 'backups')).some((f) => f.startsWith('pre-restore-'))) fail(`${label}: nessuna copia pre-restore`);
  ok(`${label}: .sfbak della 0.3.0 ripristinato (${up.body.needsRecoveryKey ? 'con la recovery key: la master key era stata ruotata' : 'senza recovery key'}), copia pre-restore presente`);
}

if (!(await until(async () => (await fetch(`${base}/healthz`)).ok))) fail('server non pronto dopo 30 s');
{
  const code = await signIn();
  if (code !== 200) fail(`login ${code}`);
}
let k = 0;
const n = (type, params, extra = {}) => ({ id: `u${++k}`, type, enabled: true, params, ...extra });

if (phase === 'seed') {
  for (const id of ['community', 'soundboard', 'creator']) {
    await must('PUT', `/api/v1/system/modules/${id}`, { enabled: true });
    if (!(await until(async () => (await api('GET', `/api/v1/${id}`)).status === 200))) fail(`modulo ${id} non attivo`);
  }
  const q = await must('PUT', `${A}/queues/new`, { name: 'Aggiornamento', blocking: true, paused: true });
  const macro = await must('POST', `${A}/actions`, { name: 'Aggiornamento macro', kind: 'macro', inputs: [{ name: 'x', required: true }], outputs: ['y'], subActions: [n('core.set_argument', { name: 'y', value: '%x%-ok' })] });
  const a = await must('POST', `${A}/actions`, {
    name: 'Aggiornamento A',
    queueId: q.id,
    priority: 70,
    onError: 'continue',
    subActions: [
      n('core.set_argument', { name: 'saluto', value: 'Ciao %user%' }),
      n('logic.if', { left: '%user%', op: 'not_empty', right: '' }, { children: [n('core.set_argument', { name: 'ramo', value: 'allora' })], elseChildren: [n('core.set_argument', { name: 'ramo', value: 'altrimenti' })] }),
      n('core.call_macro', { macroId: macro.id, inputs: '{"x":"m2"}', prefix: '' }),
      n('core.global_set', { name: 'agg_g', value: 'dopo-esecuzione', persisted: true, operation: 'set' }),
    ],
    triggers: [{ type: 'event.follow', enabled: true, criteria: {} }],
  });
  await must('PUT', `${A}/globals/agg_g`, { value: 'v1', persisted: true });
  await must('PUT', `${A}/counters/agg_c`, { value: 7 });
  await must('POST', `${A}/points`, { user: ANNA, delta: 150 });
  await must('POST', `${A}/points`, { user: 'twitch:agg_bob', delta: 40 });
  await must('PUT', `${CM}/badges/new`, { name: 'Aggiornamento', icon: '🏅', metric: 'messages', threshold: 10 });
  await must('PUT', `${CM}/quests/new`, { name: 'Aggiornamento', metric: 'messages', goal: 3, rewardPoints: 20, period: 'weekly' });
  await must('PUT', `${CM}/items/new`, { name: 'Aggiornamento premio', cost: 25, stock: 5 });
  const gw = await must('POST', `${CM}/giveaways`, { title: 'Aggiornamento', cost: 10 });
  await must('POST', `${CM}/giveaways/${gw.id}/enter`, { user: ANNA });
  await must('POST', `${CM}/profiles/twitch:agg_bob/adjust`, { currency: 'points', delta: 5, reason: 'prova di aggiornamento' });
  await must('POST', '/api/v1/moderation/rules', { name: 'Aggiornamento parole', filter: 'words', params: { terms: ['parolaccia'] }, steps: [{ kind: 'delete' }] });
  const goal = await must('PUT', '/api/v1/creator/goals/new', { name: 'Aggiornamento', metric: 'custom', target: 10, milestones: [5] });
  await must('POST', `/api/v1/creator/goals/${goal.id}/adjust`, { delta: 6 });
  const overlay = await must('POST', '/api/v1/studio/overlays', { name: 'Aggiornamento', mode: 'studio', templateId: 'kinetic-brb' });
  const key = await must('POST', '/api/v1/extapi/keys', { name: 'Aggiornamento', scopes: ['actions:read'] });
  const hook = await must('POST', '/api/v1/extapi/webhooks', { name: 'Aggiornamento' });
  for (let i = 0; i < 3; i++) await must('POST', `${A}/actions/${a.id}/run`, { args: { user: `Prima${i}` } });
  const st = { a: a.id, queueId: q.id, overlay: overlay.id, apiKey: key.key, hookPath: hook.path, actionIds: [a.id, macro.id], migrationsBefore: migrations() };
  const ext = await external(st);
  if (!works(ext)) fail(`chiave API o webhook non funzionano sulla 0.3.0: ${JSON.stringify(ext)}`);
  st.snapshot = await snapshot(st);
  if (st.snapshot.queued.length !== 3 || st.snapshot.points.length !== 2) fail(`dati di partenza inattesi: ${stable(st.snapshot).slice(0, 400)}`);
  st.exportOld = await must('POST', `${A}/export`, { actionIds: [a.id], name: 'Dalla 0.3.0' });
  // La recovery key si crea prima del backup: dopo una rotazione della master key è l'unico modo di leggerlo.
  st.recoveryKey = (await must('POST', '/api/v1/security/recovery-key', { password })).recoveryKey;
  await must('POST', '/api/v1/security/recovery-key/confirm', { recoveryKey: st.recoveryKey });
  st.sfbak = await downloadBackup();
  writeFileSync(stateFile, JSON.stringify(st), { mode: 0o600 });
  ok(`${await version()}: dati sintetici creati (${st.migrationsBefore.length} migrazioni), chiave API e webhook funzionanti, backup .sfbak scaricato`);
  console.log('Fase seed superata');
  process.exit(0);
}

const st = JSON.parse(readFileSync(stateFile, 'utf8'));
const save = () => writeFileSync(stateFile, JSON.stringify(st), { mode: 0o600 });
const expectNew = () => {
  const m = migrations();
  const added = m.filter((x) => !st.migrationsBefore.includes(x));
  if (st.migrationsBefore.some((x) => !m.includes(x)) || stable(added) !== stable(NEW_MIGRATIONS)) fail(`migrazioni nuove inattese: ${added.join(', ')}`);
  ok(`${added.length} migrazioni nuove applicate, nessuna persa`);
};
const expectOld = async (label) => {
  if (stable(migrations()) !== stable(st.migrationsBefore)) fail(`${label}: migrazioni ${migrations().join(', ')}`);
  const v = await version();
  if (v !== '0.3.0' && v !== '0.3.0-dev') fail(`${label}: versione ${v}, attesa 0.3.0`);
  await sameAsBefore(st, label);
  const ext = await external(st);
  if (!works(ext)) fail(`${label}: chiave API o webhook non funzionano: ${JSON.stringify(ext)}`);
};
const inventory = async () => (await must('GET', `${CM}/profiles/${ANNA}/inventory`)).items.map((i) => [i.itemId ?? i.item?.id, i.quantity]);

if (phase === 'upgraded') {
  expectNew();
  await sameAsBefore(st, 'dopo l’aggiornamento');
  const ext = await external(st);
  if (!works(ext)) fail(`un aggiornamento non deve revocare chiavi API o webhook: ${JSON.stringify(ext)}`);
  const holds = query('SELECT COUNT(*) AS n FROM restore_holds')[0].n;
  if (holds !== 0) fail(`un aggiornamento non deve sospendere nulla: ${holds} sospensioni`);
  ok('chiave API e webhook della 0.3.0 ancora validi, nessuna sospensione da ripristino');
  await must('PUT', `${A}/queues/${st.queueId}`, { name: 'Aggiornamento', blocking: true, paused: false });
  for (const id of st.snapshot.queued) if (!(await runDone(id))) fail(`esecuzione in attesa ${id} non completata`);
  ok('3 esecuzioni in attesa riprese e completate, macro compresa');
  const imp = await must('POST', `${A}/import`, { bundle: st.exportOld, mode: 'copy' });
  if (imp.actions < 1) fail(`import del file della 0.3.0: ${JSON.stringify(imp)}`);
  ok('automazioni esportate dalla 0.3.0 importate nella 0.4.0');

  const potion = await must('PUT', `${CM}/inventory-items/new`, { name: 'Pozione' });
  await must('PUT', `${CM}/items/new`, { name: 'Scrigno', cost: 40, stock: 2, fulfil: { kind: 'items', grants: [{ itemId: potion.id, quantity: 2 }] } });
  const grant = { op: 'grant', item: potion.id, quantity: 3, reason: 'prova di aggiornamento', requestId: 'aggiornamento-030-1' };
  await must('POST', `${CM}/profiles/${ANNA}/inventory/adjust`, grant);
  const again = await must('POST', `${CM}/profiles/${ANNA}/inventory/adjust`, grant);
  if (!again.duplicate) fail('richiesta ripetuta non riconosciuta');
  const script = await must('POST', `${A}/actions`, { name: 'Aggiornamento script', subActions: [n('core.script', { code: 'return { esito: 6 * 7 };' })] });
  const run = await must('POST', `${A}/actions/${script.id}/run`, {});
  if (!(await runDone(run.runId))) fail(`script non eseguito: ${JSON.stringify((await must('GET', `${A}/runs/${run.runId}`)).trace).slice(0, 500)}`);
  ok('dati 0.4.0 creati: oggetto, premio con oggetti, assegnazione ripetibile senza doppioni; script eseguito nella sandbox');
  st.item = potion.id;
  st.exportNew = await must('POST', `${A}/export`, { actionIds: [script.id], name: 'Dalla 0.4.0' });
  st.inventory = await inventory();
  st.sfbakNew = await downloadBackup();
  // Solo con SF_ROTATE=1 (prova locale): dopo il rollback i segreti restano bloccati finché non si ripristina il
  // .sfbak precedente con la recovery key (ROLLBACK.md, E3), quindi le altre prove di umbrel-update.yml non varrebbero.
  st.rotated = process.env.SF_ROTATE === '1';
  if (st.rotated && !(await must('POST', '/api/v1/security/rotate', { password, recoveryKey: st.recoveryKey })).masterKeyId) fail('rotazione della master key non riuscita');
  save();
  ok(`backup 0.4.0 scaricato${st.rotated ? '; master key ruotata dopo l’aggiornamento' : ''}`);
} else if (phase === 'restarted') {
  expectNew();
  checkIntegrity();
  if (stable(await inventory()) !== stable(st.inventory)) fail('inventario diverso dopo il riavvio');
  if (!(await must('GET', `${A}/points/verify`)).ok) fail('registro incoerente dopo il riavvio');
  if (!works(await external(st))) fail('chiave API o webhook persi al riavvio');
  ok(`${await version()} dopo il riavvio: inventario, registro, chiave API e webhook presenti`);
} else if (phase === 'rolled-back') {
  await expectOld('rollback con la copia pre-migration');
  const { state } = await must('GET', '/api/v1/security/status');
  if ((state === 'ready') === st.rotated) fail(`stato delle chiavi «${state}» dopo il rollback (master key ruotata: ${st.rotated})`);
  ok(`stato delle chiavi dopo il rollback: «${state}»${st.rotated ? ', come documentato in ROLLBACK.md, E3' : ''}`);
  const bad = await api('POST', `${A}/import`, { bundle: st.exportNew, mode: 'copy' });
  const ids = (await must('GET', `${A}/actions`)).map((x) => x.id).sort();
  if (bad.status < 400 || stable(ids) !== stable(st.snapshot.actionIds)) fail(`la 0.3.0 ha accettato un’automazione 0.4.0: HTTP ${bad.status}`);
  ok(`automazione con script (richiede 0.4.0): rifiutata dalla 0.3.0 senza scrivere nulla (HTTP ${bad.status})`);
  const up = await uploadBackup(st.sfbakNew);
  if (up.status === 200 && up.body.restorable) fail('la 0.3.0 considera ripristinabile un backup della 0.4.0');
  await api('DELETE', '/api/v1/backup/restore');
  ok('backup .sfbak della 0.4.0: non ripristinabile sulla 0.3.0');
} else if (phase === 'sfbak-restore') {
  await restore(st, 'dopo il rollback');
  await expectOld('ripristino del .sfbak sulla 0.3.0');
  if ((await must('GET', '/api/v1/security/status')).state !== 'ready') fail('segreti bloccati dopo il ripristino del .sfbak');
  ok('stato delle chiavi: «ready»');
} else if (phase === 'no-copy') {
  await restore(st, 'database nuovo');
  await expectOld('ripristino del .sfbak senza copia pre-migration');
} else {
  await restore(st, 'database nuovo, 0.4.0');
  expectNew();
  await sameAsBefore(st, '.sfbak della 0.3.0 sulla 0.4.0');
  const ext = await external(st);
  if (ext.key !== 401 || ext.hook !== 404) fail(`dopo un ripristino chiave API e webhook devono essere revocati: ${JSON.stringify(ext)}`);
  ok('protezioni dopo il ripristino: chiave API (401) e webhook (404) revocati, da rigenerare');
  if ((await must('GET', '/api/v1/recovery/restores')).restores.length !== 1) fail('il ripristino non risulta nella pagina Recupero');
  await must('PUT', `${A}/queues/${st.queueId}`, { name: 'Aggiornamento', blocking: true, paused: false });
  for (const id of st.snapshot.queued) if (!(await runDone(id))) fail(`esecuzione ordinaria ripresa dal backup ${id} non completata`);
  ok('ripristino registrato in Recupero; le 3 esecuzioni ordinarie in attesa ripartono (D-93, F4)');
}
console.log(`Fase ${phase} superata`);
