import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModLogEntry, StreamEvent } from '@streamforge/shared';
import { mapChatItem, pacificDay, type YouTubeConnector } from '../src/integrations/youtube/connector.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, waitUntil } from './helpers.ts';

// M3 — YouTube. The Google OAuth and YouTube Data API servers below are SIMULATED, following the
// documented request and response shapes. No Google service is contacted: these tests do not
// prove that StreamForge works with the real YouTube (see docs/M3_REPORT.md).

const CH = 'UCabcdefghijklmnopqrstuv'; // 24-char channel id of a viewer

interface Google {
  http: Server;
  port: number;
  requests: { method: string; path: string; body: unknown; auth?: string }[];
  pending: unknown[];
  pollingMs: number;
  offline: boolean;
  quotaExceeded: boolean;
  liveChats: boolean;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const t = Buffer.concat(chunks).toString();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return Object.fromEntries(new URLSearchParams(t));
  }
}

async function googleMock(): Promise<Google> {
  const g = { requests: [], pending: [], pollingMs: 60_000, offline: false, quotaExceeded: false, liveChats: true } as unknown as Google;
  let page = 0;
  let polled = 0;
  g.http = createServer(async (req, res) => {
    const b = await readBody(req);
    const url = new URL(req.url!, 'http://x');
    g.requests.push({ method: req.method!, path: url.pathname + url.search, body: b, auth: req.headers.authorization });
    const json = (code: number, o: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    const f = (b ?? {}) as Record<string, string>;
    if (url.pathname === '/oauth/device/code') return json(200, { device_code: 'gdev', user_code: 'WXYZ-1234', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 });
    if (url.pathname === '/oauth/token') {
      if (f.client_secret !== 'segreto-del-client') return json(401, { error: 'invalid_client' });
      if (f.grant_type === 'refresh_token') return json(200, { access_token: 'gtok2' });
      return polled++ === 0 ? json(428, { error: 'authorization_pending' }) : json(200, { access_token: 'gtok1', refresh_token: 'gref1' });
    }
    if (url.pathname === '/oauth/revoke') return json(200, {});
    if (!['Bearer gtok1', 'Bearer gtok2'].includes(req.headers.authorization ?? '')) return json(401, { error: { message: 'Invalid Credentials' } });
    if (g.quotaExceeded) return json(403, { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } });
    if (url.pathname === '/yt/channels') return json(200, { items: [{ id: 'UCowner00000000000000000', snippet: { title: 'Canale di prova' } }] });
    if (url.pathname === '/yt/liveBroadcasts') return json(200, { items: g.liveChats ? [{ snippet: { title: 'Live di prova', liveChatId: 'chat-1' } }] : [] });
    if (url.pathname === '/yt/liveChat/messages' && req.method === 'GET') {
      const items = g.pending.splice(0);
      return json(200, { items, nextPageToken: `p${++page}`, pollingIntervalMillis: g.pollingMs, ...(g.offline ? { offlineAt: new Date().toISOString() } : {}) });
    }
    if (url.pathname === '/yt/liveChat/messages' && req.method === 'POST') return json(200, { id: 'sent-1' });
    if (url.pathname === '/yt/liveChat/bans' && req.method === 'POST') return json(200, { id: 'ban-77' });
    if (req.method === 'DELETE') return (res.writeHead(204), res.end());
    return json(404, { error: { message: 'not found' } });
  });
  await new Promise<void>((r) => g.http.listen(0, '127.0.0.1', r));
  g.port = (g.http.address() as { port: number }).port;
  return g;
}

const text = (id: string, msg: string, o: { owner?: boolean; mod?: boolean; member?: boolean; channelId?: string; name?: string } = {}) => ({
  id,
  snippet: { type: 'textMessageEvent', displayMessage: msg, textMessageDetails: { messageText: msg }, publishedAt: new Date().toISOString() },
  authorDetails: { channelId: o.channelId ?? CH, displayName: o.name ?? 'Spettatore', isChatOwner: !!o.owner, isChatModerator: !!o.mod, isChatSponsor: !!o.member },
});

describe('YouTube: traduzione dei messaggi', () => {
  it('ruoli, superchat, abbonamenti; login in minuscolo, id del canale conservato', () => {
    expect(mapChatItem(text('m1', 'ciao', { mod: true, member: true }))).toMatchObject({ type: 'chat_message', sourceId: 'yt:m1', user: { id: CH, login: CH.toLowerCase(), displayName: 'Spettatore' }, message: 'ciao', data: { messageId: 'm1', roles: ['moderator', 'subscriber'], channelId: CH } });
    expect(mapChatItem({ id: 's1', snippet: { type: 'superChatEvent', superChatDetails: { amountMicros: '5000000', currency: 'EUR', userComment: 'grazie' } }, authorDetails: { channelId: CH, displayName: 'X' } })).toMatchObject({ type: 'superchat', amount: { value: 5, currency: 'EUR' }, message: 'grazie' });
    expect(mapChatItem({ id: 'x', snippet: { type: 'pollEvent' }, authorDetails: { channelId: CH } })).toBeNull();
    // Step 4.4.2: la chat letta dal connettore diventa la sessione della permanenza; senza id nessun campo.
    expect(mapChatItem(text('m2', 'ciao'), 'chat-9')!.data).toMatchObject({ liveChatId: 'chat-9' });
    expect(mapChatItem(text('m3', 'ciao'))!.data).not.toHaveProperty('liveChatId');
  });

  it('giorno di quota secondo l’ora del Pacifico', () => {
    // 2026-12-01 05:00 UTC is still 30 November in California.
    expect(pacificDay(Date.parse('2026-12-01T05:00:00Z'))).toBe('2026-11-30');
  });
});

describe('modulo YouTube (server Google simulato)', () => {
  let s: TestServer;
  let sess: Session;
  let g: Google;
  const yt = () => s.sf.ctx.integrations.get('youtube') as YouTubeConnector;

  beforeAll(async () => {
    g = await googleMock();
    process.env.SF_TEST_YOUTUBE_OAUTH_URL = `http://127.0.0.1:${g.port}/oauth`;
    process.env.SF_TEST_YOUTUBE_API_URL = `http://127.0.0.1:${g.port}/yt`;
    s = await startServer();
    sess = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
    g.http.close();
    delete process.env.SF_TEST_YOUTUBE_OAUTH_URL;
    delete process.env.SF_TEST_YOUTUBE_API_URL;
  });

  it('spento di default: nessuna rotta né connettore', async () => {
    expect((await call(s.base, sess, 'GET', '/api/v1/integrations/youtube')).status).toBe(404);
    expect(s.sf.ctx.integrations.get('youtube')).toBeNull();
    const r = await call<{ restartRequired?: boolean }>(s.base, sess, 'PUT', '/api/v1/system/modules/youtube', { enabled: true });
    expect(r.status).toBe(200);
  });

  it('acceso: device flow con client secret cifrato e mai restituito', async () => {
    // Module changes restart the server in-process: start a fresh instance on the same data.
    const dataDir = s.dataDir;
    await s.close();
    s = await startServer({ dataDir });
    sess = await login(s.base);
    expect(yt()).toBeTruthy();
    // Acceso ma non configurato: nessuna richiesta a Google e nessun timer.
    await new Promise((r) => setTimeout(r, 300));
    expect(g.requests).toEqual([]);
    expect(s.sf.ctx.scheduler.list().filter((t) => t.owner === 'youtube')).toEqual([]);
    expect((await call(s.base, sess, 'POST', '/api/v1/integrations/youtube/device')).status).toBe(400);
    expect((await call(s.base, sess, 'PUT', '/api/v1/integrations/youtube', { clientId: 'cliente-123.apps.googleusercontent.com', clientSecret: 'segreto-del-client', dailyBudget: 1_000_000, liveHours: 1 })).status).toBe(200);
    const d = await call<{ userCode: string }>(s.base, sess, 'POST', '/api/v1/integrations/youtube/device');
    expect(d.body.userCode).toBe('WXYZ-1234');
    expect(g.requests.find((r) => r.path === '/oauth/device/code')!.body).toEqual({ client_id: 'cliente-123.apps.googleusercontent.com', scope: 'https://www.googleapis.com/auth/youtube' });
    expect((await call<{ status: string }>(s.base, sess, 'POST', '/api/v1/integrations/youtube/device/poll')).body.status).toBe('pending');
    expect((await call<{ status: string; account: string }>(s.base, sess, 'POST', '/api/v1/integrations/youtube/device/poll')).body).toEqual({ status: 'authorized', account: 'Canale di prova' });
    const view = await call<Record<string, unknown>>(s.base, sess, 'GET', '/api/v1/integrations/youtube');
    expect(view.body).toMatchObject({ hasClientSecret: true, channel: 'Canale di prova', liveChatId: null });
    expect(JSON.stringify(view.body)).not.toMatch(/segreto-del-client|gtok1|gref1/);
    const enc = s.sf.ctx.db.all<{ id: string; value_enc: string }>("SELECT id, value_enc FROM integration_secrets WHERE id LIKE 'youtube:%'");
    expect(enc.map((r) => r.id).sort()).toEqual(['youtube:access', 'youtube:client_secret', 'youtube:refresh']);
    expect(enc.every((r) => !/segreto-del-client|gtok1|gref1/.test(r.value_enc))).toBe(true);
    expect(s.logs.text).not.toMatch(/segreto-del-client|gtok1|gref1/);
    // Authorised but no live chat yet: no polling at all.
    await waitUntil(() => s.sf.ctx.integrations.status('youtube') === 'connected');
    expect(g.requests.filter((r) => r.path.startsWith('/yt/liveChat/messages'))).toEqual([]);
    expect(s.sf.ctx.scheduler.list().filter((t) => t.owner === 'youtube')).toEqual([]);
  });

  it('cerca live: la prima pagina salta lo storico; i messaggi nuovi arrivano sul bus', async () => {
    g.pending.push(text('old1', 'messaggio vecchio'));
    const f = await call<{ found: boolean; title: string }>(s.base, sess, 'POST', '/api/v1/integrations/youtube/find-live');
    expect(f.body).toEqual({ found: true, title: 'Live di prova' });
    await waitUntil(() => g.requests.filter((r) => r.path.startsWith('/yt/liveChat/messages?')).length === 1);
    g.pending.push(text('new1', 'ciao a tutti', { mod: true }));
    await yt().poll();
    const events = (await call<StreamEvent[]>(s.base, sess, 'GET', '/api/v1/events?limit=50')).body.filter((e) => e.platform === 'youtube');
    expect(events.map((e) => e.message)).toEqual(['ciao a tutti']);
    expect(events[0]).toMatchObject({ type: 'chat_message', user: { login: CH.toLowerCase() }, data: { roles: ['moderator'], messageId: 'new1', liveChatId: 'chat-1' } });
    const pageReqs = g.requests.filter((r) => r.path.startsWith('/yt/liveChat/messages?'));
    expect(pageReqs.at(-1)!.path).toContain('pageToken=p1');
  });

  it('intervallo: quello chiesto dal server o più lento, per stare nel budget giornaliero', () => {
    const c = yt();
    c.setBudget(6000, 8);
    expect(c.budgetIntervalMs(5000)).toBe(24_000);
    expect(c.budgetIntervalMs(30_000)).toBe(30_000);
    c.setBudget(1_000_000, 1);
    expect(c.budgetIntervalMs(100)).toBe(2000);
  });

  it('moderazione su YouTube: timeout con l’id del canale, annulla con l’id del ban, elimina', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/moderation/settings', { mode: 'enforce' });
    await call(s.base, sess, 'POST', '/api/v1/moderation/rules', { name: 'Spam', filter: 'words', params: { terms: ['spam'] }, steps: [{ kind: 'timeout', seconds: 120 }], mode: 'enforce' });
    g.pending.push(text('bad1', 'compra spam'));
    await yt().poll();
    const log = async () => (await call<ModLogEntry[]>(s.base, sess, 'GET', '/api/v1/moderation/log')).body;
    await waitUntil(async () => (await log())[0]?.status === 'ok', 5000);
    const ban = g.requests.find((r) => r.path.startsWith('/yt/liveChat/bans') && r.method === 'POST')!;
    expect(ban.body).toEqual({ snippet: { liveChatId: 'chat-1', type: 'temporary', bannedUserDetails: { channelId: CH }, banDurationSeconds: 120 } });
    const entry = (await log())[0]!;
    const u = await call<ModLogEntry>(s.base, sess, 'POST', `/api/v1/moderation/log/${entry.id}/undo`);
    expect(u.body.status).toBe('ok');
    expect(g.requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/yt/liveChat/bans?id=ban-77' });
    const del = await call<ModLogEntry>(s.base, sess, 'POST', '/api/v1/moderation/actions', { platform: 'youtube', user: CH.toLowerCase(), action: 'delete', messageId: 'bad1' });
    expect(del.body.status).toBe('ok');
    expect(g.requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/yt/liveChat/messages?id=bad1' });
    // An unknown user cannot be resolved to a channel id: clear error, no request.
    const n = g.requests.length;
    const x = await call<ModLogEntry>(s.base, sess, 'POST', '/api/v1/moderation/actions', { platform: 'youtube', user: 'sconosciuto', action: 'timeout', seconds: 60 });
    expect(x.body).toMatchObject({ status: 'error', detail: expect.stringMatching(/non visto/) });
    expect(g.requests.length).toBe(n);
    // Warnings have no YouTube API: logged as unsupported.
    const w = await call<ModLogEntry>(s.base, sess, 'POST', '/api/v1/moderation/actions', { platform: 'youtube', user: CH.toLowerCase(), action: 'warn', reason: 'calma' });
    expect(w.body.status).toBe('unsupported');
  });

  it('fine della live: offlineAt ferma la lettura', async () => {
    const c = yt();
    c.setBudget(1_000_000, 1);
    expect(c.quota().day).toBe(pacificDay());
    await call(s.base, sess, 'POST', '/api/v1/integrations/youtube/find-live');
    g.offline = true;
    await c.poll();
    expect(c.view().liveChatId).toBeNull();
    g.offline = false;
  });
  it('quota: si ferma prima del budget e quando Google la dichiara esaurita', async () => {
    const c = yt();
    c.setBudget(1_000_000, 1);
    await call(s.base, sess, 'POST', '/api/v1/integrations/youtube/find-live');
    await waitUntil(() => c.intervalMs > 0);
    const q = c.quota();
    c.setBudget(q.used + 4, 1);
    const before = g.requests.length;
    await c.poll();
    expect(g.requests.length).toBe(before);
    expect(s.sf.ctx.integrations.status('youtube')).toBe('degraded');
    c.setBudget(1_000_000, 1);
    await call(s.base, sess, 'POST', '/api/v1/integrations/youtube/find-live');
    g.quotaExceeded = true;
    await c.poll();
    expect(s.sf.ctx.integrations.dto('youtube')!.statusDetail).toMatch(/quota/i);
    g.quotaExceeded = false;
  });

});
