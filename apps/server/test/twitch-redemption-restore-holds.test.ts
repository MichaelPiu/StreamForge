import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { StreamEvent } from '@streamforge/shared';
import { AuditLog } from '../src/core/audit.ts';
import { Database } from '../src/core/db/database.ts';
import { createLogger } from '../src/core/logger.ts';
import { RestoreHoldError } from '../src/core/restore-holds.ts';
import { finalizeRestore, type RestoreIdentity } from '../src/core/restore-safety.ts';
import { mapNotification, TwitchError, type TwitchConnector } from '../src/integrations/twitch/connector.ts';
import { holdChannelRewards } from '../src/modules/community/channel-rewards-restore.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4c — `twitch.redemption_status` (CP9) non aggiorna un riscatto sospeso dopo un ripristino (D-93). Server, motore, bus e
// SQLite reali su file temporanei; Twitch è un server locale SIMULATO che registra ogni richiesta ricevuta. Dati sintetici.
// L'assenza di aggiornamenti si prova contando le richieste arrivate al server simulato, non solo leggendo l'errore.

interface Patch { broadcaster: string | null; reward: string | null; id: string | null; status: string }
const REDEMPTIONS = '/helix/channel_points/custom_rewards/redemptions';
const tw = {
  http: null as unknown as Server,
  wss: null as unknown as WebSocketServer,
  account: '1001',
  tokens: new Map<string, string>(),
  refreshTokens: new Map<string, string>(),
  n: 0,
  validations: 0,
  refreshes: 0,
  patches: [] as Patch[],
  /** Accadono una volta sola, mentre la richiesta è in corso. */
  onValidate: null as null | (() => Promise<unknown> | unknown),
  onRefresh: null as null | (() => Promise<unknown> | unknown),
  /** Il prossimo aggiornamento riceve 401. */
  reject: false,
};
const issue = (account: string) => {
  const n = ++tw.n;
  tw.tokens.set(`tok-${n}`, account);
  tw.refreshTokens.set(`ref-${n}`, account);
  return { access_token: `tok-${n}`, refresh_token: `ref-${n}`, scope: ['channel:manage:redemptions'] };
};
async function startTwitch(): Promise<number> {
  tw.http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString();
      const url = new URL(req.url!, 'http://x');
      const json = (code: number, o: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      const once = async (k: 'onValidate' | 'onRefresh') => {
        const hook = tw[k];
        tw[k] = null;
        await hook?.();
      };
      const form = new URLSearchParams(raw);
      const owner = tw.tokens.get((req.headers.authorization ?? '').replace(/^(OAuth|Bearer) /, ''));
      if (url.pathname === '/oauth2/device') return json(200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800 });
      if (url.pathname === '/oauth2/revoke') return json(200, {});
      if (url.pathname === '/oauth2/token') {
        if (form.get('grant_type') !== 'refresh_token') return json(200, issue(tw.account));
        tw.refreshes++;
        const who = tw.refreshTokens.get(form.get('refresh_token')!);
        tw.refreshTokens.delete(form.get('refresh_token')!);
        const reply = who ? issue(who) : null;
        await once('onRefresh');
        return reply ? json(200, reply) : json(400, { message: 'Invalid refresh token' });
      }
      if (url.pathname === '/oauth2/validate') {
        tw.validations++;
        await once('onValidate');
        return owner ? json(200, { user_id: owner, scopes: ['channel:manage:redemptions'] }) : json(401, { message: 'invalid access token' });
      }
      if (url.pathname === REDEMPTIONS) {
        const q = url.searchParams;
        const { status } = JSON.parse(raw) as { status: string };
        tw.patches.push({ broadcaster: q.get('broadcaster_id'), reward: q.get('reward_id'), id: q.get('id'), status });
        if (tw.reject || !owner) {
          tw.reject = false;
          return json(401, { message: 'invalid token' });
        }
        return json(200, { data: [{ status }] });
      }
      if (!owner) return json(401, { message: 'invalid token' });
      if (url.pathname === '/helix/users') return json(200, { data: [{ id: owner, login: `canale${owner}`, display_name: `Canale${owner}` }] });
      if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
      return json(404, { message: 'not found' });
    })();
  });
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => ws.send(JSON.stringify({ metadata: { message_id: `w${++tw.n}`, message_type: 'session_welcome' }, payload: { session: { id: 'sess', keepalive_timeout_seconds: 60 } } })));
  return (tw.http.address() as { port: number }).port;
}

let srv: TestServer;
let s: Session;
let dir: string;
let key = '';
let seq = 0;
const db = () => srv.sf.ctx.db;
const bus = () => srv.sf.ctx.bus;
const connector = () => srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
const api = <T = unknown>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, path, body);
const online = () => waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
async function connect(account: string): Promise<void> {
  tw.account = account;
  await api('POST', '/api/v1/integrations/twitch/device');
  expect((await api<{ status: string }>('POST', '/api/v1/integrations/twitch/device/poll')).body.status).toBe('authorized');
  await online();
}

type Row = Record<string, unknown>;
const node = (type: string, params: Row = {}, o: Row = {}) => ({ id: `n${++seq}`, type, enabled: true, params, ...o });
const complete = (status = 'FULFILLED') => node('twitch.redemption_status', { status });
const REDEEM = { triggers: [{ type: 'event.channel_points', criteria: {} }] };
const action = async (subActions: unknown[] = [complete()], o: Row = {}) => {
  const r = await api<{ id: string }>('POST', '/api/v1/automation/actions', { name: `sospesi ${++seq}`, queueId: 'default', retryDelayMs: 100, subActions, ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
const runs = (a: string) => db().all<{ id: string; status: string; error: string | null; source: string }>('SELECT id, status, error, source FROM automation_runs WHERE action_id = ? ORDER BY rowid', [a]);
const settled = async (a: string, n = 1) => {
  await waitUntil(() => runs(a).length === n && runs(a).every((x) => x.status !== 'queued' && x.status !== 'running'), 10_000);
  return runs(a);
};
const manual = async (a: string, args: Row) => expect((await api('POST', `/api/v1/automation/actions/${a}/run`, { args })).status).toBeLessThan(300);
/** Riscatto passato dalla traduzione reale del connettore, poi pubblicato sul bus. */
function redeem(redemption: string, o: { broadcaster?: string; reward?: string; test?: boolean } = {}): StreamEvent {
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', {
    id: redemption, user_id: '7', user_login: 'anna', user_name: 'Anna', user_input: '', status: 'unfulfilled', redeemed_at: '2026-12-20T10:00:00Z',
    broadcaster_user_id: o.broadcaster ?? '1001', reward: { id: o.reward ?? 'rw-1', title: 'Pozione', cost: 100 },
  }, `msg-${++seq}`, '1001')!;
  return bus().publish({ ...ev, platform: 'twitch', ...(o.test ? { test: true } : {}) }).event;
}

const insert = (d: Database, table: string, r: Row) => d.run(`INSERT INTO ${table} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, Object.values(r) as never);
const hold = (redemption: string, o: { broadcaster?: string; released?: boolean; kind?: string; ref?: string } = {}) => {
  const id = `m${++seq}`;
  db().run('INSERT INTO restore_finalizations VALUES (?, 3, ?, ?, ?, 0, 0)', [id, id, 'x', 'x']);
  insert(db(), 'restore_holds', { id: `h${id}`, restore_id: id, kind: o.kind ?? 'redemption', ref: o.ref ?? `twitch:${o.broadcaster ?? '1001'}:${redemption}`, reason: 'received', previous: '{}', held_at: 'x', released_at: o.released ? 'y' : null, released_by: o.released ? 'admin' : null });
};
const release = (redemption: string) => db().run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE ref = ? AND released_at IS NULL", [`twitch:1001:${redemption}`]);
const holds = () => db().all('SELECT * FROM restore_holds ORDER BY id');
const hide = () => db().exec('ALTER TABLE restore_holds RENAME TO altrove');
const show = () => db().exec('ALTER TABLE altrove RENAME TO restore_holds');
/** Registro dei riscatti, intenzioni remote e inventario: CP9 non li tocca mai. */
const community = () => ['community_reward_links', 'community_reward_redemptions', 'community_inventory', 'community_inventory_ops', 'community_inventory_moves'].map((t) => db().all(`SELECT * FROM ${t}`));
const sent = (id: string, status = 'FULFILLED', o: Partial<Patch> = {}): Patch => ({ broadcaster: '1001', reward: 'rw-1', id, status, ...o });
const HELD = 'Riscatto non aggiornato su Twitch: sospeso dopo il ripristino di un backup (restore_hold)';
const refusal = { status: 'failed', error: expect.stringContaining(HELD) as string };

async function open(): Promise<void> {
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}

beforeAll(async () => {
  const port = await startTwitch();
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${port}/ws`;
  dir = tempDir('sf-cp9-holds-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '') ON CONFLICT(id) DO UPDATE SET enabled = 1");
  d.close();
  await open();
  expect((await api('PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' })).status).toBe(200);
  await connect('1001');
  key = (await api<{ key: string }>('POST', '/api/v1/extapi/keys', { name: 'sospesi', scopes: ['actions:run'] })).body.key;
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
  tw.wss.close();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
beforeEach(async () => {
  db().run('UPDATE automation_actions SET enabled = 0');
  // Ogni collegamento crea 16 sottoscrizioni sullo stesso host locale: il limite di richieste al minuto riparte a ogni prova.
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
  Object.assign(tw, { onValidate: null, onRefresh: null, reject: false });
  if (connector().config().userId !== '1001') await connect('1001');
  await online();
  Object.assign(tw, { patches: [], validations: 0, refreshes: 0 });
});

describe('Riscatto autentico', () => {
  it('sospeso: nessun aggiornamento, né per completare né per annullare; il riscatto libero prosegue', async () => {
    const a = await action([complete()], REDEEM);
    const b = await action([complete('CANCELED')], REDEEM);
    hold('red-s');
    const before = [holds(), community()];
    redeem('red-s');
    expect((await settled(a))[0]).toMatchObject(refusal);
    expect((await settled(b))[0]).toMatchObject(refusal);
    expect(tw.patches).toEqual([]);
    redeem('red-l');
    expect([(await settled(a, 2))[1]!.status, (await settled(b, 2))[1]!.status]).toEqual(['done', 'done']);
    expect(tw.patches).toHaveLength(2);
    expect(tw.patches).toEqual(expect.arrayContaining([sent('red-l'), sent('red-l', 'CANCELED')]));
    expect([holds(), community()]).toEqual(before);
  });

  it('rilasciata: si aggiorna; più sospensioni attive valgono come una; attiva e rilasciata insieme blocca', async () => {
    const a = await action([complete()], REDEEM);
    hold('red-r', { released: true });
    redeem('red-r');
    expect((await settled(a))[0]!.status).toBe('done');
    hold('red-r');
    hold('red-r');
    redeem('red-r');
    expect((await settled(a, 2))[1]).toMatchObject(refusal);
    // una delle due rilasciata: l'altra blocca ancora
    db().run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE id = (SELECT MIN(id) FROM restore_holds WHERE ref = 'twitch:1001:red-r' AND released_at IS NULL)");
    redeem('red-r');
    expect((await settled(a, 3))[2]).toMatchObject(refusal);
    expect(tw.patches).toHaveLength(1);
    release('red-r');
    redeem('red-r');
    expect((await settled(a, 4))[3]!.status).toBe('done');
    expect(tw.patches).toEqual([sent('red-r'), sent('red-r')]);
  });

  it('conta solo l’identità canonica: altri canali, altri riscatti e altri tipi di sospensione non bloccano', async () => {
    const a = await action([complete()], REDEEM);
    hold('red-i', { broadcaster: '2002' });
    hold('red-i-2');
    hold('', { ref: 'kick:1001:red-i' });
    hold('', { kind: 'link', ref: 'twitch:1001:red-i' });
    hold('', { kind: 'run', ref: 'red-i' });
    redeem('red-i');
    expect((await settled(a))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent('red-i')]);
  });

  it('G4: un collegamento sospeso non blocca un riscatto libero della stessa ricompensa', async () => {
    const a = await action([complete()], REDEEM);
    const l = { platform: 'twitch', reward_title: 'Premio', kind: 'inventory', item_id: 'oggetto', quantity: 1, expires_in_sec: null, action_id: 'w', auto_fulfill: 1, auto_cancel: 1, enabled: 0, active_since: null, archived_at: null, created_at: 1, updated_at: 1 };
    insert(db(), 'community_reward_links', { ...l, id: 'link-g4', broadcaster_id: '1001', reward_id: 'rw-g4' });
    hold('', { kind: 'link', ref: 'link-g4' });
    hold('red-g4-s');
    redeem('red-g4-l', { reward: 'rw-g4' });
    expect((await settled(a))[0]!.status).toBe('done');
    redeem('red-g4-s', { reward: 'rw-g4' });
    expect((await settled(a, 2))[1]).toMatchObject(refusal);
    expect(tw.patches).toEqual([sent('red-g4-l', 'FULFILLED', { reward: 'rw-g4' })]);
  });

  it('gli argomenti riscritti non aggirano la sospensione e non la trasferiscono a un altro riscatto', async () => {
    const set = (name: string, value: string) => node('core.set_argument', { name, value });
    const forge = (id: string) => [set('redemptionId', id), set('broadcasterId', '2002'), set('platform', 'kick')];
    hold('red-f');
    const away = await action([...forge('red-libero'), complete()], REDEEM);
    redeem('red-f');
    expect((await settled(away))[0]).toMatchObject(refusal);
    expect(tw.patches).toEqual([]);
    db().run('UPDATE automation_actions SET enabled = 0');
    const onto = await action([...forge('red-f'), complete()], REDEEM);
    redeem('red-libero');
    expect((await settled(onto))[0]!.status).toBe('done');
    expect(tw.patches).toEqual([sent('red-libero')]);
  });

  it('tentativi, Riesegui, azione in linea, macro, azione accodata, «Prova» e «continua»: mai un aggiornamento', async () => {
    hold('red-p');
    const child = await action();
    const macro = await action([complete()], { kind: 'macro' });
    const a = await action([complete()], { ...REDEEM, maxAttempts: 2 });
    const inline = await action([node('core.run_action', { actionId: child, wait: true })], REDEEM);
    const viaMacro = await action([node('core.call_macro', { macroId: macro })], REDEEM);
    const queued = await action([node('core.run_action', { actionId: child, wait: false })], REDEEM);
    const goOn = await action([complete(), complete('CANCELED')], { ...REDEEM, onError: 'continue' });
    redeem('red-p');
    const all = await settled(a, 2);
    expect(all).toEqual([expect.objectContaining(refusal), expect.objectContaining(refusal)]);
    for (const x of [inline, viaMacro, child]) expect((await settled(x))[0], x).toMatchObject(refusal);
    expect((await settled(queued))[0]!.status).toBe('done');
    await settled(goOn);
    expect((await api('POST', `/api/v1/automation/runs/${all[1]!.id}/requeue`)).status).toBe(200);
    expect((await settled(a, 4)).slice(2)).toEqual([expect.objectContaining(refusal), expect.objectContaining(refusal)]);
    expect([tw.patches, tw.refreshes]).toEqual([[], 0]);
  });

  it('provenienza, canale e stato rifiutati come prima, con motivi diversi dalla sospensione e senza richieste', async () => {
    hold('red-v');
    hold('red-v', { broadcaster: '2002' });
    const a = await action([complete()], REDEEM);
    redeem('red-v', { test: true });
    redeem('red-v', { broadcaster: '2002' });
    const errors = (await settled(a, 2)).map((r) => r.error);
    expect(errors).toEqual([expect.stringContaining('evento di prova'), expect.stringContaining('non è quello del canale')]);
    db().run('UPDATE automation_actions SET enabled = 0');
    const wrong = await action([complete('canceled')], REDEEM);
    redeem('red-v');
    expect((await settled(wrong))[0]!.error).toContain('stato non valido');
    const follow = await action([node('core.set_argument', { name: 'redemptionId', value: 'red-v' }), node('core.set_argument', { name: 'rewardId', value: 'rw-1' }), complete()], { triggers: [{ type: 'event.follow', criteria: {} }] });
    bus().publish({ platform: 'twitch', type: 'follow', sourceId: `f-${++seq}`, user: { id: '5', login: 'x', displayName: 'X' }, data: {} });
    expect((await settled(follow))[0]!.error).toContain('non è partita da un riscatto');
    expect([tw.patches, tw.validations]).toEqual([[], 0]);
  });
});

describe('Richiesta amministrativa', () => {
  const ids = (redemptionId: string) => ({ rewardId: 'rw-1', redemptionId });

  it('dashboard, API e debugger con effetti reali: bloccata se sospeso, eseguita se libero; la simulazione non chiede nulla', async () => {
    hold('red-a');
    const a = await action();
    const debug = (id: string, simulate: boolean) => api('POST', `/api/v1/automation/actions/${a}/debug`, { args: ids(id), simulate });
    const ext = (id: string) => fetch(`${srv.base}/api/ext/v1/actions/${a}/run`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ args: ids(id) }) });
    await manual(a, ids('red-a'));
    await settled(a);
    expect((await ext('red-a')).status).toBe(202);
    await settled(a, 2);
    expect((await debug('red-a', false)).status).toBeLessThan(300);
    expect(await settled(a, 3)).toEqual(Array(3).fill(expect.objectContaining(refusal)));
    expect(tw.patches).toEqual([]);
    const { validations } = tw;
    expect((await debug('red-a', true)).status).toBeLessThan(300);
    expect((await settled(a, 4))[3]!.status).toBe('done');
    expect([tw.patches, tw.validations]).toEqual([[], validations]);
    await manual(a, ids('red-libero-adm'));
    expect((await settled(a, 5))[4]!.status).toBe('done');
    expect((await ext('red-libero-adm')).status).toBe(202);
    expect((await settled(a, 6))[5]!.status).toBe('done');
    expect(tw.patches).toEqual(Array(2).fill(sent('red-libero-adm')));
  });

  it('maiuscole e spazi nell’identificativo non aggirano la sospensione; una variante libera arriva a Twitch com’è scritta', async () => {
    hold('red-abc');
    const a = await action();
    for (const [i, id] of ['RED-ABC', ' red-abc ', 'Red-Abc'].entries()) {
      await manual(a, ids(id));
      expect((await settled(a, i + 1))[i], id).toMatchObject(refusal);
    }
    expect(tw.patches).toEqual([]);
    await manual(a, ids('RED-ABD'));
    expect((await settled(a, 4))[3]!.status).toBe('done');
    expect(tw.patches).toEqual([sent('RED-ABD')]);
    // una sospensione registrata con maiuscole vale per l'identificativo identico
    hold('Red-Mista');
    await manual(a, ids('Red-Mista'));
    expect((await settled(a, 5))[4]).toMatchObject(refusal);
    expect(tw.patches).toHaveLength(1);
  });

  it('blocco riconoscibile nella cronologia; nessuna voce di audit nuova, nessun token o argomento negli errori', async () => {
    hold('red-d');
    const a = await action();
    const audit = () => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE '%restore_hold%'")!.n;
    const before = audit();
    await manual(a, { ...ids('red-d'), nota: 'dato-privato' });
    const [r] = await settled(a);
    expect(r).toMatchObject({ source: expect.stringMatching(/^manual:/), error: HELD });
    const { body } = await api<{ trace: { type: string; outcome: string; error?: string }[] }>('GET', `/api/v1/automation/runs/${r!.id}`);
    expect(body.trace).toEqual([expect.objectContaining({ type: 'twitch.redemption_status', outcome: 'error', error: HELD })]);
    expect(audit()).toBe(before);
  });
});

describe('Confini asincroni e sessione OAuth', () => {
  const direct = (redemptionId: string, broadcasterId: string | null = '1001') => connector().invoke('twitch.redemption_status', { status: 'FULFILLED', broadcasterId, rewardId: 'rw-1', redemptionId });

  it('la sospensione si legge dopo la verifica del token, senza memoria tra una richiesta e l’altra', async () => {
    tw.onValidate = () => hold('red-t');
    await expect(direct('red-t')).rejects.toBeInstanceOf(RestoreHoldError);
    tw.onValidate = () => release('red-t');
    await direct('red-t');
    hold('red-t');
    await expect(direct('red-t', null)).rejects.toThrow('restore_hold');
    expect([tw.patches, tw.validations]).toEqual([[sent('red-t')], 3]);
  });

  it('401: il secondo invio ha un controllo proprio; libero prosegue con un solo rinnovo, sospeso o illeggibile non parte', async () => {
    tw.reject = true;
    await direct('red-401');
    expect([tw.patches.length, tw.refreshes, tw.validations]).toEqual([2, 1, 2]);
    Object.assign(tw, { patches: [], validations: 0, refreshes: 0, reject: true });
    tw.onRefresh = () => hold('red-401');
    await expect(direct('red-401')).rejects.toBeInstanceOf(RestoreHoldError);
    expect([tw.patches.length, tw.refreshes, tw.validations]).toEqual([1, 1, 2]);
    Object.assign(tw, { patches: [], reject: true });
    tw.onRefresh = hide;
    try {
      await expect(direct('red-401-sql')).rejects.toThrow('impossibile verificare le sospensioni');
    } finally {
      show();
    }
    expect(tw.patches).toEqual([sent('red-401-sql')]);
  });

  it('errore SQL vero: nessun aggiornamento, errore distinto, nessun nuovo tentativo; tornata leggibile la tabella si riprende', async () => {
    const a = await action([complete()], REDEEM);
    tw.onValidate = hide;
    redeem('red-q');
    let error: string | null;
    try {
      error = (await settled(a))[0]!.error;
    } finally {
      show();
    }
    expect(error).toContain('impossibile verificare le sospensioni dopo un ripristino (no such table: restore_holds)');
    expect(error).not.toContain('restore_hold)');
    tw.onValidate = hide;
    try {
      const e = await direct('red-q').catch((x: unknown) => x as Error);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(RestoreHoldError);
      expect(e).not.toBeInstanceOf(TwitchError);
      expect((e as Error).cause).toMatchObject({ message: 'no such table: restore_holds' });
    } finally {
      show();
    }
    expect(tw.patches).toEqual([]);
    redeem('red-q');
    expect((await settled(a, 2))[1]!.status).toBe('done');
    expect(tw.patches).toEqual([sent('red-q')]);
  });

  it('token di un altro account, disconnessione e cambio account restano rifiuti propri, anche per un riscatto sospeso', async () => {
    hold('red-o');
    const cfg = srv.sf.modules.integrations.config;
    const [access, refresh] = [cfg.secret('twitch', 'access'), cfg.secret('twitch', 'refresh')];
    cfg.setSecret('twitch', 'access', issue('2002').access_token);
    await expect(direct('red-o')).rejects.toThrow('appartiene a un altro account');
    cfg.setSecret('twitch', 'access', access);
    cfg.setSecret('twitch', 'refresh', refresh);
    tw.onValidate = async () => {
      tw.account = '2002';
      await connector().startDeviceFlow();
      await connector().pollDeviceFlow();
    };
    await expect(direct('red-o')).rejects.toThrow('non è quello del canale');
    // ora è collegato il canale 2002: la sospensione del canale 1001 non riguarda un suo riscatto, la propria sì
    await srv.sf.ctx.integrations.restart('twitch');
    await online();
    await direct('red-o', null);
    expect(tw.patches).toEqual([sent('red-o', 'FULFILLED', { broadcaster: '2002' })]);
    hold('red-o', { broadcaster: '2002' });
    await expect(direct('red-o', null)).rejects.toBeInstanceOf(RestoreHoldError);
    connector().disconnect();
    await expect(direct('red-o')).rejects.toThrow('nessun account collegato');
    expect(tw.patches).toHaveLength(1);
  });

  it('molte richieste insieme: passano solo quelle libere', async () => {
    const all = Array.from({ length: 20 }, (_, i) => `red-c${i}`);
    for (const id of all.filter((_, i) => i % 2)) hold(id);
    const out = await Promise.allSettled(all.map((id) => direct(id)));
    expect(out.map((o) => o.status)).toEqual(all.map((_, i) => (i % 2 ? 'rejected' : 'fulfilled')));
    expect(tw.patches.map((p) => p.id).sort()).toEqual(all.filter((_, i) => !(i % 2)).sort());
  });
});

describe('Percorso intero', () => {
  it('finalizzazione vera, riavvio, evento autentico e richiesta amministrativa: il sospeso resta fermo, il lavoro ordinario prosegue', async () => {
    const byEvent = await action([complete()], { ...REDEEM, maxAttempts: 2 });
    const byAdmin = await action();
    await srv.close();
    const d = new Database(join(dir, 'streamforge.db'));
    try {
      insert(d, 'community_reward_links', { id: 'link-int', platform: 'twitch', broadcaster_id: '1001', reward_id: 'rw-int', reward_title: 'Premio', kind: 'inventory', item_id: 'oggetto', quantity: 1, expires_in_sec: null, action_id: 'w-int', auto_fulfill: 1, auto_cancel: 1, enabled: 1, active_since: 1, archived_at: null, created_at: 1, updated_at: 1 });
      const row = { platform: 'twitch', broadcaster_id: '1001', reward_id: 'rw-int', link_id: 'link-int', user: 'twitch:anna', redeemed_at: 5, applied: '{"kind":"inventory","itemId":"oggetto"}', remote_status: 'unknown', remote_observed_at: null, error_code: null, created_at: 1, updated_at: 1 };
      insert(d, 'community_reward_redemptions', { ...row, redemption_id: 'int-aperto', local_status: 'received', op_id: null, remote_pending: null });
      insert(d, 'community_reward_redemptions', { ...row, redemption_id: 'int-intenzione', local_status: 'delivered', op_id: 'op-int', remote_pending: 'FULFILLED' });
      insert(d, 'community_reward_redemptions', { ...row, redemption_id: 'int-concluso', local_status: 'delivered', op_id: 'op-int-2', remote_pending: null });
      const tmp = join(dir, 'finalizzazione');
      mkdirSync(join(tmp, 'restore'), { recursive: true });
      writeFileSync(join(tmp, 'restore', 'finalize.json'), '{}');
      finalizeRestore(d, tmp, { restoreId: 'intero', stagedAt: '2026-01-02', backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', migrations: 1, binding: 'b-intero' } as RestoreIdentity, {
        log: createLogger({ level: 'silent' }), audit: new AuditLog(d), revokeSessions: () => 0, revokeBridgeDevices: () => 0, hold: (id, at) => holdChannelRewards(d, id, at),
      });
      expect(d.all<{ ref: string }>("SELECT ref FROM restore_holds WHERE restore_id = 'intero' ORDER BY ref").map((h) => h.ref)).toEqual(expect.arrayContaining(['link-int', 'twitch:1001:int-aperto', 'twitch:1001:int-intenzione']));
    } finally {
      d.close();
    }
    await open();
    await online();
    const before = [holds(), community()];
    let n = 0;
    for (const id of ['int-aperto', 'int-intenzione']) {
      redeem(id, { reward: 'rw-int' });
      n += 2; // il tentativo in più già previsto dall'azione: fallisce anche quello
      expect((await settled(byEvent, n)).slice(-2), id).toEqual([expect.objectContaining(refusal), expect.objectContaining(refusal)]);
      await manual(byAdmin, { rewardId: 'rw-int', redemptionId: id });
      expect((await settled(byAdmin, n / 2)).at(-1), id).toMatchObject(refusal);
    }
    expect(tw.patches).toEqual([]);
    redeem('int-nuovo', { reward: 'rw-int' });
    expect((await settled(byEvent, n + 1)).at(-1)!.status).toBe('done');
    await manual(byAdmin, { rewardId: 'rw-int', redemptionId: 'int-concluso' });
    expect((await settled(byAdmin, n / 2 + 1)).at(-1)!.status).toBe('done');
    expect(tw.patches).toEqual([sent('int-nuovo', 'FULFILLED', { reward: 'rw-int' }), sent('int-concluso', 'FULFILLED', { reward: 'rw-int' })]);
    expect([holds(), community()]).toEqual(before);
  }, 20_000);
});
