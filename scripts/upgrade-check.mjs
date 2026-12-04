// Automazioni attraverso aggiornamento e rollback: migrazioni del database, azioni, trigger, code,
// esecuzioni in attesa, globali, contatori, versioni, bozze, macro e template; dati della moderazione (M3);
// punti della 0.2.0 nel registro, Community e Soundboard (M4); Creator Tools e overlay con funzioni M5 (M5).
//
//   SF_BASE=… SF_PASSWORD=… [SF_DB=/data/streamforge.db] node upgrade-check.mjs <fase> <file-stato>
//
// Fasi (usa solo l'API e, in sola lettura, il database):
//   seed         sulla versione di partenza (0.2.0): azioni annidate con trigger, una coda in pausa con
//                3 esecuzioni in attesa, una globale persistente, un contatore. Salva una fotografia.
//   upgraded     sulla candidata appena aggiornata: migrazioni applicate, integrità del database, dati
//                della 0.2.0 identici, esecuzioni in attesa che ripartono; poi crea dati nuovi della M2
//                (versioni, bozza, macro, template, azione duplicata) e un'esportazione.
//                Poi la moderazione (M3): parte in osservazione, una regola e un livello di fiducia.
//                Poi la M4: i punti della 0.2.0 diventano righe di apertura del registro (saldi identici),
//                Community e Soundboard spenti di default; accesi dall'API (riavvio nello stesso processo),
//                badge, quest, premio, giveaway con iscrizione, correzione motivata, suono caricato.
//                Poi la M5: Creator spento di default; acceso dall'API; obiettivo con traguardo superato,
//                profilo, Now Playing; un overlay con fotogrammi chiave e nuovi widget esportato in .sf-overlay
//                (l'esportazione chiede la conferma delle perdite nella 0.2.0).
//   restarted    sulla candidata dopo un riavvio: i dati nuovi della M2, della M3, della M4 e della M5 ci sono tutti.
//   rolled-back  sulla 0.2.0 dopo il rollback con la copia pre-migration (ROLLBACK.md, punto B): i dati
//                di prima dell'aggiornamento sono identici; le aggiunte fatte dopo l'aggiornamento non ci
//                sono (atteso: la copia è precedente); le azioni esportate dalla candidata si reimportano;
//                il pacchetto .sf-overlay della M5 si importa e si installa nella 0.2.0 (senza le funzioni M5).
//
// R1 (D-59), automazioni tra 0.2.0 e 0.3.0, con la 0.2.0 vera: in seed un'azione con Timeout senza
// piattaforma esportata dalla 0.2.0; in upgraded il file si importa nella 0.3.0 e il Timeout resta su
// Twitch; azioni con moderazione YouTube, cooldown e macro; esportazione completa (versione 2) e per la
// 0.2.0 (solo azioni compatibili, conferma obbligatoria); in rolled-back la 0.2.0 rifiuta i file versione
// 2 senza scrivere nulla e importa quello per la 0.2.0 con azioni identiche.
//
// R2 (D-60), recupero con il backup .sfbak scaricato dalla 0.2.0 prima dell'aggiornamento (in seed):
//   sfbak-restore  sulla 0.2.0 dopo il rollback con la copia pre-migration: ripristino del .sfbak dalla
//                  dashboard (API), riavvio nello stesso processo, dati identici a prima dell'aggiornamento,
//                  le aggiunte fatte dopo (import della fase rolled-back) sparite, copia pre-restore presente.
//   no-copy        copia pre-migration mancante: la 0.2.0 parte su un database vuoto (stessa cartella keys/),
//                  si ripristina il .sfbak, dati identici a prima dell'aggiornamento.
//
// Usato da umbrel-update.yml (dentro umbrelOS, amd64 e arm64) e da upgrade-local.sh (processi locali).

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [phase, stateFile] = process.argv.slice(2);
const base = process.env.SF_BASE ?? 'http://127.0.0.1:3990';
const password = process.env.SF_PASSWORD;
const dbPath = process.env.SF_DB ?? '/data/streamforge.db';
if (!password || !['seed', 'upgraded', 'restarted', 'rolled-back', 'sfbak-restore', 'no-copy', 'sfbak-forward'].includes(phase) || !stateFile) {
  console.error('Uso: SF_PASSWORD=… node upgrade-check.mjs seed|upgraded|restarted|rolled-back|sfbak-restore|no-copy|sfbak-forward <file-stato>');
  process.exit(2);
}
const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => {
  console.error(`✗ ${m}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v));
const until = async (pred, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await pred()) return true;
  return false;
};

for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${base}/healthz`)).ok) break;
  } catch {
    /* in avvio */
  }
  if (i > 300) fail('server non pronto dopo 30 s');
  await sleep(100);
}
let cookie;
let csrfToken;
async function signIn() {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: process.env.SF_USERNAME ?? 'admin', password }) });
  if (res.status !== 200) return res.status;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
  csrfToken = (await res.json()).csrfToken;
  return 200;
}
{
  const code = await signIn();
  if (code !== 200) fail(`login ${code}`);
}
const api = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, 'x-csrf-token': csrfToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: r.status, body: json };
};
const must = async (method, path, body, expect = [200, 201, 202]) => {
  const r = await api(method, path, body);
  if (!expect.includes(r.status)) fail(`${method} ${path}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};
const db = () => new DatabaseSync(dbPath, { readOnly: true });
const migrations = () => {
  const d = db();
  try {
    return d.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map((r) => r.id);
  } finally {
    d.close();
  }
};
const tableExists = (name) => {
  const d = db();
  try {
    return !!d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } finally {
    d.close();
  }
};
const integrity = () => {
  const d = db();
  try {
    return d.prepare('PRAGMA integrity_check').get().integrity_check;
  } finally {
    d.close();
  }
};
// Campi di un'azione presenti già nella 0.2.0: devono restare identici in ogni fase.
const CORE = ['id', 'name', 'group', 'enabled', 'queueId', 'alwaysRun', 'random', 'concurrent', 'onError', 'maxAttempts', 'retryDelayMs', 'timeoutMs', 'subActions'];
const core = (a) => stable({ ...Object.fromEntries(CORE.map((k) => [k, a[k]])), triggers: (a.triggers ?? []).map((t) => ({ type: t.type, enabled: t.enabled, criteria: t.criteria })) });
const action = (id) => must('GET', `/api/v1/automation/actions/${id}`);
const runsOf = async (id) => must('GET', `/api/v1/automation/runs?actionId=${id}&limit=100`);
const globalValue = async (name) => (await must('GET', '/api/v1/automation/globals')).persisted.find((g) => g.name === name)?.value;
const counterValue = async (name) => (await must('GET', '/api/v1/automation/counters')).find((c) => c.name === name)?.value;
const queueOf = async (id) => (await must('GET', '/api/v1/automation/queues')).find((q) => q.id === id);

let k = 0;
const n = (type, params, extra = {}) => ({ id: `u${++k}`, type, enabled: true, params, ...extra });

if (phase === 'seed') {
  const q = await must('PUT', '/api/v1/automation/queues/new', { name: 'Aggiornamento', blocking: true, paused: true });
  const a = await must('POST', '/api/v1/automation/actions', {
    name: 'Aggiornamento A',
    queueId: q.id,
    onError: 'continue',
    subActions: [
      n('core.set_argument', { name: 'saluto', value: 'Ciao %user%' }),
      n('logic.if', { left: '%user%', op: 'not_empty', right: '' }, { children: [n('core.set_argument', { name: 'ramo', value: 'allora' })], elseChildren: [n('core.set_argument', { name: 'ramo', value: 'altrimenti' })] }),
      n('logic.repeat', { count: '3' }, { children: [n('core.set_argument', { name: 'giro', value: '%loopIndex%' })] }),
      n('core.global_set', { name: 'agg_g', value: 'dopo-esecuzione', persisted: true, operation: 'set' }),
    ],
    triggers: [{ type: 'event.follow', enabled: true, criteria: {} }],
  });
  const b = await must('POST', '/api/v1/automation/actions', { name: 'Aggiornamento B', queueId: 'default', subActions: [n('core.run_action', { actionId: a.id, wait: true })], triggers: [] });
  await must('PUT', '/api/v1/automation/globals/agg_g', { value: 'v1', persisted: true });
  await must('PUT', '/api/v1/automation/counters/agg_c', { value: 7 });
  // Punti interni della 0.2.0 (M4 li porta nel registro).
  await must('POST', '/api/v1/automation/points', { user: 'twitch:agg_anna', delta: 150 });
  await must('POST', '/api/v1/automation/points', { user: 'twitch:agg_bob', delta: 40 });
  // R1: moderazione della 0.2.0 senza piattaforma (lì va sempre a Twitch), esportata dalla 0.2.0.
  const r1 = await must('POST', '/api/v1/automation/actions', { name: 'R1 moderazione 0.2.0', queueId: 'default', subActions: [n('chat.send', { platform: 'source', message: 'Calma, %user%' }), n('chat.timeout', { user: '%userLogin%', seconds: '30', reason: 'R1' })], triggers: [{ type: 'event.chat_message', enabled: true, criteria: { platform: '*' } }] });
  const v020File = await must('POST', '/api/v1/automation/export', { actionIds: [r1.id], name: 'Dalla 0.2.0' });
  if (v020File.version !== 1 || v020File.actions.length !== 1) fail('esportazione della 0.2.0 inattesa');
  for (let i = 0; i < 3; i++) await must('POST', `/api/v1/automation/actions/${a.id}/run`, { args: { user: `Prima${i}` } });
  const queued = (await runsOf(a.id)).filter((r) => r.status === 'queued').map((r) => r.id);
  if (queued.length !== 3) fail(`attese 3 esecuzioni in coda, trovate ${queued.length}`);
  // R2: backup .sfbak della 0.2.0 prima dell'aggiornamento (cifrato con la master key; nessuna chiave in chiaro).
  // Dalla 0.3.0 il backup chiede la password (SR-10); la 0.2.0 ignora il corpo: vale per entrambe.
  const bk = await fetch(`${base}/api/v1/backup`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  if (bk.status !== 200) fail(`backup .sfbak: HTTP ${bk.status}`);
  const sfbak = Buffer.from(await bk.arrayBuffer());
  if (!sfbak.subarray(0, 5).equals(Buffer.from('SFBAK'))) fail('backup .sfbak: formato inatteso');
  const state = {
    sfbak: sfbak.toString('base64'),
    queueId: q.id,
    a: a.id,
    b: b.id,
    snapshot: { [a.id]: core(await action(a.id)), [b.id]: core(await action(b.id)) },
    actionIds: (await must('GET', '/api/v1/automation/actions')).map((x) => x.id).sort(),
    queued,
    r1: { v020File, v020Action: r1.id },
    points: (await must('GET', '/api/v1/automation/points?limit=100')).map((p) => [p.user.toLowerCase(), p.points]).sort(),
    migrationsBefore: migrations(),
  };
  writeFileSync(stateFile, JSON.stringify(state));
  ok(`0.2.0: 2 azioni con trigger e rami annidati, coda in pausa con 3 esecuzioni in attesa, globale e contatore (${state.migrationsBefore.length} migrazioni); backup .sfbak scaricato (${sfbak.length} byte)`);
  process.exit(0);
}

const st = JSON.parse(readFileSync(stateFile, 'utf8'));
const save = () => writeFileSync(stateFile, JSON.stringify(st));
/** R2: ripristino del .sfbak della seed dalla dashboard (API), poi dati identici a prima dell'aggiornamento. */
async function restoreSfbak(label) {
  const up = await fetch(`${base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/octet-stream' }, body: Buffer.from(st.sfbak, 'base64') });
  const info = await up.json();
  if (up.status !== 200 || !info.restorable || !info.sameInstallation || info.needsRecoveryKey) fail(`${label}: backup caricato ma non ripristinabile: HTTP ${up.status} ${JSON.stringify(info).slice(0, 300)}`);
  ok(`${label}: .sfbak letto dalla 0.2.0 (stessa installazione, ripristinabile senza recovery key)`);
  const ap = await api('POST', '/api/v1/backup/restore/apply', { password });
  if (ap.status !== 200 || !ap.body?.restartRequired) fail(`${label}: applicazione del ripristino: HTTP ${ap.status}`);
  // Riavvio nello stesso processo; le sessioni precedenti non valgono più.
  await sleep(1500);
  if (!(await until(async () => {
    try {
      return (await signIn()) === 200;
    } catch {
      return false;
    }
  }, 60_000))) fail(`${label}: il server non torna disponibile dopo il ripristino`);
  const backups = readdirSync(join(dirname(dbPath), 'backups'));
  if (!backups.some((f) => f.startsWith('pre-restore-'))) fail(`${label}: nessuna copia pre-restore`);
  if (stable(migrations()) !== stable(st.migrationsBefore)) fail(`${label}: migrazioni dopo il ripristino: ${migrations().join(', ')}`);
  if (integrity() !== 'ok') fail(`${label}: integrity_check fallito`);
  await sameAsBefore(label);
  const ids = (await must('GET', '/api/v1/automation/actions')).map((x) => x.id).sort();
  if (stable(ids) !== stable(st.actionIds)) fail(`${label}: elenco delle azioni diverso da prima dell'aggiornamento (${ids.length} invece di ${st.actionIds.length})`);
  if ((await globalValue('agg_g')) !== 'v1' || (await counterValue('agg_c')) !== 7) fail(`${label}: globale o contatore diversi`);
  if (!(await queueOf(st.queueId))?.paused || (await runsOf(st.a)).filter((r) => r.status === 'queued').length !== 3) fail(`${label}: coda o esecuzioni in attesa diverse`);
  const points = (await must('GET', '/api/v1/automation/points?limit=100')).map((p) => [p.user.toLowerCase(), p.points]).sort();
  if (stable(points) !== stable(st.points)) fail(`${label}: punti diversi`);
  const diag = await must('GET', '/api/v1/system/diagnostics');
  // Versione di partenza (SF_OLD_VERSION, predefinita 0.2.0): immagine «x.y.z», build locale «x.y.z-dev».
  const oldVersion = process.env.SF_OLD_VERSION ?? '0.2.0';
  if (diag.version !== oldVersion && diag.version !== `${oldVersion}-dev`) fail(`${label}: versione ${diag.version}, attesa ${oldVersion}`);
  if (!(await fetch(`${base}/healthz`)).ok) fail(`${label}: /healthz`);
  ok(`${label}: dati identici a prima dell'aggiornamento (azioni, trigger, coda e 3 esecuzioni in attesa, globale, contatore, punti, migrazioni), integrità ok, versione ${diag.version}, copia pre-restore presente`);
}

async function sameAsBefore(label) {
  for (const id of [st.a, st.b]) if (core(await action(id)) !== st.snapshot[id]) fail(`${label}: azione ${id} diversa da prima dell'aggiornamento`);
  ok(`${label}: azioni, sub-action annidate e trigger identici a prima dell'aggiornamento`);
}

if (phase === 'upgraded') {
  const m = migrations();
  for (const id of st.migrationsBefore) if (!m.includes(id)) fail(`migrazione ${id} sparita`);
  for (const id of ['automation/0003_priority_trace', 'automation/0004_versions_drafts_templates']) if (!m.includes(id)) fail(`migrazione ${id} non applicata`);
  ok(`migrazioni: ${m.length - st.migrationsBefore.length} nuove applicate (${m.filter((x) => !st.migrationsBefore.includes(x)).join(', ')}), nessuna persa`);
  if (integrity() !== 'ok') fail('integrity_check del database fallito');
  ok('integrità del database: ok');
  await sameAsBefore('dopo l’aggiornamento');
  if ((await action(st.a)).priority !== 50) fail('priorità predefinita non applicata alle azioni esistenti');
  ok('azioni della 0.2.0: priorità predefinita 50');
  const actionIds = (await must('GET', '/api/v1/automation/actions')).map((x) => x.id).sort();
  if (stable(actionIds) !== stable(st.actionIds)) fail('elenco delle azioni cambiato');
  if ((await globalValue('agg_g')) !== 'v1' || (await counterValue('agg_c')) !== 7) fail('globale o contatore cambiati');
  ok('globale e contatore invariati');
  if (!(await queueOf(st.queueId))?.paused) fail('la coda non è più in pausa');
  const still = (await runsOf(st.a)).filter((r) => r.status === 'queued').map((r) => r.id).sort();
  if (stable(still) !== stable([...st.queued].sort())) fail(`esecuzioni in attesa cambiate: ${still.length}`);
  ok('3 esecuzioni ancora in attesa nella coda in pausa');
  await must('PUT', `/api/v1/automation/queues/${st.queueId}`, { name: 'Aggiornamento', blocking: true, paused: false });
  if (!(await until(async () => (await runsOf(st.a)).filter((r) => r.status === 'done').length === 3))) fail('le esecuzioni in attesa non sono ripartite');
  for (const r of await runsOf(st.a)) {
    const full = await must('GET', `/api/v1/automation/runs/${r.id}`);
    if (full.status !== 'done' || full.priority !== 50 || !Array.isArray(full.trace) || !full.trace.length) fail(`esecuzione ${r.id}: ${full.status}, priorità ${full.priority}, traccia ${full.trace?.length}`);
  }
  if ((await globalValue('agg_g')) !== 'dopo-esecuzione') fail('le esecuzioni riprese non hanno aggiornato la globale');
  ok('esecuzioni in attesa riprese dopo l’aggiornamento: completate, con priorità e traccia');

  // Dati nuovi della M2.
  const a = await action(st.a);
  await must('PUT', `/api/v1/automation/actions/${st.a}`, { ...a, name: 'Aggiornamento A v2', priority: 80 });
  await must('PUT', `/api/v1/automation/actions/${st.a}`, { ...(await action(st.a)), layout: { start: { x: 0, y: 0 } } });
  const versions = await must('GET', `/api/v1/automation/actions/${st.a}/versions`);
  if (versions.length !== 3) fail(`versioni attese 3 (precedente + 2 salvataggi), trovate ${versions.length}`);
  const v1 = await must('GET', `/api/v1/automation/actions/${st.a}/versions/1`);
  if (core({ ...v1.def, triggers: v1.triggers }) !== st.snapshot[st.a]) fail('la prima versione non è lo stato della 0.2.0');
  ok('versioni: la prima conserva l’azione della 0.2.0, poi 2 salvataggi');
  const draftDef = { ...(await action(st.a)), name: 'Bozza non salvata' };
  await must('PUT', `/api/v1/automation/drafts/${st.a}`, { def: draftDef });
  const macro = await must('POST', '/api/v1/automation/actions', { name: 'Aggiornamento macro', kind: 'macro', inputs: [{ name: 'x', required: true }], outputs: ['y'], subActions: [n('core.set_argument', { name: 'y', value: '%x%-ok' })] });
  const c = await must('POST', '/api/v1/automation/actions', { name: 'Aggiornamento C', subActions: [n('core.call_macro', { macroId: macro.id, inputs: '{"x":"m2"}', prefix: '' })] });
  const run = await must('POST', `/api/v1/automation/actions/${c.id}/run`, {});
  if (!(await until(async () => (await must('GET', `/api/v1/automation/runs/${run.runId}`)).status === 'done'))) fail('macro non eseguita');
  const tpl = await must('POST', '/api/v1/automation/templates', { name: 'Aggiornamento template', actionIds: [c.id] });
  const dup = await must('POST', `/api/v1/automation/actions/${st.b}/duplicate`);
  st.m2 = { macro: macro.id, c: c.id, template: tpl.id, dup: dup.id, draftName: draftDef.name, versions: versions.length };
  // Esportazioni complete per il rollback: l'azione con priorità 80 e quella con la macro (tipo nuovo).
  // Con R1 sono versione 2: la 0.2.0 deve rifiutarle per intero.
  st.exportPlain = await must('POST', '/api/v1/automation/export', { actionIds: [st.a], name: 'Lavoro dopo l’aggiornamento' });
  st.exportMacro = await must('POST', '/api/v1/automation/export', { actionIds: [c.id], name: 'Macro dopo l’aggiornamento' });
  if (st.exportPlain.version !== 2 || st.exportMacro.version !== 2) fail(`esportazioni complete: versione ${st.exportPlain.version} e ${st.exportMacro.version}, attesa 2`);
  if (!st.exportMacro.actions.some((x) => x.id === macro.id)) fail('esportazione parziale senza la macro chiamata');
  save();
  ok('dati M2 creati: 3 versioni, bozza, macro con azione che la chiama, template utente, duplicato; esportazioni complete versione 2 (con la macro chiamata)');

  // R1: file della 0.2.0 importato nella 0.3.0. Il Timeout senza piattaforma resta su Twitch.
  const r1imp = await must('POST', '/api/v1/automation/import', { bundle: st.r1.v020File, mode: 'copy' });
  if (r1imp.actions !== 1 || r1imp.pinnedToTwitch !== 1) fail(`import del file della 0.2.0: ${JSON.stringify(r1imp)}`);
  const r1copy = (await must('GET', '/api/v1/automation/actions')).find((x) => x.name === 'R1 moderazione 0.2.0' && x.id !== st.r1.v020Action);
  const r1full = await action(r1copy.id);
  const src = st.r1.v020File.actions[0];
  const plainNodes = (nodes) => nodes.map((x) => ({ type: x.type, enabled: x.enabled, params: x.params }));
  const expected = plainNodes(src.subActions).map((x) => (x.type === 'chat.timeout' ? { ...x, params: { ...x.params, platform: 'twitch' } } : x));
  if (stable(plainNodes(r1full.subActions)) !== stable(expected)) fail(`file della 0.2.0: sub-action ${JSON.stringify(r1full.subActions)}`);
  if (r1full.triggers?.[0]?.type !== 'event.chat_message') fail('file della 0.2.0: trigger perso');
  ok('file esportato dalla 0.2.0 importato nella 0.3.0: azione identica, Timeout fissato su Twitch come nella 0.2.0 (non sulla piattaforma dell’evento)');

  // R1: azioni da esportare per la 0.2.0, compatibili e no.
  const ok1 = await must('POST', '/api/v1/automation/actions', { name: 'R1 compatibile', queueId: 'default', subActions: [n('core.set_argument', { name: 'x', value: '1' }), n('chat.ban', { platform: 'twitch', user: '%userLogin%', reason: 'R1' })], triggers: [{ type: 'event.follow', enabled: true, criteria: {} }] });
  const yt = await must('POST', '/api/v1/automation/actions', { name: 'R1 ban YouTube', queueId: 'default', subActions: [n('chat.ban', { platform: 'youtube', user: '%userLogin%' })] });
  const cool = await must('POST', '/api/v1/automation/actions', { name: 'R1 cooldown', queueId: 'default', cooldownSec: 30, subActions: [n('core.set_argument', { name: 'x', value: '1' })] });
  const sel = [ok1.id, yt.id, cool.id, c.id];
  const chk = await must('POST', '/api/v1/automation/export/check', { actionIds: sel });
  const codes = (id) => chk.entries.find((e) => e.id === id)?.issues.map((i) => i.code).join(',');
  if (chk.compatible || codes(yt.id) !== 'moderation_platform' || codes(cool.id) !== 'cooldown' || !codes(c.id)?.includes('subaction_type') || codes(ok1.id) !== undefined) fail(`controllo dell’esportazione: ${JSON.stringify(chk.entries.map((e) => [e.name, e.issues.map((i) => i.code)]))}`);
  const r1blocked = await api('POST', '/api/v1/automation/export', { actionIds: sel, target: '0.2.0' });
  if (r1blocked.status !== 409 || r1blocked.body?.error !== 'compat_losses') fail(`esportazione per la 0.2.0 senza conferma: HTTP ${r1blocked.status}`);
  st.exportCompat = await must('POST', '/api/v1/automation/export', { actionIds: sel, target: '0.2.0', acknowledgeLosses: true });
  if (st.exportCompat.version !== 1 || stable(st.exportCompat.actions.map((x) => x.name)) !== stable(['R1 compatibile'])) fail(`esportazione per la 0.2.0: ${JSON.stringify(st.exportCompat.actions.map((x) => x.name))}`);
  st.r1.compatCore = stable({ name: 'R1 compatibile', subActions: plainNodes((await action(ok1.id)).subActions), triggers: (await action(ok1.id)).triggers.map((t) => ({ type: t.type, criteria: t.criteria })) });
  const full = await must('POST', '/api/v1/automation/export', { actionIds: sel });
  if (full.version !== 2 || full.requires !== '0.3.0' || full.actions.length < sel.length) fail(`esportazione completa: versione ${full.version}, ${full.actions.length} azioni`);
  st.exportFull = full;
  save();
  ok('R1: moderazione YouTube, cooldown e macro elencati; per la 0.2.0 serve la conferma (409), poi solo l’azione compatibile; completa = versione 2 con requires 0.3.0');

  // Moderazione (M3): migrazione additiva, osservazione di default, regola e livello di fiducia.
  if (!m.includes('moderation/0001_init')) fail('migrazione moderation/0001_init non applicata');
  const mod = await must('GET', '/api/v1/moderation');
  if (mod.settings.mode !== 'observe' || mod.rules.length !== 0) fail(`moderazione dopo l'aggiornamento: modalità ${mod.settings.mode}, ${mod.rules.length} regole`);
  ok('moderazione: in osservazione, nessuna regola (nessuna azione reale dopo l’aggiornamento)');
  const rule = await must('POST', '/api/v1/moderation/rules', { name: 'Aggiornamento parole', filter: 'words', params: { terms: ['parolaccia'] }, steps: [{ kind: 'delete' }, { kind: 'timeout', seconds: 60 }] });
  if (rule.mode !== 'observe') fail('una regola nuova deve partire in osservazione');
  await must('PUT', '/api/v1/moderation/users/twitch/aggiornamento_troll', { trust: 'blocked', note: 'prova di aggiornamento' });
  const test = await must('POST', '/api/v1/moderation/test', { message: 'p4r0laccia', login: 'qualcuno' });
  if (test.decision?.ruleId !== rule.id || test.decision.mode !== 'observe') fail('la prova della regola non dà il risultato atteso');
  st.m3 = { rule: rule.id };
  save();
  ok('dati M3 creati: regola in osservazione, utente bloccato; la prova della regola risponde');

  // M4: registro dei punti, Community e Soundboard.
  for (const id of ['automation/0005_points_ledger', 'community/0001_init', 'soundboard/0001_init']) if (!m.includes(id)) fail(`migrazione ${id} non applicata`);
  const points = (await must('GET', '/api/v1/automation/points?limit=100')).map((p) => [p.user.toLowerCase(), p.points]).sort();
  if (stable(points) !== stable(st.points)) fail(`saldi della 0.2.0 cambiati: ${JSON.stringify(points)}`);
  const verify = await must('GET', '/api/v1/automation/points/verify');
  const opening = await must('GET', '/api/v1/automation/points/ledger?kind=opening&limit=500');
  if (!verify.ok || opening.length !== st.points.filter(([, v]) => v !== 0).length) fail(`registro: verifica ${verify.ok}, ${opening.length} righe di apertura`);
  ok(`punti della 0.2.0: saldi identici, ${opening.length} righe di apertura nel registro, SUM = saldo`);
  if ((await api('GET', '/api/v1/community')).status !== 404 || (await api('GET', '/api/v1/soundboard')).status !== 404) fail('Community o Soundboard attivi dopo l’aggiornamento (devono essere spenti)');
  ok('Community e Soundboard spenti dopo l’aggiornamento (nessun cambiamento finché il proprietario non li accende)');
  for (const id of ['community', 'soundboard']) {
    await must('PUT', `/api/v1/system/modules/${id}`, { enabled: true });
    if (!(await until(async () => {
      try {
        return (await api('GET', `/api/v1/${id}`)).status === 200;
      } catch {
        return false;
      }
    }, 30_000))) fail(`modulo ${id} non attivo dopo il riavvio nello stesso processo`);
  }
  ok('Community e Soundboard accesi dall’API (riavvio nello stesso processo)');
  const badge = await must('PUT', '/api/v1/community/badges/new', { name: 'Aggiornamento', icon: '🏅', metric: 'messages', threshold: 10 });
  const quest = await must('PUT', '/api/v1/community/quests/new', { name: 'Aggiornamento', metric: 'messages', goal: 3, rewardPoints: 20, period: 'weekly' });
  const item = await must('PUT', '/api/v1/community/items/new', { name: 'Aggiornamento premio', cost: 25, stock: 5 });
  const gw = await must('POST', '/api/v1/community/giveaways', { title: 'Aggiornamento', cost: 10 });
  await must('POST', `/api/v1/community/giveaways/${gw.id}/enter`, { user: 'twitch:agg_anna' });
  const adj = await must('POST', '/api/v1/community/profiles/twitch:agg_bob/adjust', { currency: 'points', delta: 5, reason: 'prova di aggiornamento' });
  if (adj.balance !== 45) fail(`correzione: saldo ${adj.balance}`);
  const wav = (() => {
    const data = 8000;
    const b = Buffer.alloc(44 + data);
    b.write('RIFF', 0, 'latin1');
    b.writeUInt32LE(36 + data, 4);
    b.write('WAVEfmt ', 8, 'latin1');
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(8000, 24);
    b.writeUInt32LE(16000, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write('data', 36, 'latin1');
    b.writeUInt32LE(data, 40);
    return b;
  })();
  const up = await fetch(`${base}/api/v1/soundboard/upload?name=Aggiornamento&pack=Aggiornamento`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/octet-stream' }, body: wav });
  const upBody = await up.json();
  if (up.status !== 201 || upBody.durationMs !== 500) fail(`caricamento del suono: ${up.status} ${JSON.stringify(upBody).slice(0, 200)}`);
  st.m4 = { badge: badge.id, quest: quest.id, item: item.id, giveaway: gw.id, sound: upBody.sound.soundId };
  save();
  ok('dati M4 creati: badge, quest, premio, giveaway con iscrizione a pagamento, correzione motivata, suono caricato (0,5 s)');

  // M5: Creator Tools e formato degli overlay.
  if (!migrations().includes('creator/0001_init')) fail('migrazione creator/0001_init non applicata');
  if ((await api('GET', '/api/v1/creator')).status !== 404) fail('Creator attivo dopo l’aggiornamento (deve essere spento)');
  ok('Creator spento dopo l’aggiornamento; tabelle presenti');
  await must('PUT', '/api/v1/system/modules/creator', { enabled: true });
  if (!(await until(async () => {
    try {
      return (await api('GET', '/api/v1/creator')).status === 200;
    } catch {
      return false;
    }
  }, 30_000))) fail('modulo creator non attivo dopo il riavvio nello stesso processo');
  const goal = await must('PUT', '/api/v1/creator/goals/new', { name: 'Aggiornamento', metric: 'custom', target: 10, milestones: [5] });
  const adjusted = await must('POST', `/api/v1/creator/goals/${goal.id}/adjust`, { delta: 6 });
  if (adjusted.value !== 6 || stable(adjusted.milestonesHit) !== stable([5])) fail(`obiettivo dopo la correzione: ${JSON.stringify(adjusted)}`);
  await must('PUT', '/api/v1/creator/profile', { displayName: 'Aggiornamento', links: [{ platform: 'twitch', label: 'Twitch', url: 'https://twitch.tv/aggiornamento' }] });
  await must('PUT', '/api/v1/creator/now-playing', { title: 'Brano di prova', artist: 'Aggiornamento', durationSec: 120 });
  const ovl = await must('POST', '/api/v1/studio/overlays', { name: 'Aggiornamento M5', mode: 'studio', templateId: 'kinetic-brb' });
  const info = await must('GET', `/api/v1/studio/overlays/${ovl.id}`);
  const doc = info.doc;
  doc.layers.push({ ...doc.layers[1], id: 'aggts', name: 'Supporter', kind: 'widget', widget: { type: 'top-supporters', period: 'week', max: 5 }, keyframes: undefined, keyframesLoop: undefined });
  await must('PUT', `/api/v1/studio/overlays/${ovl.id}/doc`, { doc, revision: info.revision });
  const meta = { overlayIds: [ovl.id], name: 'Aggiornamento M5', author: 'CI', license: 'CC0-1.0', version: '1.0.0' };
  const blocked = await api('POST', '/api/v1/studio/export', meta);
  if (blocked.status !== 409 || !(blocked.body?.losses ?? []).some((l) => l.feature === 'keyframes')) fail(`esportazione senza conferma: HTTP ${blocked.status}`);
  const exp = await fetch(`${base}/api/v1/studio/export`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' }, body: JSON.stringify({ ...meta, acknowledgeLosses: true }) });
  if (exp.status !== 200) fail(`esportazione con conferma: HTTP ${exp.status}`);
  st.m5 = { goal: goal.id, overlay: ovl.id, layers: doc.layers.length, sfOverlay: Buffer.from(await exp.arrayBuffer()).toString('base64') };
  save();
  ok('dati M5 creati: obiettivo con traguardo superato, profilo, Now Playing; overlay con fotogrammi chiave e widget Top supporter esportato (perdite nella 0.2.0 dichiarate e confermate)');
} else if (phase === 'restarted') {
  if (integrity() !== 'ok') fail('integrity_check del database fallito');
  const a = await action(st.a);
  if (a.name !== 'Aggiornamento A v2' || a.priority !== 80) fail('modifiche dopo l’aggiornamento perse');
  if ((await must('GET', `/api/v1/automation/actions/${st.a}/versions`)).length !== st.m2.versions) fail('versioni perse al riavvio');
  const draft = await must('GET', `/api/v1/automation/drafts/${st.a}`);
  if (draft?.def?.name !== st.m2.draftName) fail('bozza persa al riavvio');
  if ((await action(st.m2.macro)).kind !== 'macro' || !(await action(st.m2.dup)).id) fail('macro o duplicato persi');
  if (!(await must('GET', '/api/v1/automation/templates')).user.some((t) => t.id === st.m2.template)) fail('template utente perso');
  const run = await must('POST', `/api/v1/automation/actions/${st.m2.c}/run`, {});
  if (!(await until(async () => (await must('GET', `/api/v1/automation/runs/${run.runId}`)).status === 'done'))) fail('macro non eseguita dopo il riavvio');
  ok('dopo il riavvio: azione modificata, 3 versioni, bozza, macro, template e duplicato presenti; la macro si esegue');
  const mod = await must('GET', '/api/v1/moderation');
  if (!mod.rules.some((r) => r.id === st.m3.rule) || mod.settings.mode !== 'observe') fail('regola di moderazione persa o modalità cambiata al riavvio');
  if (!(await must('GET', '/api/v1/moderation/users')).some((u) => u.login === 'aggiornamento_troll' && u.trust === 'blocked')) fail('livello di fiducia perso al riavvio');
  ok('dopo il riavvio: regola di moderazione, modalità osservazione e utente bloccato presenti');
  const ov = await must('GET', '/api/v1/community');
  if (!ov.badges.some((b) => b.id === st.m4.badge) || !ov.quests.some((q) => q.id === st.m4.quest) || !ov.items.some((i) => i.id === st.m4.item)) fail('badge, quest o premio persi al riavvio');
  const gw = (await must('GET', '/api/v1/community/giveaways')).find((g) => g.id === st.m4.giveaway);
  if (gw?.entries !== 1 || gw.status !== 'open') fail(`giveaway dopo il riavvio: ${JSON.stringify(gw)}`);
  const pts = Object.fromEntries((await must('GET', '/api/v1/automation/points?limit=100')).map((p) => [p.user.toLowerCase(), p.points]));
  if (pts['twitch:agg_anna'] !== 140 || pts['twitch:agg_bob'] !== 45) fail(`saldi dopo il riavvio: ${JSON.stringify(pts)}`);
  if (!(await must('GET', '/api/v1/automation/points/verify')).ok) fail('registro incoerente dopo il riavvio');
  const sb = await must('GET', '/api/v1/soundboard');
  if (!sb.sounds.some((x) => x.soundId === st.m4.sound && x.durationMs === 500)) fail('suono caricato perso al riavvio');
  ok('dopo il riavvio: moduli M4 accesi, badge, quest, premio, giveaway con iscrizione, saldi e registro coerenti, suono caricato');
  const cr = await must('GET', '/api/v1/creator');
  const g = cr.goals.find((x) => x.id === st.m5.goal);
  if (!g || g.value !== 6 || stable(g.milestonesHit) !== stable([5]) || g.epoch !== 0) fail(`obiettivo dopo il riavvio: ${JSON.stringify(g)}`);
  if (cr.profile.displayName !== 'Aggiornamento' || cr.nowPlaying?.title !== 'Brano di prova') fail('profilo o Now Playing persi al riavvio');
  const od = (await must('GET', `/api/v1/studio/overlays/${st.m5.overlay}`)).doc;
  if (!od.layers.some((l) => l.keyframes?.length) || !od.layers.some((l) => l.widget?.type === 'top-supporters')) fail('fotogrammi chiave o widget M5 persi al riavvio');
  ok('dopo il riavvio: Creator acceso, obiettivo (valore, traguardo, epoca), profilo, Now Playing e overlay con funzioni M5 presenti');
} else if (phase === 'sfbak-restore') {
  // R2.1: dopo il rollback con la copia pre-migration, ripristino del .sfbak fatto prima dell'aggiornamento.
  const before = (await must('GET', '/api/v1/automation/actions')).length;
  if (before <= st.actionIds.length) fail('attese le azioni importate nella fase rolled-back');
  await restoreSfbak('ripristino .sfbak dopo il rollback');
  ok(`atteso: le ${before - st.actionIds.length} azioni importate dopo il rollback non ci sono più (il backup è precedente)`);
} else if (phase === 'sfbak-forward') {
  // SR-10: il .sfbak scaricato dalla versione di partenza si ripristina sulla candidata (database vuoto,
  // stessa cartella keys/). Il download dalla candidata chiede la password; il formato non cambia.
  const fresh = (await must('GET', '/api/v1/automation/actions')).map((x) => x.id);
  if (st.actionIds.some((id) => fresh.includes(id))) fail('il database non è vuoto: la prova richiede un database nuovo');
  const noPw = await fetch(`${base}/api/v1/backup`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken } });
  const wrong = await fetch(`${base}/api/v1/backup`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'non-è-la-password' }) });
  if (noPw.status !== 400 || wrong.status !== 403 || noPw.headers.get('content-disposition') || wrong.headers.get('content-disposition')) fail(`candidata: download del backup senza password ${noPw.status}, con password sbagliata ${wrong.status}`);
  ok('candidata: download del backup rifiutato senza password (400) e con password sbagliata (403), nessun file');
  const up = await fetch(`${base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/octet-stream' }, body: Buffer.from(st.sfbak, 'base64') });
  const info = await up.json();
  if (up.status !== 200 || !info.restorable || !info.sameInstallation || info.needsRecoveryKey) fail(`candidata: .sfbak della versione di partenza non ripristinabile: HTTP ${up.status} ${JSON.stringify(info).slice(0, 300)}`);
  ok('candidata: .sfbak della versione di partenza letto (stessa installazione, senza recovery key)');
  const ap = await api('POST', '/api/v1/backup/restore/apply', { password });
  if (ap.status !== 200 || !ap.body?.restartRequired) fail(`candidata: applicazione del ripristino: HTTP ${ap.status}`);
  await sleep(1500);
  if (!(await until(async () => {
    try {
      return (await signIn()) === 200;
    } catch {
      return false;
    }
  }, 60_000))) fail('candidata: il server non torna disponibile dopo il ripristino');
  const m = migrations();
  for (const id of st.migrationsBefore) if (!m.includes(id)) fail(`candidata: migrazione ${id} sparita dopo il ripristino`);
  if (m.length <= st.migrationsBefore.length) fail('candidata: migrazioni nuove non applicate al backup ripristinato');
  if (integrity() !== 'ok') fail('candidata: integrity_check fallito dopo il ripristino');
  await sameAsBefore('candidata, .sfbak della versione di partenza');
  const ids = (await must('GET', '/api/v1/automation/actions')).map((x) => x.id).sort();
  if (stable(ids) !== stable(st.actionIds)) fail(`candidata: elenco delle azioni diverso (${ids.length} invece di ${st.actionIds.length})`);
  if ((await globalValue('agg_g')) !== 'v1' || (await counterValue('agg_c')) !== 7) fail('candidata: globale o contatore diversi');
  if (!(await queueOf(st.queueId))?.paused || (await runsOf(st.a)).filter((r) => r.status === 'queued').length !== 3) fail('candidata: coda o esecuzioni in attesa diverse');
  const points = (await must('GET', '/api/v1/automation/points?limit=100')).map((p) => [p.user.toLowerCase(), p.points]).sort();
  if (stable(points) !== stable(st.points)) fail('candidata: punti diversi');
  const diag = await must('GET', '/api/v1/system/diagnostics');
  const oldVersion = process.env.SF_OLD_VERSION ?? '0.2.0';
  if (diag.version === oldVersion || diag.version === `${oldVersion}-dev`) fail(`candidata: versione ${diag.version} (attesa la candidata)`);
  ok(`candidata ${diag.version}: .sfbak della ${oldVersion} ripristinato e migrato (${m.length - st.migrationsBefore.length} migrazioni nuove), dati identici, integrità ok`);
  const bk = await fetch(`${base}/api/v1/backup`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  if (bk.status !== 200 || !Buffer.from(await bk.arrayBuffer()).subarray(0, 5).equals(Buffer.from('SFBAK'))) fail(`candidata: backup con la password giusta: HTTP ${bk.status}`);
  ok('candidata: backup scaricato con la password giusta (formato SFBAK)');
} else if (phase === 'no-copy') {
  // R2.3: senza copia pre-migration. La 0.2.0 parte su un database vuoto (stessa cartella keys/).
  const fresh = (await must('GET', '/api/v1/automation/actions')).map((x) => x.id);
  if (st.actionIds.some((id) => fresh.includes(id))) fail('il database non è vuoto: la prova richiede un database nuovo');
  ok(`0.2.0 avviata su un database nuovo (copia pre-migration non usata), ${migrations().length} migrazioni della 0.2.0`);
  await restoreSfbak('senza copia pre-migration, ripristino .sfbak');
} else {
  // Rollback alla 0.2.0 con la copia pre-migration.
  const m = migrations();
  if (stable(m) !== stable(st.migrationsBefore)) fail(`migrazioni dopo il rollback: ${m.join(', ')}`);
  ok('database della 0.2.0: stesse migrazioni di prima dell’aggiornamento');
  if (integrity() !== 'ok') fail('integrity_check del database fallito');
  await sameAsBefore('dopo il rollback');
  if ((await globalValue('agg_g')) !== 'v1' || (await counterValue('agg_c')) !== 7) fail('globale o contatore diversi da prima dell’aggiornamento');
  if (!(await queueOf(st.queueId))?.paused || (await runsOf(st.a)).filter((r) => r.status === 'queued').length !== 3) fail('coda o esecuzioni in attesa diverse da prima dell’aggiornamento');
  ok('globale, contatore, coda in pausa e 3 esecuzioni in attesa come prima dell’aggiornamento');
  const ids = (await must('GET', '/api/v1/automation/actions')).map((x) => x.id).sort();
  if (stable(ids) !== stable(st.actionIds)) fail('elenco delle azioni diverso da prima dell’aggiornamento');
  ok('atteso: le aggiunte fatte dopo l’aggiornamento (versioni, bozza, macro, template) non sono nella copia pre-migration');
  if (tableExists('mod_rules') || tableExists('mod_log')) fail('tabelle della moderazione presenti nel database della 0.2.0');
  if ((await api('GET', '/api/v1/moderation')).status !== 404) fail('la 0.2.0 risponde su /api/v1/moderation');
  ok('atteso: regole, livelli di fiducia e registro della moderazione non sono nella copia pre-migration (la 0.2.0 non li conosce)');
  if (tableExists('points_ledger') || tableExists('community_profiles') || tableExists('soundboard_sounds')) fail('tabelle della M4 presenti nel database della 0.2.0');
  const points = (await must('GET', '/api/v1/automation/points?limit=100')).map((p) => [p.user.toLowerCase(), p.points]).sort();
  if (stable(points) !== stable(st.points)) fail(`punti dopo il rollback: ${JSON.stringify(points)}`);
  ok('punti come prima dell’aggiornamento; atteso: registro, Community e Soundboard (e le variazioni successive) non sono nella copia pre-migration');
  if (tableExists('creator_goals') || (await api('GET', '/api/v1/creator')).status !== 404) fail('dati o rotte del Creator presenti nella 0.2.0');
  ok('atteso: obiettivi, supporter, profilo e Now Playing (M5) non sono nella copia pre-migration');
  // Pacchetto .sf-overlay esportato dalla M5: la 0.2.0 lo importa e lo installa (senza le funzioni M5, come dichiarato).
  const imp = await fetch(`${base}/api/v1/studio/import?name=aggiornamento-m5.sf-overlay`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/octet-stream' }, body: Buffer.from(st.m5.sfOverlay, 'base64') });
  const impBody = await imp.json();
  if (imp.status !== 200 || !impBody.packageId) fail(`import del pacchetto M5 nella 0.2.0: HTTP ${imp.status} ${JSON.stringify(impBody).slice(0, 200)}`);
  await must('POST', `/api/v1/studio/packages/${impBody.packageId}/review`, { status: 'approved', grantedHosts: [] });
  const inst = await must('POST', `/api/v1/studio/packages/${impBody.packageId}/install`);
  const got = (await must('GET', `/api/v1/studio/overlays/${inst.overlays[0]}`)).doc;
  if (got.layers.length !== st.m5.layers) fail(`livelli dopo l'import nella 0.2.0: ${got.layers.length} invece di ${st.m5.layers}`);
  if (got.layers.some((l) => l.keyframes) || got.layers.some((l) => l.widget?.type === 'top-supporters')) fail('la 0.2.0 ha conservato campi M5 che non conosce');
  ok(`pacchetto .sf-overlay della M5 importato e installato nella 0.2.0: ${got.layers.length} livelli, fotogrammi chiave e widget M5 assenti come dichiarato all'esportazione`);
  // R1: le esportazioni complete (versione 2) sono rifiutate per intero, senza scrivere nulla.
  for (const [label, file] of [['con priorità', st.exportPlain], ['con macro', st.exportMacro], ['con moderazione YouTube, cooldown e macro', st.exportFull]]) {
    const bad = await api('POST', '/api/v1/automation/import', { bundle: file, mode: 'copy' });
    const afterBad = (await must('GET', '/api/v1/automation/actions')).map((x) => x.id).sort();
    if (bad.status !== 400 || stable(afterBad) !== stable(st.actionIds)) fail(`import dell'esportazione ${label} nella 0.2.0: HTTP ${bad.status}, azioni ${afterBad.length}`);
    ok(`esportazione completa ${label} (versione 2): rifiutata dalla 0.2.0 senza scrivere nulla (${bad.body?.message ?? bad.status})`);
  }
  // R1: il file per la 0.2.0 si importa e l'azione è identica (sub-action, parametri, trigger).
  const res2 = await must('POST', '/api/v1/automation/import', { bundle: st.exportCompat, mode: 'copy' });
  if (res2.actions !== 1) fail(`import del file per la 0.2.0: ${JSON.stringify(res2)}`);
  const back = (await must('GET', '/api/v1/automation/actions')).find((x) => x.name === 'R1 compatibile');
  if (!back) fail('azione del file per la 0.2.0 non importata');
  const gotR1 = await action(back.id);
  const plainNodes = (nodes) => nodes.map((x) => ({ type: x.type, enabled: x.enabled, params: x.params }));
  const mine = stable({ name: gotR1.name, subActions: plainNodes(gotR1.subActions), triggers: gotR1.triggers.map((t) => ({ type: t.type, criteria: t.criteria })) });
  if (mine !== st.r1.compatCore) fail(`azione importata nella 0.2.0 diversa: ${mine}`);
  const names = (await must('GET', '/api/v1/automation/actions')).map((x) => x.name);
  if (['R1 ban YouTube', 'R1 cooldown', 'Aggiornamento C', 'Aggiornamento macro'].some((x) => names.includes(x))) fail('un’azione esclusa è nella 0.2.0');
  ok('file per la 0.2.0 importato nella 0.2.0 vera: azione identica (Ban su Twitch esplicito, trigger); escluse la moderazione YouTube, il cooldown e la macro');
  if (existsSync(dbPath) && integrity() !== 'ok') fail('integrity_check dopo l’import');
}
console.log(`Fase ${phase} superata`);
