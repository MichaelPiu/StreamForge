import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelRestore, createBackup, stageRestore } from '../src/core/backup.ts';
import { Database } from '../src/core/db/database.ts';
import { createLogger } from '../src/core/logger.ts';
import { KeyManager, writeMasterKeyFile } from '../src/core/security/keys.ts';
import { AutomationStore } from '../src/modules/automation/store.ts';
import { ADMIN_PASSWORD, call, cleanup, login, startServer, tempDir, type Session } from './helpers.ts';

// Step 4.6.2c.3.1, .3.2b e .3.3b — finalizzazione durevole di un ripristino. StreamForge intero gira in un processo figlio che muore davvero con SIGKILL nel
// punto indicato; un altro processo riparte dalla stessa cartella. Dopo un arresto si esamina una COPIA dei file: è il nuovo StreamForge, non
// il test, a riaprire il database originale. Il codice di produzione non cambia: nel figlio alcune funzioni sono avvolte per fermarsi o fallire.
//
// SIGKILL non è una mancanza di corrente: ciò che il processo ha già consegnato al sistema operativo sopravvive comunque. Gli errori di disco
// sono simulati, salvo dove è detto. Rilascio e recupero amministrativo: `restore-recovery.test.ts`.
// Regole e casi delle sospensioni: channel-rewards-restore.test.ts e channel-rewards-restore-runs.test.ts.

interface Rule { on: 'open' | 'rename' | 'rm' | 'fsync' | 'run' | 'exec' | 'commit'; match: string; when?: 'before' | 'after'; error?: string; /** L'errore si presenta una volta sola. */ once?: boolean; /** Quante corrispondenze lasciar passare. */ skip?: number }
/** `stage`: quante volte il server, una volta partito, prepara un ripristino dal backup di prova. */
interface Boot { /** Prima di `stage`: crea un backup vero in `file`, poi esegue `then` (ciò che accade dopo il backup) e ripristina quel file. */ backup?: { file: string; then: string }; kill?: Rule; fail?: Rule; env?: Record<string, string>; cookie?: string; csrf?: string; stage?: number; /** Percorsi di cui annotare, in ordine, eliminazioni e sincronizzazioni. */ trace?: string }

const url = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
const SOURCE = `
  import fs, { writeSync } from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
  const [, , dir, json] = process.argv;
  const { kill, fail, env, cookie, stage, trace, backup } = JSON.parse(json);
  const say = (s) => writeSync(1, s + '\\n');
  const die = () => { say('#confine'); process.kill(process.pid, 'SIGKILL'); for (;;); };
  // I percorsi si confrontano senza la cartella dati, così "restore" non trova il nome della cartella temporanea.
  const at = (r, on, what) => r && r.on === on && new RegExp(r.match).test(String(what).replaceAll(dir, '').replaceAll('\\\\', '/')) && !(r.skip && r.skip--);
  const note = (on, what) => { const p = String(what).replaceAll(dir, '').replaceAll('\\\\', '/'); if (trace && /rm|fsync/.test(on) && new RegExp(trace).test(p)) say('#op ' + on + ' ' + p); };
  const wrap = (on, original, name) => function (...a) {
    const what = name(a);
    if (at(fail, on, what)) { note('!' + on, what); say('#errore'); if (fail.once) fail.on = 'mai'; throw Object.assign(new Error('errore simulato'), { code: fail.error }); }
    if (kill?.when === 'before' && at(kill, on, what)) die();
    const r = original.apply(this, a);
    note(on, what);
    if (kill?.when === 'after' && at(kill, on, what)) die();
    return r;
  };
  const paths = new Map();
  const open = wrap('open', fs.openSync, (a) => a[0]);
  fs.openSync = (...a) => { const fd = open(...a); paths.set(fd, a[0]); return fd; };
  fs.renameSync = wrap('rename', fs.renameSync, (a) => a.join(' > '));
  fs.rmSync = wrap('rm', fs.rmSync, (a) => a[0]);
  fs.fsyncSync = wrap('fsync', fs.fsyncSync, (a) => paths.get(a[0]) || '/');
  syncBuiltinESMExports();
  const { Database } = await import(${url('../src/core/db/database.ts')});
  const { ModuleHost } = await import(${url('../src/core/modules.ts')});
  const { EventBus } = await import(${url('../src/core/events/bus.ts')});
  const { IntegrationRegistry } = await import(${url('../src/core/integrations.ts')});
  const { startServer } = await import(${url('./helpers.ts')});
  const db = Database.prototype;
  db.run = wrap('run', db.run, (a) => a[0] + ' ' + JSON.stringify(a[1] ?? ''));
  db.exec = wrap('exec', db.exec, (a) => a[0]);
  // La transazione della finalizzazione è l'unica che registra il ripristino.
  const { run, transaction } = db;
  let mine = false;
  db.run = function (sql, p) { const r = run.call(this, sql, p); if (sql.includes('INTO restore_finalizations')) mine = true; return r; };
  db.transaction = function (fn) { mine = false; const r = transaction.call(this, fn); if (mine) { mine = false; say('#finalizzato'); if (kill?.on === 'commit') die(); } return r; };
  for (const [c, m, name] of [[ModuleHost, 'init', 'init'], [ModuleHost, 'start', 'moduli'], [EventBus, 'start', 'bus'], [IntegrationRegistry, 'startAll', 'integrazioni']]) {
    const f = c.prototype[m];
    c.prototype[m] = function (...a) { say('#' + name); return f.apply(this, a); };
  }
  // Nessun Twitch: gli indirizzi puntano a una porta chiusa.
  for (const k of ['ID', 'API', 'EVENTSUB']) process.env['SF_TEST_TWITCH_' + k + '_URL'] = 'http://127.0.0.1:9';
  Object.assign(process.env, env);
  let s;
  try { s = await startServer({ dataDir: dir }); } catch (e) { say('#bloccato ' + JSON.stringify({ code: e.code, name: e.name, message: e.message })); process.exit(1); }
  const old = (await fetch(s.base + '/api/v1/auth/sessions', { headers: { cookie } })).status;
  if (backup) {
    const res = await fetch(s.base + '/api/v1/backup', { method: 'POST', headers: { cookie, 'x-csrf-token': stage.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ password: stage.password }) });
    fs.writeFileSync(stage.file, Buffer.from(await res.arrayBuffer()));
    say('#copia ' + res.status);
    s.sf.ctx.db.exec(backup.then);
  }
  for (let i = 0; i < (stage?.times ?? 0); i++) {
    const send = (path, type, body) => fetch(s.base + '/api/v1/backup/restore/' + path, { method: 'POST', headers: { cookie, 'x-csrf-token': stage.csrf, 'content-type': type }, body });
    await send('upload', 'application/octet-stream', fs.readFileSync(stage.file));
    const res = await send('apply', 'application/json', JSON.stringify({ password: stage.password }));
    say('#preparato ' + JSON.stringify({ status: res.status, body: await res.text() }));
  }
  const end = Date.now() + 4000;
  const left = () => s.sf.ctx.db.get("SELECT COUNT(*) AS n FROM automation_runs WHERE status IN ('queued','running')").n;
  while (left() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  const sync = s.sf.ctx.db.get('PRAGMA synchronous').synchronous;
  await s.close();
  say('#pronto ' + JSON.stringify({ old, sync }));
  say(s.logs.text);
  process.exit(0);
`;

const children = new Set<ChildProcess>();
const root = tempDir('sf-restore-safety-');
const script = join(root, 'child.mts');
const template = join(root, 'template');
const backupFile = join(root, 'prova.sfbak');
let sess: Session;
let backup: Buffer;
let seq = 0;

interface Result { exit: string | number | null; out: string; steps: string[]; blocked: { code: string; name: string; message: string } | null; ready: { old: number; sync: number } | null; staged: { status: number; body: string } | null; ops: string[] }
async function boot(dir: string, b: Boot = {}): Promise<Result> {
  const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, dir, JSON.stringify({ cookie: sess.cookie, ...b, stage: b.stage && { times: b.stage, csrf: b.csrf ?? sess.csrf, password: ADMIN_PASSWORD, file: b.backup?.file ?? backupFile } })], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.add(c);
  let out = '';
  for (const s of [c.stdout!, c.stderr!]) s.on('data', (x) => (out += String(x)));
  const late = setTimeout(() => c.kill('SIGKILL'), 20_000);
  // `close`: il processo è finito e tutto ciò che ha scritto è arrivato.
  const exit = await new Promise<string | number | null>((r) => c.on('close', (code, sig) => r(sig ?? code)));
  clearTimeout(late);
  children.delete(c);
  const lines = out.split('\n');
  const parse = (tag: string) => { const l = lines.find((x) => x.startsWith(tag)); return l ? JSON.parse(l.slice(tag.length)) : null; };
  return { exit, out, steps: lines.filter((l) => /^#[a-z]+$/.test(l)).map((l) => l.slice(1)), blocked: parse('#bloccato '), ready: parse('#pronto '), staged: parse('#preparato '), ops: lines.filter((l) => l.startsWith('#op ')).map((l) => l.slice(4)) };
}

async function killed(dir: string, kill: Rule): Promise<Result> {
  const r = await boot(dir, { kill });
  expect(r.steps, r.out.slice(-2000)).toContain('confine');
  expect(r.exit).toBe('SIGKILL');
  expect(r.steps).not.toContain('init');
  return r;
}

const fresh = (from = template) => {
  const dir = join(root, `d${++seq}`, 'data');
  cpSync(from, dir, { recursive: true });
  return dir;
};
const file = (dir: string, name: string) => join(dir, 'restore', name);
const has = (dir: string, name: string) => existsSync(file(dir, name));
const readJson = (dir: string, name: string) => JSON.parse(readFileSync(file(dir, name), 'utf8')) as Record<string, unknown>;
const writeJson = (dir: string, name: string, v: unknown) => writeFileSync(file(dir, name), JSON.stringify(v) + '\n');

function sql<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const live = (dir: string) => join(dir, 'streamforge.db');

/** Stato persistente, letto da una copia: l'originale (con il suo WAL) lo riaprirà il prossimo processo. */
function state(dir: string) {
  const copy = join(root, `s${++seq}`);
  mkdirSync(copy);
  for (const s of ['', '-wal', '-shm']) if (existsSync(live(dir) + s)) cpSync(live(dir) + s, join(copy, `streamforge.db${s}`));
  if (!existsSync(live(copy))) return null;
  return sql(live(copy), (db) => {
    const n = (q: string) => (db.prepare(q).get() as { n: number }).n;
    const table = (t: string) => n(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '${t}'`) > 0;
    return {
      sessions: n('SELECT COUNT(*) AS n FROM sessions'),
      activeBridges: table('bridge_devices') ? n('SELECT COUNT(*) AS n FROM bridge_devices WHERE revoked_at IS NULL') : 0,
      /** Il dispositivo aggiunto dopo il backup c'è solo nel database sostituito. */
      replaced: table('bridge_devices') && n("SELECT COUNT(*) AS n FROM bridge_devices WHERE id = 'dopo'") > 0,
      audits: n("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.restored'"),
      details: (db.prepare("SELECT details FROM audit_log WHERE action = 'backup.restored'").all() as { details: string }[]).map((r) => JSON.parse(r.details) as Record<string, unknown>),
      finalizations: table('restore_finalizations') ? (db.prepare('SELECT * FROM restore_finalizations').all() as Record<string, unknown>[]).map((r) => ({ ...r })) : [],
      holds: table('restore_holds') ? n('SELECT COUNT(*) AS n FROM restore_holds') : 0,
      run: (db.prepare("SELECT status FROM automation_runs WHERE id = 'r1'").get() as { status: string } | undefined)?.status,
      links: table('community_reward_links') ? n('SELECT COUNT(*) AS n FROM community_reward_links WHERE enabled = 1') : 0,
      integrity: (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check,
    };
  });
}
/** Impronta di tutti i file: un avvio bloccato non deve cambiarne nessuno. Esclusi `-wal` e `-shm`, che SQLite crea aprendo: il contenuto lo controlla `state`. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir, { recursive: true }) as string[]) if (!/-(wal|shm)$/.test(f) && statSync(join(dir, f)).isFile()) out[f] = createHash('sha256').update(readFileSync(join(dir, f))).digest('hex');
  return out;
}

const UNTOUCHED = { sessions: 1, activeBridges: 1, audits: 0, finalizations: [], run: 'queued' };
/** Finché la finalizzazione non è nel database, un marker deve esistere e nulla dev'essere a metà. */
function expectProtected(dir: string, activeBridges = 1) {
  const s = state(dir);
  if (s?.finalizations.length) return expect(s).toMatchObject({ sessions: 0, activeBridges: 0, audits: 1, run: 'queued' });
  expect(has(dir, 'pending.json') || has(dir, 'finalize.json')).toBe(true);
  if (s && !s.replaced) expect(s).toMatchObject({ ...UNTOUCHED, activeBridges });
}
/** Avvio riuscito: protezioni confermate prima dei moduli, una sola registrazione e un solo audit, nessun file residuo. */
async function expectCompleted(dir: string, b: Boot = {}, opts: { already?: boolean; bridges?: number; holds?: number } = {}) {
  const r = await boot(dir, b);
  expect(r.ready, r.out.slice(-3000)).not.toBeNull();
  expect(r.exit).toBe(0);
  expect(r.ready!.old).toBe(401);
  expect(r.steps.filter((x) => x !== 'errore')).toEqual([...(opts.already ? [] : ['finalizzato']), 'init', 'moduli', 'bus', 'integrazioni']);
  const s = state(dir)!;
  expect(s).toMatchObject({ sessions: 0, activeBridges: 0, replaced: false, audits: 1, holds: opts.holds ?? 0, run: 'done', integrity: 'ok' });
  expect(s.finalizations).toHaveLength(1);
  expect(s.finalizations[0]).toMatchObject({ protocol: 5, sessions_revoked: 1, bridge_devices_revoked: opts.bridges ?? 1 });
  expect(s.details[0]).toMatchObject({ restoreId: s.finalizations[0]!.restore_id, protocol: 5, sessionsRevoked: 1, bridgeDevicesRevoked: opts.bridges ?? 1 });
  expect(readdirSync(join(dir, 'restore'))).toEqual([]);
  return { r, s };
}
async function expectBlocked(dir: string, code: string, b: Boot = {}) {
  const r = await boot(dir, b);
  expect(r.ready, r.out.slice(-2000)).toBeNull();
  expect(r.exit).toBe(1);
  expect(r.blocked).toMatchObject({ name: 'RestoreSafetyError', code });
  for (const s of ['init', 'moduli', 'bus', 'integrazioni', 'finalizzato']) expect(r.steps).not.toContain(s);
  return r;
}

const DEVICE = (id: string) => `INSERT INTO bridge_devices (id, name, token_hash, token_hint, permissions, allowlist, created_at) VALUES ('${id}', 'PC', 'h-${id}', 't', '[]', '[]', '2026-01-01')`;

beforeAll(async () => {
  writeFileSync(script, SOURCE);
  const s = await startServer({ dataDir: template });
  sess = await login(s.base);
  const db = s.sf.ctx.db;
  db.run(DEVICE('prima'));
  const auto = new AutomationStore(db);
  auto.saveAction({ id: 'a1', name: 'a1', group: '', enabled: true, queueId: 'default', concurrent: false, alwaysRun: false, random: false, maxAttempts: 1, onError: 'stop', timeoutMs: 60_000, subActions: [] } as never);
  // Pronta solo dopo lo spegnimento: nel backup è ancora in coda, e se parte lo ha fatto l'avvio successivo.
  const ready = Date.now() + 1500;
  auto.createRun({ actionId: 'a1', actionName: 'a1', queueId: 'default', source: 'manual:prova', args: {}, notBefore: ready });
  db.run("UPDATE automation_runs SET id = 'r1' WHERE action_id = 'a1'");
  const h = { cookie: sess.cookie, 'x-csrf-token': sess.csrf };
  const res = await fetch(`${s.base}/api/v1/backup`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
  expect(res.status).toBe(200);
  backup = Buffer.from(await res.arrayBuffer());
  writeFileSync(backupFile, backup);
  db.run(DEVICE('dopo'));
  await stageOnline(s.base, sess);
  await s.sf.restartRequested;
  await s.close();
  await new Promise((r) => setTimeout(r, Math.max(0, ready - Date.now() + 50)));
}, 30_000);

async function stageOnline(base: string, session: Session) {
  const h = { cookie: session.cookie, 'x-csrf-token': session.csrf };
  const up = await fetch(`${base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { ...h, 'content-type': 'application/octet-stream' }, body: new Uint8Array(backup) });
  expect(up.status).toBe(200);
  const r = await call(base, session, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

afterAll(() => {
  for (const c of children) c.kill('SIGKILL');
  cleanup(root);
});

describe('ripristino ordinario', () => {
  it('revoca e registra una sola volta, prima di avviare i moduli', async () => {
    const dir = fresh();
    const pending = readJson(dir, 'pending.json');
    const { r, s } = await expectCompleted(dir);
    expect(s.finalizations[0]!.restore_id).toBe(pending.restoreId);
    expect(s.finalizations[0]!.backup_created_at).toBe(pending.backupCreatedAt);
    expect(r.ready!.sync).toBe(1); // NORMAL, come prima della finalizzazione
  });

  it('avvio normale: nessuna revoca, nessuna registrazione, stessa sessione', async () => {
    const dir = fresh();
    cancelRestore(dir);
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).toEqual({ old: 200, sync: 1 });
    expect(r.steps).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
    expect(state(dir)).toMatchObject({ sessions: 1, activeBridges: 2, replaced: true, audits: 0, finalizations: [], holds: 0 });
  });

  it('con Community acceso: stesse revoche, e il collegamento attivo è spento e sospeso', async () => {
    const dir = fresh();
    sql(file(dir, 'pending.db'), (db) => {
      db.exec("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '2026-01-01')");
      db.exec("INSERT INTO community_reward_links (id, platform, action_id, broadcaster_id, reward_id, reward_title, kind, item_id, quantity, enabled, active_since, created_at, updated_at) VALUES ('l', 'twitch', 'w', '1', 'r', 'x', 'inventory', 'i', 1, 1, 1, 1, 1)");
    });
    const { r, s } = await expectCompleted(dir, {}, { holds: 1 });
    expect(r.out).toContain('"community"');
    expect(s.links).toBe(0);
  });

  it('il marker finale non contiene chiavi e nessun segreto finisce nei log', async () => {
    const dir = fresh();
    const { out } = await killed(dir, { on: 'rm', match: 'pending\\.json$', when: 'before' });
    expect(Object.keys(readJson(dir, 'finalize.json')).sort()).toEqual(['backupCreatedAt', 'binding', 'migrations', 'preRestoreDir', 'restoreId', 'stagedAt', 'v']);
    const key = (JSON.parse(readFileSync(join(dir, 'keys', 'master.key'), 'utf8')) as { key: string }).key;
    expect(readFileSync(file(dir, 'finalize.json'), 'utf8')).not.toContain(key);
    const { r } = await expectCompleted(dir);
    expect(out + r.out).not.toContain(key);
    expect(statSync(live(dir)).mode & 0o777).toBe(0o600);
  });
});

const FINAL = 'INTO restore_finalizations';
const points: [string, Rule, { already?: boolean; pending?: boolean; finalize?: boolean }][] = [
  ['prima di spostare il vecchio database', { on: 'rename', match: '^/streamforge\\.db > ', when: 'before' }, { pending: true, finalize: false }],
  ['durante l’installazione: vecchio database spostato, nuovo non ancora al suo posto', { on: 'rename', match: '^/streamforge\\.db > ', when: 'after' }, { pending: true, finalize: false }],
  ['dopo l’installazione del database', { on: 'rename', match: 'pending\\.db > ', when: 'after' }, { pending: true, finalize: false }],
  ['prima di creare il marker finale', { on: 'open', match: 'finalize\\.json\\.tmp', when: 'before' }, { pending: true, finalize: false }],
  ['marker finale scritto ma non ancora al suo posto', { on: 'rename', match: '> /restore/finalize\\.json$', when: 'before' }, { pending: true, finalize: false }],
  ['dopo la creazione del marker finale', { on: 'rename', match: '> /restore/finalize\\.json$', when: 'after' }, { pending: true, finalize: true }],
  ['prima di rimuovere pending.json', { on: 'rm', match: 'pending\\.json$', when: 'before' }, { pending: true, finalize: true }],
  ['dopo la rimozione di pending.json', { on: 'rm', match: 'pending\\.json$', when: 'after' }, { pending: false, finalize: true }],
  ['prima della transazione', { on: 'exec', match: 'synchronous = FULL', when: 'before' }, { pending: false, finalize: true }],
  ['dopo la revoca delle sessioni', { on: 'run', match: '^DELETE FROM sessions ""$', when: 'after' }, { pending: false, finalize: true }],
  ['dopo la revoca dei Bridge', { on: 'run', match: '^UPDATE bridge_devices SET revoked_at', when: 'after' }, { pending: false, finalize: true }],
  ['prima dell’audit', { on: 'run', match: 'backup\\.restored', when: 'before' }, { pending: false, finalize: true }],
  ['dopo l’audit, prima del commit', { on: 'run', match: 'backup\\.restored', when: 'after' }, { pending: false, finalize: true }],
  ['dopo la registrazione della finalizzazione, prima delle sospensioni', { on: 'run', match: FINAL, when: 'after' }, { pending: false, finalize: true }],
  ['dopo il commit', { on: 'commit', match: '' }, { pending: false, finalize: true, already: true }],
  ['prima di rimuovere il marker finale', { on: 'rm', match: 'finalize\\.json$', when: 'before' }, { pending: false, finalize: true, already: true }],
];
describe.concurrent('arresti reali (SIGKILL): il riavvio completa senza ripetere', () => {
  for (const [name, rule, want] of points) {
    it(name, async () => {
      const dir = fresh();
      const id = readJson(dir, 'pending.json').restoreId;
      await killed(dir, rule);
      expect({ pending: has(dir, 'pending.json'), finalize: has(dir, 'finalize.json') }).toEqual({ pending: want.pending, finalize: want.finalize });
      expectProtected(dir);
      expect((state(dir)?.finalizations.length ?? 0) > 0).toBe(want.already === true);
      const { s } = await expectCompleted(dir, {}, { already: want.already });
      expect(s.finalizations[0]!.restore_id).toBe(id);
    });
  }

  it('dopo la rimozione del marker finale: resta un avvio normale', async () => {
    const dir = fresh();
    await killed(dir, { on: 'rm', match: 'finalize\\.json$', when: 'after' });
    expectProtected(dir);
    expect(readdirSync(join(dir, 'restore'))).toEqual([]);
    await expectCompleted(dir, {}, { already: true });
  });
});

/** Una sola catena sullo stesso ripristino e sulla stessa cartella: ogni test continua da dove si è fermato il precedente, in ordine. */
describe('arresti uno dopo l’altro sullo stesso ripristino, poi riavvii ripetuti: una sola finalizzazione', () => {
  let dir: string;
  let id: unknown;
  let done: Record<string, unknown>[];
  let reached = 0;
  beforeAll(() => {
    dir = fresh();
    id = readJson(dir, 'pending.json').restoreId;
  });
  const chain: [string, number, number][] = [['durante l’installazione e con entrambi i marker', 2, 5], ['con il solo marker finale e durante la transazione', 7, 10], ['a un passo dal commit e prima di togliere il marker', 12, 15]];
  chain.forEach(([name, a, b], n) => {
    it(`${n + 1}. ${name}`, async () => {
      expect(reached).toBe(n);
      for (const i of [a, b]) {
        await killed(dir, points[i]![1]);
        expectProtected(dir);
      }
      reached = n + 1;
    });
  });
  it('4. il primo avvio completo trova la finalizzazione già registrata', async () => {
    expect(reached).toBe(3);
    done = (await expectCompleted(dir, {}, { already: true })).s.finalizations;
    expect(done[0]!.restore_id).toBe(id);
    reached = 4;
  });
  it('5. due altri riavvii non ripetono nulla', async () => {
    expect(reached).toBe(4);
    for (let i = 0; i < 2; i++) expect((await expectCompleted(dir, {}, { already: true })).s.finalizations).toEqual(done);
  });
});

describe.concurrent('marker non validi: avvio bloccato, file conservati', () => {
  const AFTER_PENDING: Rule = { on: 'rm', match: 'pending\\.json$', when: 'after' };
  const BOTH: Rule = { on: 'rm', match: 'pending\\.json$', when: 'before' };
  let finalizeOnly: string;
  let both: string;
  beforeAll(async () => {
    finalizeOnly = fresh();
    both = fresh();
    await killed(finalizeOnly, AFTER_PENDING);
    await killed(both, BOTH);
  }, 30_000);
  const edit = (name: string, f: (m: Record<string, unknown>) => unknown) => (dir: string) => writeJson(dir, name, f(readJson(dir, name)));
  const raw = (name: string, text: string) => (dir: string) => writeFileSync(file(dir, name), text);
  const OTHER = '00000000-0000-4000-8000-000000000000';

  const cases: [string, () => string, (dir: string) => void, string][] = [
    ['finalize.json vuoto', () => finalizeOnly, raw('finalize.json', ''), 'marker_invalid'],
    ['finalize.json troncato', () => finalizeOnly, (d) => writeFileSync(file(d, 'finalize.json'), readFileSync(file(d, 'finalize.json')).subarray(0, 60)), 'marker_invalid'],
    ['finalize.json che non è un oggetto', () => finalizeOnly, raw('finalize.json', '[]'), 'marker_invalid'],
    ['finalize.json è una cartella', () => finalizeOnly, (d) => (rmSync(file(d, 'finalize.json')), mkdirSync(file(d, 'finalize.json'))), 'marker_invalid'],
    ['finalize.json con un campo in più', () => finalizeOnly, edit('finalize.json', (m) => ({ ...m, altro: 1 })), 'marker_invalid'],
    ['finalize.json senza un campo', () => finalizeOnly, edit('finalize.json', ({ binding: _b, ...m }) => m), 'marker_invalid'],
    ['versione sconosciuta', () => finalizeOnly, edit('finalize.json', (m) => ({ ...m, v: 2 })), 'marker_version'],
    ['identificativo cambiato', () => finalizeOnly, edit('finalize.json', (m) => ({ ...m, restoreId: OTHER })), 'not_associated'],
    ['data del backup cambiata', () => finalizeOnly, edit('finalize.json', (m) => ({ ...m, backupCreatedAt: '2020-01-01T00:00:00.000Z' })), 'not_associated'],
    ['database mancante', () => finalizeOnly, (d) => renameSync(live(d), `${live(d)}.via`), 'not_associated'],
    ['i due marker sono di ripristini diversi', () => both, edit('finalize.json', (m) => ({ ...m, restoreId: OTHER })), 'marker_mismatch'],
    ['finalize.json corrotto con pending.json valido', () => both, raw('finalize.json', '{'), 'marker_invalid'],
    ['pending.json senza identità accanto a un finalize.json', () => both, edit('pending.json', ({ restoreId: _r, migrations: _m, binding: _b, ...p }) => p), 'marker_mismatch'],
    ['pending.json vuoto', () => template, raw('pending.json', ''), 'pending_invalid'],
    ['pending.json di versione sconosciuta', () => template, edit('pending.json', (m) => ({ ...m, v: 9 })), 'pending_invalid'],
    ['pending.json con identità incompleta', () => template, edit('pending.json', ({ binding: _b, ...m }) => m), 'pending_invalid'],
    ['pending.json che punta fuori dalla cartella dati', () => template, edit('pending.json', (m) => ({ ...m, preRestoreDir: '../altrove' })), 'pending_invalid'],
    ['database preparato mancante', () => template, (d) => rmSync(file(d, 'pending.db')), 'not_associated'],
  ];
  for (const [name, from, damage, code] of cases) {
    it(name, async () => {
      const dir = fresh(from());
      damage(dir);
      const before = tree(dir);
      const { blocked } = await expectBlocked(dir, code);
      expect(blocked!.message).toContain('Avvio bloccato per sicurezza');
      expect(tree(dir)).toEqual(before);
      if (existsSync(live(dir))) expect(state(dir)).toMatchObject({ sessions: 1, audits: 0, finalizations: [] });
    });
  }

  it('un altro database al posto di quello ripristinato: bloccato; rimesso quello giusto, si finalizza', async () => {
    const dir = fresh(finalizeOnly);
    const marker = readFileSync(file(dir, 'finalize.json'), 'utf8');
    const pre = join(dir, readJson(dir, 'finalize.json').preRestoreDir as string, 'streamforge.db');
    renameSync(live(dir), `${live(dir)}.giusto`);
    cpSync(pre, live(dir));
    await expectBlocked(dir, 'not_associated');
    expect(readFileSync(file(dir, 'finalize.json'), 'utf8')).toBe(marker);
    expect(state(dir)).toMatchObject({ replaced: true, sessions: 1, activeBridges: 2, audits: 0 });
    for (const s of ['-wal', '-shm']) rmSync(live(dir) + s, { force: true });
    renameSync(`${live(dir)}.giusto`, live(dir));
    await expectCompleted(dir);
  });

  it('la diagnostica di un pending.json danneggiato non cita la master key che contiene', async () => {
    const dir = fresh();
    writeFileSync(file(dir, 'pending.json'), 'CHIAVE-FINTA-SEGRETA');
    const r = await expectBlocked(dir, 'pending_invalid');
    expect(r.out).not.toContain('CHIAVE-FINTA');
    const wrong = fresh();
    writeJson(wrong, 'pending.json', { ...readJson(wrong, 'pending.json'), masterKey: 'Q0hJQVZFLUZJTlRBLVNFR1JFVEEtMTIzNDU2Nzg5MDE' });
    expect((await expectBlocked(wrong, 'pending_invalid')).out).not.toContain('Q0hJQVZF');
  });

  it('marker di un ripristino già finalizzato ma alterato: bloccato, senza ripetere nulla', async () => {
    const dir = fresh();
    await killed(dir, { on: 'commit', match: '' });
    edit('finalize.json', (m) => ({ ...m, backupCreatedAt: 'x' }))(dir);
    await expectBlocked(dir, 'marker_mismatch');
    expect(state(dir)).toMatchObject({ audits: 1 });
  });
});

describe.concurrent('errori durante la finalizzazione', () => {
  const blocked: [string, Rule][] = [
    ['marker finale non scrivibile (disco pieno)', { on: 'open', match: 'finalize\\.json\\.tmp', error: 'ENOSPC' }],
    ['contenuto del marker finale non sincronizzato', { on: 'fsync', match: 'finalize\\.json\\.tmp', error: 'EIO' }],
    ['marker finale non messo al suo posto', { on: 'rename', match: '> /restore/finalize\\.json$', error: 'EIO' }],
    ['cartella dei dati non sincronizzata', { on: 'fsync', match: '^/?$', error: 'EIO' }],
    ['cartella dei marker non sincronizzata', { on: 'fsync', match: '^/restore/?$', error: 'EIO' }],
    ['permessi mancanti: non è un’operazione «non supportata»', { on: 'fsync', match: '^/restore/?$', error: 'EACCES' }],
  ];
  for (const [name, fail] of blocked) {
    it(`${name}: bloccato con pending.json ancora presente, poi si riprende`, async () => {
      const dir = fresh();
      const r = await expectBlocked(dir, 'sync_failed', { fail });
      expect(r.steps).toContain('errore');
      expect(has(dir, 'pending.json')).toBe(true);
      expect(state(dir)).toMatchObject(UNTOUCHED);
      await expectCompleted(dir);
    });
  }

  // Un errore può presentarsi una volta sola: deve bastare a fermare l'avvio, senza che una sincronizzazione successiva lo nasconda.
  const dirs: [string, string][] = [['restore/', '^/restore/?$'], ['dei dati', '^/?$'], ['keys/', '^/keys/?$'], ['backups/pre-restore-*', '^/backups/pre-restore-[^/]*$'], ['backups/', '^/backups/?$']];
  for (const [name, match] of dirs)
    for (const once of [true, false]) {
      it(`cartella ${name} non sincronizzata (${once ? 'una volta sola' : 'errore persistente'}): bloccato, dati conservati, poi si riprende`, async () => {
        const dir = fresh();
        const pending = readFileSync(file(dir, 'pending.json'), 'utf8');
        const r = await expectBlocked(dir, 'sync_failed', { fail: { on: 'fsync', match, error: 'EIO', once } });
        expect(r.steps).toEqual(['errore']);
        expect(readFileSync(file(dir, 'pending.json'), 'utf8')).toBe(pending);
        const db = [file(dir, 'pending.db'), live(dir)].filter((f) => existsSync(f));
        expect(db.length).toBeGreaterThan(0);
        const s = state(dir);
        if (s) expect(s).toMatchObject({ sessions: 1, audits: 0, finalizations: [] });
        await expectCompleted(dir);
      });
    }

  it('cartella che non si apre: è un errore, non un’operazione «non supportata»', async () => {
    const dir = fresh();
    await expectBlocked(dir, 'sync_failed', { fail: { on: 'open', match: '^/restore/?$', error: 'EINVAL' } });
    await expectCompleted(dir);
  });

  it('errore di sincronizzazione DOPO il commit: la finalizzazione vale, si parte e nulla si ripete', async () => {
    const dir = fresh();
    await killed(dir, { on: 'commit', match: '' });
    const { r } = await expectCompleted(dir, { fail: { on: 'fsync', match: '^/restore/?$', error: 'EIO', once: true, skip: 1 } }, { already: true });
    expect(r.steps).toContain('errore');
    expect(r.out).toContain('non è stato rimosso in modo certo');
  });

  it('filesystem che non sa sincronizzare le cartelle: prosegue e lo dice nel log', async () => {
    const { r } = await expectCompleted(fresh(), { fail: { on: 'fsync', match: '^(/|/restore|/keys|/backups.*)?$', error: 'EINVAL' } });
    expect(r.steps).toContain('errore');
    expect(r.out).toContain('non permette di sincronizzare le cartelle');
  });

  // Errori veri di SQLite, prodotti da un trigger e da un vincolo differito messi nel database di prova.
  const real: [string, string, string][] = [
    ['istruzione rifiutata dopo le revoche', "CREATE TRIGGER guasto BEFORE INSERT ON audit_log WHEN NEW.action = 'backup.restored' BEGIN SELECT RAISE(ABORT, 'guasto'); END", 'DROP TRIGGER guasto'],
    [
      'COMMIT rifiutato',
      'CREATE TABLE guasto_t (x TEXT REFERENCES restore_finalizations(restore_id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER guasto AFTER INSERT ON restore_finalizations BEGIN INSERT INTO guasto_t VALUES (\'orfano\'); END',
      'DROP TRIGGER guasto; DROP TABLE guasto_t',
    ],
  ];
  for (const [name, add, drop] of real) {
    it(`transazione fallita — ${name}: tutto annullato, marker conservato, poi si riprende`, async () => {
      const dir = fresh();
      await killed(dir, { on: 'rm', match: 'pending\\.json$', when: 'after' });
      const marker = readFileSync(file(dir, 'finalize.json'), 'utf8');
      sql(live(dir), (db) => db.exec(add));
      const r = await boot(dir);
      expect(r.blocked!.message).toMatch(/guasto|FOREIGN KEY constraint failed/);
      expect(r.steps).toEqual([]);
      expect(state(dir)).toMatchObject(UNTOUCHED);
      expect(readFileSync(file(dir, 'finalize.json'), 'utf8')).toBe(marker);
      sql(live(dir), (db) => db.exec(drop));
      await expectCompleted(dir);
    });
  }

  it('SQLite non passa a FULL: nessuna scrittura, avvio bloccato', async () => {
    const dir = fresh();
    const r = await boot(dir, { fail: { on: 'exec', match: 'synchronous = FULL', error: 'X' } });
    expect(r.blocked!.message).toBe('errore simulato');
    expect(r.steps).toEqual(['errore']);
    expect(state(dir)).toMatchObject(UNTOUCHED);
    expect(has(dir, 'finalize.json')).toBe(true);
    await expectCompleted(dir);
  });

  it('livello di SQLite non ripristinato dopo il commit: la finalizzazione vale, si resta a FULL', async () => {
    const { r } = await expectCompleted(fresh(), { fail: { on: 'exec', match: 'synchronous = 1', error: 'X' } });
    expect(r.steps).toContain('errore');
    expect(r.ready!.sync).toBe(2);
    expect(r.out).toContain('resta FULL fino al riavvio');
  });

  it('marker non rimosso dopo il commit: si parte, e il riavvio lo toglie senza ripetere', async () => {
    const dir = fresh();
    const r = await boot(dir, { fail: { on: 'rm', match: 'finalize\\.json$', error: 'EIO' } });
    expect(r.ready, r.out.slice(-2000)).not.toBeNull();
    expect(r.out).toContain('non è stato rimosso in modo certo');
    expect(has(dir, 'finalize.json')).toBe(true);
    const row = state(dir)!.finalizations;
    // Nel frattempo il database è cambiato (nuovi audit): lo riconosce dalla registrazione, non dall'impronta né dall'audit.
    sql(live(dir), (db) => db.exec("DELETE FROM audit_log; INSERT INTO audit_log (id, at, actor_type, action) VALUES ('x', '2026-01-01', 'system', 'altro')"));
    const again = await boot(dir);
    expect(again.ready, again.out.slice(-2000)).not.toBeNull();
    expect(again.steps).not.toContain('finalizzato');
    expect(state(dir)).toMatchObject({ audits: 0, finalizations: row });
    expect(has(dir, 'finalize.json')).toBe(false);
  });
});

describe.concurrent('marker residuo dopo il commit', () => {
  let residual: string;
  beforeAll(async () => {
    residual = fresh();
    await killed(residual, { on: 'rm', match: 'finalize\\.json$', when: 'before' });
  }, 30_000);

  for (const [name, value] of [['il protocollo 1, di una versione precedente', '1'], ['il protocollo 2, di una versione precedente', '2'], ['il protocollo 3, di una versione precedente', '3'], ['il protocollo 4, di una versione precedente', '4'], ['un protocollo successivo', '6'], ['un protocollo sconosciuto', '99'], ['un valore che non è un numero', "'x'"]] as const) {
    it(`registrazione con ${name}: bloccato, marker conservato, nessuna revoca né audit`, async () => {
      const dir = fresh(residual);
      sql(live(dir), (db) => db.exec(`UPDATE restore_finalizations SET protocol = ${value}; ${DEVICE('nuovo')}`));
      const [before, was] = [tree(dir), state(dir)!];
      const { blocked, out } = await expectBlocked(dir, 'protocol_mismatch');
      expect(blocked!.message).toContain('protocollo diverso');
      expect(out).not.toContain(was.finalizations[0]!.binding);
      expect(tree(dir)).toEqual(before);
      expect(state(dir)).toEqual(was);
      expect(was).toMatchObject({ activeBridges: 1, audits: 1 });
      // Era davvero il protocollo a fermarlo.
      sql(live(dir), (db) => db.exec('UPDATE restore_finalizations SET protocol = 5'));
      const again = await boot(dir);
      expect(again.steps).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
      expect(state(dir)).toMatchObject({ activeBridges: 1, audits: 1 });
      expect(has(dir, 'finalize.json')).toBe(false);
    });
  }

  it('protocollo corrente: sessione e Bridge creati dopo la finalizzazione restano validi', async () => {
    const dir = fresh(residual);
    const marker = readFileSync(file(dir, 'finalize.json'));
    rmSync(file(dir, 'finalize.json'));
    const s = await startServer({ dataDir: dir });
    const mine = await login(s.base);
    s.sf.ctx.db.run(DEVICE('nuovo'));
    await s.close();
    writeFileSync(file(dir, 'finalize.json'), marker);
    const r = await boot(dir, { cookie: mine.cookie });
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(r.steps).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
    expect(state(dir)).toMatchObject({ sessions: 1, activeBridges: 1, audits: 1 });
    expect(has(dir, 'finalize.json')).toBe(false);
  });
});

describe.concurrent('sospensioni Channel Points', () => {
  const LINK = (id: string, more = '1, 1000, NULL') => `INSERT INTO community_reward_links (id, platform, action_id, broadcaster_id, reward_id, reward_title, kind, item_id, quantity, enabled, active_since, archived_at, created_at, updated_at) VALUES ('${id}', 'twitch', 'w-${id}', '1', 'r-${id}', 'x', 'inventory', 'i', 1, ${more}, 1, 1)`;
  const REDEMPTION = (id: string, status: string, op: string, pending: string) => `INSERT INTO community_reward_redemptions (platform, broadcaster_id, redemption_id, reward_id, link_id, user, redeemed_at, applied, local_status, op_id, remote_pending, error_code, created_at, updated_at) VALUES ('twitch', '1', '${id}', 'r-l1', 'l1', 'twitch:u', 5, '{}', '${status}', ${op}, ${pending}, 'busy', 1, 1)`;
  /** Tre collegamenti (due accesi, uno mai attivato) e quattro riscatti (tre aperti, uno concluso): cinque sospensioni attese. */
  const seed = (db: DatabaseSync) => db.exec([LINK('l1'), LINK('l2'), LINK('l3', '0, NULL, NULL'), REDEMPTION('a', 'received', 'NULL', 'NULL'), REDEMPTION('b', 'started', 'NULL', 'NULL'), REDEMPTION('c', 'delivered', "'op'", "'FULFILLED'"), REDEMPTION('d', 'delivered', "'op'", 'NULL')].join(';'));
  const loaded = () => {
    const dir = fresh();
    sql(file(dir, 'pending.db'), seed);
    return dir;
  };
  /** Righe lette da una copia, come in `state`. */
  function rows(dir: string) {
    const copy = join(root, `r${++seq}`);
    mkdirSync(copy);
    for (const x of ['', '-wal', '-shm']) if (existsSync(live(dir) + x)) cpSync(live(dir) + x, live(copy) + x);
    return sql(live(copy), (db) => {
      const all = (q: string) => db.prepare(q).all().map((r) => ({ ...r }) as Record<string, unknown>);
      return { holds: all('SELECT * FROM restore_holds ORDER BY kind, ref'), links: all('SELECT id, enabled, active_since FROM community_reward_links ORDER BY id'), redemptions: all('SELECT * FROM community_reward_redemptions ORDER BY redemption_id') };
    });
  }
  const COUNTS = { linksHeld: 2, linksDisabled: 2, linkAnomalies: 0, redemptionsHeld: 3, redemptionAnomalies: 0, holdsAlreadyActive: 0, duplicateActiveHolds: 0 };
  const OFF = ['l1', 'l2', 'l3'].map((id) => ({ id, enabled: 0, active_since: null }));
  function expectHeld(dir: string) {
    const [r, s] = [rows(dir), state(dir)!];
    expect(r.holds.map((h) => [h.kind, h.ref, h.reason])).toEqual([['link', 'l1', 'link_active'], ['link', 'l2', 'link_active'], ['redemption', 'twitch:1:a', 'received'], ['redemption', 'twitch:1:b', 'started'], ['redemption', 'twitch:1:c', 'remote_pending']]);
    expect(new Set(r.holds.map((h) => h.restore_id))).toEqual(new Set([s.finalizations[0]!.restore_id]));
    expect(r.links).toEqual(OFF);
    expect(s.details[0]).toMatchObject(COUNTS);
    return r;
  }

  const stops: [string, Rule][] = [
    ['dopo la registrazione della finalizzazione, prima delle sospensioni', { on: 'run', match: FINAL, when: 'after' }],
    ['collegamenti sospesi ma non ancora spenti', { on: 'run', match: "INTO restore_holds [^]*'link_active'", when: 'after' }],
    ['collegamenti spenti, riscatti non ancora sospesi', { on: 'run', match: '^UPDATE community_reward_links', when: 'after' }],
    ['riscatti sospesi, prima dell’audit', { on: 'run', match: "INTO restore_holds [^]*'redemption'", when: 'after' }],
    ['dopo l’audit, prima del commit', { on: 'run', match: 'backup\\.restored', when: 'after' }],
  ];
  for (const [name, rule] of stops) {
    it(`SIGKILL reale — ${name}: tutto annullato, il riavvio completa una volta sola`, async () => {
      const dir = loaded();
      const id = readJson(dir, 'pending.json').restoreId;
      await killed(dir, rule);
      expect(state(dir)).toMatchObject({ ...UNTOUCHED, holds: 0, links: 2 });
      const before = rows(dir).redemptions;
      expect(has(dir, 'finalize.json')).toBe(true);
      const { s } = await expectCompleted(dir, {}, { holds: 5 });
      expect(s.finalizations[0]!.restore_id).toBe(id);
      expect(expectHeld(dir).redemptions).toEqual(before);
    });
  }

  it('SIGKILL reale dopo il commit: tutto persistente, il riavvio pulisce senza ripetere e senza toccare ciò che è nuovo', async () => {
    const dir = loaded();
    await killed(dir, { on: 'commit', match: '' });
    const was = expectHeld(dir);
    // Nel frattempo: un dispositivo, un collegamento e un riscatto nuovi, creati dopo la finalizzazione.
    sql(live(dir), (db) => db.exec([DEVICE('nuovo'), LINK('l9'), REDEMPTION('z', 'received', 'NULL', 'NULL')].join(';')));
    for (let i = 0; i < 2; i++) {
      const r = await boot(dir);
      expect(r.steps, r.out.slice(-2000)).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
      expect(state(dir)).toMatchObject({ audits: 1, activeBridges: 1, holds: 5, links: 1 });
      expect(rows(dir).holds).toEqual(was.holds);
      expect(has(dir, 'finalize.json')).toBe(false);
    }
  });

  it('istruzione rifiutata durante le sospensioni: tutto annullato, marker conservato, poi si riprende', async () => {
    const dir = loaded();
    sql(file(dir, 'pending.db'), (db) => db.exec("CREATE TRIGGER guasto BEFORE INSERT ON restore_holds WHEN NEW.ref = 'twitch:1:b' BEGIN SELECT RAISE(ABORT, 'guasto'); END"));
    const r = await boot(dir);
    expect(r.blocked!.message).toContain('guasto');
    expect(r.steps).toEqual([]);
    expect(state(dir)).toMatchObject({ ...UNTOUCHED, holds: 0, links: 2 });
    expect(has(dir, 'finalize.json')).toBe(true);
    sql(live(dir), (db) => db.exec('DROP TRIGGER guasto'));
    await expectCompleted(dir, {}, { holds: 5 });
    expectHeld(dir);
  });

  it('protocollo 1 nel backup: registrazione conservata, nuova finalizzazione a 5; una sospensione attiva resta l’originale', async () => {
    const dir = loaded();
    const OLD = { id: 'h', restore_id: 'vecchio', kind: 'redemption', ref: 'twitch:1:a', reason: 'originale', previous: '{"a":1}', held_at: '2026-01-01', released_at: null, released_by: null };
    sql(file(dir, 'pending.db'), (db) => {
      db.exec("INSERT INTO restore_finalizations VALUES ('vecchio', 1, 'b', '2026-01-01', '2026-01-02', 3, 4)");
      db.exec("INSERT INTO restore_holds VALUES ('h', 'vecchio', 'redemption', 'twitch:1:a', 'originale', '{\"a\":1}', '2026-01-01', NULL, NULL)");
    });
    const r = await boot(dir);
    expect(r.steps, r.out.slice(-2000)).toEqual(['finalizzato', 'init', 'moduli', 'bus', 'integrazioni']);
    const s = state(dir)!;
    expect(s.finalizations.map((f) => [f.restore_id === 'vecchio', f.protocol, f.sessions_revoked]).sort()).toEqual([[false, 5, 1], [true, 1, 3]]);
    expect(rows(dir).holds.filter((h) => h.ref === 'twitch:1:a')).toEqual([OLD]);
    expect(s).toMatchObject({ holds: 5, audits: 1 });
    expect(s.details[0]).toMatchObject({ ...COUNTS, redemptionsHeld: 2, holdsAlreadyActive: 1 });
  });

  it('protocollo 1 già registrato e nessun marker: avvio normale, niente di retroattivo', async () => {
    const dir = fresh();
    cancelRestore(dir);
    sql(live(dir), (db) => {
      seed(db);
      db.exec("INSERT INTO restore_finalizations VALUES ('vecchio', 1, 'b', '2026-01-01', '2026-01-02', 3, 4)");
    });
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(state(dir)).toMatchObject({ holds: 0, links: 2, audits: 0, sessions: 1 });
    expect(state(dir)!.finalizations).toMatchObject([{ restore_id: 'vecchio', protocol: 1 }]);
  });

  it('ripristino applicato da una versione precedente ma non finalizzato: si completa con il protocollo 5', async () => {
    const dir = loaded();
    // Lo stesso `pending.json` delle versioni senza identità, interrotto dopo l’installazione del database.
    const p = readJson(dir, 'pending.json');
    for (const k of ['restoreId', 'binding', 'migrations']) delete p[k];
    writeJson(dir, 'pending.json', p);
    await killed(dir, { on: 'rm', match: 'pending\\.json$', when: 'after' });
    await expectCompleted(dir, {}, { holds: 5 });
    expectHeld(dir);
  });
});

// Il gruppo non è concorrente, così il percorso completo gira da solo: dentro un gruppo concorrente avrebbe accanto anche i gruppi vicini.
describe('sospensioni di esecuzioni e consegne', () => {
  /** Due esecuzioni e due consegne di riscatti autentici, più una consegna ordinaria, un collegamento acceso e un riscatto aperto. `r1` (azione innocua) resta al motore. */
  const seed = (db: DatabaseSync) => {
    db.exec("INSERT INTO community_reward_links (id, platform, action_id, broadcaster_id, reward_id, reward_title, kind, item_id, quantity, enabled, active_since, created_at, updated_at) VALUES ('l1', 'twitch', 'w', '1', 'rw', 'x', 'inventory', 'i', 1, 1, 1000, 1, 1)");
    db.exec("INSERT INTO community_reward_redemptions (platform, broadcaster_id, redemption_id, reward_id, link_id, user, redeemed_at, applied, local_status, created_at, updated_at) VALUES ('twitch', '1', 'E1', 'rw', 'l1', 'twitch:u', 5, '{}', 'received', 1, 1)");
    const def = JSON.stringify({ id: 'premio', name: 'premio', group: '', enabled: true, queueId: 'default', concurrent: false, alwaysRun: false, random: false, maxAttempts: 1, retryDelayMs: 0, onError: 'stop', timeoutMs: 5000, subActions: [{ id: 'n', type: 'community.channel_reward', enabled: true, params: {} }] });
    db.prepare("INSERT INTO automation_actions (id, name, enabled, def, created_at, updated_at) VALUES ('premio', 'premio', 1, ?, 'x', 'x')").run(def);
    for (const [id, type] of [['E1', 'channel_points'], ['E2', 'channel_points'], ['E3', 'cheer']] as const) {
      db.prepare("INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, user_id, user_login, user_display_name, data) VALUES (?, 'twitch', ?, ?, '2026-01-01T00:00:00Z', ?, '7', 'u', 'U', ?)").run(id, type, id, new Date().toISOString(), JSON.stringify({ rewardId: 'rw', redemptionId: id, broadcasterId: '1' }));
      db.prepare("INSERT INTO event_deliveries VALUES (?, 'automation.engine', 'pending', 1, 0, NULL, 1)").run(id);
      if (type === 'channel_points') db.prepare("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, source, args, queued_at) VALUES (?, 'premio', 'premio', 'default', 'queued', ?, ?, 1)").run(`run-${id}`, `event:${id}:t`, JSON.stringify({ __eventRef: { eventId: id, runId: 'x' }, __actor: 'twitch:u' }));
    }
  };
  const loaded = () => {
    const dir = fresh();
    sql(file(dir, 'pending.db'), seed);
    return dir;
  };
  function rows(dir: string) {
    const copy = join(root, `q${++seq}`);
    mkdirSync(copy);
    for (const x of ['', '-wal', '-shm']) if (existsSync(live(dir) + x)) cpSync(live(dir) + x, live(copy) + x);
    return sql(live(copy), (db) => {
      const all = (q: string) => db.prepare(q).all().map((r) => ({ ...r }) as Record<string, unknown>);
      return { holds: all('SELECT * FROM restore_holds ORDER BY kind, ref'), runs: all("SELECT * FROM automation_runs WHERE id LIKE 'run-%' ORDER BY id"), deliveries: all("SELECT * FROM event_deliveries WHERE subscriber = 'automation.engine' AND event_id IN ('E1', 'E2') ORDER BY event_id"), ordinary: all("SELECT status FROM event_deliveries WHERE event_id = 'E3' AND subscriber = 'automation.engine'") };
    });
  }
  function expectHeld(dir: string) {
    const [r, s] = [rows(dir), state(dir)!];
    expect(r.holds.map((h) => [h.kind, h.ref, h.reason])).toEqual([['delivery', 'E1:automation.engine', 'delivery_redemption'], ['delivery', 'E2:automation.engine', 'delivery_redemption'], ['link', 'l1', 'link_active'], ['redemption', 'twitch:1:E1', 'received'], ['run', 'run-E1', 'run_redemption'], ['run', 'run-E2', 'run_redemption']]);
    expect(new Set(r.holds.map((h) => h.restore_id))).toEqual(new Set([s.finalizations[0]!.restore_id]));
    expect([...r.runs, ...r.deliveries].map((x) => x.status)).toEqual(['interrupted', 'interrupted', 'dead', 'dead']);
    expect(s.details[0]).toMatchObject({ runsHeld: 2, runsIndeterminate: 0, runsUnchanged: 1, deliveriesHeld: 2, deliveriesUnchanged: 1 });
    return r;
  }

  const stops: [string, Rule][] = [
    ['collegamenti e riscatti sospesi, esecuzioni non ancora', { on: 'run', match: "INTO restore_holds [^]*'run'", when: 'before' }],
    ['prima esecuzione sospesa ma non ancora fermata', { on: 'run', match: "INTO restore_holds [^]*'run'", when: 'after' }],
    ['a metà delle esecuzioni', { on: 'run', match: "^UPDATE automation_runs SET status = 'interrupted'", when: 'after' }],
    ['esecuzioni fermate, consegne non ancora', { on: 'run', match: "^UPDATE automation_runs SET status = 'interrupted'", when: 'after', skip: 1 }],
    ['a metà delle consegne', { on: 'run', match: "^UPDATE event_deliveries SET status = 'dead'", when: 'after' }],
    ['consegne fermate, prima dell’audit', { on: 'run', match: "^UPDATE event_deliveries SET status = 'dead'", when: 'after', skip: 1 }],
    ['dopo l’audit, prima del commit', { on: 'run', match: 'backup\\.restored', when: 'after' }],
  ];
  for (const [name, rule] of stops) {
    it.concurrent(`SIGKILL reale — ${name}: tutto annullato, il riavvio completa una volta sola e non riprende nulla`, async () => {
      const dir = loaded();
      await killed(dir, rule);
      expect(state(dir)).toMatchObject({ ...UNTOUCHED, holds: 0, links: 1 });
      const before = rows(dir);
      expect([...before.runs, ...before.deliveries].map((x) => x.status)).toEqual(['queued', 'queued', 'pending', 'pending']);
      expect(has(dir, 'finalize.json')).toBe(true);
      await expectCompleted(dir, {}, { holds: 6 });
      const after = expectHeld(dir);
      expect(after.runs).toEqual(before.runs.map((r, i) => ({ ...r, status: 'interrupted', finished_at: after.runs[i]!.finished_at, error: after.runs[i]!.error })));
      expect(after.ordinary).toEqual([{ status: 'done' }]);
    });
  }

  it.concurrent('SIGKILL reale dopo il commit: tutto persistente, due riavvii non ripetono e non riprendono nulla', async () => {
    const dir = loaded();
    await killed(dir, { on: 'commit', match: '' });
    const was = expectHeld(dir);
    for (let i = 0; i < 2; i++) {
      const r = await boot(dir);
      expect(r.steps, r.out.slice(-2000)).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
      expect(state(dir)).toMatchObject({ audits: 1, holds: 6, run: 'done' });
      const now = rows(dir);
      expect(now).toEqual({ ...was, ordinary: [{ status: 'done' }] });
      expect(has(dir, 'finalize.json')).toBe(false);
    }
  });

  // Da solo: con quattro avvii completi è il più lungo, e accanto ad altri server in avvio supera il limite sui runner lenti.
  it('percorso completo: backup e ripristino dalle API di un server vero, SIGKILL, un altro processo conclude', async () => {
    const dir = fresh();
    cancelRestore(dir);
    const future = Date.now() + 3_600_000;
    sql(live(dir), (db) => {
      seed(db);
      // La coda ferma e le consegne future tengono aperto il lavoro finché il primo server crea il backup.
      db.exec(`INSERT INTO automation_queues (id, name, paused) VALUES ('ferma', 'ferma', 1); UPDATE automation_runs SET queue_id = 'ferma' WHERE id LIKE 'run-%'; UPDATE event_deliveries SET next_attempt_at = ${future} WHERE event_id IN ('E1', 'E2')`);
      db.exec("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, source, args, queued_at) VALUES ('ordinaria', 'a1', 'a1', 'ferma', 'queued', 'manual:prova', '{}', 1)");
    });
    // Dopo il backup tutto si conclude: è il lavoro che un ripristino non deve ripetere.
    const then = "UPDATE automation_runs SET status = 'done', finished_at = 1; UPDATE event_deliveries SET status = 'done'; UPDATE community_reward_redemptions SET local_status = 'delivered', op_id = 'op'";
    const first = await boot(dir, { backup: { file: join(dir, '..', 'vero.sfbak'), then }, stage: 1 });
    expect(first.ready, first.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(first.out).toContain('#copia 200');
    expect(first.staged).toMatchObject({ status: 200 });
    expect(rows(dir).runs.map((r) => r.status)).toEqual(['done', 'done']);

    await killed(dir, stops[4]![1]);
    expect(state(dir)).toMatchObject({ audits: 0, finalizations: [], holds: 0, links: 1, sessions: 1 });
    expect([...rows(dir).runs, ...rows(dir).deliveries].map((r) => r.status)).toEqual(['queued', 'queued', 'pending', 'pending']);

    // Coda riaperta e consegne scadute: se qualcosa resta fermo è per la sospensione.
    const second = await boot(dir);
    expect(second.ready, second.out.slice(-2000)).toMatchObject({ old: 401 });
    const s = state(dir)!;
    expect(s).toMatchObject({ audits: 1, holds: 6, links: 0, sessions: 0, activeBridges: 0, integrity: 'ok' });
    expect(s.finalizations).toMatchObject([{ protocol: 5 }]);
    expect(s.details[0]).toMatchObject({ protocol: 5, linksHeld: 1, redemptionsHeld: 1, runsHeld: 2, deliveriesHeld: 2 });
    const was = rows(dir);
    expect([...was.runs, ...was.deliveries].map((r) => r.status)).toEqual(['interrupted', 'interrupted', 'dead', 'dead']);
    sql(live(dir), (db) => db.exec("UPDATE automation_queues SET paused = 0; UPDATE event_deliveries SET next_attempt_at = 0; UPDATE automation_runs SET not_before = 0"));
    const opened = rows(dir);
    const third = await boot(dir);
    expect(third.steps, third.out.slice(-2000)).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
    expect(rows(dir)).toEqual(opened);
    expect(sql(live(dir), (db) => ({ ...db.prepare("SELECT (SELECT status FROM automation_runs WHERE id = 'ordinaria') AS ordinary, (SELECT COUNT(*) FROM automation_runs WHERE status IN ('queued', 'running')) AS open, (SELECT COUNT(*) FROM audit_log WHERE action = 'backup.restored') AS audits").get() }))).toEqual({ ordinary: 'done', open: 0, audits: 1 });
  });

  it.concurrent('righe con protocollo 2 e nessun marker: avvio normale, niente di retroattivo', async () => {
    const dir = fresh();
    cancelRestore(dir);
    sql(live(dir), (db) => db.exec("INSERT INTO restore_finalizations VALUES ('vecchio', 2, 'b', '2026-01-01', '2026-01-02', 3, 4)"));
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(state(dir)).toMatchObject({ holds: 0, audits: 0, sessions: 1, finalizations: [{ restore_id: 'vecchio', protocol: 2 }] });
  });
});

describe.concurrent('file temporanei', () => {
  /** Nessun processo può avere questo PID. */
  const DEAD = 999_999_999;
  const FAKE = 'SEGRETO-SINTETICO';
  const temporaries = (dir: string) => [...readdirSync(join(dir, 'restore')).map((f) => `restore/${f}`), ...readdirSync(join(dir, 'keys')).map((f) => `keys/${f}`)].filter((f) => f.includes('.tmp'));
  const keyOf = (dir: string) => (JSON.parse(readFileSync(join(dir, 'keys', 'master.key'), 'utf8')) as { key: string }).key;
  const plant = (dir: string, ...names: string[]) => names.forEach((n) => writeFileSync(join(dir, n), FAKE));
  /** Come da un'altra installazione: `pending.json` porta con sé master key e busta, quindi l'avvio riscrive entrambi i file. */
  const withKeys = (dir: string) => {
    const p = readJson(dir, 'pending.json');
    writeJson(dir, 'pending.json', { ...p, masterKey: keyOf(dir), recovery: { v: 1, recoveryId: 'finta', masterKeyId: p.masterKeyId, salt: 'c2FsZQ', nonce: 'bm9uY2U', ct: 'Y3Q', tag: 'dGFn' } });
  };

  for (const name of ['master.key', 'recovery.json']) {
    it(`SIGKILL reale durante la scrittura di keys/${name}: un altro processo completa e il temporaneo sparisce`, async () => {
      const dir = fresh();
      withKeys(dir);
      const key = keyOf(dir);
      const { out } = await killed(dir, { on: 'rename', match: `> /keys/${name.replace('.', '\\.')}$`, when: 'before' });
      const [left, ...others] = temporaries(dir);
      expect(others).toEqual([]);
      expect(left).toMatch(new RegExp(`^keys/${name}\\.tmp-\\d+$`));
      expect(readFileSync(join(dir, left!), 'utf8')).toContain(name === 'master.key' ? key : 'finta');
      expect(statSync(join(dir, left!)).mode & 0o777).toBe(0o600);
      const { r } = await expectCompleted(dir);
      expect(temporaries(dir)).toEqual([]);
      expect(readdirSync(join(dir, 'keys')).sort()).toEqual(['master.key', 'recovery.json']);
      expect(out + r.out).not.toContain(key);
      // Il file installato è identico a quello che scriverebbe KeyManager.
      const same = join(root, `k${++seq}`);
      const { createdAt } = JSON.parse(readFileSync(join(dir, 'keys', 'master.key'), 'utf8')) as { createdAt: string };
      writeMasterKeyFile(same, Buffer.from(key, 'base64url'), createdAt);
      expect(readFileSync(join(dir, 'keys', 'master.key'), 'utf8')).toBe(readFileSync(join(same, 'keys', 'master.key'), 'utf8'));
    });
  }

  it('residui sintetici: spariscono solo quelli riconosciuti; file attivi, estranei e collegamenti restano', async () => {
    const dir = fresh();
    const outside = join(root, `fuori${++seq}`);
    writeFileSync(outside, 'esterno');
    plant(dir, ...['pending.json', 'finalize.json', 'pending.db.tmp'].map((f) => `restore/${f}.tmp-${DEAD}`), 'restore/pending.db.tmp', 'restore/pending.db.tmp-wal', 'restore/pending.db.tmp-shm', `keys/master.key.tmp-${DEAD}`, `keys/recovery.json.tmp-${DEAD}`);
    const foreign = ['restore/estraneo.txt', 'restore/pending.json.tmp-abc', 'restore/altro.tmp-1', 'keys/note.txt', `keys/master.key.tmp-${DEAD}.bak`, `keys/altro.key.tmp-${DEAD}`, `master.key.tmp-${DEAD}`, `backups/recovery.json.tmp-${DEAD}`];
    mkdirSync(join(dir, 'backups'), { recursive: true });
    plant(dir, ...foreign);
    symlinkSync(outside, join(dir, 'keys', 'master.key.tmp-999999998'));
    mkdirSync(join(dir, 'keys', 'recovery.json.tmp-999999998'));
    const key = keyOf(dir);
    const old = tree(dir)['streamforge.db'];
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 401 });
    expect(temporaries(dir).sort()).toEqual([...foreign.filter((f) => /^(restore|keys)\//.test(f) && f.includes('.tmp')), 'keys/master.key.tmp-999999998', 'keys/recovery.json.tmp-999999998'].sort());
    for (const f of foreign) expect(readFileSync(join(dir, f), 'utf8'), f).toBe(FAKE);
    expect(lstatSync(join(dir, 'keys', 'master.key.tmp-999999998')).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('esterno');
    expect(r.out).toContain('non riconosciuto come nostro');
    expect(r.out).not.toContain(FAKE);
    expect(r.out).not.toContain(key);
    expect(keyOf(dir)).toBe(key);
    expect(has(dir, 'finalize.json')).toBe(false);
    expect(state(dir)).toMatchObject({ audits: 1, integrity: 'ok' });
    // Il database sostituito resta nella sua copia, intatto.
    const pre = readdirSync(join(dir, 'backups')).find((f) => f.startsWith('pre-restore-'))!;
    expect(tree(join(dir, 'backups', pre))['streamforge.db']).toBe(old);
  });

  it('temporaneo di un processo ancora attivo: resta, con il marker; si toglie quando il processo è finito', async () => {
    const dir = fresh();
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.add(other);
    try {
      plant(dir, `keys/master.key.tmp-${other.pid}`);
      const r = await boot(dir);
      expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 401 });
      expect(r.out).toContain('il processo indicato nel nome è attivo');
      expect(temporaries(dir)).toEqual([`keys/master.key.tmp-${other.pid}`]);
      expect(has(dir, 'finalize.json')).toBe(true);
    } finally {
      const gone = new Promise((done) => other.once('close', done));
      other.kill('SIGKILL');
      await gone;
      children.delete(other);
    }
    await expectCompleted(dir, {}, { already: true });
    expect(temporaries(dir)).toEqual([]);
  });

  const failures: [string, Rule][] = [
    ['temporaneo non eliminabile', { on: 'rm', match: '^/keys/master\\.key\\.tmp-', error: 'EACCES' }],
    ['eliminazione non sincronizzata', { on: 'fsync', match: '^/keys/?$', error: 'EIO', once: true }],
  ];
  for (const [name, fail] of failures) {
    it(`${name}: si parte con un avviso, il marker resta e il riavvio riprende la pulizia senza nuove revoche`, async () => {
      const dir = fresh();
      await killed(dir, { on: 'commit', match: '' });
      plant(dir, `keys/master.key.tmp-${DEAD}`);
      const r = await boot(dir, { fail });
      expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 401 });
      expect(r.steps).toEqual(['errore', 'init', 'moduli', 'bus', 'integrazioni']);
      expect(r.out).toContain('la pulizia dei file temporanei non è completa');
      expect(r.out).not.toContain(FAKE);
      expect(has(dir, 'finalize.json')).toBe(true);
      await expectCompleted(dir, {}, { already: true });
      expect(temporaries(dir)).toEqual([]);
    });
  }

  it('SIGKILL reale durante la pulizia: il riavvio la riprende senza ripetere le revoche', async () => {
    const dir = fresh();
    plant(dir, `restore/pending.db.tmp.tmp-${DEAD}`, `keys/master.key.tmp-${DEAD}`, `keys/recovery.json.tmp-${DEAD}`);
    await killed(dir, { on: 'rm', match: '^/keys/.*\\.tmp-', when: 'after' });
    expect(temporaries(dir)).toHaveLength(1);
    expect(has(dir, 'finalize.json')).toBe(true);
    expectProtected(dir);
    await expectCompleted(dir, {}, { already: true });
    expect(temporaries(dir)).toEqual([]);
  });
});

/**
 * Ripristino già finalizzato con il marker ancora presente; poi l'utente è rientrato e ha associato un nuovo Bridge. Gli errori di
 * sincronizzazione sono simulati, gli arresti sono SIGKILL reali: nessuno dei due prova una mancanza di corrente.
 */
describe.concurrent('la pulizia è conclusa solo quando le cartelle sono sincronizzate', () => {
  const DEAD = 999_999_999;
  /** In keys/ solo la cartella e i nostri temporanei: a ogni avvio KeyManager elimina file propri, che qui non contano. */
  const TRACE = '^/(restore(/|$)|keys(/?$|/.*\\.tmp-))';
  const FOREIGN = ['restore/estraneo.txt', 'keys/note.txt'];
  /** Senza nulla da togliere: entrambe le cartelle si sincronizzano comunque, e solo dopo si toglie il marker. */
  const CLEAN = ['fsync /restore', 'fsync /keys', 'rm /restore/finalize.json', 'fsync /restore'];
  const areas = [
    { name: 'restore/', dir: '^/restore/?$', temp: `restore/pending.db.tmp.tmp-${DEAD}`, op: 'fsync /restore' },
    { name: 'keys/', dir: '^/keys/?$', temp: `keys/master.key.tmp-${DEAD}`, op: 'fsync /keys' },
  ];
  let base: string;
  let later: Session;
  let rows: Record<string, unknown>[];
  beforeAll(async () => {
    base = fresh();
    await killed(base, { on: 'commit', match: '' });
    const marker = readFileSync(file(base, 'finalize.json'));
    rmSync(file(base, 'finalize.json'));
    const s = await startServer({ dataDir: base });
    later = await login(s.base);
    s.sf.ctx.db.run(DEVICE('nuovo'));
    await s.close();
    writeFileSync(file(base, 'finalize.json'), marker);
    for (const f of FOREIGN) writeFileSync(join(base, f), 'estraneo');
    rows = state(base)!.finalizations;
    expect(rows).toHaveLength(1);
  });
  const expectKept = (dir: string) => {
    expect(state(dir)).toMatchObject({ sessions: 1, activeBridges: 1, audits: 1, finalizations: rows, integrity: 'ok' });
    for (const f of FOREIGN) expect(readFileSync(join(dir, f), 'utf8'), f).toBe('estraneo');
  };
  /** Avvia con il marker residuo: in ogni caso il server parte, nulla si ripete e ciò che è nato dopo il commit resta. */
  const start = async (dir: string, b: Boot = {}) => {
    const r = await boot(dir, { cookie: later.cookie, csrf: later.csrf, trace: TRACE, ...b });
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(r.steps.filter((x) => x !== 'errore')).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
    expectKept(dir);
    return r;
  };
  const expectPending = (r: Result, dir: string) => {
    expect(r.steps).toContain('errore');
    expect(r.out).toContain('non confermata su disco');
    expect(r.out).toContain('la pulizia dei file temporanei non è completa');
    expect(r.ops).not.toContain('rm /restore/finalize.json');
    expect(has(dir, 'finalize.json')).toBe(true);
  };

  it('nessun temporaneo: le due cartelle si sincronizzano prima di togliere il marker', async () => {
    const dir = fresh(base);
    expect((await start(dir)).ops).toEqual(CLEAN);
    expect(has(dir, 'finalize.json')).toBe(false);
  });

  it('temporanei presenti in entrambe: eliminazione, sincronizzazione, e il marker per ultimo', async () => {
    const dir = fresh(base);
    for (const a of areas) writeFileSync(join(dir, a.temp), 'finto');
    expect((await start(dir)).ops).toEqual([`rm /${areas[0]!.temp}`, 'fsync /restore', `rm /${areas[1]!.temp}`, 'fsync /keys', 'rm /restore/finalize.json', 'fsync /restore']);
    expect(has(dir, 'finalize.json')).toBe(false);
  });

  for (const a of areas) {
    it(`${a.name} eliminazione riuscita ma non sincronizzata: il riavvio, senza più temporanei, sincronizza di nuovo e poi toglie il marker`, async () => {
      const dir = fresh(base);
      writeFileSync(join(dir, a.temp), 'finto');
      const r = await start(dir, { fail: { on: 'fsync', match: a.dir, error: 'EIO', once: true } });
      expectPending(r, dir);
      expect(r.ops.filter((o) => o.includes(a.temp) || o.endsWith(a.op))).toEqual([`rm /${a.temp}`, `!${a.op}`]);
      expect(existsSync(join(dir, a.temp))).toBe(false);
      expect((await start(dir)).ops).toEqual(CLEAN);
      expect(has(dir, 'finalize.json')).toBe(false);
    });

    it(`${a.name} errore persistente senza temporanei: il marker resta a ogni riavvio e non si prepara un altro ripristino`, async () => {
      const dir = fresh(base);
      const fail: Rule = { on: 'fsync', match: a.dir, error: 'EIO' };
      const first = await start(dir, { fail });
      expectPending(first, dir);
      expect(first.ops).toContain(`!${a.op}`);
      const second = await start(dir, { fail, stage: 1 });
      expectPending(second, dir);
      expect(second.staged).toMatchObject({ status: 400 });
      expect(second.staged!.body).toContain('ripristino precedente');
      expect(has(dir, 'pending.json')).toBe(false);
    });

    it(`${a.name} che non si apre: è un errore, il marker resta`, async () => {
      const dir = fresh(base);
      expectPending(await start(dir, { fail: { on: 'open', match: a.dir, error: 'EINVAL' } }), dir);
    });

    it(`${a.name} SIGKILL reale tra eliminazione e sincronizzazione: un altro processo sincronizza e conclude`, async () => {
      const dir = fresh(base);
      writeFileSync(join(dir, a.temp), 'finto');
      await killed(dir, { on: 'fsync', match: a.dir, when: 'before' });
      expect(existsSync(join(dir, a.temp))).toBe(false);
      expect(has(dir, 'finalize.json')).toBe(true);
      expectKept(dir);
      expect((await start(dir)).ops).toEqual(CLEAN);
      expect(has(dir, 'finalize.json')).toBe(false);
    });
  }

  it('sincronizzazione delle cartelle non supportata: lo dice nel log e conclude', async () => {
    const dir = fresh(base);
    const r = await start(dir, { fail: { on: 'fsync', match: '^/(restore|keys)/?$', error: 'EINVAL' } });
    expect(r.out).toContain('non permette di sincronizzare le cartelle');
    expect(has(dir, 'finalize.json')).toBe(false);
  });
});

describe.concurrent('preparazione di un ripristino', () => {
  const ready = () => {
    const dir = fresh();
    cancelRestore(dir);
    return dir;
  };

  it('SIGKILL reale mentre un secondo ripristino sostituisce il primo: mai il vecchio marker con il nuovo database', async () => {
    const dir = ready();
    const r = await boot(dir, { stage: 2, kill: { on: 'rename', match: '> /restore/pending\\.db$', when: 'after', skip: 1 } });
    expect(r.exit).toBe('SIGKILL');
    expect(r.staged!.status).toBe(200);
    expect({ json: has(dir, 'pending.json'), db: has(dir, 'pending.db') }).toEqual({ json: false, db: true });
    const again = await boot(dir);
    expect(again.ready, again.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(state(dir)).toMatchObject({ replaced: true, finalizations: [] });
  });

  it('marker scritto ma cartella non sincronizzata: richiesta rifiutata, e il riavvio non applica nulla', async () => {
    const dir = ready();
    // La prima sincronizzazione è del caricamento; poi database temporaneo, database, marker.
    const r = await boot(dir, { stage: 1, fail: { on: 'fsync', match: '^/restore/?$', error: 'EIO', once: true, skip: 3 } });
    expect(r.staged).toMatchObject({ status: 400 });
    expect(r.staged!.body).toContain('I dati in uso non sono cambiati');
    expect(r.staged!.body).not.toContain('Avvio bloccato');
    expect(readdirSync(join(dir, 'restore'))).toEqual(['upload.sfbak']);
    const again = await boot(dir);
    expect(again.ready, again.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(state(dir)).toMatchObject({ replaced: true, finalizations: [] });
  });
});

describe.concurrent('compatibilità', () => {
  const legacy = (dir: string) => {
    const { restoreId: _r, migrations: _m, binding: _b, ...p } = readJson(dir, 'pending.json');
    writeJson(dir, 'pending.json', p);
  };

  it('pending.json preparato da una versione precedente: riceve un’identità, la stessa dopo ogni arresto', async () => {
    const dir = fresh();
    legacy(dir);
    // Interrotto mentre salva l'identità: il temporaneo contiene tutto `pending.json`, quindi anche un'eventuale master key.
    await killed(dir, { on: 'rename', match: '> /restore/pending\\.json$', when: 'before' });
    expect(readdirSync(join(dir, 'restore')).some((f) => f.startsWith('pending.json.tmp-'))).toBe(true);
    expect(readJson(dir, 'pending.json').restoreId).toBeUndefined();
    await killed(dir, { on: 'rename', match: '^/streamforge\\.db > ', when: 'before' });
    expect(readdirSync(join(dir, 'restore')).sort()).toEqual(['pending.db', 'pending.json']);
    const id = readJson(dir, 'pending.json').restoreId;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await killed(dir, { on: 'rename', match: 'pending\\.db > ', when: 'after' });
    await killed(dir, { on: 'rm', match: 'pending\\.json$', when: 'after' });
    expect(readJson(dir, 'finalize.json').restoreId).toBe(id);
    expect((await expectCompleted(dir)).s.finalizations[0]!.restore_id).toBe(id);
  });

  it('versione precedente interrotta dopo aver installato il database: si completa', async () => {
    const dir = fresh();
    await killed(dir, { on: 'rename', match: 'pending\\.db > ', when: 'after' });
    legacy(dir);
    await expectCompleted(dir);
  });

  it('versione precedente, ma il database al suo posto è di un’altra installazione: bloccato', async () => {
    const dir = fresh();
    legacy(dir);
    sql(file(dir, 'pending.db'), (db) => db.exec("UPDATE key_state SET master_key_id = 'altra'"));
    await expectBlocked(dir, 'not_associated');
    expect(state(dir)).toMatchObject({ replaced: true });
  });

  /** Schema della 0.3.0: toglie tutto ciò che è arrivato dopo (Bridge, presenza, inventario, Channel Points, revoca delle chiavi API). */
  const to030 = (db: DatabaseSync) => {
    db.exec('PRAGMA foreign_keys = OFF');
    for (const t of ['restore_holds', 'restore_finalizations', 'community_reward_redemptions', 'community_reward_links', 'community_inventory_moves', 'community_inventory_ops', 'community_inventory', 'community_inventory_items', 'community_presence', 'community_live', 'bridge_devices', 'bridge_pairings']) db.exec(`DROP TABLE ${t}`);
    db.exec('DROP INDEX idx_api_keys_revoked; ALTER TABLE api_keys DROP COLUMN revoked_at');
    db.exec('DROP INDEX points_ledger_time; DROP INDEX points_ledger_user_time');
    const later = ['core/0011_restore_safety', 'community/0002_presence', 'community/0003_inventory', 'community/0004_channel_rewards', 'bridge/0001_desktop_bridge', 'extapi/0002_key_revocation', 'automation/0006_ledger_history_index'];
    for (const id of later) expect(Number(db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(id).changes), id).toBe(1);
  };

  /** Backup vero (cifrato) di un database con lo schema della 0.3.0, preparato sopra l'installazione corrente. */
  async function staged030(change: (db: DatabaseSync) => void = () => {}) {
    const dir = fresh();
    const old = join(root, `v030-${++seq}`);
    cpSync(dir, old, { recursive: true });
    renameSync(file(old, 'pending.db'), live(old));
    for (const s of ['-wal', '-shm']) rmSync(live(old) + s, { force: true });
    sql(live(old), (db) => (to030(db), change(db)));
    cancelRestore(dir);
    const log = createLogger({ level: 'silent' });
    const db = new Database(live(old));
    const keys = new KeyManager({ dataDir: old, db, log });
    keys.open();
    try {
      const { data, header } = await createBackup({ db, keys, appVersion: '0.3.0', tmpDir: join(old, 'tmp') });
      expect(header.migrations).not.toContain('community/0003_inventory');
      const known = sql(live(dir), (x) => new Set((x.prepare('SELECT id FROM schema_migrations').all() as { id: string }[]).map((r) => r.id)));
      expect(stageRestore({ dataDir: dir, buf: data, keys, knownMigrations: known }).restorable).toBe(true);
    } finally {
      db.close();
    }
    return dir;
  }

  it('backup 0.3.0, precedente a Bridge, Inventory e Channel Points: migrazioni, poi finalizzazione', async () => {
    const dir = await staged030();
    await expectCompleted(dir, {}, { bridges: 0 });
  });

  it('backup 0.3.0 con cronologia: la derivata di una sospesa si sospende, una sessione senza alcuna prova non si dichiara libera', async () => {
    const dir = await staged030((db) => {
      const def = JSON.stringify({ id: 'codice', name: 'codice', group: '', enabled: true, queueId: 'default', concurrent: false, alwaysRun: false, random: false, maxAttempts: 1, retryDelayMs: 0, onError: 'stop', timeoutMs: 5000, subActions: [{ id: 'n', type: 'core.script', enabled: true, params: { code: '1' } }] });
      db.prepare("INSERT INTO automation_actions (id, name, enabled, def, created_at, updated_at) VALUES ('codice', 'codice', 1, ?, 'x', 'x')").run(def);
      const add = db.prepare("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, source, args, queued_at, finished_at) VALUES (?, ?, 'n', 'default', ?, ?, '{}', 1, ?)");
      for (const [id, act, status, source] of [['V', 'codice', 'queued', 'manual:admin'], ['V2', 'codice', 'done', 'requeue:V'], ['S', 'codice', 'done', 'debug:admin'], ['altra', 'a1', 'done', 'debug:admin'], ['libera', 'codice', 'done', 'manual:admin']] as const) add.run(id, act, status, source, status === 'done' ? Date.now() : null);
    });
    const { s } = await expectCompleted(dir, {}, { bridges: 0, holds: 3 });
    expect(s.details[0]).toMatchObject({ runsHeld: 1, runsDerivedHeld: 2, runsDerivedIndeterminate: 1 });
    expect(sql(live(dir), (db) => [db.prepare('SELECT ref, reason FROM restore_holds ORDER BY ref').all().map((h) => [h.ref, h.reason]), db.prepare('PRAGMA foreign_key_check').all()])).toEqual([[['S', 'run_derived_unknown'], ['V', 'run_direct_unknown'], ['V2', 'run_derived']], []]);
  });

  it('arresto tra le migrazioni e la finalizzazione: il marker riconosce ancora il database', async () => {
    const dir = await staged030();
    await killed(dir, { on: 'run', match: 'INTO schema_migrations.*community/0004', when: 'after' });
    await killed(dir, { on: 'run', match: '^DELETE FROM sessions ""$', when: 'before' });
    expectProtected(dir, 0);
    await expectCompleted(dir, {}, { bridges: 0 });
  });

  it('migrazione fallita prima della finalizzazione: bloccato, marker conservato, poi si completa', async () => {
    const dir = await staged030((db) => db.exec('CREATE TABLE restore_holds (x)'));
    const r = await boot(dir);
    expect(r.blocked!.message).toContain('already exists');
    expect(r.steps).toEqual([]);
    expect(has(dir, 'pending.json')).toBe(false);
    expect(has(dir, 'finalize.json')).toBe(true);
    expect(state(dir)).toMatchObject({ sessions: 1, audits: 0, finalizations: [], run: 'queued' });
    sql(live(dir), (db) => db.exec('DROP TABLE restore_holds'));
    await expectCompleted(dir, {}, { bridges: 0 });
  });

  it('stesso backup ripristinato due volte: due identità, revoche ripetute per la seconda operazione', async () => {
    const dir = fresh();
    const first = (await expectCompleted(dir)).s.finalizations[0]!;
    const s = await startServer({ dataDir: dir });
    try {
      const again = await login(s.base);
      // Marker del ripristino precedente ancora presente: non si sovrascrive.
      writeFileSync(file(dir, 'finalize.json'), 'residuo');
      const h = { cookie: again.cookie, 'x-csrf-token': again.csrf };
      await fetch(`${s.base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { ...h, 'content-type': 'application/octet-stream' }, body: new Uint8Array(backup) });
      const refused = await call<{ message: string }>(s.base, again, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
      expect(refused.status).toBe(400);
      expect(refused.body.message).toContain('riavvia StreamForge');
      expect(has(dir, 'pending.json')).toBe(false);
      expect(readFileSync(file(dir, 'finalize.json'), 'utf8')).toBe('residuo');
      rmSync(file(dir, 'finalize.json'));
      await stageOnline(s.base, again);
    } finally {
      await s.close();
    }
    const second = (await expectCompleted(dir)).s.finalizations[0]!;
    expect(second.restore_id).not.toBe(first.restore_id);
    expect(second.backup_created_at).toBe(first.backup_created_at);
  });
});

describe.concurrent('protocollo 4: derivate, contrassegni e timer', () => {
  const E1 = JSON.stringify({ rewardId: 'rw', redemptionId: 'E1', broadcasterId: '1' });
  /** Un riscatto in coda (`A`), un suo Riesegui concluso (`B`), un riscatto innocuo in coda, uno scatto in attesa e un timer a scatto singolo. */
  const seed4 = (db: DatabaseSync) => {
    const def = (id: string, type: string, params = {}) =>
      JSON.stringify({ id, name: id, group: '', enabled: true, queueId: 'default', concurrent: false, alwaysRun: false, random: false, maxAttempts: 1, retryDelayMs: 0, onError: 'stop', timeoutMs: 5000, subActions: [{ id: 'n', type, enabled: true, params }] });
    for (const [id, type] of [['premio', 'community.channel_reward'], ['innocua', 'core.log']] as const) db.prepare("INSERT INTO automation_actions (id, name, enabled, def, created_at, updated_at) VALUES (?, ?, 1, ?, 'x', 'x')").run(id, id, def(id, type, type === 'core.log' ? { message: 'x' } : {}));
    db.prepare("INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, user_id, user_login, user_display_name, data) VALUES ('E1', 'twitch', 'channel_points', 'E1', '2026-01-01T00:00:00Z', ?, '7', 'u', 'U', ?)").run(new Date().toISOString(), E1);
    db.prepare("INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, data) VALUES ('T', 'system', 'timer', 'T', '2026-01-01T00:00:00Z', ?, '{\"timerId\":\"uno\"}')").run(new Date().toISOString());
    db.exec("INSERT INTO event_deliveries VALUES ('T', 'automation.engine', 'pending', 0, 0, NULL, 1)");
    const ref = JSON.stringify({ __eventRef: { eventId: 'E1', runId: 'A' }, __actor: 'twitch:u' });
    const add = db.prepare("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, source, args, queued_at, started_at, finished_at) VALUES (?, ?, 'n', 'default', ?, ?, ?, 1, ?, ?)");
    add.run('A', 'premio', 'queued', 'event:E1:t', ref, null, null);
    add.run('B', 'premio', 'done', 'requeue:A', ref, 1, Date.now());
    add.run('C', 'innocua', 'queued', 'event:E1:t2', ref, null, null);
    db.prepare("INSERT INTO automation_timers (id, def) VALUES ('uno', ?)").run(JSON.stringify({ id: 'uno', name: 'uno', enabled: true, repeat: false, intervalSec: 3600, minMessages: 0 }));
  };
  function look(dir: string) {
    const copy = join(root, `g${++seq}`);
    mkdirSync(copy);
    for (const x of ['', '-wal', '-shm']) if (existsSync(live(dir) + x)) cpSync(live(dir) + x, live(copy) + x);
    return sql(live(copy), (db) => {
      const one = (q: string) => Object.values(db.prepare(q).get() ?? {})[0] ?? null;
      const mark = (q: string) => JSON.parse(String(one(q))) as unknown;
      return {
        holds: db.prepare("SELECT ref, reason FROM restore_holds WHERE kind = 'run' ORDER BY ref").all().map((h) => `${String(h.ref)}:${String(h.reason)}`),
        status: Object.fromEntries(db.prepare("SELECT id, status FROM automation_runs WHERE id IN ('A', 'B', 'C')").all().map((r) => [r.id, r.status])),
        marks: [mark("SELECT args -> '$.__restored' FROM automation_runs WHERE id = 'C'"), mark("SELECT data -> '$.__restored' FROM events WHERE id = 'T'"), mark("SELECT def -> '$.__restored' FROM automation_timers WHERE id = 'uno'")],
        tick: one("SELECT status FROM event_deliveries WHERE event_id = 'T' AND subscriber = 'automation.engine'"),
        foreignKeys: db.prepare('PRAGMA foreign_key_check').all().length,
      };
    });
  }
  const loaded = (seedIt = seed4) => {
    const dir = fresh();
    sql(file(dir, 'pending.db'), seedIt);
    return dir;
  };
  const NOTHING = { holds: [], status: { A: 'queued', B: 'done', C: 'queued' }, marks: [null, null, null], tick: 'pending', foreignKeys: 0 };
  function expectAll(dir: string, over = {}) {
    const mark = { v: 1, ids: [state(dir)!.finalizations.at(-1)!.restore_id] };
    expect(look(dir)).toEqual({ holds: ['A:run_redemption', 'B:run_derived'], status: { A: 'interrupted', B: 'done', C: 'done' }, marks: [mark, mark, mark], tick: 'done', foreignKeys: 0, ...over });
  }

  const stops: [string, Rule][] = [
    ['derivata sospesa, esecuzioni non ancora contrassegnate', { on: 'run', match: "INTO restore_holds [^]*'run'[^]*run_derived", when: 'after' }],
    ['esecuzione contrassegnata, scatti non ancora', { on: 'run', match: '^UPDATE automation_runs SET args = json_set', when: 'after' }],
    ['scatto contrassegnato, timer non ancora', { on: 'run', match: '^UPDATE events SET data = json_set', when: 'after' }],
    ['timer contrassegnato, prima dell’audit', { on: 'run', match: 'automation_timers[^]*__restored', when: 'after' }],
    ['dopo l’audit, prima del commit', { on: 'run', match: 'backup\\.restored', when: 'after' }],
  ];
  for (const [name, rule] of stops) {
    it(`SIGKILL reale — ${name}: tutto annullato, il riavvio completa una volta sola`, async () => {
      const dir = loaded();
      await killed(dir, rule);
      expect(state(dir)).toMatchObject({ ...UNTOUCHED, holds: 0 });
      expect(look(dir)).toEqual(NOTHING);
      expect(has(dir, 'finalize.json')).toBe(true);
      const { s } = await expectCompleted(dir, {}, { holds: 2 });
      expect(s.details[0]).toMatchObject({ runsHeld: 1, runsDerivedHeld: 1, runsDerivedIndeterminate: 0, runsRestricted: 2, timersRestricted: 1, timerEventsRestricted: 1 });
      expectAll(dir);
    });
  }

  it('SIGKILL reale dopo il commit: tutto già su disco prima di ogni servizio, il riavvio non aggiunge nulla', async () => {
    const dir = loaded();
    await killed(dir, { on: 'commit', match: '' });
    expectAll(dir, { status: { A: 'interrupted', B: 'done', C: 'queued' }, tick: 'pending' });
    const r = await boot(dir);
    expect(r.steps, r.out.slice(-2000)).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
    expect(state(dir)).toMatchObject({ audits: 1, holds: 2, integrity: 'ok' });
    expectAll(dir);
  });

  it('riga con protocollo 3 e nessun marker: avvio normale, niente di retroattivo', async () => {
    const dir = fresh();
    cancelRestore(dir);
    sql(live(dir), (db) => {
      seed4(db);
      db.exec("INSERT INTO restore_finalizations VALUES ('vecchio', 3, 'b', '2026-01-01', '2026-01-02', 3, 4); DELETE FROM automation_runs WHERE id = 'A'");
    });
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(look(dir)).toMatchObject({ holds: [], marks: [null, null, null], status: { B: 'done', C: 'done' } });
    expect(state(dir)!.finalizations).toMatchObject([{ restore_id: 'vecchio', protocol: 3 }]);
  });

  it('backup che contiene già un ripristino con il protocollo 3: la sua sospensione basta a riconoscere le derivate', async () => {
    const dir = loaded((db) => {
      seed4(db);
      db.exec(`UPDATE automation_runs SET status = 'interrupted', finished_at = ${Date.now()} WHERE id = 'A';
        INSERT INTO restore_finalizations VALUES ('vecchio', 3, 'b', '2026-01-01', '2026-01-02', 3, 4);
        INSERT INTO restore_holds VALUES ('h', 'vecchio', 'run', 'A', 'run_redemption', '{}', '2026-01-01', NULL, NULL)`);
    });
    const r = await boot(dir);
    expect(r.steps, r.out.slice(-2000)).toEqual(['finalizzato', 'init', 'moduli', 'bus', 'integrazioni']);
    const s = state(dir)!;
    expect(s.finalizations.map((f) => f.protocol).sort()).toEqual([3, 5]);
    expect(s.details[0]).toMatchObject({ runsHeld: 0, runHoldsAlreadyActive: 1, runsDerivedHeld: 1 });
    expect(look(dir)).toMatchObject({ holds: ['A:run_redemption', 'B:run_derived'], foreignKeys: 0 });
    expect(s.integrity).toBe('ok');
  });

  it('procedura per un marker residuo: la versione che ha finalizzato conclude la pulizia da sola, e solo dopo si aggiorna', async () => {
    const dir = loaded();
    await killed(dir, { on: 'rm', match: 'finalize\\.json$', when: 'before' });
    expect(has(dir, 'finalize.json')).toBe(true);
    const was = look(dir);
    // Stessa versione: riconosce la propria registrazione, toglie il marker e non ripete nulla.
    expect((await boot(dir)).steps).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
    expect(has(dir, 'finalize.json')).toBe(false);
    // Senza marker un numero diverso non conta più: è ciò che trova la versione successiva.
    sql(live(dir), (db) => db.exec('UPDATE restore_finalizations SET protocol = 3'));
    const next = await boot(dir);
    expect(next.steps, next.out.slice(-2000)).toEqual(['init', 'moduli', 'bus', 'integrazioni']);
    expect(look(dir).holds).toEqual(was.holds);
    expect(state(dir)).toMatchObject({ audits: 1, integrity: 'ok' });
  });
});

describe('protocollo 5: chiavi API esterne', () => {
  // `sfk_<id>_<segreto>`: nel database c'è solo l'impronta della chiave intera.
  const KEY = (id: string) => `sfk_${id}_segreto-sintetico-${id}`;
  const add = (db: DatabaseSync, id: string, revoked: string | null = null) =>
    db.prepare("INSERT INTO api_keys (id, name, hash, scopes, created_at, revoked_at) VALUES (?, ?, ?, '[\"status:read\"]', '2026-01-01', ?)").run(id, id, createHash('sha256').update(KEY(id)).digest('hex'), revoked);
  const keys = (dir: string) => {
    const copy = join(root, `c${++seq}`);
    mkdirSync(copy);
    for (const x of ['', '-wal', '-shm']) if (existsSync(live(dir) + x)) cpSync(live(dir) + x, live(copy) + x);
    return sql(live(copy), (db) => Object.fromEntries(db.prepare('SELECT id, revoked_at FROM api_keys').all().map((r) => [String(r.id), r.revoked_at as string | null])));
  };
  const EARLIER = '2026-01-02T00:00:00.000Z';
  /** Nel backup: una chiave attiva, una attiva che poi è stata revocata (il backup non lo sa) e una già revocata. */
  const loaded = () => {
    const dir = fresh();
    sql(file(dir, 'pending.db'), (db) => {
      add(db, 'attiva');
      add(db, 'revocatadopo');
      add(db, 'gia', EARLIER);
    });
    sql(live(dir), (db) => add(db, 'revocatadopo', '2026-02-01T00:00:00.000Z'));
    return dir;
  };
  const status = (base: string, key: string) => fetch(`${base}/api/ext/v1/status`, { headers: { authorization: `Bearer ${key}` } }).then((r) => r.status);

  it('tutte revocate con le altre protezioni; quelle già revocate conservano la data; audit e log senza segreti', async () => {
    const dir = loaded();
    const { r, s } = await expectCompleted(dir);
    const at = String(s.finalizations[0]!.finalized_at);
    expect(keys(dir)).toEqual({ attiva: at, revocatadopo: at, gia: EARLIER });
    expect(s.finalizations[0]!.protocol).toBe(5);
    expect(s.details[0]!.apiKeysRevoked).toBe(2);
    for (const id of ['attiva', 'revocatadopo', 'gia']) for (const secret of [KEY(id), createHash('sha256').update(KEY(id)).digest('hex')]) expect(JSON.stringify(s.details) + r.out).not.toContain(secret);
  });

  for (const [name, rule] of [
    ['prima della revoca', { on: 'run', match: '^UPDATE api_keys SET revoked_at', when: 'before' }],
    ['dopo la revoca, prima del commit', { on: 'run', match: '^UPDATE api_keys SET revoked_at', when: 'after' }],
    ['dopo l’audit, prima del commit', { on: 'run', match: 'backup\\.restored', when: 'after' }],
  ] as [string, Rule][]) {
    it.concurrent(`SIGKILL reale — ${name}: tutto annullato, nessun servizio avviato, il riavvio revoca`, async () => {
      const dir = loaded();
      await killed(dir, rule);
      expect(state(dir)).toMatchObject(UNTOUCHED);
      expect(keys(dir)).toEqual({ attiva: null, revocatadopo: null, gia: EARLIER });
      const { s } = await expectCompleted(dir);
      expect(s.details[0]!.apiKeysRevoked).toBe(2);
    });
  }

  it('SIGKILL reale dopo il commit: già revocate prima di ogni servizio; una chiave nuova resta valida, anche dopo i riavvii', async () => {
    const dir = loaded();
    await killed(dir, { on: 'commit', match: '' });
    const after = keys(dir);
    expect(after.attiva).not.toBeNull();
    let fresh1 = '';
    for (let i = 0; i < 2; i++) {
      const s = await startServer({ dataDir: dir });
      try {
        if (!fresh1) {
          const admin = await login(s.base);
          const made = await call<{ key: string }>(s.base, admin, 'POST', '/api/v1/extapi/keys', { name: 'nuova', scopes: ['status:read'] });
          expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
          fresh1 = made.body.key;
        }
        expect(await Promise.all([KEY('attiva'), KEY('revocatadopo'), KEY('gia'), fresh1].map((k) => status(s.base, k)))).toEqual([401, 401, 401, 200]);
      } finally {
        await s.close();
      }
    }
    expect(keys(dir)).toMatchObject(after);
    expect(state(dir)).toMatchObject({ audits: 1 });
  });

  it('secondo ripristino dello stesso backup: le chiavi tornano attive nel backup e si revocano di nuovo', async () => {
    const dir = loaded();
    await expectCompleted(dir);
    const s = await startServer({ dataDir: dir });
    try {
      await stageOnline(s.base, await login(s.base));
    } finally {
      await s.close();
    }
    sql(file(dir, 'pending.db'), (db) => add(db, 'attiva'));
    const { s: again } = await expectCompleted(dir);
    expect(again.details[0]!.apiKeysRevoked).toBe(1);
    expect(keys(dir)).toEqual({ attiva: again.finalizations[0]!.finalized_at });
  });

  it('finalizzazione già conclusa con il protocollo 4: niente di retroattivo, le chiavi attive restano tali', async () => {
    const dir = fresh();
    cancelRestore(dir);
    sql(live(dir), (db) => {
      add(db, 'attiva');
      db.exec("INSERT INTO restore_finalizations VALUES ('vecchio', 4, 'b', '2026-01-01', '2026-01-02', 3, 4)");
    });
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(keys(dir)).toEqual({ attiva: null });
    expect(state(dir)!.finalizations).toMatchObject([{ restore_id: 'vecchio', protocol: 4 }]);
  });
});

describe('protocollo 5: webhook in entrata', () => {
  const TOKEN = (id: string) => `wh_segreto-sintetico-${id}`;
  const hash = (id: string) => createHash('sha256').update(TOKEN(id)).digest('hex');
  const add = (db: DatabaseSync, id: string, enabled = 1) => db.prepare("INSERT INTO webhooks (id, name, hash, hint, enabled, created_at) VALUES (?, ?, ?, ?, ?, '2026-01-01')").run(id, id, hash(id), TOKEN(id).slice(-4), enabled);
  const hooks = (dir: string) => {
    const copy = join(root, `w${++seq}`);
    mkdirSync(copy);
    for (const x of ['', '-wal', '-shm']) if (existsSync(live(dir) + x)) cpSync(live(dir) + x, live(copy) + x);
    return sql(live(copy), (db) => Object.fromEntries(db.prepare('SELECT id, name, hash, hint, enabled FROM webhooks').all().map(({ id, ...r }) => [String(id), { ...r }])));
  };
  const valid = (id: string, enabled = 1) => ({ name: id, hash: hash(id), hint: TOKEN(id).slice(-4), enabled });
  const revoked = (id: string) => ({ name: id, hash: `revoked:${id}`, hint: 'revocato', enabled: 0 });
  /** Nel backup: uno poi eliminato, uno ancora in uso e uno spento. */
  const loaded = () => {
    const dir = fresh();
    sql(file(dir, 'pending.db'), (db) => {
      add(db, 'eliminatodopo');
      add(db, 'inuso');
      add(db, 'spento', 0);
    });
    sql(live(dir), (db) => add(db, 'inuso'));
    return dir;
  };
  const BEFORE = { eliminatodopo: valid('eliminatodopo'), inuso: valid('inuso'), spento: valid('spento', 0) };
  const AFTER = { eliminatodopo: revoked('eliminatodopo'), inuso: revoked('inuso'), spento: revoked('spento') };
  const post = (base: string, path: string) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);

  it('gli indirizzi del backup non valgono più, neppure riattivando la riga; azioni collegate intatte; uno nuovo funziona anche dopo un riavvio', async () => {
    const dir = loaded();
    const def = JSON.stringify({ id: 'collegata', name: 'collegata', enabled: true, subActions: [] });
    sql(file(dir, 'pending.db'), (db) => db.prepare("INSERT INTO automation_actions (id, name, enabled, def, created_at, updated_at) VALUES ('collegata', 'collegata', 1, ?, '2026-01-01', '2026-01-01')").run(def));
    let path = '';
    for (let i = 0; i < 2; i++) {
      const s = await startServer({ dataDir: dir });
      try {
        const { db } = s.sf.ctx;
        db.run('UPDATE webhooks SET enabled = 1');
        for (const id of Object.keys(BEFORE)) expect(await post(s.base, `/hooks/${TOKEN(id)}`), id).toBe(404);
        expect(await post(s.base, '/hooks/revoked:inuso')).toBe(404);
        expect(db.get("SELECT COUNT(*) AS n FROM events WHERE platform = 'webhook'")).toMatchObject({ n: i });
        if (!path) path = (await call<{ path: string }>(s.base, await login(s.base), 'POST', '/api/v1/extapi/webhooks', { name: 'nuovo' })).body.path;
        expect(await post(s.base, path)).toBe(202);
        expect(db.get("SELECT def FROM automation_actions WHERE id = 'collegata'")).toMatchObject({ def });
      } finally {
        await s.close();
      }
    }
    expect(state(dir)).toMatchObject({ audits: 1 });
  });

  it('revocati con le altre protezioni: resta il nome per ricrearli; audit e log hanno solo il conteggio', async () => {
    const dir = loaded();
    const { r, s } = await expectCompleted(dir);
    expect(hooks(dir)).toEqual(AFTER);
    expect(s.finalizations[0]!.protocol).toBe(5);
    expect(s.details[0]!.webhooksRevoked).toBe(3);
    for (const id of Object.keys(BEFORE)) for (const secret of [TOKEN(id), hash(id), id]) expect(JSON.stringify(s.details) + r.out).not.toContain(secret);
  });

  for (const [name, rule] of [
    ['prima della revoca', { on: 'run', match: '^UPDATE webhooks SET enabled', when: 'before' }],
    ['dopo la revoca, prima del commit', { on: 'run', match: '^UPDATE webhooks SET enabled', when: 'after' }],
  ] as [string, Rule][]) {
    it.concurrent(`SIGKILL reale — ${name}: tutto annullato, nessun servizio avviato, il riavvio revoca`, async () => {
      const dir = loaded();
      await killed(dir, rule);
      expect(state(dir)).toMatchObject(UNTOUCHED);
      expect(hooks(dir)).toEqual(BEFORE);
      await expectCompleted(dir);
      expect(hooks(dir)).toEqual(AFTER);
    });
  }

  it.concurrent('SIGKILL reale dopo il commit: già revocati prima di ogni servizio, nulla si ripete', async () => {
    const dir = loaded();
    await killed(dir, { on: 'commit', match: '' });
    expect(hooks(dir)).toEqual(AFTER);
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).not.toBeNull();
    expect(state(dir)).toMatchObject({ audits: 1 });
    expect(hooks(dir)).toEqual(AFTER);
  });

  it.concurrent('errore SQL vero nella revoca: tutto annullato e avvio bloccato; tolta la causa si completa', async () => {
    const dir = loaded();
    sql(file(dir, 'pending.db'), (db) => db.exec("CREATE TRIGGER guasto BEFORE UPDATE ON webhooks BEGIN SELECT RAISE(ABORT, 'guasto'); END"));
    const r = await boot(dir);
    expect(r.ready).toBeNull();
    expect(state(dir)).toMatchObject(UNTOUCHED);
    expect(hooks(dir)).toEqual(BEFORE);
    sql(live(dir), (db) => db.exec('DROP TRIGGER guasto'));
    await expectCompleted(dir);
    expect(hooks(dir)).toEqual(AFTER);
  });

  it('secondo ripristino: si revocano quelli di nuovo validi; i già revocati non si contano due volte', async () => {
    const dir = loaded();
    await expectCompleted(dir);
    const s = await startServer({ dataDir: dir });
    try {
      await stageOnline(s.base, await login(s.base));
    } finally {
      await s.close();
    }
    sql(file(dir, 'pending.db'), (db) => {
      add(db, 'inuso');
      db.exec("INSERT INTO webhooks (id, name, hash, hint, enabled, created_at) VALUES ('gia', 'gia', 'revoked:gia', 'revocato', 0, '2026-01-01')");
    });
    const { s: again } = await expectCompleted(dir);
    expect(again.details[0]!.webhooksRevoked).toBe(1);
    expect(hooks(dir)).toEqual({ inuso: revoked('inuso'), gia: revoked('gia') });
  });

  it('finalizzazione già conclusa con il protocollo 4: niente di retroattivo', async () => {
    const dir = fresh();
    cancelRestore(dir);
    sql(live(dir), (db) => {
      add(db, 'inuso');
      db.exec("INSERT INTO restore_finalizations VALUES ('vecchio', 4, 'b', '2026-01-01', '2026-01-02', 3, 4)");
    });
    const r = await boot(dir);
    expect(r.ready, r.out.slice(-2000)).toMatchObject({ old: 200 });
    expect(hooks(dir)).toEqual({ inuso: valid('inuso') });
  });
});

describe('schema core/0011', () => {
  it('le sospensioni accettano solo tipi noti, valori piccoli e rilasci con autore', async () => {
    const dir = fresh();
    await expectCompleted(dir);
    sql(live(dir), (db) => {
      db.exec('PRAGMA foreign_keys = ON');
      const id = (db.prepare('SELECT restore_id AS id FROM restore_finalizations').get() as { id: string }).id;
      const add = (o: Record<string, string | null> = {}) => {
        const r = { id: String(++seq), restore_id: id, kind: 'run', ref: `x${seq}`, reason: 'restore_hold', previous: null, held_at: '2026-01-01', released_at: null, released_by: null, ...o };
        db.prepare(`INSERT INTO restore_holds (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`).run(...Object.values(r));
      };
      for (const kind of ['link', 'redemption', 'run', 'delivery']) add({ kind, ref: 'uguale', previous: '{"status":"queued"}' });
      add({ released_at: '2026-01-02', released_by: 'u1' });
      expect(() => add({ kind: 'altro' })).toThrow(/CHECK/);
      expect(() => add({ kind: 'run', ref: 'uguale' })).toThrow(/UNIQUE/);
      expect(() => add({ restore_id: 'inesistente' })).toThrow(/FOREIGN KEY/);
      expect(() => add({ released_at: '2026-01-02' })).toThrow(/CHECK/);
      expect(() => add({ previous: 'non json' })).toThrow(/CHECK/);
      expect(() => add({ previous: JSON.stringify('x'.repeat(1001)) })).toThrow(/CHECK/);
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM restore_holds WHERE kind = 'run' AND ref = 'x' AND released_at IS NULL").all() as { detail: string }[];
      expect(plan[0]!.detail).toContain('restore_holds_active');
    });
  });
});
