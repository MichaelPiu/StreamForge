import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { TwitchConnector } from '../src/integrations/twitch/connector.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';
import { clearFailures, failWrite } from './twitch-oauth-fixtures.ts';

// Step 4.6.2c.1c — Sessione OAuth, tentativi di collegamento ed EventSub con connettore, registro e SQLite reali e un server Twitch
// SIMULATO. Le gare sono sincronizzate da `gate`: la risposta si ferma dove serve e riparte a comando, senza attese a tempo.
// Non dimostra nulla su Twitch vero.

const CLIENT = 'abcdefghijklmnopqrstuvwxyz1234';
const OTHER_CLIENT = 'zyxwvutsrqponmlkjihgfedcba9876';
type Step = 'device' | 'token' | 'refresh' | 'users' | 'validate' | 'chat' | 'subscription';
interface Seen { path: string; method: string; channel: string | null; owner: string; token: string; session: string | null }

const tw = {
  http: null as unknown as Server,
  wss: null as unknown as WebSocketServer,
  port: 0,
  n: 0,
  account: '1001',
  /** Token validi → account, e ogni token mai emesso → account. */
  valid: new Map<string, string>(),
  issued: new Map<string, string>(),
  /** I token di rinnovo valgono una volta sola, come per i client pubblici. */
  refreshable: new Map<string, string>(),
  gates: new Map<Step, { hit(): void; open: Promise<void>; skip: number }>(),
  poll: null as null | { code: number; message: string },
  fail: new Set<Step>(),
  helix: [] as Seen[],
  refreshes: 0,
  revoked: [] as string[],
  usedCodes: [] as string[],
  sockets: [] as ServerSocket[],
};
const gate = (step: Step, skip = 0) => {
  let release!: () => void;
  let hit!: () => void;
  const reached = new Promise<void>((r) => (hit = r));
  tw.gates.set(step, { hit, open: new Promise<void>((r) => (release = r)), skip });
  return { reached, release };
};
const pass = async (step: Step) => {
  const g = tw.gates.get(step);
  if (!g || g.skip-- > 0) return;
  tw.gates.delete(step);
  g.hit();
  await g.open;
};
const issue = (account: string) => {
  const n = ++tw.n;
  tw.valid.set(`tok-segreto-${n}`, account);
  tw.issued.set(`tok-segreto-${n}`, account);
  tw.issued.set(`ref-segreto-${n}`, account);
  tw.refreshable.set(`ref-segreto-${n}`, account);
  return { access_token: `tok-segreto-${n}`, refresh_token: `ref-segreto-${n}`, scope: ['channel:manage:redemptions', 'moderator:manage:warnings'] };
};
async function startTwitch(): Promise<void> {
  tw.http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString();
      const url = new URL(req.url!, 'http://x');
      const form = new URLSearchParams(raw);
      const json = (code: number, o: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      const token = (req.headers.authorization ?? '').replace(/^(Bearer|OAuth) /, '');
      const owner = tw.valid.get(token);
      if (url.pathname === '/oauth2/device') {
        const code = `dev-segreto-${++tw.n}`;
        await pass('device');
        return tw.fail.has('device') ? json(503, { message: 'errore simulato' }) : json(200, { device_code: code, user_code: code.slice(-4), verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
      }
      if (url.pathname === '/oauth2/token' && form.get('grant_type') === 'refresh_token') {
        tw.refreshes++;
        const rt = form.get('refresh_token')!;
        const account = tw.fail.has('refresh') ? undefined : tw.refreshable.get(rt);
        if (account) tw.refreshable.delete(rt);
        const reply = account ? issue(account) : null;
        await pass('refresh');
        return reply ? json(200, reply) : json(tw.fail.has('refresh') ? 503 : 400, { message: 'Invalid refresh token' });
      }
      if (url.pathname === '/oauth2/token') {
        if (tw.poll) return json(tw.poll.code, { message: tw.poll.message });
        tw.usedCodes.push(form.get('device_code')!);
        const reply = issue(tw.account);
        await pass('token');
        return json(200, reply);
      }
      if (url.pathname === '/oauth2/revoke') {
        tw.revoked.push(form.get('token')!);
        tw.valid.delete(form.get('token')!);
        return json(200, {});
      }
      if (url.pathname === '/oauth2/validate') {
        await pass('validate');
        return owner ? json(200, { user_id: owner, scopes: ['channel:manage:redemptions'] }) : json(401, { message: 'invalid access token' });
      }
      if (url.pathname === '/helix/users' && !url.searchParams.has('login')) {
        await pass('users');
        if (!owner) return json(401, { message: 'invalid token' });
        return tw.fail.has('users') ? json(500, { message: 'errore simulato' }) : json(200, { data: [{ id: owner, login: `canale${owner}`, display_name: `Canale${owner}` }] });
      }
      const body = raw ? (JSON.parse(raw) as { broadcaster_id?: string; user_id?: string; condition?: Record<string, string>; transport?: { session_id: string } }) : {};
      tw.helix.push({ path: url.pathname.replace('/helix/', ''), method: req.method!, channel: url.searchParams.get('broadcaster_id') ?? body.broadcaster_id ?? body.condition?.broadcaster_user_id ?? body.condition?.to_broadcaster_user_id ?? null, owner: owner ?? 'scaduto', token, session: body.transport?.session_id ?? null });
      if (url.pathname === '/helix/chat/messages') await pass('chat');
      if (url.pathname === '/helix/users') await pass('users');
      if (url.pathname === '/helix/eventsub/subscriptions') await pass('subscription');
      if (!owner || (tw.fail.has('chat') && url.pathname === '/helix/chat/messages')) return json(401, { message: 'invalid token' });
      return json(200, { data: [{ id: 'x1', is_sent: true, message_id: `m${++tw.n}`, title: 'R', cost: 1, is_enabled: true, is_paused: false, is_user_input_required: false }] });
    })();
  });
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  tw.port = (tw.http.address() as { port: number }).port;
  tw.wss = new WebSocketServer({ server: tw.http });
  tw.wss.on('connection', (ws, req) => {
    tw.sockets.push(ws);
    if (!req.url!.includes('silenzio')) welcome(ws, `sess-${tw.sockets.length}`);
  });
}
const welcome = (ws: ServerSocket, id: string) => ws.send(JSON.stringify({ metadata: { message_id: `w-${++tw.n}`, message_type: 'session_welcome' }, payload: { session: { id, keepalive_timeout_seconds: 60 } } }));

let srv: TestServer;
let s: Session;
let dir: string;
const connector = () => srv.sf.ctx.integrations.get('twitch') as TwitchConnector;
const cfg = () => srv.sf.modules.integrations.config;
const status = () => srv.sf.ctx.integrations.status('twitch');
const api = <T = unknown>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, `/api/v1/integrations/twitch${path}`, body);
const online = () => waitUntil(() => status() === 'connected', 8000);
const restart = () => srv.sf.ctx.integrations.restart('twitch');
const authorize = async (account: string) => {
  tw.account = account;
  await connector().startDeviceFlow();
  return connector().pollDeviceFlow();
};
/** Collegamento completo, con il riavvio che fa la rotta. */
const link = async (account: string) => {
  expect((await authorize(account)).status).toBe('authorized');
  await restart();
  await online();
};
/** Stato persistito: account, proprietario di ciascun token e, in fondo, il token attivo. */
const stored = () => {
  const [a, r] = [cfg().secret('twitch', 'access'), cfg().secret('twitch', 'refresh')];
  return { account: connector().config().userId, access: a && tw.issued.get(a), refresh: r && tw.issued.get(r) };
};
const linked = (id: string) => ({ account: id, access: id, refresh: id });
const NONE = { account: '', access: null, refresh: null };
const token = () => cfg().secret('twitch', 'access')!;
const expire = () => tw.valid.delete(token());
const chat = (message = `ciao ${++tw.n}`) => connector().invoke('chat.send', { message });
const chats = () => tw.helix.filter((h) => h.path === 'chat/messages').map((h) => `${h.channel}:${h.owner}`);
const REPLACED = 'è cambiato durante l’operazione';
/** Errore di una promessa, agganciato subito: nessun rifiuto resta senza gestore mentre la gara prosegue. */
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message);
interface Internals { run: { ws: WebSocket } | null; session: { refresh: unknown }; validate(run: unknown): Promise<void> }
const inside = () => connector() as unknown as Internals;

beforeAll(async () => {
  await startTwitch();
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
  dir = tempDir('sf-oauth-');
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
  tw.wss.close();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
beforeEach(async () => {
  clearFailures(srv.sf.ctx.db);
  Object.assign(tw, { poll: null, gates: new Map(), fail: new Set() });
  // Molti collegamenti sullo stesso host locale: il limite di 120 richieste al minuto riparte a ogni prova.
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
  if (connector().config().clientId !== CLIENT) connector().setClientId(CLIENT);
  await link('1001');
  Object.assign(tw, { helix: [], refreshes: 0, revoked: [], usedCodes: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
  // Vale per ogni prova: nessuna richiesta parte con il token di un account verso il canale di un altro.
  expect(tw.helix.filter((h) => h.channel && h.owner !== 'scaduto' && h.owner !== h.channel)).toEqual([]);
  expect(srv.logs.text).not.toMatch(/(tok|ref|dev)-segreto/);
});

/** Un messaggio con token scaduto avvia il rinnovo; la risposta di Twitch resta sospesa. */
async function renewing() {
  expire();
  const g = gate('refresh');
  const done = outcome(chat());
  await g.reached;
  return { ...g, done };
}

describe('Rinnovo e cambio di sessione', () => {
  it('risposta tardiva dopo il collegamento di un altro account, con o senza disconnessione: scartata', async () => {
    for (const cut of [true, false]) {
      const r = await renewing();
      if (cut) connector().disconnect();
      await link('2002');
      const mine = token();
      r.release();
      expect(await r.done).toContain(REPLACED);
      expect([stored(), token()]).toEqual([linked('2002'), mine]);
      expect(await outcome(chat())).toBe('ok');
      await link('1001');
    }
    expect(chats()).toEqual(['1001:scaduto', '2002:2002', '1001:scaduto', '2002:2002']);
  });

  it('risposta tardiva dopo la disconnessione: nulla ricompare, e il token tardivo non si revoca', async () => {
    const r = await renewing();
    expect((await api('POST', '/disconnect')).status).toBe(200);
    r.release();
    expect(await r.done).toContain(REPLACED);
    expect([stored(), status()]).toEqual([NONE, 'needs_auth']);
    await waitUntil(() => tw.revoked.length > 0);
    expect(tw.revoked).toHaveLength(1);
    expect(tw.valid.has(tw.revoked[0]!)).toBe(false);
    expect(await outcome(chat())).toContain('non autorizzato');
    expect(chats()).toEqual(['1001:scaduto']);
  });

  it('risposta tardiva dopo una nuova autorizzazione dello stesso account: resta quella nuova', async () => {
    const r = await renewing();
    await link('1001');
    const mine = token();
    r.release();
    expect(await r.done).toContain(REPLACED);
    expect([stored(), token()]).toEqual([linked('1001'), mine]);
  });

  it('richieste simultanee: un solo rinnovo condiviso, tutte riescono; chi arriva dopo con il token vecchio non ne avvia un altro', async () => {
    expire();
    const late = gate('chat');
    const slow = outcome(chat());
    await late.reached; // partita con il token scaduto, avrà il 401 a rinnovo concluso
    const g = gate('refresh');
    const others = [chat(), chat(), chat()].map(outcome);
    await g.reached;
    await waitUntil(() => chats().length === 4);
    g.release();
    expect(await Promise.all(others)).toEqual(['ok', 'ok', 'ok']);
    late.release();
    expect(await slow).toBe('ok');
    expect(tw.refreshes).toBe(1);
    expect(inside().session.refresh).toBeNull();
    expect(chats().filter((c) => c === '1001:1001')).toHaveLength(4);
  });

  it('rinnovo rifiutato: stesso errore per tutti, nessuna modifica; il successivo può riuscire', async () => {
    expire();
    tw.fail.add('refresh');
    const g = gate('refresh');
    const all = [chat(), chat()].map(outcome);
    await g.reached;
    await waitUntil(() => chats().length === 2);
    g.release();
    expect(await Promise.all(all)).toEqual(['Twitch: invalid token', 'Twitch: invalid token']);
    expect([tw.refreshes, chats().length, inside().session.refresh]).toEqual([1, 2, null]);
    tw.fail.clear();
    expect(await outcome(chat())).toBe('ok');
    expect([tw.refreshes, stored()]).toEqual([2, linked('1001')]);
  });

  it('401 anche dopo il rinnovo: un solo secondo invio', async () => {
    tw.fail.add('chat');
    expect(await outcome(chat())).toBe('Twitch: invalid token');
    expect([tw.refreshes, chats().length]).toEqual([1, 2]);
  });
});

describe('Tentativi di collegamento', () => {
  it('collegamento fallito mentre la sessione precedente rinnova: resta il token rinnovato, non una fotografia', async () => {
    const r = await renewing();
    const u = gate('users');
    tw.fail.add('users');
    const attempt = outcome(authorize('2002'));
    await u.reached;
    r.release();
    expect(await r.done).toBe('ok');
    const renewed = token();
    u.release();
    expect(await attempt).toContain('errore simulato');
    expect([stored(), token()]).toEqual([linked('1001'), renewed]);
    expect(await connector().pollDeviceFlow()).toEqual({ status: 'none' });
    expect(await outcome(chat())).toBe('ok');
    expect(tw.revoked).toEqual([]);
  });

  it('durante il tentativo l’account precedente continua a funzionare; dopo il successo vale il nuovo', async () => {
    const u = gate('users');
    const attempt = authorize('2002');
    await u.reached;
    expect([stored(), status()]).toEqual([linked('1001'), 'connected']);
    expect(await outcome(chat())).toBe('ok');
    // il codice vale una volta sola: un secondo controllo non lo ripresenta
    expect(await connector().pollDeviceFlow()).toEqual({ status: 'pending' });
    u.release();
    expect(await attempt).toEqual({ status: 'authorized', account: 'Canale2002' });
    expect([stored(), tw.usedCodes.length]).toEqual([linked('2002'), 1]);
  });

  it('disconnessione durante lo scambio del codice o la lettura del profilo: definitiva', async () => {
    for (const step of ['token', 'users'] as const) {
      const g = gate(step);
      const attempt = authorize('2002');
      await g.reached;
      connector().disconnect();
      g.release();
      expect(await attempt, step).toEqual({ status: 'none' });
      expect(stored(), step).toEqual(NONE);
      await link('1001');
    }
  });

  it('collegamenti sovrapposti: vale l’ultimo codice chiesto, il precedente si scarta anche se già autorizzato', async () => {
    const g = gate('users');
    const first = authorize('2002');
    await g.reached;
    tw.account = '3003';
    await connector().startDeviceFlow();
    g.release();
    expect(await first).toEqual({ status: 'pending' });
    expect(stored()).toEqual(linked('1001'));
    expect((await connector().pollDeviceFlow()).status).toBe('authorized');
    expect(stored()).toEqual(linked('3003'));
  });

  it('due richieste di codice: la prima risposta tardiva non sostituisce la seconda; una richiesta fallita chiude il tentativo', async () => {
    const g = gate('device');
    const first = outcome(connector().startDeviceFlow());
    await g.reached;
    const second = await connector().startDeviceFlow();
    g.release();
    expect(await first).toContain('superata');
    expect((await connector().pollDeviceFlow()).status).toBe('authorized');
    expect(tw.usedCodes.at(-1)!.slice(-4)).toBe(second.userCode);
    await connector().startDeviceFlow();
    tw.fail.add('device');
    expect(await outcome(connector().startDeviceFlow())).toContain('errore simulato');
    expect(await connector().pollDeviceFlow()).toEqual({ status: 'none' });
    expect(stored()).toEqual(linked('1001'));
  });

  it('in attesa, negato o scaduto: la sessione precedente non cambia', async () => {
    for (const [message, status, next] of [['authorization_pending', 'pending', 'pending'], ['access_denied', 'denied', 'none'], ['invalid device code', 'expired', 'none']]) {
      tw.poll = { code: 400, message: message! };
      expect(await authorize('2002')).toEqual({ status });
      expect(await connector().pollDeviceFlow()).toEqual({ status: next });
      expect(stored()).toEqual(linked('1001'));
    }
    expect(await outcome(chat())).toBe('ok');
  });
});

describe('Errori di persistenza', () => {
  it('collegamento: a qualunque scrittura fallisca, account e token precedenti restano validi e utilizzabili', async () => {
    const before = token();
    for (const k of [1, 2, 3]) {
      const restore = failWrite(srv.sf.ctx.db, k);
      const r = await outcome(authorize('2002'));
      restore();
      expect(r).toContain('guasto simulato');
      expect([stored(), token()]).toEqual([linked('1001'), before]);
    }
    expect(await outcome(chat())).toBe('ok');
    expect(status()).toBe('connected');
  });

  it('rinnovo: errore a tutti i richiedenti, nessun salvataggio parziale; Twitch ha già consumato il rinnovo, serve ricollegare', async () => {
    for (const k of [1, 2]) {
      const before = token();
      expire();
      const g = gate('refresh');
      const all = [chat(), chat()].map(outcome);
      await g.reached;
      await waitUntil(() => chats().length === 2);
      const restore = failWrite(srv.sf.ctx.db, k);
      g.release();
      for (const e of await Promise.all(all)) expect(e).toContain('rinnovata ma non salvata');
      restore();
      expect([stored(), token()]).toEqual([linked('1001'), before]);
      expect(await outcome(chat())).toBe('Twitch: invalid token');
      await link('1001');
      expect(await outcome(chat())).toBe('ok');
      tw.helix = [];
    }
  });

  it('disconnessione e cambio di Client ID: errore al chiamante, collegamento intatto, nessuna revoca', async () => {
    const audits = () => srv.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('integration.twitch_disconnected', 'integration.twitch_client_set')")!.n;
    const n = audits();
    for (const k of [1, 2, 3]) {
      const restore = failWrite(srv.sf.ctx.db, k);
      expect((await api('POST', '/disconnect')).status).toBe(500);
      restore();
      const again = failWrite(srv.sf.ctx.db, k);
      expect((await api('PUT', '', { clientId: OTHER_CLIENT })).status).toBe(500);
      again();
      expect([stored(), connector().config().clientId, status()]).toEqual([linked('1001'), CLIENT, 'connected']);
    }
    expect([audits(), tw.revoked]).toEqual([n, []]);
    expect(await outcome(chat())).toBe('ok');
  });
});

describe('Disconnessione, Client ID, arresto e riavvio', () => {
  it('Client ID diverso: toglie account e token insieme, supera rinnovi e tentativi, chiude EventSub', async () => {
    const r = await renewing();
    const u = gate('users');
    const attempt = authorize('2002');
    await u.reached;
    const ws = tw.sockets.at(-1)!;
    expect((await api('PUT', '', { clientId: OTHER_CLIENT })).status).toBe(200);
    expect([stored(), connector().config().clientId, status()]).toEqual([NONE, OTHER_CLIENT, 'needs_auth']);
    r.release();
    u.release();
    expect(await r.done).toContain(REPLACED);
    expect(await attempt).toEqual({ status: 'none' });
    expect(stored()).toEqual(NONE);
    await waitUntil(() => ws.readyState === ws.CLOSED);
    expect(tw.revoked).toEqual([]);
  });

  it('stesso Client ID salvato di nuovo: nulla cambia', async () => {
    const before = token();
    expect((await api('PUT', '', { clientId: CLIENT })).status).toBe(200);
    expect([stored(), token(), status()]).toEqual([linked('1001'), before, 'connected']);
  });

  it('arresto con un collegamento in corso: scartato; nessun nuovo rinnovo dopo l’arresto', async () => {
    const u = gate('users');
    const attempt = authorize('2002');
    await u.reached;
    await connector().stop();
    u.release();
    expect(await attempt).toEqual({ status: 'none' });
    expect(stored()).toEqual(linked('1001'));
    expire();
    expect(await outcome(chat())).toBe('Twitch: invalid token');
    expect(tw.refreshes).toBe(0);
    await restart();
    expect(await outcome(chat())).toBe('ok');
  });

  it('arresto con un rinnovo già inviato: il risultato appartiene alla sessione ancora valida e si salva', async () => {
    const r = await renewing();
    const old = token();
    await connector().stop();
    r.release();
    await r.done;
    expect(stored()).toEqual(linked('1001'));
    expect(token()).not.toBe(old);
  });

  it('riavvio del processo dopo un rinnovo: si riparte da account e token salvati, senza un nuovo accesso', async () => {
    expire();
    expect(await outcome(chat())).toBe('ok');
    const before = token();
    await srv.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await online();
    expect([stored(), token()]).toEqual([linked('1001'), before]);
    expect(await outcome(chat())).toBe('ok');
    expect(tw.refreshes).toBe(1);
  }, 20_000);
});

describe('Richieste legate alla sessione', () => {
  it('401 mentre si passa a un altro account: nessun secondo invio con le nuove credenziali', async () => {
    expire();
    const g = gate('chat');
    const p = outcome(chat());
    await g.reached;
    await link('2002');
    g.release();
    expect(await p).toContain(REPLACED);
    expect(chats()).toEqual(['1001:scaduto']);
    expect(tw.refreshes).toBe(0);
  });

  it('richiesta già ricevuta da Twitch prima del cambio: il suo esito viene restituito, non annullato', async () => {
    const g = gate('chat');
    const p = outcome(chat());
    await g.reached;
    await link('2002');
    g.release();
    expect(await p).toBe('ok');
    expect(chats()).toEqual(['1001:1001']);
  });

  it('azione in più passaggi: se la sessione cambia dopo il primo, il secondo non parte', async () => {
    const g = gate('users');
    const p = outcome(connector().invoke('chat.ban', { user: 'tizio' }));
    await g.reached;
    connector().disconnect();
    await authorize('2002');
    g.release();
    expect(await p).toContain(REPLACED);
    expect(tw.helix.map((h) => h.path)).toEqual(['users']);
  });

  it('operazioni esistenti: una richiesta ciascuna, canale e token della sessione, anche con un rinnovo in mezzo', async () => {
    const ops: [string, Record<string, unknown>, string[]][] = [
      ['chat.send', { message: 'x' }, ['POST chat/messages']],
      ['chat.announce', { message: 'x' }, ['POST chat/announcements']],
      ['chat.shoutout', { user: 'tizio' }, ['GET users', 'POST chat/shoutouts']],
      ['chat.timeout', { user: 'tizio', seconds: 5 }, ['GET users', 'POST moderation/bans']],
      ['chat.unban', { user: 'tizio' }, ['GET users', 'DELETE moderation/bans']],
      ['chat.warn', { user: 'tizio', reason: 'x' }, ['GET users', 'POST moderation/warnings']],
      ['chat.delete_message', { messageId: 'm' }, ['DELETE moderation/chat']],
      ['twitch.set_title', { title: 'x' }, ['PATCH channels']],
      ['twitch.set_game', { game: 'x' }, ['GET games', 'PATCH channels']],
      ['twitch.marker', {}, ['POST streams/markers']],
      ['twitch.clip', {}, ['POST clips']],
      ['twitch.redemption_status', { status: 'FULFILLED', broadcasterId: '1001', rewardId: 'r', redemptionId: 'x' }, ['PATCH channel_points/custom_rewards/redemptions']],
      ['twitch.reward_state', { rewardId: 'r' }, ['PATCH channel_points/custom_rewards']],
      ['twitch.rewards', {}, ['GET channel_points/custom_rewards', 'GET channel_points/custom_rewards']],
      ['twitch.create_reward', { title: 'x' }, ['POST channel_points/custom_rewards']],
    ];
    for (const [action, params, expected] of ops) {
      tw.helix = [];
      await connector().invoke(action, params);
      expect(tw.helix.map((h) => `${h.method} ${h.path}`), action).toEqual(expected);
      expect(tw.helix.every((h) => h.owner === '1001'), action).toBe(true);
    }
    expire();
    tw.helix = [];
    await connector().invoke('twitch.set_title', { title: 'y' });
    expect(tw.helix.map((h) => h.owner)).toEqual(['scaduto', '1001']);
  });
});

describe('EventSub', () => {
  const subs = () => tw.helix.filter((h) => h.path === 'eventsub/subscriptions');
  const redemption = (ws: ServerSocket, id: string) => ws.send(JSON.stringify({ metadata: { message_id: id, message_type: 'notification', subscription_type: 'channel.channel_points_custom_reward_redemption.add' }, payload: { event: { id: `red-${id}`, broadcaster_user_id: '1001', user_id: '9', user_login: 'anna', user_name: 'Anna', user_input: '', status: 'unfulfilled', redeemed_at: '2026-12-20T10:00:00Z', reward: { id: 'rw', title: 'Pozione', cost: 100 } } } }));
  const saved = (id: string) => srv.sf.ctx.db.all<{ source_id: string; data: string }>('SELECT source_id, data FROM events WHERE source_id = ?', [`ev:${id}`]);

  it('sottoscrizioni in creazione: si fermano alla disconnessione e non toccano lo stato della connessione nuova', async () => {
    const g = gate('subscription', 2);
    const old = tw.sockets.length;
    await restart();
    await g.reached;
    connector().disconnect();
    await link('2002');
    g.release();
    await outcome(chat());
    const mine = subs().filter((x) => x.session === `sess-${old + 1}`);
    expect(mine).toHaveLength(3);
    expect(mine.every((x) => x.owner === '1001')).toBe(true);
    expect(subs().filter((x) => x.session === `sess-${old + 2}`).every((x) => x.owner === '2002')).toBe(true);
    expect(status()).toBe('connected');
  });

  it('connessione caduta durante le sottoscrizioni: quelle rimaste si abbandonano, si riconnette con lo stesso account', async () => {
    const g = gate('subscription', 2);
    const old = tw.sockets.length;
    await restart();
    await g.reached;
    tw.sockets.at(-1)!.close();
    await waitUntil(() => status() === 'connecting' && inside().run!.ws === null);
    g.release();
    await waitUntil(() => tw.sockets.length === old + 2, 8000);
    await online();
    expect(subs().filter((x) => x.session === `sess-${old + 1}`)).toHaveLength(3);
    expect(subs().filter((x) => x.session === `sess-${old + 2}`)).toHaveLength(16);
    expect(stored()).toEqual(linked('1001'));
  }, 15_000);

  it('session_reconnect: stessa sessione OAuth, nessuna nuova sottoscrizione, nessun evento perso o doppio', async () => {
    const session = inside().session;
    const old = tw.sockets.at(-1)!;
    const n = tw.sockets.length;
    old.send(JSON.stringify({ metadata: { message_id: `r-${++tw.n}`, message_type: 'session_reconnect' }, payload: { session: { id: 'x', reconnect_url: `ws://127.0.0.1:${tw.port}/ws?silenzio` } } }));
    await waitUntil(() => tw.sockets.length === n + 1);
    const [before, twice] = [`rec-a-${tw.n}`, `rec-b-${tw.n}`];
    redemption(old, before); // il passaggio non è concluso: gli eventi arrivano ancora da qui
    redemption(old, twice);
    await waitUntil(() => saved(before).length === 1 && saved(twice).length === 1);
    const fresh = tw.sockets.at(-1)!;
    welcome(fresh, 'x');
    await online();
    await waitUntil(() => old.readyState === old.CLOSED);
    const after = `rec-c-${tw.n}`;
    redemption(fresh, twice);
    redemption(fresh, after);
    await waitUntil(() => saved(after).length === 1);
    expect(saved(twice)).toHaveLength(1);
    expect(JSON.parse(saved(after)[0]!.data)).toMatchObject({ broadcasterId: '1001', redemptionId: `red-${after}`, redeemedAt: '2026-12-20T10:00:00Z' });
    expect(subs()).toEqual([]);
    expect(inside().session).toBe(session);
  });

  it('callback di una connessione superata: né eventi, né stato, né riconnessioni', async () => {
    for (const replace of [() => connector().disconnect(), () => connector().setClientId(OTHER_CLIENT), () => authorize('2002'), () => connector().stop()]) {
      const ws = inside().run!.ws;
      const [onmessage, onclose] = [ws.onmessage!, ws.onclose!];
      await replace();
      if (connector().config().clientId !== CLIENT) connector().setClientId(CLIENT);
      await link('2002');
      const sockets = tw.sockets.length;
      const publish = vi.spyOn(srv.sf.ctx.bus, 'publish');
      for (const m of [
        { metadata: { message_id: `old-${++tw.n}`, message_type: 'notification', subscription_type: 'channel.follow' }, payload: { event: { user_id: '9', user_login: 'anna', user_name: 'Anna', broadcaster_user_id: '1001' } } },
        { metadata: { message_type: 'revocation' }, payload: { subscription: { type: 'x', status: 'authorization_revoked' } } },
        { metadata: { message_type: 'session_reconnect' }, payload: { session: { id: 'x', reconnect_url: `ws://127.0.0.1:${tw.port}/ws` } } },
        { metadata: { message_type: 'session_welcome' }, payload: { session: { id: 'vecchia' } } },
      ]) onmessage.call(ws, { data: JSON.stringify(m) } as MessageEvent);
      onclose.call(ws, { code: 1006 } as CloseEvent);
      expect([status(), publish.mock.calls.length, inside().run!.ws !== ws]).toEqual(['connected', 0, true]);
      expect(await outcome(chat())).toBe('ok');
      expect([tw.sockets.length, subs().filter((x) => x.session === 'vecchia')]).toEqual([sockets, []]);
      publish.mockRestore();
      await link('1001');
      (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
    }
  }, 20_000);

  it('controllo orario di una connessione superata: nessuno stato né rinnovo; per quella corrente rinnova o segnala', async () => {
    const run = inside().run;
    expire();
    const g = gate('validate');
    const p = inside().validate(run);
    await g.reached;
    await link('2002');
    g.release();
    await p;
    expect([status(), tw.refreshes, stored()]).toEqual(['connected', 0, linked('2002')]);
    expire();
    await inside().validate(inside().run);
    expect([status(), tw.refreshes, stored()]).toEqual(['connected', 1, linked('2002')]);
    expire();
    tw.refreshable.clear();
    await inside().validate(inside().run);
    expect(status()).toBe('needs_auth');
  });
});
