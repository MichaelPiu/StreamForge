import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Fase 4 — Step 4.1.1: idempotenza delle sotto-azioni core sui punti (points.add, points.transfer,
// points.award_active). Un nuovo tentativo della stessa esecuzione (dopo un errore o dopo un riavvio)
// non deve accreditare né trasferire due volte; esecuzioni, nodi e ripetizioni distinte restano distinte.

let srv: TestServer;
let s: Session;
let dir: string;

const db = () => srv.sf.ctx.db;
const balance = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const rows = (user: string) => db().all<{ delta: number; kind: string; idem_key: string | null }>("SELECT delta, kind, idem_key FROM points_ledger WHERE user = ? AND currency = 'points' ORDER BY created_at, id", [user]);
const runs = (actionId: string) => db().all<{ id: string; status: string; attempt: number; source: string; args: string }>('SELECT id, status, attempt, source, args FROM automation_runs WHERE action_id = ? ORDER BY attempt, rowid', [actionId]);
const settled = (actionId: string, n: number) => () => {
  const r = runs(actionId);
  return r.length === n && r.every((x) => x.status !== 'queued' && x.status !== 'running');
};

/** Sotto-azione che fallisce sempre in modo deterministico (importo non valido). */
const failing = { id: 'boom', type: 'points.transfer', enabled: true, params: { from: 'nessuno', to: 'altro', amount: '0' } };
const node = (id: string, type: string, params: Record<string, unknown>, children?: unknown[]) => ({ id, type, enabled: true, params, ...(children ? { children } : {}) });

async function action(body: Record<string, unknown>): Promise<string> {
  const r = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { queueId: 'default', retryDelayMs: 100, ...body });
  expect(r.status).toBe(201);
  created.push(r.body.id);
  return r.body.id;
}
/** Azioni del test in corso: eliminate alla fine, così un follow successivo non le riattiva. */
const created: string[] = [];
async function give(user: string, delta: number): Promise<void> {
  expect((await call(srv.base, s, 'POST', '/api/v1/automation/points', { user, delta, reason: 'saldo di prova' })).status).toBe(200);
}
let seq = 0;
const follow = (login: string) => srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: `p41-${++seq}`, user: { id: login, login, displayName: login }, data: {} });

async function invariants(): Promise<void> {
  const v = await call<{ ok: boolean; mismatches: unknown[] }>(srv.base, s, 'GET', '/api/v1/automation/points/verify');
  expect(v.status).toBe(200);
  expect(v.body).toMatchObject({ ok: true, mismatches: [] });
  expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_points WHERE points < 0')!.n).toBe(0);
  expect(db().get<{ n: number }>("SELECT COUNT(*) AS n FROM points_ledger WHERE currency = 'points' AND balance_after < 0")!.n).toBe(0);
  expect(
    db().all(`SELECT p.user FROM automation_points p
                LEFT JOIN (SELECT user, SUM(delta) AS s FROM points_ledger WHERE currency = 'points' GROUP BY user) l ON l.user = p.user
               WHERE COALESCE(l.s, 0) <> p.points`),
  ).toEqual([]);
}

beforeAll(async () => {
  dir = tempDir('sf-p41-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
});

afterEach(async () => {
  for (const id of created.splice(0)) expect((await call(srv.base, s, 'DELETE', `/api/v1/automation/actions/${id}`)).status).toBe(200);
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('points.add', () => {
  it('points.add 10 seguito da una sotto-azione fallita, maxAttempts 3 → un solo accredito di 10', async () => {
    const a = await action({ name: 'add + errore', maxAttempts: 3, subActions: [node('n1', 'points.add', { user: '%userLogin%', amount: '10' }), failing], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('r1');
    await waitUntil(settled(a, 3), 10_000);
    const r = runs(a);
    expect(r.map((x) => [x.status, x.attempt])).toEqual([['failed', 1], ['failed', 2], ['failed', 3]]);
    expect(balance('twitch:r1')).toBe(10);
    const l = rows('twitch:r1');
    expect(l).toHaveLength(1);
    // Chiave deterministica: id del primo tentativo + azione + nodo + occorrenza.
    expect(l[0]!.idem_key).toBe(`sa:${r[0]!.id}:${a}:n1:1`);
    // I nuovi tentativi portano l'id del primo tentativo, sempre lo stesso.
    expect(r.slice(1).map((x) => (JSON.parse(x.args) as Record<string, unknown>).__runKey)).toEqual([r[0]!.id, r[0]!.id]);
    await invariants();
  });

  it('due sotto-azioni distinte e un ciclo nella stessa esecuzione operano tutte, una volta sola anche con i nuovi tentativi', async () => {
    const a = await action({
      name: 'più nodi',
      maxAttempts: 2,
      subActions: [
        node('a1', 'points.add', { user: '%userLogin%', amount: '10' }),
        node('a2', 'points.add', { user: '%userLogin%', amount: '5' }),
        node('rep', 'logic.repeat', { count: '3' }, [node('a3', 'points.add', { user: '%userLogin%', amount: '1' })]),
        failing,
      ],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('r2');
    await waitUntil(settled(a, 2), 10_000);
    expect(balance('twitch:r2')).toBe(10 + 5 + 3);
    expect(rows('twitch:r2').map((x) => x.idem_key!.split(':').slice(-2).join(':'))).toEqual(['a1:1', 'a2:1', 'a3:1', 'a3:2', 'a3:3']);
    await invariants();
  });

  it('la stessa macro chiamata due volte nella stessa esecuzione accredita due volte (intenzionale)', async () => {
    const m = await action({ name: 'macro punti', kind: 'macro', inputs: [{ name: 'chi', required: true }], subActions: [node('m1', 'points.add', { user: '%chi%', amount: '4' })] });
    const a = await action({
      name: 'chiama due volte',
      maxAttempts: 2,
      subActions: [node('c1', 'core.call_macro', { macroId: m, inputs: '{"chi": "%userLogin%"}' }), node('c2', 'core.call_macro', { macroId: m, inputs: '{"chi": "%userLogin%"}' }), failing],
      triggers: [{ type: 'event.follow', criteria: {} }],
    });
    follow('r3');
    await waitUntil(settled(a, 2), 10_000);
    expect(runs(a).map((x) => x.status)).toEqual(['failed', 'failed']);
    expect(balance('twitch:r3')).toBe(8);
    expect(rows('twitch:r3')).toHaveLength(2);
    await invariants();
  });

  it('esecuzioni diverse della stessa azione restano distinte: nuovi eventi e rimessa in coda manuale accreditano', async () => {
    const a = await action({ name: 'add semplice', subActions: [node('n1', 'points.add', { user: '%userLogin%', amount: '3' })], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('r4');
    follow('r4');
    await waitUntil(settled(a, 2), 10_000);
    expect(balance('twitch:r4')).toBe(6);
    const first = runs(a)[0]!;
    const rq = await call<{ runId: string }>(srv.base, s, 'POST', `/api/v1/automation/runs/${first.id}/requeue`);
    expect(rq.status).toBe(200);
    await waitUntil(settled(a, 3), 10_000);
    expect(balance('twitch:r4')).toBe(9);
    expect(new Set(rows('twitch:r4').map((x) => x.idem_key)).size).toBe(3);
    await invariants();
  });

  it('ripresa dopo un riavvio: l’esecuzione interrotta viene ripetuta senza un secondo accredito', async () => {
    const a = await action({ name: 'interrotta', maxAttempts: 2, subActions: [node('n1', 'points.add', { user: '%userLogin%', amount: '10' })], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('r5');
    await waitUntil(settled(a, 1), 10_000);
    expect(balance('twitch:r5')).toBe(10);
    // Stato lasciato da un processo terminato durante l'esecuzione (dopo l'accredito).
    db().run("UPDATE automation_runs SET status = 'running' WHERE action_id = ?", [a]);
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await waitUntil(settled(a, 2), 10_000);
    const r = runs(a);
    expect(r.map((x) => [x.status, x.source.split(':')[0]])).toEqual([['interrupted', 'event'], ['done', 'retry']]);
    expect(balance('twitch:r5')).toBe(10);
    expect(rows('twitch:r5')).toHaveLength(1);
    await invariants();
  });

  it('ripresa dopo un riavvio di un tentativo successivo al primo: conserva la chiave del primo tentativo', async () => {
    const a = await action({ name: 'interrotta al secondo', maxAttempts: 3, retryDelayMs: 300_000, subActions: [node('n1', 'points.add', { user: '%userLogin%', amount: '10' }), failing], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('r6');
    await waitUntil(() => runs(a).length === 2, 10_000); // il secondo tentativo attende 5 minuti
    const second = runs(a)[1]!;
    expect(second.status).toBe('queued');
    db().run("UPDATE automation_runs SET status = 'running' WHERE id = ?", [second.id]);
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await waitUntil(settled(a, 3), 10_000);
    expect(runs(a).map((x) => [x.status, x.attempt])).toEqual([['failed', 1], ['interrupted', 2], ['failed', 3]]);
    expect(balance('twitch:r6')).toBe(10);
    expect(rows('twitch:r6')).toHaveLength(1);
    await invariants();
  });
});

describe('points.transfer', () => {
  it('trasferimento seguito da un errore, maxAttempts 3 → un solo addebito e un solo accredito', async () => {
    await give('twitch:da', 100);
    const a = await action({ name: 'trasferisci + errore', maxAttempts: 3, subActions: [node('t1', 'points.transfer', { from: 'da', to: 'a', amount: '30' }), failing], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('qualcuno');
    await waitUntil(settled(a, 3), 10_000);
    expect(balance('twitch:da')).toBe(70);
    expect(balance('twitch:a')).toBe(30);
    expect(rows('twitch:da').filter((x) => x.kind === 'transfer')).toHaveLength(1);
    expect(rows('twitch:a')).toHaveLength(1);
    expect(rows('twitch:da').find((x) => x.kind === 'transfer')!.idem_key).toMatch(/:t1:1:out$/);
    expect(rows('twitch:a')[0]!.idem_key).toMatch(/:t1:1:in$/);
    await invariants();
  });

  it('saldo insufficiente: nessuna riga, nessun saldo negativo, anche con i nuovi tentativi', async () => {
    await give('twitch:povero', 5);
    const a = await action({ name: 'trasferisci troppo', maxAttempts: 3, subActions: [node('t1', 'points.transfer', { from: 'povero', to: 'ricco', amount: '30' }), failing], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('qualcuno2');
    await waitUntil(settled(a, 3), 10_000);
    expect(balance('twitch:povero')).toBe(5);
    expect(balance('twitch:ricco')).toBe(0);
    await invariants();
  });
});

describe('points.award_active', () => {
  it('punti agli attivi seguiti da un errore, maxAttempts 3 → ogni utente coinvolto riceve una sola volta', async () => {
    const users = ['att1', 'att2', 'att3'];
    for (const u of users) srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', sourceId: `p41-chat-${u}`, user: { id: u, login: u, displayName: u }, message: 'ciao', data: { roles: ['viewer'] } });
    await waitUntil(() => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM automation_chatters WHERE display_name IN (${users.map(() => '?').join(',')})`, users)!.n === 3, 5000);
    const keys = db().all<{ user: string }>(`SELECT user FROM automation_chatters WHERE display_name IN (${users.map(() => '?').join(',')})`, users).map((r) => (r.user.includes(':') ? r.user : `twitch:${r.user}`));
    const before = Object.fromEntries(keys.map((k) => [k, balance(k)]));
    const a = await action({ name: 'attivi + errore', maxAttempts: 3, subActions: [node('w1', 'points.award_active', { amount: '7', minutes: '10' }), failing], triggers: [{ type: 'event.follow', criteria: {} }] });
    follow('qualcuno3');
    await waitUntil(settled(a, 3), 10_000);
    for (const k of keys) {
      expect(balance(k)).toBe(before[k]! + 7);
      expect(rows(k).filter((x) => x.kind === 'automation')).toHaveLength(1);
    }
    const allKeys = keys.flatMap((k) => rows(k).filter((x) => x.kind === 'automation').map((x) => x.idem_key!));
    expect(new Set(allKeys).size).toBe(keys.length); // una chiave diversa per utente
    expect(allKeys.every((k) => k.length <= 200)).toBe(true);
    await invariants();
  });
});
