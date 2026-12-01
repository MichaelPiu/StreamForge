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

// --- Final M3 checks (owner's list): false positives, lists, windows, escalation, observe, isolation ---
/** The ten rules of a typical live, one per filter (as in measure-moderation.mjs). */
function typicalRules(h: Harness, mode: ModRule['mode'] = 'enforce') {
  const steps: ModRule['steps'] = [{ kind: 'delete' }, { kind: 'timeout', seconds: 60 }];
  rule(h, { mode, steps, filter: 'words', params: { terms: ['spam', 'truffa', 'scam', 'idiota', 'stupido', 'bot', 'follow4follow', 'cheap viewers'], wholeWord: true } });
  rule(h, { mode, steps, filter: 'links', params: { allowDomains: ['twitch.tv', 'youtube.com', 'youtu.be'] } });
  rule(h, { mode, steps, filter: 'caps', params: { minLetters: 15, percent: 70 } });
  rule(h, { mode, steps, filter: 'symbols', params: { minChars: 15, percent: 50 } });
  rule(h, { mode, steps, filter: 'length', params: { max: 400 } });
  rule(h, { mode, steps, filter: 'emotes', params: { max: 15 } });
  rule(h, { mode, steps, filter: 'mentions', params: { max: 5 } });
  rule(h, { mode, steps, filter: 'flood', params: { messages: 6, seconds: 10 } });
  rule(h, { mode, steps, filter: 'repeat', params: { times: 3, seconds: 60 } });
  rule(h, { mode, steps, filter: 'regex', params: { pattern: 'free\\s+v-?bucks', ignoreCase: true } });
}

/** Legitimate chat that must not trigger the typical rules. */
const LEGIT = [
  'ciao a tutti!', 'GG', 'LOL', 'W', 'POG', 'ahahahahahah', 'nooooooo', 'sìììì', 'perché? è già finita?', "c'è la live domani? l'ho persa",
  'spammare è brutto, lo spamming no', 'scampato pericolo', 'truffaldino il gatto', 'robot e bottega', 'abbottonati', 'Scampia', 'assassino nel film',
  'stupidino 😄', 'idiotamente divertente', 'ore 3.30 domani', 'versione 1.2.3 uscita', 'per es. questo', 'salvato in file.txt', 'costa 3,50€', '1+1=2',
  'grazie!!!', 'wow!!', '...', '?!', 'OK OK', 'BRAVO', 'TOP', 'bella live 😀🔥🎉', 'привет всем', '你好', 'مرحبا', 'こんにちは',
  'guarda https://www.twitch.tv/streamer', 'il video è su youtube.com/watch?v=abc', 'clip: https://youtu.be/xyz', '@streamer ciao', '@a @b ciao',
  'Kappa', 'mi piace questo gioco', 'che bello questo boss', 'dai che ce la fai', 'free time stasera',
];

describe('verifiche finali M3 (porte simulate)', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('falsi positivi: messaggi legittimi (parole simili, numeri, punti, emoji, alfabeti, link consentiti) non fanno scattare le regole tipiche', async () => {
    enforce(h);
    typicalRules(h);
    const hits: string[] = [];
    LEGIT.forEach((text, i) => {
      const r = h.engine.evaluate(chat(h, text, { login: `u${i}`, emotes: text === 'Kappa' ? 1 : 0 }), false);
      if (r.matches.length) hits.push(`${text} → ${r.matches.map((m) => `${m.filter}: ${m.detail}`).join('; ')}`);
    });
    expect(hits).toEqual([]);
    // Una persona che scrive a ritmo normale (un messaggio ogni 3 s, testi diversi) non è flood né ripetizione.
    for (let i = 0; i < 12; i++) {
      h.engine.onEvent(chat(h, LEGIT[i]!, { login: 'chiacchierone' }));
      h.clock.t += 3000;
    }
    await settle();
    expect(h.calls).toEqual([]);
    expect(logs(h)).toEqual([]);
  });

  it('veri positivi: le stesse regole riconoscono le evasioni comuni', () => {
    typicalRules(h);
    const bad = ['compra spam', 'una TRUFF4', 's p a m', 'sc@m', 'vai su evil.com', 'evil . com', 'QUESTO È TUTTO MAIUSCOLO DAVVERO', '!!!!!!!!!!!!!!!!!!!!', 'free v-bucks', '@a @b @c @d @e @f'];
    for (const [i, text] of bad.entries()) expect(h.engine.evaluate(chat(h, text, { login: `b${i}` }), false).matches.length, text).toBeGreaterThan(0);
  });

  it('whitelist e blacklist: effetto immediato, rimozione, osservazione rispettata, mai ban per i bloccati', async () => {
    typicalRules(h);
    h.store.setUser({ platform: 'twitch', login: 'amica', trust: 'exempt' }, 'test');
    h.store.setUser({ platform: 'twitch', login: 'troll', trust: 'blocked' }, 'test');
    // Osservazione globale: la blacklist è registrata ma nessuna azione parte.
    h.engine.onEvent(chat(h, 'ciao', { login: 'troll' }));
    await settle();
    expect(h.calls).toEqual([]);
    expect(logs(h)[0]).toMatchObject({ filter: 'blocked', mode: 'observe', status: 'skipped' });
    // Applicata: azione per i bloccati, con il tetto del timeout automatico.
    enforce(h, { blockedAction: { kind: 'timeout', seconds: 86_400 } });
    h.engine.onEvent(chat(h, 'ciao', { login: 'troll' }));
    await waitUntil(() => h.calls.length === 1);
    expect(h.calls[0]).toMatchObject({ action: 'chat.timeout', params: { user: 'troll', seconds: 600 } });
    // La whitelist salta tutte le regole, anche per contenuti che altrimenti scatterebbero.
    expect(h.engine.evaluate(chat(h, 'compra spam su evil.com', { login: 'amica' }), false).exempt).toMatch(/esente/);
    // Rimossa dalla lista, torna "normale" subito.
    expect(h.store.deleteUser('twitch', 'amica')).toBe(true);
    expect(h.engine.evaluate(chat(h, 'compra spam', { login: 'amica' }), false).matches).toHaveLength(1);
    expect(h.store.deleteUser('twitch', 'troll')).toBe(true);
    // (testo diverso: due «ciao» sono già nello storico e un terzo sarebbe una ripetizione)
    expect(h.engine.evaluate(chat(h, 'buona serata', { login: 'troll' }), false).matches).toEqual([]);
  });

  it('escalation: per utente e per regola indipendenti, si ferma all’ultimo passo, finestre diverse per regola', async () => {
    enforce(h);
    const a = rule(h, { filter: 'words', params: { terms: ['spam'] }, steps: [{ kind: 'delete' }, { kind: 'timeout', seconds: 30 }, { kind: 'timeout', seconds: 120 }], windowSec: 600 });
    rule(h, { filter: 'links', params: { allowDomains: [] }, steps: [{ kind: 'delete' }, { kind: 'timeout', seconds: 10 }], windowSec: 60 });
    const step = (login: string, text: string) => {
      const r = h.engine.evaluate(chat(h, text, { login }), true);
      h.clock.t += 1000;
      return r.decision ? `${r.decision.step.kind}${r.decision.step.seconds ?? ''}` : null;
    };
    expect([step('anna', 'spam'), step('anna', 'spam'), step('anna', 'spam'), step('anna', 'spam')]).toEqual(['delete', 'timeout30', 'timeout120', 'timeout120']);
    // Un altro utente parte dal primo passo; un'altra regola per lo stesso utente anche.
    expect(step('bruno', 'spam')).toBe('delete');
    expect(step('anna', 'evil.com')).toBe('delete');
    // Finestra della regola dei link (60 s) scaduta: si riparte; quella delle parole (600 s) no.
    h.clock.t += 61_000;
    expect(step('anna', 'evil.com')).toBe('delete');
    expect(step('anna', 'spam')).toBe('timeout120');
    expect(a.steps.some((s) => s.kind === 'ban')).toBe(false);
  });

  it('osservazione: nessuna azione per nessun filtro né per la scala; passando ad applica la scala riparte dal primo passo', async () => {
    typicalRules(h);
    const bad = ['spam', 'evil.com', 'QUESTO È TUTTO MAIUSCOLO DAVVERO', '!!!!!!!!!!!!!!!!!!!!', 'x'.repeat(401), '@a @b @c @d @e @f', 'free vbucks'];
    for (let round = 0; round < 3; round++) for (const text of bad) h.engine.onEvent(chat(h, text, { login: 'osservato' }));
    h.engine.onEvent(chat(h, 'Kappa', { login: 'osservato', emotes: 20 }));
    await settle();
    expect(h.calls).toEqual([]);
    expect(logs(h).length).toBeGreaterThan(20);
    expect(logs(h).every((l) => l.mode === 'observe' && l.status === 'skipped')).toBe(true);
    // La scala osservata arriva al timeout…
    expect(logs(h).some((l) => l.action === 'timeout')).toBe(true);
    // …ma le infrazioni osservate non spingono la scala applicata.
    enforce(h);
    h.clock.t += 60_000;
    h.engine.onEvent(chat(h, 'spam', { login: 'osservato' }));
    await waitUntil(() => h.calls.length === 1);
    expect(h.calls[0]!.action).toBe('chat.delete_message');
  });

  it('interruttore di sicurezza: le azioni manuali restano possibili dopo che è scattato', async () => {
    enforce(h, { breakerPerMinute: 2 });
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    for (let i = 0; i < 5; i++) h.engine.onEvent(chat(h, 'spam', { login: `s${i}` }));
    await waitUntil(() => h.calls.length === 2);
    expect(h.store.settings()).toMatchObject({ mode: 'observe' });
    expect(h.store.settings().trippedAt).not.toBeNull();
    const m = await h.engine.manual({ platform: 'twitch', login: 's4', step: { kind: 'timeout', seconds: 60 }, actor: 'admin' });
    expect(m.status).toBe('ok');
    expect(h.calls).toHaveLength(3);
  });

  it('isolamento: le azioni vanno solo all’adapter della piattaforma del messaggio, mai a un’altra', async () => {
    enforce(h);
    rule(h, { filter: 'words', params: { terms: ['spam'] }, steps: [{ kind: 'timeout', seconds: 60 }] });
    h.caps.youtube = [];
    h.engine.onEvent(chat(h, 'spam', { platform: 'youtube', login: 'yt1' }));
    await waitUntil(() => logs(h)[0]?.status === 'unsupported');
    expect(h.calls).toEqual([]);
    h.caps.youtube = ['chat.timeout'];
    h.engine.onEvent(chat(h, 'spam', { platform: 'youtube', login: 'yt2' }));
    h.engine.onEvent(chat(h, 'spam', { platform: 'twitch', login: 'tw1' }));
    await waitUntil(() => h.calls.length === 2);
    expect(h.calls.map((c) => `${c.platform}:${c.params.user}`)).toEqual(['youtube:yt2', 'twitch:tw1']);
  });

  it('isolamento: una piattaforma lenta non blocca la valutazione; la coda delle azioni è limitata', async () => {
    enforce(h, { breakerPerMinute: 10_000 });
    rule(h, { filter: 'words', params: { terms: ['spam'] } });
    const pending: (() => void)[] = [];
    const ports = (h.engine as unknown as { ports: ModerationPorts }).ports;
    ports.invoke = (platform, action, params) => {
      h.calls.push({ platform, action, params });
      return new Promise((r) => pending.push(() => r({})));
    };
    const t0 = performance.now();
    for (let i = 0; i < 600; i++) h.engine.onEvent(chat(h, 'spam', { login: `p${i}` }));
    // 600 messaggi valutati e registrati subito, anche se la prima azione non è ancora tornata.
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(h.engine.messagesSeen).toBe(600);
    expect(h.calls).toHaveLength(1);
    expect(h.engine.stateSize().queued).toBe(500);
    const rejected = logs(h).filter((l) => l.status === 'error' && /coda della moderazione piena/.test(l.detail ?? ''));
    expect(rejected).toHaveLength(99);
    pending.shift()!();
    await waitUntil(() => h.calls.length === 2);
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
    // L'infrazione osservata non conta per la scala applicata: dopo il passaggio ad "applica" si parte
    // dal primo passo (elimina), poi timeout 60.
    expect(mod[0]).toMatchObject({ method: 'DELETE' });
    expect(mod[0]!.path).toContain('/helix/moderation/chat?broadcaster_id=1001&moderator_id=1001&message_id=');
    expect(mod[1]).toMatchObject({ method: 'POST', body: { data: { user_id: 'id-spammer', duration: 60 } } });
    expect(mod[1]!.path).toContain('/helix/moderation/bans?broadcaster_id=1001&moderator_id=1001');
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

  it('audit: modifiche e azioni manuali con autore; azioni reali delle automazioni con esecuzione; nulla per quelle simulate', async () => {
    const audit = () => s.sf.ctx.db.all<{ action: string; actor_type: string; actor_id: string | null; target: string | null; details: string | null }>("SELECT action, actor_type, actor_id, target, details FROM audit_log WHERE action LIKE 'moderation.%' OR action LIKE 'automation.chat_%' ORDER BY rowid");
    // Il test precedente ha eseguito chat.timeout e set_trust solo in simulazione: nessuna traccia nell'audit.
    expect(audit().filter((a) => a.target === 'twitch:x')).toEqual([]);
    // Modifiche dalla dashboard: sempre con l'utente che le ha fatte.
    const mine = audit().filter((a) => a.actor_type === 'user');
    expect(mine.length).toBeGreaterThan(3);
    expect(mine.every((a) => !!a.actor_id)).toBe(true);
    // Azioni automatiche della moderazione: nel registro con la causa, senza autore umano.
    const auto = (await modLog()).filter((l) => l.mode === 'enforce');
    expect(auto.length).toBeGreaterThan(0);
    // Ogni voce ha una causa verificabile: la regola, oppure la blacklist (livello di fiducia).
    expect(auto.filter((l) => l.actor !== null || (!l.ruleId && l.filter !== 'blocked'))).toEqual([]);
    expect(auto.some((l) => l.status === 'ok' && !!l.ruleId)).toBe(true);
    // Azioni reali di un'automazione: audit con azione ed esecuzione.
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', {
      queueId: 'default',
      name: 'modera davvero',
      subActions: [
        { id: 'n1', type: 'chat.timeout', enabled: true, params: { platform: 'twitch', user: 'AuditUser', seconds: '30', reason: 'prova' } },
        { id: 'n2', type: 'moderation.set_trust', enabled: true, params: { platform: 'twitch', user: 'AuditUser', trust: 'trusted' } },
      ],
    });
    expect((await call(s.base, sess, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, {})).status).toBeLessThan(300);
    await waitUntil(() => audit().some((x) => x.action === 'moderation.trust_changed' && x.target === 'twitch:audituser'), 5000);
    const t = audit().find((x) => x.action === 'automation.chat_timeout' && x.target === 'twitch:audituser')!;
    expect(t.actor_type).toBe('system');
    expect(JSON.parse(t.details!)).toMatchObject({ actionId: a.body.id, actionName: 'modera davvero', ok: true, seconds: 30 });
    expect(JSON.parse(t.details!).runId).toBeTruthy();
    const tr = audit().find((x) => x.action === 'moderation.trust_changed' && x.target === 'twitch:audituser')!;
    expect(JSON.parse(tr.details!)).toMatchObject({ trust: 'trusted', by: 'automation', actionId: a.body.id });
  });

  it('cooldown dei comandi con la moderazione attiva: globale e per utente invariati; un bloccato non consuma il cooldown', async () => {
    await call(s.base, sess, 'PUT', '/api/v1/automation/commands/c-glob', { name: 'glob', aliases: ['!glob'], mode: 'exact', reply: 'g %user%', globalCooldownSec: 60 });
    await call(s.base, sess, 'PUT', '/api/v1/automation/commands/c-user', { name: 'user', aliases: ['!user'], mode: 'exact', reply: 'u %user%', userCooldownSec: 60 });
    const cmds = () =>
      s.sf.ctx.db
        .all<{ type: string; data: string; user_login: string | null }>("SELECT type, data, user_login FROM events WHERE type IN ('command','command_cooldown') ORDER BY rowid")
        .map((r) => ({ type: r.type, login: r.user_login, ...(JSON.parse(r.data) as { commandId?: string; reason?: string }) }))
        .filter((x) => x.commandId === 'c-glob' || x.commandId === 'c-user');
    // Il bloccato (test precedente) prova per primo: niente comando e nessun cooldown consumato.
    say('troll', '!glob');
    await new Promise((r) => setTimeout(r, 200));
    say('primo', '!glob');
    say('secondo', '!glob');
    say('primo', '!user');
    say('primo', '!user');
    say('secondo', '!user');
    await waitUntil(() => cmds().length === 6 || cmds().length === 5, 5000);
    await new Promise((r) => setTimeout(r, 200));
    const got = cmds().map((x) => `${x.type}:${x.commandId}:${x.login}`);
    expect(got).toEqual(['command:c-glob:primo', 'command_cooldown:c-glob:secondo', 'command:c-user:primo', 'command_cooldown:c-user:primo', 'command:c-user:secondo']);
  });
});

describe('limite delle regole dall’API (MOD_LIMITS.maxRules = 200)', () => {
  let s: TestServer;
  let sess: Session;
  beforeAll(async () => {
    s = await startServer();
    sess = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });

  it('200 regole accettate; la 201ª rifiutata con HTTP 400 (POST e PUT con id nuovo) senza scritture parziali né modifiche', async () => {
    const rule = (i: number) => ({ name: `r${i}`, filter: 'words', params: { terms: [`parola${i}`] }, steps: [{ kind: 'delete' }], mode: i % 2 ? 'enforce' : 'observe' });
    for (let i = 0; i < 200; i++) {
      const r = await call<ModRule>(s.base, sess, 'POST', '/api/v1/moderation/rules', rule(i));
      expect(r.status).toBe(200);
    }
    const db = s.sf.ctx.db;
    const snapshot = () => ({
      rows: db.all<{ id: string; data: string; updated_at: string }>('SELECT id, data, updated_at FROM mod_rules ORDER BY id'),
      audit: db.all<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'moderation.%'")[0]!.n,
    });
    const before = snapshot();
    expect(before.rows).toHaveLength(200);
    const overview = async () => (await call<{ rules: ModRule[] }>(s.base, sess, 'GET', '/api/v1/moderation')).body.rules;
    const listBefore = await overview();
    expect(listBefore).toHaveLength(200);

    const post = await call<{ error: string; message: string }>(s.base, sess, 'POST', '/api/v1/moderation/rules', rule(200));
    expect(post.status).toBe(400);
    expect(post.body).toMatchObject({ error: 'invalid_input', message: 'Massimo 200 regole' });
    const put = await call<{ error: string; message: string }>(s.base, sess, 'PUT', '/api/v1/moderation/rules/nuova-201', rule(201));
    expect(put.status).toBe(400);
    expect(put.body).toMatchObject({ error: 'invalid_input', message: 'Massimo 200 regole' });

    // Nessuna scrittura: stesse righe (contenuto e data di modifica), nessuna voce di audit, stessa lista servita.
    expect(snapshot()).toEqual(before);
    expect(await overview()).toEqual(listBefore);
    expect(db.all('SELECT id FROM mod_rules WHERE id = ?', ['nuova-201'])).toEqual([]);

    // Al limite si può ancora modificare una regola esistente; eliminandone una se ne può creare un'altra.
    const id = before.rows[0]!.id;
    expect((await call(s.base, sess, 'PUT', `/api/v1/moderation/rules/${id}`, { ...rule(0), name: 'modificata' })).status).toBe(200);
    expect((await call(s.base, sess, 'DELETE', `/api/v1/moderation/rules/${id}`)).status).toBe(200);
    expect((await call(s.base, sess, 'POST', '/api/v1/moderation/rules', rule(202))).status).toBe(200);
    expect((await overview()).length).toBe(200);
  });
});

describe('modulo spento', () => {
  it('moderazione e YouTube spenti: nessuna rotta, lane, politica della chat, timer o connessione; i sub-action dicono perché', async () => {
    process.env.STREAMFORGE_DISABLED_MODULES = 'moderation,youtube';
    const s = await startServer().finally(() => delete process.env.STREAMFORGE_DISABLED_MODULES);
    try {
      const sess = await login(s.base);
      expect((await call(s.base, sess, 'GET', '/api/v1/moderation')).status).toBe(404);
      expect(s.sf.ctx.queues.get('moderation')).toBeUndefined();
      expect(s.sf.ctx.chatPolicy).toBeUndefined();
      // Nessun timer e nessuna connessione: né compiti nello scheduler né richieste in uscita, anche con chat in arrivo.
      const out0 = s.sf.ctx.outbound.stats.requests;
      for (let i = 0; i < 20; i++) s.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', sourceId: `off${i}`, user: { id: 'u', login: 'u', displayName: 'u' }, message: 'compra spam su evil.com', data: { messageId: `off${i}` } });
      await new Promise((r) => setTimeout(r, 300));
      expect(s.sf.ctx.scheduler.list().filter((t) => ['moderation', 'youtube'].includes(t.owner))).toEqual([]);
      expect(s.sf.ctx.outbound.stats.requests).toBe(out0);
      expect(s.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM mod_log')!.n).toBe(0);
      expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'moderation_match'")!.n).toBe(0);
      expect(s.sf.ctx.integrations.get('youtube')).toBeNull();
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
