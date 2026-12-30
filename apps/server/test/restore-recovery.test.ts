import { spawn } from 'node:child_process';
import { cpSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { ActionDef, RedemptionRecoveryInspection, RedemptionRecoveryResult, RestoreHoldDetail, RestoreHoldKind, RestoreHoldsPage, RestoreReleaseResult, RestrictedRunsPage, SubActionNode } from '@streamforge/shared';
import { registeredRoutes } from '../src/api/http.ts';
import { Database } from '../src/core/db/database.ts';
import { capabilityFor } from '../src/core/permissions.ts';
import { releaseHold } from '../src/core/restore-recovery.ts';
import { mapNotification, type TwitchConnector } from '../src/integrations/twitch/connector.ts';
import { AUTOMATION_SUBSCRIBER } from '../src/modules/automation/engine.ts';
import { holdAutomation } from '../src/modules/community/channel-rewards-restore-runs.ts';
import { redemptionIdemKey, redemptionRef, SOURCE_ID } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardsStore } from '../src/modules/community/channel-rewards-store.ts';
import { buildWrapper } from '../src/modules/community/channel-rewards.ts';
import { automationContext, InventoryService } from '../src/modules/community/inventory-service.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.3 — consultazione e rilascio delle sospensioni, recupero manuale dei riscatti (A7, D-88). Server, ruoli, motore, inventario,
// connettore e SQLite sono quelli reali; Twitch è un server HTTP SIMULATO che conta le richieste. Ripristini e sospensioni si scrivono nel
// database di prova: come nascono lo provano gli altri test del ripristino. L'ultimo gruppo uccide davvero un processo con SIGKILL.

const REC = '/api/v1/recovery';
const PW = { admin: 'Amministratore-di-prova-1234', mod: 'Moderatore-di-prova-9876' };
const REDEMPTIONS = '/helix/channel_points/custom_rewards/redemptions';
type Status = 'UNFULFILLED' | 'FULFILLED' | 'CANCELED';
interface Remote { status: Status; login: string; at: string }
const tw = {
  http: null as unknown as Server, wss: null as unknown as WebSocketServer, log: [] as string[], redemptions: new Map<string, Remote>(),
  /** Risposta al posto di quella normale. */
  broken: null as number | null,
  /** Chiamata prima di rispondere a una lettura. */
  onRead: null as (() => unknown) | null,
};
const json = (res: ServerResponse, code: number, o: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(o));
};
async function handle(method: string, url: URL, res: ServerResponse) {
  tw.log.push(`${method} ${url.pathname}`);
  switch (url.pathname) {
    case '/oauth2/device':
      return json(res, 200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
    case '/oauth2/token':
      return json(res, 200, { access_token: 'tok-1', refresh_token: 'ref-1', scope: ['channel:manage:redemptions'] });
    case '/oauth2/validate':
      return json(res, 200, { user_id: '1001', scopes: ['channel:manage:redemptions'] });
    case '/helix/users':
      return json(res, 200, { data: [{ id: '1001', login: 'streamer', display_name: 'Streamer' }] });
    case '/helix/eventsub/subscriptions':
      return json(res, 202, { data: [{ id: 's' }] });
    case REDEMPTIONS: {
      await tw.onRead?.();
      const id = url.searchParams.get('id')!;
      const r = tw.redemptions.get(id);
      if (tw.broken || !r) return json(res, tw.broken ?? 404, { message: 'motivo di Twitch' });
      return json(res, 200, { data: [{ broadcaster_id: url.searchParams.get('broadcaster_id'), id, reward: { id: url.searchParams.get('reward_id') }, status: r.status, user_id: '7', user_login: r.login, user_name: r.login.toUpperCase(), redeemed_at: r.at }] });
    }
  }
  return json(res, 404, {});
}

let srv: TestServer;
let dir: string;
let owner: Session;
let adm: Session;
let mod: Session;
let closed = false;
let seq = 0;
const db = () => srv.sf.ctx.db;
const engine = () => srv.sf.modules.automation.engine;
const links = () => new ChannelRewardsStore(db());
const istore = () => new InventoryStore(db());
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- i corpi delle risposte si ispezionano in modo dinamico
const api = <T = any>(s: Session | null, method: string, path: string, body?: unknown, headers?: Record<string, string>) => call<T>(srv.base, s, method, path, body, headers);
const one = (q: string, p: string[] = []) => ({ ...db().get<Record<string, unknown>>(q, p) });
const n = (q: string, p: string[] = []) => Number(Object.values(one(q, p))[0]);
const TABLES = ['restore_finalizations', 'restore_holds', 'community_reward_links', 'community_reward_redemptions', 'community_inventory', 'community_inventory_ops', 'automation_runs', 'event_deliveries', 'events', 'points_ledger'];
const snap = (tables = TABLES) => tables.map((t) => JSON.stringify(db().all(`SELECT * FROM ${t} ORDER BY rowid`))).join('\n');
const patches = () => tw.log.filter((x) => x.startsWith('PATCH')).length;

const [R1, R2, R3] = [1, 2, 3].map((i) => `00000000-0000-4000-8000-00000000000${i}`) as [string, string, string];
const WHY = { reason: 'Verificato con lo spettatore' };
const SINCE = Date.UTC(2026, 0, 1);
const BEFORE = '2026-06-01T10:00:00.000Z';
const restore = (id: string, finalizedAt = '2026-06-10T00:00:00.000Z') => db().run('INSERT INTO restore_finalizations VALUES (?, 5, ?, ?, ?, 0, 0)', [id, `b-${id}`, '2026-06-05T00:00:00.000Z', finalizedAt]);
function held(kind: RestoreHoldKind, ref: string, o: { restore?: string; reason?: string; previous?: unknown; released?: boolean } = {}): string {
  const id = `h${String(++seq).padStart(5, '0')}`;
  const reason = o.reason ?? { link: 'link_active', redemption: 'received', run: 'run_redemption', delivery: 'delivery_redemption' }[kind];
  db().run('INSERT INTO restore_holds VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, o.restore ?? R1, kind, ref, reason, o.previous === undefined ? null : JSON.stringify(o.previous), '2026-06-10T00:00:00.000Z', o.released ? '2026-06-11' : null, o.released ? 'prima' : null]);
  return id;
}
const holdRow = (id: string) => one('SELECT * FROM restore_holds WHERE id = ?', [id]);
const release = (path: string, id: string, s = adm, body: unknown = WHY) => api<RestoreReleaseResult & { code?: string; error?: string }>(s, 'POST', `${REC}/${path}/${id}/release`, body);
const audits = (action: string, target: string) => db().all<{ actor_id: string; details: string }>('SELECT actor_id, details FROM audit_log WHERE action = ? AND target = ?', [action, target]).map((a) => ({ ...(JSON.parse(a.details) as Record<string, unknown>), by: a.actor_id }) as Record<string, unknown>);
const userId = (name: string) => String(one('SELECT id FROM users WHERE username = ?', [name]).id);
const code = (r: { body: unknown }) => { const b = r.body as { code?: string; error?: string }; return b.code ?? b.error; };

const item = () => istore().createItem({ name: `Oggetto ${++seq}o`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
type Link = ReturnType<ChannelRewardsStore['insertLink']>;
/** Collegamento spento, che un ripristino ha trovato attivo (sospensione già rilasciata), salvo `history: false`. */
function link(o: { history?: boolean; itemId?: string; autoFulfill?: boolean; held?: boolean } = {}): Link {
  const k = ++seq;
  const l = links().insertLink({ id: `l${k}`, actionId: `w${k}`, broadcasterId: '1001', rewardId: `rw-${k}`, rewardTitle: 'Pozione', kind: 'inventory', itemId: o.itemId ?? item(), quantity: 2, expiresInSec: null, targetActionId: null, autoFulfill: o.autoFulfill ?? true, autoCancel: true, createdAt: SINCE });
  if (o.history !== false) held('link', l.id, { previous: { enabled: true, activeSince: SINCE, updatedAt: SINCE }, released: !o.held });
  return l;
}
const remote = (o: Partial<Remote> = {}): string => {
  const id = `red-${++seq}`;
  tw.redemptions.set(id, { status: 'UNFULFILLED', login: 'anna', at: BEFORE, ...o });
  return id;
};
const keyOf = (redemptionId: string) => ({ platform: 'twitch' as const, broadcasterId: '1001', redemptionId });
/** Riga del registro com'era nel backup. */
function registered(l: Link, redemptionId: string, createdAt = Date.parse(BEFORE)) {
  links().acquire({ linkId: l.id, redemptionId, user: 'twitch:anna', redeemedAt: Date.parse(BEFORE), at: createdAt });
  return keyOf(redemptionId);
}
const inspect = (l: Link, redemptionId: string, s = adm) => api<RedemptionRecoveryInspection>(s, 'POST', `${REC}/redemptions/inspect`, { linkId: l.id, redemptionId });
const recover = (l: Link, redemptionId: string, acknowledge: string[] = ['duplicate_delivery_possible'], s = adm) => api<RedemptionRecoveryResult>(s, 'POST', `${REC}/redemptions/recover`, { linkId: l.id, redemptionId, acknowledge, ...WHY });
const balance = (l: Link, user = 'twitch:anna') => n('SELECT COALESCE(SUM(quantity), 0) AS n FROM community_inventory WHERE item_id = ? AND user = ?', [l.itemId!, user]);
const ops = (redemptionId: string) => n('SELECT COUNT(*) AS n FROM community_inventory_ops WHERE idem_key = ?', [redemptionIdemKey(keyOf(redemptionId))]);

const node = (type: string, params: Record<string, unknown> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params });
const action = (id: string, subActions: SubActionNode[]) =>
  engine().store.saveAction({ id, name: id, group: '', enabled: true, queueId: 'default', concurrent: false, alwaysRun: false, random: false, maxAttempts: 1, retryDelayMs: 0, onError: 'stop', timeoutMs: 5000, subActions } as unknown as ActionDef);
function run(actionId: string, o: { status?: string; args?: Record<string, unknown> | string; source?: string; started?: number | null; finished?: number | null } = {}): string {
  const id = `run${String(++seq).padStart(5, '0')}`;
  const args = typeof o.args === 'string' ? o.args : JSON.stringify({ __actor: 'admin', ...o.args });
  db().run("INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, source, args, queued_at, started_at, finished_at) VALUES (?, ?, ?, 'default', ?, ?, ?, 1, ?, ?)", [id, actionId, actionId, o.status ?? 'interrupted', o.source ?? 'manual:x', args, o.started === undefined ? 1 : o.started, o.finished === undefined ? Date.now() : o.finished]);
  return id;
}
const mark = (id: string) => (JSON.parse(String(one('SELECT args FROM automation_runs WHERE id = ?', [id]).args)) as { __restored?: unknown }).__restored;
const requeue = (id: string) => api<{ id: string; runId?: string }>(adm, 'POST', `/api/v1/automation/runs/${id}/requeue`, {});
/** L'unica esecuzione che ripete `id`, conclusa. */
async function replayed(id: string) {
  const get = () => one('SELECT id, status, error FROM automation_runs WHERE source = ?', [`requeue:${id}`]);
  await waitUntil(() => ['done', 'failed', 'interrupted'].includes(String(get().status)), 5000);
  return get();
}

beforeAll(async () => {
  tw.http = createServer((q, res) => {
    q.resume();
    void handle(q.method!, new URL(q.url!, 'http://x'), res);
  });
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  const { port } = tw.http.address() as { port: number };
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => ws.send(JSON.stringify({ metadata: { message_id: `w${++seq}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 600 } } })));
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${port}/ws`;
  dir = tempDir('sf-recovery-');
  await (await startServer({ dataDir: join(dir, 'data') })).close();
  const d = new Database(join(dir, 'data', 'streamforge.db'));
  d.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '') ON CONFLICT(id) DO UPDATE SET enabled = 1");
  d.close();
  srv = await startServer({ dataDir: join(dir, 'data') });
  owner = await login(srv.base);
  for (const [username, role, password] of [['rec-adm', 'admin', PW.admin], ['rec-mod', 'moderator', PW.mod]] as const) expect((await api(owner, 'POST', '/api/v1/auth/users', { username, role, password })).status).toBe(201);
  adm = await login(srv.base, 'rec-adm', PW.admin);
  mod = await login(srv.base, 'rec-mod', PW.mod);
  await api(owner, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' });
  await api(owner, 'POST', '/api/v1/integrations/twitch/device');
  expect((await api(owner, 'POST', '/api/v1/integrations/twitch/device/poll')).body).toMatchObject({ status: 'authorized' });
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
  restore(R1);
  restore(R2, '2026-06-12T00:00:00.000Z');
  action('innocua', [node('core.log', { message: 'x' })]);
  action('premio', [node('community.channel_reward')]);
}, 40_000);
const shut = async () => {
  if (!closed) await srv.close();
  closed = true;
};
afterAll(async () => {
  await shut();
  cleanup(dir);
  tw.wss.close();
  tw.http.closeAllConnections();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
beforeEach(() => {
  Object.assign(tw, { log: [], broken: null, onRead: null });
  if (!closed) (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
});

describe('permessi', () => {
  it('ogni rotta ha il permesso previsto; nessuna rilascia più elementi insieme', () => {
    const reg = registeredRoutes(srv.sf.app).filter((r) => r.url.startsWith(REC) && r.method !== 'HEAD').map((r) => `${r.method} ${r.url.slice(REC.length)} ${capabilityFor(r.method, r.url)}`);
    expect(reg.sort()).toEqual(
      [
        ...[['links', 'community:read'], ['redemptions', 'community:read'], ['runs', 'automation:read'], ['deliveries', 'events:read']].flatMap(([p, read]) => [`GET /${p} ${read}`, `GET /${p}/:id ${read}`, `POST /${p}/:id/release community:adjust`]),
        'GET /restores community:read',
        'GET /runs/restricted automation:read',
        'POST /runs/restricted/:id/release community:adjust',
        ...['inspect', 'recover', 'reconcile', 'close-intent'].map((x) => `POST /redemptions/${x} community:adjust`),
      ].sort(),
    );
  });

  it('senza sessione 401, moderatore 403, senza CSRF o da un’altra origine 403: nulla cambia e nulla si legge da Twitch', async () => {
    const l = link({ held: true });
    const [r, d] = [run('innocua'), 'ev-x:automation.engine'];
    const posts: [string, unknown][] = [
      [`links/${held('link', 'altro')}/release`, WHY],
      [`redemptions/${held('redemption', 'twitch:1001:x')}/release`, WHY],
      [`runs/${held('run', r)}/release`, WHY],
      [`deliveries/${held('delivery', d)}/release`, WHY],
      [`runs/restricted/${r}/release`, { restoreId: R1, ...WHY }],
      ['redemptions/inspect', { linkId: l.id, redemptionId: 'x' }],
      ['redemptions/recover', { linkId: l.id, redemptionId: 'x', acknowledge: [], ...WHY }],
      ['redemptions/reconcile', { broadcasterId: '1001', redemptionId: 'x' }],
      ['redemptions/close-intent', { broadcasterId: '1001', redemptionId: 'x', ...WHY }],
    ];
    const before = snap();
    for (const [p, b] of posts) {
      expect((await api(null, 'POST', `${REC}/${p}`, b)).status, p).toBe(401);
      expect((await api(mod, 'POST', `${REC}/${p}`, b)).status, p).toBe(403);
      expect((await api({ ...adm, csrf: 'falso' }, 'POST', `${REC}/${p}`, b)).status, p).toBe(403);
      expect((await api(adm, 'POST', `${REC}/${p}`, b, { origin: 'https://altrove.example' })).status, p).toBe(403);
    }
    for (const p of ['restores', 'links', 'redemptions', 'runs', 'deliveries', 'runs/restricted']) {
      expect((await api(null, 'GET', `${REC}/${p}`)).status, p).toBe(401);
      expect((await api(mod, 'GET', `${REC}/${p}`)).status, p).toBe(200);
    }
    expect(snap()).toBe(before);
    expect(tw.log).toEqual([]);
  });

  it('corpo incompleto, con altro o senza una vera motivazione: 400, nulla cambia', async () => {
    const id = held('link', 'corpo');
    const before = snap();
    for (const b of [{}, { reason: '' }, { reason: '  a ' }, { reason: 1 }, { reason: 'x'.repeat(501) }, { reason: 'due\nrighe' }, { ...WHY, all: true }, []]) expect((await release('links', id, adm, b)).status, JSON.stringify(b)).toBe(400);
    expect(snap()).toBe(before);
  });
});

describe('consultazione', () => {
  it('elenco a pagine, filtri e riepilogo per ripristino', async () => {
    const ids = [1, 2, 3].map((i) => held('link', `pagina${i}`, { restore: R2 }));
    db().run("UPDATE restore_holds SET released_at = 'x', released_by = 'y' WHERE id = ?", [ids[0]!]);
    const q = async (s: string) => (await api<RestoreHoldsPage>(mod, 'GET', `${REC}/links?restoreId=${R2}&${s}`)).body;
    const first = await q('state=all&limit=2');
    expect(first.holds.map((h) => h.id)).toEqual([ids[2], ids[1]]);
    expect((await q(`state=all&limit=2&before=${first.nextBefore}`))).toMatchObject({ holds: [{ id: ids[0], releasedBy: 'y' }], nextBefore: null });
    expect((await q('')).holds.map((h) => h.id)).toEqual([ids[2], ids[1]]);
    expect((await q('state=released')).holds.map((h) => h.id)).toEqual([ids[0]]);
    expect((await api(mod, 'GET', `${REC}/links?before=inesistente`)).status).toBe(400);
    const { restores } = (await api<{ restores: { restoreId: string; active: number; released: number }[] }>(mod, 'GET', `${REC}/restores`)).body;
    expect(restores.find((r) => r.restoreId === R2)).toMatchObject({ active: 2, released: 1, protocol: 5 });
  });

  it('dettaglio: motivo spiegato, stato attuale, altre sospensioni; mai gli argomenti', async () => {
    const r = run('innocua', { args: { privato: 'SEGRETO-SINTETICO' } });
    const id = held('run', r, { previous: { status: 'running' } });
    const other = held('run', r, { restore: R2, reason: 'run_derived' });
    const res = await api<RestoreHoldDetail>(mod, 'GET', `${REC}/runs/${id}`);
    expect(res.body).toMatchObject({ hold: { id, ref: r, previous: { status: 'running' } }, restore: { restoreId: R1 }, current: { status: 'interrupted', actionId: 'innocua' }, otherActive: [{ id: other }], restriction: { mark: 'none', blockedBy: r } });
    expect(res.body.hold.explanation.length).toBeGreaterThan(20);
    expect(JSON.stringify(res.body)).not.toContain('SEGRETO');
    // Il tipo fa parte dell'indirizzo: il permesso di lettura di un tipo non apre gli altri.
    expect((await api(mod, 'GET', `${REC}/links/${id}`)).status).toBe(404);
    expect((await release('links', id)).status).toBe(404);
  });

  it('elemento non più presente: la sospensione si consulta e si rilascia lo stesso', async () => {
    for (const [path, kind, ref] of [['links', 'link', 'sparito'], ['redemptions', 'redemption', 'twitch:1001:sparito'], ['runs', 'run', 'sparita'], ['deliveries', 'delivery', 'sparito:automation.engine']] as const) {
      const id = held(kind, ref);
      expect((await api<RestoreHoldDetail>(adm, 'GET', `${REC}/${path}/${id}`)).body.current, kind).toBeNull();
      expect((await release(path, id)).status, kind).toBe(200);
    }
  });
});

describe('rilascio', () => {
  it('collegamento: resta spento; motivazione e autore nell’audit; quelle di un altro ripristino restano attive', async () => {
    const l = link({ history: false });
    const [a, b] = [held('link', l.id), held('link', l.id, { restore: R2 })];
    const rest = snap(TABLES.filter((t) => t !== 'restore_holds'));
    const r = await release('links', a);
    expect(r.body).toMatchObject({ hold: { id: a, releasedBy: 'rec-adm' }, otherActive: [{ id: b, restoreId: R2 }], started: false });
    expect(holdRow(b).released_at).toBeNull();
    expect(snap(TABLES.filter((t) => t !== 'restore_holds'))).toBe(rest);
    expect(links().link(l.id)!.enabled).toBe(false);
    expect(audits('restore.hold_released', l.id)).toEqual([{ by: userId('rec-adm'), holdId: a, restoreId: R1, kind: 'link', heldFor: 'link_active', reason: WHY.reason, stillActive: 1 }]);
    expect(await release('links', a).then((x) => [x.status, code(x)])).toEqual([409, 'already_released']);
    expect(tw.log).toEqual([]);
  });

  it('due richieste insieme: un solo rilascio e un solo audit', async () => {
    const id = held('redemption', 'twitch:1001:insieme');
    expect((await Promise.all([release('redemptions', id), release('redemptions', id, owner)])).map((r) => r.status).sort()).toEqual([200, 409]);
    expect(audits('restore.hold_released', 'twitch:1001:insieme')).toHaveLength(1);
    // Anche senza il controllo della rotta: data e autore del primo rilascio non si sovrascrivono.
    expect(releaseHold(db(), id, 'altro', new Date().toISOString())).toBe(false);
  });

  it('audit non scrivibile: il rilascio non avviene, e la riga dell’esecuzione resta com’era', async () => {
    const r = run('innocua');
    const id = held('run', r);
    const before = snap();
    db().exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_log WHEN NEW.action = 'restore.hold_released' BEGIN SELECT RAISE(ABORT, 'prova'); END");
    try {
      expect((await release('runs', id)).status).toBe(500);
    } finally {
      db().exec('DROP TRIGGER no_audit');
    }
    expect(snap()).toBe(before);
    expect((await release('runs', id)).status).toBe(200);
  });

  it('esecuzione: non riparte; ripetibile su richiesta, con il contrassegno; gli effetti sul riscatto restano vietati', async () => {
    for (const [a, want] of [['innocua', 'done'], ['premio', 'interrupted']] as const) {
      const r = run(a);
      const id = held('run', r);
      expect(code(await requeue(r))).toBe('restore_hold');
      const total = n('SELECT COUNT(*) FROM automation_runs');
      expect((await release('runs', id)).body.restriction).toEqual({ mark: 'valid', pendingRestoreIds: [], blockedBy: null });
      expect([n('SELECT COUNT(*) FROM automation_runs'), one('SELECT status FROM automation_runs WHERE id = ?', [r]).status]).toEqual([total, 'interrupted']);
      expect(mark(r)).toEqual({ v: 1, ids: [R1] });
      expect((await requeue(r)).status).toBe(200);
      const again = await replayed(r);
      expect(again.status, a).toBe(want);
      expect(mark(String(again.id))).toEqual({ v: 1, ids: [R1] });
      // Quella fermata sul nodo vietato è di nuovo sospesa: il rilascio della prima non vale per lei.
      expect(n("SELECT COUNT(*) FROM restore_holds WHERE kind = 'run' AND ref = ? AND released_at IS NULL", [String(again.id)])).toBe(a === 'premio' ? 1 : 0);
    }
  });

  it('due ripristini: ripetibile solo dopo entrambi i rilasci', async () => {
    const r = run('innocua');
    const [a, b] = [held('run', r), held('run', r, { restore: R2 })];
    expect((await release('runs', a)).body).toMatchObject({ otherActive: [{ id: b }], restriction: { blockedBy: r } });
    expect(code(await requeue(r))).toBe('restore_hold');
    expect((await release('runs', b)).body).toMatchObject({ otherActive: [], restriction: { blockedBy: null } });
    expect(mark(r)).toEqual({ v: 1, ids: [R1, R2] });
  });

  it('una precedente ancora sospesa blocca anche le derivate rilasciate', async () => {
    const a = run('innocua');
    const b = run('innocua', { source: `requeue:${a}`, status: 'done' });
    const [ha, hb] = [held('run', a), held('run', b, { reason: 'run_derived' })];
    expect((await release('runs', hb)).body.restriction!.blockedBy).toBe(a);
    expect(code(await requeue(b))).toBe('restore_hold');
    await release('runs', ha);
    expect((await requeue(b)).status).toBe(200);
  });

  it('esecuzione che risulta in corso: rifiutato', async () => {
    const r = run('innocua', { status: 'running', finished: null });
    const id = held('run', r);
    expect(code(await release('runs', id))).toBe('run_not_finished');
    expect(holdRow(id).released_at).toBeNull();
    db().run("UPDATE automation_runs SET status = 'done' WHERE id = ?", [r]);
  });

  it('consegna: resta in errore; ripetuta su richiesta avvia le azioni con il contrassegno, senza consegnare il riscatto', async () => {
    const l = link();
    const w = buildWrapper(l);
    engine().store.saveAction({ ...w.action, enabled: true, subActions: [node('community.channel_reward')] });
    engine().store.saveTrigger({ ...w.trigger, id: `t-${l.actionId}`, enabled: false });
    db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [SINCE, l.id]);
    const e = publish(l, remote());
    await waitUntil(() => one('SELECT status FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [e.id, AUTOMATION_SUBSCRIBER]).status === 'done', 5000);
    db().run("UPDATE event_deliveries SET status = 'dead' WHERE event_id = ? AND subscriber = ?", [e.id, AUTOMATION_SUBSCRIBER]);
    engine().store.saveTrigger({ ...w.trigger, id: `t-${l.actionId}`, enabled: true });
    const id = held('delivery', `${e.id}:${AUTOMATION_SUBSCRIBER}`);
    const retry = () => api(adm, 'POST', '/api/v1/events/deliveries/retry', { eventId: e.id, subscriber: AUTOMATION_SUBSCRIBER });
    expect(code(await retry())).toBe('restore_hold');
    expect((await release('deliveries', id)).status).toBe(200);
    expect(one('SELECT status FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [e.id, AUTOMATION_SUBSCRIBER]).status).toBe('dead');
    expect((await retry()).status).toBe(200);
    const mine = () => one('SELECT id, status FROM automation_runs WHERE action_id = ?', [l.actionId]);
    await waitUntil(() => mine().status === 'interrupted', 5000);
    expect(mark(String(mine().id))).toEqual({ v: 1, ids: [R1] });
    expect([balance(l), links().redemption(keyOf(String(e.data.redemptionId))), patches()]).toEqual([0, null, 0]);
    engine().store.setActionEnabled(l.actionId, false);
  });
});

describe('restrizioni senza una sospensione registrata', () => {
  const free = (id: string, restoreId: string) => api<RestoreReleaseResult>(adm, 'POST', `${REC}/runs/restricted/${id}/release`, { restoreId, ...WHY });
  const listed = async () => (await api<RestrictedRunsPage>(mod, 'GET', `${REC}/runs/restricted?limit=200`)).body.runs.map((r) => r.runId);

  it('si elenca e si rilascia un ripristino alla volta, lasciandone traccia', async () => {
    const r = run('innocua', { args: { __restored: { v: 1, ids: [R1, R2] } } });
    expect(await listed()).toContain(r);
    expect(code(await requeue(r))).toBe('restore_hold');
    expect((await free(r, R1)).body).toMatchObject({ hold: { reason: 'run_restriction', restoreId: R1, releasedBy: 'rec-adm' }, restriction: { pendingRestoreIds: [R2], blockedBy: r } });
    expect(code(await free(r, R1))).toBe('already_released');
    expect(code(await requeue(r))).toBe('restore_hold');
    expect((await free(r, R2)).body.restriction!.blockedBy).toBeNull();
    expect(await listed()).not.toContain(r);
    expect(audits('restore.restriction_released', r).map((a) => [a.restoreId, a.reason])).toEqual([[R1, WHY.reason], [R2, WHY.reason]]);
    expect((await requeue(r)).status).toBe(200);
  });

  it('contrassegno incompleto, malformato o di versione sconosciuta: la restrizione resta', async () => {
    for (const m of [{ v: 1, ids: [R1], incomplete: true }, { v: 2, ids: [R1] }, 'rotto', null]) {
      const r = run('innocua', { args: { __restored: m } });
      expect(await listed(), JSON.stringify(m)).toContain(r);
      expect(code(await free(r, R1)), JSON.stringify(m)).toBe('restriction_unreadable');
      // Anche rilasciando una sospensione vera e propria.
      expect((await release('runs', held('run', r))).body.restriction!.blockedBy).toBe(r);
      expect(code(await requeue(r))).toBe('restore_hold');
      expect(mark(r)).toEqual(m);
    }
  });

  it('ripristino estraneo, non registrato qui o con una sospensione attiva: rifiutato, nulla di inventato', async () => {
    const UNKNOWN = '00000000-0000-4000-8000-000000000000';
    const r = run('innocua', { args: { __restored: { v: 1, ids: [R1, UNKNOWN] } } });
    held('run', r);
    const before = snap();
    expect(code(await free(r, R2))).toBe('not_found');
    expect(code(await free(r, UNKNOWN))).toBe('restore_unknown');
    expect(code(await free(r, R1))).toBe('hold_active');
    expect(code(await free('inesistente', R1))).toBe('not_found');
    expect(snap()).toBe(before);
  });

  it('oltre la retention: la riga rilasciata resta, e un ripristino successivo la sospende di nuovo con le sue derivate', async () => {
    const old = Date.now() - 90 * 86_400_000;
    const a = run('premio', { finished: old, args: { __eventRef: { eventId: null, runId: 'x' } } });
    await release('runs', held('run', a));
    const b = run('premio', { source: `requeue:${a}`, status: 'done', args: { __restored: { v: 1, ids: [R1] }, __eventRef: { eventId: null, runId: 'x' } } });
    engine().store.pruneRuns(Date.now() - 7 * 86_400_000, AUTOMATION_SUBSCRIBER);
    expect(n('SELECT COUNT(*) FROM automation_runs WHERE id = ?', [a])).toBe(1);
    restore(R3);
    db().transaction(() => holdAutomation(db(), engine().store, (id) => srv.sf.ctx.bus.getEvent(id), R3, new Date().toISOString()));
    expect(db().all<{ ref: string }>(`SELECT ref FROM restore_holds WHERE restore_id = '${R3}' AND kind = 'run' AND released_at IS NULL`).map((h) => h.ref)).toEqual(expect.arrayContaining([b]));
    expect(code(await requeue(b))).toBe('restore_hold');
  });
});

/** Notifica autentica di un riscatto, come arriva da EventSub. */
function publish(l: Link, id: string, at = BEFORE) {
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', { id, user_id: '7', user_login: 'anna', user_name: 'Anna', user_input: '', status: 'unfulfilled', broadcaster_user_id: '1001', redeemed_at: at, reward: { id: l.rewardId, title: 'Pozione', cost: 1 } } as never, `m-${++seq}`, new Date().toISOString())!;
  return srv.sf.ctx.bus.publish({ ...ev, platform: 'twitch' }).event;
}

describe('A7: riscatto assente dal database ripristinato', () => {
  it('si consulta, si conferma ciò che non si può sapere e si consegna una volta: nessun evento, nessuna azione, nulla su Twitch', async () => {
    const l = link();
    const id = remote();
    const seen = await inspect(l, id);
    expect(seen.body).toMatchObject({ registered: null, saved: null, remote: { status: 'UNFULFILLED', user: 'twitch:anna' }, applied: { itemId: l.itemId, quantity: 2 }, result: 'recoverable', blocker: null, acknowledge: [{ code: 'duplicate_delivery_possible', message: expect.stringMatching(/CONSEGNA DUPLICATA.*una seconda volta/) }] });
    // Anche il rifiuto dice che cosa si rischia, non solo un codice.
    expect((await recover(l, id, [])).body).toMatchObject({ error: 'confirmation_required', message: expect.stringMatching(/CONSEGNA DUPLICATA.*una seconda volta/) });
    expect([ops(id), links().redemption(keyOf(id))]).toEqual([0, null]);
    expect((await recover(l, id, [])).status).toBe(409);
    expect(code(await recover(l, id, ['duplicate_delivery_possible', 'remote_fulfilled']))).toBe('confirmation_required');
    expect([ops(id), links().redemption(keyOf(id))]).toEqual([0, null]);
    const rest = snap(['events', 'event_deliveries', 'automation_runs', 'community_reward_links', 'restore_holds']);
    const r = await recover(l, id);
    expect(r.body).toMatchObject({ status: 'recovered', quantity: 2, itemId: l.itemId, remoteStatus: 'UNFULFILLED' });
    expect(links().redemption(keyOf(id))).toMatchObject({ localStatus: 'delivered', opId: r.body.operationId, remotePending: null, remoteStatus: 'unfulfilled', user: 'twitch:anna', redeemedAt: Date.parse(BEFORE) });
    expect(snap(['events', 'event_deliveries', 'automation_runs', 'community_reward_links', 'restore_holds'])).toBe(rest);
    expect(audits('community.channel_reward_recovered', redemptionRef(keyOf(id)))).toEqual([expect.objectContaining({ by: userId('rec-adm'), wasRegistered: false, acknowledged: ['duplicate_delivery_possible'], reason: WHY.reason })]);
    // Ripetuto: stessa consegna.
    expect((await recover(l, id, [])).body).toMatchObject({ status: 'already_delivered', operationId: r.body.operationId });
    expect([balance(l), ops(id), patches()]).toEqual([2, 1, 0]);
  });

  it('due richieste insieme: una sola consegna', async () => {
    const l = link();
    const id = remote();
    const all = await Promise.all([recover(l, id), recover(l, id), recover(l, id, undefined, owner)]);
    expect(all.map((r) => r.status === 200 && r.body.status).sort()).toEqual(['already_delivered', 'already_delivered', 'recovered']);
    expect([balance(l), ops(id)]).toEqual([2, 1]);
  });

  it('se la notifica originale arriva dopo, il percorso ordinario riconosce la consegna', async () => {
    const l = link();
    const id = remote();
    expect((await recover(l, id)).status).toBe(200);
    const w = buildWrapper(l);
    engine().store.saveAction({ ...w.action, enabled: true, subActions: [node('community.channel_reward')] });
    engine().store.saveTrigger({ ...w.trigger, id: `t-${l.actionId}`, enabled: true });
    db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [SINCE, l.id]);
    publish(l, id);
    await waitUntil(() => one('SELECT status FROM automation_runs WHERE action_id = ?', [l.actionId]).status === 'done', 5000);
    expect([balance(l), ops(id), patches()]).toEqual([2, 1, 0]);
    engine().store.setActionEnabled(l.actionId, false);
  });

  it('rifiuti: nessuna riga, nessun oggetto', async () => {
    const enabled = (l: Link) => (db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [Date.parse('2026-06-15T00:00:00Z'), l.id]), l);
    const withOp = () => {
      const l = link();
      const id = remote();
      registered(l, id);
      // Resta l'operazione, manca la riga: la consegna è provata dall'inventario.
      links().settle(keyOf(id), { status: 'delivered', opId: grant(l, id) }, Date.now());
      db().run('DELETE FROM community_reward_redemptions WHERE redemption_id = ?', [id]);
      return [l, id] as const;
    };
    const cases: [string, readonly [Link, string]][] = [
      ['link_never_active', [link({ history: false }), remote()]],
      ['before_activation', [link(), remote({ at: '2025-12-31T23:59:59.000Z' })]],
      ['not_historical', [enabled(link()), remote({ at: '2026-06-20T00:00:00.000Z' })]],
      ['remote_canceled', [link(), remote({ status: 'CANCELED' })]],
      ['restore_hold', [link({ held: true }), remote()]],
      ['operation_unexpected', withOp()],
      ['inventory_not_found', [link({ itemId: 'inesistente' }), remote()]],
    ];
    const UNCHANGED = ['community_reward_redemptions', 'community_inventory', 'community_inventory_ops', 'automation_runs', 'events'];
    const before = snap(UNCHANGED);
    for (const [want, [l, id]] of cases) {
      expect(code(await recover(l, id)), want).toBe(want);
      if (!want.startsWith('inventory')) expect((await inspect(l, id)).body.blocker?.code, want).toBe(want);
    }
    const id = remote();
    const h = held('redemption', redemptionRef(keyOf(id)));
    expect(code(await recover(link(), id))).toBe('restore_hold');
    db().run('DELETE FROM restore_holds WHERE id = ?', [h]);
    expect((await recover(cases[0]![1][0], 'non valido!')).status).toBe(400);
    expect((await api(adm, 'POST', `${REC}/redemptions/recover`, { linkId: 'inesistente', redemptionId: 'x', acknowledge: [], ...WHY })).status).toBe(404);
    expect(snap(UNCHANGED)).toBe(before);
    for (const [want, [l]] of cases) expect(balance(l), want).toBe(want === 'operation_unexpected' ? 2 : 0);
  });

  it('riscatto storico di un collegamento poi riattivato: si recupera; Twitch già completato va confermato', async () => {
    const l = link();
    db().run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [Date.parse('2026-06-15T00:00:00Z'), l.id]);
    const id = remote({ status: 'FULFILLED' });
    expect((await inspect(l, id)).body.acknowledge.map((x) => x.code)).toEqual(['duplicate_delivery_possible', 'remote_fulfilled']);
    expect(code(await recover(l, id))).toBe('confirmation_required');
    expect((await recover(l, id, ['remote_fulfilled', 'duplicate_delivery_possible'])).body).toMatchObject({ status: 'recovered', remoteStatus: 'FULFILLED' });
    expect(links().redemption(keyOf(id))).toMatchObject({ remoteStatus: 'fulfilled', remotePending: null });
  });

  it('Twitch non leggibile, riscatto inesistente o integrazione scollegata: nulla si recupera', async () => {
    const l = link();
    const id = remote();
    tw.broken = 500;
    expect((await inspect(l, id)).body).toMatchObject({ remote: { status: 'unread' }, result: 'blocked', blocker: { code: 'remote_unread' } });
    expect(code(await recover(l, id))).toBe('remote_unread');
    tw.broken = null;
    expect(code(await recover(l, 'mai-esistito'))).toBe('remote_unread');
    const connector = srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
    const original = connector.redemptions.bind(connector);
    connector.redemptions = () => { throw new Error('scollegata'); };
    expect(code(await recover(l, id))).toBe('remote_unread');
    connector.redemptions = original;
    expect([ops(id), links().redemption(keyOf(id))]).toEqual([0, null]);
  });

  it('sospeso durante la lettura di Twitch: i controlli si ripetono prima di consegnare', async () => {
    const l = link();
    const id = remote();
    tw.onRead = () => held('link', l.id, { restore: R2 });
    expect(code(await recover(l, id))).toBe('restore_hold');
    expect([balance(l), links().redemption(keyOf(id))]).toEqual([0, null]);
  });
});

/** Consegna già presente nell'inventario, con la forma di quella automatica. */
function grant(l: Link, id: string): string {
  const g = new InventoryService(istore(), { now: Date.now, blocked: () => false, knownUser: () => true, ensureProfile: () => {} }).grant(automationContext({ actionId: SOURCE_ID, runId: 'prima', actingUser: 'twitch:anna' }), { idemKey: redemptionIdemKey(keyOf(id)), user: 'twitch:anna', displayName: 'Anna', item: l.itemId!, quantity: 2, expiresInSec: null, reason: 'Riscatto Channel Points', ref: redemptionRef(keyOf(id)) });
  if (!g.ok) throw new Error(g.error);
  return g.result.opId;
}

describe('riscatti già nel registro', () => {
  it('rimasto a metà: prima il rilascio, poi la consegna con la configurazione fissata allora', async () => {
    const l = link();
    const id = remote();
    const ref = redemptionRef(registered(l, id));
    db().run('UPDATE community_reward_links SET quantity = 9 WHERE id = ?', [l.id]);
    const h = held('redemption', ref);
    expect(code(await recover(l, id))).toBe('restore_hold');
    expect((await release('redemptions', h)).status).toBe(200);
    expect(links().redemption(keyOf(id))!.localStatus).toBe('received');
    expect((await recover(l, id)).body).toMatchObject({ status: 'recovered', quantity: 2 });
    expect([balance(l), ops(id)]).toEqual([2, 1]);
  });

  it('consegna già avvenuta ma riga ferma: si riconosce, nessun secondo oggetto', async () => {
    const l = link();
    const id = remote();
    registered(l, id);
    const op = grant(l, id);
    expect((await inspect(l, id)).body.result).toBe('already_delivered');
    expect((await recover(l, id, [])).body).toMatchObject({ status: 'already_delivered', operationId: op });
    expect(links().redemption(keyOf(id))).toMatchObject({ localStatus: 'delivered', opId: op });
    expect([balance(l), ops(id)]).toEqual([2, 1]);
  });

  it('rifiutato: si recupera confermandolo; mai con un annullamento in attesa o già avvenuto', async () => {
    const make = (intent = false) => {
      const l = link();
      const id = remote();
      links().settle(registered(l, id, Date.now()), { status: 'rejected', errorCode: 'blocked' }, Date.now(), intent);
      return [l, id] as const;
    };
    const [l, id] = make();
    expect((await inspect(l, id)).body.acknowledge.map((x) => x.code)).toEqual(['previously_rejected']);
    expect((await recover(l, id, ['previously_rejected'])).body.status).toBe('recovered');
    expect(links().redemption(keyOf(id))).toMatchObject({ localStatus: 'delivered', errorCode: null, remotePending: null });
    const [l2, id2] = make(true);
    expect(code(await recover(l2, id2, ['previously_rejected']))).toBe('remote_intent_open');
    links().closeIntent(keyOf(id2), 'CANCELED', Date.now());
    links().observeRemote(keyOf(id2), 'canceled', Date.now());
    expect(code(await recover(l2, id2, ['previously_rejected']))).toBe('remote_canceled');
    expect(balance(l2)).toBe(0);
  });

  it('spettatore diverso da quello registrato, o altro collegamento: rifiutato', async () => {
    const l = link();
    const id = remote({ login: 'bruno' });
    registered(l, id);
    expect(code(await recover(l, id))).toBe('redemption_mismatch');
    expect(code(await recover(link(), id))).toBe('other_link');
    expect(balance(l)).toBe(0);
  });
});

describe('esiti remoti incerti', () => {
  const pending = (status: Status = 'FULFILLED') => {
    const l = link();
    const id = remote({ status });
    links().settle(registered(l, id), { status: 'delivered', opId: grant(l, id) }, Date.now(), true);
    return keyOf(id);
  };
  const post = (what: string, k: ReturnType<typeof keyOf>, more = {}) => api(adm, 'POST', `${REC}/redemptions/${what}`, { broadcasterId: k.broadcasterId, redemptionId: k.redemptionId, ...more });

  it('verifica: una sola lettura, mai un invio; sospeso: rifiutata', async () => {
    const k = pending();
    const h = held('redemption', redemptionRef(k), { reason: 'remote_pending' });
    expect(code(await post('reconcile', k))).toBe('restore_hold');
    expect(code(await post('close-intent', k, WHY))).toBe('restore_hold');
    expect(tw.log).toEqual([]);
    await release('redemptions', h);
    expect(tw.log).toEqual([]);
    expect(links().redemption(k)!.remotePending).toBe('FULFILLED');
    expect((await post('reconcile', k)).body).toMatchObject({ intent: 'closed', persisted: true });
    expect(links().redemption(k)).toMatchObject({ remotePending: null, remoteStatus: 'fulfilled', localStatus: 'delivered' });
    expect([tw.log.filter((x) => x === `GET ${REDEMPTIONS}`).length, patches()]).toEqual([1, 0]);
    expect(code(await post('reconcile', k))).toBe('no_intent');
  });

  it('rinuncia: l’intenzione si chiude senza inviare nulla né dichiarare un esito', async () => {
    const k = pending('UNFULFILLED');
    expect((await post('close-intent', k, WHY)).body).toEqual({ intent: 'closed' });
    expect(links().redemption(k)).toMatchObject({ remotePending: null, remoteStatus: 'unknown', localStatus: 'delivered', errorCode: 'remote_abandoned' });
    expect(audits('community.channel_reward_intent_closed', redemptionRef(k))).toMatchObject([{ wanted: 'FULFILLED', reason: WHY.reason }]);
    expect(tw.log).toEqual([]);
    expect(code(await post('close-intent', k, WHY))).toBe('no_intent');
  });
});

describe('arresti reali (SIGKILL) durante rilascio e recupero', () => {
  let l: Link;
  let redemption: string;
  let runId: string;
  let holdId: string;
  const SOURCE = `
    import { writeSync } from 'node:fs';
    process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
    const [, , dir, json] = process.argv;
    const { match, commit, path, body, password } = JSON.parse(json);
    const { Database } = await import(${JSON.stringify(new URL('../src/core/db/database.ts', import.meta.url).href)});
    const { startServer, login, call } = await import(${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)});
    const s = await startServer({ dataDir: dir });
    const session = await login(s.base, 'rec-adm', password);
    const die = () => { writeSync(1, '#confine\\n'); process.kill(process.pid, 'SIGKILL'); for (;;); };
    const db = Database.prototype;
    const { run, transaction } = db;
    let mine = false;
    db.run = function (sql, p) { const r = run.call(this, sql, p); if (new RegExp(match).test(sql + ' ' + JSON.stringify(p ?? ''))) { if (commit) mine = true; else die(); } return r; };
    db.transaction = function (fn) { const r = transaction.call(this, fn); if (mine && this.health.depth === 0) die(); return r; };
    const r = await call(s.base, session, 'POST', path, body);
    writeSync(1, '#risposta ' + r.status + ' ' + JSON.stringify(r.body) + '\\n');
    await s.close();
    process.exit(0);
  `;
  beforeAll(async () => {
    l = link();
    redemption = remote();
    runId = run('innocua');
    holdId = held('run', runId);
    await shut();
    writeFileSync(join(dir, 'child.mts'), SOURCE);
  }, 20_000);

  /** Il processo muore sulla scrittura indicata; il database si legge da un'altra connessione, come dopo un riavvio. */
  async function kill<T>(o: { match: string; commit?: boolean; path: string; body: unknown }, look: (d: Database) => T): Promise<T> {
    const copy = join(dir, `k${++seq}`);
    cpSync(join(dir, 'data'), copy, { recursive: true });
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(dir, 'child.mts'), copy, JSON.stringify({ ...o, password: PW.admin })], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: process.env });
    let out = '';
    for (const x of [c.stdout!, c.stderr!]) x.on('data', (y) => (out += String(y)));
    const late = setTimeout(() => c.kill('SIGKILL'), 20_000);
    const signal = await new Promise((r) => c.on('close', (_c, s) => r(s)));
    clearTimeout(late);
    expect(out).toContain('#confine');
    expect(signal).toBe('SIGKILL');
    const d = new Database(join(copy, 'streamforge.db'));
    try {
      expect(d.get('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' });
      return look(d);
    } finally {
      d.close();
    }
  }
  const count = (d: Database, q: string, p: string[] = []) => Number(Object.values(d.get<Record<string, unknown>>(q, p)!)[0]);

  const recovered = (d: Database) => [
    count(d, 'SELECT COUNT(*) FROM community_reward_redemptions WHERE redemption_id = ?', [redemption]),
    count(d, 'SELECT COUNT(*) FROM community_inventory_ops WHERE idem_key = ?', [redemptionIdemKey(keyOf(redemption))]),
    count(d, 'SELECT COALESCE(SUM(quantity), 0) FROM community_inventory WHERE item_id = ?', [l.itemId!]),
    count(d, "SELECT COUNT(*) FROM audit_log WHERE action = 'community.channel_reward_recovered' AND target = ?", [redemptionRef(keyOf(redemption))]),
  ];
  for (const [name, match, commit, want] of [
    ['riscatto acquisito', '^\\s*INSERT INTO community_reward_redemptions', false, [0, 0, 0, 0]],
    ['oggetto consegnato', 'INTO community_inventory_ops', false, [0, 0, 0, 0]],
    ['prima del commit', 'community\\.channel_reward_recovered', false, [0, 0, 0, 0]],
    ['dopo il commit', 'community\\.channel_reward_recovered', true, [1, 1, 2, 1]],
  ] as const) {
    it.concurrent(`recupero — ${name}: tutto o niente`, async () => {
      const body = { linkId: l.id, redemptionId: redemption, acknowledge: ['duplicate_delivery_possible'], ...WHY };
      expect(await kill({ match, commit, path: `${REC}/redemptions/recover`, body }, recovered)).toEqual(want);
    });
  }

  const freed = (d: Database) => [
    count(d, 'SELECT COUNT(*) FROM restore_holds WHERE id = ? AND released_at IS NOT NULL', [holdId]),
    count(d, "SELECT COUNT(*) FROM automation_runs WHERE id = ? AND args LIKE '%__restored%'", [runId]),
    count(d, "SELECT COUNT(*) FROM audit_log WHERE action = 'restore.hold_released' AND target = ?", [runId]),
    count(d, 'SELECT COUNT(*) FROM automation_runs WHERE source = ?', [`requeue:${runId}`]),
  ];
  for (const [name, match, commit, want] of [
    ['contrassegno scritto', '^UPDATE automation_runs SET args = json_set[^]*__restored', false, [0, 0, 0, 0]],
    ['sospensione rilasciata', '^UPDATE restore_holds SET released_at', false, [0, 0, 0, 0]],
    ['prima del commit', 'restore\\.hold_released', false, [0, 0, 0, 0]],
    ['dopo il commit', 'restore\\.hold_released', true, [1, 1, 1, 0]],
  ] as const) {
    it.concurrent(`rilascio — ${name}: tutto o niente, e nulla parte`, async () => {
      expect(await kill({ match, commit, path: `${REC}/runs/${holdId}/release`, body: WHY }, freed)).toEqual(want);
    });
  }
});
