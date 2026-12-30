import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActionDef, SubActionNode, TimerDef } from '@streamforge/shared';
import { AuditLog } from '../src/core/audit.ts';
import { Database } from '../src/core/db/database.ts';
import { EventBus } from '../src/core/events/bus.ts';
import { createLogger } from '../src/core/logger.ts';
import { requireHolds } from '../src/core/restore-holds.ts';
import { finalizeRestore, RESTORE_PROTOCOL, type RestoreIdentity } from '../src/core/restore-safety.ts';
import { ACTOR_ADMIN, AUTOMATION_SUBSCRIBER, AutomationEngine } from '../src/modules/automation/engine.ts';
import { AutomationStore } from '../src/modules/automation/store.ts';
import { holdAutomation, type AutomationHolds } from '../src/modules/community/channel-rewards-restore-runs.ts';
import { holdChannelRewards } from '../src/modules/community/channel-rewards-restore.ts';
import { call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Protocollo 4 (Step 4.6.2c.3.4e.3–.3.5): genealogia delle sospese (G12), contrassegni di ciò che riparte (F4), timer a scatto singolo,
// controllo obbligatorio all'avvio e sveglia dei nuovi tentativi. SQLite vero e `finalizeRestore` vera. Arresti reali: restore-safety.test.ts.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [R1, R2] = [uuid(1), uuid(2)];
const MARK = (...ids: string[]) => ({ v: 1, ids });
const root = tempDir('sf-genealogy-');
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
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) db.close();
});
afterAll(() => cleanup(root));

type Row = Record<string, unknown>;
const rows = (db: Database, sql: string): Row[] => db.all<Row>(sql).map((r) => ({ ...r }));
const insert = (db: Database, table: string, r: Row) => db.run(`INSERT INTO ${table} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, Object.values(r) as never);
const node = (type: string, params: Row = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params });
const action = (db: Database, id: string, subActions: SubActionNode[], more: Row = {}) =>
  new AutomationStore(db).saveAction({ id, name: id, group: '', enabled: true, queueId: 'default', concurrent: false, alwaysRun: false, random: false, maxAttempts: 3, retryDelayMs: 0, onError: 'stop', timeoutMs: 5000, subActions, ...more } as unknown as ActionDef);
const event = (db: Database, id: string, o: Row = {}) =>
  insert(db, 'events', { id, platform: 'twitch', type: 'channel_points', source_id: id, occurred_at: '2026-01-01T00:00:00Z', received_at: '2026-01-01T00:00:00Z', user_id: '7', user_login: 'u', user_display_name: 'U', data: JSON.stringify({ rewardId: 'rw', redemptionId: id, rewardTitle: 'T', broadcasterId: '1' }), is_test: 0, ...o });
const TICK = (type: string, more: Row = {}) => ({ platform: 'system', type, user_id: null, user_login: null, user_display_name: null, data: JSON.stringify({ timerId: 't', ...more }) });
const delivery = (db: Database, eventId: string, o: Row = {}) => insert(db, 'event_deliveries', { event_id: eventId, subscriber: AUTOMATION_SUBSCRIBER, status: 'pending', attempts: 0, next_attempt_at: 0, last_error: null, updated_at: 1, ...o });

/** Riga conclusa, se non si dice altro: è il caso che la 0.3.0 e il protocollo 3 non coprivano. */
const run = (db: Database, id: string, source: string, args: Row = {}, o: Row = {}) =>
  insert(db, 'automation_runs', { id, action_id: 'premio', action_name: 'n', queue_id: 'default', status: 'done', attempt: 1, source, args: JSON.stringify(args), log: '[]', steps: 0, queued_at: 1000, not_before: 0, started_at: 1000, finished_at: 2000, trace: '[]', ...o });
const LIVE = { status: 'queued', started_at: null, finished_at: null };
const ref = (eventId: string | null, runId: string, more: Row = {}) => ({ __eventRef: { eventId, runId }, __actor: eventId ? 'twitch:u' : ACTOR_ADMIN, ...more });
const audited = (db: Database, target: string, replayOf: string | null, act = 'automation.debug_started') =>
  insert(db, 'audit_log', { id: `u${++seq}`, at: '2026-01-01', actor_type: 'user', actor_id: 'admin', action: act, target, ip: null, details: JSON.stringify(act.endsWith('run_real') ? { originalRunId: replayOf } : replayOf ? { replayOf } : {}) });

function open(): { db: Database; dir: string } {
  const dir = join(root, `d${++seq}`);
  mkdirSync(join(dir, 'restore'), { recursive: true });
  mkdirSync(join(dir, 'keys'));
  cpSync(join(template, 'streamforge.db'), join(dir, 'streamforge.db'));
  writeFileSync(join(dir, 'restore', 'finalize.json'), '{}');
  const db = new Database(join(dir, 'streamforge.db'));
  opened.push(db);
  event(db, 'E');
  event(db, 'F');
  action(db, 'premio', [node('community.channel_reward')]);
  action(db, 'innocua', [node('core.log', { message: 'x' })]);
  return { db, dir };
}
/** Sospesa di partenza: un riscatto in coda. */
const held = (db: Database, id = 'A', o: Row = {}) => run(db, id, `event:E:${id}`, ref('E', id), { ...LIVE, ...o });

type Details = AutomationHolds & Row;
function restore(db: Database, dir: string, restoreId = R1, maxDerived?: number): Details {
  const m: RestoreIdentity = { restoreId, stagedAt: '2026-01-02', backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', migrations: 1, binding: `b-${restoreId}` } as never;
  const bus = new EventBus({ db, log } as never);
  finalizeRestore(db, dir, m, {
    log,
    audit: new AuditLog(db),
    revokeSessions: () => db.run('DELETE FROM sessions').changes,
    revokeBridgeDevices: () => 0,
    hold: (id, at) => ({ ...holdChannelRewards(db, id, at), ...holdAutomation(db, new AutomationStore(db), (e) => bus.getEvent(e), id, at, undefined, maxDerived) }),
  });
  return rows(db, "SELECT details FROM audit_log WHERE action = 'backup.restored'").map((r) => JSON.parse(String(r.details)) as Details).find((d) => d.restoreId === restoreId)!;
}
const reasons = (db: Database, where = '1') => Object.fromEntries(rows(db, `SELECT ref, reason FROM restore_holds WHERE kind = 'run' AND released_at IS NULL AND ${where} ORDER BY ref`).map((h) => [h.ref, h.reason]));
const statusOf = (db: Database, id: string) => db.get<{ status: string }>('SELECT status FROM automation_runs WHERE id = ?', [id])?.status;
const markOf = (db: Database, id: string) => (JSON.parse(db.get<{ args: string }>('SELECT args FROM automation_runs WHERE id = ?', [id])!.args) as Row).__restored;

describe('G12: derivate di una sospesa', () => {
  it('Riesegui, nuovo tentativo, simulazione ed Esegui davvero, anche concluse e una dall’altra: sospese; righe e cronologia identiche', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'B', 'requeue:A', ref('E', 'A'));
    run(db, 'C', 'retry:B', ref('E', 'A', { __runKey: 'B' }), { status: 'failed' });
    run(db, 'S', 'debug:admin', { __replayOf: 'C', __executionMode: 'simulated' });
    run(db, 'V', 'run_real:S', ref(null, 'S'));
    run(db, 'W', 'requeue:V', ref(null, 'S'));
    const before = rows(db, "SELECT * FROM automation_runs WHERE id <> 'A' ORDER BY id");
    expect(restore(db, dir)).toMatchObject({ protocol: RESTORE_PROTOCOL, runsHeld: 1, runsDerivedHeld: 5, runsDerivedIndeterminate: 0 });
    expect(reasons(db)).toEqual({ A: 'run_redemption', B: 'run_derived', C: 'run_derived', S: 'run_derived', V: 'run_derived', W: 'run_derived' });
    expect(rows(db, "SELECT * FROM automation_runs WHERE id <> 'A' ORDER BY id")).toEqual(before);
    expect(JSON.parse(String(rows(db, "SELECT previous FROM restore_holds WHERE ref = 'S'")[0]!.previous))).toMatchObject({ status: 'done', mode: 'simulated' });
  });

  it('una derivata viva si ferma, anche se la sua azione non raggiunge nulla di vietato', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'B', 'requeue:A', ref('E', 'A'), { ...LIVE, action_id: 'innocua' });
    expect(restore(db, dir)).toMatchObject({ runsHeld: 1, runsDerivedHeld: 1, runsRestricted: 0 });
    expect([statusOf(db, 'B'), reasons(db).B]).toEqual(['interrupted', 'run_derived']);
  });

  it('avvii indipendenti, originale di un Riesegui sospeso e azioni accodate restano liberi', () => {
    const { db, dir } = open();
    run(db, 'O', 'event:E:O', ref('E', 'O'));
    held(db, 'A', { source: 'requeue:O', args: JSON.stringify(ref('E', 'O')) });
    run(db, 'altra', 'event:E:altra', ref('E', 'altra'));
    run(db, 'manuale', 'manual:admin', ref(null, 'manuale'));
    run(db, 'figlia', 'action:A', ref('E', 'A'));
    run(db, 'X', 'requeue:altra', ref('E', 'altra'));
    run(db, 'sim', 'debug:admin');
    audited(db, 'sim', null);
    run(db, 'vera', 'run_real:sim', ref(null, 'sim'));
    expect(restore(db, dir)).toMatchObject({ runsDerivedHeld: 0 });
    expect(reasons(db)).toEqual({ A: 'run_redemption' });
  });

  it('anello eliminato: indeterminata se azione e famiglia coincidono, libera se l’azione o l’evento d’avvio sono altri', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'stessa', 'requeue:sparita', ref('E', 'A'));
    run(db, 'senza', 'requeue:sparita', {});
    run(db, 'altroEvento', 'requeue:sparita', ref('F', 'Z'));
    run(db, 'altraAzione', 'requeue:sparita', ref('E', 'A'), { action_id: 'innocua' });
    run(db, 'nipote', 'requeue:stessa', ref('E', 'A'));
    expect(restore(db, dir)).toMatchObject({ runsDerivedHeld: 3, runsDerivedIndeterminate: 3 });
    expect(reasons(db)).toEqual({ A: 'run_redemption', nipote: 'run_derived_unknown', senza: 'run_derived_unknown', stessa: 'run_derived_unknown' });
  });

  it('E4-6: senza `__replayOf` vale l’audit; assente o in contrasto resta indeterminata, mai indipendente', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'provata', 'debug:admin');
    audited(db, 'provata', 'A');
    run(db, 'nuova', 'debug:admin');
    audited(db, 'nuova', null);
    run(db, 'muta', 'debug:admin');
    run(db, 'contrasto', 'debug:admin', { __replayOf: 'libera' });
    audited(db, 'contrasto', 'A');
    run(db, 'mutaAltrove', 'debug:admin', {}, { action_id: 'innocua' });
    expect(restore(db, dir)).toMatchObject({ runsDerivedHeld: 3, runsDerivedIndeterminate: 2 });
    expect(reasons(db)).toEqual({ A: 'run_redemption', contrasto: 'run_derived_unknown', muta: 'run_derived_unknown', provata: 'run_derived' });
  });

  it('sessione eliminata ma ricordata dall’audit: l’anello mancante non interrompe il legame', () => {
    const { db, dir } = open();
    held(db);
    audited(db, 'S', 'A');
    run(db, 'V', 'run_real:S', ref(null, 'S'));
    expect(restore(db, dir)).toMatchObject({ runsDerivedHeld: 1, runsDerivedIndeterminate: 0 });
    expect(reasons(db).V).toBe('run_derived');
  });

  it('E4-5: tentativi precedenti dello stesso lavoro, anche con un anello mancante; ciò che ne deriva li segue', () => {
    const { db, dir } = open();
    run(db, 'T1', 'event:E:T1', ref('E', 'T1'), { status: 'failed' });
    run(db, 'T2', 'retry:T1', ref('E', 'T1', { __runKey: 'T1' }), { status: 'failed' });
    run(db, 'T4', 'retry:T3', ref('E', 'T1', { __runKey: 'T1' }), { ...LIVE, attempt: 4 });
    run(db, 'R', 'requeue:T2', ref('E', 'T1'));
    expect(restore(db, dir)).toMatchObject({ runsHeld: 1, runsDerivedHeld: 3, runsDerivedIndeterminate: 0 });
    expect(reasons(db)).toEqual({ R: 'run_derived', T1: 'run_attempt', T2: 'run_attempt', T4: 'run_redemption' });
  });

  it('riga della sospesa sparita: il suo id vale ancora; di un legame interrotto non si può escludere nulla', () => {
    const { db, dir } = open();
    held(db);
    restore(db, dir);
    db.exec("DELETE FROM automation_runs WHERE id = 'A'");
    run(db, 'B', 'requeue:A', ref('E', 'A'));
    run(db, 'I', 'requeue:sparita', ref('F', 'Z'), { action_id: 'innocua' });
    expect(restore(db, dir, R2)).toMatchObject({ runHoldsAlreadyActive: 1, runsDerivedHeld: 2, runsDerivedIndeterminate: 1 });
    expect(reasons(db, `restore_id = '${R2}'`)).toEqual({ B: 'run_derived', I: 'run_derived_unknown' });
  });

  it('oltre la retention: gli anelli intermedi spariscono, la derivata resta sospesa e nella cronologia', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'B', 'requeue:A', ref('E', 'A'));
    run(db, 'C', 'requeue:B', ref('E', 'A'));
    run(db, 'libera', 'manual:admin', ref(null, 'libera'));
    restore(db, dir);
    new AutomationStore(db).pruneRuns(0, AUTOMATION_SUBSCRIBER);
    expect(rows(db, 'SELECT id FROM automation_runs ORDER BY id').map((r) => r.id)).toEqual(['A', 'B', 'C']);
    db.exec("DELETE FROM automation_runs WHERE id IN ('A', 'B')");
    const engine = new AutomationEngine({ store: new AutomationStore(db), bus: new EventBus({ db, log } as never), log, runHeld: (id) => db.get("SELECT 1 AS x FROM restore_holds WHERE kind = 'run' AND ref = ? AND released_at IS NULL", [id]) !== undefined });
    expect(() => engine.refuseHeld('C')).toThrow('sospesa');
  });

  it('ripristini successivi: nessun doppione sulle attive; una rilasciata ma ancora derivata si sospende di nuovo', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'B', 'requeue:A', ref('E', 'A'));
    run(db, 'C', 'requeue:A', ref('E', 'A'));
    restore(db, dir);
    db.exec("UPDATE restore_holds SET released_at = '2026-02-01', released_by = 'admin' WHERE ref = 'B'");
    const was = rows(db, 'SELECT * FROM restore_holds ORDER BY id');
    expect(restore(db, dir, R2)).toMatchObject({ runsHeld: 0, runHoldsAlreadyActive: 2, runsDerivedHeld: 1 });
    expect(rows(db, `SELECT * FROM restore_holds WHERE restore_id = '${R1}' ORDER BY id`)).toEqual(was);
    expect(reasons(db, `restore_id = '${R2}'`)).toEqual({ B: 'run_derived' });
  });

  it('simulazione aperta e senza alcuna prova: resta al motore, ma la riga porta la restrizione e poi non si ripete', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'S', 'debug:admin', { __executionMode: 'simulated' }, { status: 'running', finished_at: null });
    expect(restore(db, dir)).toMatchObject({ runsHeld: 1, runsUnchanged: 1, runsDerivedHeld: 0, runsRestricted: 1 });
    expect([statusOf(db, 'S'), markOf(db, 'S')]).toEqual(['running', MARK(R1)]);
    db.exec("UPDATE automation_runs SET status = 'interrupted' WHERE id = 'S'");
    const engine = new AutomationEngine({ store: new AutomationStore(db), bus: new EventBus({ db, log } as never), log, runHeld: () => false });
    expect(() => engine.refuseHeld('S')).toThrow('sospesa');
  });

  it('nessuna sospesa: nessuna genealogia da cercare, qualunque sia la cronologia', () => {
    const { db, dir } = open();
    run(db, 'B', 'requeue:sparita', {});
    run(db, 'S', 'debug:admin');
    expect(restore(db, dir)).toMatchObject({ runsHeld: 0, runsDerivedHeld: 0 });
  });

  it('un ciclo scritto a mano non blocca la finalizzazione e resta indeterminato', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'X', 'requeue:Y', ref('E', 'A'));
    run(db, 'Y', 'requeue:X', ref('E', 'A'));
    expect(restore(db, dir)).toMatchObject({ runsDerivedHeld: 2, runsDerivedIndeterminate: 2 });
  });

  it('troppe derivate per calcolarle: tutte sospese come indeterminate', () => {
    const { db, dir } = open();
    held(db);
    for (const id of ['B', 'C', 'D']) run(db, id, 'requeue:sparita', ref('F', 'Z'));
    expect(restore(db, dir, R1, 2)).toMatchObject({ runsDerivedHeld: 3, runsDerivedIndeterminate: 3 });
  });

  it('catena di 20.000 derivate concluse: tutte, senza ricorsione', () => {
    const { db, dir } = open();
    held(db, 'c0');
    db.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 20000)
      INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, source, args, queued_at, started_at) SELECT 'c' || i, 'premio', 'n', 'default', 'done', 'requeue:c' || (i - 1), '{"__eventRef":{"eventId":"E","runId":"c0"}}', 1, 1 FROM c`);
    expect(restore(db, dir)).toMatchObject({ runsHeld: 1, runsDerivedHeld: 20000, runsDerivedIndeterminate: 0 });
  });

  it('errore a metà delle derivate: nulla resta, marker conservato, poi si completa', () => {
    const { db, dir } = open();
    held(db);
    run(db, 'B', 'requeue:A', ref('E', 'A'));
    run(db, 'coda', 'event:E:coda', ref('E', 'coda'), { ...LIVE, action_id: 'innocua' });
    db.exec("CREATE TRIGGER guasto BEFORE INSERT ON restore_holds WHEN NEW.ref = 'B' BEGIN SELECT RAISE(ABORT, 'guasto'); END");
    expect(() => restore(db, dir)).toThrow('guasto');
    expect([rows(db, 'SELECT * FROM restore_holds'), rows(db, 'SELECT * FROM restore_finalizations'), statusOf(db, 'A'), markOf(db, 'coda')]).toEqual([[], [], 'queued', undefined]);
    expect(existsSync(join(dir, 'restore', 'finalize.json'))).toBe(true);
    db.exec('DROP TRIGGER guasto');
    expect(restore(db, dir)).toMatchObject({ runsHeld: 1, runsDerivedHeld: 1, runsRestricted: 1 });
  });
});

describe('F4: ciò che resta in coda riparte con la restrizione', () => {
  it('pertinente e innocua: contrassegnata e in coda; un avvio di altro tipo no', () => {
    const { db, dir } = open();
    event(db, 'CHEER', { type: 'cheer' });
    run(db, 'riscatto', 'event:E:riscatto', ref('E', 'riscatto', { testo: 'x' }), { ...LIVE, action_id: 'innocua' });
    run(db, 'manuale', 'manual:admin', ref(null, 'manuale'), { ...LIVE, action_id: 'innocua' });
    run(db, 'cheer', 'event:CHEER:cheer', ref('CHEER', 'cheer'), { ...LIVE, action_id: 'innocua' });
    expect(restore(db, dir)).toMatchObject({ runsHeld: 0, runsUnchanged: 3, runsRestricted: 2, runsAlreadyRestricted: 0 });
    expect([markOf(db, 'riscatto'), markOf(db, 'manuale'), markOf(db, 'cheer')]).toEqual([MARK(R1), MARK(R1), undefined]);
    expect(JSON.parse(String(rows(db, "SELECT args FROM automation_runs WHERE id = 'riscatto'")[0]!.args))).toEqual({ ...ref('E', 'riscatto', { testo: 'x' }), __restored: MARK(R1) });
  });

  it('contrassegni già presenti: si aggiunge il nuovo ripristino, incompleto resta incompleto, sconosciuto e anomalo restano com’erano', () => {
    const { db, dir } = open();
    const was: Record<string, unknown> = { noto: MARK(R1), perso: { v: 1, ids: [R1], incomplete: true }, futuro: { v: 2, altro: 1 }, rotto: 'testo' };
    for (const [id, m] of Object.entries(was)) run(db, id, `event:F:${id}`, ref('F', id, { __restored: m }), { ...LIVE, action_id: 'innocua' });
    expect(restore(db, dir, R2)).toMatchObject({ runsRestricted: 0, runsAlreadyRestricted: 4 });
    expect([markOf(db, 'noto'), markOf(db, 'perso')]).toEqual([MARK(R1, R2), { v: 1, ids: [R1, R2], incomplete: true }]);
    expect(markOf(db, 'futuro')).toEqual(was.futuro);
    expect(markOf(db, 'rotto')).toBeDefined();
  });

  it('scatti di timer e pianificazioni in attesa, e ciò che hanno già accodato: contrassegnati, mai sospesi', () => {
    const { db, dir } = open();
    event(db, 'T', TICK('timer'));
    event(db, 'P', TICK('schedule'));
    event(db, 'V', TICK('timer', { __restored: MARK(R2) }));
    event(db, 'fatto', TICK('timer'));
    event(db, 'stato', TICK('obs_status'));
    for (const id of ['T', 'P', 'V', 'stato']) delivery(db, id);
    delivery(db, 'fatto', { status: 'done' });
    run(db, 'nata', 'event:fatto:nata', ref('fatto', 'nata'), LIVE);
    expect(restore(db, dir)).toMatchObject({ timerEventsRestricted: 2, deliveriesHeld: 0, deliveriesUnchanged: 4, runsHeld: 0, runsRestricted: 1 });
    const mark = (id: string) => (JSON.parse(String(db.get<Row>('SELECT data FROM events WHERE id = ?', [id])!.data)) as Row).__restored;
    expect(['T', 'P', 'V', 'fatto', 'stato'].map(mark)).toEqual([MARK(R1), MARK(R1), MARK(R2), undefined, undefined]);
    expect(markOf(db, 'nata')).toEqual(MARK(R1));
  });

  it('timer: solo quelli accesi a scatto singolo, che restano accesi', () => {
    const { db, dir } = open();
    const store = new AutomationStore(db);
    for (const [id, enabled, repeat] of [['singolo', true, false], ['spento', false, false], ['periodico', true, true]] as const) store.saveTimer({ id, name: id, enabled, repeat, intervalSec: 60 } as unknown as TimerDef);
    expect(restore(db, dir)).toMatchObject({ timersRestricted: 1 });
    const defs = Object.fromEntries(rows(db, 'SELECT id, def FROM automation_timers').map((r) => [r.id, JSON.parse(String(r.def)) as Row]));
    expect([defs.singolo!.enabled, defs.singolo!.__restored, defs.spento!.__restored, defs.periodico!.__restored]).toEqual([true, MARK(R1), undefined, undefined]);
    expect(restore(db, dir, R2)).toMatchObject({ timersRestricted: 1 });
    expect((JSON.parse(String(db.get<Row>("SELECT def FROM automation_timers WHERE id = 'singolo'")!.def)) as Row).__restored).toEqual(MARK(R1, R2));
  });
});

describe('controllo obbligatorio delle sospensioni', () => {
  const faults: [string, string][] = [
    ['tabella assente', 'DROP TABLE restore_holds'],
    ['ripristini assenti', 'PRAGMA foreign_keys = OFF; DROP TABLE restore_finalizations'],
    ['colonna assente', 'DROP INDEX restore_holds_active; ALTER TABLE restore_holds RENAME COLUMN released_at TO altro'],
    ['indice assente', 'DROP INDEX restore_holds_active'],
    ['sostituita da una vista', "DROP TABLE restore_holds; CREATE VIEW restore_holds AS SELECT '' AS id, '' AS restore_id, 'run' AS kind, '' AS ref, '' AS reason, '' AS previous, '' AS held_at, NULL AS released_at, NULL AS released_by"],
    ['tipo sconosciuto', "PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF; INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at) VALUES ('h', 'r', 'altro', 'x', 'm', '{}', 'x')"],
  ];
  it('database integro: passa', () => {
    expect(() => requireHolds(open().db)).not.toThrow();
  });
  for (const [name, sql] of faults) {
    it(`${name}: StreamForge non parte, nessun servizio avviato, database intatto`, async () => {
      const dir = join(root, `d${++seq}`);
      cpSync(template, dir, { recursive: true });
      const db = new Database(join(dir, 'streamforge.db'));
      action(db, 'innocua', [node('core.log', { message: 'x' })]);
      run(db, 'coda', 'manual:admin', ref(null, 'coda'), { ...LIVE, action_id: 'innocua' });
      db.exec(sql);
      db.close();
      const started = [vi.spyOn(AutomationEngine.prototype, 'start'), vi.spyOn(EventBus.prototype, 'start')];
      await expect(startServer({ dataDir: dir })).rejects.toMatchObject({ name: 'RestoreSafetyError', code: 'holds_unavailable' });
      for (const s of started) expect(s).not.toHaveBeenCalled();
      const after = new Database(join(dir, 'streamforge.db'));
      opened.push(after);
      expect(statusOf(after, 'coda')).toBe('queued');
    });
  }
  it('lettura che fallisce: stesso rifiuto', async () => {
    const dir = join(root, `d${++seq}`);
    cpSync(template, dir, { recursive: true });
    const get = Database.prototype.get;
    vi.spyOn(Database.prototype, 'get').mockImplementation(function (this: Database, sql, p) {
      if (sql.includes('FROM restore_holds')) throw new Error('disk I/O error');
      return get.call(this, sql, p);
    });
    await expect(startServer({ dataDir: dir })).rejects.toMatchObject({ code: 'holds_unavailable' });
  });
});

describe('server vero dopo la finalizzazione', () => {
  it('E4-12: legami creati dalle API, audit eliminato, ripristino: tutte rifiutate, anche la simulazione; l’indipendente no', async () => {
    const { db, dir } = open();
    action(db, 'premio', [node('core.log', { message: 'x' })]);
    for (const id of ['O', 'L']) run(db, id, 'manual:admin', ref(null, id), { finished_at: Date.now() });
    db.close();
    opened.length = 0;
    const api = async (work: (post: (path: string, body?: unknown) => Promise<{ status: number; body: Row }>, d: Database) => Promise<void>) => {
      const s = await startServer({ dataDir: dir });
      try {
        const me = await login(s.base);
        await work((path, body) => call<Row>(s.base, me, 'POST', `/api/v1/automation/runs/${path}`, body), s.sf.ctx.db);
      } finally {
        await s.close();
      }
    };
    const ids: string[] = [];
    // La finalizzazione vera cerca il marker: per la prima fase non serve.
    cleanup(join(dir, 'restore'));
    await api(async (post, d) => {
      const done = (id: string) => waitUntil(() => statusOf(d, id) === 'done', 10_000);
      const make = async (path: string, body?: unknown) => {
        const r = await post(path, body);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        ids.push(String(r.body.runId));
        await done(ids.at(-1)!);
        return ids.at(-1)!;
      };
      await make('O/requeue');
    });
    const again = new Database(join(dir, 'streamforge.db'));
    opened.push(again);
    // Una simulazione di `O`, come la crea il debugger, e un «Esegui davvero» da lì.
    const store = new AutomationStore(again);
    const bus = new EventBus({ db: again, log } as never);
    const engine = new AutomationEngine({ store, bus, log, runHeld: () => false });
    const premio = store.action('premio')!;
    const sim = engine.createDebugRun(premio, { __replayOf: 'falso' }, 'admin', 'simulated', 'O');
    const free = engine.createDebugRun(premio, { __replayOf: 'O' }, 'admin', 'simulated');
    const link = (id: string) => (store.runRaw(id)!.args as Row).__replayOf;
    expect([link(sim), link(free)]).toEqual(['O', undefined]);
    expect(JSON.stringify([store.run(sim), store.run(free)])).not.toContain('__replayOf');
    again.run("UPDATE automation_runs SET status = 'done', started_at = 1, finished_at = ? WHERE id IN (?, ?)", [Date.now(), sim, free]);
    run(again, 'V', `run_real:${sim}`, ref(null, sim), { finished_at: Date.now() });
    audited(again, free, null);
    again.exec("DELETE FROM audit_log WHERE target IS NOT '" + free + "'; UPDATE automation_runs SET status = 'queued', started_at = NULL, finished_at = NULL WHERE id = 'O'");
    action(again, 'premio', [node('community.channel_reward')]);
    mkdirSync(join(dir, 'restore'), { recursive: true });
    writeFileSync(join(dir, 'restore', 'finalize.json'), '{}');
    expect(restore(again, dir)).toMatchObject({ runsHeld: 1, runsDerivedHeld: 3, runsDerivedIndeterminate: 0 });
    expect(Object.keys(reasons(again)).sort()).toEqual(['O', 'V', ids[0]!, sim].sort());
    action(again, 'premio', [node('core.log', { message: 'x' })]);
    again.close();
    opened.length = 0;
    await api(async (post) => {
      for (const id of ['O', ids[0]!, sim, 'V']) expect((await post(`${id}/requeue`)).body, id).toMatchObject({ error: 'restore_hold' });
      expect((await post(`${sim}/run-real`, { confirm: true })).body).toMatchObject({ error: 'restore_hold' });
      expect((await post('L/requeue')).status).toBe(200);
      expect((await post(`${free}/requeue`)).status).toBe(200);
    });
  });

  it('una simulazione conclusa ricorda che cosa ripeteva, qualunque cosa scriva l’automazione: se l’originale è sospesa vale come lei', async () => {
    const { db, dir } = open();
    action(db, 'premio', [node('core.set_argument', { name: '__replayOf', value: 'falso' })]);
    run(db, 'O', 'debug:admin', { ...ref(null, 'O'), __executionMode: 'simulated' }, { finished_at: Date.now() });
    db.close();
    opened.length = 0;
    cleanup(join(dir, 'restore'));
    const s = await startServer({ dataDir: dir });
    try {
      const me = await login(s.base);
      const d = s.sf.ctx.db;
      const post = (path: string, body?: unknown) => call<Row>(s.base, me, 'POST', `/api/v1/automation/runs/${path}`, body);
      const r = await post('O/requeue', { mode: 'simulated' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const sim = String(r.body.runId);
      await waitUntil(() => !['queued', 'running'].includes(statusOf(d, sim) ?? ''), 10_000);
      expect((JSON.parse(String(d.get<Row>('SELECT args FROM automation_runs WHERE id = ?', [sim])!.args)) as Row).__replayOf).toBe('O');
      d.run("INSERT INTO restore_finalizations (restore_id, protocol, binding, backup_created_at, finalized_at, sessions_revoked, bridge_devices_revoked) VALUES ('x', 4, 'b', '2026-01-01', '2026-01-01', 0, 0)");
      d.run("INSERT INTO restore_holds (id, restore_id, kind, ref, reason, held_at) VALUES ('h', 'x', 'run', 'O', 'prova', '2026-01-01')");
      expect((await post(`${sim}/requeue`)).body).toMatchObject({ error: 'restore_hold' });
    } finally {
      await s.close();
    }
  }, 20_000);

  it('timer a scatto singolo del backup: scatta una volta, il nodo vietato non parte e l’esecuzione resta sospesa', async () => {
    const { db, dir } = open();
    action(db, 'rete', [node('net.fetch', { url: 'http://127.0.0.1:9/' })]);
    const store = new AutomationStore(db);
    store.saveTimer({ id: 't', name: 't', enabled: true, repeat: false, intervalSec: 1, minMessages: 0 } as unknown as TimerDef);
    store.saveTrigger({ id: 'g', actionId: 'rete', type: 'timer', enabled: true, criteria: { timerId: 't' } } as never);
    // Anche lo scatto di una pianificazione rimasto in attesa: il motore ne legge la restrizione dalla riga salvata.
    action(db, 'attesa', [node('net.fetch', { url: 'http://127.0.0.1:9/' })]);
    store.saveTrigger({ id: 'h', actionId: 'attesa', type: 'schedule', enabled: true, criteria: { scheduleId: 'p' } } as never);
    event(db, 'P', TICK('schedule', { scheduleId: 'p' }));
    delivery(db, 'P');
    expect(restore(db, dir)).toMatchObject({ timersRestricted: 1, timerEventsRestricted: 1 });
    db.close();
    opened.length = 0;
    const net = vi.spyOn(globalThis, 'fetch');
    const s = await startServer({ dataDir: dir });
    try {
      const d = s.sf.ctx.db;
      await waitUntil(() => d.get("SELECT 1 AS x FROM automation_runs WHERE action_id = 'rete' AND status NOT IN ('queued', 'running')") !== undefined, 15_000);
      const r = rows(d, "SELECT id, status FROM automation_runs WHERE action_id = 'rete'");
      expect(r).toMatchObject([{ status: 'interrupted' }]);
      await waitUntil(() => d.get("SELECT 1 AS x FROM automation_runs WHERE action_id = 'attesa' AND status NOT IN ('queued', 'running')") !== undefined, 10_000);
      const p = rows(d, "SELECT id, status FROM automation_runs WHERE action_id = 'attesa'");
      expect(p).toMatchObject([{ status: 'interrupted' }]);
      expect(reasons(d)).toEqual({ [String(r[0]!.id)]: 'run_blocked', [String(p[0]!.id)]: 'run_blocked' });
      expect(net).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
  }, 30_000);
});

describe('sveglia dei nuovi tentativi', () => {
  /** Motore senza Scheduler; `gap`: attesa vera tra la ricerca nelle code e il calcolo della prossima sveglia. */
  function setup(gap = 0, isHeld: (id: string) => boolean = () => false) {
    const { db } = open();
    db.exec('DELETE FROM automation_runs');
    const store = new AutomationStore(db);
    const looks: number[] = [];
    const due = store.nextDue.bind(store);
    vi.spyOn(store, 'nextDue').mockImplementation((after) => {
      looks.push(Date.now());
      const end = Date.now() + (looks.length === 1 ? gap : 0);
      while (Date.now() < end);
      return due(after);
    });
    const engine = new AutomationEngine({ store, bus: new EventBus({ db, log } as never), log, runHeld: isHeld });
    engine.register('core.log', () => {});
    const add = (id: string, inMs: number, o: Row = {}) => run(db, id, 'retry:x', ref('E', 'x', { __runKey: 'x' }), { ...LIVE, action_id: 'innocua', attempt: 2, not_before: Date.now() + inMs, ...o });
    return { db, engine, looks, add };
  }
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('la scadenza passa durante la pianificazione: il tentativo parte da solo, senza altra attività', async () => {
    const { db, engine, add } = setup(80);
    add('R', 40);
    engine.start();
    await waitUntil(() => statusOf(db, 'R') === 'done', 3000);
    await engine.stop();
  });

  it('già scaduto, in scadenza durante la pianificazione e futuri: partono tutti, una volta', async () => {
    const { db, engine, add } = setup(80);
    for (const [id, ms] of [['a', -1000], ['b', 30], ['c', 60], ['d', 400]] as const) add(id, ms);
    engine.start();
    await waitUntil(() => rows(db, "SELECT 1 FROM automation_runs WHERE status = 'done'").length === 4, 5000);
    expect(rows(db, 'SELECT COUNT(*) AS n FROM automation_runs')).toEqual([{ n: 4 }]);
    await engine.stop();
  });

  it('coda in pausa, scadenza passata durante la pianificazione: una sola verifica in più, nessun ciclo', async () => {
    const { db, engine, looks, add } = setup(80);
    db.exec("UPDATE automation_queues SET paused = 1 WHERE id = 'default'");
    add('R', 40);
    engine.start();
    await pause(600);
    expect(looks.length).toBe(2);
    expect(statusOf(db, 'R')).toBe('queued');
    await engine.stop();
  });

  it('annullato mentre aspetta e sospeso: non partono, nessun ciclo', async () => {
    const { db, engine, looks, add } = setup(80, (id) => id === 'S');
    add('X', 40);
    add('S', 40);
    engine.start();
    expect(engine.cancel('X')).toBe(true);
    await pause(600);
    expect([statusOf(db, 'X'), statusOf(db, 'S')]).toEqual(['cancelled', expect.not.stringMatching(/done|running/)]);
    expect(looks.length).toBeLessThan(8);
    await engine.stop();
  });

  it('arresto prima della sveglia: nulla parte; un altro motore lo riprende', async () => {
    const { db, engine, add } = setup(80);
    add('R', 40);
    engine.start();
    await engine.stop();
    await pause(200);
    expect(statusOf(db, 'R')).toBe('queued');
    const next = new AutomationEngine({ store: new AutomationStore(db), bus: new EventBus({ db, log } as never), log, runHeld: () => false });
    next.register('core.log', () => {});
    next.start();
    await waitUntil(() => statusOf(db, 'R') === 'done', 3000);
    await next.stop();
  });
});
