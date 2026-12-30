import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActionRunDto } from '@streamforge/shared';
import { AuditLog } from '../src/core/audit.ts';
import { Database } from '../src/core/db/database.ts';
import { EventBus } from '../src/core/events/bus.ts';
import { createLogger } from '../src/core/logger.ts';
import { finalizeRestore, type RestoreIdentity } from '../src/core/restore-safety.ts';
import { ACTOR_ADMIN, AUTOMATION_SUBSCRIBER, RunReplayError } from '../src/modules/automation/engine.ts';
import { AutomationStore } from '../src/modules/automation/store.ts';
import { holdAutomation } from '../src/modules/community/channel-rewards-restore-runs.ts';
import { holdChannelRewards } from '../src/modules/community/channel-rewards-restore.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4b — un'esecuzione sospesa dopo un ripristino non riparte: né su richiesta, né dalle code, né come simulazione. Server,
// motore, bus, audit e SQLite reali su file temporanei; dati sintetici. `test.effect` è una spia al posto di un effetto esterno.

let srv: TestServer;
let s: Session;
let dir: string;
let seq = 0;
let effects: string[] = [];
let onEffect: (runId: string) => void = () => {};
const engine = () => srv.sf.modules.automation.engine;
const db = () => srv.sf.ctx.db;
const probe = () =>
  engine().register('test.effect', (c) => {
    effects.push(c.runId);
    onEffect(c.runId);
  }, { category: 'Prova', label: 'effetto', params: [], effect: 'external' });

const node = (type: string, params: Record<string, unknown> = {}) => ({ id: `h${++seq}`, type, enabled: true, params });
const effect = () => node('test.effect');
/** Per ciò che riparte da solo dopo un riavvio, prima che la spia sia di nuovo registrata. */
const LOG = () => node('core.log', { message: 'x' });
const api = <T = { runId: string; mode: string; error?: string; message?: string }>(method: string, path: string, body?: unknown, as: Session | null = s, headers?: Record<string, string>) => call<T>(srv.base, as, method, path, body, headers);
const action = async (subActions: unknown[] = [effect()], o: Record<string, unknown> = {}) => {
  const r = await api<{ id: string }>('POST', '/api/v1/automation/actions', { name: `sospese ${++seq}`, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
type Row = Record<string, unknown>;
const run = (d: Database, actionId: string, o: Row = {}): string => {
  const id = String(o.id ?? `run-${++seq}`);
  const r: Row = { id, action_id: actionId, action_name: 'nome', queue_id: 'default', status: 'interrupted', attempt: 1, source: 'manual:admin', args: JSON.stringify({ __actor: ACTOR_ADMIN, __runKey: `chiave-${id}`, saluto: 'ciao' }), queued_at: 1000 + seq, not_before: 0, started_at: Date.now(), finished_at: null, error: null, ...o };
  d.run(`INSERT INTO automation_runs (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, Object.values(r) as never);
  return id;
};
const hold = (d: Database, ref: string, released = false) => {
  const id = `m${++seq}`;
  d.run('INSERT INTO restore_finalizations VALUES (?, 3, ?, ?, ?, 0, 0)', [id, id, 'x', 'x']);
  d.run('INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at, released_at, released_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [`h${id}`, id, 'run', ref, 'prova', '{}', 'x', released ? 'y' : null, released ? 'admin' : null]);
};
const release = (ref: string) => db().run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE ref = ? AND released_at IS NULL", [ref]);
const row = (id: string) => ({ ...db().get<Row>('SELECT * FROM automation_runs WHERE id = ?', [id])! });
const runs = (a: string) => db().all<{ id: string; status: string; source: string }>('SELECT id, status, source FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const holds = () => db().all('SELECT * FROM restore_holds ORDER BY id');
const audits = (target: string) => db().all<{ action: string; actor_type: string; actor_id: string | null; details: string | null }>('SELECT action, actor_type, actor_id, details FROM audit_log WHERE target = ? ORDER BY id', [target]);
const userId = (name: string) => db().get<{ id: string }>('SELECT id FROM users WHERE username = ?', [name])!.id;
const queue = (id: string, paused: boolean) => api('PUT', `/api/v1/automation/queues/${id}`, { name: id, blocking: true, paused });
const quiet = () => new Promise((r) => setTimeout(r, 150));
const done = (id: string) => waitUntil(() => !['queued', 'running'].includes(String(row(id).status)), 5000);
const HELD = /^Sospesa dopo il ripristino di un backup/;
const BLOCKED = 'automation.restore_hold_blocked';

const OPS = [
  ['requeue', 'requeue', undefined, 'requeue'],
  ['simulazione', 'requeue', { mode: 'simulated' }, 'simulate'],
  ['effetti reali', 'run-real', { confirm: true }, 'run_real'],
] as const;

/** Ferma il server, modifica il database e lo riavvia. */
async function restart(edit: (d: Database) => void): Promise<void> {
  await srv.close();
  const d = new Database(join(dir, 'streamforge.db'));
  try {
    edit(d);
  } finally {
    d.close();
  }
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}

beforeAll(async () => {
  dir = tempDir('sf-run-holds-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  probe();
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  effects = [];
  onEffect = () => {};
});

describe('richieste esplicite', () => {
  const kinds: [string, Row][] = [
    ['reale', {}],
    ['di modalità sconosciuta, mai avviata', { started_at: null, source: 'event:E:x' }],
    ['sessione simulata', { source: 'debug:admin', queue_id: '__debug', args: JSON.stringify({ __executionMode: 'simulated' }) }],
    ['sessione di modalità sconosciuta', { source: 'debug:admin', queue_id: '__debug' }],
  ];
  for (const [name, o] of kinds) {
    it(`${name}: Riesegui, simulazione ed effetti reali sono 409, senza righe, sessioni o effetti nuovi`, async () => {
      const a = await action();
      const id = run(db(), a, o);
      hold(db(), id);
      const before = [row(id), holds(), srv.sf.modules.automation.debug.list().length];
      for (const [label, path, body, operation] of OPS) {
        const r = await api('POST', `/api/v1/automation/runs/${id}/${path}`, body);
        expect([r.status, r.body.error], label).toEqual([409, 'restore_hold']);
        expect(r.body.message).toMatch(/ripristino/);
        const last = audits(id).at(-1)!;
        expect({ ...last, details: JSON.parse(last.details!) }).toEqual({ action: BLOCKED, actor_type: 'user', actor_id: userId('admin'), details: { operation: name === 'sessione simulata' && operation === 'requeue' ? 'simulate' : operation } });
      }
      expect(audits(id)).toHaveLength(3);
      await quiet();
      expect([row(id), holds(), srv.sf.modules.automation.debug.list().length]).toEqual(before);
      expect([runs(a).length, effects]).toEqual([1, []]);
    });
  }

  it('il motore rifiuta da solo, senza la rotta; l’audit nella transazione di `runReal` non viene chiamato', async () => {
    const a = await action();
    const id = run(db(), a, {});
    hold(db(), id);
    let recorded = 0;
    for (const f of [() => engine().requeue(id), () => engine().runReal(id, () => void recorded++), () => engine().refuseHeld(id)]) {
      let error: unknown;
      try {
        f();
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(RunReplayError);
      expect((error as RunReplayError).code).toBe('restore_hold');
    }
    expect([recorded, runs(a).length, effects]).toEqual([0, 1, []]);
  });

  it('un id nuovo non aggira la sospensione: riesecuzioni e tentativi di una sospesa valgono come lei, un’azione accodata no', async () => {
    const a = await action();
    const held = run(db(), a, {});
    hold(db(), held);
    const second = run(db(), a, { status: 'done', source: `requeue:${held}` });
    const third = run(db(), a, { status: 'failed', source: `retry:${second}` });
    const fourth = run(db(), a, { status: 'done', source: `run_real:${third}` });
    for (const id of [second, third, fourth]) {
      expect((await api('POST', `/api/v1/automation/runs/${id}/requeue`)).body.error, id).toBe('restore_hold');
      expect(audits(id)).toHaveLength(1);
    }
    expect(effects).toEqual([]);
    const child = run(db(), a, { status: 'done', source: `action:${held}` });
    const orphan = run(db(), a, { status: 'done', source: 'requeue:eliminata' });
    for (const id of [child, orphan]) {
      const r = await api('POST', `/api/v1/automation/runs/${id}/requeue`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await done(r.body.runId);
    }
    expect(effects).toHaveLength(2);
  });

  it('un legame circolare non blocca la ricerca', async () => {
    const a = await action();
    const x = run(db(), a, { id: `x-${seq}`, status: 'done', source: `requeue:y-${seq}` });
    const y = run(db(), a, { id: x.replace('x', 'y'), status: 'done', source: `requeue:${x}` });
    expect(() => engine().refuseHeld(x)).not.toThrow();
    hold(db(), y);
    expect(() => engine().refuseHeld(x)).toThrow(RunReplayError);
  });

  it('ordinarie e rilasciate funzionano come prima, con i loro errori; più sospensioni valgono finché ne resta una', async () => {
    const a = await action();
    const plain = run(db(), a, { status: 'done' });
    const freed = run(db(), a, {});
    hold(db(), freed, true);
    for (const id of [plain, freed]) {
      const r = await api('POST', `/api/v1/automation/runs/${id}/requeue`);
      expect([r.status, r.body.mode]).toEqual([200, 'real']);
      await done(r.body.runId);
      expect((await api('POST', `/api/v1/automation/runs/${id}/requeue`, { mode: 'simulated' })).body.error).toBe('real_run');
      expect((await api('POST', `/api/v1/automation/runs/${id}/run-real`, { confirm: true })).body.error).toBe('already_real');
      expect(audits(id)).toEqual([]);
    }
    expect(effects).toHaveLength(2);
    hold(db(), plain);
    hold(db(), plain);
    db().run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE id = (SELECT MIN(id) FROM restore_holds WHERE ref = ?)", [plain]);
    expect((await api('POST', `/api/v1/automation/runs/${plain}/requeue`)).body.error).toBe('restore_hold');
    release(plain);
    const r = await api('POST', `/api/v1/automation/runs/${plain}/requeue`);
    expect(r.status).toBe(200);
    await done(r.body.runId);
    expect(effects).toHaveLength(3);
  });

  it('assente, corpo non valido, sessione, CSRF, Origin: come prima e senza audit; un moderatore riceve lo stesso 409', async () => {
    const a = await action();
    const id = run(db(), a, {});
    hold(db(), id);
    expect((await api('POST', '/api/v1/automation/runs/inesistente/requeue')).status).toBe(404);
    for (const [path, body] of [['requeue', { mode: 'real' }], ['run-real', {}]] as const) expect((await api('POST', `/api/v1/automation/runs/${id}/${path}`, body)).status).toBe(400);
    for (const [, path, body] of OPS) {
      const url = `/api/v1/automation/runs/${id}/${path}`;
      expect((await api('POST', url, body, null)).status).toBe(401);
      expect((await api('POST', url, body, { ...s, csrf: 'errato' })).status).toBe(403);
      expect((await api('POST', url, body, s, { origin: 'https://altrove.example' })).status).toBe(403);
    }
    expect(audits(id)).toEqual([]);
    await api('POST', '/api/v1/auth/users', { username: 'mod-sosp', password: 'password-moderatore-m', role: 'moderator' });
    const mod = await login(srv.base, 'mod-sosp', 'password-moderatore-m');
    expect((await api('POST', `/api/v1/automation/runs/${id}/requeue`, undefined, mod)).status).toBe(409);
    expect(audits(id).map((x) => x.actor_id)).toEqual([userId('mod-sosp')]);
    expect(effects).toEqual([]);
  });

  it('audit non scrivibile: resta 409. Sospensioni illeggibili: 500 e nulla parte, nemmeno per un’esecuzione ordinaria', async () => {
    const a = await action();
    const held = run(db(), a, {});
    const plain = run(db(), a, { status: 'done' });
    hold(db(), held);
    db().exec(`CREATE TRIGGER ferma BEFORE INSERT ON audit_log WHEN NEW.action = '${BLOCKED}' BEGIN SELECT RAISE(ABORT, 'audit pieno'); END`);
    const refused: unknown[] = [];
    for (const [, path, body] of OPS) refused.push((await api('POST', `/api/v1/automation/runs/${held}/${path}`, body)).body.error);
    db().exec('DROP TRIGGER ferma');
    expect(refused).toEqual(['restore_hold', 'restore_hold', 'restore_hold']);
    db().exec('ALTER TABLE restore_holds RENAME TO altrove');
    const broken: [number, unknown][] = [];
    for (const id of [held, plain]) for (const [, path, body] of OPS) {
      const r = await api('POST', `/api/v1/automation/runs/${id}/${path}`, body);
      broken.push([r.status, r.body.error === 'restore_hold']);
    }
    db().exec('ALTER TABLE altrove RENAME TO restore_holds');
    expect(broken).toEqual(Array.from({ length: 6 }, () => [500, false]));
    await quiet();
    expect([audits(held), runs(a).length, effects]).toEqual([[], 2, []]);
  });
});

describe('code', () => {
  it('sospesa ma di nuovo in coda: torna ferma senza occupare la coda; argomenti, tentativi e sospensione restano', async () => {
    const a = await action();
    const always = await action([effect()], { alwaysRun: true });
    await queue('stretta', true);
    const held = run(db(), a, { queue_id: 'stretta', status: 'queued', attempt: 2, error: 'guasto', started_at: null });
    const first = run(db(), a, { queue_id: 'stretta', status: 'queued', error: 'Sospesa dopo il ripristino di un backup: motivo originale', started_at: null });
    const derived = run(db(), a, { queue_id: 'stretta', status: 'queued', source: `requeue:${held}`, started_at: null });
    const urgent = run(db(), always, { queue_id: 'stretta', status: 'queued', started_at: null });
    const plain = run(db(), a, { queue_id: 'stretta', status: 'queued', started_at: null, queued_at: 9e12 });
    for (const id of [held, first, urgent]) hold(db(), id);
    const before = Object.fromEntries([held, first, derived, urgent].map((id) => [id, row(id)]));
    const holdsBefore = holds();
    await queue('stretta', false);
    await done(plain);
    await quiet();
    expect(effects).toEqual([plain]);
    for (const id of [held, first, derived, urgent]) {
      const r = row(id);
      expect(r).toEqual({ ...before[id], status: 'interrupted', finished_at: expect.any(Number), error: expect.stringMatching(HELD) });
    }
    expect(row(held).error).toMatch(/\. Errore precedente: guasto$/);
    expect(row(first).error).toBe('Sospesa dopo il ripristino di un backup: motivo originale');
    expect(holds()).toEqual(holdsBefore);
    expect(runs(a)).toHaveLength(4);
    expect((await api<ActionRunDto>('GET', `/api/v1/automation/runs/${held}`)).body.error).toMatch(HELD);
    // Solo cronologia e log: l'audit è per le richieste di una persona.
    expect([held, first, derived, urgent].flatMap(audits)).toEqual([]);
    expect(srv.logs.text).toContain('Esecuzione sospesa dopo un ripristino: non avviata');
  });

  it('coda in pausa: la sospesa resta dov’è finché la coda non riparte; se nel frattempo è rilasciata, si esegue', async () => {
    const a = await action();
    await queue('pausa', true);
    const id = run(db(), a, { queue_id: 'pausa', status: 'queued', started_at: null });
    hold(db(), id);
    engine().pump();
    await quiet();
    expect([row(id).status, effects]).toEqual(['queued', []]);
    release(id);
    await queue('pausa', false);
    await done(id);
    expect([row(id).status, effects]).toEqual(['done', [id]]);
  });

  it('sospensioni illeggibili: nulla parte e nulla cambia; alla prima occasione ordinaria la coda riprende', async () => {
    const a = await action();
    await queue('guasta', true);
    const id = run(db(), a, { queue_id: 'guasta', status: 'queued', started_at: null });
    const before = row(id);
    db().exec('ALTER TABLE restore_holds RENAME TO altrove');
    await queue('guasta', false);
    await quiet();
    db().exec('ALTER TABLE altrove RENAME TO restore_holds');
    expect([row(id), effects]).toEqual([before, []]);
    expect(srv.logs.text).toContain('Sospensione non verificabile');
    engine().pump();
    await done(id);
    expect(effects).toEqual([id]);
  });

  it('nessun nuovo tentativo automatico se la sospensione compare o non è leggibile; altrimenti come prima', async () => {
    const a = await action([effect(), node('core.fail', { message: 'no' })], { maxAttempts: 2 });
    const start = async () => {
      const id = engine().enqueue(a, {}, 'manual:admin')!;
      await done(id);
      return id;
    };
    const plain = await start();
    await waitUntil(() => runs(a).length === 2);
    await done(runs(a)[1]!.id);
    expect(runs(a)[1]!.source).toBe(`retry:${plain}`);
    onEffect = (id) => hold(db(), id);
    const held = await start();
    onEffect = () => db().exec('ALTER TABLE restore_holds RENAME TO altrove');
    const unknown = await start();
    db().exec('ALTER TABLE altrove RENAME TO restore_holds');
    await quiet();
    expect(runs(a).map((r) => [r.id, r.status])).toEqual([[plain, 'failed'], [runs(a)[1]!.id, 'failed'], [held, 'failed'], [unknown, 'failed']]);
  });
});

describe('riavvio', () => {
  it('sospesa di nuovo in corso o in coda, e derivate dirette: nessuna riparte; le ordinarie sì, con i loro tentativi', async () => {
    const a = await action([LOG()], { maxAttempts: 3 });
    const ids: Record<string, string> = {};
    await restart((d) => {
      ids.running = run(d, a, { status: 'running' });
      ids.queued = run(d, a, { status: 'queued', started_at: null });
      ids.derived = run(d, a, { status: 'running', source: `retry:${ids.running}`, attempt: 2 });
      ids.simulated = run(d, a, { status: 'queued', source: `requeue:${run(d, a, { status: 'done', source: 'debug:admin', queue_id: '__debug' })}`, started_at: null });
      for (const id of [ids.running, ids.queued, ids.simulated]) hold(d, id);
      ids.plain = run(d, a, { status: 'running' });
      ids.waiting = run(d, a, { status: 'queued', started_at: null });
    });
    await waitUntil(() => runs(a).some((r) => r.source === `retry:${ids.plain}` && r.status !== 'queued') && row(ids.waiting!).status !== 'queued', 5000);
    await quiet();
    for (const k of ['running', 'queued', 'derived', 'simulated']) expect(row(ids[k]!), k).toMatchObject({ status: 'interrupted', error: expect.stringMatching(HELD) });
    expect(runs(a).filter((r) => r.source.startsWith('retry:')).map((r) => r.source)).toEqual([`retry:${ids.running}`, `retry:${ids.plain}`]);
    expect(runs(a).filter((r) => r.status === 'done').map((r) => r.id)).toEqual(expect.arrayContaining([ids.waiting, runs(a).find((r) => r.source === `retry:${ids.plain}`)!.id]));
    for (const k of ['running', 'queued', 'derived', 'simulated']) expect(audits(ids[k]!), k).toEqual([]);
  }, 20_000);

  it('percorso intero: finalizzazione vera, poi Riesegui, simulazione, effetti reali e Riprova rifiutati; l’ordinario prosegue', async () => {
    const reward = await action([effect(), node('community.channel_reward')], { maxAttempts: 1 });
    const other = await action([LOG()], { maxAttempts: 1 });
    const event = { rewardId: 'rw', redemptionId: 'rd', rewardTitle: 'T', broadcasterId: '123' };
    let ordinary = '';
    await restart((d) => {
      // Solo i dati di questa prova: le sospensioni dei test precedenti hanno derivate, che la finalizzazione sospende (G12, restore-genealogy.test.ts).
      d.exec('DELETE FROM restore_holds; DELETE FROM automation_runs');
      d.run("INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, user_id, user_login, user_display_name, data, is_test) VALUES ('EVT', 'twitch', 'channel_points', 'EVT', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '7', 'u', 'U', ?, 0)", [JSON.stringify(event)]);
      d.run("INSERT INTO event_deliveries (event_id, subscriber, status, attempts, next_attempt_at, updated_at) VALUES ('EVT', ?, 'pending', 1, 0, 1)", [AUTOMATION_SUBSCRIBER]);
      run(d, reward, { id: 'riscatto', status: 'queued', started_at: null, source: 'event:EVT:t', args: JSON.stringify({ __eventRef: { eventId: 'EVT', runId: 'riscatto' }, __actor: 'twitch:u' }) });
      ordinary = run(d, other, { status: 'queued', started_at: null, source: 'event:ALTRO:t', args: '{}' });
      const tmp = join(dir, 'finalizzazione');
      mkdirSync(join(tmp, 'restore'), { recursive: true });
      writeFileSync(join(tmp, 'restore', 'finalize.json'), '{}');
      const log = createLogger({ level: 'silent' });
      const bus = new EventBus({ db: d, log });
      finalizeRestore(d, tmp, { restoreId: 'intero', stagedAt: '2026-01-02', backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', migrations: 1, binding: 'b-intero' } as RestoreIdentity, {
        log,
        audit: new AuditLog(d),
        revokeSessions: () => 0,
        revokeBridgeDevices: () => 0,
        hold: (id, at) => ({ ...holdChannelRewards(d, id, at), ...holdAutomation(d, new AutomationStore(d), (e) => bus.getEvent(e), id, at) }),
      });
      expect(d.all<{ ref: string }>("SELECT ref FROM restore_holds WHERE restore_id = 'intero' ORDER BY ref").map((h) => h.ref)).toEqual([`EVT:${AUTOMATION_SUBSCRIBER}`, 'riscatto']);
    });
    await done(ordinary);
    const before = row('riscatto');
    for (const [label, path, body] of OPS) expect((await api('POST', `/api/v1/automation/runs/riscatto/${path}`, body)).body.error, label).toBe('restore_hold');
    expect((await api('POST', '/api/v1/events/deliveries/retry', { eventId: 'EVT', subscriber: AUTOMATION_SUBSCRIBER })).body.error).toBe('restore_hold');
    await quiet();
    expect([row('riscatto'), runs(reward).length, row(ordinary).status]).toEqual([before, 1, 'done']);
    expect(db().get<{ status: string }>("SELECT status FROM event_deliveries WHERE event_id = 'EVT'")!.status).toBe('dead');
  }, 20_000);
});
