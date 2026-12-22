import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandDef, StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { decide, matchCommand, defaultCommand } from '../src/modules/automation/commands.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// M4 — integrazione con chat, comandi e automazioni M2, moduli spenti. Nessuna API esterna:
// gli eventi di chat sono pubblicati sull'Event Bus come farebbe l'adattatore Twitch.

describe('costo dei comandi (correzione M4)', () => {
  it('lo stesso evento consegnato due volte addebita il costo una sola volta', async () => {
    const dir = tempDir('sf-cmd-');
    const db = new Database(join(dir, 'db.sqlite'));
    await migrate(db, AUTOMATION_MIGRATIONS, join(dir, 'bk'));
    const store = new AutomationStore(db);
    store.addPoints('twitch:anna', 'anna', 100, false, { kind: 'admin' });
    const c: CommandDef = defaultCommand({ id: 'c1', name: 'costoso', cost: 30 });
    const e = { id: 'EVT1', platform: 'twitch', type: 'chat_message', user: { id: '1', login: 'anna', displayName: 'Anna' }, message: '!costoso', data: { roles: ['viewer'] } } as unknown as StreamEvent;
    const m = matchCommand(c, '!costoso')!;
    expect(decide(store, c, m, e, 0).ok).toBe(true);
    expect(decide(store, c, m, e, 0).ok).toBe(true);
    expect(store.points('twitch:anna')).toBe(70);
    expect(store.ledger.list({ kind: 'command' })).toHaveLength(1);
    db.close();
    cleanup(dir);
  });
});

async function serverWith(modules: string[]): Promise<{ srv: TestServer; dir: string }> {
  const dir = tempDir();
  const first = await startServer({ dataDir: dir });
  await first.close();
  const db = new Database(join(dir, 'streamforge.db'));
  for (const m of modules) db.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', [m, '']);
  db.close();
  return { srv: await startServer({ dataDir: dir }), dir };
}

describe('moduli Community e Soundboard spenti (predefinito)', () => {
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

  it('nessuna rotta, nessun sottoscrittore, nessuna lane; tabelle presenti; sotto-azioni non disponibili', async () => {
    for (const p of ['/api/v1/community', '/api/v1/soundboard', '/api/v1/community/leaderboard']) expect((await call(srv.base, s, 'GET', p)).status).toBe(404);
    expect((await fetch(`${srv.base}/sb/`)).status).toBe(404);
    expect(srv.sf.ctx.bus.subscriberNames()).not.toContain('community');
    expect(srv.sf.ctx.queues.stats().map((l) => l.name)).not.toContain('soundboard');
    expect(srv.sf.ctx.scheduler.list().some((t) => ['community', 'soundboard'].includes(t.owner))).toBe(false);
    const tables = srv.sf.ctx.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'community_%' OR name LIKE 'soundboard_%' OR name = 'points_ledger')").map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(['points_ledger', 'community_profiles', 'soundboard_tokens']));
    const a = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/automation/actions', { name: 'usa community', subActions: [{ id: 'n1', type: 'community.add_points', enabled: true, params: { user: 'anna', amount: '5' } }] });
    expect(a.status).toBe(201);
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, {});
    await waitUntil(async () => (await call<{ status: string }[]>(srv.base, s, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body.some((r) => r.status !== 'queued' && r.status !== 'running'));
    const run = (await call<{ status: string; error: string | null }[]>(srv.base, s, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body[0]!;
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/Community/);
    // I punti 0.2.0 continuano a funzionare con il modulo spento (registro nel core).
    expect((await call(srv.base, s, 'POST', '/api/v1/automation/points', { user: 'anna', delta: 7 })).body).toMatchObject({ ok: true, balance: 7 });
  });
});

describe('chat → comandi M2 → Community e Soundboard', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  let n = 0;
  const chat = (login: string, message: string, roles = ['viewer']) =>
    srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', sourceId: `m${++n}`, user: { id: login, login, displayName: login }, message, data: { roles, messageId: `m${n}` } });
  beforeAll(async () => {
    ({ srv, dir } = await serverWith(['community', 'soundboard']));
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('comandi predefiniti installati disattivati, una sola volta', async () => {
    const r = await call<{ installed: string[]; skipped: string[] }>(srv.base, s, 'POST', '/api/v1/community/commands/install');
    expect(r.body.installed).toEqual(['!points', '!level', '!top', '!buy', '!inv', '!use', '!join', '!vote', '!dice', '!roulette']);
    expect((await call<{ installed: string[]; skipped: string[] }>(srv.base, s, 'POST', '/api/v1/community/commands/install')).body).toMatchObject({ installed: [], skipped: expect.arrayContaining(['!points']) });
    expect((await call<{ installed: string[] }>(srv.base, s, 'POST', '/api/v1/soundboard/commands/install')).body.installed).toEqual(['!sound', '!soundpack']);
    const cmds = (await call<CommandDef[]>(srv.base, s, 'GET', '/api/v1/automation/commands')).body;
    expect(cmds.filter((c) => ['Community', 'Soundboard'].includes(c.group)).every((c) => !c.enabled)).toBe(true);
  });

  it('!buy riscatta un premio, !sound accoda un suono (cooldown e silenziamento applicati), !join e !vote', async () => {
    const cmds = (await call<CommandDef[]>(srv.base, s, 'GET', '/api/v1/automation/commands')).body;
    for (const alias of ['!buy', '!sound', '!join', '!vote']) {
      const c = cmds.find((x) => x.aliases.includes(alias))!;
      await call(srv.base, s, 'PUT', `/api/v1/automation/commands/${c.id}`, { ...c, enabled: true, userCooldownSec: 0 });
    }
    await call(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Shoutout', cost: 20 });
    await call(srv.base, s, 'POST', '/api/v1/automation/points', { user: 'anna', delta: 50 });
    chat('anna', '!buy shoutout');
    await waitUntil(async () => (await call<unknown[]>(srv.base, s, 'GET', '/api/v1/community/redemptions')).body.length === 1, 5000);
    expect((await call<{ points: number }>(srv.base, s, 'GET', '/api/v1/community/profiles/twitch:anna')).body).toMatchObject({ profile: { points: 30, purchases: 1 } });

    await call(srv.base, s, 'PUT', '/api/v1/soundboard/settings', { userCooldownSec: 60, globalCooldownSec: 0 });
    chat('bob', '!sound pop');
    await waitUntil(async () => (await call<{ soundName: string; user: string }[]>(srv.base, s, 'GET', '/api/v1/soundboard/plays')).body.some((p) => p.soundName === 'Pop' && p.user === 'twitch:bob'), 5000);
    chat('bob', '!sound ding');
    await call(srv.base, s, 'PUT', '/api/v1/soundboard/users/twitch:carla', { muted: true });
    chat('carla', '!sound ding');
    await new Promise((r) => setTimeout(r, 500));
    const plays = (await call<{ user: string }[]>(srv.base, s, 'GET', '/api/v1/soundboard/plays')).body;
    expect(plays.filter((p) => p.user === 'twitch:bob')).toHaveLength(1); // il secondo in cooldown
    expect(plays.filter((p) => p.user === 'twitch:carla')).toHaveLength(0);

    const g = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/community/giveaways', { title: 'Live' });
    const p = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/community/polls', { question: 'Prossimo gioco?', options: ['A', 'B'] });
    chat('anna', '!join');
    chat('bob', '!vote 2');
    await waitUntil(async () => (await call<{ id: string; entries: number }[]>(srv.base, s, 'GET', '/api/v1/community/giveaways')).body.find((x) => x.id === g.body.id)?.entries === 1, 5000);
    await waitUntil(async () => (await call<{ id: string; total: number }[]>(srv.base, s, 'GET', '/api/v1/community/polls')).body.find((x) => x.id === p.body.id)?.total === 1, 5000);
  });

  it('suono riprodotto → evento soundboard_played → contatore e quest «suoni» della Community', async () => {
    await call(srv.base, s, 'PUT', '/api/v1/community/quests/new', { name: 'DJ', metric: 'sounds', goal: 1, rewardPoints: 15 });
    // L'ack dell'overlay arriva qui come lo invierebbe la Browser Source.
    const sb = (srv.sf as unknown as { ctx: { queues: { stats(): { name: string }[] } } }).ctx;
    expect(sb.queues.stats().map((l) => l.name)).toContain('soundboard');
    srv.sf.ctx.bus.publish({ platform: 'system', type: 'soundboard_played', sourceId: 'sb:test1', user: { id: 'twitch:anna', login: 'anna', displayName: 'anna' }, data: { soundId: 'synth-pop', userKey: 'twitch:anna' } });
    await waitUntil(async () => (await call<{ profile: { sounds: number; quests: number } }>(srv.base, s, 'GET', '/api/v1/community/profiles/twitch:anna')).body.profile.quests === 1, 5000);
  });

  it('ricompensa Twitch collegata a un suono (evento simulato): suona senza addebitare punti virtuali, solo per quella ricompensa', async () => {
    const sounds = (await call<{ sounds: { soundId: string; command: string }[] }>(srv.base, s, 'GET', '/api/v1/soundboard')).body.sounds;
    const ding = sounds.find((x) => x.command === 'ding')!;
    await call(srv.base, s, 'PUT', `/api/v1/soundboard/sounds/${ding.soundId}`, { ...ding, cost: 25 });
    expect((await call(srv.base, s, 'POST', '/api/v1/soundboard/rewards', { soundId: ding.soundId })).status).toBe(400);
    expect((await call(srv.base, s, 'POST', '/api/v1/soundboard/rewards', { soundId: 'nessuno', rewardId: 'r1' })).status).toBe(404);
    const bound = await call<{ actionId: string }>(srv.base, s, 'POST', '/api/v1/soundboard/rewards', { soundId: ding.soundId, rewardId: 'rw-ding' });
    expect(bound.status).toBe(201);
    expect(srv.sf.ctx.db.all("SELECT 1 FROM audit_log WHERE action = 'soundboard.reward_bound' AND target = ?", [ding.soundId])).toHaveLength(1);
    // Come lo pubblicherebbe l'adattatore Twitch dopo un riscatto EventSub (qui simulato).
    const redeem = (login: string, rewardId: string, id: string) =>
      srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'channel_points', sourceId: id, user: { id: login, login, displayName: login }, message: null, data: { rewardId, rewardTitle: 'Ding', redemptionId: id } });
    const fanPlays = async () => (await call<{ user: string }[]>(srv.base, s, 'GET', '/api/v1/soundboard/plays')).body.filter((p) => p.user === 'twitch:fan').length;
    redeem('fan', 'altra-ricompensa', 'red-0');
    await new Promise((r) => setTimeout(r, 500));
    expect(await fanPlays()).toBe(0); // un'altra ricompensa non fa suonare nulla
    redeem('fan', 'rw-ding', 'red-1');
    await waitUntil(async () => (await fanPlays()) === 1, 5000);
    // Pagato con i punti canale di Twitch: nessun addebito sul saldo virtuale (che è zero).
    expect(srv.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM points_ledger WHERE user = 'twitch:fan'")!.n).toBe(0);
  });

  it('permessi: il moderatore gestisce riscatti e giveaway ma non corregge saldi né configura', async () => {
    await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'mod-com', password: 'password-moderatore-c', role: 'moderator' });
    const m = await login(srv.base, 'mod-com', 'password-moderatore-c');
    expect((await call(srv.base, m, 'GET', '/api/v1/community/leaderboard')).status).toBe(200);
    expect((await call(srv.base, m, 'POST', '/api/v1/community/polls', { question: 'x', options: ['a', 'b'] })).status).toBe(200);
    expect((await call(srv.base, m, 'POST', '/api/v1/community/profiles/twitch:anna/adjust', { currency: 'points', delta: 100, reason: 'regalo' })).status).toBe(403);
    expect((await call(srv.base, m, 'PUT', '/api/v1/community/settings', { games: { enabled: true } })).status).toBe(403);
    expect((await call(srv.base, m, 'PUT', '/api/v1/community/items/new', { name: 'x' })).status).toBe(403);
    expect((await call(srv.base, m, 'POST', '/api/v1/community/commands/install')).status).toBe(403);
    const led = (await call<{ id: string }[]>(srv.base, s, 'GET', '/api/v1/community/ledger')).body[0]!;
    expect((await call(srv.base, m, 'POST', `/api/v1/community/ledger/${led.id}/reverse`, { reason: 'storno non autorizzato' })).status).toBe(403);
  });

  it('dopo un riavvio saldi, profili, riscatti e registro restano identici', async () => {
    const before = srv.sf.ctx.db.all('SELECT user, points FROM automation_points ORDER BY user');
    const ledger = srv.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n;
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    expect(srv.sf.ctx.db.all('SELECT user, points FROM automation_points ORDER BY user')).toEqual(before);
    expect(srv.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n).toBe(ledger);
    expect((await call(srv.base, s, 'GET', '/api/v1/community/stats')).body).toMatchObject({ verify: { ok: true } });
    expect((await call<unknown[]>(srv.base, s, 'GET', '/api/v1/community/redemptions')).body).toHaveLength(1);
  });
});
