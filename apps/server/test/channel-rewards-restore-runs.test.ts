import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActionDef, SubActionNode } from '@streamforge/shared';
import { AuditLog } from '../src/core/audit.ts';
import { Database } from '../src/core/db/database.ts';
import { EventBus } from '../src/core/events/bus.ts';
import { createLogger } from '../src/core/logger.ts';
import { finalizeRestore, type RestoreIdentity } from '../src/core/restore-safety.ts';
import { ACTOR_ADMIN, AUTOMATION_SUBSCRIBER } from '../src/modules/automation/engine.ts';
import { AutomationStore } from '../src/modules/automation/store.ts';
import { automationSnapshot, reach, SCAN_MAX_NODES } from '../src/modules/community/channel-rewards-conflicts.ts';
import { holdAutomation, RESTORE_MAX_NODES, type AutomationHolds } from '../src/modules/community/channel-rewards-restore-runs.ts';
import { holdChannelRewards } from '../src/modules/community/channel-rewards-restore.ts';
import { cleanup, login, startServer, tempDir } from './helpers.ts';

// Step 4.6.2c.3.3b — quali esecuzioni e consegne si sospendono dopo un ripristino, e che cosa riparte come prima. SQLite vero, con lo schema
// completo, e `finalizeRestore` vera. Solo l'ultimo gruppo avvia StreamForge. Arresti reali, backup e marker: restore-safety.test.ts.

const root = tempDir('sf-rewards-runs-');
const template = join(root, 'template');
const log = createLogger({ level: 'silent' });
let seq = 0;
const opened: Database[] = [];

beforeAll(async () => {
  const s = await startServer({ dataDir: template });
  await login(s.base);
  await s.close();
}, 20_000);
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.unstubAllGlobals();
});
afterAll(() => cleanup(root));

type Row = Record<string, unknown>;
const rows = (db: Database, sql: string): Row[] => db.all<Row>(sql).map((r) => ({ ...r }));
const insert = (db: Database, table: string, r: Row) => db.run(`INSERT INTO ${table} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, Object.values(r) as never);
function dump(db: Database, except: string[] = []): Record<string, Row[]> {
  const names = rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => String(r.name)).filter((n) => !except.includes(n));
  return Object.fromEntries(names.map((n) => [n, rows(db, `SELECT * FROM ${n}`)]));
}

const node = (type: string, params: Row = {}, more: Partial<SubActionNode> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params, ...more });
const STATUS = () => node('twitch.redemption_status', { status: 'FULFILLED' });
const REWARD = () => node('community.channel_reward');
const LOG = () => node('core.log', { message: 'x' });
const action = (db: Database, id: string, subActions: SubActionNode[], more: Partial<ActionDef> = {}) =>
  new AutomationStore(db).saveAction({ id, name: id, group: '', enabled: true, queueId: 'default', concurrent: false, alwaysRun: false, random: false, maxAttempts: 3, retryDelayMs: 0, onError: 'stop', timeoutMs: 5000, subActions, ...more } as ActionDef);

const FULL = { rewardId: 'rw', redemptionId: 'rd', rewardTitle: 'T', broadcasterId: '123' };
const event = (db: Database, id: string, data: Row = FULL, o: Row = {}) =>
  insert(db, 'events', { id, platform: 'twitch', type: 'channel_points', source_id: id, occurred_at: '2026-01-01T00:00:00Z', received_at: '2026-01-01T00:00:00Z', user_id: '7', user_login: 'u', user_display_name: 'U', data: JSON.stringify(data), is_test: 0, ...o });
const delivery = (db: Database, eventId: string, o: Row = {}) => insert(db, 'event_deliveries', { event_id: eventId, subscriber: AUTOMATION_SUBSCRIBER, status: 'pending', attempts: 2, next_attempt_at: 5, last_error: null, updated_at: 1, ...o });
const from = (eventId: string, more: Row = {}) => ({ __eventRef: { eventId, runId: 'prima' }, __actor: 'twitch:u', ...more });
const ADMIN = { __eventRef: { eventId: null, runId: 'prima' }, __actor: ACTOR_ADMIN };
const run = (db: Database, id: string, o: Row = {}) =>
  insert(db, 'automation_runs', { id, action_id: 'premio', action_name: 'nome', queue_id: 'default', status: 'queued', attempt: 1, source: `event:E:${id}`, args: JSON.stringify(from('E')), log: '["riga"]', steps: 0, queued_at: 1000, not_before: 0, started_at: o.status === 'running' ? 2000 : null, trace: '[]', ...o });
const args = (v: Row) => JSON.stringify(v);

/** Database con lo schema completo, un riscatto autentico (`E`) e quattro azioni. */
function open(): { db: Database; dir: string } {
  const dir = join(root, `d${++seq}`);
  mkdirSync(join(dir, 'restore'), { recursive: true });
  mkdirSync(join(dir, 'keys'));
  cpSync(join(template, 'streamforge.db'), join(dir, 'streamforge.db'));
  writeFileSync(join(dir, 'restore', 'finalize.json'), '{}');
  const db = new Database(join(dir, 'streamforge.db'));
  opened.push(db);
  event(db, 'E');
  action(db, 'premio', [REWARD()]);
  action(db, 'stato', [STATUS()]);
  action(db, 'innocua', [LOG()]);
  action(db, 'codice', [node('core.script', { code: '1' })]);
  return { db, dir };
}

type Details = AutomationHolds & Row;
/** La finalizzazione vera, composta come in app.ts. */
function restore(db: Database, dir: string, restoreId = 'r1', maxNodes?: number): Details {
  const m: RestoreIdentity = { restoreId, stagedAt: '2026-01-02', backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', migrations: 1, binding: `b-${restoreId}` } as never;
  const bus = new EventBus({ db, log } as never);
  finalizeRestore(db, dir, m, {
    log,
    audit: new AuditLog(db),
    revokeSessions: () => db.run('DELETE FROM sessions').changes,
    revokeBridgeDevices: () => 0,
    hold: (id, at) => ({ ...holdChannelRewards(db, id, at), ...holdAutomation(db, new AutomationStore(db), (e) => bus.getEvent(e), id, at, maxNodes) }),
  });
  const mine = rows(db, "SELECT details FROM audit_log WHERE action = 'backup.restored'").map((r) => JSON.parse(String(r.details)) as Details).filter((d) => d.restoreId === restoreId);
  expect(mine).toHaveLength(1);
  return mine[0]!;
}
const holds = (db: Database, where = '1') => rows(db, `SELECT * FROM restore_holds WHERE ${where} ORDER BY kind, ref, held_at, id`);
const reasons = (db: Database) => Object.fromEntries(holds(db, "kind = 'run'").map((h) => [h.ref, h.reason]));
const status = (db: Database) => Object.fromEntries(rows(db, 'SELECT id, status FROM automation_runs').map((r) => [r.id, r.status]));
const NONE = { runsHeld: 0, runsIndeterminate: 0, runHoldsAlreadyActive: 0, runAnomalies: 0, runsUnchanged: 0, deliveriesHeld: 0, deliveryHoldsAlreadyActive: 0, deliveryAnomalies: 0, deliveriesUnchanged: 0 };
const REASON = 'Sospesa dopo il ripristino di un backup';

describe('esecuzioni: stati', () => {
  it('in coda e in corso si fermano; concluse, annullate e interrotte restano identiche', () => {
    const { db, dir } = open();
    run(db, 'coda');
    run(db, 'corso', { status: 'running', error: 'errore di prima' });
    for (const s of ['done', 'failed', 'cancelled', 'interrupted']) run(db, s, { status: s, finished_at: 3000 });
    const before = rows(db, 'SELECT * FROM automation_runs ORDER BY id');
    expect(restore(db, dir)).toMatchObject({ ...NONE, runsHeld: 2 });
    const at = Date.parse(String(holds(db)[0]!.held_at));
    for (const [i, r] of rows(db, 'SELECT * FROM automation_runs ORDER BY id').entries()) {
      const was = before[i]!;
      if (r.id !== 'coda' && r.id !== 'corso') expect(r).toEqual(was);
      else expect(r).toEqual({ ...was, status: 'interrupted', finished_at: at, error: r.error });
    }
    expect(db.get("SELECT error FROM automation_runs WHERE id = 'corso'")!.error).toMatch(new RegExp(`^${REASON}.*\\. Errore precedente: errore di prima$`));
    expect(db.get("SELECT error FROM automation_runs WHERE id = 'coda'")!.error).not.toContain('Errore precedente');
    expect(Object.keys(reasons(db)).sort()).toEqual(['coda', 'corso']);
  });

  it('tentativo futuro, annullamento, tentativi e date: `previous` li riporta e la riga li conserva, senza copiare argomenti', () => {
    const { db, dir } = open();
    const future = Date.now() + 3_600_000;
    run(db, 'futuro', { source: 'retry:x', attempt: 2, not_before: future });
    run(db, 'annullata', { status: 'running', args: args(from('E', { __cancelRequested: true, privato: 'SEGRETO-SINTETICO' })) });
    run(db, 'falsa', { args: args(from('E', { __cancelRequested: 'true' })) });
    const before = rows(db, 'SELECT id, args, log, trace, attempt, not_before, started_at, queued_at, steps FROM automation_runs ORDER BY id');
    expect(restore(db, dir)).toMatchObject({ runsHeld: 3 });
    expect(rows(db, 'SELECT id, args, log, trace, attempt, not_before, started_at, queued_at, steps FROM automation_runs ORDER BY id')).toEqual(before);
    expect(Object.fromEntries(holds(db).map((h) => [h.ref, JSON.parse(String(h.previous))]))).toEqual({
      futuro: { status: 'queued', attempt: 2, notBefore: future, startedAt: null, mode: 'real', cancelRequested: false },
      annullata: { status: 'running', attempt: 1, notBefore: 0, startedAt: 2000, mode: 'real', cancelRequested: true },
      falsa: { status: 'queued', attempt: 1, notBefore: 0, startedAt: null, mode: 'real', cancelRequested: false },
    });
    expect(JSON.stringify(holds(db))).not.toContain('SEGRETO');
  });

  it('coda in pausa, azione sempre eseguita e azione spenta: contano la provenienza e gli effetti, non la coda', () => {
    const { db, dir } = open();
    action(db, 'sempre', [REWARD()], { alwaysRun: true });
    action(db, 'spenta', [STATUS()], { enabled: false });
    insert(db, 'automation_queues', { id: 'ferma', name: 'ferma', paused: 1 });
    run(db, 'pausa', { queue_id: 'ferma' });
    run(db, 'sempre', { action_id: 'sempre' });
    run(db, 'spenta', { action_id: 'spenta', source: 'action:x' });
    restore(db, dir);
    expect(reasons(db)).toEqual({ pausa: 'run_redemption', sempre: 'run_redemption', spenta: 'run_redemption' });
  });
});

describe('esecuzioni: provenienza', () => {
  // `null`: riparte come prima. Tutte con un'azione che consegna un riscatto.
  const cases: [string, Row, string | null][] = [
    ['riscatto autentico e completo', {}, 'run_redemption'],
    ['tentativo dello stesso riscatto', { source: 'retry:x' }, 'run_redemption'],
    ['azione figlia accodata', { source: 'action:x' }, 'run_redemption'],
    ['Riesegui di un riscatto', { source: 'requeue:x' }, 'run_redemption'],
    ['riscatto senza canale', { args: args(from('SENZA')) }, null],
    ['evento di prova', { args: args(from('PROVA')) }, null],
    ['altro tipo di evento Twitch', { args: args(from('CHEER')) }, null],
    ['altra piattaforma', { args: args({ ...from('KICK'), __actor: 'kick:u' }) }, null],
    ['evento derivato da StreamForge', { args: args(from('DERIVATO')) }, null],
    ['evento non più presente', { args: args(from('ASSENTE')) }, null],
    ['spettatore diverso da quello dell’evento', { args: args({ ...from('E'), __actor: 'twitch:altro' }) }, null],
    ['identità mancante', { args: args({ __eventRef: { eventId: 'E', runId: 'x' } }) }, null],
    ['storica, senza riferimento all’evento', { args: '{}' }, null],
    ['storica, con un `eventId` riscrivibile', { args: args({ eventId: 'E', __actor: 'twitch:u' }) }, null],
    ['riferimento non valido', { args: args({ __eventRef: 'E', __actor: 'twitch:u' }) }, null],
    ['avvio dalla Dashboard', { source: 'manual:admin', args: args(ADMIN) }, 'run_direct'],
    ['avvio da API', { source: 'api:chiave', args: args(ADMIN) }, 'run_direct'],
    ['avvio diretto storico, senza identità', { source: 'manual:admin', args: '{}' }, 'run_direct'],
    ['figlia di un avvio diretto', { source: 'action:x', args: args(ADMIN) }, 'run_direct'],
    ['avvio diretto con l’identità di uno spettatore', { source: 'manual:admin', args: args({ ...ADMIN, __actor: 'twitch:u' }) }, null],
    ['premio del negozio', { source: 'community:op', args: args({ ...ADMIN, __actor: 'twitch:u' }) }, null],
    ['premio del negozio storico', { source: 'community:op', args: '{}' }, null],
  ];
  const seedEvents = (db: Database) => {
    event(db, 'SENZA', { ...FULL, broadcasterId: undefined });
    event(db, 'PROVA', FULL, { is_test: 1 });
    event(db, 'CHEER', { bits: 5 }, { type: 'cheer' });
    event(db, 'KICK', FULL, { platform: 'kick' });
    event(db, 'DERIVATO', { ...FULL, __origin: { kind: 'streamforge', source: 'action', chain: 0, root: 'event:E' } });
  };
  for (const state of ['queued', 'running'] as const) {
    it(`${state}: ${cases.length} origini, sospese solo quelle che CP9 e la consegna accettano`, () => {
      const { db, dir } = open();
      seedEvents(db);
      for (const [name, o] of cases) run(db, name, { source: `event:${name}:t`, ...o, status: state, started_at: state === 'running' ? 2000 : null });
      const counts = restore(db, dir);
      const got = reasons(db);
      const now = status(db);
      for (const [name, , reason] of cases) {
        expect(got[name] ?? null, name).toBe(reason);
        expect(now[name], name).toBe(reason ? 'interrupted' : state);
      }
      const held = cases.filter((c) => c[2]).length;
      expect(counts).toMatchObject({ ...NONE, runsHeld: held, runsUnchanged: cases.length - held });
    });
  }

  it('debugger: reale e ignoto sospesi, con la modalità vera; la simulazione verificata resta com’è', () => {
    const { db, dir } = open();
    const debug = (id: string, mode: Row, o: Row = {}) => run(db, id, { source: 'debug:admin', queue_id: '__debug', status: 'running', args: args(mode), ...o });
    debug('reale', { __executionMode: 'real' });
    debug('ignoto', {});
    debug('simulato', { __executionMode: 'simulated' });
    debug('contraddittorio', { __executionMode: 'real' }, { trace: JSON.stringify([['n', 1, 1, 'x', 'simulated']]) });
    // Le chiavi riservate scritte in una sessione del debugger non la fanno passare per un riscatto o per uno spettatore.
    debug('camuffato', { __executionMode: 'real', ...from('E') });
    expect(restore(db, dir)).toMatchObject({ ...NONE, runsHeld: 4, runsUnchanged: 1 });
    expect(reasons(db)).toEqual({ reale: 'run_direct', ignoto: 'run_direct', contraddittorio: 'run_direct', camuffato: 'run_direct' });
    expect(Object.fromEntries(holds(db).map((h) => [h.ref, (JSON.parse(String(h.previous)) as Row).mode]))).toEqual({ reale: 'real', ignoto: 'unknown', contraddittorio: 'unknown', camuffato: 'real' });
    expect(status(db).simulato).toBe('running');
  });

  it('vecchio Riesegui di una simulazione, mai avviato: sospeso con la modalità dell’origine, mai come reale', () => {
    const { db, dir } = open();
    run(db, 'sim', { source: 'debug:admin', queue_id: '__debug', status: 'done', finished_at: 3000, args: args({ __executionMode: 'simulated' }) });
    run(db, 'figlia', { source: 'requeue:sim', args: args(ADMIN) });
    restore(db, dir);
    expect(JSON.parse(String(holds(db, "ref = 'figlia'")[0]!.previous))).toMatchObject({ mode: 'simulated' });
    expect(new AutomationStore(db).run('figlia')).toMatchObject({ mode: 'simulated' });
  });
});

describe('esecuzioni: che cosa può raggiungere l’azione', () => {
  const call = (actionId: unknown, wait = true) => node('core.run_action', { actionId, wait });
  // [azione da eseguire, altre azioni, motivo in coda]; in corso `no` diventa indeterminato (F2).
  const cases: [string, SubActionNode[] | null, [string, SubActionNode[], Partial<ActionDef>?][], 'yes' | 'no' | 'unknown'][] = [
    ['consegna', [REWARD()], [], 'yes'],
    ['stato su Twitch', [STATUS()], [], 'yes'],
    ['solo registro', [LOG()], [], 'no'],
    ['vuota', [], [], 'no'],
    ['sotto-azione spenta', [{ ...REWARD(), enabled: false }], [], 'no'],
    ['in un ramo', [node('core.if', {}, { children: [LOG()], elseChildren: [REWARD()] })], [], 'yes'],
    ['in rami paralleli', [node('core.parallel', {}, { children: [LOG(), node('core.group', {}, { children: [STATUS()] })] })], [], 'yes'],
    ['azione chiamata', [call('f1')], [['f1', [REWARD()]]], 'yes'],
    ['azione accodata e spenta', [call('f2', false)], [['f2', [REWARD()], { enabled: false }]], 'yes'],
    ['macro', [node('core.call_macro', { macroId: 'm1' })], [['m1', [STATUS()], { kind: 'macro' } as never]], 'yes'],
    ['macro mancante', [node('core.call_macro', { macroId: 'manca' })], [], 'unknown'],
    ['azione chiamata per nome', [call('Innocua')], [], 'unknown'],
    ['azione chiamata inesistente', [call('manca')], [], 'unknown'],
    ['bersaglio dinamico', [call('%scelta%')], [], 'unknown'],
    ['script', [node('core.script', { code: '1' })], [], 'unknown'],
    ['richiesta di rete', [node('net.fetch', { url: 'http://127.0.0.1:9' })], [], 'unknown'],
    ['evento personalizzato', [node('core.trigger_custom_event', { name: 'x' })], [], 'unknown'],
    ['acquisto dal negozio', [node('community.buy', { rewardId: 'x' })], [], 'unknown'],
    ['ciclo di azioni', [call('c1')], [['c1', [call('ciclo di azioni'), LOG()]]], 'no'],
    ['azione eliminata', null, [], 'unknown'],
  ];
  for (const state of ['queued', 'running'] as const) {
    it(`${state}: ${cases.length} definizioni`, () => {
      const { db, dir } = open();
      for (const [name, subs, others] of cases) {
        for (const [id, s, more] of others) action(db, id, s, more);
        if (subs) action(db, name, subs);
        run(db, name, { action_id: name, status: state, started_at: state === 'running' ? 2000 : null });
        run(db, `${name} (diretta)`, { action_id: name, source: 'manual:admin', args: args(ADMIN), status: state, started_at: state === 'running' ? 2000 : null });
      }
      const counts = restore(db, dir);
      const got = reasons(db);
      const want = (r: 'yes' | 'no' | 'unknown', kind: string) => (r === 'yes' ? kind : r === 'no' && state === 'queued' ? undefined : `${kind}_unknown`);
      for (const [name, , , r] of cases) {
        expect(got[name], name).toBe(want(r, 'run_redemption'));
        expect(got[`${name} (diretta)`], name).toBe(want(r, 'run_direct'));
      }
      const values = Object.values(got).map(String);
      expect(counts).toMatchObject({ ...NONE, runsHeld: values.length, runsIndeterminate: values.filter((v) => v.endsWith('_unknown')).length, runsUnchanged: cases.length * 2 - values.length });
    });
  }

  it('azione modificata prima del ripristino: conta la definizione salvata; quella innocua in coda riparte (limite F4)', () => {
    const { db, dir } = open();
    run(db, 'a', { action_id: 'innocua' });
    run(db, 'b', { action_id: 'stato' });
    action(db, 'stato', [LOG()]);
    expect(restore(db, dir)).toMatchObject({ ...NONE, runsUnchanged: 2 });
    // Dopo il riavvio l'azione cambia: l'esecuzione non è sospesa, e nessuno lo rileva. Prerequisito bloccante di .3.4.
    action(db, 'innocua', [REWARD()]);
    expect(status(db)).toEqual({ a: 'queued', b: 'queued' });
    expect(holds(db)).toEqual([]);
  });

  it('tetto complessivo dell’analisi raggiunto: ciò che resta è indeterminato e si sospende, senza errori', () => {
    const { db, dir } = open();
    for (const id of ['x1', 'x2', 'x3']) {
      action(db, id, Array.from({ length: 6 }, LOG));
      run(db, id, { action_id: id });
    }
    const counts = restore(db, dir, 'r1', 8);
    expect(counts.runsHeld).toBe(2);
    expect(counts).toMatchObject({ runsIndeterminate: 2, runsUnchanged: 1 });
  });

  it('definizioni malformate: indeterminate, si sospendono senza annullare la finalizzazione', () => {
    const { db, dir } = open();
    // Lo schema ammette solo JSON valido: qui è valido, ma non è la definizione di un'azione.
    const broken: Record<string, string> = { vuota: '{}', 'senza passi': '{"id":"senza passi","name":"a"}', 'passo nullo': '{"id":"passo nullo","name":"b","subActions":[null]}', 'senza parametri': '{"id":"senza parametri","name":"c","subActions":[{"id":"n","type":"core.run_action","enabled":true}]}' };
    for (const [id, def] of Object.entries(broken)) {
      action(db, id, [LOG()]);
      db.run('UPDATE automation_actions SET def = ? WHERE id = ?', [def, id]);
      run(db, id, { action_id: id });
    }
    action(db, 'chiama', [node('core.run_action', { actionId: 'passo nullo', wait: true })]);
    run(db, 'chiama', { action_id: 'chiama' });
    run(db, 'sana', { action_id: 'innocua' });
    expect(restore(db, dir)).toMatchObject({ ...NONE, runsHeld: 5, runsIndeterminate: 5, runsUnchanged: 1 });
    expect(status(db).sana).toBe('queued');
  });

  it('tetto di 50.000 nodi per azione: uno in più è indeterminato, e le altre azioni si analizzano ancora', () => {
    expect([SCAN_MAX_NODES, RESTORE_MAX_NODES]).toEqual([50_000, 2_000_000]);
    const { db, dir } = open();
    const step = LOG();
    action(db, 'giusta', Array.from({ length: SCAN_MAX_NODES }, () => step));
    action(db, 'enorme', Array.from({ length: SCAN_MAX_NODES + 1 }, () => step));
    for (const id of ['giusta', 'enorme', 'innocua']) run(db, id, { action_id: id });
    expect(restore(db, dir)).toMatchObject({ ...NONE, runsHeld: 1, runsIndeterminate: 1, runsUnchanged: 2 });
    expect(reasons(db)).toEqual({ enorme: 'run_redemption_unknown' });
  });

  it('D-86 non cambia: senza tipi indicati `reach` cerca solo `twitch.redemption_status`', () => {
    const { db } = open();
    const snap = automationSnapshot(new AutomationStore(db));
    const found = (id: string, types?: ReadonlySet<string>) => [...reach(snap, [id], { nodes: 100 }, true, types).managers];
    expect([found('premio'), found('stato')]).toEqual([[], ['stato']]);
    expect(found('premio', new Set(['community.channel_reward']))).toEqual(['premio']);
    expect(found('stato', new Set(['community.channel_reward']))).toEqual([]);
  });
});

describe('consegne', () => {
  it('solo i riscatti autentici e completi verso Automation, in ogni stato aperto; nulla si elimina', () => {
    const { db, dir } = open();
    const future = Date.now() + 3_600_000;
    for (const id of ['CORSO', 'FATTA', 'MORTA', 'FUTURA']) event(db, id);
    event(db, 'SENZA', { ...FULL, broadcasterId: undefined });
    event(db, 'PROVA', FULL, { is_test: 1 });
    event(db, 'DERIVATO', { ...FULL, __origin: { kind: 'streamforge', source: 'action', chain: 0, root: 'event:E' } });
    event(db, 'ANONIMO', FULL, { user_id: null, user_login: null });
    event(db, 'CHEER', {}, { type: 'cheer' });
    event(db, 'KICK', FULL, { platform: 'kick' });
    delivery(db, 'E', { last_error: 'errore di prima' });
    delivery(db, 'CORSO', { status: 'processing' });
    delivery(db, 'FUTURA', { next_attempt_at: future, attempts: 7 });
    delivery(db, 'FATTA', { status: 'done' });
    delivery(db, 'MORTA', { status: 'dead', last_error: 'definitivo' });
    const ordinary = ['SENZA', 'PROVA', 'DERIVATO', 'ANONIMO', 'CHEER', 'KICK'];
    for (const id of ordinary) delivery(db, id);
    for (const subscriber of ['community', 'creator', 'overlays.feed']) for (const id of ['E', 'CORSO']) delivery(db, id, { subscriber });
    const key = (r: Row) => `${String(r.event_id)}:${String(r.subscriber)}`;
    const before = new Map(rows(db, 'SELECT * FROM event_deliveries').map((r) => [key(r), r]));
    const events = rows(db, 'SELECT * FROM events');

    expect(restore(db, dir)).toMatchObject({ ...NONE, deliveriesHeld: 3, deliveriesUnchanged: ordinary.length });
    expect(rows(db, 'SELECT * FROM events')).toEqual(events);
    const mine = holds(db);
    expect(mine.map((h) => [h.kind, h.ref, h.reason])).toEqual(['CORSO', 'E', 'FUTURA'].map((id) => ['delivery', `${id}:automation.engine`, 'delivery_redemption']));
    const at = Date.parse(String(mine[0]!.held_at));
    const after = rows(db, 'SELECT * FROM event_deliveries');
    expect(after).toHaveLength(before.size);
    for (const r of after) {
      const was = before.get(key(r))!;
      const held = mine.find((h) => h.ref === key(r));
      if (!held) { expect(r).toEqual(was); continue; }
      expect(r).toEqual({ ...was, status: 'dead', last_error: r.last_error, updated_at: at });
      expect(String(r.last_error).startsWith(REASON)).toBe(true);
      expect(JSON.parse(String(held.previous))).toEqual({ status: was.status, attempts: was.attempts, nextAttemptAt: was.next_attempt_at, updatedAt: was.updated_at });
    }
    expect(after.find((r) => key(r) === 'E:automation.engine')!.last_error).toMatch(/\. Errore precedente: errore di prima$/);
  });

  it('si sospende anche se nessuna azione risponderebbe, e le esecuzioni già nate dall’evento si classificano a parte', () => {
    const { db, dir } = open();
    delivery(db, 'E');
    run(db, 'nata', { action_id: 'innocua' });
    run(db, 'nata2', { action_id: 'stato' });
    expect(restore(db, dir)).toMatchObject({ ...NONE, deliveriesHeld: 1, runsHeld: 1, runsUnchanged: 1 });
    expect(status(db)).toEqual({ nata: 'queued', nata2: 'interrupted' });
  });
});

describe('sospensioni già presenti (N3)', () => {
  const held = () => {
    const o = open();
    run(o.db, 'a');
    delivery(o.db, 'E');
    restore(o.db, o.dir, 'r1');
    return o;
  };

  it('ancora ferme: nulla cambia, si contano come già attive', () => {
    const { db, dir } = held();
    const was = [holds(db), rows(db, 'SELECT * FROM automation_runs'), rows(db, 'SELECT * FROM event_deliveries')];
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, runHoldsAlreadyActive: 1, deliveryHoldsAlreadyActive: 1 });
    expect([holds(db), rows(db, 'SELECT * FROM automation_runs'), rows(db, 'SELECT * FROM event_deliveries')]).toEqual(was);
  });

  for (const harmless of [false, true]) {
    it(`di nuovo vive${harmless ? ', con un’azione ora innocua' : ''}: fermate ancora, anomalia contata, l’originale resta`, () => {
      const { db, dir } = held();
      const was = holds(db);
      if (harmless) action(db, 'premio', [LOG()]);
      db.exec("UPDATE automation_runs SET status = 'queued', finished_at = NULL; UPDATE event_deliveries SET status = 'pending' WHERE event_id = 'E'");
      expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, runHoldsAlreadyActive: 1, runAnomalies: 1, deliveryHoldsAlreadyActive: 1, deliveryAnomalies: 1 });
      expect(holds(db)).toEqual(was);
      expect(status(db)).toEqual({ a: 'interrupted' });
      expect(rows(db, "SELECT status FROM event_deliveries WHERE event_id = 'E'")).toEqual([{ status: 'dead' }]);
    });
  }

  it('consegna già sospesa e di nuovo viva: si ferma anche se il suo evento oggi non sembrerebbe pertinente', () => {
    const { db, dir } = held();
    event(db, 'CHEER', {}, { type: 'cheer' });
    delivery(db, 'CHEER');
    const was = holds(db);
    // Dati alterati di proposito: gli eventi non si modificano mai. La sospensione attiva prevale sulla classificazione corrente.
    for (const [i, change] of ["type = 'cheer'", "type = 'channel_points', is_test = 1", "is_test = 0, data = '{}'"].entries()) {
      db.exec(`UPDATE events SET ${change} WHERE id = 'E'; UPDATE event_deliveries SET status = 'processing' WHERE event_id = 'E'`);
      expect(restore(db, dir, `r${i + 2}`), change).toMatchObject({ ...NONE, runHoldsAlreadyActive: 1, deliveryHoldsAlreadyActive: 1, deliveryAnomalies: 1, deliveriesUnchanged: 1 });
      expect(rows(db, 'SELECT event_id, status FROM event_deliveries WHERE event_id IN (\'E\', \'CHEER\') ORDER BY event_id')).toEqual([{ event_id: 'CHEER', status: 'pending' }, { event_id: 'E', status: 'dead' }]);
      expect(holds(db)).toEqual(was);
    }
    db.exec("UPDATE restore_holds SET released_at = 'x', released_by = 'admin'; UPDATE event_deliveries SET status = 'pending' WHERE event_id = 'E'");
    expect(restore(db, dir, 'r9')).toMatchObject({ ...NONE, deliveriesUnchanged: 2 });
  });

  it('rilasciate: se sono di nuovo vive ne nasce una nuova, se sono ferme no; lo storico resta', () => {
    const { db, dir } = held();
    run(db, 'b', { status: 'interrupted', finished_at: 1 });
    db.exec("UPDATE restore_holds SET released_at = '2026-02-01', released_by = 'admin'");
    const was = holds(db);
    expect(restore(db, dir, 'r2')).toMatchObject(NONE);
    db.exec("UPDATE automation_runs SET status = 'queued' WHERE id = 'a'; UPDATE event_deliveries SET status = 'pending' WHERE event_id = 'E'");
    expect(restore(db, dir, 'r3')).toMatchObject({ ...NONE, runsHeld: 1, deliveriesHeld: 1 });
    expect(holds(db, "restore_id = 'r1'")).toEqual(was);
    expect(holds(db, "restore_id = 'r3'").map((h) => h.ref)).toEqual(['E:automation.engine', 'a']);
  });

  /** Sospensioni scritte a mano, come in un database alterato: `active` attive e `released` rilasciate dello stesso elemento. */
  const pile = (db: Database, kind: 'run' | 'delivery', ref: string, active: number, released = 0) => {
    for (let i = 0; i < active + released; i++) {
      const id = `s${++seq}`;
      insert(db, 'restore_finalizations', { restore_id: id, protocol: 3, binding: id, backup_created_at: 'x', finalized_at: 'x', sessions_revoked: 0, bridge_devices_revoked: 0 });
      const done = i >= active ? { released_at: '2026-02-01', released_by: 'admin' } : {};
      insert(db, 'restore_holds', { id: `h${id}`, restore_id: id, kind, ref, reason: `motivo ${i}`, previous: `{"n": ${i}}`, held_at: `2026-01-0${i + 1}`, ...done });
    }
  };
  /** Esecuzione o consegna ordinaria, che da sola non si sospenderebbe: conta solo la sospensione attiva. */
  const ordinary = (db: Database, kind: 'run' | 'delivery', id: string, alive: boolean) => {
    if (kind === 'run') return run(db, id, { action_id: 'innocua', ...(alive ? {} : { status: 'interrupted', finished_at: 9, error: 'fermata prima' }) });
    event(db, id, {}, { type: 'cheer' });
    delivery(db, id, alive ? {} : { status: 'dead', last_error: 'fermata prima' });
  };
  const refOf = (kind: 'run' | 'delivery', id: string) => (kind === 'run' ? id : `${id}:${AUTOMATION_SUBSCRIBER}`);
  const elements = (db: Database) => [rows(db, 'SELECT * FROM automation_runs ORDER BY id'), rows(db, 'SELECT * FROM event_deliveries ORDER BY event_id, subscriber')];
  const COUNTS = { run: ['runHoldsAlreadyActive', 'runAnomalies'], delivery: ['deliveryHoldsAlreadyActive', 'deliveryAnomalies'] } as const;
  const LINKS = { linksHeld: 0, linksDisabled: 0, linkAnomalies: 0, redemptionsHeld: 0, redemptionAnomalies: 0, holdsAlreadyActive: 0, duplicateActiveHolds: 0 };

  for (const kind of ['run', 'delivery'] as const) {
    for (const [alive, active, released, anomalies] of [
      [false, 1, 0, 0],
      [true, 1, 0, 1],
      [false, 2, 0, 1],
      [true, 2, 0, 1],
      [false, 4, 0, 1],
      [true, 4, 0, 1],
      [false, 1, 3, 0],
      [true, 1, 3, 1],
    ] as const) {
      it(`anomalie, ${kind === 'run' ? 'esecuzione' : 'consegna'} ${alive ? 'viva' : 'ferma'}, sospensioni attive ${active}, rilasciate ${released}: ${anomalies}`, () => {
        const { db, dir } = open();
        ordinary(db, kind, 'X', alive);
        pile(db, kind, refOf(kind, 'X'), active, released);
        const was = holds(db);
        const before = elements(db);
        expect(restore(db, dir)).toMatchObject({ ...NONE, ...LINKS, [COUNTS[kind][0]]: 1, [COUNTS[kind][1]]: anomalies });
        expect(holds(db)).toEqual(was);
        if (alive) expect([...rows(db, "SELECT status FROM automation_runs WHERE id = 'X'"), ...rows(db, "SELECT status FROM event_deliveries WHERE event_id = 'X'")]).toEqual([{ status: kind === 'run' ? 'interrupted' : 'dead' }]);
        else expect(elements(db)).toEqual(before);
      });
    }
  }

  it('anomalie, più elementi insieme: ognuno conta una volta, esecuzioni e consegne a parte, un solo audit con i nove conteggi', () => {
    const { db, dir } = open();
    // Gli stessi nomi nei due tipi: un conteggio incrociato darebbe numeri diversi.
    const plan: ['run' | 'delivery', string, boolean, number][] = [
      ['run', 'A', false, 3], ['run', 'B', true, 2], ['run', 'C', true, 1], ['run', 'D', false, 1], ['run', 'G', false, 2],
      ['delivery', 'A', false, 1], ['delivery', 'B', false, 2], ['delivery', 'C', true, 1],
    ];
    for (const [kind, id, alive, active] of plan) {
      ordinary(db, kind, id, alive);
      pile(db, kind, refOf(kind, id), active);
    }
    // .3.2 conta solo collegamenti e riscatti: tre elementi, due con più sospensioni attive.
    for (const [kind, ref, n] of [['link', 'l', 2], ['redemption', 'twitch:1:r', 3], ['redemption', 'twitch:1:s', 1]] as const) for (let i = 0; i < n; i++) pile(db, kind as never, ref, 1);
    const was = holds(db);
    const d = restore(db, dir);
    expect(d).toMatchObject({ ...NONE, ...LINKS, holdsAlreadyActive: 3, duplicateActiveHolds: 2, runHoldsAlreadyActive: 5, runAnomalies: 4, deliveryHoldsAlreadyActive: 3, deliveryAnomalies: 2 });
    expect(Object.keys(d).sort()).toEqual(['restoreId', 'protocol', 'backupCreatedAt', 'preRestoreDir', 'sessionsRevoked', 'bridgeDevicesRevoked', ...Object.keys(LINKS), ...Object.keys(NONE), 'runsDerivedHeld', 'runsDerivedIndeterminate', 'runsRestricted', 'runsAlreadyRestricted', 'timersRestricted', 'timerEventsRestricted'].sort());
    expect(holds(db)).toEqual(was);
    expect(rows(db, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.restored'")).toEqual([{ n: 1 }]);
  });

  it('anomalie, elemento non più presente o consegna di un altro subscriber: la sospensione doppia si conta, nulla si tocca', () => {
    const { db, dir } = open();
    pile(db, 'run', 'eliminata', 2);
    pile(db, 'run', 'eliminata-singola', 1);
    pile(db, 'delivery', refOf('delivery', 'SPARITO'), 2);
    delivery(db, 'E', { subscriber: 'community' });
    pile(db, 'delivery', 'E:community', 2);
    const was = [holds(db), elements(db)];
    expect(restore(db, dir)).toMatchObject({ ...NONE, runHoldsAlreadyActive: 2, runAnomalies: 1, deliveryHoldsAlreadyActive: 2, deliveryAnomalies: 2 });
    expect([holds(db), elements(db)]).toEqual(was);
  });

  it('doppioni e COMMIT rifiutato: nulla resta; poi gli stessi conteggi, una volta sola', () => {
    const { db, dir } = open();
    for (const kind of ['run', 'delivery'] as const) for (const [id, alive] of [['A', true], ['B', false]] as const) {
      ordinary(db, kind, id, alive);
      pile(db, kind, refOf(kind, id), 2);
    }
    db.exec("CREATE TABLE guasto_t (x TEXT REFERENCES restore_finalizations(restore_id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER guasto AFTER INSERT ON audit_log BEGIN INSERT INTO guasto_t VALUES ('orfano'); END");
    const before = dump(db);
    expect(() => restore(db, dir)).toThrow(/FOREIGN KEY/);
    expect(dump(db)).toEqual(before);
    db.exec('DROP TRIGGER guasto');
    expect(restore(db, dir)).toMatchObject({ ...NONE, runHoldsAlreadyActive: 2, runAnomalies: 2, deliveryHoldsAlreadyActive: 2, deliveryAnomalies: 2 });
  });

  it('doppioni già nel database: conservati tutti; altri tipi con lo stesso riferimento non contano', () => {
    const { db, dir } = held();
    db.exec("INSERT INTO restore_finalizations SELECT 'r0', protocol, 'b0', backup_created_at, finalized_at, 0, 0 FROM restore_finalizations; INSERT INTO restore_holds SELECT id || '-bis', 'r0', kind, ref, 'altra', previous, held_at, NULL, NULL FROM restore_holds");
    run(db, 'c');
    insert(db, 'restore_holds', { id: 'z', restore_id: 'r0', kind: 'delivery', ref: 'c', reason: 'x', held_at: 'x' });
    const was = holds(db);
    // La consegna fittizia `c` conta tra quelle già attive, ma non protegge l'esecuzione con lo stesso nome.
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, runsHeld: 1, runHoldsAlreadyActive: 1, runAnomalies: 1, deliveryHoldsAlreadyActive: 2, deliveryAnomalies: 1 });
    expect(holds(db, "restore_id <> 'r2'")).toEqual(was);
    expect(status(db)).toEqual({ a: 'interrupted', c: 'interrupted' });
  });
});

describe('cronologia e Riesegui', () => {
  it('la pulizia conserva solo le esecuzioni con una sospensione attiva; dopo il rilascio valgono i 7 giorni', () => {
    const { db, dir } = open();
    for (const id of ['sospesa', 'rilasciata']) run(db, id, { source: 'manual:admin', args: args(ADMIN) });
    for (const id of ['ordinaria', 'altro-tipo']) run(db, id, { source: 'manual:admin', status: 'done' });
    restore(db, dir);
    db.exec("UPDATE restore_holds SET released_at = '2026-02-01', released_by = 'admin' WHERE ref = 'rilasciata'; UPDATE automation_runs SET finished_at = 1");
    insert(db, 'restore_holds', { id: 'z', restore_id: 'r1', kind: 'link', ref: 'altro-tipo', reason: 'x', held_at: 'x' });
    const store = new AutomationStore(db);
    expect(store.pruneRuns(7 * 86_400_000, AUTOMATION_SUBSCRIBER)).toBe(3);
    expect(status(db)).toEqual({ sospesa: 'interrupted' });
  });

  it('reale mai partita: la cronologia dice «sconosciuta» (F6), la modalità vera è nella sospensione', () => {
    const { db, dir } = open();
    run(db, 'mai');
    run(db, 'partita', { status: 'running' });
    restore(db, dir);
    const store = new AutomationStore(db);
    expect([store.run('mai')!.mode, store.run('partita')!.mode]).toEqual(['unknown', 'real']);
    expect(JSON.parse(String(holds(db, "ref = 'mai'")[0]!.previous))).toMatchObject({ mode: 'real' });
  });
});

describe('una sola transazione', () => {
  const CHANGED = ['sessions', 'audit_log', 'restore_finalizations', 'restore_holds', 'automation_runs', 'event_deliveries'];
  const seeded = () => {
    const o = open();
    const { db } = o;
    for (const id of ['a', 'b', 'c']) run(db, id);
    run(db, 'd', { action_id: 'innocua' });
    for (const id of ['E1', 'E2']) event(db, id);
    for (const id of ['E', 'E1', 'E2']) delivery(db, id);
    insert(db, 'automation_triggers', { id: 't', action_id: 'premio', type: 'event.channel_points', enabled: 1, criteria: '{}' });
    insert(db, 'community_inventory_items', { id: 'oggetto', name_key: 'oggetto', def: '{}' });
    insert(db, 'community_inventory', { user: 'twitch:u', item_id: 'oggetto', expires_at: 0, quantity: 3 });
    db.exec("INSERT INTO automation_points (user, display_name, points, updated_at) VALUES ('twitch:u', 'U', 500, 1)");
    return o;
  };

  it('azioni, trigger, eventi, inventario e punti non cambiano; nessuna richiesta di rete; un solo audit con i conteggi approvati', () => {
    const { db, dir } = seeded();
    const net = vi.fn(() => { throw new Error('rete'); });
    vi.stubGlobal('fetch', net);
    const before = dump(db, CHANGED);
    for (const t of ['automation_actions', 'automation_triggers', 'events', 'community_inventory', 'automation_points']) expect(before[t]!.length, t).toBeGreaterThan(0);
    const details = restore(db, dir);
    expect(dump(db, CHANGED)).toEqual(before);
    expect(net).not.toHaveBeenCalled();
    expect(details).toEqual({
      restoreId: 'r1', protocol: 5, backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', sessionsRevoked: 1, bridgeDevicesRevoked: 0,
      linksHeld: 0, linksDisabled: 0, linkAnomalies: 0, redemptionsHeld: 0, redemptionAnomalies: 0, holdsAlreadyActive: 0, duplicateActiveHolds: 0,
      ...NONE, runsHeld: 3, runsUnchanged: 1, deliveriesHeld: 3,
      runsDerivedHeld: 0, runsDerivedIndeterminate: 0, runsRestricted: 1, runsAlreadyRestricted: 0, timersRestricted: 0, timerEventsRestricted: 0,
    });
  });

  const abort = (on: string) => `CREATE TRIGGER guasto ${on} BEGIN SELECT RAISE(ABORT, 'guasto'); END`;
  const faults: [string, string][] = [
    ['prima sospensione di un’esecuzione', abort("BEFORE INSERT ON restore_holds WHEN NEW.kind = 'run'")],
    ['a metà delle esecuzioni', abort("BEFORE UPDATE ON automation_runs WHEN NEW.id = 'b'")],
    ['prima sospensione di una consegna', abort("BEFORE INSERT ON restore_holds WHEN NEW.kind = 'delivery'")],
    ['a metà delle consegne', abort("BEFORE UPDATE ON event_deliveries WHEN NEW.event_id = 'E1'")],
    ['audit', abort("BEFORE INSERT ON audit_log WHEN NEW.action = 'backup.restored'")],
    ['COMMIT', "CREATE TABLE guasto_t (x TEXT REFERENCES restore_finalizations(restore_id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER guasto AFTER INSERT ON audit_log BEGIN INSERT INTO guasto_t VALUES ('orfano'); END"],
  ];
  for (const [name, sql] of faults) {
    it(`errore vero di SQLite — ${name}: nulla resta, marker conservato, poi si completa`, () => {
      const { db, dir } = seeded();
      db.exec(sql);
      const before = dump(db);
      expect(() => restore(db, dir)).toThrow(/guasto|FOREIGN KEY/);
      expect(dump(db)).toEqual(before);
      expect(existsSync(join(dir, 'restore', 'finalize.json'))).toBe(true);
      db.exec('DROP TRIGGER guasto');
      expect(restore(db, dir)).toMatchObject({ runsHeld: 3, deliveriesHeld: 3 });
    });
  }

  it('ID oltre i limiti di `restore_holds`: errore, mai un troncamento, tutto annullato', () => {
    const { db, dir } = seeded();
    run(db, 'x'.repeat(301));
    const before = dump(db);
    expect(() => restore(db, dir)).toThrow(/CHECK/);
    expect(dump(db)).toEqual(before);
    expect(existsSync(join(dir, 'restore', 'finalize.json'))).toBe(true);
  });

  it('definizioni non leggibili: errore, tutto annullato e marker conservato', () => {
    const { db, dir } = seeded();
    vi.spyOn(AutomationStore.prototype, 'conflictView').mockReturnValueOnce({ ok: false, limit: 'definitions' });
    const before = dump(db);
    expect(() => restore(db, dir)).toThrow('non leggibili');
    vi.restoreAllMocks();
    expect(dump(db)).toEqual(before);
    expect(existsSync(join(dir, 'restore', 'finalize.json'))).toBe(true);
    expect(restore(db, dir)).toMatchObject({ runsHeld: 3, deliveriesHeld: 3 });
  });

  it('5.000 esecuzioni e 5.000 consegne: conteggi esatti, un audit, nessun duplicato', () => {
    const { db, dir } = open();
    db.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 5000)
      INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, user_id, user_login, user_display_name, data) SELECT 'X' || i, 'twitch', 'channel_points', 'X' || i, '2026-01-01T00:00:00Z', 'x', '7', 'u', 'U', '${JSON.stringify(FULL)}' FROM c;
      INSERT INTO event_deliveries SELECT id, 'automation.engine', 'pending', 0, 0, NULL, 1 FROM events WHERE id LIKE 'X%';
      INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, source, args, queued_at) SELECT 'r' || id, CASE WHEN rowid % 5 = 0 THEN 'innocua' ELSE 'premio' END, 'n', 'default', 'queued', 'event:' || id || ':t', json_object('__eventRef', json_object('eventId', id, 'runId', 'x'), '__actor', 'twitch:u'), 1 FROM events WHERE id LIKE 'X%'`);
    expect(restore(db, dir)).toMatchObject({ ...NONE, runsHeld: 4000, runsUnchanged: 1000, deliveriesHeld: 5000 });
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, runHoldsAlreadyActive: 4000, runsUnchanged: 1000, deliveryHoldsAlreadyActive: 5000 });
    expect(rows(db, 'SELECT COUNT(*) AS n, COUNT(DISTINCT kind || ref) AS refs FROM restore_holds')).toEqual([{ n: 9000, refs: 9000 }]);
  });
});

describe('avvio di StreamForge dopo la finalizzazione', () => {
  it('due avvii: le sospese restano ferme, anche oltre i 7 giorni; esecuzioni e consegne ordinarie si concludono', async () => {
    const { db, dir } = open();
    event(db, 'CHEER', {}, { type: 'cheer' });
    delivery(db, 'E');
    delivery(db, 'CHEER');
    delivery(db, 'E', { subscriber: 'overlays.feed' });
    run(db, 'coda');
    run(db, 'corso', { status: 'running' });
    run(db, 'tentativo', { source: 'retry:x', attempt: 2, not_before: Date.now() - 1 });
    run(db, 'codice', { action_id: 'codice' });
    run(db, 'suono', { action_id: 'innocua' });
    run(db, 'manuale', { action_id: 'innocua', source: 'manual:admin', args: args(ADMIN) });
    expect(restore(db, dir)).toMatchObject({ runsHeld: 4, runsUnchanged: 2, deliveriesHeld: 1, deliveriesUnchanged: 1 });
    const pick = (d: Database) => [holds(d), rows(d, "SELECT * FROM automation_runs WHERE id IN ('coda', 'corso', 'tentativo', 'codice') ORDER BY id"), rows(d, "SELECT * FROM event_deliveries WHERE event_id = 'E' AND subscriber = 'automation.engine'")];
    db.exec("UPDATE automation_runs SET finished_at = 1 WHERE status = 'interrupted'");
    const was = pick(db);
    db.close();
    opened.length = 0;
    for (let i = 0; i < 2; i++) {
      const s = await startServer({ dataDir: dir });
      const d = s.sf.ctx.db;
      try {
        await vi.waitFor(() => {
          expect(status(d)).toMatchObject({ suono: 'done', manuale: 'done' });
          expect(rows(d, "SELECT DISTINCT status FROM event_deliveries WHERE NOT (event_id = 'E' AND subscriber = 'automation.engine')")).toEqual([{ status: 'done' }]);
        }, 4000);
        expect(pick(d)).toEqual(was);
        expect(Object.keys(status(d)).sort()).toEqual(['coda', 'codice', 'corso', 'manuale', 'suono', 'tentativo']);
      } finally {
        await s.close();
      }
    }
  });
});
