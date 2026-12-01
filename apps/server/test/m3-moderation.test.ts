import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import type { ModLogEntry, ModRule, ModSettings, ModTestResult, StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { createLogger, LogRing } from '../src/core/logger.ts';
import { ModerationEngine, STALE_MS, type ChatAction, type ModerationPorts } from '../src/modules/moderation/engine.ts';
import { checkFilter, findHosts, normalize } from '../src/modules/moderation/filters.ts';
import { MODERATION_MIGRATIONS, ModerationStore } from '../src/modules/moderation/store.ts';
import { cleanRule } from '../src/modules/moderation/module.ts';
import { mapNotification } from '../src/integrations/twitch/connector.ts';
import { LogCapture, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// M3 — Chat & Moderation. Automatic tests; the Twitch server below is SIMULATED (documented
// Helix and EventSub shapes): these tests do not prove anything against the real Twitch.

// --- Pure filters ---------------------------------------------------------------------
describe('normalizzazione e filtri', () => {
  const view = (text: string, extra: Partial<Parameters<typeof checkFilter>[2]> = {}) => ({ text, normalized: normalize(text), emotes: 0, history: [], now: 1_000_000, permitted: false, ...extra });

  it('normalizza maiuscole, accenti, sostituzioni dentro le parole, lettere ripetute', () => {
    expect(normalize('CiÀÀÀooo  Mondo')).toBe('ciaaoo mondo');
    expect(normalize('h3ll0 w0rld')).toBe('hello world');
    expect(normalize('nel 2024 alle 10:30')).toBe('nel 2024 alle 10:30');
    expect(normalize('ｆｕｌｌｗｉｄｔｈ')).toBe('fullwidth');
  });

  it('parole vietate: evasioni comuni, parola intera, eccezioni', () => {
    const p = { terms: ['brutto'], wholeWord: true, exceptions: [] };
    expect(checkFilter('words', p, view('sei BRÜTTO'))).toMatch(/brutto/);
    expect(checkFilter('words', p, view('sei br.u.t.t.o'))).toMatch(/brutto/);
    expect(checkFilter('words', p, view('sei b r u t t o'))).toMatch(/brutto/);
    expect(checkFilter('words', p, view('sei bruttissimo'))).toBeNull();
    expect(checkFilter('words', { terms: ['ass'], wholeWord: false, exceptions: ['assassino'] }, view('un assassino'))).toBeNull();
    expect(checkFilter('words', { terms: [], wholeWord: true }, view('qualsiasi'))).toBeNull();
  });

  it('link: URL, domini nudi e con punti spaziati, domini consentiti e sottodomini, permesso', () => {
    expect(findHosts('vai su https://evil.com/x e www.foo.net')).toEqual(['evil.com', 'foo.net']);
    expect(findHosts('scrivi evil . com ora')).toEqual(['evil.com']);
    const p = { allowDomains: ['twitch.tv'] };
    expect(checkFilter('links', p, view('guarda clips.twitch.tv/abc'))).toBeNull();
    expect(checkFilter('links', p, view('guarda evil.com'))).toMatch(/evil\.com/);
    expect(checkFilter('links', p, view('guarda evil.com', { permitted: true }))).toBeNull();
    expect(checkFilter('links', p, view('versione 1.2.3 e ore 10.30'))).toBeNull();
  });

  it('maiuscole, simboli, lunghezza, emote, menzioni', () => {
    expect(checkFilter('caps', { minLetters: 15, percent: 70 }, view('QUESTO È UN MESSAGGIO URLATO'))).toMatch(/maiuscole/);
    expect(checkFilter('caps', { minLetters: 15, percent: 70 }, view('OK VA BENE'))).toBeNull();
    expect(checkFilter('symbols', { minChars: 10, percent: 50 }, view('!!!!!!!!!!!!ciao'))).toMatch(/simboli/);
    expect(checkFilter('length', { max: 10 }, view('a'.repeat(11)))).toMatch(/11 caratteri/);
    expect(checkFilter('emotes', { max: 3 }, view('x', { emotes: 4 }))).toMatch(/4 emote/);
    expect(checkFilter('mentions', { max: 2 }, view('@a @b @c ciao'))).toMatch(/3 menzioni/);
  });

  it('flood e ripetizioni contano solo la finestra', () => {
    const hist = [0, 1, 2, 3, 4].map((i) => ({ at: 1_000_000 - i * 1000, normalized: 'ciao' }));
    expect(checkFilter('flood', { messages: 6, seconds: 10 }, view('x', { history: hist }))).toMatch(/6 messaggi/);
    expect(checkFilter('flood', { messages: 6, seconds: 3 }, view('x', { history: hist }))).toBeNull();
    expect(checkFilter('repeat', { times: 3, seconds: 60 }, view('Ciao', { history: hist.slice(0, 2) }))).toMatch(/3 volte/);
    expect(checkFilter('repeat', { times: 3, seconds: 60 }, view('altro', { history: hist }))).toBeNull();
  });

  it('regex: pattern rischiosi rifiutati al salvataggio', () => {
    expect(checkFilter('regex', { pattern: 'free\\s+v-?bucks' }, view('FREE vbucks qui'))).toBe('pattern');
    expect(() => cleanRule({ name: 'x', filter: 'regex', params: { pattern: '(a+)+$' }, steps: [{ kind: 'delete' }] }, 'r', null)).toThrow(/rischioso/);
    expect(() => cleanRule({ name: 'x', filter: 'words', params: { terms: ['a'] }, steps: [{ kind: 'ban' }] }, 'r', null)).toThrow(/confermata/);
    const r = cleanRule({ name: 'x', filter: 'words', params: { terms: ['a'] }, steps: [{ kind: 'ban' }], confirmBan: true, mode: 'enforce' }, 'r', null);
    expect(r.steps).toEqual([{ kind: 'ban' }]);
    // Senza mode esplicito una regola nuova parte in osservazione.
    expect(cleanRule({ name: 'x', filter: 'caps', steps: [{ kind: 'delete' }] }, 'r', null).mode).toBe('observe');
  });

  it('Twitch: il numero di emote arriva dai frammenti EventSub', () => {
    const ev = mapNotification('channel.chat.message', { chatter_user_id: '5', chatter_user_login: 'v', chatter_user_name: 'V', message_id: 'm', message: { text: 'Kappa Kappa ciao', fragments: [{ type: 'emote' }, { type: 'text' }, { type: 'emote' }, { type: 'text' }] } }, 'ev:1', '1');
    expect(ev?.data).toMatchObject({ emotes: 2 });
  });
});

// --- Engine with fake ports ----------------------------------------------------------------
interface Harness {
  engine: ModerationEngine;
  store: ModerationStore;
  db: Database;
  calls: { platform: string; action: ChatAction; params: Record<string, unknown> }[];
  published: { type: string; data: Record<string, unknown> }[];
  audits: string[];
  caps: Record<string, string[]>;
  fail: { status?: number; times: number } | null;
  clock: { t: number };
}

let dirs: string[] = [];
function harness(): Harness {
  const dir = tempDir();
  dirs.push(dir);
  const db = new Database(join(dir, 'm.db'));
  for (const m of MODERATION_MIGRATIONS) db.exec(m.sql);
  const store = new ModerationStore(db);
  const h = { calls: [], published: [], audits: [], caps: { twitch: ['chat.delete_message', 'chat.warn', 'chat.timeout', 'chat.ban', 'chat.unban'] }, fail: null, clock: { t: Date.parse('2026-12-01T12:00:00Z') } } as unknown as Harness;
  const ports: ModerationPorts = {
    capabilities: (p) => h.caps[p] ?? [],
    invoke: async (platform, action, params) => {
      h.calls.push({ platform, action, params });
      if (h.fail && h.fail.times > 0) {
        h.fail.times--;
        throw Object.assign(new Error(`HTTP ${h.fail.status}`), { status: h.fail.status });
      }
      return action === 'chat.ban' && platform === 'youtube' ? { banId: 'ban-1' } : {};
    },
    publish: (e) => h.published.push({ type: e.type, data: e.data }),
    notify: () => undefined,
    audit: (a) => h.audits.push(a),
  };
  const engine = new ModerationEngine({ store, ports, log: createLogger({ level: 'silent', destination: new LogCapture(), ring: new LogRing() }), now: () => h.clock.t });
  return Object.assign(h, { engine, store, db });
}

let seq = 0;
function chat(h: Harness, text: string, o: { login?: string; roles?: string[]; platform?: string; test?: boolean; ageMs?: number; isBot?: boolean; emotes?: number } = {}): StreamEvent {
  const login = o.login ?? 'viewer1';
  return {
    id: `E${String(++seq).padStart(6, '0')}`,
    platform: (o.platform ?? 'twitch') as StreamEvent['platform'],
    type: 'chat_message',
    sourceId: `s${seq}`,
    occurredAt: new Date(h.clock.t).toISOString(),
    receivedAt: new Date(h.clock.t - (o.ageMs ?? 0)).toISOString(),
    user: { id: login, login, displayName: login.toUpperCase() },
    amount: null,
    message: text,
    data: { messageId: `msg${seq}`, roles: o.roles ?? ['viewer'], ...(o.isBot ? { isBot: true } : {}), emotes: o.emotes ?? 0 },
    test: o.test ?? false,
  };
}

const rule = (h: Harness, r: Partial<ModRule> & Pick<ModRule, 'filter'>): ModRule =>
  h.store.saveRule({ id: r.id ?? `R${++seq}`, name: r.name ?? r.filter, enabled: true, params: {}, mode: 'enforce', steps: [{ kind: 'delete' }], windowSec: 600, exemptRoles: [], platforms: [], priority: 0, reason: '', createdAt: 'x', updatedAt: 'x', ...r });
const enforce = (h: Harness, s: Partial<ModSettings> = {}) => h.store.saveSettings({ mode: 'enforce', ...s });
const settle = () => new Promise((r) => setTimeout(r, 20));
const logs = (h: Harness): ModLogEntry[] => h.store.log({ limit: 500 });

describe('motore di moderazione (porte simulate)', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterAll(() => {
    for (const d of dirs) cleanup(d);
    dirs = [];
  });

  it('impostazione iniziale: osservazione, nessuna azione inviata, registro ed evento sì', async () => {
    expect(h.store.settings()).toMatchObject({ mode: 'observe', breakerPerMinute: 20, maxAutoTimeoutSec: 600, exemptVip: true, trippedAt: null });
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    h.engine.onEvent(chat(h, 'compra spam'));
    await settle();
    expect(h.calls).toEqual([]);
    expect(logs(h)[0]).toMatchObject({ mode: 'observe', status: 'skipped', action: 'delete' });
    expect(h.published[0]).toMatchObject({ type: 'moderation_match', data: { mode: 'observe', applied: false, modAction: 'delete', sourcePlatform: 'twitch' } });
  });

  it('nessuna scrittura né evento per un messaggio che non corrisponde', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    const before = h.db.get<{ n: number }>('SELECT total_changes() AS n')!.n;
    for (let i = 0; i < 50; i++) h.engine.onEvent(chat(h, `messaggio normale ${i}`, { login: `u${i}` }));
    await settle();
    expect(h.db.get<{ n: number }>('SELECT total_changes() AS n')!.n).toBe(before);
    expect(h.published).toEqual([]);
    expect(h.engine.messagesSeen).toBe(50);
  });

  it('una regola in osservazione non agisce anche con la modalità globale applicata', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] }, mode: 'observe' });
    h.engine.onEvent(chat(h, 'spam'));
    await settle();
    expect(h.calls).toEqual([]);
    expect(logs(h)[0]!.detail).toMatch(/osservazione/);
  });

  it('applicata: elimina il messaggio tramite l’adapter della piattaforma', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] }, reason: 'niente spam' });
    const e = chat(h, 'spam qui');
    h.engine.onEvent(e);
    await waitUntil(() => logs(h)[0]?.status === 'ok');
    expect(h.calls).toEqual([{ platform: 'twitch', action: 'chat.delete_message', params: { messageId: e.data.messageId } }]);
    expect(h.published[0]!.data).toMatchObject({ mode: 'enforce', applied: true });
  });

  it('scala delle azioni con infrazioni nella finestra, tetto al timeout automatico', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] }, steps: [{ kind: 'delete' }, { kind: 'timeout', seconds: 60 }, { kind: 'timeout', seconds: 3600 }], windowSec: 600 });
    for (let i = 0; i < 3; i++) {
      h.engine.onEvent(chat(h, 'spam'));
      h.clock.t += 1000;
    }
    await waitUntil(() => h.calls.length === 3);
    expect(h.calls.map((c) => [c.action, c.params.seconds])).toEqual([
      ['chat.delete_message', undefined],
      ['chat.timeout', 60],
      ['chat.timeout', 600],
    ]);
    expect(logs(h)[0]!.detail).toMatch(/ridotto al massimo automatico/);
    // Fuori dalla finestra le infrazioni decadono: si riparte dal primo passo.
    h.clock.t += 601_000;
    h.engine.onEvent(chat(h, 'spam'));
    await waitUntil(() => h.calls.length === 4);
    expect(h.calls[3]!.action).toBe('chat.delete_message');
  });

  it('vince il passo più severo; le altre corrispondenze restano nel registro', async () => {
    enforce(h);
    rule(h, { filter: 'caps', params: { minLetters: 5, percent: 70 }, steps: [{ kind: 'delete' }] });
    rule(h, { filter: 'words', params: { terms: ['spam'] }, steps: [{ kind: 'timeout', seconds: 30 }] });
    h.engine.onEvent(chat(h, 'SPAM SPAM SPAM'));
    await waitUntil(() => h.calls.length === 1);
    expect(h.calls[0]).toMatchObject({ action: 'chat.timeout', params: { seconds: 30 } });
    const l = logs(h);
    expect(l).toHaveLength(2);
    expect(l.find((x) => x.filter === 'caps')!.detail).toMatch(/più severa/);
  });

  it('esenzioni: broadcaster, moderatori, VIP (impostazione), ruoli esentati dalla regola', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] }, exemptRoles: ['subscriber'] });
    for (const roles of [['broadcaster'], ['moderator'], ['vip'], ['subscriber']]) h.engine.onEvent(chat(h, 'spam', { roles }));
    await settle();
    expect(h.calls).toEqual([]);
    enforce(h, { exemptVip: false });
    h.engine.onEvent(chat(h, 'spam', { roles: ['vip'] }));
    await waitUntil(() => h.calls.length === 1);
  });

  it('livelli di fiducia: esente, fidato (salta link ma non parole), bloccato', async () => {
    enforce(h);
    rule(h, { filter: 'links', params: { allowDomains: [] } });
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    h.store.setUser({ platform: 'twitch', login: 'amico', trust: 'trusted' }, 'test');
    h.store.setUser({ platform: 'twitch', login: 'vip2', trust: 'exempt' }, 'test');
    h.store.setUser({ platform: 'twitch', login: 'troll', trust: 'blocked' }, 'test');
    expect(h.engine.evaluate(chat(h, 'vedi evil.com', { login: 'amico' }), false).matches).toEqual([]);
    expect(h.engine.evaluate(chat(h, 'spam', { login: 'amico' }), false).matches).toHaveLength(1);
    expect(h.engine.evaluate(chat(h, 'spam evil.com', { login: 'vip2' }), false).exempt).toMatch(/esente/);
    const r = h.engine.evaluate(chat(h, 'ciao a tutti', { login: 'troll' }), false);
    expect(r.decision).toMatchObject({ filter: 'blocked', step: { kind: 'delete' } });
  });

  it('eventi di prova, messaggi di StreamForge e messaggi vecchi non producono azioni', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    h.engine.onEvent(chat(h, 'spam', { test: true }));
    h.engine.onEvent(chat(h, 'spam', { isBot: true }));
    h.engine.onEvent(chat(h, 'spam', { ageMs: STALE_MS + 1000 }));
    await settle();
    expect(h.calls).toEqual([]);
    // L'evento di prova è valutato e registrato, mai applicato.
    expect(logs(h)).toHaveLength(1);
    expect(logs(h)[0]!.detail).toMatch(/evento di prova/);
  });

  it('interruttore di sicurezza: oltre il limite torna in osservazione e scrive l’audit', async () => {
    enforce(h, { breakerPerMinute: 3 });
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    for (let i = 0; i < 6; i++) h.engine.onEvent(chat(h, 'spam', { login: `u${i}` }));
    await waitUntil(() => h.calls.length === 3);
    await settle();
    expect(h.calls).toHaveLength(3);
    expect(h.store.settings()).toMatchObject({ mode: 'observe' });
    expect(h.store.settings().trippedAt).not.toBeNull();
    expect(h.audits).toEqual(['moderation.breaker_tripped']);
    expect(h.engine.breakerTrips).toBe(1);
    expect(logs(h).filter((l) => /interruttore/.test(l.detail ?? ''))).toHaveLength(1);
  });

  it('ripiego su un’azione supportata e "non supportato" registrato', async () => {
    enforce(h, { maxAutoTimeoutSec: 300 });
    h.caps.youtube = ['chat.delete_message', 'chat.timeout'];
    rule(h, { filter: 'words', params: { terms: ['spam'] }, steps: [{ kind: 'ban' }] });
    rule(h, { filter: 'words', params: { terms: ['avviso'] }, steps: [{ kind: 'warn' }] });
    h.engine.onEvent(chat(h, 'spam', { platform: 'youtube' }));
    await waitUntil(() => logs(h)[0]?.status === 'ok');
    expect(h.calls[0]).toMatchObject({ platform: 'youtube', action: 'chat.timeout', params: { seconds: 300 } });
    expect(logs(h)[0]!.detail).toMatch(/non supporta «ban»/);
    h.engine.onEvent(chat(h, 'avviso', { platform: 'youtube', login: 'altro' }));
    await waitUntil(() => logs(h)[0]?.status === 'unsupported');
    expect(h.calls).toHaveLength(1);
  });

  it('429 dalla piattaforma: ritenta con attesa limitata, poi riesce', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    h.fail = { status: 429, times: 1 };
    h.engine.onEvent(chat(h, 'spam'));
    await waitUntil(() => logs(h)[0]?.status === 'ok', 5000);
    expect(h.calls).toHaveLength(2);
  });

  it('errore definitivo registrato con il messaggio della piattaforma', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    h.fail = { status: 403, times: 5 };
    h.engine.onEvent(chat(h, 'spam'));
    await waitUntil(() => logs(h)[0]?.status === 'error');
    expect(logs(h)[0]!.detail).toBe('HTTP 403');
    expect(h.calls).toHaveLength(1);
  });

  it('annulla: revoca un timeout applicato, una sola volta; YouTube conserva l’id del ban', async () => {
    const t = await h.engine.manual({ platform: 'twitch', login: 'viewer1', step: { kind: 'timeout', seconds: 600 }, actor: 'admin' });
    expect(t).toMatchObject({ status: 'ok', mode: 'manual', seconds: 600, actor: 'admin' });
    const u = await h.engine.undo(t.id, 'admin');
    expect(u).toMatchObject({ action: 'unban', status: 'ok' });
    expect(h.store.logEntry(t.id)!.undoneBy).toBe(u.id);
    await expect(h.engine.undo(t.id, 'admin')).rejects.toThrow(/Già annullato/);
    h.caps.youtube = ['chat.ban', 'chat.unban'];
    const b = await h.engine.manual({ platform: 'youtube', login: 'x', step: { kind: 'ban' }, actor: 'admin' });
    await h.engine.undo(b.id, 'admin');
    expect(h.calls.at(-1)).toMatchObject({ platform: 'youtube', action: 'chat.unban', params: { ref: 'ban-1' } });
  });

  it('permesso temporaneo per i link e azzeramento delle infrazioni', async () => {
    rule(h, { filter: 'links', params: { allowDomains: [] } });
    expect(h.engine.evaluate(chat(h, 'evil.com'), false).matches).toHaveLength(1);
    h.engine.permit('twitch', 'viewer1', 30);
    expect(h.engine.evaluate(chat(h, 'evil.com'), false).matches).toHaveLength(0);
    h.clock.t += 31_000;
    expect(h.engine.evaluate(chat(h, 'evil.com'), false).matches).toHaveLength(1);
    h.engine.onEvent(chat(h, 'evil.com'));
    expect(h.engine.resetStrikes('twitch', 'viewer1')).toBe(1);
  });

  it('memoria limitata: lo stato per utente non cresce oltre il limite', () => {
    rule(h, { filter: 'flood', params: { messages: 100, seconds: 10 } });
    for (let i = 0; i < 10_050; i++) h.engine.onEvent(chat(h, 'x', { login: `u${i}` }));
    expect(h.engine.stateSize().users).toBe(10_000);
  });

  it('pulizia del registro oltre 90 giorni', () => {
    h.store.addLog({ platform: 'twitch', userLogin: 'a', userName: 'a', ruleId: null, ruleName: null, filter: null, action: 'log', seconds: null, mode: 'observe', status: 'skipped', detail: null, excerpt: null, eventId: null, messageId: null, actor: null });
    h.db.run("UPDATE mod_log SET at = '2020-01-01T00:00:00.000Z'");
    expect(h.store.prune()).toBe(1);
  });
});

// --- Server: API, permissions, M2 integration, simulated Twitch ------------------------------
interface Mock {
  http: Server;
  wss: WebSocketServer;
  port: number;
  requests: { method: string; path: string; body: unknown }[];
  sockets: WebSocket[];
  notify(type: string, event: Record<string, unknown>): void;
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

async function twitchMock(): Promise<Mock> {
  const requests: Mock['requests'] = [];
  const http = createServer(async (req, res) => {
    const b = await readBody(req);
    const url = new URL(req.url!, 'http://x');
    requests.push({ method: req.method!, path: url.pathname + url.search, body: b });
    const json = (code: number, o: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url.pathname === '/oauth2/device') return json(200, { device_code: 'dev1', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
    if (url.pathname === '/oauth2/token') return json(200, { access_token: 'tok1', refresh_token: 'ref1', scope: ['user:read:chat', 'moderator:manage:banned_users', 'moderator:manage:chat_messages'] });
    if (url.pathname === '/oauth2/validate') return json(200, {});
    if (req.headers.authorization !== 'Bearer tok1') return json(401, { message: 'invalid token' });
    if (url.pathname === '/helix/users') {
      const l = url.searchParams.get('login');
      return json(200, { data: [l ? { id: `id-${l}`, login: l, display_name: l } : { id: '1001', login: 'streamer', display_name: 'Streamer' }] });
    }
    if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
    if (url.pathname.startsWith('/helix/moderation/')) return req.method === 'DELETE' ? (res.writeHead(204), res.end()) : json(200, { data: [{}] });
    if (url.pathname === '/helix/chat/messages') return json(200, { data: [{ message_id: 'sent', is_sent: true }] });
    return json(404, { message: 'not found' });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as { port: number }).port;
  const wss = new WebSocketServer({ server: http, path: '/ws' });
  const sockets: WebSocket[] = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ metadata: { message_id: 'w1', message_type: 'session_welcome' }, payload: { session: { id: 'sess1', keepalive_timeout_seconds: 10 } } }));
  });
  let n = 0;
  return {
    http,
    wss,
    port,
    requests,
    sockets,
    notify(type, event) {
      for (const ws of sockets) ws.send(JSON.stringify({ metadata: { message_id: `m3-${++n}`, message_type: 'notification', subscription_type: type }, payload: { subscription: { type }, event } }));
    },
  };
}

describe('moderazione nel server (Twitch simulato)', () => {
  let s: TestServer;
  let sess: Session;
  let tw: Mock;
  let nmsg = 0;
  const say = (login: string, text: string, badges: string[] = []) =>
    tw.notify('channel.chat.message', { chatter_user_id: `id-${login}`, chatter_user_login: login, chatter_user_name: login, message_id: `tm${++nmsg}`, message: { text, fragments: [] }, badges: badges.map((set_id) => ({ set_id })) });
  const modLog = async () => (await call<ModLogEntry[]>(s.base, sess, 'GET', '/api/v1/moderation/log')).body;

  beforeAll(async () => {
    tw = await twitchMock();
    process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${tw.port}`;
    process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${tw.port}/helix`;
    process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${tw.port}/ws`;
    s = await startServer();
    sess = await login(s.base);
    await call(s.base, sess, 'PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' });
    await call(s.base, sess, 'POST', '/api/v1/integrations/twitch/device');
    await call(s.base, sess, 'POST', '/api/v1/integrations/twitch/device/poll');
    await waitUntil(() => tw.requests.filter((r) => r.path === '/helix/eventsub/subscriptions').length >= 16, 5000);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
    tw.wss.close();
    tw.http.close();
    delete process.env.SF_TEST_TWITCH_ID_URL;
    delete process.env.SF_TEST_TWITCH_API_URL;
    delete process.env.SF_TEST_TWITCH_EVENTSUB_URL;
  });

  it('panoramica: osservazione di default e azioni dichiarate da Twitch', async () => {
    const o = await call<{ settings: ModSettings; capabilities: Record<string, string[]> }>(s.base, sess, 'GET', '/api/v1/moderation');
    expect(o.body.settings.mode).toBe('observe');
    expect(o.body.capabilities.twitch).toEqual(['chat.delete_message', 'chat.warn', 'chat.timeout', 'chat.ban', 'chat.unban']);
    expect(o.body.capabilities.youtube).toEqual([]);
  });

  it('regole: una regola con ban richiede conferma; prova senza effetti collaterali', async () => {
    const bad = await call(s.base, sess, 'POST', '/api/v1/moderation/rules', { name: 'ban', filter: 'words', params: { terms: ['x'] }, steps: [{ kind: 'ban' }] });
    expect(bad.status).toBe(400);
    const r = await call<ModRule>(s.base, sess, 'POST', '/api/v1/moderation/rules', { name: 'Spam', filter: 'words', params: { terms: ['spam'] }, steps: [{ kind: 'delete' }, { kind: 'timeout', seconds: 60 }], mode: 'enforce' });
    expect(r.status).toBe(200);
    const t = await call<ModTestResult>(s.base, sess, 'POST', '/api/v1/moderation/test', { message: 'sp4m!', login: 'qualcuno' });
    expect(t.body.decision).toMatchObject({ ruleName: 'Spam', step: { kind: 'delete' }, mode: 'observe' });
    // La prova non registra infrazioni: una seconda prova dà ancora il primo passo.
    const t2 = await call<ModTestResult>(s.base, sess, 'POST', '/api/v1/moderation/test', { message: 'spam', login: 'qualcuno' });
    expect(t2.body.decision!.step.kind).toBe('delete');
    expect(await modLog()).toEqual([]);
  });

  it('chat Twitch reale-simulata: osservazione non chiama Helix; applicata elimina e poi dà timeout', async () => {
    const before = tw.requests.length;
    say('spammer', 'compra spam');
    await waitUntil(async () => (await modLog()).length === 1, 5000);
    expect(tw.requests.slice(before).filter((r) => r.path.startsWith('/helix/moderation'))).toEqual([]);

    expect((await call(s.base, sess, 'PUT', '/api/v1/moderation/settings', { mode: 'enforce' })).status).toBe(200);
    say('spammer', 'ancora spam');
    await waitUntil(async () => (await modLog())[0]?.status === 'ok', 5000);
    say('spammer', 'spam spam');
    await waitUntil(async () => (await modLog())[0]?.action === 'timeout' && (await modLog())[0]?.status === 'ok', 5000);
    const mod = tw.requests.filter((r) => r.path.startsWith('/helix/moderation'));
    // Prima "osservazione" (strike 1, nessuna richiesta), poi timeout 60 (strike 2), poi timeout 60 (ultimo passo).
    expect(mod[0]).toMatchObject({ method: 'POST', body: { data: { user_id: 'id-spammer', duration: 60 } } });
    expect(mod[0]!.path).toContain('/helix/moderation/bans?broadcaster_id=1001&moderator_id=1001');
  });

  it('annulla dal registro: DELETE su /moderation/bans di Helix', async () => {
    const entry = (await modLog()).find((l) => l.action === 'timeout' && l.status === 'ok')!;
    const u = await call<ModLogEntry>(s.base, sess, 'POST', `/api/v1/moderation/log/${entry.id}/undo`);
    expect(u.body).toMatchObject({ action: 'unban', status: 'ok' });
    expect(tw.requests.at(-1)).toMatchObject({ method: 'DELETE', path: expect.stringContaining('/helix/moderation/bans?broadcaster_id=1001&moderator_id=1001&user_id=id-spammer') });
    expect((await call(s.base, sess, 'POST', `/api/v1/moderation/log/${entry.id}/undo`)).status).toBe(409);
  });

  it('avviso: senza il nuovo scope chiede di ricollegare Twitch, senza chiamare Helix', async () => {
    const n = tw.requests.length;
    const w = await call<ModLogEntry>(s.base, sess, 'POST', '/api/v1/moderation/actions', { platform: 'twitch', user: 'spammer', action: 'warn', reason: 'calma' });
    expect(w.body).toMatchObject({ status: 'error', detail: expect.stringMatching(/ricollega Twitch/) });
    expect(tw.requests.slice(n).filter((r) => r.path.includes('/warnings'))).toEqual([]);
  });

  it('azioni manuali: il ban va confermato; il moderatore agisce ma non configura le regole', async () => {
    expect((await call(s.base, sess, 'POST', '/api/v1/moderation/actions', { platform: 'twitch', user: 'troll', action: 'ban' })).status).toBe(400);
    await call(s.base, sess, 'POST', '/api/v1/auth/users', { username: 'mod3', password: 'password-moderatore-3', role: 'moderator' });
    const mod = await login(s.base, 'mod3', 'password-moderatore-3');
    const b = await call<ModLogEntry>(s.base, mod, 'POST', '/api/v1/moderation/actions', { platform: 'twitch', user: 'troll', action: 'ban', reason: 'insulti', confirm: true });
    expect(b.body).toMatchObject({ action: 'ban', status: 'ok', actor: 'mod3', mode: 'manual' });
    expect((await call(s.base, mod, 'GET', '/api/v1/moderation/log')).status).toBe(200);
    expect((await call(s.base, mod, 'PUT', '/api/v1/moderation/users/twitch/troll', { trust: 'blocked' })).status).toBe(200);
    expect((await call(s.base, mod, 'POST', '/api/v1/moderation/rules', { name: 'x', filter: 'caps', steps: [{ kind: 'delete' }] })).status).toBe(403);
    expect((await call(s.base, mod, 'PUT', '/api/v1/moderation/settings', { mode: 'observe' })).status).toBe(403);
    const audit = s.sf.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'moderation.%'").map((r) => r.action);
    expect(audit).toEqual(expect.arrayContaining(['moderation.settings_changed', 'moderation.rule_created', 'moderation.undo', 'moderation.manual_ban', 'moderation.trust_changed']));
  });

  it('utente bloccato: niente comandi; il messaggio è eliminato', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/automation/commands/c-ciao', { name: 'ciao', aliases: ['!ciao'], reply: 'ciao %user%' });
    const n = tw.requests.length;
    say('troll', '!ciao');
    await waitUntil(async () => (await modLog())[0]?.filter === 'blocked' && (await modLog())[0]?.status === 'ok', 5000);
    await new Promise((r) => setTimeout(r, 200));
    const sent = tw.requests.slice(n);
    expect(sent.some((r) => r.path.startsWith('/helix/chat/messages'))).toBe(false);
    expect(sent.some((r) => r.method === 'DELETE' && r.path.includes('/helix/moderation/chat') && r.path.includes('message_id='))).toBe(true);
    // Un utente normale usa il comando.
    say('amico', '!ciao');
    await waitUntil(() => tw.requests.slice(n).some((r) => r.path.startsWith('/helix/chat/messages')), 5000);
  });

  it('M2: una regola scattata avvia un’azione con trigger "moderation_match" (azioni simulate in Prova)', async () => {
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', {
      queueId: 'default',
      name: 'contatore moderazione',
      triggers: [{ type: 'moderation_match', criteria: { modAction: 'timeout' } }],
      subActions: [{ id: 'n1', type: 'core.global_set', enabled: true, params: { name: 'ultimoModerato', value: '%userLogin% su %platform% (%ruleName%)', persisted: false } }],
    });
    expect(a.status).toBe(201);
    say('spammer2', 'spam');
    say('spammer2', 'spam di nuovo');
    await waitUntil(async () => {
      const g = await call<{ temporary: { name: string; value: unknown }[] }>(s.base, sess, 'GET', '/api/v1/automation/globals');
      return g.body.temporary.some((x) => x.name === 'ultimoModerato' && String(x.value) === 'spammer2 su twitch (Spam)');
    }, 5000);
  });

  it('i sub-action di moderazione sono simulati in Prova (nessuna chiamata a Helix)', async () => {
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', {
      queueId: 'default',
      name: 'modera',
      subActions: [
        { id: 'n1', type: 'chat.timeout', enabled: true, params: { platform: 'twitch', user: 'x', seconds: '30' } },
        { id: 'n2', type: 'moderation.set_trust', enabled: true, params: { platform: 'twitch', user: 'x', trust: 'blocked' } },
      ],
    });
    const n = tw.requests.length;
    const d = await call<{ id: string }>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.body.id}/debug`, { breakpoints: [] });
    expect(d.status).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 300));
    expect(tw.requests.slice(n).filter((r) => r.path.startsWith('/helix/moderation'))).toEqual([]);
    const users = (await call<{ login: string }[]>(s.base, sess, 'GET', '/api/v1/moderation/users')).body;
    expect(users.some((u) => u.login === 'x')).toBe(false);
  });
});

describe('modulo spento', () => {
  it('nessuna rotta, nessuna lane, nessuna politica della chat; i sub-action dicono perché', async () => {
    process.env.STREAMFORGE_DISABLED_MODULES = 'moderation';
    const s = await startServer().finally(() => delete process.env.STREAMFORGE_DISABLED_MODULES);
    try {
      const sess = await login(s.base);
      expect((await call(s.base, sess, 'GET', '/api/v1/moderation')).status).toBe(404);
      expect(s.sf.ctx.queues.get('moderation')).toBeUndefined();
      expect(s.sf.ctx.chatPolicy).toBeUndefined();
      // Le tabelle esistono comunque: riattivando il modulo i dati tornano.
      expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'mod_rules'")!.n).toBe(1);
      const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', name: 'x', subActions: [{ id: 'n1', type: 'moderation.permit_link', enabled: true, params: { user: 'a' } }] });
      const r = await call<{ id: string }>(s.base, sess, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, {});
      expect(r.status).toBeLessThan(300);
      await waitUntil(async () => {
        const runs = (await call<{ status: string; error: string | null }[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body;
        return runs.some((x) => x.status === 'failed' && /Moderazione/.test(x.error ?? ''));
      }, 5000);
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });
});
