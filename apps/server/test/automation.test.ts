import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SUBACTION_CATALOG, type ActionRunDto, type AutomationBundle } from '@streamforge/shared';
import { type Session, type TestServer, call, cleanup, login, startServer, testEvent, waitUntil } from './helpers.ts';
import { evalMath, safeRegex, substitute } from '../src/modules/automation/vars.ts';
import { parseCron } from '../src/modules/automation/scheduler.ts';

let s: TestServer;
let sess: Session;

const node = (type: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ id: `n${Math.random().toString(36).slice(2, 10)}`, type, enabled: true, params, ...extra });

async function action(body: Record<string, unknown>) {
  const r = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}
async function lastRun(actionId: string, status = 'done', timeoutMs = 4000): Promise<ActionRunDto> {
  let found: ActionRunDto | undefined;
  await waitUntil(async () => {
    const r = await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${actionId}&limit=10`);
    found = r.body.find((x) => x.status === status);
    return !!found;
  }, timeoutMs);
  const full = await call<ActionRunDto>(s.base, sess, 'GET', `/api/v1/automation/runs/${found!.id}`);
  return full.body;
}
const chat = (text: string, extra: Record<string, unknown> = {}) => s.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', sourceId: `chat-${Math.random()}`, user: { id: 'u1', login: 'spettatore', displayName: 'Spettatore' }, message: text, data: { roles: ['viewer'], messageId: 'm1', ...extra } });

beforeAll(async () => {
  s = await startServer();
  sess = await login(s.base);
});
afterAll(async () => {
  await s.close();
  cleanup(s.dataDir);
});

describe('variabili ed espressioni (senza eval)', () => {
  it('sostituisce argomenti, campi annidati, globali e funzioni', () => {
    const args = new Map<string, unknown>([['user', 'Nova'], ['n', 4], ['resp', { data: { id: 7 } }]]);
    expect(substitute('Ciao %user%! %n%+1=$math(%n%+1)$ id=%resp.data.id% ~g~ %manca%', args, (k) => (k === 'g' ? 'globale' : undefined))).toBe('Ciao Nova! 4+1=5 id=7 globale %manca%');
    expect(substitute('$upper(ab)$ $length(ciao)$ $round(2.345, 1)$', args)).toBe('AB 4 2.3');
  });
  it('il parser aritmetico non esegue codice', () => {
    expect(evalMath('2^3 + max(1, 4) * (2 - 1) % 3')).toBe(9);
    expect(() => evalMath('process.exit()')).toThrow();
    expect(() => evalMath('constructor')).toThrow();
    expect(substitute('$math(this.constructor)$', new Map())).toBe('NaN');
  });
  it('regex dell’utente: rifiuta quantificatori annidati catastrofici', () => {
    expect(safeRegex('(a+)+$', true)).toBeNull();
    expect(safeRegex('^!gif\\s+(\\w+)$', true)).not.toBeNull();
  });
  it('cron a 5 campi', () => {
    const m = parseCron('*/15 21 * * 1-5')!;
    expect(m(new Date(2026, 10, 30, 21, 30))).toBe(true); // lunedì
    expect(m(new Date(2026, 10, 29, 21, 30))).toBe(false); // domenica
    expect(m(new Date(2026, 10, 30, 21, 31))).toBe(false);
    expect(parseCron('61 * * * *')).toBeNull();
  });
});

describe('motore di automazione', () => {
  it('ogni sub-action del catalogo ha un gestore registrato', async () => {
    const r = await call<{ available: string[]; unavailable: { prefix: string }[] }>(s.base, sess, 'GET', '/api/v1/automation/catalog');
    // Moduli spenti per impostazione predefinita (M4, M5): le loro sub-action sono dichiarate non disponibili.
    expect(r.body.unavailable.map((u) => u.prefix).sort()).toEqual(['community.', 'creator.', 'soundboard.']);
    const off = (t: string) => r.body.unavailable.some((u) => t.startsWith(u.prefix));
    const missing = SUBACTION_CATALOG.map((x) => x.type).filter((t) => !r.body.available.includes(t) && !off(t));
    expect(missing).toEqual([]);
  });

  it('evento → trigger → azione: argomenti, condizioni, variabili globali e contatori', async () => {
    const id = await action({
      name: 'Grazie follow',
      triggers: [{ type: 'event.follow', criteria: { platform: '*' } }],
      subActions: [
        node('core.set_argument', { name: 'saluto', value: 'Grazie %user%' }),
        node('logic.if', { left: '%user%', op: 'eq', right: 'Tester' }, { children: [node('core.global_set', { name: 'ultimo', value: '%saluto%', persisted: true })], elseChildren: [node('core.fail', { message: 'ramo sbagliato' })] }),
        node('counter.update', { name: 'follow', operation: 'add', value: '1' }),
      ],
    });
    const ev = await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ type: 'follow', displayName: 'Tester' }));
    expect(ev.status).toBe(201);
    const run = await lastRun(id);
    expect(run.args?.saluto).toBe('Grazie Tester');
    expect(s.sf.ctx.db.get<{ value: string }>("SELECT value FROM automation_globals WHERE name = 'ultimo'")?.value).toBe('"Grazie Tester"');
    expect(s.sf.ctx.db.get<{ value: number }>("SELECT value FROM automation_counters WHERE name = 'follow'")?.value).toBe(1);
  });

  it('lo stesso evento riconsegnato non crea una seconda esecuzione', async () => {
    const id = await action({ name: 'Una volta', triggers: [{ type: 'event.raid', criteria: {} }], subActions: [node('core.comment')] });
    const ev = await call<{ event: { id: string } }>(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ type: 'raid' }));
    await lastRun(id);
    // Simula la riconsegna at-least-once del bus: il gestore viene chiamato di nuovo con lo stesso evento.
    const e = s.sf.ctx.bus.getEvent(ev.body.event.id)!;
    expect(s.sf.modules.automation.engine.handleEvent(e)).toBe(0);
    expect(s.sf.ctx.db.all('SELECT id FROM automation_runs WHERE action_id = ?', [id]).length).toBe(1);
  });

  it('cicli limitati, Esegui azione con protezione dalla ricorsione, interruzione', async () => {
    const loop = await action({ name: 'Ciclo', subActions: [node('core.set_argument', { name: 'i', value: '0' }), node('logic.while', { left: '%i%', op: 'lt', right: '5', maxIterations: 100 }, { children: [node('core.set_argument', { name: 'i', value: '$math(%i%+1)$' })] }), node('logic.break'), node('core.fail')] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${loop}/run`, {});
    expect((await lastRun(loop)).args?.i).toBe(5);

    const self = await action({ name: 'Ricorsiva', subActions: [] });
    await call(s.base, sess, 'PUT', `/api/v1/automation/actions/${self}`, { name: 'Ricorsiva', queueId: 'default', subActions: [node('core.run_action', { actionId: self, wait: true })] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${self}/run`, {});
    const r = await lastRun(self, 'failed');
    expect(r.error).toMatch(/profondità massima/);
  });

  it('errori: nuovo tentativo con backoff, oppure prosegue con onError=continue', async () => {
    const retry = await action({ name: 'Riprova', maxAttempts: 2, retryDelayMs: 100, subActions: [node('core.fail', { message: 'boom' })] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${retry}/run`, {});
    await waitUntil(async () => (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${retry}`)).body.filter((x) => x.status === 'failed').length === 2, 5000);
    const runs = (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${retry}`)).body;
    expect(runs.map((x) => x.attempt).sort()).toEqual([1, 2]);

    const cont = await action({ name: 'Continua', onError: 'continue', subActions: [node('core.fail', { message: 'ignorato' }), node('core.set_argument', { name: 'dopo', value: 'sì' })] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${cont}/run`, {});
    const r = await lastRun(cont);
    expect(r.args?.dopo).toBe('sì');
    expect(r.log?.join('\n')).toContain('ignorato');
  });

  it('coda bloccante: le azioni girano una alla volta; in pausa restano in attesa salvo “sempre eseguita”', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/automation/queues/alert', { name: 'Alert', blocking: true, paused: false });
    const slow = await action({ name: 'Lenta', queueId: 'alert', subActions: [node('core.delay', { ms: '150' })] });
    for (let i = 0; i < 3; i++) await call(s.base, sess, 'POST', `/api/v1/automation/actions/${slow}/run`, {});
    await waitUntil(async () => (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${slow}`)).body.filter((x) => x.status === 'done').length === 3, 5000);
    const runs = (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${slow}`)).body.sort((a, b) => a.startedAt! - b.startedAt!);
    for (let i = 1; i < runs.length; i++) expect(runs[i]!.startedAt!).toBeGreaterThanOrEqual(runs[i - 1]!.finishedAt!);

    await call(s.base, sess, 'PUT', '/api/v1/automation/queues/alert', { name: 'Alert', blocking: true, paused: true });
    const normal = await action({ name: 'In pausa', queueId: 'alert', subActions: [node('core.comment')] });
    const always = await action({ name: 'Sempre', queueId: 'alert', alwaysRun: true, subActions: [node('core.comment')] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${normal}/run`, {});
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${always}/run`, {});
    await lastRun(always);
    expect((await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${normal}`)).body[0]!.status).toBe('queued');
    await call(s.base, sess, 'PUT', '/api/v1/automation/queues/alert', { name: 'Alert', blocking: true, paused: false });
    await lastRun(normal);
  });

  it('comandi: alias, input, ruoli, cooldown per utente, costo in punti', async () => {
    const cmd = { name: 'dado', aliases: ['!dado', '!d'], mode: 'start', userCooldownSec: 60, roles: [], cost: 0 };
    await call(s.base, sess, 'PUT', '/api/v1/automation/commands/cmd1', cmd);
    const id = await action({ name: 'Dado', triggers: [{ type: 'command', criteria: { commandId: 'cmd1' } }], subActions: [node('core.set_argument', { name: 'visto', value: '%input0%-%rawInput%-%targetUser%' })] });
    chat('!d @amico extra');
    expect((await lastRun(id)).args?.visto).toBe('@amico-@amico extra-amico');
    chat('!dado di nuovo');
    await waitUntil(() => !!s.sf.ctx.db.get("SELECT 1 FROM events WHERE type = 'command_cooldown'"));
    expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'command'")?.n).toBe(1);

    await call(s.base, sess, 'PUT', '/api/v1/automation/commands/cmd2', { name: 'mod', aliases: ['!mod'], mode: 'exact', roles: ['moderator'] });
    await call(s.base, sess, 'PUT', '/api/v1/automation/commands/cmd3', { name: 'premio', aliases: ['!premio'], mode: 'exact', cost: 50 });
    chat('!mod');
    chat('!premio');
    await new Promise((r) => setTimeout(r, 300));
    const types = s.sf.ctx.db.all<{ type: string; data: string }>("SELECT type, data FROM events WHERE type IN ('command','command_cooldown') ORDER BY id").map((r) => `${r.type}:${(JSON.parse(r.data) as { reason?: string }).reason ?? ''}`);
    expect(types).toContain('command_cooldown:permission');
    expect(types).toContain('command_cooldown:points');
    await call(s.base, sess, 'POST', '/api/v1/automation/points', { user: 'twitch:spettatore', delta: 60 });
    chat('!premio');
    await waitUntil(() => s.sf.ctx.db.get<{ points: number }>("SELECT points FROM automation_points WHERE user = 'twitch:spettatore'")?.points === 10);
  });

  it('citazioni, gruppi e punti tramite sub-action', async () => {
    const id = await action({ name: 'Dati', subActions: [node('quote.add', { text: 'Frase storica', author: 'Nova' }), node('quote.get', { number: '' }), node('group.add_user', { group: 'amici', user: 'bob' }), node('logic.if', { left: 'bob', op: 'in_group', right: 'amici' }, { children: [node('points.add', { user: 'bob', amount: '25' })] }), node('points.leaderboard', { limit: 3 })] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${id}/run`, {});
    const r = await lastRun(id);
    expect(r.args?.quote).toBe('Frase storica');
    expect(String(r.args?.topText)).toContain('bob (25)');
  });

  it('file solo nella cartella sandbox; richieste HTTP verso la rete locale bloccate', async () => {
    const id = await action({ name: 'File', onError: 'continue', subActions: [node('file.write', { path: 'note/log.txt', text: 'riga 1', append: true }), node('file.read_lines', { path: 'note/log.txt', mode: 'line', line: '1', into: 'riga' }), node('file.write', { path: '../../fuori.txt', text: 'x' }), node('net.fetch', { url: 'http://127.0.0.1:1/', into: 'r' })] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${id}/run`, {});
    const r = await lastRun(id);
    expect(r.args?.riga).toBe('riga 1');
    expect(r.log?.join('\n')).toMatch(/fuori dalla cartella/);
    expect(r.log?.join('\n')).toMatch(/rete locale bloccato/);
  });

  it('sub-action che richiedono un’integrazione non collegata falliscono con un messaggio chiaro', async () => {
    const id = await action({ name: 'OBS', subActions: [node('obs.set_scene', { scene: 'Live' })] });
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${id}/run`, {});
    expect((await lastRun(id, 'failed')).error).toMatch(/OBS Studio non è collegato/);
  });

  it('export e import di un bundle (copia senza sovrascrivere)', async () => {
    const before = (await call<unknown[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body.length;
    const b = await call<AutomationBundle>(s.base, sess, 'POST', '/api/v1/automation/export', { name: 'Test' });
    expect(b.body.format).toBe('streamforge.automation');
    const imp = await call<Record<string, number>>(s.base, sess, 'POST', '/api/v1/automation/import', { bundle: b.body, mode: 'copy' });
    expect(imp.status).toBe(200);
    expect((await call<unknown[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body.length).toBe(before * 2);
    const bad = await call(s.base, sess, 'POST', '/api/v1/automation/import', { bundle: { format: 'altro' }, mode: 'copy' });
    expect(bad.status).toBe(400);
  });

  it('le API delle automazioni richiedono sessione e CSRF', async () => {
    expect((await call(s.base, null, 'GET', '/api/v1/automation/actions')).status).toBe(401);
    expect((await call(s.base, { ...sess, csrf: 'sbagliato' }, 'POST', '/api/v1/automation/actions', { name: 'x' })).status).toBe(403);
  });
});

describe('persistenza', () => {
  it('azioni, variabili persistenti e punti sopravvivono al riavvio', async () => {
    const dataDir = s.dataDir;
    const actions = (await call<unknown[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body.length;
    await s.close();
    s = await startServer({ dataDir });
    sess = await login(s.base);
    expect((await call<unknown[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body.length).toBe(actions);
    const g = await call<{ persisted: { name: string; value: unknown }[] }>(s.base, sess, 'GET', '/api/v1/automation/globals');
    expect(g.body.persisted.find((x) => x.name === 'ultimo')?.value).toBe('Grazie Tester');
    expect((await call<{ user: string; points: number }[]>(s.base, sess, 'GET', '/api/v1/automation/points')).body.find((p) => p.user === 'twitch:bob')?.points).toBe(25);
  });
});
