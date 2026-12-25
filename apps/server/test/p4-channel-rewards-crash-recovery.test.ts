import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { ActionDef, SubActionNode } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { mapNotification } from '../src/integrations/twitch/connector.ts';
import { AutomationStore } from '../src/modules/automation/store.ts';
import { redemptionIdemKey } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardsStore, type NewLink } from '../src/modules/community/channel-rewards-store.ts';
import { buildWrapper } from '../src/modules/community/channel-rewards.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { call, cleanup, login, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.2e — arresti improvvisi e recupero del percorso Channel Points. StreamForge intero (Event Bus, motore Automation, Community,
// inventario, controllo D-86, connettore Twitch, SQLite in WAL) gira in un processo figlio che muore davvero con SIGKILL; un altro processo
// riapre lo stesso database. Twitch è SIMULATO e vive nel processo di prova: stato e conteggi sopravvivono all'arresto.
//
// Tra l'arresto e la riapertura il database originale non viene aperto da nessuno: si esamina una copia dei suoi file, quindi è il nuovo
// processo StreamForge a recuperare il WAL. Il codice di produzione non cambia: nel figlio alcuni metodi sono avvolti solo per fermarsi in un
// punto preciso, e chi si ferma lo scrive prima di morire. Collegamenti e wrapper si accendono solo nel database di prova.
// SIGKILL non è un'interruzione dell'alimentazione, e nulla di questo dimostra il comportamento di Twitch vero.

type Status = 'UNFULFILLED' | 'FULFILLED' | 'CANCELED';
type Hook = (q: { query: Record<string, string>; body: string }, res: ServerResponse) => unknown;
const REWARDS = '/helix/channel_points/custom_rewards';
const REDEMPTIONS = `${REWARDS}/redemptions`;

// --- Twitch simulato, indipendente da StreamForge ---------------------------------------------------------------------------------------
const tw = {
  http: null as unknown as Server, wss: null as unknown as WebSocketServer, port: 0, n: 0, account: '1001',
  tokens: new Map<string, string>(), refresh: new Map<string, string>(), status: new Map<string, Status>(),
  log: [] as { method: string; path: string; query: Record<string, string>; body: string }[],
  hooks: {} as Partial<Record<'validate' | 'token' | 'rewards' | 'read' | 'patch', Hook>>,
  rewards: [] as string[], welcome: true, waiting: [] as (() => void)[],
};
const json = (res: ServerResponse, code: number, o: unknown) => (res.destroyed || (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(o))), true);
const refuse = (res: ServerResponse, status: number) => json(res, status, { status, message: 'motivo di Twitch' });
const issue = (account: string) => {
  const k = ++tw.n;
  tw.tokens.set(`tok-${k}`, account);
  tw.refresh.set(`ref-${k}`, account);
  return { access_token: `tok-${k}`, refresh_token: `ref-${k}`, scope: ['channel:manage:redemptions'] };
};
const remote = (id: string) => tw.status.get(id) ?? 'UNFULFILLED';
async function handle(raw: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of raw) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks).toString();
  const url = new URL(raw.url!, 'http://x');
  const q = { method: raw.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), body };
  tw.log.push(q);
  const owner = tw.tokens.get((raw.headers.authorization ?? '').replace(/^\w+ /, ''));
  if (url.pathname === '/oauth2/device') return json(res, 200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800 });
  if (url.pathname === '/oauth2/token') {
    if (await tw.hooks.token?.(q, res)) return;
    const form = new URLSearchParams(body);
    const of = form.get('grant_type') === 'refresh_token' ? tw.refresh.get(form.get('refresh_token')!) : tw.account;
    return of ? json(res, 200, issue(of)) : refuse(res, 400);
  }
  if (url.pathname === '/oauth2/revoke') return json(res, 200, {});
  if (url.pathname === '/oauth2/validate') {
    if (await tw.hooks.validate?.(q, res)) return;
    return owner ? json(res, 200, { user_id: owner, scopes: ['channel:manage:redemptions'] }) : refuse(res, 401);
  }
  if (!owner) return refuse(res, 401);
  if (url.pathname === '/helix/users') return json(res, 200, { data: [{ id: owner, login: `c${owner}`, display_name: `C${owner}` }] });
  if (url.pathname === '/helix/eventsub/subscriptions') return json(res, 202, { data: [{ id: 's' }] });
  if (url.pathname === REWARDS) {
    if (await tw.hooks.rewards?.(q, res)) return;
    return json(res, 200, { data: tw.rewards.map((id) => ({ id, broadcaster_id: '1001', title: 'x', cost: 1 })) });
  }
  if (url.pathname !== REDEMPTIONS) return refuse(res, 404);
  const { id, reward_id, broadcaster_id } = q.query as { id: string; reward_id: string; broadcaster_id: string };
  if (await tw.hooks[q.method === 'PATCH' ? 'patch' : 'read']?.(q, res)) return;
  if (q.method === 'PATCH') {
    if (remote(id) !== 'UNFULFILLED') return refuse(res, 404);
    tw.status.set(id, (JSON.parse(body) as { status: Status }).status);
  }
  return json(res, 200, { data: [{ broadcaster_id, id, reward: { id: reward_id }, status: remote(id) }] });
}
const count = (method: string, id: string) => tw.log.filter((r) => r.path === REDEMPTIONS && r.method === method && r.query.id === id).length;
const seenOn = (path: string) => tw.log.filter((r) => r.path === path).length;
/** Applica l'aggiornamento senza rispondere mai. */
const applySilently: Hook = (q) => (tw.status.set(q.query.id!, (JSON.parse(q.body) as { status: Status }).status), true);
/** Ferma per sempre la richiesta numero `nth`: chi l'ha fatta morirà aspettando. Le richieste precedenti passano a `before`. */
function hold(on: keyof typeof tw.hooks, nth = 1, before?: Hook) {
  let seen = 0;
  tw.hooks[on] = (q, res) => (++seen >= nth ? true : before?.(q, res));
  return () => waitUntil(() => seen >= nth, 8000);
}

// --- StreamForge in un processo figlio --------------------------------------------------------------------------------------------------
/** Dove il figlio si uccide da solo. `sql` con `commit`: prima o dopo il COMMIT della transazione esterna che contiene quell'istruzione. */
interface Point { at: 'before' | 'after' | 'before commit' | 'after commit' | 'node' | 'finish'; sql?: string; param?: string; spill?: boolean }
type Rows = Record<string, unknown>[];
interface Child { base: string; exit: Promise<string | number | null>; kill(): Promise<void>; died(): Promise<void>; ask<T = unknown>(op: string, ...a: unknown[]): Promise<T>; close(): Promise<void>; out(): string }
const children = new Set<ChildProcess>();
let script = '';
let template = '';

const SOURCE = () => `
  import { writeSync } from 'node:fs';
  import { startServer, waitUntil } from ${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)};
  import { Database } from ${JSON.stringify(new URL('../src/core/db/database.ts', import.meta.url).href)};
  import { InventoryStore } from ${JSON.stringify(new URL('../src/modules/community/inventory-store.ts', import.meta.url).href)};
  // Se il processo di prova sparisce, il figlio non resta orfano.
  process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
  const p = JSON.parse(process.argv[3]);
  const die = (extra = '') => { writeSync(1, '#confine ' + p.at + extra + '\\n'); process.kill(process.pid, 'SIGKILL'); for (;;); };
  if (p?.sql) {
    const re = new RegExp(p.sql);
    const { run, transaction } = Database.prototype;
    let hit = false;
    Database.prototype.run = function (sql, params) {
      const m = re.test(sql) && (!p.param || JSON.stringify(params ?? '').includes(p.param));
      if (m && p.at === 'before') die();
      const r = run.call(this, sql, params);
      if (m && p.at === 'after') die(' transazione=' + this.health.depth + ' wal=' + this.sizes().walMb);
      if (m) hit = true;
      return r;
    };
    Database.prototype.transaction = function (fn) {
      const outer = this.health.depth === 0;
      if (outer) hit = false;
      const r = transaction.call(this, () => { const x = fn(); if (outer && hit && p.at === 'before commit') die(); return x; });
      if (outer && hit && p.at === 'after commit') die();
      return r;
    };
  }
  const srv = await startServer({ dataDir: process.argv[2] });
  const { ctx, modules } = srv.sf;
  const engine = modules.automation.engine;
  if (p?.at === 'node') engine.handlers.set('community.channel_reward', () => die());
  if (p?.at === 'finish') engine.store.finishRun = () => die();
  // Pochissima memoria per le pagine: SQLite scrive nel WAL anche ciò che non è ancora confermato.
  if (p?.spill) ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA cache_size = 1; PRAGMA cache_spill = 1');
  const twitch = () => ctx.integrations.get('twitch');
  const ops = {
    all: (sql, params) => ctx.db.all(sql, params ?? []),
    run: (sql, params) => ctx.db.run(sql, params ?? []).changes,
    crowd: (user, itemId) => {
      const old = Date.now() - 1_000_000_000;
      ctx.db.transaction(() => new InventoryStore(ctx.db).record({ id: 'folla', idemKey: 'folla', fingerprint: '0'.repeat(64), kind: 'grant', ref: null, actor: null, reason: '', result: {}, createdAt: old }, Array.from({ length: 20001 }, (_, i) => ({ user, itemId, itemName: 'x', expiresAt: old + 1 + i, delta: 1 }))));
    },
    publish: (e) => ctx.bus.publish(e).event.id,
    requeue: (id) => engine.requeue(id),
    status: () => ctx.integrations.status('twitch'),
    denials: () => srv.logs.text.split('\\n').filter((x) => x.includes('nessuna modifica su Twitch')).map((x) => JSON.parse(x).reason),
    // Il limite locale di richieste al minuto non è oggetto di queste prove.
    unlimit: () => ctx.outbound.windows.clear(),
    connect: async () => {
      await twitch().startDeviceFlow();
      const r = await twitch().pollDeviceFlow();
      await ctx.integrations.restart('twitch');
      await waitUntil(() => ctx.integrations.status('twitch') === 'connected', 8000);
      return r.status;
    },
    close: async () => { await srv.close(); },
  };
  process.on('message', async ({ id, op, a }) => {
    let m;
    try { m = { id, ok: await ops[op](...a) }; } catch (e) { m = { id, error: String(e?.stack ?? e) }; }
    process.send(m, () => { if (op === 'close') process.exit(0); });
  });
  process.send({ base: srv.base });
`;

async function start(dir: string, point: Point | null = null): Promise<Child> {
  const c = spawn(process.execPath, [script, dir, JSON.stringify(point)], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, SF_TEST_TWITCH_ID_URL: `http://127.0.0.1:${tw.port}`, SF_TEST_TWITCH_API_URL: `http://127.0.0.1:${tw.port}/helix`, SF_TEST_TWITCH_EVENTSUB_URL: `ws://127.0.0.1:${tw.port}/ws` },
  });
  children.add(c);
  let out = '';
  for (const s of [c.stdout!, c.stderr!]) s.on('data', (b) => (out += String(b)));
  // `close` e non `exit`: a quel punto il processo è finito e tutto ciò che ha scritto è arrivato.
  const exit = new Promise<string | number | null>((r) => c.on('close', (code, sig) => (children.delete(c), r(sig ?? code))));
  const waiting = new Map<number, { ok(v: unknown): void; no(e: Error): void }>();
  let base = '';
  let n = 0;
  c.on('message', (m: { base?: string; id: number; ok?: unknown; error?: string }) => {
    if (m.base) return void (base = m.base);
    const w = waiting.get(m.id);
    if (!waiting.delete(m.id) || !w) return;
    if (m.error) w.no(new Error(m.error));
    else w.ok(m.ok);
  });
  void exit.then((x) => waiting.forEach((w) => w.no(new Error(`Processo finito (${x}) prima di rispondere\n${out.slice(-1500)}`))));
  const ended = exit.then((x) => { throw new Error(`Processo finito (${x}) prima dell'avvio\n${out.slice(-3000)}`); });
  await Promise.race([waitUntil(() => base !== '', 20_000), ended]);
  ended.catch(() => undefined);
  return {
    base, exit, out: () => out,
    ask: <T,>(op: string, ...a: unknown[]) => new Promise<T>((ok, no) => {
      waiting.set(++n, { ok: ok as (v: unknown) => void, no });
      c.send({ id: n, op, a }, (e) => { if (e) { waiting.delete(n); no(e); } });
    }),
    /** Ucciso da fuori, mentre aspetta Twitch. */
    kill: async () => {
      expect(c.exitCode ?? c.signalCode, out.slice(-1500)).toBeNull();
      c.kill('SIGKILL');
      expect(await exit).toBe('SIGKILL');
    },
    /** Si è ucciso da solo proprio nel punto previsto. */
    died: async () => {
      await waitUntil(() => c.exitCode !== null || c.signalCode !== null, 12_000).catch(() => { throw new Error(`Confine «${point!.at}» non raggiunto\n${out.slice(-1500)}`); });
      expect(await exit, out.slice(-1500)).toBe('SIGKILL');
      expect(out).toContain(`#confine ${point!.at}`);
    },
    close: async () => {
      await Promise.race([new Promise<void>((r) => c.send({ id: 0, op: 'close', a: [] }, () => r())), exit]);
      expect(await exit, out.slice(-1500)).toBe(0);
    },
  };
}
const online = (c: Child) => waitUntil(async () => (await c.ask('status')) === 'connected', 8000);
/** Nuovo processo sullo stesso database, collegato a Twitch. Il simulatore resta attivo: il conteggio delle richieste prosegue attraverso il riavvio. */
async function restart(dir: string): Promise<Child> {
  tw.hooks = {};
  const c = await start(dir);
  await online(c);
  return c;
}

// --- Preparazione del database, a StreamForge spento ------------------------------------------------------------------------------------
const SINCE = Date.UTC(2026, 0, 1);
let seq = 0;
type Link = ReturnType<ChannelRewardsStore['insertLink']>;
const node = (o: Partial<SubActionNode> = {}): SubActionNode => ({ id: 'channel-reward', type: 'community.channel_reward', enabled: true, params: {}, ...o });
const wait = (ms = 60_000): SubActionNode => ({ id: 'attesa', type: 'core.delay', enabled: true, params: { ms: String(ms) } });

class World {
  readonly dir = join(tempDir('sf-crash-'), 'data');
  constructor() {
    cpSync(template, this.dir, { recursive: true });
  }
  /** Scrive nel database mentre nessun processo lo usa. */
  edit<T>(fn: (db: Database) => T): T {
    const db = new Database(join(this.dir, 'streamforge.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }
  link(o: Partial<NewLink> = {}, a: Partial<ActionDef> | null = {}): Link {
    return this.edit((db) => {
      const n = ++seq;
      const itemId = new InventoryStore(db).createItem({ name: `Oggetto ${n}o`, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null }).id;
      const l = new ChannelRewardsStore(db).insertLink({ id: `cl${n}`, actionId: `cw${n}`, broadcasterId: '1001', rewardId: `cr-${n}`, rewardTitle: 'Pozione', kind: 'inventory', itemId, quantity: 1, expiresInSec: null, targetActionId: null, autoFulfill: true, autoCancel: true, createdAt: SINCE, ...o });
      db.run('UPDATE community_reward_links SET enabled = 1, active_since = ? WHERE id = ?', [SINCE, l.id]);
      if (a) {
        const w = buildWrapper(l);
        const auto = new AutomationStore(db);
        auto.saveAction({ ...w.action, enabled: true, queueId: 'parallela', subActions: [node()], ...a });
        auto.saveTrigger({ ...w.trigger, id: `t-${l.actionId}`, enabled: true });
      }
      tw.rewards.push(l.rewardId);
      return l;
    });
  }
  /** Azione dell'utente avviata dalla stessa ricompensa. */
  action(rewardId: string, subActions: SubActionNode[], o: Partial<ActionDef> = {}): string {
    const id = `ca${++seq}`;
    this.edit((db) => {
      const auto = new AutomationStore(db);
      auto.saveAction({ ...buildWrapper({ actionId: id, rewardId, rewardTitle: 'x' }).action, name: id, enabled: true, queueId: 'parallela', subActions, ...o });
      auto.saveTrigger({ id: `t-${id}`, actionId: id, type: 'event.channel_points', enabled: true, criteria: { rewardId } });
    });
    return id;
  }
}
const redemption = (l: Link, o: { id?: string; login?: string } = {}) => {
  const n = ++seq;
  const login = o.login ?? 'anna';
  const id = o.id ?? `cred-${n}`;
  const e = mapNotification('channel.channel_points_custom_reward_redemption.add', { id, user_id: '7', user_login: login, user_name: login, user_input: '', status: 'unfulfilled', broadcaster_user_id: '1001', redeemed_at: '2026-12-20T10:00:00.123Z', reward: { id: l.rewardId, title: 'Pozione', cost: 100 } }, `cmsg-${n}`, '1001')!;
  return { id, user: `twitch:${login}`, l, event: { ...e, platform: 'twitch' } };
};
type Red = ReturnType<typeof redemption>;

// --- Osservazione -----------------------------------------------------------------------------------------------------------------------
type Query = (sql: string, params?: unknown[]) => Rows | Promise<Rows>;
/** Copia i file lasciati dal processo morto e controlla la copia: l'originale resta com'è, con il suo WAL da recuperare. */
async function frozen<T>(w: World, fn: (q: Query) => Promise<T>): Promise<T> {
  const dir = join(w.dir, `../copia-${++seq}`);
  mkdirSync(dir);
  for (const f of ['streamforge.db', 'streamforge.db-wal']) if (existsSync(join(w.dir, f))) copyFileSync(join(w.dir, f), join(dir, f));
  const db = new Database(join(dir, 'streamforge.db'));
  try {
    const q: Query = (sql, p) => db.all(sql, (p ?? []) as string[]);
    await sound(q);
    expect(inventoryVerify(db)).toMatchObject({ ok: true });
    return await fn(q);
  } finally {
    db.close();
  }
}
/** Integrità di SQLite e nessuno stato impossibile, in tutto il database. */
async function sound(q: Query) {
  expect(await q('PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }]);
  expect(await q('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  expect(await q('PRAGMA foreign_key_check')).toEqual([]);
  // Consegnato ⇔ la sua operazione esiste; nessuna consegna senza riga; intenzione solo con il proprio esito.
  expect(await q(`SELECT redemption_id FROM community_reward_redemptions r WHERE
      (local_status = 'delivered') <> EXISTS (SELECT 1 FROM community_inventory_ops o WHERE o.id = r.op_id AND o.idem_key = 'cprw:twitch:' || r.broadcaster_id || ':' || r.redemption_id)
      OR (remote_pending IS NOT NULL AND remote_pending <> CASE local_status WHEN 'delivered' THEN 'FULFILLED' WHEN 'rejected' THEN 'CANCELED' ELSE '' END)`)).toEqual([]);
  expect(await q("SELECT id FROM community_inventory_ops o WHERE idem_key LIKE 'cprw:%' AND NOT EXISTS (SELECT 1 FROM community_reward_redemptions r WHERE r.op_id = o.id)")).toEqual([]);
}
interface Want { local?: 'delivered' | 'rejected' | 'received' | null; pending?: Status | null; seen?: string; error?: string | null; patches?: number; reads?: number; twitch?: Status; runs?: string[]; audit?: string[] }
const outcomeOf = (action: string) => action.replace('community.channel_reward_', '');
/** Tutto ciò che conta di un riscatto, sempre insieme: registro, inventario, intenzione, esecuzioni, audit e, dall'altra parte, Twitch. */
async function check(q: Query, r: Red, x: Want) {
  const rows = await q('SELECT * FROM community_reward_redemptions WHERE redemption_id = ?', [r.id]);
  const key = redemptionIdemKey({ platform: 'twitch', broadcasterId: '1001', redemptionId: r.id });
  const ops = await q('SELECT id, kind, ref FROM community_inventory_ops WHERE idem_key = ?', [key]);
  const moves = await q('SELECT m.user, m.item_id, m.delta FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id WHERE o.idem_key = ?', [key]);
  const total = await q('SELECT COALESCE(SUM(quantity), 0) AS n FROM community_inventory WHERE item_id = ? AND user = ? AND (expires_at = 0 OR expires_at > ?)', [r.l.itemId, r.user, Date.now()]);
  const runs = await q('SELECT status FROM automation_runs WHERE action_id = ? ORDER BY rowid', [r.l.actionId]);
  const audit = await q('SELECT action FROM audit_log WHERE target = ? ORDER BY rowid', [`twitch:1001:${r.id}`]);
  const local = x.local === undefined ? 'delivered' : x.local;
  const given = local === 'delivered';
  const row = rows[0];
  expect({
    rows: rows.length, local: row?.local_status ?? null, pending: row?.remote_pending ?? null, seen: row?.remote_status ?? 'unknown', error: row?.error_code ?? null,
    ops: ops.length, moves, balance: total[0]!.n, patches: count('PATCH', r.id), reads: count('GET', r.id), twitch: remote(r.id),
    ...(x.runs ? { runs: runs.map((y) => y.status) } : {}), ...(x.audit ? { audit: audit.map((y) => outcomeOf(String(y.action))) } : {}),
  }).toEqual({
    rows: local ? 1 : 0, local, pending: x.pending ?? null, seen: x.seen ?? 'unknown', error: x.error ?? null,
    ops: given ? 1 : 0, moves: given ? [{ user: r.user, item_id: r.l.itemId, delta: 1 }] : [], balance: given ? 1 : 0, patches: x.patches ?? 0, reads: x.reads ?? 0, twitch: x.twitch ?? 'UNFULFILLED',
    ...(x.runs ? { runs: x.runs } : {}), ...(x.audit ? { audit: x.audit } : {}),
  });
  if (!row) return;
  expect([row.platform, row.broadcaster_id, row.reward_id, row.link_id, row.user, row.op_id]).toEqual(['twitch', '1001', r.l.rewardId, r.l.id, r.user, given ? ops[0]!.id : null]);
  expect(JSON.parse(String(row.applied))).toMatchObject({ kind: 'inventory', itemId: r.l.itemId, quantity: 1, expiresInSec: null });
  if (given) expect(ops[0]).toMatchObject({ kind: 'grant', ref: `twitch:1001:${r.id}` });
}
const live = (c: Child): Query => (sql, p) => c.ask<Rows>('all', sql, p);
const runsOf = (c: Child, actionId: string) => c.ask<{ id: string; status: string; source: string; args: string }[]>('all', 'SELECT id, status, source, args FROM automation_runs WHERE action_id = ? ORDER BY rowid', [actionId]);
const idle = (c: Child) => waitUntil(async () => (await c.ask<Rows>('all', "SELECT 1 FROM automation_runs WHERE status IN ('running', 'queued') UNION ALL SELECT 1 FROM event_deliveries WHERE status IN ('pending', 'processing')")).length === 0, 9000);
/** Riesegui, come dalla Dashboard: l'unica rielaborazione esplicita. Restituisce lo stato visto dagli argomenti. */
async function again(c: Child, r: Red, actionId = r.l.actionId): Promise<string> {
  const all = await runsOf(c, actionId);
  await c.ask('unlimit');
  const id = await c.ask<string>('requeue', all[0]!.id);
  expect(id).toBeTruthy();
  await waitUntil(async () => (await runsOf(c, actionId)).find((x) => x.id === id)!.status === 'done', 9000);
  return String((JSON.parse((await runsOf(c, actionId)).find((x) => x.id === id)!.args) as Record<string, unknown>).channelRewardStatus);
}

beforeAll(async () => {
  tw.http = createServer((q, r) => void handle(q, r).catch(() => r.destroy()));
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.port = (tw.http.address() as { port: number }).port;
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => {
    ws.on('error', () => undefined);
    const hello = () => ws.send(JSON.stringify({ metadata: { message_id: `w${++tw.n}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 60 } } }));
    if (tw.welcome) hello();
    else tw.waiting.push(hello);
  });
  template = join(tempDir('sf-crash-base-'), 'data');
  script = join(template, '../figlio.mts');
  writeFileSync(script, SOURCE());
  await (await start(template)).close();
  const db = new Database(join(template, 'streamforge.db'));
  db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '') ON CONFLICT(id) DO UPDATE SET enabled = 1");
  db.close();
  const c = await start(template);
  const s = await login(c.base);
  expect((await call(c.base, s, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
  expect(await c.ask('connect')).toBe('authorized');
  await c.ask('run', "INSERT INTO automation_queues (id, name, blocking, paused) VALUES ('parallela', 'parallela', 0, 0), ('una', 'una', 1, 0)");
  await c.close();
}, 60_000);
const worlds: World[] = [];
const world = () => (worlds.push(new World()), worlds.at(-1)!);
async function sweep() {
  // Anche dopo un fallimento: prima i processi, poi i loro file.
  const alive = [...children];
  for (const c of alive) c.kill('SIGKILL');
  await waitUntil(() => children.size === 0, 5000);
  for (const w of worlds.splice(0)) cleanup(join(w.dir, '..'));
}
afterEach(async () => {
  if (!keep) await sweep();
  if (!keep) tw.rewards = [];
  Object.assign(tw, { hooks: {}, welcome: true, waiting: [], account: '1001' });
});
let keep = false;
afterAll(async () => {
  await sweep();
  cleanup(join(template, '..'));
  tw.wss.close();
  tw.http.closeAllConnections();
  tw.http.close();
});

/** Riscatto pubblicato in un figlio che si ucciderà nel punto indicato. */
async function crashAt(w: World, r: Red, point: Point) {
  const c = await start(w.dir, point);
  await online(c);
  c.ask('publish', r.event).catch(() => undefined);
  await c.died();
  return c;
}
/** Riscatto pubblicato in un figlio che viene ucciso quando Twitch riceve la richiesta attesa. */
async function crashWhen(w: World, r: Red, reached: () => Promise<void>) {
  const c = await start(w.dir);
  await online(c);
  await c.ask('publish', r.event);
  await reached();
  await c.kill();
}
const SETTLE = 'UPDATE community_reward_redemptions SET local_status';
const OBSERVE = 'UPDATE community_reward_redemptions SET remote_status';
const T = 40_000;

describe('A: prima della transazione locale', () => {
  it('riscatto salvato ma nessuna esecuzione ancora creata: la prima elaborazione avviene al riavvio, una volta sola', async () => {
    const w = world();
    const l = w.link();
    const r = redemption(l);
    await crashAt(w, r, { at: 'before', sql: 'INTO automation_runs' });
    await frozen(w, (q) => check(q, r, { local: null, runs: [], audit: [] }));
    const c = await restart(w.dir);
    await idle(c);
    // Prima elaborazione vera: consegna, intenzione e autorità sono sue. Se il connettore è già avviato l'unico aggiornamento parte, altrimenti
    // è trattenuto: l'ordine tra i due non è garantito, l'una o l'altra coppia di esiti sì.
    await check(live(c), r, count('PATCH', r.id) ? { seen: 'fulfilled', patches: 1, twitch: 'FULFILLED', runs: ['done'], audit: ['intent_created', 'remote_confirmed'] } : { pending: 'FULFILLED', error: 'remote_not_sent', runs: ['done'], audit: ['intent_created', 'remote_withheld'] });
    expect(await again(c, r)).toBe('already_delivered');
    expect(count('PATCH', r.id)).toBeLessThanOrEqual(1);
    await c.close();
  }, T);

  it('esecuzione avviata, nodo non ancora eseguito: nulla è avvenuto e nulla riparte da solo; Riesegui è la prima elaborazione', async () => {
    const w = world();
    const l = w.link();
    const r = redemption(l);
    await crashAt(w, r, { at: 'node' });
    await frozen(w, (q) => check(q, r, { local: null, runs: ['running'], audit: [] }));
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { local: null, runs: ['interrupted'], audit: [] });
    expect(await again(c, r)).toBe('delivered');
    await check(live(c), r, { seen: 'fulfilled', patches: 1, twitch: 'FULFILLED', runs: ['interrupted', 'done'] });
    await c.close();
  }, T);
});

describe('D-86 dopo il riavvio', () => {
  it('prima elaborazione dopo un arresto, con un’altra azione che può aggiornare lo stesso riscatto: consegna sì, nessun invio; la lettura resta possibile', async () => {
    const w = world();
    const r = redemption(w.link());
    const rival = w.action(r.l.rewardId, [{ id: 'm', type: 'twitch.redemption_status', enabled: true, params: { status: 'CANCELED' } }]);
    w.edit((db) => db.run('UPDATE automation_queues SET paused = 1 WHERE id = ?', ['una']));
    w.edit((db) => db.run("UPDATE automation_actions SET def = json_set(def, '$.queueId', 'una') WHERE id = ?", [rival]));
    await crashAt(w, r, { at: 'after', sql: SETTLE });
    await frozen(w, (q) => check(q, r, { local: null, audit: [] }));
    const c = await restart(w.dir);
    expect(await again(c, r)).toBe('delivered');
    const held: Want = { pending: 'FULFILLED', error: 'remote_not_sent', audit: ['intent_created', 'remote_withheld'] };
    await check(live(c), r, held);
    expect(await c.ask<Rows>('all', "SELECT json_extract(details, '$.reason') AS why FROM audit_log WHERE action = 'community.channel_reward_remote_withheld'")).toEqual([{ why: 'exclusivity_conflict' }]);
    expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { ...held, seen: 'unfulfilled', reads: 1, audit: [...held.audit!, 'remote_unfulfilled'] });
    await c.close();
  }, T);
});

describe('B: durante la transazione locale, tutto o niente', () => {
  it.each<[string, Point]>([
    ['dopo la riga del registro', { at: 'after', sql: 'INSERT INTO community_reward_redemptions' }],
    ['dopo il saldo', { at: 'after', sql: 'INSERT INTO community_inventory \\(' }],
    ['dopo l’operazione', { at: 'after', sql: 'INSERT INTO community_inventory_ops' }],
    ['dopo il movimento', { at: 'after', sql: 'INSERT INTO community_inventory_moves' }],
    ['dopo stato e intenzione', { at: 'after', sql: SETTLE }],
    ['subito prima del COMMIT', { at: 'before commit', sql: SETTLE }],
  ])('%s: nessuna traccia, poi una sola consegna', async (_n, point) => {
    const w = world();
    const l = w.link();
    const r = redemption(l);
    const dead = await crashAt(w, r, point);
    if (point.at === 'after') expect(dead.out()).toMatch(/transazione=[1-9]/);
    await frozen(w, (q) => check(q, r, { local: null, runs: ['running'], audit: [] }));
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { local: null, runs: ['interrupted'], audit: [] });
    expect(await again(c, r)).toBe('delivered');
    await check(live(c), r, { seen: 'fulfilled', patches: 1, twitch: 'FULFILLED' });
    await sound(live(c));
    await c.close();
  }, T);

  it('anche con pagine non confermate già scritte nel WAL', async () => {
    const w = world();
    const l = w.link();
    const r = redemption(l);
    const c1 = await start(w.dir, { at: 'after', sql: SETTLE, spill: true });
    await online(c1);
    c1.ask('publish', r.event).catch(() => undefined);
    await c1.died();
    // Il WAL contiene davvero la consegna mai confermata.
    const wal = readFileSync(join(w.dir, 'streamforge.db-wal'));
    expect(wal.includes(redemptionIdemKey({ platform: 'twitch', broadcasterId: '1001', redemptionId: r.id }))).toBe(true);
    await frozen(w, (q) => check(q, r, { local: null, runs: ['running'], audit: [] }));
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { local: null, runs: ['interrupted'] });
    await c.close();
  }, T);
});

describe('C–G: consegna confermata, aggiornamento non concluso', () => {
  /** Dopo l'arresto: consegna salva, intenzione aperta. Dopo il riavvio e la connessione: nulla di nuovo verso Twitch. Poi una sola lettura. */
  async function recover(w: World, r: Red, x: { patches?: number; twitch?: Status; audit?: string[] } = {}) {
    const sent = { patches: x.patches ?? 0, twitch: x.twitch ?? ('UNFULFILLED' as Status) };
    const open: Want = { ...sent, pending: 'FULFILLED' };
    const audit = x.audit ?? ['intent_created'];
    expect(statSync(join(w.dir, 'streamforge.db-wal')).size).toBeGreaterThan(0);
    await frozen(w, (q) => check(q, r, { ...open, runs: ['running'], audit }));
    const rewards = seenOn(REWARDS);
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { ...open, runs: ['interrupted'], audit });
    expect(seenOn(REWARDS)).toBe(rewards);
    // Rielaborazione esplicita del wrapper: la consegna è riconosciuta, l'autorità non esiste più, si può solo leggere.
    expect(await again(c, r)).toBe('already_delivered');
    const seen = sent.twitch === 'FULFILLED';
    await check(live(c), r, { ...sent, pending: seen ? null : 'FULFILLED', seen: sent.twitch.toLowerCase(), reads: 1, runs: ['interrupted', 'done'], audit: [...audit, seen ? 'remote_matching' : 'remote_unfulfilled'] });
    expect(seenOn(REWARDS)).toBe(rewards);
    await sound(live(c));
    await c.close();
  }
  const ready = () => {
    const w = world();
    return { w, r: redemption(w.link()) };
  };

  it('C: subito dopo il COMMIT, autorità non ancora creata', async () => {
    const { w, r } = ready();
    await crashAt(w, r, { at: 'after commit', sql: SETTLE });
    await recover(w, r, { audit: [] });
  }, T);
  it('E: verifica del token, prima della gestibilità', async () => {
    const { w, r } = ready();
    await crashWhen(w, r, hold('validate'));
    await recover(w, r);
  }, T);
  it('D: durante la verifica della gestibilità', async () => {
    const { w, r } = ready();
    await crashWhen(w, r, hold('rewards'));
    await recover(w, r);
  }, T);
  it('E: verifica del token, subito prima dell’invio', async () => {
    const { w, r } = ready();
    await crashWhen(w, r, hold('validate', 2));
    await recover(w, r);
  }, T);
  it('F: richiesta ricevuta da Twitch e non applicata', async () => {
    const { w, r } = ready();
    await crashWhen(w, r, hold('patch'));
    await recover(w, r, { patches: 1 });
  }, T);
  it('F: richiesta applicata, risposta mai arrivata', async () => {
    const { w, r } = ready();
    tw.hooks.patch = applySilently;
    await crashWhen(w, r, () => waitUntil(() => remote(r.id) === 'FULFILLED', 8000));
    await recover(w, r, { patches: 1, twitch: 'FULFILLED' });
  }, T);
  it.each<[string, Point]>([
    ['prima della registrazione', { at: 'before', sql: OBSERVE }],
    ['registrazione non confermata', { at: 'before commit', sql: OBSERVE }],
  ])('G: risposta arrivata, %s', async (_n, point) => {
    const { w, r } = ready();
    await crashAt(w, r, point);
    await recover(w, r, { patches: 1, twitch: 'FULFILLED' });
  }, T);
  it('J: dopo un 401, durante il rinnovo del token', async () => {
    const { w, r } = ready();
    tw.hooks.patch = (_q, res) => refuse(res, 401);
    await crashWhen(w, r, hold('token'));
    await recover(w, r, { patches: 1 });
  }, T);
  it('J: dopo un 401 e il rinnovo, subito prima del secondo invio', async () => {
    const { w, r } = ready();
    tw.hooks.patch = (_q, res) => refuse(res, 401);
    await crashWhen(w, r, hold('validate', 3));
    await recover(w, r, { patches: 1 });
  }, T);
});

describe('H: esito registrato', () => {
  it.each<[string, Point, string[]]>([
    ['prima dell’audit e della fine del nodo', { at: 'after commit', sql: OBSERVE }, ['intent_created']],
    ['prima della chiusura dell’esecuzione', { at: 'finish' }, ['intent_created', 'remote_confirmed']],
  ])('%s: intenzione chiusa e mai riaperta', async (_n, point, audit) => {
    const w = world();
    const r = redemption(w.link());
    await crashAt(w, r, point);
    const closed: Want = { seen: 'fulfilled', patches: 1, twitch: 'FULFILLED', audit };
    await frozen(w, (q) => check(q, r, { ...closed, runs: ['running'] }));
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { ...closed, runs: ['interrupted'] });
    // Anche se Twitch cambiasse idea: un'intenzione conclusa non si rilegge e non si riapre.
    tw.status.set(r.id, 'CANCELED');
    expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { ...closed, twitch: 'CANCELED', runs: ['interrupted', 'done'] });
    await c.close();
  }, T);
});

describe('I: arresto durante una lettura', () => {
  it.each<[string, Point | null]>([
    ['richiesta partita, risposta mai arrivata', null],
    ['risposta arrivata, prima della registrazione', { at: 'before', sql: OBSERVE }],
  ])('%s: intenzione com’era, nessun aggiornamento, un’altra lettura solo su richiesta', async (_n, point) => {
    const w = world();
    const r = redemption(w.link());
    await crashWhen(w, r, hold('rewards'));
    tw.hooks = {};
    const second = await start(w.dir, point);
    await online(second);
    const reached = point ? null : hold('read');
    second.ask('requeue', (await runsOf(second, r.l.actionId))[0]!.id).catch(() => undefined);
    if (reached) await reached().then(second.kill);
    else await second.died();
    await frozen(w, (q) => check(q, r, { pending: 'FULFILLED', reads: 1, runs: ['interrupted', 'running'], audit: ['intent_created'] }));
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { pending: 'FULFILLED', reads: 1, runs: ['interrupted', 'interrupted'], audit: ['intent_created'] });
    expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { pending: 'FULFILLED', seen: 'unfulfilled', reads: 2 });
    await c.close();
  }, T);
});

describe('K: coda recuperata prima della connessione Twitch', () => {
  it('l’esecuzione in coda consegna una volta; la connessione successiva non invia nulla', async () => {
    const w = world();
    const first = w.link({}, { queueId: 'una' });
    const queued = w.link({}, { queueId: 'una' });
    const a = redemption(first);
    const b = redemption(queued);
    const reached = hold('rewards');
    const c1 = await start(w.dir);
    await online(c1);
    await c1.ask('publish', a.event);
    await reached();
    await c1.ask('publish', b.event);
    await waitUntil(async () => (await runsOf(c1, queued.actionId)).length === 1, 5000);
    await c1.kill();
    await frozen(w, async (q) => {
      await check(q, a, { pending: 'FULFILLED', runs: ['running'] });
      await check(q, b, { local: null, runs: ['queued'], audit: [] });
    });
    tw.hooks = {};
    tw.welcome = false;
    const c = await start(w.dir);
    await idle(c);
    expect(await c.ask('status')).not.toBe('connected');
    const held: Want = { pending: 'FULFILLED', error: 'remote_not_sent', runs: ['done'], audit: ['intent_created', 'remote_withheld'] };
    await check(live(c), b, held);
    await waitUntil(() => tw.waiting.length > 0, 5000);
    const before = tw.log.length;
    for (const hello of tw.waiting.splice(0)) hello();
    await online(c);
    await idle(c);
    // Collegato: le uniche richieste nuove sono le sottoscrizioni agli eventi.
    expect(tw.log.slice(before).filter((x) => x.path.startsWith(REWARDS))).toEqual([]);
    await check(live(c), b, held);
    await check(live(c), a, { pending: 'FULFILLED', runs: ['interrupted'] });
    expect(await again(c, b)).toBe('already_delivered');
    await check(live(c), b, { pending: 'FULFILLED', seen: 'unfulfilled', error: 'remote_not_sent', reads: 1 });
    await c.close();
  }, T);
});

describe('L: annullamento durevole e poi arresto', () => {
  const KEY = '$.__cancelRequested';
  it.each<[string, boolean, Status]>([
    ['prima dell’invio', false, 'UNFULFILLED'],
    ['con la richiesta già applicata da Twitch', true, 'FULFILLED'],
  ])('wrapper, %s: consegna salva, intenzione aperta, nessuna ripresa', async (_n, inFlight, twitch) => {
    const w = world();
    const r = redemption(w.link());
    if (inFlight) tw.hooks.patch = applySilently;
    const reached = inFlight ? () => waitUntil(() => remote(r.id) === 'FULFILLED', 8000) : hold('rewards');
    const c1 = await start(w.dir);
    await online(c1);
    const s = await login(c1.base);
    await c1.ask('publish', r.event);
    await reached();
    const [run] = await runsOf(c1, r.l.actionId);
    expect(await call(c1.base, s, 'POST', `/api/v1/automation/runs/${run!.id}/cancel`)).toMatchObject({ status: 200, body: { ok: true } });
    await c1.kill();
    const open: Want = { pending: 'FULFILLED', patches: inFlight ? 1 : 0, twitch, audit: ['intent_created'] };
    const asked = async (q: Query) => expect(await q(`SELECT json_extract(args, '${KEY}') AS k FROM automation_runs WHERE action_id = ?`, [r.l.actionId])).toEqual([{ k: 1 }]);
    await frozen(w, async (q) => {
      await check(q, r, { ...open, runs: ['running'] });
      await asked(q);
    });
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { ...open, runs: ['interrupted'] });
    await asked(live(c));
    await c.close();
  }, T);

  it.each([[true, ['interrupted']], [false, ['interrupted', 'running']]] as const)('azione che prevede un secondo tentativo, annullata: %s', async (cancel, after) => {
    const w = world();
    const l = w.link({}, null);
    const r = redemption(l);
    const a = w.action(l.rewardId, [node(), wait()], { maxAttempts: 2 });
    const c1 = await start(w.dir);
    await online(c1);
    const s = await login(c1.base);
    await c1.ask('publish', r.event);
    const audited = (c: Child) => waitUntil(async () => (await c.ask<Rows>('all', 'SELECT 1 FROM community_reward_redemptions WHERE redemption_id = ?', [r.id])).length === 1, 5000);
    await audited(c1);
    const [run] = await runsOf(c1, a);
    if (cancel) {
      // Muore subito dopo la conferma: la riga può essere già chiusa o ancora aperta, in nessun caso si ripete.
      expect(await call(c1.base, s, 'POST', `/api/v1/automation/runs/${run!.id}/cancel`)).toMatchObject({ status: 200, body: { ok: true } });
    }
    await c1.kill();
    await frozen(w, (q) => check(q, r, { pending: 'FULFILLED', audit: ['intent_created'] }));
    const c = await restart(w.dir);
    // Il recupero delle esecuzioni avviene all'avvio, prima della connessione: a questo punto un secondo tentativo esisterebbe già.
    if (!cancel) await waitUntil(async () => (await runsOf(c, a)).at(-1)!.status === 'running', 5000);
    const statuses = (await runsOf(c, a)).map((x) => (x.status === 'cancelled' ? 'interrupted' : x.status));
    expect(statuses).toEqual(after);
    await new Promise((ok) => setTimeout(ok, 200));
    await check(live(c), r, { pending: 'FULFILLED', audit: ['intent_created'] });
    await c.kill();
  }, T);

  it('ucciso subito dopo la registrazione della richiesta, prima del segnale: nessun secondo tentativo', async () => {
    const w = world();
    const l = w.link({}, null);
    const r = redemption(l);
    const a = w.action(l.rewardId, [node(), wait()], { maxAttempts: 2 });
    const c1 = await start(w.dir, { at: 'after', sql: 'json_set\\(args' });
    await online(c1);
    const s = await login(c1.base);
    await c1.ask('publish', r.event);
    await waitUntil(async () => (await c1.ask<Rows>('all', 'SELECT 1 FROM community_reward_redemptions WHERE redemption_id = ?', [r.id])).length === 1, 5000);
    await call(c1.base, s, 'POST', `/api/v1/automation/runs/${(await runsOf(c1, a))[0]!.id}/cancel`).catch(() => undefined);
    await c1.died();
    await frozen(w, (q) => check(q, r, { pending: 'FULFILLED', audit: ['intent_created'] }));
    const c = await restart(w.dir);
    expect((await runsOf(c, a)).map((x) => x.status)).toEqual(['interrupted']);
    await check(live(c), r, { pending: 'FULFILLED', audit: ['intent_created'] });
    await c.close();
  }, T);
});

describe('E8 dopo il riavvio: al massimo una lettura, mai un aggiornamento', () => {
  // Nove riscatti fermati insieme durante la verifica della gestibilità, da un solo arresto; poi un solo processo nuovo li rielabora uno alla volta.
  const names = ['voluto', 'opposto', 'in sospeso', '404', 'non conclusiva', 'collegamento spento', 'wrapper alterato', 'altro account', 'sessione non valida'] as const;
  const reds = {} as Record<(typeof names)[number], Red>;
  let c: Child;
  const OPEN: Want = { pending: 'FULFILLED' };
  beforeAll(async () => {
    const w = world();
    keep = true;
    for (const n of names) reds[n] = redemption(w.link());
    const reached = hold('rewards', names.length);
    tw.hooks.rewards = ((h) => (q, res) => (h(q, res), true))(tw.hooks.rewards!);
    const first = await start(w.dir);
    await online(first);
    for (const n of names) await first.ask('publish', reds[n].event);
    await reached();
    await first.kill();
    await frozen(w, async (q) => {
      for (const n of names) await check(q, reds[n], { ...OPEN, runs: ['running'], audit: ['intent_created'] });
    });
    c = await restart(w.dir);
    await idle(c);
  }, T);
  afterAll(async () => {
    try {
      // Nessun caso ha toccato gli altri, e in tutto il gruppo non è mai partito un aggiornamento.
      for (const n of names) expect(count('PATCH', reds[n].id)).toBe(0);
      await sound(live(c));
      await c.close();
    } finally {
      keep = false;
    }
  }, T);

  it('stato voluto: intenzione chiusa, e poi nessun’altra lettura', async () => {
    const r = reds.voluto;
    tw.status.set(r.id, 'FULFILLED');
    for (let i = 0; i < 2; i++) expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { seen: 'fulfilled', reads: 1, twitch: 'FULFILLED', audit: ['intent_created', 'remote_matching'] });
  }, T);
  it('stato opposto: registrato e segnalato, intenzione chiusa, inventario intatto', async () => {
    const r = reds.opposto;
    tw.status.set(r.id, 'CANCELED');
    for (let i = 0; i < 2; i++) await again(c, r);
    await check(live(c), r, { seen: 'canceled', error: 'remote_opposite', reads: 1, twitch: 'CANCELED', audit: ['intent_created', 'remote_opposite'] });
  }, T);
  it('UNFULFILLED: intenzione aperta; ogni rielaborazione legge una volta', async () => {
    const r = reds['in sospeso'];
    await again(c, r);
    await check(live(c), r, { ...OPEN, seen: 'unfulfilled', reads: 1 });
    await again(c, r);
    await check(live(c), r, { ...OPEN, seen: 'unfulfilled', reads: 2 });
  }, T);
  it.each<[(typeof names)[number], Hook]>([
    ['404', (_q, res) => refuse(res, 404)],
    ['non conclusiva', (_q, res) => json(res, 500, { errore: true })],
  ])('risposta %s: nulla si deduce', async (n, hook) => {
    tw.hooks.read = hook;
    await again(c, reds[n]);
    await check(live(c), reds[n], { ...OPEN, reads: 1, audit: ['intent_created', 'remote_unread'] });
  }, T);
  it('collegamento spento: nemmeno una lettura', async () => {
    const r = reds['collegamento spento'];
    await c.ask('run', 'UPDATE community_reward_links SET enabled = 0 WHERE id = ?', [r.l.id]);
    expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { ...OPEN, audit: ['intent_created'] });
    expect((await c.ask<string[]>('denials')).at(-1)).toBe('link_unavailable');
  }, T);
  it('wrapper non più coerente: nemmeno una lettura', async () => {
    const r = reds['wrapper alterato'];
    await c.ask('run', "UPDATE automation_triggers SET criteria = json_set(criteria, '$.user', 'anna') WHERE action_id = ?", [r.l.actionId]);
    expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { ...OPEN, audit: ['intent_created'] });
    expect((await c.ask<string[]>('denials')).at(-1)).toBe('wrapper_altered');
  }, T);
  it('sessione OAuth non valida: nessuna lettura, intenzione aperta', async () => {
    const r = reds['sessione non valida'];
    tw.hooks.validate = tw.hooks.token = (_q, res) => refuse(res, 401);
    await again(c, r);
    await check(live(c), r, { ...OPEN, audit: ['intent_created', 'remote_unread'] });
  }, T);
  it('altro account: nessuna lettura; con quello giusto, una', async () => {
    const r = reds['altro account'];
    tw.account = '2002';
    await c.ask('unlimit');
    expect(await c.ask('connect')).toBe('authorized');
    await again(c, r);
    await check(live(c), r, OPEN);
    tw.account = '1001';
    expect(await c.ask('connect')).toBe('authorized');
    await check(live(c), r, OPEN);
    await again(c, r);
    await check(live(c), r, { ...OPEN, seen: 'unfulfilled', reads: 1, audit: ['intent_created', 'remote_unread', 'remote_unfulfilled'] });
  }, T);
});

describe('Rifiuti, opzioni spente e casi senza intenzione', () => {
  const REJECTED = { itemId: 'inesistente' };
  it.each<[string, Point | null, number, Status]>([
    ['subito dopo il COMMIT', { at: 'after commit', sql: SETTLE }, 0, 'UNFULFILLED'],
    ['con l’annullamento già applicato da Twitch', null, 1, 'CANCELED'],
  ])('rifiuto definitivo, %s: nessun oggetto, intenzione CANCELED, poi solo una lettura', async (_n, point, patches, twitch) => {
    const w = world();
    const r = redemption(w.link(REJECTED));
    if (point) await crashAt(w, r, point);
    else {
      tw.hooks.patch = applySilently;
      await crashWhen(w, r, () => waitUntil(() => remote(r.id) === 'CANCELED', 8000));
    }
    const open: Want = { local: 'rejected', error: 'not_found', pending: 'CANCELED', patches, twitch };
    await frozen(w, (q) => check(q, r, { ...open, runs: ['running'] }));
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { ...open, runs: ['interrupted'] });
    expect(await again(c, r)).toBe('rejected');
    await check(live(c), r, { ...open, pending: patches ? null : 'CANCELED', seen: twitch.toLowerCase(), reads: 1 });
    await c.close();
  }, T);

  it.each<[string, Partial<NewLink>, Want, string]>([
    ['auto-fulfill', { autoFulfill: false }, {}, 'already_delivered'],
    ['auto-cancel', { autoCancel: false, ...REJECTED }, { local: 'rejected', error: 'not_found' }, 'rejected'],
  ])('%s spento: esito locale salvo, nessuna intenzione e nessuna richiesta, prima e dopo', async (_n, o, want, status) => {
    const w = world();
    const r = redemption(w.link(o));
    await crashAt(w, r, { at: 'after commit', sql: SETTLE });
    await frozen(w, (q) => check(q, r, { ...want, audit: [] }));
    const c = await restart(w.dir);
    await idle(c);
    expect(await again(c, r)).toBe(status);
    await check(live(c), r, { ...want, audit: [], runs: ['interrupted', 'done'] });
    await c.close();
  }, T);

  it('impedimento temporaneo: nessuna intenzione; la ripresa non ripete nulla, e il Riesegui è la prima consegna', async () => {
    const w = world();
    const l = w.link();
    const r = redemption(l);
    const c1 = await start(w.dir, { at: 'after commit', sql: 'UPDATE community_reward_redemptions SET error_code', param: 'busy' });
    await online(c1);
    const due = async (c: Child) => Number((await c.ask<Rows>('all', 'SELECT COUNT(*) AS n FROM community_inventory WHERE item_id = ? AND expires_at > 0', [l.itemId]))[0]!.n);
    // Più lotti scaduti di quanti l'inventario ne registri in una volta: risponde «busy». Si scrivono a server avviato, dopo la pulizia iniziale.
    await c1.ask('crowd', r.user, l.itemId);
    expect(await due(c1)).toBe(20_001);
    c1.ask('publish', r.event).catch(() => undefined);
    await c1.died();
    await frozen(w, (q) => check(q, r, { local: 'received', error: 'busy', runs: ['running'], audit: [] }));
    const c = await restart(w.dir);
    await idle(c);
    await waitUntil(async () => (await due(c)) === 0, 15_000);
    await check(live(c), r, { local: 'received', error: 'busy', runs: ['interrupted'], audit: [] });
    expect(await again(c, r)).toBe('delivered');
    await check(live(c), r, { seen: 'fulfilled', patches: 1, twitch: 'FULFILLED', audit: ['intent_created', 'remote_confirmed'] });
    await c.close();
  }, 60_000);

  it('operazione già presente per un riscatto ancora «received»: riconosciuta, senza intenzione né richieste', async () => {
    const w = world();
    const r = redemption(w.link());
    await crashAt(w, r, { at: 'after commit', sql: SETTLE });
    await frozen(w, (q) => check(q, r, { pending: 'FULFILLED', runs: ['running'], audit: [] }));
    // Stato costruito a mano: la transazione unica impedisce a un arresto di produrlo (gruppo B).
    w.edit((db) => db.run("UPDATE community_reward_redemptions SET local_status = 'received', op_id = NULL, remote_pending = NULL WHERE redemption_id = ?", [r.id]));
    const c = await restart(w.dir);
    await idle(c);
    expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { audit: [], runs: ['interrupted', 'done'] });
    await c.close();
  }, T);
});

describe('Concorrenza e ripetizioni', () => {
  it('riscatti diversi interrotti in momenti diversi: ognuno conserva il proprio stato', async () => {
    const w = world();
    const [done, applied, lost, checking] = [redemption(w.link()), redemption(w.link(), { login: 'bruno' }), redemption(w.link()), redemption(w.link(), { login: 'carla' })];
    const refused = redemption(w.link({ itemId: 'inesistente' }));
    const queue = w.link({}, { queueId: 'una' });
    const [head, tail] = [redemption(queue), redemption(queue, { login: 'dario' })];
    let hung = 0;
    tw.hooks.patch = (q, res) => (q.query.id === done.id ? false : (q.query.id !== lost.id && applySilently(q, res), hung++, true));
    const c1 = await start(w.dir);
    await online(c1);
    for (const r of [done, applied, lost, refused]) await c1.ask('publish', r.event);
    await waitUntil(async () => hung === 3 && (await runsOf(c1, done.l.actionId))[0]?.status === 'done', 8000);
    const reached = hold('rewards', 2);
    tw.hooks.rewards = ((h) => (q, res) => (h(q, res), true))(tw.hooks.rewards!);
    for (const r of [checking, head]) await c1.ask('publish', r.event);
    await reached();
    await c1.ask('publish', tail.event);
    await waitUntil(async () => (await runsOf(c1, queue.actionId)).length === 2, 5000);
    await c1.kill();
    const want: [Red, Want][] = [
      [done, { seen: 'fulfilled', patches: 1, twitch: 'FULFILLED' }],
      [applied, { pending: 'FULFILLED', patches: 1, twitch: 'FULFILLED' }],
      [lost, { pending: 'FULFILLED', patches: 1 }],
      [refused, { local: 'rejected', error: 'not_found', pending: 'CANCELED', patches: 1, twitch: 'CANCELED' }],
      [checking, { pending: 'FULFILLED' }],
    ];
    // Stesso oggetto per due spettatori: il saldo di ciascuno resta separato.
    await frozen(w, async (q) => {
      for (const [r, x] of [...want, [head, { pending: 'FULFILLED' }], [tail, { local: null }]] as [Red, Want][]) await check(q, r, { ...x, audit: r === tail ? [] : r === done ? ['intent_created', 'remote_confirmed'] : ['intent_created'] });
    });
    const c = await restart(w.dir);
    await idle(c);
    const held: Want = { pending: 'FULFILLED', error: 'remote_not_sent' };
    for (const [r, x] of [...want, [head, { pending: 'FULFILLED' }], [tail, held]] as [Red, Want][]) await check(live(c), r, x);
    // Rielaborarne uno non tocca gli altri.
    expect(await again(c, applied)).toBe('already_delivered');
    await check(live(c), applied, { seen: 'fulfilled', reads: 1, patches: 1, twitch: 'FULFILLED' });
    for (const [r, x] of [...want.filter(([r]) => r !== applied), [head, { pending: 'FULFILLED' }], [tail, held]] as [Red, Want][]) await check(live(c), r, x);
    await sound(live(c));
    await c.close();
  }, T);

  it('stesso riscatto notificato più volte, prima e dopo l’arresto: una consegna, mai un secondo aggiornamento', async () => {
    const w = world();
    const r = redemption(w.link());
    const twice = redemption(r.l, { id: r.id });
    const later = redemption(r.l, { id: r.id });
    const reached = hold('rewards');
    const c1 = await start(w.dir);
    await online(c1);
    await c1.ask('publish', r.event);
    await reached();
    await c1.ask('publish', twice.event);
    await waitUntil(async () => (await runsOf(c1, r.l.actionId))[1]?.status === 'done', 8000);
    await c1.kill();
    const open: Want = { pending: 'FULFILLED', seen: 'unfulfilled', reads: 1 };
    await frozen(w, (q) => check(q, r, { ...open, runs: ['running', 'done'] }));
    const c = await restart(w.dir);
    await idle(c);
    await c.ask('publish', r.event);
    await idle(c);
    await check(live(c), r, { ...open, runs: ['interrupted', 'done'] });
    await c.ask('publish', later.event);
    await waitUntil(async () => (await runsOf(c, r.l.actionId))[2]?.status === 'done', 8000);
    await check(live(c), r, { ...open, reads: 2, runs: ['interrupted', 'done', 'done'] });
    await c.close();
  }, T);
});

describe('Limite provvisorio: un’altra azione consegna prima del wrapper', () => {
  it('l’autorità non passa al wrapper, né subito né dopo il riavvio: il wrapper può solo leggere', async () => {
    const w = world();
    const l = w.link({}, { queueId: 'ferma' });
    w.edit((db) => new AutomationStore(db).saveQueue({ id: 'ferma', name: 'ferma', blocking: true, paused: true }));
    const r = redemption(l);
    const a = w.action(l.rewardId, [node()]);
    const c1 = await start(w.dir);
    await online(c1);
    await c1.ask('publish', r.event);
    await waitUntil(async () => (await runsOf(c1, a))[0]?.status === 'done' && (await runsOf(c1, l.actionId)).length === 1, 8000);
    expect(await c1.ask('denials')).toEqual(['foreign_action']);
    // Il motore vivo non se ne accorge: la coda si sblocca solo per il processo successivo.
    await c1.ask('run', "UPDATE automation_queues SET paused = 0 WHERE id = 'ferma'");
    await c1.kill();
    const open: Want = { pending: 'FULFILLED' };
    await frozen(w, (q) => check(q, r, { ...open, runs: ['queued'], audit: ['intent_created'] }));
    const c = await restart(w.dir);
    await idle(c);
    await check(live(c), r, { ...open, runs: ['done'], audit: ['intent_created', 'remote_unread'] });
    expect(await again(c, r)).toBe('already_delivered');
    await check(live(c), r, { ...open, seen: 'unfulfilled', reads: 1, runs: ['done', 'done'] });
    await c.close();
  }, T);
});
