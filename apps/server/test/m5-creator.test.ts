import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionRunDto, GoalDto, NowPlaying, StreamEvent, SupporterDto } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import type { CreatorModule } from '../src/modules/creator/module.ts';
import { contribution } from '../src/modules/creator/service.ts';
import { hourBucket } from '../src/modules/creator/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// M5 — modulo Creator. Nessuna API esterna: gli eventi di piattaforma sono pubblicati sull'Event Bus
// come farebbero gli adattatori Twitch e YouTube (integrazione simulata).

async function serverWith(modules: string[], dir = tempDir()): Promise<{ srv: TestServer; dir: string }> {
  const first = await startServer({ dataDir: dir });
  await first.close();
  const db = new Database(join(dir, 'streamforge.db'));
  for (const m of modules) db.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', [m, '']);
  db.close();
  return { srv: await startServer({ dataDir: dir }), dir };
}

const creatorOf = (srv: TestServer): CreatorModule | null => srv.sf.modules.creator;

describe('contribution()', () => {
  it('conta per metrica, regali, valuta e bits', () => {
    const ev = (type: string, extra: Partial<StreamEvent> = {}) => ({ type, amount: null, data: {}, ...extra }) as Pick<StreamEvent, 'type' | 'amount' | 'data'>;
    expect(contribution('follows', ev('follow'), null)).toBe(1);
    expect(contribution('follows', ev('sub'), null)).toBe(0);
    expect(contribution('subs', ev('gift_sub', { data: { count: 5 } }), null)).toBe(5);
    expect(contribution('subs', ev('membership'), null)).toBe(1);
    expect(contribution('donations', ev('donation', { amount: { value: 10, currency: 'EUR' } }), 'EUR')).toBe(10);
    expect(contribution('donations', ev('donation', { amount: { value: 10, currency: 'USD' } }), 'EUR')).toBe(0);
    expect(contribution('donations', ev('superchat', { amount: { value: 3, currency: 'EUR' } }), null)).toBe(0);
    expect(contribution('bits', ev('bits', { amount: { value: 250, currency: 'BIT' } }), null)).toBe(250);
    expect(contribution('custom', ev('follow'), null)).toBe(0);
  });
});

describe('modulo Creator spento (predefinito)', () => {
  let srv: TestServer;
  let s: Session;
  beforeAll(async () => {
    srv = await startServer();
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(srv.dataDir);
  });

  it('nessuna rotta, nessun sottoscrittore, nessun compito; tabelle presenti; sotto-azioni non disponibili; overlay senza stato Creator', async () => {
    for (const p of ['/api/v1/creator', '/api/v1/creator/supporters']) expect((await call(srv.base, s, 'GET', p)).status).toBe(404);
    expect((await fetch(`${srv.base}/api/ext/v1/creator/now-playing`, { method: 'PUT' })).status).toBe(404);
    expect(srv.sf.ctx.bus.subscriberNames()).not.toContain('creator');
    expect(srv.sf.ctx.scheduler.list().some((t) => t.owner === 'creator')).toBe(false);
    expect(srv.sf.modules.automation.store.ledger.onPosted).toBeNull();
    const tables = srv.sf.ctx.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'creator_%'").map((r) => r.name);
    expect(tables.sort()).toEqual(['creator_goal_log', 'creator_goals', 'creator_kv', 'creator_seen', 'creator_supporters']);
    const a = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { name: 'usa creator', subActions: [{ id: 'n1', type: 'creator.now_playing_set', enabled: true, params: { title: 'x' } }] });
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, {});
    await waitUntil(async () => (await call<{ status: string }[]>(srv.base, s, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body.some((r) => r.status === 'failed'));
    const run = (await call<{ error: string | null }[]>(srv.base, s, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body[0]!;
    expect(run.error).toMatch(/Creator/);
    expect(srv.sf.modules.overlays).toBeTruthy();
    const mods = await call<{ id: string; enabled: boolean; defaultEnabled: boolean }[]>(srv.base, s, 'GET', '/api/v1/system/modules');
    expect(mods.body.find((m) => m.id === 'creator')).toMatchObject({ enabled: false, defaultEnabled: false });
  });
});

describe('Goal Studio', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  let n = 0;
  const pub = (type: string, extra: Record<string, unknown> = {}) => srv.sf.ctx.bus.publish({ platform: 'twitch', type, sourceId: `e${++n}`, user: { id: `u${n}`, login: `user${n}`, displayName: `User${n}` }, ...extra });
  const goals = async () => (await call<{ goals: GoalDto[] }>(srv.base, s, 'GET', '/api/v1/creator')).body.goals;
  const goal = async (id: string) => (await goals()).find((g) => g.id === id)!;
  const save = async (body: Record<string, unknown>, id = 'new') => {
    const r = await call<GoalDto>(srv.base, s, 'PUT', `/api/v1/creator/goals/${id}`, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };

  beforeAll(async () => {
    ({ srv, dir } = await serverWith(['creator']));
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('validazione: metrica, target, date, valuta, traguardi', async () => {
    const bad = async (b: Record<string, unknown>) => expect((await call(srv.base, s, 'PUT', '/api/v1/creator/goals/new', b)).status).toBe(400);
    await bad({ name: '', metric: 'follows', target: 10 });
    await bad({ name: 'x', metric: 'soldi', target: 10 });
    await bad({ name: 'x', metric: 'follows', target: 0 });
    await bad({ name: 'x', metric: 'follows', target: 10, period: 'since' });
    await bad({ name: 'x', metric: 'follows', target: 10, period: 'range', startsAt: '2026-12-02T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' });
    await bad({ name: 'x', metric: 'donations', target: 10, currency: 'EURO' });
    const g = await save({ name: 'Traguardi', metric: 'follows', target: 10, milestones: [5, 2, 2, 50, -1, 'x'] });
    expect(g.milestones).toEqual([2, 5]);
    expect(g.currency).toBeNull();
    const d = await save({ name: 'Donazioni senza valuta', metric: 'donations', target: 100 });
    expect(d.currency).toBe('EUR'); // dalla valuta delle impostazioni
    expect((await call(srv.base, s, 'PUT', '/api/v1/creator/goals/NONESISTE', { name: 'x', metric: 'follows', target: 1 })).status).toBe(404);
  });

  it('conteggio incrementale per metrica, periodo e valuta; eventi di prova esclusi; riconsegna contata una volta', async () => {
    const f = await save({ name: 'Follower', metric: 'follows', target: 1000 });
    const sub = await save({ name: 'Sub', metric: 'subs', target: 1000, period: 'since', startsAt: new Date(Date.now() - 60_000).toISOString() });
    const eur = await save({ name: 'Donazioni EUR', metric: 'donations', target: 1000, currency: 'EUR', period: 'range', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3600_000).toISOString() });
    const bits = await save({ name: 'Bits', metric: 'bits', target: 100_000, period: 'all' });
    pub('follow');
    pub('follow');
    pub('follow', { test: true });
    pub('gift_sub', { data: { count: 5 } });
    pub('sub');
    pub('donation', { amount: { value: 10.5, currency: 'EUR' } });
    pub('donation', { amount: { value: 7, currency: 'USD' } });
    pub('superchat', { amount: { value: 2, currency: 'EUR' } });
    pub('bits', { amount: { value: 250, currency: 'BIT' } });
    // Evento fuori dalla finestra del periodo "range" (avvenuto prima dell'inizio).
    pub('donation', { amount: { value: 99, currency: 'EUR' }, occurredAt: new Date(Date.now() - 3600_000).toISOString() });
    await waitUntil(async () => (await goal(bits.id)).value === 250);
    expect((await goal(f.id)).value).toBe(2);
    expect((await goal(sub.id)).value).toBe(6);
    expect((await goal(eur.id)).value).toBe(12.5);
    // Riconsegna dello stesso evento (at-least-once): nessun doppio conteggio.
    const ev = srv.sf.ctx.db.get<{ id: string }>("SELECT id FROM events WHERE type = 'follow' AND is_test = 0 LIMIT 1")!;
    const svc = creatorOf(srv)!.service;
    const row = srv.sf.ctx.db.get<{ id: string; occurred_at: string; received_at: string }>('SELECT id, occurred_at, received_at FROM events WHERE id = ?', [ev.id])!;
    svc.onEvent({ id: row.id, platform: 'twitch', type: 'follow', sourceId: 'x', occurredAt: row.occurred_at, receivedAt: row.received_at, user: { id: 'u', login: 'u', displayName: 'u' }, amount: null, message: null, data: {}, test: false });
    expect((await goal(f.id)).value).toBe(2);
    // Lo stesso evento della piattaforma pubblicato due volte: il bus lo deduplica.
    srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: 'dup-1', user: { id: 'd', login: 'd', displayName: 'd' } });
    srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: 'dup-1', user: { id: 'd', login: 'd', displayName: 'd' } });
    await waitUntil(async () => (await goal(f.id)).value === 3);
    await new Promise((r) => setTimeout(r, 200));
    expect((await goal(f.id)).value).toBe(3);
  });

  it('Ricalcola dà lo stesso valore del conteggio incrementale (cronologia degli eventi)', async () => {
    for (const g of await goals()) {
      if (g.metric === 'custom' || g.metric === 'points') continue;
      const before = g.value;
      const r = await call<GoalDto>(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/recount`);
      expect(r.status).toBe(200);
      expect(r.body.value, g.name).toBe(before);
    }
  });

  it('traguardi e obiettivo raggiunto scattano una volta sola, anche con una raffica di 200 eventi', async () => {
    const g = await save({ name: 'Raffica', metric: 'follows', target: 150, milestones: [50, 100], period: 'since', startsAt: new Date().toISOString() });
    for (let i = 0; i < 200; i++) pub('follow');
    await waitUntil(async () => (await goal(g.id)).value === 200, 15_000);
    const got = await goal(g.id);
    expect(got.milestonesHit).toEqual([50, 100]);
    expect(got.reachedAt).toBeTruthy();
    const count = (type: string) => srv.sf.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE type = ? AND json_extract(data, '$.goalId') = ?`, [type, g.id])!.n;
    await waitUntil(() => count('creator_goal_reached') === 1);
    expect(count('creator_goal_milestone')).toBe(2);
    const hist = await call<{ kind: string }[]>(srv.base, s, 'GET', `/api/v1/creator/goals/${g.id}/history`);
    expect(hist.body.filter((h) => h.kind === 'milestone')).toHaveLength(2);
    expect(hist.body.filter((h) => h.kind === 'reached')).toHaveLength(1);
    // Azzeramento: nuova epoca, i traguardi possono scattare di nuovo.
    const r = await call<GoalDto>(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/reset`);
    expect(r.body).toMatchObject({ value: 0, epoch: 1, milestonesHit: [], reachedAt: null });
    await call(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/adjust`, { delta: 60, reason: 'correzione' });
    await waitUntil(() => count('creator_goal_milestone') === 3);
  });

  it('una nuova live azzera gli obiettivi "stream"; le prove (test) non lo fanno', async () => {
    const g = await save({ name: 'Live', metric: 'follows', target: 100 });
    pub('follow');
    await waitUntil(async () => (await goal(g.id)).value >= 1);
    pub('stream_online', { test: true, user: null });
    await new Promise((r) => setTimeout(r, 200));
    expect((await goal(g.id)).value).toBeGreaterThanOrEqual(1);
    pub('stream_online', { user: null });
    await waitUntil(async () => (await goal(g.id)).value === 0);
    expect((await goal(g.id)).epoch).toBe(1);
    pub('follow');
    await waitUntil(async () => (await goal(g.id)).value === 1);
  });

  it('obiettivo sui punti virtuali: conta i punti guadagnati dal registro (M4)', async () => {
    const g = await save({ name: 'Punti', metric: 'points', target: 50, period: 'since', startsAt: new Date().toISOString() });
    await call(srv.base, s, 'POST', '/api/v1/automation/points', { user: 'twitch:anna', delta: 999 }); // kind admin: non conta
    const ledger = srv.sf.modules.automation.store.ledger;
    ledger.post({ user: 'twitch:anna', delta: 20, kind: 'earn' });
    ledger.post({ user: 'twitch:anna', delta: 15, kind: 'reward' });
    ledger.post({ user: 'twitch:anna', delta: -5, kind: 'spend' });
    ledger.post({ user: 'twitch:anna', delta: 20, kind: 'earn', idemKey: 'k1' });
    ledger.post({ user: 'twitch:anna', delta: 20, kind: 'earn', idemKey: 'k1' }); // duplicato
    await waitUntil(async () => (await goal(g.id)).value === 55);
    expect((await goal(g.id)).reachedAt).toBeTruthy();
    // Un movimento annullato dalla transazione esterna non conta.
    try {
      srv.sf.ctx.db.transaction(() => {
        ledger.post({ user: 'twitch:anna', delta: 30, kind: 'earn' });
        throw new Error('annulla');
      });
    } catch {
      /* atteso */
    }
    await new Promise((r) => setTimeout(r, 100));
    expect((await goal(g.id)).value).toBe(55);
  });

  it('obiettivo personalizzato: solo correzioni (registrate), niente Ricalcola', async () => {
    const g = await save({ name: 'Flessioni', metric: 'custom', target: 100 });
    expect((await call<GoalDto>(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/adjust`, { delta: 30 })).body.value).toBe(30);
    expect((await call<GoalDto>(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/adjust`, { delta: -50 })).body.value).toBe(0);
    expect((await call(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/recount`)).status).toBe(409);
    const audit = srv.sf.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action = 'creator.goal_adjusted' AND target = ?", [g.id]);
    expect(audit).toHaveLength(2);
  });

  it('dopo un riavvio: valori, epoche e idempotenza restano', async () => {
    const before = await goals();
    const ev = srv.sf.ctx.db.get<{ id: string; occurred_at: string; received_at: string }>("SELECT id, occurred_at, received_at FROM events WHERE type = 'follow' AND is_test = 0 ORDER BY received_at DESC LIMIT 1")!;
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    const after = await goals();
    expect(after.map((g) => [g.id, g.value, g.epoch, g.milestonesHit])).toEqual(before.map((g) => [g.id, g.value, g.epoch, g.milestonesHit]));
    // Riconsegna dopo il riavvio dello stesso evento: già contato.
    creatorOf(srv)!.service.onEvent({ id: ev.id, platform: 'twitch', type: 'follow', sourceId: 'x', occurredAt: ev.occurred_at, receivedAt: ev.received_at, user: { id: 'u', login: 'u', displayName: 'u' }, amount: null, message: null, data: {}, test: false });
    expect((await goals()).map((g) => g.value)).toEqual(before.map((g) => g.value));
  });
});

describe('trigger M2 dagli obiettivi, permessi e ricorsione', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  beforeAll(async () => {
    ({ srv, dir } = await serverWith(['creator']));
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });
  const runs = async (actionId: string) => (await call<ActionRunDto[]>(srv.base, s, 'GET', `/api/v1/automation/runs?actionId=${actionId}`)).body;

  it('obiettivo raggiunto → azione M2 (ricompensa del traguardo)', async () => {
    const g = (await call<GoalDto>(srv.base, s, 'PUT', '/api/v1/creator/goals/new', { name: 'Ricompensa', metric: 'custom', target: 10, milestones: [5] })).body;
    const a = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', {
      name: 'premio',
      subActions: [{ id: 'n1', type: 'core.global_set', enabled: true, params: { name: 'premio', value: '%goalName% %value%', persisted: false } }],
      triggers: [{ type: 'creator_goal_reached', criteria: { goalId: g.id } }],
    });
    const m = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { name: 'traguardo', subActions: [], triggers: [{ type: 'creator_goal_milestone', criteria: { goalId: g.id, milestone: 5 } }] });
    await call(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/adjust`, { delta: 12 });
    await waitUntil(async () => (await runs(a.body.id)).some((r) => r.status === 'done'));
    await waitUntil(async () => (await runs(m.body.id)).some((r) => r.status === 'done'));
    await call(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/adjust`, { delta: 1 });
    await new Promise((r) => setTimeout(r, 300));
    expect((await runs(a.body.id)).length).toBe(1);
  });

  // SR-02/SR-11 (0.3.0): prima l'azione si riattivava da sola fino al limite della catena (16 passi,
  // poi un'esecuzione fallita «ricorsione»). Ora l'evento porta la provenienza: l'azione che l'ha
  // prodotto non si riattiva affatto. Il ciclo si ferma prima e il blocco finisce nell'audit.
  it('un trigger che modifica lo stesso obiettivo non riattiva l’azione che l’ha modificato (niente ricorsione)', async () => {
    const g = (await call<GoalDto>(srv.base, s, 'PUT', '/api/v1/creator/goals/new', { name: 'Loop', metric: 'custom', target: 1_000_000 })).body;
    const a = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', {
      name: 'loop',
      subActions: [{ id: 'n1', type: 'creator.goal_adjust', enabled: true, params: { goal: g.id, amount: '1' } }],
      triggers: [{ type: 'creator_goal_progress', criteria: { goalId: g.id } }],
    });
    await new Promise((r) => setTimeout(r, 5100)); // la cache "c'è un trigger di avanzamento" dura 5 s
    await call(srv.base, s, 'POST', `/api/v1/creator/goals/${g.id}/adjust`, { delta: 1 });
    await waitUntil(async () => (await runs(a.body.id)).some((r) => r.status === 'done'), 15_000);
    await waitUntil(async () => srv.sf.ctx.db.all("SELECT 1 FROM audit_log WHERE action = 'automation.loop_blocked' AND target = ?", [a.body.id]).length > 0, 5_000);
    await new Promise((r) => setTimeout(r, 500));
    const all = await runs(a.body.id);
    expect(all).toHaveLength(1);
    expect(all[0]!.status).toBe('done');
    const v = (await call<{ goals: GoalDto[] }>(srv.base, s, 'GET', '/api/v1/creator')).body.goals.find((x) => x.id === g.id)!.value;
    expect(v).toBe(2);
    const blocked = srv.sf.ctx.db.all<{ details: string }>("SELECT details FROM audit_log WHERE action = 'automation.loop_blocked' AND target = ?", [a.body.id]);
    expect(blocked).toHaveLength(1);
    expect(JSON.parse(blocked[0]!.details)).toMatchObject({ reason: 'self_trigger', triggerType: 'creator_goal_progress' });
  }, 30_000);

  it('due azioni che si rimbalzano due obiettivi: ciclo rilevato, azione sospesa, valori limitati', async () => {
    const g1 = (await call<GoalDto>(srv.base, s, 'PUT', '/api/v1/creator/goals/new', { name: 'Ping', metric: 'custom', target: 1_000_000 })).body;
    const g2 = (await call<GoalDto>(srv.base, s, 'PUT', '/api/v1/creator/goals/new', { name: 'Pong', metric: 'custom', target: 1_000_000 })).body;
    const mk = (name: string, from: string, to: string) =>
      call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { name, subActions: [{ id: 'n1', type: 'creator.goal_adjust', enabled: true, params: { goal: to, amount: '1' } }], triggers: [{ type: 'creator_goal_progress', criteria: { goalId: from } }] });
    const a = (await mk('ping', g1.id, g2.id)).body.id;
    const b = (await mk('pong', g2.id, g1.id)).body.id;
    await new Promise((r) => setTimeout(r, 5100));
    await call(srv.base, s, 'POST', `/api/v1/creator/goals/${g1.id}/adjust`, { delta: 1 });
    await waitUntil(async () => srv.sf.ctx.db.all("SELECT 1 FROM audit_log WHERE action = 'automation.loop_suspended'").length > 0, 15_000);
    await new Promise((r) => setTimeout(r, 800));
    const suspended = srv.sf.ctx.db.all<{ target: string; details: string }>("SELECT target, details FROM audit_log WHERE action = 'automation.loop_suspended' AND target IN (?, ?)", [a, b]);
    expect(suspended).toHaveLength(1);
    expect(JSON.parse(suspended[0]!.details)).toMatchObject({ reason: 'loop_detected' });
    const acts = (await call<{ id: string; enabled: boolean }[]>(srv.base, s, 'GET', '/api/v1/automation/actions')).body;
    expect(acts.find((x) => x.id === suspended[0]!.target)!.enabled).toBe(false);
    const total = (await runs(a)).length + (await runs(b)).length;
    expect(total).toBeLessThanOrEqual(8);
    const goals = (await call<{ goals: GoalDto[] }>(srv.base, s, 'GET', '/api/v1/creator')).body.goals;
    expect(goals.find((x) => x.id === g1.id)!.value + goals.find((x) => x.id === g2.id)!.value).toBeLessThanOrEqual(10);
    // Nessuna esecuzione dopo la sospensione.
    await new Promise((r) => setTimeout(r, 500));
    expect((await runs(a)).length + (await runs(b)).length).toBe(total);
  }, 30_000);

  it('permessi: il moderatore corregge e azzera, non crea obiettivi né cancella supporter', async () => {
    await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'mod5', password: 'password-moderatore-5', role: 'moderator' });
    const m = await login(srv.base, 'mod5', 'password-moderatore-5');
    const g = (await call<GoalDto>(srv.base, s, 'PUT', '/api/v1/creator/goals/new', { name: 'Permessi', metric: 'custom', target: 10 })).body;
    expect((await call(srv.base, m, 'GET', '/api/v1/creator')).status).toBe(200);
    expect((await call(srv.base, m, 'POST', `/api/v1/creator/goals/${g.id}/adjust`, { delta: 2 })).status).toBe(200);
    expect((await call(srv.base, m, 'POST', `/api/v1/creator/goals/${g.id}/reset`)).status).toBe(200);
    expect((await call(srv.base, m, 'PUT', '/api/v1/creator/now-playing', { title: 'Brano' })).status).toBe(200);
    expect((await call(srv.base, m, 'PUT', '/api/v1/creator/goals/new', { name: 'x', metric: 'custom', target: 1 })).status).toBe(403);
    expect((await call(srv.base, m, 'POST', `/api/v1/creator/goals/${g.id}/recount`)).status).toBe(403);
    expect((await call(srv.base, m, 'DELETE', '/api/v1/creator/supporters/*')).status).toBe(403);
    expect((await call(srv.base, m, 'PUT', '/api/v1/creator/profile', {})).status).toBe(403);
    const audit = srv.sf.ctx.db.all<{ action: string; actor_id: string | null }>("SELECT action, actor_id FROM audit_log WHERE target = ? AND action IN ('creator.goal_adjusted','creator.goal_reset')", [g.id]);
    expect(audit.map((a) => a.action).sort()).toEqual(['creator.goal_adjusted', 'creator.goal_reset']);
  });
});

describe('supporter, Now Playing, profilo, API esterna', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  let n = 0;
  const pub = (type: string, login: string, extra: Record<string, unknown> = {}) => srv.sf.ctx.bus.publish({ platform: 'twitch', type, sourceId: `s${++n}`, user: { id: login, login, displayName: login.toUpperCase() }, ...extra });
  beforeAll(async () => {
    ({ srv, dir } = await serverWith(['creator', 'extapi']));
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('classifica con pesi, valute separate, periodi; impostazioni validate', async () => {
    expect((await call(srv.base, s, 'PUT', '/api/v1/creator/settings', { supporters: { currency: 'EURO' } })).status).toBe(400);
    await call(srv.base, s, 'PUT', '/api/v1/creator/settings', { supporters: { currency: 'EUR', weights: { donationUnit: 1, bitsPer100: 1, sub: 5, gift: 5 } } });
    pub('donation', 'anna', { amount: { value: 20, currency: 'EUR' } });
    pub('donation', 'bob', { amount: { value: 100, currency: 'USD' } });
    pub('bits', 'carla', { amount: { value: 500, currency: 'BIT' } });
    pub('gift_sub', 'dario', { data: { count: 3 } });
    pub('sub', 'carla');
    pub('donation', 'eva', { amount: { value: 5, currency: 'EUR' }, test: true });
    await waitUntil(async () => (await call<SupporterDto[]>(srv.base, s, 'GET', '/api/v1/creator/supporters?period=week')).body.length === 4);
    const top = (await call<SupporterDto[]>(srv.base, s, 'GET', '/api/v1/creator/supporters?period=week')).body;
    expect(top.map((t) => [t.user, t.score])).toEqual([
      ['twitch:anna', 20],
      ['twitch:dario', 15],
      ['twitch:carla', 10],
      ['twitch:bob', 0],
    ]);
    expect(top.find((t) => t.user === 'twitch:bob')!.donations).toEqual({ USD: 100 });
  });

  it('conservazione: cancellazione automatica oltre i giorni impostati, e manuale per utente o totale', async () => {
    const db = srv.sf.ctx.db;
    const old = hourBucket(Date.now() - 100 * 86400_000);
    db.run("INSERT INTO creator_supporters (user, bucket, display_name, donations, bits, subs, gifts) VALUES ('twitch:vecchio', ?, 'Vecchio', '{\"EUR\":1000}', 0, 0, 0)", [old]);
    const svc = creatorOf(srv)!.service;
    expect(svc.pruneSupporters()).toBe(1); // 90 giorni predefiniti
    expect(srv.sf.ctx.scheduler.list().some((t) => t.owner === 'creator' && t.name === 'supporters-retention')).toBe(true);
    await call(srv.base, s, 'PUT', '/api/v1/creator/settings', { supporters: { retentionDays: 1 } });
    db.run("INSERT INTO creator_supporters (user, bucket, display_name) VALUES ('twitch:ieri', ?, 'Ieri')", [hourBucket(Date.now() - 2 * 86400_000)]);
    expect(svc.pruneSupporters()).toBe(1);
    await call(srv.base, s, 'PUT', '/api/v1/creator/settings', { supporters: { retentionDays: 90 } });
    expect((await call<{ deleted: number }>(srv.base, s, 'DELETE', '/api/v1/creator/supporters/twitch:anna')).body.deleted).toBeGreaterThan(0);
    expect((await call<SupporterDto[]>(srv.base, s, 'GET', '/api/v1/creator/supporters?period=all')).body.some((x) => x.user === 'twitch:anna')).toBe(false);
    await call(srv.base, s, 'DELETE', '/api/v1/creator/supporters/*');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM creator_supporters')!.n).toBe(0);
    expect(db.all("SELECT 1 FROM audit_log WHERE action = 'creator.supporters_deleted'")).toHaveLength(2);
  });

  it('Now Playing: dashboard, azione M2 da webhook, API esterna con permesso; testo e copertina validati', async () => {
    expect((await call(srv.base, s, 'PUT', '/api/v1/creator/now-playing', { title: '' })).status).toBe(400);
    expect((await call(srv.base, s, 'PUT', '/api/v1/creator/now-playing', { title: 'x', cover: 'https://example.com/a.png' })).status).toBe(400);
    const r = await call<NowPlaying>(srv.base, s, 'PUT', '/api/v1/creator/now-playing', { title: '<b>Brano</b>', artist: 'Artista', durationSec: 200 });
    expect(r.body).toMatchObject({ title: '<b>Brano</b>', artist: 'Artista', durationSec: 200, source: 'dashboard:admin' });

    // Webhook in entrata → trigger M2 → sotto-azione Creator (per esempio un programma musicale sul PC).
    const h = await call<{ id: string; path: string }>(srv.base, s, 'POST', '/api/v1/extapi/webhooks', { name: 'musica' });
    await call(srv.base, s, 'POST', '/api/v1/automation/actions', {
      name: 'now playing da webhook',
      subActions: [{ id: 'n1', type: 'creator.now_playing_set', enabled: true, params: { title: '%title%', artist: '%artist%', durationSec: '%duration%' } }],
      triggers: [{ type: 'webhook', criteria: {} }],
    });
    expect((await fetch(`${srv.base}${h.body.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Dal webhook', artist: 'PC', duration: 90 }) })).status).toBe(202);
    await waitUntil(async () => (await call<{ nowPlaying: NowPlaying | null }>(srv.base, s, 'GET', '/api/v1/creator')).body.nowPlaying?.title === 'Dal webhook');

    // API esterna: serve il permesso esplicito creator:now_playing.
    const noScope = await call<{ key: string }>(srv.base, s, 'POST', '/api/v1/extapi/keys', { name: 'Deck', scopes: ['actions:read'] });
    const ok = await call<{ key: string }>(srv.base, s, 'POST', '/api/v1/extapi/keys', { name: 'Musica', scopes: ['creator:now_playing'] });
    const put = (key: string | null, body: unknown) => fetch(`${srv.base}/api/ext/v1/creator/now-playing`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
    expect((await put(null, { title: 'a' })).status).toBe(401);
    expect((await put(noScope.body.key, { title: 'a' })).status).toBe(403);
    const res = await put(ok.body.key, { title: 'Da API', artist: 'Tool' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as NowPlaying).source).toBe('api:Musica');
    expect(srv.sf.ctx.db.all("SELECT 1 FROM audit_log WHERE action = 'creator.now_playing_set' AND json_extract(details, '$.key') = 'Musica'")).toHaveLength(1);
    // Correzione obiettivo da API: permesso separato.
    const g = (await call<GoalDto>(srv.base, s, 'PUT', '/api/v1/creator/goals/new', { name: 'Da API', metric: 'custom', target: 10 })).body;
    const adj = (key: string) => fetch(`${srv.base}/api/ext/v1/creator/goals/${g.id}/adjust`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ delta: 3 }) });
    expect((await adj(ok.body.key)).status).toBe(403);
    const both = await call<{ key: string }>(srv.base, s, 'POST', '/api/v1/extapi/keys', { name: 'Obiettivi', scopes: ['creator:goal_adjust'] });
    expect((await adj(both.body.key)).status).toBe(200);
  });

  it('profilo: solo link https senza credenziali, avatar dalla libreria, orari validi', async () => {
    const bad = async (b: unknown) => expect((await call(srv.base, s, 'PUT', '/api/v1/creator/profile', b)).status).toBe(400);
    await bad({ links: [{ label: 'x', url: 'javascript:alert(1)' }] });
    await bad({ links: [{ label: 'x', url: 'http://example.com' }] });
    await bad({ links: [{ label: 'x', url: 'https://u:p@example.com' }] });
    await bad({ links: [{ label: '', url: 'https://example.com' }] });
    await bad({ avatar: 'https://example.com/a.png' });
    await bad({ schedule: [{ day: 1, start: '25:00', end: '23:00' }] });
    const p = await call<{ links: { url: string }[] }>(srv.base, s, 'PUT', '/api/v1/creator/profile', { displayName: 'Creator', bio: 'Ciao <script>', links: [{ platform: 'YouTube!', label: 'YouTube', url: 'https://youtube.com/@creator' }], schedule: [{ day: 5, start: '21:00', end: '23:30', title: 'Live' }] });
    expect(p.status).toBe(200);
    expect(p.body.links[0]!.url).toBe('https://youtube.com/@creator');
  });

  it('stato degli overlay: obiettivi visibili, supporter, Now Playing e variabili; nessuna query aggiuntiva senza cambiamenti', async () => {
    const st = srv.sf.modules.overlays as unknown as { refreshState(): void };
    expect(typeof st.refreshState).toBe('function');
    const svc = creatorOf(srv)!.service;
    const a = svc.overlayState();
    expect(a.nowPlaying?.title).toBe('Da API');
    expect(a.profile.displayName).toBe('Creator');
    expect(a.goals.every((g) => typeof g.value === 'number')).toBe(true);
    // Senza cambiamenti dei supporter, lo stato non rilegge la tabella.
    let queries = 0;
    const db = srv.sf.ctx.db as unknown as { all: (...a: unknown[]) => unknown };
    const orig = db.all.bind(db);
    db.all = (...args: unknown[]) => {
      if (String(args[0]).includes('creator_supporters')) queries++;
      return orig(...args);
    };
    svc.overlayState();
    svc.overlayState();
    expect(queries).toBe(0);
    // Un evento di supporto aggiorna la classifica della live in memoria: nessuna lettura della tabella.
    pub('bits', 'zoe', { amount: { value: 100, currency: 'BIT' } });
    await waitUntil(() => svc.overlayState().supporters.find((x) => x.period === 'stream')!.list.some((x) => x.displayName === 'ZOE'));
    expect(queries).toBe(0);
    // Dopo un cambio d'impostazioni (pesi, valuta) tutto si ricalcola dal database.
    await call(srv.base, s, 'PUT', '/api/v1/creator/settings', { supporters: { weights: { bitsPer100: 10 } } });
    const zoe = svc.overlayState().supporters.find((x) => x.period === 'stream')!.list.find((x) => x.displayName === 'ZOE');
    expect(zoe?.score).toBe(10);
    expect(queries).toBeGreaterThan(0);
    db.all = orig;
  });
});

describe('modulo Creator acceso e poi spento (verifica di chiusura M5)', () => {
  it('spegnendolo spariscono rotte, sottoscrittore, compito, aggancio al registro e stato negli overlay; gli eventi non scrivono nulla; i dati restano', async () => {
    const first = await serverWith(['creator']);
    const dir = first.dir;
    let srv = first.srv;
    let s = await login(srv.base);
    // Acceso: tutto presente.
    expect(srv.sf.ctx.bus.subscriberNames()).toContain('creator');
    expect(srv.sf.ctx.scheduler.list().filter((t) => t.owner === 'creator').map((t) => t.name)).toEqual(['supporters-retention']);
    expect(srv.sf.modules.automation.store.ledger.onPosted).not.toBeNull();
    const g = (await call<GoalDto>(srv.base, s, 'PUT', '/api/v1/creator/goals/new', { name: 'Resta', metric: 'follows', target: 10 })).body;
    srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: 'on-1', user: { id: 'u1', login: 'u1', displayName: 'U1' } });
    await waitUntil(async () => (await call<{ goals: GoalDto[] }>(srv.base, s, 'GET', '/api/v1/creator')).body.goals.find((x) => x.id === g.id)?.value === 1);
    const tasksOn = srv.sf.ctx.scheduler.list().map((t) => `${t.owner}/${t.name}`);

    // Spento dalla dashboard: riavvio nello stesso processo, come main.ts.
    const r = await call<{ restarting: boolean }>(srv.base, s, 'PUT', '/api/v1/system/modules/creator', { enabled: false });
    expect(r.body.restarting).toBe(true);
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    expect(srv.sf.modules.creator).toBeNull();
    expect(srv.sf.ctx.bus.subscriberNames()).not.toContain('creator');
    const tasksOff = srv.sf.ctx.scheduler.list().map((t) => `${t.owner}/${t.name}`);
    expect(tasksOff.filter((t) => t.startsWith('creator/'))).toEqual([]);
    expect(tasksOff).toEqual(tasksOn.filter((t) => !t.startsWith('creator/'))); // nessun altro compito cambia
    expect(srv.sf.modules.automation.store.ledger.onPosted).toBeNull();
    for (const p of ['/api/v1/creator', '/api/v1/creator/supporters', `/api/v1/creator/goals/${g.id}/history`]) expect((await call(srv.base, s, 'GET', p)).status, p).toBe(404);
    expect((await call(srv.base, s, 'PUT', '/api/v1/creator/now-playing', { title: 'x' })).status).toBe(404);
    // Sotto-azioni elencate come non disponibili.
    const cat = (await call<{ available: string[]; unavailable: { prefix: string }[] }>(srv.base, s, 'GET', '/api/v1/automation/catalog')).body;
    expect(cat.unavailable.map((u) => u.prefix)).toContain('creator.');
    expect(cat.available.filter((t) => t.startsWith('creator.'))).toEqual([]);
    // Eventi con il modulo spento: nessuna scrittura nelle tabelle Creator.
    const count = () => srv.sf.ctx.db.get<{ n: number }>('SELECT (SELECT COUNT(*) FROM creator_seen) + (SELECT COUNT(*) FROM creator_supporters) + (SELECT COUNT(*) FROM creator_goal_log) AS n')!.n;
    const before = count();
    for (let i = 0; i < 20; i++) srv.sf.ctx.bus.publish({ platform: 'twitch', type: i % 2 ? 'follow' : 'bits', sourceId: `off-${i}`, user: { id: `v${i}`, login: `v${i}`, displayName: `V${i}` }, amount: { value: 100, currency: 'BIT' } });
    await new Promise((res) => setTimeout(res, 200));
    expect(count()).toBe(before);
    expect(srv.sf.ctx.db.get<{ value: number }>('SELECT value FROM creator_goals WHERE id = ?', [g.id])!.value).toBe(1); // dati conservati, non aggiornati
    await srv.close();
    cleanup(dir);
  });

  it('il codice del modulo non crea timer propri: solo il compito dello Scheduler, tolto allo spegnimento', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const src = new URL('../src/modules/creator/', import.meta.url);
    for (const f of readdirSync(src)) {
      const code = readFileSync(new URL(f, src), 'utf8');
      expect(code, f).not.toMatch(/\bset(Timeout|Interval|Immediate)\s*\(/);
    }
  });
});

describe('privacy dei supporter (verifica di chiusura M5)', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  beforeAll(async () => {
    ({ srv, dir } = await serverWith(['creator']));
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('conservazione predefinita 90 giorni; impostazione limitata a 1–3650 e registrata nell’audit', async () => {
    const get = async () => (await call<{ settings: { supporters: { retentionDays: number } } }>(srv.base, s, 'GET', '/api/v1/creator')).body.settings.supporters.retentionDays;
    expect(await get()).toBe(90);
    for (const [v, want] of [[0, 1], [-5, 1], [99999, 3650], [30, 30], ['30x', 30], [365.7, 365]] as const) {
      await call(srv.base, s, 'PUT', '/api/v1/creator/settings', { supporters: { retentionDays: v } });
      expect(await get(), String(v)).toBe(want);
    }
    expect(srv.sf.ctx.db.all("SELECT 1 FROM audit_log WHERE action = 'creator.settings_changed'").length).toBeGreaterThanOrEqual(6);
    await call(srv.base, s, 'PUT', '/api/v1/creator/settings', { supporters: { retentionDays: 90 } });
  });

  it('cancellazione automatica dal compito pianificato reale (ogni 6 ore, primo giro dopo 30 s), registrata nell’audit', async () => {
    const db = srv.sf.ctx.db;
    const task = srv.sf.ctx.scheduler.list().find((t) => t.owner === 'creator' && t.name === 'supporters-retention')!;
    expect(task.everyMs).toBe(6 * 3600_000);
    expect(task.dueInMs).toBeLessThanOrEqual(30_000);
    db.run("INSERT INTO creator_supporters (user, bucket, display_name) VALUES ('twitch:91g', ?, 'Vecchio'), ('twitch:89g', ?, 'Recente')", [hourBucket(Date.now() - 91 * 86400_000), hourBucket(Date.now() - 89 * 86400_000)]);
    expect(await srv.sf.ctx.scheduler.runNow('creator', 'supporters-retention')).toBe(true);
    const users = db.all<{ user: string }>('SELECT user FROM creator_supporters').map((r) => r.user);
    expect(users).toContain('twitch:89g');
    expect(users).not.toContain('twitch:91g');
    const a = db.get<{ actor_type: string; details: string }>("SELECT actor_type, details FROM audit_log WHERE action = 'creator.supporters_pruned' ORDER BY rowid DESC LIMIT 1")!;
    expect(a.actor_type).toBe('system');
    expect(JSON.parse(a.details)).toMatchObject({ rows: 1, retentionDays: 90 });
  });

  it('cancellazione manuale per utente e totale: solo il proprietario, audit con chi l’ha fatta; i dati spariscono anche dalla classifica in memoria', async () => {
    const pub = (id: string, i: number) => srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'bits', sourceId: `priv-${id}-${i}`, user: { id, login: id, displayName: id }, amount: { value: 500, currency: 'BIT' } });
    pub('anna', 1);
    pub('bruno', 1);
    await waitUntil(async () => (await call<SupporterDto[]>(srv.base, s, 'GET', '/api/v1/creator/supporters?period=stream')).body.length >= 2);
    await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'modpriv', password: 'password-moderatore-p', role: 'moderator' });
    const m = await login(srv.base, 'modpriv', 'password-moderatore-p');
    expect((await call(srv.base, m, 'DELETE', '/api/v1/creator/supporters/twitch:anna')).status).toBe(403);
    expect((await call(srv.base, s, 'DELETE', '/api/v1/creator/supporters/twitch:anna')).status).toBe(200);
    for (const period of ['stream', 'week', 'month', 'all']) {
      const list = (await call<SupporterDto[]>(srv.base, s, 'GET', `/api/v1/creator/supporters?period=${period}`)).body;
      expect(list.some((x) => x.user === 'twitch:anna'), period).toBe(false);
      if (period === 'stream') expect(list.some((x) => x.user === 'twitch:bruno')).toBe(true);
    }
    const ov = creatorOf(srv)!.service.overlayState();
    expect(JSON.stringify(ov.supporters)).not.toContain('anna');
    await call(srv.base, s, 'DELETE', '/api/v1/creator/supporters/*');
    expect(srv.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM creator_supporters')!.n).toBe(0);
    expect(JSON.stringify(creatorOf(srv)!.service.overlayState().supporters)).not.toContain('bruno');
    const rows = srv.sf.ctx.db.all<{ actor_type: string; actor_id: string | null; target: string | null; details: string }>("SELECT actor_type, actor_id, target, details FROM audit_log WHERE action = 'creator.supporters_deleted' ORDER BY rowid");
    expect(rows.map((r) => [r.actor_type, r.target, JSON.parse(r.details).all])).toEqual([['user', 'twitch:anna', false], ['user', null, true]]);
    expect(rows.every((r) => r.actor_id)).toBe(true);
  });
});

describe('Now Playing: tre ingressi, permessi e audit (verifica di chiusura M5)', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  beforeAll(async () => {
    ({ srv, dir } = await serverWith(['creator', 'extapi']));
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });
  const audits = () => srv.sf.ctx.db.all<{ action: string; actor_type: string; actor_id: string | null; details: string }>("SELECT action, actor_type, actor_id, details FROM audit_log WHERE action LIKE 'creator.now_playing_%' ORDER BY rowid").map((r) => ({ ...r, details: JSON.parse(r.details) as Record<string, unknown> }));

  it('manuale (dashboard): proprietario e moderatore; audit con l’utente', async () => {
    await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'modnp', password: 'password-moderatore-n', role: 'moderator' });
    const m = await login(srv.base, 'modnp', 'password-moderatore-n');
    expect((await call(srv.base, s, 'PUT', '/api/v1/creator/now-playing', { title: 'Uno' })).status).toBe(200);
    expect((await call(srv.base, m, 'PUT', '/api/v1/creator/now-playing', { title: 'Due' })).status).toBe(200);
    expect((await call(srv.base, m, 'DELETE', '/api/v1/creator/now-playing')).status).toBe(200);
    expect((await fetch(`${srv.base}/api/v1/creator/now-playing`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"title":"x"}' })).status).toBe(401);
    const a = audits();
    expect(a.map((x) => x.action)).toEqual(['creator.now_playing_set', 'creator.now_playing_set', 'creator.now_playing_cleared']);
    expect(a.every((x) => x.actor_type === 'user' && x.actor_id)).toBe(true);
    expect(new Set(a.map((x) => x.actor_id)).size).toBe(2);
  });

  it('automazione M2 (sotto-azioni set e clear): stesso motore, audit con l’azione', async () => {
    const before = audits().length;
    const act = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', {
      name: 'brano da automazione',
      subActions: [
        { id: 'n1', type: 'creator.now_playing_set', enabled: true, params: { title: 'Da M2', artist: 'Motore' } },
        { id: 'n2', type: 'creator.now_playing_clear', enabled: true, params: {} },
      ],
    });
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${act.body.id}/run`, {});
    await waitUntil(async () => (await call<ActionRunDto[]>(srv.base, s, 'GET', `/api/v1/automation/runs?actionId=${act.body.id}`)).body.some((r) => r.status === 'done'));
    const a = audits().slice(before);
    expect(a.map((x) => x.action)).toEqual(['creator.now_playing_set', 'creator.now_playing_cleared']);
    expect(a.every((x) => x.actor_type === 'system' && x.details.by === 'automation' && x.details.actionId === act.body.id)).toBe(true);
    expect(a[0]!.details.title).toBe('Da M2');
  });

  it('API esterna: solo con il permesso creator:now_playing, audit con la chiave; i rifiuti non cambiano nulla', async () => {
    const before = audits().length;
    const k = async (name: string, scopes: string[]) => (await call<{ key: string; id: string }>(srv.base, s, 'POST', '/api/v1/extapi/keys', { name, scopes })).body;
    const ok = await k('Lettore', ['creator:now_playing']);
    const wrong = await k('Obiettivi', ['creator:goal_adjust']);
    const req = (key: string | null, method: string, body?: unknown) => fetch(`${srv.base}/api/ext/v1/creator/now-playing`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    expect((await req(null, 'PUT', { title: 'a' })).status).toBe(401);
    expect((await req('sfk_nonvalida', 'PUT', { title: 'a' })).status).toBe(401);
    expect((await req(wrong.key, 'PUT', { title: 'a' })).status).toBe(403);
    expect((await req(wrong.key, 'DELETE')).status).toBe(403);
    expect(audits().length).toBe(before);
    expect((await call<{ nowPlaying: NowPlaying | null }>(srv.base, s, 'GET', '/api/v1/creator')).body.nowPlaying).toBeNull();
    expect((await req(ok.key, 'PUT', { title: 'Da API', artist: 'Tool', durationSec: 120 })).status).toBe(200);
    expect((await req(ok.key, 'PUT', { title: '' })).status).toBe(400);
    expect((await req(ok.key, 'DELETE')).status).toBe(200);
    const a = audits().slice(before);
    expect(a.map((x) => x.action)).toEqual(['creator.now_playing_set', 'creator.now_playing_cleared']);
    expect(a.every((x) => x.details.key === 'Lettore' && x.details.apiKeyId === ok.id)).toBe(true);
  });
});
