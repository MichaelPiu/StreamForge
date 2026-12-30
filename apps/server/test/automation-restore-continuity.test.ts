import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActionDef, StreamEvent, SubActionNode } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { ulid } from '../src/core/ids.ts';
import { IntegrationRegistry } from '../src/core/integrations.ts';
import { SentRegistry, currentOrigin, currentRestriction, detached, freshOrigin, publicEvent, readOrigin, withOrigin, withRestriction } from '../src/core/origin.ts';
import { defaultCommand } from '../src/modules/automation/commands.ts';
import { ACTOR_ADMIN, AutomationEngine, eventActor, type RunCtx, type SubActionHandler } from '../src/modules/automation/engine.ts';
import { resolveProvenance } from '../src/modules/automation/provenance.ts';
import { Scheduler } from '../src/modules/automation/scheduler.ts';
import { AutomationStore, type RestoreMark } from '../src/modules/automation/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4e.2c.1 — E4-18: quest, badge, livelli e obiettivi Creator nati da un suono ne ereditano la restrizione di ripristino.
// Server, bus, motore, Community, Creator e SQLite reali su file temporanei; dati sintetici e contrassegni scritti a mano (nessun codice di
// produzione li crea ancora). Le spie sostituiscono i gestori prima che i servizi partano e registrano se il motore li ha chiamati davvero.
// La restrizione segue l'evento elaborato, non lo stato che lascia (E4-20, E4-28): due prove fissano questo limite.
// Step .2c.2 — E4-21: anche la risposta di un comando scritto da un'esecuzione. Qui la chat è simulata, con il registro degli invii vero.
// Step .2c.2a — E4-30: la restrizione di un messaggio di chat si legge prima di qualunque effetto dei comandi.

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const KNOWN = uuid(2);
const MARK = { v: 1, ids: [KNOWN] };
const LOST = { v: 1, ids: [], incomplete: true };
const COMMUNITY_TYPES = ['community_quest_completed', 'community_badge', 'community_level_up'] as const;
const CREATOR_TYPES = ['creator_goal_reached', 'creator_goal_milestone', 'creator_goal_progress'] as const;
const TYPES = [...COMMUNITY_TYPES, ...CREATOR_TYPES];

let srv: TestServer;
let s: Session;
let dir: string;
let sound = '';
let seq = 0;
let calls: string[] = [];
let seen: { action: string; args: Record<string, unknown>; mark: RestoreMark | null; actor: string | null }[] = [];

const engine = () => srv.sf.modules.automation.engine;
const inner = (e: AutomationEngine = engine()) => e as unknown as {
  store: AutomationStore;
  handlers: Map<string, SubActionHandler>;
  handleEvent(e: StreamEvent): number;
  restrictionOf(e: StreamEvent, o: null): RestoreMark | null;
};
const store = () => inner().store;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const probe = (e: AutomationEngine) => {
  const see = (c: RunCtx) => seen.push({ action: c.action.id, args: Object.fromEntries(c.args), mark: c.idem.restored, actor: c.idem.actor });
  inner(e).handlers.set('core.comment', (c) => void (see(c), calls.push(`ordinario:${c.action.id}`)));
  inner(e).handlers.set('net.fetch', (c) => void calls.push(`vietato:${c.action.id}`));
};
const forbidden = () => calls.filter((c) => c.startsWith('vietato:'));

const node = (type: string, params: Record<string, unknown> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params });
const action = (subActions: SubActionNode[], id = `a${++seq}`, to: AutomationStore = store()): string => {
  to.saveAction({
    id, name: id, group: '', queueId: 'parallela', enabled: true, random: false, concurrent: false, alwaysRun: false, priority: 0, maxAttempts: 1, retryDelayMs: 50, timeoutMs: 30_000,
    onError: 'stop', kind: 'action', subActions,
  } as unknown as ActionDef);
  return id;
};
/** Azione che ascolta un evento: prima un nodo ordinario, poi uno vietato dopo un ripristino. */
const listen = (type: string, criteria: Record<string, unknown> = {}, id = `l${++seq}`, to: AutomationStore = store()): string => {
  action([node('core.comment'), node('net.fetch')], id, to);
  to.saveTrigger({ id: `t${++seq}`, actionId: id, type, enabled: true, criteria } as never);
  return id;
};

type Run = { id: string; action_id: string; status: string; source: string; args: string; error: string | null };
type Ev = { id: string; type: string; platform: string; data: string; user_login: string | null };
const events = (type: string, user?: string, d = db()) => d.all<Ev>(`SELECT id, type, platform, data, user_login FROM events WHERE type = ?${user ? ' AND user_login = ?' : ''} ORDER BY id`, user ? [type, user] : [type]);
const goalEvents = (goal: string, type: string) => events(type).filter((e) => (JSON.parse(e.data) as { goalId?: string }).goalId === goal);
const runsOf = (eventId: string, d = db()) => d.all<Run>('SELECT id, action_id, status, source, args, error FROM automation_runs WHERE source LIKE ? ORDER BY rowid', [`event:${eventId}:%`]);
const runsBy = (a: string, d = db()) => d.all<Run>('SELECT id, action_id, status, source, args, error FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const markIn = (json: string) => (JSON.parse(json) as Record<string, unknown>).__restored;
const holds = (run: string, d = db()) => d.all<{ reason: string }>("SELECT reason FROM restore_holds WHERE kind = 'run' AND ref = ?", [run]).map((h) => h.reason);
const idle = async (ms = 15_000) => {
  await waitUntil(
    () =>
      db().get("SELECT 1 AS x FROM event_deliveries WHERE status NOT IN ('done', 'dead') LIMIT 1") === undefined &&
      db().get("SELECT 1 AS x FROM automation_runs WHERE status IN ('queued', 'running') LIMIT 1") === undefined,
    ms,
  );
};

/** Riga di un'esecuzione già conclusa, da cui un evento dice di provenire. */
const past = (mark?: unknown, d = db()): string => {
  const id = ulid(Date.now());
  d.run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at, started_at, finished_at) VALUES (?, 'passata', 'passata', 'parallela', 'done', 1, 'manual:admin', ?, ?, ?, ?)", [
    id, JSON.stringify({ __actor: ACTOR_ADMIN, ...(mark === undefined ? {} : { __restored: mark }) }), Date.now(), Date.now(), Date.now(),
  ]);
  return id;
};
/** Esportazione vera (POST), con dentro un timer che porta il contrassegno: la risposta deve contenerlo, senza il contrassegno. */
const exported = async (secret: string): Promise<string> => {
  const mark = { v: 1, ids: [secret] };
  const id = `esportato${++seq}`;
  store().saveTimer({ id, name: id, enabled: true, repeat: true, intervalSec: 86_400, randomMaxSec: 0, lines: 0 }, { state: 'valid', ids: [], stored: mark });
  expect(markIn(db().get<{ def: string }>('SELECT def FROM automation_timers WHERE id = ?', [id])!.def)).toEqual(mark);
  const r = await call<{ timers: { id: string }[] }>(srv.base, s, 'POST', '/api/v1/automation/export', {});
  store().deleteTimer(id);
  expect([r.status, r.body.timers.find((x) => x.id === id)]).toEqual([200, { id, name: id, enabled: true, repeat: true, intervalSec: 86_400, randomMaxSec: 0, lines: 0 }]);
  expect(JSON.stringify(r.body)).not.toContain(secret);
  // Le azioni restano fuori dal testo restituito: una prova ne scrive una con `__restored` nel proprio payload, che è contenuto dell'utente.
  return JSON.stringify({ ...r.body, actions: [] });
};
const originOf = (runId: string) => ({ kind: 'streamforge', source: 'action', runId, actionId: 'passata', chain: 0, root: `run:${runId}` });
const profile = (user: string) => db().run('INSERT OR IGNORE INTO community_profiles (user, display_name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)', [`twitch:${user}`, user, Date.now(), Date.now()]);
/** Come lo pubblica la Soundboard a fine riproduzione; `run`: esecuzione che ha chiesto il suono, assente se l'ha chiesto uno spettatore. */
const played = (user: string, run?: string, data: Record<string, unknown> = {}): string => {
  profile(user);
  return bus().publish({
    platform: 'system', type: 'soundboard_played', sourceId: `sb:${++seq}`, user: { id: `twitch:${user}`, login: user, displayName: user },
    data: { soundId: sound, userKey: `twitch:${user}`, ...data, ...(run ? { __origin: originOf(run), __actor: ACTOR_ADMIN } : {}) },
  } as never).event.id;
};
const totals = (user: string, d = db()) => ({
  profilo: d.get('SELECT xp, level, quests, sounds FROM community_profiles WHERE user = ?', [`twitch:${user}`]),
  punti: d.get<{ n: number }>("SELECT COUNT(*) AS n FROM points_ledger WHERE user = ?", [`twitch:${user}`])!.n,
  badge: d.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_user_badges WHERE user = ?', [`twitch:${user}`])!.n,
});
const put = async (path: string, body: unknown) => {
  const r = await call<{ id: string }>(srv.base, s, 'PUT', `/api/v1/${path}`, body);
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body.id;
};
/** Obiettivo sui punti: parte dal totale già guadagnato, quindi i traguardi stanno poco oltre. */
const goal = (name = `g${++seq}`) => {
  const now = db().get<{ n: number }>("SELECT COALESCE(SUM(delta), 0) AS n FROM points_ledger WHERE currency = 'points' AND delta > 0")!.n;
  return put('creator/goals/new', { name, metric: 'points', currency: null, target: now + 5, period: 'all', startsAt: null, endsAt: null, milestones: [now + 2], showInOverlay: false, enabled: true });
};
const dropGoal = (id: string) => call(srv.base, s, 'DELETE', `/api/v1/creator/goals/${id}`);

async function restart(edit: (d: Database) => void = () => {}): Promise<void> {
  await srv.close();
  const d = new Database(join(dir, 'streamforge.db'));
  try {
    edit(d);
  } finally {
    d.close();
  }
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}
const prepare = (d: Database) => {
  d.run("INSERT OR IGNORE INTO restore_finalizations VALUES (?, 3, ?, 'x', 'x', 0, 0)", [KNOWN, KNOWN]);
  d.run("INSERT OR IGNORE INTO automation_queues (id, name, blocking, paused) VALUES ('parallela', 'parallela', 0, 0)");
  for (const m of ['community', 'soundboard', 'creator']) d.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, '') ON CONFLICT DO UPDATE SET enabled = 1", [m]);
};

// Chat simulata al posto del connettore: registra l'invio con l'origine attiva e rimanda l'eco come fa Twitch, da un altro contesto.
const sent = new SentRegistry();
let said: { text: string; restricted: boolean }[] = [];
/** Trattiene l'invio (`send`) o l'eco (`echo`) di un testo finché la prova non lo lascia andare. */
let hold: { send?: (text: string) => Promise<void> | undefined; echo?: (text: string, go: () => void) => boolean } = {};
let ownRoles = ['broadcaster'];
const chatSim: IntegrationRegistry['invoke'] = async (_platform, name, params) => {
  if (name !== 'chat.send') throw new Error(`Non simulata: ${name}`);
  const text = String(params.message);
  said.push({ text, restricted: currentRestriction() !== undefined });
  const ref = sent.begin(text, currentOrigin() ?? freshOrigin('other'));
  await hold.send?.(text);
  const id = `eco-${++seq}`;
  sent.confirm(ref, id);
  const go = () => {
    const own = sent.match(id, text, true);
    bus().publish({ platform: 'twitch', type: 'chat_message', sourceId: id, user: { id: '1001', login: 'streamer', displayName: 'Streamer' }, message: text, data: { messageId: id, roles: ownRoles, isBot: true, __origin: own } } as never);
  };
  detached(() => setImmediate(() => void (hold.echo?.(text, go) || go())));
  return null;
};

const begin = AutomationEngine.prototype.start;
const invoke = IntegrationRegistry.prototype.invoke;
beforeAll(async () => {
  IntegrationRegistry.prototype.invoke = chatSim;
  AutomationEngine.prototype.start = function () {
    probe(this);
    begin.call(this);
  };
  dir = tempDir('sf-restore-continuity-');
  srv = await startServer({ dataDir: dir });
  await restart(prepare);
  await put('community/quests/q-suoni', { name: 'Primo suono', description: '', period: 'daily', metric: 'sounds', goal: 1, rewardPoints: 10, rewardXp: 500, enabled: true });
  await put('community/badges/b-suoni', { name: 'Fonico', description: '', icon: '🔊', metric: 'sounds', threshold: 1, enabled: true });
  sound = (await call<{ sounds: { soundId: string }[] }>(srv.base, s, 'GET', '/api/v1/soundboard')).body.sounds[0]!.soundId;
  for (const type of COMMUNITY_TYPES) listen(type, {}, `ascolta:${type}`);
}, 60_000);
afterAll(async () => {
  AutomationEngine.prototype.start = begin;
  IntegrationRegistry.prototype.invoke = invoke;
  await srv.close();
  cleanup(dir);
});
beforeEach(() => {
  calls = [];
  seen = [];
  said = [];
  hold = {};
  ownRoles = ['broadcaster'];
});

describe('continuità causale', () => {
  it('suono chiesto da un’esecuzione: quest, badge, livello e i tre eventi dell’obiettivo ne ereditano la restrizione, o la libertà', async () => {
    // Il suono passa dalla coda vera; manca solo il dispositivo che lo riproduce.
    (srv.sf.modules.effects as unknown as { deliver: () => number }).deliver = () => 1;
    const play = action([node('soundboard.play', { sound, checks: false })]);
    for (const [user, mark] of [['anna', MARK], ['bruno', undefined]] as const) {
      calls = [];
      seen = [];
      profile(user);
      const g = await goal();
      const L = CREATOR_TYPES.map((t) => listen(t, { goalId: g }));
      const id = ulid(Date.now());
      db().run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [
        id, play, play, JSON.stringify({ __actor: ACTOR_ADMIN, user, userLogin: user, platform: 'twitch', ...(mark ? { __restored: mark } : {}) }), Date.now(),
      ]);
      engine().pump();
      await waitUntil(() => events('community_quest_completed', user).length === 1, 15_000);
      await idle();
      const got = [...COMMUNITY_TYPES.map((t) => events(t, user)), ...CREATOR_TYPES.map((t) => goalEvents(g, t))];
      expect(got.map((e) => e.length)).toEqual([1, 1, 1, 1, 1, 1]);
      const listeners = [...COMMUNITY_TYPES.map((t) => `ascolta:${t}`), ...L];
      for (const [i, [e]] of got.entries()) {
        const [r, ...more] = runsOf(e!.id);
        expect([r!.action_id, more.length]).toEqual([listeners[i], 0]);
        expect([TYPES[i], markIn(e!.data), r!.status, markIn(r!.args), holds(r!.id)]).toEqual([TYPES[i], mark, mark ? 'interrupted' : 'done', mark, mark ? ['run_blocked'] : []]);
        expect(calls).toContain(`ordinario:${listeners[i]}`);
      }
      expect(forbidden().sort()).toEqual(mark ? [] : listeners.map((x) => `vietato:${x}`).sort());
      expect(totals(user)).toMatchObject({ profilo: { quests: 1, sounds: 1 }, badge: 1 });
      await dropGoal(g);
    }
  }, 60_000);

  it('eventi contrassegnati e indipendenti mescolati: ognuno segue il proprio, e anche i punti', async () => {
    const run = past(MARK);
    const free = past();
    const kinds = { dip: run, ind: undefined, lib: free };
    for (let i = 0; i < 8; i++) for (const [k, r] of Object.entries(kinds)) played(`${k}${i}`, r);
    await idle();
    const count: Record<string, number> = {};
    for (const type of COMMUNITY_TYPES) {
      for (const e of events(type)) {
        if (!/^(dip|ind|lib)\d$/.test(e.user_login ?? '')) continue;
        for (const r of runsOf(e.id)) {
          const k = `${e.user_login!.slice(0, 3)}:${r.status}:${markIn(e.data) ? 'sì' : 'no'}`;
          count[k] = (count[k] ?? 0) + 1;
        }
      }
    }
    expect(count).toEqual({ 'dip:interrupted:sì': 24, 'ind:done:no': 24, 'lib:done:no': 24 });
    expect(forbidden()).toHaveLength(48);
  }, 30_000);

  it.each([
    ['completo, sedici identificativi', { v: 1, ids: Array.from({ length: 16 }, (_, i) => uuid(100 + i)) }],
    ['incompleto', { v: 1, ids: [KNOWN], incomplete: true }],
    ['malformato', 'vero'],
    ['versione sconosciuta', { v: 2, ids: [KNOWN], altro: 1 }],
  ])('contrassegno autentico %s: arriva invariato all’evento e all’esecuzione, e ferma', async (name, mark) => {
    const user = `forma${++seq}`;
    const g = await goal();
    const l = listen('creator_goal_reached', { goalId: g });
    played(user, past(mark));
    await idle();
    for (const e of [...COMMUNITY_TYPES.map((t) => events(t, user)[0]!), goalEvents(g, 'creator_goal_reached')[0]!]) {
      expect(markIn(e.data), `${name} ${e.type}`).toEqual(mark);
      expect(runsOf(e.id).map((r) => [r.status, markIn(r.args)])).toEqual([['interrupted', mark]]);
    }
    expect([runsBy(l).length, forbidden()]).toEqual([1, []]);
    await dropGoal(g);
  });

  it('riga d’origine già eliminata: contrassegno incompleto; eliminata dopo la pubblicazione: resta quello completo', async () => {
    const run = past(MARK);
    played('dopo', run);
    await idle();
    db().run('DELETE FROM automation_runs WHERE id = ?', [run]);
    played('mai', ulid(Date.now()));
    await idle();
    for (const [user, mark] of [['dopo', MARK], ['mai', LOST]] as const) {
      for (const t of COMMUNITY_TYPES) {
        const [e] = events(t, user);
        expect([user, t, markIn(e!.data), ...runsOf(e!.id).map((r) => [r.status, markIn(r.args)])]).toEqual([user, t, mark, ['interrupted', mark]]);
      }
    }
    // Un altro ascoltatore, creato quando l'origine non c'è più, riceve ancora il contrassegno completo salvato con l'evento.
    const l = listen('community_badge', { badgeId: 'b-suoni' });
    const e = bus().getEvent(events('community_badge', 'dopo')[0]!.id)!;
    inner().handleEvent(e);
    await idle();
    expect(runsBy(l).map((r) => [r.status, markIn(r.args)])).toEqual([['interrupted', MARK]]);
    db().run('UPDATE automation_triggers SET enabled = 0 WHERE action_id = ?', [l]);
    expect(forbidden()).toEqual([]);
  });

  it('più destinatari dello stesso evento: tutti contrassegnati', async () => {
    const L = [listen('community_quest_completed', { questId: 'q-suoni' }), listen('community_quest_completed')];
    played('molti', past(MARK));
    await idle();
    const [e] = events('community_quest_completed', 'molti');
    expect(runsOf(e!.id).map((r) => [r.action_id, r.status, markIn(r.args)]).sort()).toEqual([...L, 'ascolta:community_quest_completed'].map((a) => [a, 'interrupted', MARK]).sort());
    for (const a of L) db().run('UPDATE automation_triggers SET enabled = 0 WHERE action_id = ?', [a]);
  });
});

describe('persistenza', () => {
  it('nomi e contrassegno più lunghi ammessi: l’evento resta nel limite del bus e il contrassegno è intero', async () => {
    const wide = '字'.repeat(80);
    const mark = { v: 9, ignoto: '字'.repeat(2000) };
    await put('community/quests/q-lunga', { name: wide, description: '', period: 'daily', metric: 'sounds', goal: 1, rewardPoints: 0, rewardXp: 0, enabled: true });
    await put('community/badges/b-lungo', { name: wide, description: '', icon: '👨‍👩‍👧‍👦', metric: 'sounds', threshold: 1, enabled: true });
    const g = await goal(wide);
    listen('creator_goal_progress', { goalId: g });
    played('lungo', past(mark));
    await idle();
    const all = [...COMMUNITY_TYPES.flatMap((t) => events(t, 'lungo')), ...CREATOR_TYPES.flatMap((t) => goalEvents(g, t))];
    expect(all.map((e) => e.type)).toEqual([TYPES[0], TYPES[0], TYPES[1], TYPES[1], ...TYPES.slice(2)]);
    for (const e of all) {
      expect(markIn(e.data)).toEqual(mark);
      expect(Buffer.byteLength(e.data)).toBeLessThan(8 * 1024);
    }
    await dropGoal(g);
    await call(srv.base, s, 'DELETE', '/api/v1/community/quests/q-lunga');
    await call(srv.base, s, 'DELETE', '/api/v1/community/badges/b-lungo');
  });

  it('consegna rimandata oltre un riavvio, con l’origine eliminata nel frattempo', async () => {
    for (const [user, run] of [['attesa', past(MARK)], ['attesalibera', past()]] as const) played(user, run);
    await idle();
    const ids = ['attesa', 'attesalibera'].map((u) => events('community_quest_completed', u)[0]!.id);
    await restart((d) => {
      d.run('DELETE FROM automation_runs');
      d.run("UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE event_id IN (?, ?)", ids);
      calls = [];
    });
    await idle();
    expect(ids.flatMap((id) => runsOf(id).map((r) => [r.status, markIn(r.args)]))).toEqual([['interrupted', MARK], ['done', undefined]]);
    expect(forbidden()).toEqual(['vietato:ascolta:community_quest_completed']);
  }, 30_000);
});

describe('autorità', () => {
  it('un contrassegno dichiarato dal payload si toglie sempre, anche per i tipi interni, e quello vero non si può sostituire', async () => {
    const forged = { v: 1, ids: [uuid(66)] };
    for (const [type, data] of [
      ['community_quest_completed', { questId: 'q-suoni' }], ['community_badge', { badgeId: 'b-suoni' }], ['community_level_up', { level: 2 }],
      ['creator_goal_reached', {}], ['creator_goal_milestone', {}], ['creator_goal_progress', {}], ['timer', {}], ['global_changed', {}],
    ] as const) {
      const e = { platform: 'system', type, sourceId: `finto:${++seq}`, data: { ...data, __restored: forged } } as const;
      engine().publish(e);
      // `null` dichiara un evento indipendente anche durante un'elaborazione limitata.
      const stored = withRestriction({ stored: MARK }, () => (engine().publish({ ...e, sourceId: `${e.sourceId}:nullo` }, null), engine().publish({ ...e, sourceId: `${e.sourceId}:vero` }), events(type).at(-1)!));
      expect([type, markIn(stored.data)]).toEqual([type, type.startsWith('c') ? MARK : undefined]);
      expect(events(type).slice(-3, -1).map((x) => markIn(x.data))).toEqual([undefined, undefined]);
    }
    await idle();
    expect(seen.filter((x) => !x.mark)).toHaveLength(6);
  });

  it('nessun ingresso esterno pubblica un evento interno, e nessuno conserva il contrassegno o l’origine dichiarati', async () => {
    const payload = { __restored: MARK, __origin: originOf(past(MARK)), userKey: 'twitch:anna', questId: 'q-suoni' };
    const last = () => db().get<Ev>('SELECT id, type, platform, data, user_login FROM events ORDER BY rowid DESC LIMIT 1')!;
    const clean = (platform: string) => {
      const e = last();
      expect([e.platform, markIn(e.data), 'q-suoni' === (JSON.parse(e.data) as { questId?: string }).questId]).toEqual([platform, undefined, true]);
      expect(JSON.parse(e.data)).not.toHaveProperty('__origin');
    };
    // Webhook: il tipo dell'evento è il nome scelto da chi lo crea, ma la piattaforma no.
    const h = await call<{ path: string }>(srv.base, s, 'POST', '/api/v1/extapi/webhooks', { name: 'community_quest_completed' });
    expect((await call(srv.base, null, 'POST', h.body.path, payload)).status).toBe(202);
    clean('webhook');
    const k = await call<{ key: string }>(srv.base, s, 'POST', '/api/v1/extapi/keys', { name: 'eventi', scopes: ['events:write'] });
    expect((await call(srv.base, null, 'POST', '/api/ext/v1/events', { name: 'community_quest_completed', data: payload }, { authorization: `Bearer ${k.body.key}` })).status).toBe(201);
    clean('custom');
    // La pagina del Bridge accetta solo valori semplici e i propri tipi.
    expect((await call(srv.base, s, 'POST', '/api/v1/bridge/event', { type: 'community_quest_completed', data: {} })).status).toBe(400);
    expect((await call(srv.base, s, 'POST', '/api/v1/bridge/event', { type: 'midi', data: { __restored: 'finto', questId: 'q-suoni' } })).status).toBe(200);
    clean('bridge');
    // L'evento di prova è di sistema, ma né i tipi interni né dati propri sono ammessi.
    const test = { displayName: 'Anna', idempotencyKey: 'prova-continuita' };
    for (const type of TYPES) expect((await call(srv.base, s, 'POST', '/api/v1/events/test', { ...test, type })).status).toBe(400);
    expect((await call(srv.base, s, 'POST', '/api/v1/events/test', { ...test, type: 'follow', data: payload })).status).toBe(400);
    // Evento personalizzato di un'azione: nome e dati liberi, piattaforma e tipo fissi.
    const n = events('custom').length;
    engine().enqueue(action([node('core.trigger_custom_event', { name: 'community_quest_completed', data: JSON.stringify(payload) })]), {}, 'manual:admin', undefined, ACTOR_ADMIN);
    await waitUntil(() => events('custom').length === n + 1, 5000);
    clean2(events('custom').at(-1)!);
    await idle();
    // Nessuno di questi ha avviato un'azione che ascolta le quest.
    expect(calls).toEqual([]);
  });
  const clean2 = (e: Ev) => {
    expect([e.platform, markIn(e.data)]).toEqual(['custom', undefined]);
    expect(((JSON.parse(e.data) as { __origin?: { runId?: string } }).__origin)?.runId).not.toBe(undefined);
  };

  it('i soli punti che pubblicano direttamente sul bus sono quelli verificati: un nuovo ingresso va classificato', () => {
    const src = fileURLToPath(new URL('../src', import.meta.url));
    const found: Record<string, number> = {};
    for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
      if (!f.endsWith('.ts')) continue;
      const n = readFileSync(join(src, f), 'utf8').match(/\bbus\s*\??\.\s*publish\s*\(/g)?.length ?? 0;
      if (n) found[relative('.', f)] = n;
    }
    expect(found).toEqual({
      'core/integrations.ts': 1, // connettori: la piattaforma è l'id dell'integrazione
      'modules/automation/engine.ts': 1, // `publish`, che toglie il contrassegno del payload
      'modules/bridge/module.ts': 2,
      'modules/events/module.ts': 1, // evento di prova
      'modules/extapi/module.ts': 2, // evento personalizzato e webhook
      'modules/moderation/module.ts': 1, // solo `moderation_match`, a campi fissi
    });
    expect(srv.sf.ctx.integrations.list().map((i) => i.id)).not.toContain('system');
  });

  it('il tipo non basta: con un’altra piattaforma, o con un tipo non derivato, il contrassegno dei dati non vale', () => {
    const e = (platform: string, type: string) => ({ id: ulid(), platform, type, sourceId: 'x', test: false, user: null, amount: null, message: null, occurredAt: '', receivedAt: '', data: { __restored: MARK } }) as unknown as StreamEvent;
    for (const type of TYPES) {
      expect(inner().restrictionOf(e('system', type), null)?.stored).toEqual(MARK);
      for (const p of ['twitch', 'youtube', 'obs', 'custom', 'webhook', 'bridge', 'api']) expect([p, type, inner().restrictionOf(e(p, type), null)]).toEqual([p, type, null]);
    }
    // `timer` è il settimo tipo interno (E4-22): lo legge solo dal sistema, e solo lo Scheduler lo scrive. Chi pubblica un evento con quel nome no.
    expect(inner().restrictionOf(e('system', 'timer'), null)?.stored).toEqual(MARK);
    for (const p of ['twitch', 'youtube', 'obs', 'custom', 'webhook', 'bridge', 'api']) expect([p, inner().restrictionOf(e(p, 'timer'), null)]).toEqual([p, null]);
    const forged = { platform: 'system', type: 'timer', data: { timerId: 'finto', __restored: MARK } } as const;
    engine().publish({ ...forged, sourceId: `finto:${++seq}` });
    withRestriction({ stored: MARK }, () => engine().publish({ ...forged, sourceId: `finto:${++seq}` }));
    const written = events('timer').filter((x) => (JSON.parse(x.data) as { timerId?: string }).timerId === 'finto');
    expect(written.map((x) => JSON.parse(x.data) as unknown)).toEqual([{ timerId: 'finto' }, { timerId: 'finto' }]);
    for (const type of ['schedule', 'global_changed', 'soundboard_played', 'effect_played', 'community_item_used', 'custom', 'follow']) expect([type, inner().restrictionOf(e('system', type), null)]).toEqual([type, null]);
  });

  it('un’origine falsa in un evento interno non diventa una restrizione né un’autorità', async () => {
    engine().publish({ platform: 'system', type: 'community_badge', sourceId: `finta:${++seq}`, user: { id: 'twitch:falsa', login: 'falsa', displayName: 'falsa' }, data: { badgeId: 'b-suoni', __origin: originOf(past(MARK)), __actor: ACTOR_ADMIN } } as never);
    await idle();
    const [e] = events('community_badge', 'falsa');
    expect(JSON.parse(e!.data)).toEqual({ badgeId: 'b-suoni' });
    expect(seen.map((x) => [x.mark, x.actor])).toEqual([[null, 'system:falsa']]);
  });

  it('identità, catena e provenienza sono quelle di un evento libero: la restrizione toglie soltanto', async () => {
    const g = await goal();
    const l = listen('creator_goal_reached', { goalId: g });
    const shape = (user: string) =>
      COMMUNITY_TYPES.map((t) => {
        const [e] = events(t, user);
        const { __restored: _m, ...data } = JSON.parse(e!.data) as Record<string, unknown>;
        const a = JSON.parse(runsOf(e!.id)[0]!.args) as Record<string, unknown>;
        return JSON.stringify([t, data, a.__actor, a.__chain, a.__root, a.__eventRef, a.user, a.userLogin]).replaceAll(e!.id, 'EVENTO').replaceAll(runsOf(e!.id)[0]!.id, 'ESECUZIONE').replaceAll(user, 'UTENTE');
      });
    played('conn', past(MARK));
    await idle();
    played('senza', past());
    await idle();
    expect(shape('conn')).toEqual(shape('senza'));
    expect(shape('conn')[0]).toContain('"system:UTENTE",0,"event:EVENTO"');
    // Un obiettivo non ha uno spettatore: amministrativa come prima, ma ferma ai nodi vietati.
    const [r] = runsBy(l);
    expect([(JSON.parse(r!.args) as { __actor: string }).__actor, r!.status]).toEqual([ACTOR_ADMIN, 'interrupted']);
    await dropGoal(g);
  });

  it('con un’origine e un contesto insieme non si perde nessuno dei due', async () => {
    const user = (login: string) => ({ id: `twitch:${login}`, login, displayName: login });
    const publish = (login: string) => engine().publish({ platform: 'system', type: 'community_badge', sourceId: `doppio:${++seq}`, user: user(login), data: { badgeId: 'b-suoni' } });
    const free = past();
    const run = past({ v: 1, ids: [uuid(7)] });
    // Origini senza un'esecuzione attiva: oggi nessun percorso pubblica questi tipi così.
    for (const [login, o] of [['comando', { kind: 'streamforge', source: 'command', chain: 0, root: 'c' }], ['libera', { ...originOf(free), source: 'command' }], ['altra', { ...originOf(run), source: 'command' }]] as const) {
      withRestriction({ stored: MARK }, () => withOrigin(o as never, () => publish(login)));
    }
    await idle();
    const got = ['comando', 'libera', 'altra'].map((u) => events('community_badge', u)[0]!);
    expect(got.map((e) => [markIn(e.data), 'root' in ((JSON.parse(e.data) as { __origin: object }).__origin)])).toEqual([[MARK, true], [MARK, true], [MARK, true]]);
    expect(got.map((e) => runsOf(e.id).map((r) => [r.status, markIn(r.args)]))).toEqual([[['interrupted', MARK]], [['interrupted', MARK]], [['interrupted', { v: 1, ids: [uuid(7), KNOWN] }]]]);
  });
});

describe('risposte dei comandi (E4-21)', () => {
  /** Comando che accetta anche i messaggi propri: altrimenti quello scritto da un'esecuzione non parte. */
  const command = (extra: Record<string, unknown> = {}) => {
    // Lunghezza fissa: chi ascolta la risposta di un comando non deve ascoltare anche quella di un altro (cmd2, cmd20).
    const id = `cmd${String(++seq).padStart(5, '0')}`;
    store().saveCommand(defaultCommand({ id, name: id, aliases: [`!${id}`], ignoreBot: false, reply: `risposta-${id} %rawInput%`, ...extra }));
    return { id, alias: `!${id}`, reply: (x = '') => `risposta-${id} ${x}`.trim() };
  };
  const own = (contains: string) => listen('event.chat_message', { includeOwnMessages: true, contains });
  /** Esecuzione che scrive in chat, accodata con il contrassegno dato, come la lascerebbe un ripristino. */
  const writes = (text: string, mark?: unknown, args: Record<string, unknown> = {}, before: SubActionNode[] = []): string => {
    const [id, a] = [ulid(Date.now()), action([...before, node('chat.send', { platform: 'twitch', message: text })])];
    db().run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [
      id, a, a, JSON.stringify({ __actor: ACTOR_ADMIN, ...args, ...(mark === undefined ? {} : { __restored: mark }) }), Date.now(),
    ]);
    engine().pump();
    return id;
  };
  const says = (login: string, text: string): string =>
    bus().publish({ platform: 'twitch', type: 'chat_message', sourceId: `chat:${++seq}`, user: { id: login, login, displayName: login }, message: text, data: { messageId: `msg-${seq}`, roles: [] } } as never).event.id;
  const chat = (text: string) => db().all<Ev>("SELECT id, type, platform, data, user_login FROM events WHERE type = 'chat_message' AND message = ? ORDER BY rowid", [text]);
  const echoes = async (text: string, n = 1) => {
    await waitUntil(() => chat(text).length >= n, 10_000);
    await idle();
    expect(chat(text)).toHaveLength(n);
    return chat(text);
  };
  const origin = (e: Ev) => readOrigin(JSON.parse(e.data) as Record<string, unknown>);
  const result = (e: Ev) => runsOf(e.id).map((r) => [r.status, markIn(r.args), holds(r.id).join()]);

  it.each([
    ['completo', MARK, 'run_blocked'],
    ['incompleto', { v: 1, ids: [KNOWN], incomplete: true }, 'run_blocked'],
    ['malformato', 'vero', ''],
    ['versione sconosciuta', { v: 2, ids: [KNOWN], altro: 1 }, ''],
    ['assente', undefined, ''],
  ])('comando scritto da un’esecuzione, contrassegno %s: la risposta ne conserva l’origine e chi la ascolta ne eredita la restrizione', async (_name, mark, reason) => {
    const c = command();
    const l = own(c.reply());
    const run = writes(`${c.alias} ciao`, mark);
    const [e] = await echoes(c.reply('ciao'));
    // Soltanto `runId` in più: niente azione, che cambierebbe la protezione dai cicli, e niente identità.
    expect(origin(e!)).toEqual({ kind: 'streamforge', source: 'command', commandId: c.id, chain: 1, root: `run:${run}`, runId: run });
    expect(JSON.parse(e!.data)).not.toHaveProperty('__actor');
    expect(markIn(e!.data)).toBeUndefined();
    expect(result(e!)).toEqual([mark === undefined ? ['done', undefined, ''] : ['interrupted', mark, reason]]);
    expect(calls).toEqual([`ordinario:${l}`, ...(mark === undefined ? [`vietato:${l}`] : [])]);
    expect(said.map((x) => x.text)).toEqual([`${c.alias} ciao`, c.reply('ciao')]);
  });

  it('comando rifiutato per l’attesa: anche quella risposta conserva l’origine', async () => {
    ownRoles = [];
    const c = command({ globalCooldownSec: 600, cooldownReply: 'attendi-%command% %user%', reply: '' });
    says('anna', c.alias);
    await idle();
    own(`attendi-${c.id}`);
    const run = writes(c.alias, MARK);
    const [e] = await echoes(`attendi-${c.id} Streamer`);
    expect([origin(e!)!.runId, ...result(e!)]).toEqual([run, ['interrupted', MARK, 'run_blocked']]);
    expect(forbidden()).toEqual([]);
  });

  it('comando di uno spettatore: nessuna esecuzione d’origine e nessuna restrizione', async () => {
    const c = command();
    const l = own(c.reply());
    const id = says('anna', `${c.alias} ciao`);
    const [e] = await echoes(c.reply('ciao'));
    expect(origin(e!)).toEqual({ kind: 'streamforge', source: 'command', commandId: c.id, chain: 0, root: `command:${id}` });
    expect(result(e!)).toEqual([['done', undefined, '']]);
    expect(forbidden()).toEqual([`vietato:${l}`]);
  });

  it('comandi contemporanei con risposte identiche: ognuna segue il proprio, anche mentre l’esecuzione limitata è in corso', async () => {
    const c = command();
    own(c.reply());
    let free = () => {};
    const wait = new Promise<void>((r) => (free = r));
    hold.send = (t) => (t === 'resto in corso' ? wait : undefined);
    const busy = writes('resto in corso', MARK);
    await waitUntil(() => said.length === 1, 5000);
    // Lo stesso spettatore due volte, un altro spettatore, un'esecuzione libera e due limitate da ripristini diversi.
    const other = { v: 1, ids: [uuid(7)] };
    const roots: Record<string, unknown> = {};
    const text = `${c.alias} uguale`;
    for (const who of ['anna', 'anna', 'bruno']) roots[`command:${says(who, text)}`] = undefined;
    for (const m of [MARK, undefined, other]) roots[`run:${writes(text, m)}`] = m;
    const got = await (async () => {
      await waitUntil(() => chat(c.reply('uguale')).length === 6, 10_000);
      expect(db().get('SELECT status FROM automation_runs WHERE id = ?', [busy])).toEqual({ status: 'running' });
      free();
      return echoes(c.reply('uguale'), 6);
    })();
    expect(Object.fromEntries(got.map((e) => [origin(e)!.root, markIn(runsOf(e.id)[0]!.args)]))).toEqual(roots);
    for (const e of got) {
      const m = roots[origin(e)!.root];
      expect(origin(e)!.runId).toBe(origin(e)!.root.startsWith('run:') ? origin(e)!.root.slice(4) : undefined);
      expect(result(e).map((r) => r[0])).toEqual([m ? 'interrupted' : 'done']);
    }
    expect(forbidden()).toHaveLength(4);
  }, 30_000);

  it('comandi ricevuti durante un’elaborazione limitata di Community: liberi, e l’invio non porta mai i due contesti insieme', async () => {
    const c = command();
    own(c.reply());
    played('chattante', past(MARK));
    withRestriction({ stored: MARK }, () => {
      says('anna', `${c.alias} dentro`);
      played('chattante2');
    });
    const run = writes(`${c.alias} limitato`, MARK);
    const [[a], [b]] = [await echoes(c.reply('dentro')), await echoes(c.reply('limitato'))];
    expect([origin(a!)!.runId, ...result(a!)]).toEqual([undefined, ['done', undefined, '']]);
    expect([origin(b!)!.runId, ...result(b!)]).toEqual([run, ['interrupted', MARK, 'run_blocked']]);
    expect(said.map((x) => x.restricted)).toEqual([false, false, false]);
    expect(COMMUNITY_TYPES.map((t) => markIn(events(t, 'chattante')[0]!.data))).toEqual([MARK, MARK, MARK]);
  });

  it('testo, argomenti e variabili non possono indicare un’altra esecuzione', async () => {
    const c = command();
    const l = own(c.reply());
    const target = past(MARK);
    const fake = { runId: target, __origin: originOf(target), commandId: 'altro' };
    // Uno spettatore che scrive l'id, e un'esecuzione libera che lo mette nei propri argomenti e nel messaggio.
    says('anna', `${c.alias} runId=${target}`);
    const run = writes(`${c.alias} %runId% __origin=${target}`, undefined, fake, [node('core.set_argument', { name: 'runId', value: target }), node('core.set_argument', { name: '__origin', value: target })]);
    await waitUntil(() => said.length === 3, 5000);
    await idle();
    const got = db().all<Ev>("SELECT id, type, platform, data, user_login FROM events WHERE type = 'chat_message' AND message LIKE ? ORDER BY rowid", [`${c.reply()}%`]);
    expect(got.map((e) => origin(e)!.runId).sort()).toEqual([run, undefined]);
    expect(got.map(result)).toEqual([[['done', undefined, '']], [['done', undefined, '']]]);
    expect(forbidden()).toEqual([`vietato:${l}`, `vietato:${l}`]);
  });

  it('identità, catena e provenienza sono quelle di prima: resta un evento derivato, senza l’autorità di chi ha scritto il comando', async () => {
    const c = command();
    const l = own(c.reply());
    for (const [x, mark] of [['limitato', MARK], ['libero', undefined]] as const) {
      const run = writes(`${c.alias} ${x}`, mark);
      const [e] = await echoes(c.reply(x));
      const [r] = runsOf(e!.id);
      const a = JSON.parse(r!.args) as Record<string, unknown>;
      // L'esecuzione che ha scritto il comando è amministrativa; chi ascolta la risposta no.
      expect([a.__actor, a.__chain, a.__root, a.userLogin]).toEqual(['twitch:streamer', 2, `run:${run}`, 'streamer']);
      expect(resolveProvenance({ eventId: e!.id, runId: r!.id }, 'twitch:streamer', (id) => bus().getEvent(id), eventActor)).toMatchObject({ status: 'derived', chain: 2, root: `run:${run}` });
    }
    expect(seen.map((x) => [x.action, x.actor])).toEqual([[l, 'twitch:streamer'], [l, 'twitch:streamer']]);
  });

  it('protezione dai cicli invariata: il comando non si riattiva e la catena si ferma allo stesso punto', async () => {
    const c = command({ reply: '' });
    store().saveCommand({ ...store().command(c.id)!, reply: `${c.alias} ancora` });
    writes(c.alias, MARK);
    await echoes(`${c.alias} ancora`);
    expect(said).toHaveLength(2);
    // Azione che scrive un comando e ne ascolta la risposta: può ripartire, come prima, fino al limite della catena di chat.
    const count = async (mark: unknown) => {
      const k = command();
      const a = action([node('chat.send', { platform: 'twitch', message: k.alias })]);
      store().saveTrigger({ id: `t${++seq}`, actionId: a, type: 'event.chat_message', enabled: true, criteria: { includeOwnMessages: true, contains: k.reply() } } as never);
      said = [];
      db().run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [
        ulid(Date.now()), a, a, JSON.stringify({ __actor: ACTOR_ADMIN, ...(mark ? { __restored: mark } : {}) }), Date.now(),
      ]);
      engine().pump();
      await echoes(k.alias, 2);
      return [runsBy(a).map((r) => [r.status, markIn(r.args)]), said.map((x) => x.text)];
    };
    const [limited, free] = [await count(MARK), await count(undefined)];
    expect([limited[0], free[0]]).toEqual([[['done', MARK], ['done', MARK]], [['done', undefined], ['done', undefined]]]);
    expect([limited[1]!.length, free[1]!.length]).toEqual([4, 4]);
  });

  it('eco consegnata dopo un riavvio: vale la riga d’origine; se è stata eliminata il contrassegno è incompleto', async () => {
    const c = command();
    const l = own(c.reply());
    const late: (() => void)[] = [];
    hold.echo = (t, go) => t.startsWith('risposta') && late.push(go) > 0;
    const runs = { resta: writes(`${c.alias} resta`, MARK), persa: writes(`${c.alias} persa`, MARK), libera: writes(`${c.alias} libera`) };
    await waitUntil(() => late.length === 3, 5000);
    // Il lavoro del comando è concluso; l'eco arriva e il server si ferma prima di elaborarla.
    await idle();
    for (const go of late) go();
    const text = (x: string) => c.reply(x);
    await waitUntil(() => Object.keys(runs).every((x) => chat(text(x)).length === 1), 5000);
    const ids = Object.keys(runs).map((x) => chat(text(x))[0]!.id);
    await restart((d) => {
      d.run('DELETE FROM automation_runs WHERE action_id = ? OR id = ?', [l, runs.persa]);
      d.run(`UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE subscriber LIKE 'automation%' AND event_id IN (${ids.map(() => '?').join()})`, ids);
      calls = [];
    });
    await waitUntil(() => runsBy(l).length === 3, 10_000);
    await idle();
    expect(Object.keys(runs).map((x) => [x, ...result(chat(text(x))[0]!)])).toEqual([['resta', ['interrupted', MARK, 'run_blocked']], ['persa', ['interrupted', LOST, '']], ['libera', ['done', undefined, '']]]);
    expect(forbidden()).toEqual([`vietato:${l}`]);
  }, 30_000);

  it('lettura dell’origine fallita: nessuna esecuzione parte, il nuovo tentativo riesce una volta; una riconsegna non aggiunge nulla', async () => {
    const c = command();
    const l = own(c.reply());
    const st = store();
    const raw = st.runRaw.bind(st);
    let run = '';
    let fails = 0;
    let atFailure = -1;
    hold.echo = (t, go) => {
      if (!t.startsWith('risposta')) return false;
      st.runRaw = (id) => {
        if (id !== run || fails++) return raw(id);
        setImmediate(() => (atFailure = runsBy(l).length));
        throw new Error('disk I/O error');
      };
      go();
      return true;
    };
    try {
      run = writes(`${c.alias} guasto`, MARK);
      await waitUntil(() => runsBy(l).length === 1, 10_000);
    } finally {
      delete (st as unknown as { runRaw?: unknown }).runRaw;
    }
    const [e] = await echoes(c.reply('guasto'));
    const delivery = () => db().get<{ status: string; attempts: number }>("SELECT status, attempts FROM event_deliveries WHERE event_id = ? AND subscriber LIKE 'automation%'", [e!.id]);
    expect([fails > 1, atFailure, delivery()]).toEqual([true, 0, { status: 'done', attempts: 2 }]);
    expect(result(e!)).toEqual([['interrupted', MARK, 'run_blocked']]);
    db().run("UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE event_id = ? AND subscriber LIKE 'automation%'", [e!.id]);
    says('sveglia', 'altro');
    await waitUntil(() => delivery()!.status === 'done' && delivery()!.attempts === 1, 10_000);
    await idle();
    expect([result(e!).length, said.length, forbidden()]).toEqual([1, 2, []]);
  }, 20_000);

  /** Le letture della riga `id` falliscono finché `fails` lo dice; `onFail` guarda lo stato appena il tentativo è finito. */
  const breakReads = (id: () => string, fails: (n: number) => boolean, onFail: () => void = () => {}) => {
    const st = store();
    const raw = st.runRaw.bind(st);
    let n = 0;
    st.runRaw = (x) => {
      if (x !== id() || !fails(++n)) return raw(x);
      setImmediate(onFail);
      throw new Error('disk I/O error');
    };
    return () => void delete (st as unknown as { runRaw?: unknown }).runRaw;
  };
  const count = (sql: string, ...a: string[]) => db().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, a)!.n;
  /** Tutto ciò che un messaggio lascia passando dai comandi: risposte, eventi, uso (attesa e contatori), conteggio di chi scrive. */
  const effects = (c: { id: string }, out: string) => ({
    risposte: said.filter((x) => x.text.startsWith(out)).length,
    comandi: count("events WHERE type = 'command' AND json_extract(data, '$.commandId') = ?", c.id),
    attese: count("events WHERE type = 'command_cooldown' AND json_extract(data, '$.commandId') = ?", c.id),
    uso: db().get<{ count: number }>("SELECT count FROM automation_command_usage WHERE command_id = ? AND user = '*'", [c.id])?.count ?? 0,
    messaggi: db().get<{ messages: number }>("SELECT messages FROM automation_chatters WHERE user = 'twitch:streamer'")?.messages ?? 0,
  });
  const delivered = (e: Ev) => db().get<{ status: string; attempts: number }>("SELECT status, attempts FROM event_deliveries WHERE event_id = ? AND subscriber LIKE 'automation%'", [e.id]);

  it.each(['messaggio di un’azione', 'risposta di un altro comando'])('E4-30, %s che è a sua volta un comando: se la restrizione non si legge non c’è alcun effetto, poi tutto avviene una volta', async (from) => {
    // Senza il ruolo di proprietario del canale valgono anche le attese: un secondo passaggio darebbe la risposta di attesa.
    ownRoles = [];
    const c = command({ globalCooldownSec: 600, cooldownReply: 'attendi' });
    const first = command({ reply: `${c.alias} x` });
    const [l, l2] = [own(`${c.alias} x`), own(c.reply('x'))];
    let run = '';
    let before: ReturnType<typeof effects> | undefined;
    let failed: ReturnType<typeof effects> | undefined;
    let started = -1;
    let repair = () => {};
    hold.echo = (t, go) => {
      if (t !== `${c.alias} x`) return false;
      before = effects(c, c.reply());
      repair = breakReads(() => run, (n) => n === 1, () => {
        failed = effects(c, c.reply());
        started = runsBy(l).length;
      });
      go();
      return true;
    };
    run = writes(from.startsWith('messaggio') ? `${c.alias} x` : first.alias, MARK);
    try {
      await waitUntil(() => runsBy(l2).length > 0, 10_000);
      await idle();
    } finally {
      repair();
    }
    expect([before, failed, started]).toEqual([{ risposte: 0, comandi: 0, attese: 0, uso: 0, messaggi: before!.messaggi }, before, 0]);
    // Il secondo messaggio in più è l'eco della risposta.
    expect(effects(c, c.reply())).toEqual({ risposte: 1, comandi: 1, attese: 0, uso: 1, messaggi: before!.messaggi + 2 });
    expect(said.filter((x) => x.text === 'attendi')).toEqual([]);
    const [[e], [r]] = [chat(`${c.alias} x`), chat(c.reply('x'))];
    expect([delivered(e!), delivered(r!)]).toEqual([{ status: 'done', attempts: 2 }, { status: 'done', attempts: 1 }]);
    expect([result(e!), result(r!), forbidden()]).toEqual([[['interrupted', MARK, 'run_blocked']], [['interrupted', MARK, 'run_blocked']], []]);
    expect(origin(r!)!.runId).toBe(run);
  }, 20_000);

  it('E4-30, risposta di attesa, senza nessuna automazione in ascolto: nemmeno quella parte prima della lettura', async () => {
    ownRoles = [];
    const c = command({ globalCooldownSec: 600, cooldownReply: `attendi-${ulid()}`, reply: '' });
    const wait = store().command(c.id)!.cooldownReply;
    says('anna', c.alias);
    await idle();
    let run = '';
    let failed: ReturnType<typeof effects> | undefined;
    let repair = () => {};
    hold.echo = (t, go) => {
      if (t !== c.alias) return false;
      repair = breakReads(() => run, (n) => n === 1, () => (failed = effects(c, wait)));
      go();
      return true;
    };
    run = writes(c.alias, MARK);
    try {
      await waitUntil(() => chat(wait).length > 0, 10_000);
      await idle();
    } finally {
      repair();
    }
    expect(failed).toMatchObject({ risposte: 0, comandi: 1, attese: 0, uso: 1 });
    expect(effects(c, wait)).toMatchObject({ risposte: 1, comandi: 1, attese: 1, uso: 1 });
    expect(delivered(chat(c.alias).at(-1)!)).toEqual({ status: 'done', attempts: 2 });
  }, 20_000);

  it('E4-30, messaggio che nessun comando riconosce: dopo la lettura fallita resta il primo della diretta e conta una riga sola', async () => {
    const text = `primo-${String(++seq).padStart(5, '0')}`;
    listen('event.chat_message', { includeOwnMessages: true, contains: text, firstWords: true });
    db().run("DELETE FROM automation_chatters WHERE user = 'twitch:streamer'");
    const line = Scheduler.prototype.chatLine;
    let lines = 0;
    Scheduler.prototype.chatLine = function () {
      lines++;
      line.call(this);
    };
    let run = '';
    let failed: number[] = [];
    let repair = () => {};
    hold.echo = (t, go) => {
      if (t !== text) return false;
      repair = breakReads(() => run, (n) => n === 1, () => (failed = [lines, count("automation_chatters WHERE user = 'twitch:streamer'")]));
      go();
      return true;
    };
    run = writes(text, MARK);
    try {
      await waitUntil(() => delivered(chat(text)[0] ?? ({ id: '' } as Ev))?.status === 'done', 10_000);
      await idle();
    } finally {
      repair();
      Scheduler.prototype.chatLine = line;
    }
    expect([failed, lines]).toEqual([[0, 0], 1]);
    expect(result(chat(text)[0]!)).toEqual([['interrupted', MARK, 'run_blocked']]);
  }, 20_000);

  it('E4-30: una lettura per ogni messaggio proprio, usata da comandi e automazioni; nessuna per chi scrive da sé', async () => {
    const c = command();
    own(`${c.alias} due`);
    own('solo-trigger');
    const run = past(MARK);
    const st = store();
    const raw = st.runRaw.bind(st);
    let reads: string[] = [];
    st.runRaw = (id) => (reads.push(id), raw(id));
    try {
      for (const [text, replies, runs] of [[`${c.alias} uno`, 1, 0], ['solo-trigger', 0, 1], [`${c.alias} due`, 1, 1], ['niente', 0, 0]] as const) {
        for (const o of [originOf(run), undefined]) {
          reads = [];
          said = [];
          const id = bus().publish({ platform: 'twitch', type: 'chat_message', sourceId: `letture:${++seq}`, user: { id: '1001', login: 'streamer', displayName: 'Streamer' }, message: text, data: { messageId: `l-${seq}`, roles: [], ...(o ? { isBot: true, __origin: o } : {}) } } as never).event.id;
          await waitUntil(() => chat(c.reply(text.split(' ')[1])).length > 0 || !replies, 5000);
          await idle();
          // Le altre letture sono delle esecuzioni nate dal messaggio, non della sua origine.
          const started = runsOf(id).map((r) => r.id);
          expect([text, !!o, said.length, started.length, reads.filter((x) => x === run).length]).toEqual([text, !!o, replies, o && runs ? 1 : o ? 0 : runs, o ? (replies ? 2 : 1) : 0]);
          expect(reads.filter((x) => x !== run && !started.includes(x))).toEqual([]);
          expect(runsOf(id).map((r) => markIn(r.args))).toEqual(runs ? [o ? MARK : undefined] : []);
        }
      }
    } finally {
      delete (st as unknown as { runRaw?: unknown }).runRaw;
    }
  }, 20_000);

  it('E4-30: vale il contrassegno letto all’inizio, anche se la riga d’origine sparisce mentre il comando risponde', async () => {
    const c = command();
    own(`${c.alias} x`);
    let run = '';
    hold.send = (t) => {
      if (t === c.reply('x')) db().run('DELETE FROM automation_runs WHERE id = ?', [run]);
      return undefined;
    };
    run = writes(`${c.alias} x`, MARK);
    await echoes(c.reply('x'));
    expect(result(chat(`${c.alias} x`)[0]!)).toEqual([['interrupted', MARK, 'run_blocked']]);
  });

  it('E4-30: guasto che dura fino al riavvio: nessun effetto prima, una sola risposta dopo, con la restrizione', async () => {
    const c = command();
    const l = own(c.reply());
    let run = '';
    let repair = () => {};
    hold.echo = (t, go) => {
      if (t !== `${c.alias} x`) return false;
      repair = breakReads(() => run, () => true);
      go();
      return true;
    };
    run = writes(`${c.alias} x`, MARK);
    await waitUntil(() => chat(`${c.alias} x`).length === 1 && delivered(chat(`${c.alias} x`)[0]!)!.attempts > 0, 5000);
    const [e] = chat(`${c.alias} x`);
    try {
      expect(delivered(e!)!.status).toBe('pending');
      expect(effects(c, c.reply())).toMatchObject({ risposte: 0, comandi: 0, attese: 0, uso: 0 });
      await restart((d) => d.run('UPDATE event_deliveries SET next_attempt_at = 0 WHERE event_id = ?', [e!.id]));
    } finally {
      repair();
    }
    const [r] = await echoes(c.reply('x'));
    expect(effects(c, c.reply())).toMatchObject({ risposte: 1, comandi: 1, attese: 0, uso: 1 });
    expect([delivered(e!)!.status, runsBy(l).length, result(r!), forbidden()]).toEqual(['done', 1, [['interrupted', MARK, 'run_blocked']], []]);
  }, 30_000);

  it('il contrassegno non compare all’esterno; `runId` solo dentro `__origin`, come per i messaggi delle azioni', async () => {
    const secret = uuid(515151);
    const c = command();
    const l = own(c.reply());
    const ws = new WebSocket(`${srv.wsBase}/ws/admin`, { headers: { cookie: s.cookie, origin: srv.base } });
    const got: string[] = [];
    ws.on('message', (d) => got.push(String(d)));
    try {
      await new Promise((ok, no) => (ws.once('open', ok), ws.once('error', no)));
      const run = writes(`${c.alias} vista`, { v: 1, ids: [secret] });
      const [e] = await echoes(c.reply('vista'));
      await waitUntil(() => got.some((x) => x.includes(e!.id)), 5000);
      const list = (await call<StreamEvent[]>(srv.base, s, 'GET', '/api/v1/events?limit=50')).body;
      const { __origin, ...rest } = list.find((x) => x.id === e!.id)!.data as { __origin: { runId: string } };
      expect([__origin.runId, JSON.stringify(rest).includes(run)]).toEqual([run, false]);
      // Il messaggio scritto dall'azione e l'evento del comando lo mostravano già, nello stesso campo.
      const already = list.filter((x) => x.id !== e!.id && (x.data.__origin as { runId?: string } | undefined)?.runId === run).map((x) => x.type);
      expect(already.sort()).toEqual(['chat_message', 'command']);
      const [r] = runsBy(l);
      const texts = [...got, JSON.stringify(list), ...(await Promise.all([`runs/${r!.id}`, 'runs?limit=500'].map(async (p) => JSON.stringify((await call(srv.base, s, 'GET', `/api/v1/automation/${p}`)).body)))), await exported(secret), JSON.stringify(seen.map((x) => x.args)), srv.logs.text];
      for (const t of texts) {
        expect(t).not.toContain('__restored');
        expect(t).not.toContain(secret);
      }
    } finally {
      ws.close();
    }
  });
});

describe('contesto', () => {
  const R = { stored: MARK };
  it('resta nella propria elaborazione: attese, microtask, annidamento e lavoro concorrente', async () => {
    expect(currentRestriction()).toBeUndefined();
    const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const got = await Promise.all([
      withRestriction(R, async () => (await later(5), await Promise.resolve(), currentRestriction())),
      withRestriction(null, async () => (await later(2), currentRestriction())),
      (async () => (await later(3), currentRestriction()))(),
      withRestriction(R, () => new Promise((r) => queueMicrotask(() => r(currentRestriction())))),
      withRestriction(R, () => withRestriction(null, () => currentRestriction())),
      withRestriction(R, () => withRestriction({ stored: LOST }, () => currentRestriction())),
    ]);
    expect(got).toEqual([R, undefined, undefined, R, undefined, { stored: LOST }]);
    expect(currentRestriction()).toBeUndefined();
    expect(() => withRestriction(R, () => { throw new Error('x'); })).toThrow('x');
    expect(currentRestriction()).toBeUndefined();
  });

  it('`detached` ne esce, anche con un’origine attiva', async () => {
    const o = originOf('r') as never;
    expect(withRestriction(R, () => withOrigin(o, () => detached(() => currentRestriction())))).toBeUndefined();
    expect(await withRestriction(R, () => detached(async () => (await Promise.resolve(), currentRestriction())))).toBeUndefined();
  });

  it('il dispatcher del bus, svegliato da un’elaborazione limitata, consegna gli altri eventi senza restrizione', async () => {
    const seenIn: [string, unknown][] = [];
    bus().subscribe('prova.contesto', (e) => void seenIn.push([e.type, currentRestriction()]));
    withRestriction(R, () => {
      engine().publish({ platform: 'system', type: 'community_level_up', sourceId: `ctx:${++seq}`, user: { id: 'twitch:ctx', login: 'ctx', displayName: 'ctx' }, data: { level: 9 } });
      played('estraneo');
    });
    await idle();
    expect(seenIn.length).toBeGreaterThanOrEqual(5);
    expect(seenIn.filter(([, r]) => r !== undefined)).toEqual([]);
    expect(COMMUNITY_TYPES.map((t) => markIn(events(t, 'estraneo')[0]!.data))).toEqual([undefined, undefined, undefined]);
    expect(events('community_level_up', 'ctx').map((e) => markIn(e.data))).toEqual([MARK]);
  });

  it('un’esecuzione libera accodata durante un’elaborazione limitata resta libera, con ciò che produce', async () => {
    profile('mista');
    const a = action([node('community.add_xp', { user: 'twitch:mista', amount: 500 })]);
    withRestriction(R, () => engine().enqueue(a, {}, 'manual:admin', undefined, ACTOR_ADMIN));
    await waitUntil(() => events('community_level_up', 'mista').length === 1, 5000);
    await idle();
    expect([markIn(runsBy(a)[0]!.args), markIn(events('community_level_up', 'mista')[0]!.data)]).toEqual([undefined, undefined]);
  });
});

describe('idempotenza e guasti', () => {
  it('lettura della restrizione fallita: niente è scritto né consumato, e il nuovo tentativo riesce una volta sola', async () => {
    const run = past(MARK);
    profile('guasto');
    const before = totals('guasto');
    const seenRows = () => db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_seen')!.n;
    const [n0, e0] = [seenRows(), db().get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n];
    const st = store();
    const raw = st.runRaw.bind(st);
    let fails = 0;
    let atFailure: unknown[] = [];
    st.runRaw = (id) => {
      if (id === run && fails++ === 0) {
        setImmediate(() => (atFailure = [totals('guasto'), seenRows() - n0, db().get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n - e0]));
        throw new Error('disk I/O error');
      }
      return raw(id);
    };
    const id = played('guasto', run);
    try {
      await waitUntil(() => db().get("SELECT 1 AS x FROM event_deliveries WHERE event_id = ? AND subscriber LIKE 'community%' AND status = 'done'", [id]) !== undefined, 10_000);
    } finally {
      delete (st as unknown as { runRaw?: unknown }).runRaw;
    }
    await idle();
    // Solo l'evento del suono: nessun contatore, premio, registro di idempotenza o evento derivato.
    expect(atFailure).toEqual([before, 0, 1]);
    expect(db().get("SELECT status, attempts FROM event_deliveries WHERE event_id = ? AND subscriber LIKE 'community%'", [id])).toEqual({ status: 'done', attempts: 2 });
    expect(totals('guasto')).toMatchObject({ profilo: { quests: 1, sounds: 1 }, badge: 1 });
    for (const t of COMMUNITY_TYPES) expect(events(t, 'guasto').map((e) => [markIn(e.data), runsOf(e.id).map((r) => r.status)])).toEqual([[MARK, ['interrupted']]]);
    expect(forbidden()).toEqual([]);
  }, 20_000);

  it('riconsegna dello stesso suono e dello stesso evento derivato: nessun conteggio, evento o esecuzione in più', async () => {
    const id = played('ripetuto', past(MARK));
    await idle();
    const [before, n] = [totals('ripetuto'), db().get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n];
    db().run("UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE event_id = ? AND subscriber LIKE 'community%'", [id]);
    played('sveglia');
    await idle();
    expect(totals('ripetuto')).toEqual(before);
    // I tre in più, oltre al suono, sono dell'altro spettatore.
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n).toBe(n + 4);
    for (const t of COMMUNITY_TYPES) expect(events(t, 'ripetuto').map((e) => runsOf(e.id).length)).toEqual([1]);
  });

  it('la riga d’origine si legge solo per i suoni di un’esecuzione: mai per gli eventi che Community e Creator ignorano', async () => {
    const st = store();
    const raw = st.runRaw.bind(st);
    let reads: string[] = [];
    st.runRaw = (id) => (reads.push(id), raw(id));
    try {
      const run = past(MARK);
      const base = { __origin: originOf(run), __actor: ACTOR_ADMIN };
      for (const type of ['effect_played', 'global_changed', 'quote_added', 'group_changed']) bus().publish({ platform: 'system', type, sourceId: `zero:${++seq}`, user: null, data: { ...base } });
      bus().publish({ platform: 'twitch', type: 'follow', sourceId: `zero:${++seq}`, user: { id: '9', login: 'nono', displayName: 'nono' }, data: {} });
      played('indipendente');
      await idle();
      expect(reads.filter((x) => x === run)).toEqual([]);
      played('una', run);
      await idle();
      expect(reads.filter((x) => x === run)).toHaveLength(1);
      reads = [];
    } finally {
      delete (st as unknown as { runRaw?: unknown }).runRaw;
    }
  });
});

describe('limiti approvati (E4-20, E4-28)', () => {
  it('quest di due suoni: conta solo quello che la completa, non chi vi ha contribuito prima', async () => {
    await put('community/quests/q-due', { name: 'Due suoni', description: '', period: 'daily', metric: 'sounds', goal: 2, rewardPoints: 0, rewardXp: 0, enabled: true });
    const run = past(MARK);
    for (const [user, first, second] of [['primo', run, undefined], ['secondo', undefined, run]] as const) {
      for (const r of [first, second]) {
        played(user, r);
        await idle();
      }
    }
    const done = (user: string) => events('community_quest_completed', user).filter((e) => (JSON.parse(e.data) as { questId: string }).questId === 'q-due').map((e) => [markIn(e.data), runsOf(e.id)[0]!.status]);
    expect([done('primo'), done('secondo')]).toEqual([[[undefined, 'done']], [[MARK, 'interrupted']]]);
    expect([totals('primo'), totals('secondo')].map((t) => (t.profilo as { sounds: number }).sounds)).toEqual([2, 2]);
    await call(srv.base, s, 'DELETE', '/api/v1/community/quests/q-due');
  });

  it('lavoro indipendente che legge uno stato lasciato da un’esecuzione limitata resta libero', async () => {
    const id = ulid(Date.now());
    const write = action([node('core.global_set', { name: 'condiviso', value: 'scritto' })]);
    db().run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [id, write, write, JSON.stringify({ __actor: ACTOR_ADMIN, __restored: MARK }), Date.now()]);
    engine().pump();
    await idle();
    const read = action([node('core.global_get', { name: 'condiviso', into: 'letto' }), node('core.comment'), node('net.fetch')]);
    engine().enqueue(read, {}, 'manual:admin', undefined, ACTOR_ADMIN);
    await idle();
    expect(seen.map((x) => [x.mark, x.args.letto])).toEqual([[null, 'scritto']]);
    expect(forbidden()).toEqual([`vietato:${read}`]);
  });
});

describe('visibilità (E4-24)', () => {
  it('`publicEvent` toglie solo il contrassegno, dalla copia', () => {
    const e = { id: 'x', data: { a: 1, __origin: { chain: 0 }, __restored: MARK } };
    expect(publicEvent(e)).toEqual({ id: 'x', data: { a: 1, __origin: { chain: 0 } } });
    expect(e.data.__restored).toBe(MARK);
    const free = { data: { a: 1 } };
    expect(publicEvent(free)).toBe(free);
  });

  it('non compare in elenco eventi, Dashboard, WebSocket esterno, esecuzioni, argomenti dei nodi, esportazione e log', async () => {
    const secret = uuid(424242);
    const open = (url: string, headers: Record<string, string>) =>
      new Promise<{ ws: WebSocket; got: string[] }>((ok, no) => {
        const ws = new WebSocket(url, { headers });
        const got: string[] = [];
        ws.on('message', (d) => got.push(String(d)));
        ws.once('open', () => ok({ ws, got }));
        ws.once('error', no);
      });
    const k = await call<{ key: string }>(srv.base, s, 'POST', '/api/v1/extapi/keys', { name: 'lettura', scopes: ['events:read'] });
    const admin = await open(`${srv.wsBase}/ws/admin`, { cookie: s.cookie, origin: srv.base });
    const ext = await open(`${srv.wsBase}/ws/ext`, { authorization: `Bearer ${k.body.key}` });
    try {
      await waitUntil(() => ext.got.some((x) => x.includes('welcome')), 3000);
      // La coda ferma lascia l'esecuzione in attesa, con gli argomenti dell'evento ancora interi.
      const wait = action([node('core.comment')], `ferma${++seq}`);
      db().run("INSERT INTO automation_queues (id, name, blocking, paused) VALUES ('ferma', 'ferma', 0, 1)");
      store().saveAction({ ...store().action(wait)!, queueId: 'ferma' });
      store().saveTrigger({ id: `t${++seq}`, actionId: wait, type: 'community_badge', enabled: true, criteria: {} } as never);
      played('vista', past({ v: 1, ids: [secret] }));
      await waitUntil(() => TYPES.slice(0, 3).every((t) => events(t, 'vista').length === 1 && runsOf(events(t, 'vista')[0]!.id).length >= 1), 10_000);
      await waitUntil(() => runsBy(wait).length === 1 && runsBy('ascolta:community_badge').at(-1)!.status === 'interrupted', 5000);
      const [e] = events('community_badge', 'vista');
      expect(markIn(e!.data)).toEqual({ v: 1, ids: [secret] });
      expect(runsBy(wait).map((r) => [r.status, markIn(r.args)])).toEqual([['queued', { v: 1, ids: [secret] }]]);
      await waitUntil(() => [admin, ext].every((w) => w.got.some((x) => x.includes(e!.id))), 5000);
      const list = await call<StreamEvent[]>(srv.base, s, 'GET', '/api/v1/events?limit=50');
      expect(list.body.find((x) => x.id === e!.id)!.data).toMatchObject({ badgeId: 'b-suoni', userKey: 'twitch:vista' });
      const pages = ['/api/v1/automation/runs?limit=500', `/api/v1/automation/runs/${runsBy(wait)[0]!.id}`, `/api/v1/automation/runs/${runsBy('ascolta:community_badge').at(-1)!.id}`, '/api/v1/events/deliveries'];
      const texts = [JSON.stringify(list.body), ...(await Promise.all(pages.map(async (p) => JSON.stringify((await call(srv.base, s, 'GET', p)).body)))), await exported(secret), ...admin.got, ...ext.got, JSON.stringify(seen.map((x) => x.args))];
      expect(texts[2]).toContain('b-suoni');
      expect(seen.some((x) => (x.args.data as { userKey?: string }).userKey === 'twitch:vista')).toBe(true);
      for (const t of [...texts, srv.logs.text]) {
        expect(t).not.toContain('__restored');
        expect(t).not.toContain(secret);
      }
      db().run('UPDATE automation_triggers SET enabled = 0 WHERE action_id = ?', [wait]);
      db().run('DELETE FROM automation_runs WHERE action_id = ?', [wait]);
    } finally {
      admin.ws.close();
      ext.ws.close();
    }
  }, 30_000);
});

describe('arresto improvviso (SIGKILL in un processo figlio)', () => {
  // Gestori veri: il lavoro ordinario è un contatore, l'effetto vietato un evento personalizzato, contati nel database dopo la morte del
  // processo. SIGKILL non equivale a un'interruzione dell'alimentazione.
  const children = new Set<ChildProcess>();
  let root = '';
  let script = '';
  const SOURCE = `
    import { writeSync } from 'node:fs';
    import { startServer } from ${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)};
    import { EventBus } from ${JSON.stringify(new URL('../src/core/events/bus.ts', import.meta.url).href)};
    import { IntegrationRegistry } from ${JSON.stringify(new URL('../src/core/integrations.ts', import.meta.url).href)};
    import { AutomationStore } from ${JSON.stringify(new URL('../src/modules/automation/store.ts', import.meta.url).href)};
    import { SentRegistry, currentOrigin, detached, freshOrigin } from ${JSON.stringify(new URL('../src/core/origin.ts', import.meta.url).href)};
    process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
    const point = process.argv[3];
    const die = () => { writeSync(1, '#confine ' + point + '\\n'); process.kill(process.pid, 'SIGKILL'); for (;;); };
    const publish = EventBus.prototype.publish;
    EventBus.prototype.publish = function (e) {
      const here = e.type === 'community_quest_completed' && e.user?.login === 'anna';
      if (here && point === 'prima') die();
      const r = publish.call(this, e);
      if (here && point === 'dopo') die();
      if (point === 'eco' && e.type === 'chat_message' && e.message.startsWith('risposta')) die();
      return r;
    };
    // «lettura»: salvata l'eco del comando, la riga d'origine non si legge; il processo muore appena il bus ha registrato il tentativo fallito.
    const runRaw = AutomationStore.prototype.runRaw;
    AutomationStore.prototype.runRaw = function (id) {
      if (point !== 'lettura' || !globalThis.echoed) return runRaw.call(this, id);
      setImmediate(die);
      throw new Error('disk I/O error');
    };
    // Chat simulata: l'eco porta l'origine registrata all'invio.
    const sent = new SentRegistry();
    let n = 0;
    IntegrationRegistry.prototype.invoke = async (platform, name, p) => {
      const id = 'eco-' + process.pid + '-' + ++n;
      sent.confirm(sent.begin(p.message, currentOrigin() ?? freshOrigin('other')), id);
      detached(() => setImmediate(() => (globalThis.echoed = true) && srv.sf.ctx.bus.publish({ platform, type: 'chat_message', sourceId: id, user: { id: '1001', login: 'streamer', displayName: 'Streamer' }, message: p.message, data: { messageId: id, roles: ['broadcaster'], isBot: true, __origin: sent.match(id, p.message, true) } })));
      return null;
    };
    const srv = await startServer({ dataDir: process.argv[2] });
    const ops = {
      publish: (list) => { for (const e of list) srv.sf.ctx.bus.publish(e); },
      all: (sql) => srv.sf.ctx.db.all(sql),
      close: () => srv.close(),
    };
    process.on('message', async ({ id, op, a }) => {
      let m;
      try { m = { id, ok: await ops[op](...a) }; } catch (e) { m = { id, error: String(e?.stack ?? e) }; }
      process.send(m, () => { if (op === 'close') process.exit(0); });
    });
    process.send({ ready: true });
  `;
  const launch = async (data: string, point = '-') => {
    const c = spawn(process.execPath, [script, data, point], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.add(c);
    let out = '';
    for (const x of [c.stdout!, c.stderr!]) x.on('data', (b) => (out += String(b)));
    const exit = new Promise<string | number | null>((r) => c.on('close', (code, sig) => (children.delete(c), r(sig ?? code))));
    const waiting = new Map<number, { ok(v: unknown): void; no(e: Error): void }>();
    let ready = false;
    let n = 0;
    c.on('message', (m: { ready?: boolean; id: number; ok?: unknown; error?: string }) => {
      if (m.ready) return void (ready = true);
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.no(new Error(m.error));
      else w?.ok(m.ok);
    });
    void exit.then((x) => waiting.forEach((w) => w.no(new Error(`Processo finito (${x})\n${out.slice(-1500)}`))));
    await waitUntil(() => {
      if (c.exitCode !== null || c.signalCode !== null) throw new Error(`Processo finito prima dell'avvio\n${out.slice(-3000)}`);
      return ready;
    }, 20_000);
    const ask = <T = unknown>(op: string, ...a: unknown[]) =>
      new Promise<T>((ok, no) => {
        waiting.set(++n, { ok: ok as (v: unknown) => void, no });
        c.send({ id: n, op, a }, (e) => void (e && no(e)));
      });
    return {
      ask,
      died: async () => {
        await waitUntil(() => c.exitCode !== null || c.signalCode !== null, 10_000).catch(() => { throw new Error(`Confine «${point}» non raggiunto\n${out.slice(-1500)}`); });
        expect(await exit, out.slice(-1500)).toBe('SIGKILL');
        expect(out).toContain(`#confine ${point}`);
      },
      close: async () => {
        await ask('close').catch(() => undefined);
        expect(await exit, out.slice(-1500)).toBe(0);
      },
    };
  };
  const opened = <T>(data: string, fn: (d: Database) => T): T => {
    const d = new Database(join(data, 'streamforge.db'));
    try {
      return fn(d);
    } finally {
      d.close();
    }
  };
  const view = (d: Database) => {
    expect(d.all('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(d.all('PRAGMA foreign_key_check')).toEqual([]);
    const of = (user: string) => ({
      conteggi: d.get('SELECT sounds, quests FROM community_profiles WHERE user = ?', [`twitch:${user}`]),
      eventi: events('community_quest_completed', user, d).map((e) => markIn(e.data) ?? null),
      run: events('community_quest_completed', user, d).flatMap((e) => runsOf(e.id, d).map((r) => [r.status, markIn(r.args) ?? null, holds(r.id, d).join()])),
    });
    return {
      anna: of('anna'),
      bruno: of('bruno'),
      lavoro: d.get<{ n: number }>("SELECT COALESCE(SUM(value), 0) AS n FROM automation_counters WHERE name = 'lavoro'")!.n,
      vietati: d.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'custom'")!.n,
    };
  };
  /** Copia dei file lasciati dal processo morto: gli originali, WAL compreso, li recupera StreamForge. */
  const frozen = (data: string) => {
    const copy = join(root, `c${++seq}`);
    mkdirSync(copy);
    for (const f of ['streamforge.db', 'streamforge.db-wal']) if (existsSync(join(data, f))) copyFileSync(join(data, f), join(copy, f));
    return opened(copy, view);
  };

  beforeAll(async () => {
    root = tempDir('sf-restore-continuity-kill-');
    script = join(root, 'figlio.mjs');
    writeFileSync(script, SOURCE);
    const data = join(root, 'modello');
    const t = await startServer({ dataDir: data });
    const d = t.sf.ctx.db;
    prepare(d);
    d.run('INSERT INTO community_quests (id, def) VALUES (?, ?)', ['q', JSON.stringify({ id: 'q', name: 'q', description: '', period: 'daily', metric: 'sounds', goal: 1, rewardPoints: 0, rewardXp: 0, startsAt: null, endsAt: null, enabled: true })]);
    for (const u of ['anna', 'bruno']) d.run('INSERT INTO community_profiles (user, display_name, first_seen_at, last_seen_at) VALUES (?, ?, 1, 1)', [`twitch:${u}`, u]);
    const to = new AutomationStore(d);
    const l = action([node('counter.update', { name: 'lavoro', operation: 'add', value: '1' }), node('core.trigger_custom_event', { name: 'vietato', data: '{}' })], 'ascolta', to);
    to.saveTrigger({ id: 'ascolta', actionId: l, type: 'community_quest_completed', enabled: true, criteria: {} } as never);
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await t.close();
    copyFileSync(join(data, 'streamforge.db'), join(root, 'modello.db'));
  }, 30_000);
  afterAll(async () => {
    for (const c of children) c.kill('SIGKILL');
    await waitUntil(() => children.size === 0, 5000);
    cleanup(root);
  });

  const world = () => {
    const data = join(root, `m${++seq}`);
    mkdirSync(data);
    copyFileSync(join(root, 'modello.db'), join(data, 'streamforge.db'));
    const run = opened(data, (d) => past(MARK, d));
    const ev = (user: string, origin?: string) => ({ platform: 'system', type: 'soundboard_played', sourceId: `sb:${user}`, user: { id: `twitch:${user}`, login: user, displayName: user }, data: { userKey: `twitch:${user}`, ...(origin ? { __origin: originOf(origin), __actor: ACTOR_ADMIN } : {}) } });
    return { data, run, list: [ev('anna', run), ev('bruno')] };
  };
  const resumed = async (data: string, runs: number) => {
    const c = await launch(data);
    await waitUntil(async () => (await c.ask<unknown[]>('all', "SELECT id FROM automation_runs WHERE source LIKE 'event:%' AND status NOT IN ('queued', 'running')")).length === runs, 20_000);
    await waitUntil(async () => (await c.ask<unknown[]>('all', "SELECT event_id FROM event_deliveries WHERE status NOT IN ('done', 'dead')")).length === 0, 20_000);
    await c.close();
    return opened(data, view);
  };
  const free = { conteggi: { sounds: 1, quests: 1 }, eventi: [null], run: [['done', null, '']] };

  it.each(['presente', 'eliminata'])('ucciso dopo aver salvato l’evento derivato, origine %s al riavvio: consegnato con il contrassegno completo', async (origin) => {
    const w = world();
    const c = await launch(w.data, 'dopo');
    void c.ask('publish', w.list).catch(() => undefined);
    await c.died();
    expect(frozen(w.data)).toMatchObject({ anna: { conteggi: { sounds: 1, quests: 1 }, eventi: [MARK], run: [] }, lavoro: 0, vietati: 0 });
    if (origin === 'eliminata') opened(w.data, (d) => d.run('DELETE FROM automation_runs WHERE id = ?', [w.run]));
    // L'altro suono, indipendente, prosegue da solo e raggiunge il nodo che per il primo è vietato.
    expect(await resumed(w.data, 2)).toEqual({ anna: { conteggi: { sounds: 1, quests: 1 }, eventi: [MARK], run: [['interrupted', MARK, 'run_blocked']] }, bruno: free, lavoro: 2, vietati: 1 });
  }, 60_000);

  it('ucciso prima di pubblicarlo: conteggi salvati, evento perso (limite preesistente, senza outbox)', async () => {
    const w = world();
    const c = await launch(w.data, 'prima');
    void c.ask('publish', w.list).catch(() => undefined);
    await c.died();
    const lost = { conteggi: { sounds: 1, quests: 1 }, eventi: [], run: [] };
    expect(frozen(w.data)).toMatchObject({ anna: lost, lavoro: 0, vietati: 0 });
    expect(await resumed(w.data, 1)).toEqual({ anna: lost, bruno: free, lavoro: 1, vietati: 1 });
  }, 60_000);

  it.each(['presente', 'eliminata'])('risposta di un comando: ucciso dopo aver salvato l’eco, origine %s al riavvio', async (kept) => {
    const w = world();
    const run = ulid(Date.now());
    opened(w.data, (d) => {
      const to = new AutomationStore(d);
      to.saveCommand(defaultCommand({ id: 'eco', name: 'eco', aliases: ['!eco'], ignoreBot: false, reply: 'risposta %rawInput%' }));
      to.saveTrigger({ id: 'eco', actionId: 'ascolta', type: 'event.chat_message', enabled: true, criteria: { includeOwnMessages: true, contains: 'risposta' } } as never);
      const a = action([node('chat.send', { platform: 'twitch', message: '!eco limitata' })], 'scrive', to);
      d.run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [run, a, a, JSON.stringify({ __actor: ACTOR_ADMIN, __restored: MARK }), Date.now()]);
    });
    const look = (d: Database) => {
      expect([d.all('PRAGMA integrity_check'), d.all('PRAGMA foreign_key_check')]).toEqual([[{ integrity_check: 'ok' }], []]);
      return {
        eco: d.all<Ev>("SELECT id, data FROM events WHERE type = 'chat_message' AND message LIKE 'risposta %' ORDER BY rowid").map((e) => [readOrigin(JSON.parse(e.data) as Record<string, unknown>)?.runId ?? null, ...runsOf(e.id, d).map((r) => [r.status, markIn(r.args) ?? null, holds(r.id, d).join()])]),
        scritti: d.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'chat_message' AND message = '!eco limitata'")!.n,
        lavoro: d.get<{ n: number }>("SELECT COALESCE(SUM(value), 0) AS n FROM automation_counters WHERE name = 'lavoro'")!.n,
        vietati: d.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'custom'")!.n,
      };
    };
    // Il server può raggiungere il confine, e morire, prima ancora di dirsi pronto.
    const c = spawn(process.execPath, [script, w.data, 'eco'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.add(c);
    let out = '';
    for (const x of [c.stdout!, c.stderr!]) x.on('data', (b) => (out += String(b)));
    expect(await new Promise((r) => c.on('close', (code, sig) => (children.delete(c), r(sig ?? code)))), out.slice(-1500)).toBe('SIGKILL');
    expect(out).toContain('#confine eco');
    const copy = join(root, `c${++seq}`);
    mkdirSync(copy);
    for (const f of ['streamforge.db', 'streamforge.db-wal']) if (existsSync(join(w.data, f))) copyFileSync(join(w.data, f), join(copy, f));
    expect(opened(copy, look)).toEqual({ eco: [[run]], scritti: 1, lavoro: 0, vietati: 0 });
    if (kept === 'eliminata') opened(w.data, (d) => d.run('DELETE FROM automation_runs WHERE id = ?', [run]));
    const again = await launch(w.data);
    await again.ask('publish', [{ platform: 'twitch', type: 'chat_message', sourceId: 'libera', user: { id: '9', login: 'anna', displayName: 'anna' }, message: '!eco libera', data: { messageId: 'm9', roles: [] } }]);
    await waitUntil(async () => (await again.ask<unknown[]>('all', "SELECT id FROM automation_runs WHERE source LIKE 'event:%' AND status NOT IN ('queued', 'running')")).length === 2, 20_000);
    await waitUntil(async () => (await again.ask<unknown[]>('all', "SELECT event_id FROM event_deliveries WHERE status NOT IN ('done', 'dead')")).length === 0, 20_000);
    await again.close();
    // Il lavoro ordinario di entrambe è eseguito; il nodo vietato solo dal comando dello spettatore. Nulla è stato riscritto in chat.
    expect(opened(w.data, look)).toEqual({ eco: [[run, kept === 'presente' ? ['interrupted', MARK, 'run_blocked'] : ['interrupted', LOST, '']], [null, ['done', null, '']]], scritti: 1, lavoro: 2, vietati: 1 });
  }, 60_000);

  it('E4-30: ucciso dopo la lettura fallita di un comando scritto in chat: nessun effetto salvato, poi una sola risposta', async () => {
    const w = world();
    const run = ulid(Date.now());
    opened(w.data, (d) => {
      const to = new AutomationStore(d);
      to.saveCommand(defaultCommand({ id: 'eco', name: 'eco', aliases: ['!eco'], ignoreBot: false, reply: 'risposta %rawInput%' }));
      to.saveTrigger({ id: 'eco', actionId: 'ascolta', type: 'event.chat_message', enabled: true, criteria: { includeOwnMessages: true, contains: 'risposta' } } as never);
      const a = action([node('chat.send', { platform: 'twitch', message: '!eco limitata' })], 'scrive', to);
      d.run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at) VALUES (?, ?, ?, 'parallela', 'queued', 1, 'manual:admin', ?, ?)", [run, a, a, JSON.stringify({ __actor: ACTOR_ADMIN, __restored: MARK }), Date.now()]);
    });
    const look = (d: Database) => {
      expect([d.all('PRAGMA integrity_check'), d.all('PRAGMA foreign_key_check')]).toEqual([[{ integrity_check: 'ok' }], []]);
      const n = (sql: string) => d.get<{ n: number }>(`SELECT ${sql}`)!.n;
      const of = (text: string) => d.all<Ev>("SELECT id, data FROM events WHERE type = 'chat_message' AND message = ?", [text]).map((e) => runsOf(e.id, d).map((r) => [r.status, markIn(r.args) ?? null]));
      return {
        consegna: d.get("SELECT status, attempts FROM event_deliveries JOIN events ON events.id = event_id WHERE message = '!eco limitata' AND subscriber LIKE 'automation%'"),
        limitata: of('risposta limitata'), libera: of('risposta libera'),
        comandi: n("COUNT(*) AS n FROM events WHERE type = 'command'"), uso: n("COALESCE(SUM(count), 0) AS n FROM automation_command_usage WHERE user = '*'"),
        scrittori: n('COUNT(*) AS n FROM automation_chatters'), vietati: n("COUNT(*) AS n FROM events WHERE type = 'custom'"),
      };
    };
    const c = spawn(process.execPath, [script, w.data, 'lettura'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.add(c);
    let out = '';
    for (const x of [c.stdout!, c.stderr!]) x.on('data', (b) => (out += String(b)));
    expect(await new Promise((r) => c.on('close', (code, sig) => (children.delete(c), r(sig ?? code)))), out.slice(-1500)).toBe('SIGKILL');
    expect(out).toContain('#confine lettura');
    const copy = join(root, `c${++seq}`);
    mkdirSync(copy);
    for (const f of ['streamforge.db', 'streamforge.db-wal']) if (existsSync(join(w.data, f))) copyFileSync(join(w.data, f), join(copy, f));
    expect(opened(copy, look)).toEqual({ consegna: { status: 'pending', attempts: 1 }, limitata: [], libera: [], comandi: 0, uso: 0, scrittori: 0, vietati: 0 });
    const again = await launch(w.data);
    await again.ask('publish', [{ platform: 'twitch', type: 'chat_message', sourceId: 'libera', user: { id: '9', login: 'anna', displayName: 'anna' }, message: '!eco libera', data: { messageId: 'm9', roles: [] } }]);
    await waitUntil(async () => (await again.ask<unknown[]>('all', "SELECT id FROM automation_runs WHERE source LIKE 'event:%' AND status NOT IN ('queued', 'running')")).length === 2, 30_000);
    await waitUntil(async () => (await again.ask<unknown[]>('all', "SELECT event_id FROM event_deliveries WHERE status NOT IN ('done', 'dead')")).length === 0, 20_000);
    await again.close();
    expect(opened(w.data, look)).toEqual({ consegna: { status: 'done', attempts: 2 }, limitata: [[['interrupted', MARK]]], libera: [[['done', null]]], comandi: 2, uso: 2, scrittori: 2, vietati: 1 });
  }, 60_000);
});
