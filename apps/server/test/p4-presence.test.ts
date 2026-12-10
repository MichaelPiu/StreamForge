import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, type CommunitySettings, type Platform, type PresenceSettings, type StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { ledgerHistory } from '../src/modules/automation/ledger.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { cleanSettings } from '../src/modules/community/module.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { CommunityService, dayKey } from '../src/modules/community/service.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// Step 4.4.2 — Punti per permanenza (specifica 4.4.1, decisioni W-1…W-6). Database reale, porte
// simulate. L'ora di elaborazione (clock) resta lontana da `receivedAt`: i calcoli devono usare
// solo `receivedAt`.

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 5, 17, 0, 0); // 18:00 a Roma: lontano dalla mezzanotte locale
const iso = (t: number) => new Date(t).toISOString();
const LIVE = `twitch:${T0}`;

interface SendOpts {
  platform?: Platform;
  at?: number;
  id?: string;
  message?: string;
  data?: Record<string, unknown>;
  test?: boolean;
  receivedAt?: string;
  occurredAt?: string;
}

async function setup(o: { presence?: Partial<PresenceSettings>; settings?: (s: CommunitySettings) => void; noPresence?: boolean } = {}) {
  const dir = tempDir('sf-pres-');
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS], join(dir, 'bk'));
  const clock = { t: T0 + 1000 * HOUR };
  const auto = new AutomationStore(db, () => clock.t);
  const store = new CommunityStore(db);
  const s = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  Object.assign(s.earning, { minIntervalSec: 0, ignoreRepeats: true, chatXp: 0 });
  s.presence = { ...s.presence, enabled: true, ...o.presence };
  o.settings?.(s);
  if (o.noPresence) delete (s as Partial<CommunitySettings>).presence;
  store.saveSettings(s);
  const blocked = new Set<string>();
  const ports = {
    ledger: auto.ledger,
    publish: () => {},
    blocked: (_p: string, login: string) => blocked.has(login),
    runAction: () => null,
    notify: () => {},
    audit: () => {},
    random: () => 0,
    now: () => clock.t,
  };
  const ctx = { svc: new CommunityService(store, ports) };
  let n = 0;
  const event = (type: string, login: string, o2: SendOpts = {}): StreamEvent => {
    const seq = ++n;
    const id = o2.id ?? `E${seq}`;
    const at = o2.at ?? T0;
    const platform = o2.platform ?? 'twitch';
    return {
      id,
      platform,
      type,
      sourceId: `s-${id}`,
      occurredAt: o2.occurredAt ?? iso(at),
      receivedAt: o2.receivedAt ?? iso(at),
      user: { id: login, login, displayName: login.toUpperCase() },
      amount: null,
      message: type === 'chat_message' ? (o2.message ?? `messaggio numero ${seq}`) : null,
      data: { roles: ['viewer'], ...o2.data },
      test: o2.test ?? false,
    };
  };
  const deliver = (e: StreamEvent) => (ctx.svc.onEvent(e), e);
  const chat = (login: string, at: number, o2: SendOpts = {}) => deliver(event('chat_message', login, { ...o2, at }));
  const yt = (login: string, at: number, chatId: string | null, o2: SendOpts = {}) => chat(login, at, { ...o2, platform: 'youtube', data: chatId === null ? {} : { liveChatId: chatId } });
  const online = (start = T0, o2: SendOpts = {}) => deliver(event('stream_online', 'canale', { at: start + 5000, occurredAt: iso(start), ...o2 }));
  const offline = (at: number, o2: SendOpts = {}) => deliver(event('stream_offline', 'canale', { at, ...o2 }));
  const key = (login: string, platform = 'twitch') => `${platform}:${login}`;
  const watch = (login: string, platform = 'twitch') => auto.ledger.list({ user: key(login, platform), currency: 'points', kind: 'watch' });
  const watched = (login: string, platform = 'twitch') =>
    db.get<{ s: number | null }>("SELECT SUM(delta) AS s FROM points_ledger WHERE user = ? AND kind = 'watch' AND currency = 'points'", [key(login, platform)])!.s ?? 0;
  const restart = () => (ctx.svc = new CommunityService(new CommunityStore(db), ports));
  const setPresence = (p: Partial<PresenceSettings>) => {
    const cur = store.settings();
    store.saveSettings({ ...cur, presence: { ...cur.presence, ...p } });
  };
  return { dir, db, auto, store, ctx, clock, blocked, event, deliver, chat, yt, online, offline, key, watch, watched, restart, setPresence, close: () => (db.close(), cleanup(dir)) };
}

let open: { close(): void } | null = null;
afterEach(() => {
  open?.close();
  open = null;
  vi.restoreAllMocks();
});
const use = async (o?: Parameters<typeof setup>[0]) => (open = await setup(o));

describe('impostazioni e default', () => {
  it('impostazioni salvate prima della 4.4 (senza sezione presence): default spento', async () => {
    const h = await use({ noPresence: true });
    expect(h.store.settings().presence).toEqual({ enabled: false, idleMin: 10, blockMin: 5, pointsPerBlock: 1, liveCap: 60, dailyCap: 120 });
    h.online();
    h.chat('anna', T0 + MIN);
    h.chat('anna', T0 + 6 * MIN);
    expect(h.watched('anna')).toBe(0);
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_presence')!.n).toBe(0);
  });

  it('validazione: intervalli approvati, blockMin fisso, altre sezioni intatte', () => {
    const cur = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
    const out = cleanSettings({ presence: { enabled: true, idleMin: 99, blockMin: 1, pointsPerBlock: 0, liveCap: 1e9, dailyCap: -4 } }, cur);
    expect(out.presence).toEqual({ enabled: true, idleMin: 30, blockMin: 5, pointsPerBlock: 1, liveCap: 100_000, dailyCap: 1 });
    expect(cleanSettings({ presence: { idleMin: 0, pointsPerBlock: 500 } }, cur).presence).toMatchObject({ enabled: false, idleMin: 1, pointsPerBlock: 100 });
    expect(cleanSettings({ presence: { enabled: 'sì', idleMin: '7' } }, cur).presence).toEqual(cur.presence);
    const { presence: _p, ...rest } = cleanSettings({ presence: { enabled: true } }, cur);
    const { presence: _q, ...before } = cur;
    expect(rest).toEqual(before);
    // Sezione assente: resta quella corrente.
    expect(cleanSettings({ currencyName: 'gemme' }, { ...cur, presence: { ...cur.presence, liveCap: 7 } }).presence.liveCap).toBe(7);
  });

  it('permanenza spenta: nessuna riga, punti di chat invariati (nessuna regressione)', async () => {
    const h = await use({ presence: { enabled: false } });
    h.online();
    for (let i = 1; i <= 4; i++) h.chat('anna', T0 + i * 5 * MIN);
    expect(h.watched('anna')).toBe(0);
    expect(h.auto.points(h.key('anna'))).toBe(4 * DEFAULT_COMMUNITY_SETTINGS.earning.chatPoints);
    expect(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_presence')!.n).toBe(0);
    // Lo stato della live si registra comunque: attivarla a live iniziata funziona subito.
    expect(h.store.live('twitch')).toMatchObject({ session: LIVE, started_at: T0, ended_at: null });
  });
});

describe('accumulo e confini', () => {
  it('1 punto ogni 5 minuti, carry conservato tra un messaggio e l’altro', async () => {
    const h = await use({ settings: (s) => (s.earning.enabled = false) });
    h.online();
    h.chat('anna', T0 + MIN); // ancora: nessun accredito
    expect(h.watched('anna')).toBe(0);
    h.chat('anna', T0 + 6 * MIN); // 5 min → 1
    expect(h.watched('anna')).toBe(1);
    h.chat('anna', T0 + 13 * MIN); // 7 min → 1, carry 2 min
    expect(h.watched('anna')).toBe(2);
    expect(h.store.presence(h.key('anna'))).toMatchObject({ carry_ms: 2 * MIN, session_points: 2 });
    h.chat('anna', T0 + 16 * MIN); // 2 + 3 = 5 → 1
    expect(h.watched('anna')).toBe(3);
    const rows = h.watch('anna');
    expect(rows.every((r) => r.kind === 'watch' && r.ref === LIVE && r.reason === 'Permanenza in chat')).toBe(true);
    expect(h.auto.points(h.key('anna'))).toBe(3);
    expect(h.auto.ledger.verify().ok).toBe(true);
  });

  it('pointsPerBlock: più blocchi in un solo scarto', async () => {
    const h = await use({ presence: { pointsPerBlock: 3 } });
    h.online();
    h.chat('anna', T0 + MIN);
    h.chat('anna', T0 + 11 * MIN); // 10 min = 2 blocchi × 3
    expect(h.watched('anna')).toBe(6);
  });

  it('inattività: lo scarto uguale alla soglia conta, 1 ms in più no; il carry resta', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    h.chat('anna', T0 + 11 * MIN); // esattamente 10 min
    expect(h.watched('anna')).toBe(2);
    h.chat('anna', T0 + 18 * MIN); // 7 min → 1, carry 2
    expect(h.watched('anna')).toBe(3);
    h.chat('anna', T0 + 28 * MIN + 1); // 10 min + 1 ms: niente
    expect(h.watched('anna')).toBe(3);
    expect(h.store.presence(h.key('anna'))).toMatchObject({ anchor_at: T0 + 28 * MIN + 1, carry_ms: 2 * MIN });
    h.chat('anna', T0 + 31 * MIN + 1); // carry 2 + 3 = 5 → 1
    expect(h.watched('anna')).toBe(4);
  });

  it('soglia configurabile: 1 minuto e 30 minuti', async () => {
    const h = await use({ presence: { idleMin: 1 } });
    h.online();
    h.chat('anna', T0 + MIN);
    for (let i = 2; i <= 6; i++) h.chat('anna', T0 + i * MIN); // scarti di 1 min: 5 min in tutto
    expect(h.watched('anna')).toBe(1);
    h.chat('anna', T0 + 7 * MIN + 1);
    expect(h.store.presence(h.key('anna'))!.carry_ms).toBe(0);
    h.setPresence({ idleMin: 30 });
    h.chat('anna', T0 + 37 * MIN + 1); // 30 min → 6
    expect(h.watched('anna')).toBe(7);
    h.chat('anna', T0 + 67 * MIN + 2); // 30 min + 1 ms → niente
    expect(h.watched('anna')).toBe(7);
  });
});

describe('filtri dei messaggi', () => {
  it('bot, esclusi, bloccati, comandi, ripetizioni e lunghezza minima non contano', async () => {
    const h = await use({ settings: (s) => (s.earning.excludeUsers = ['escluso']) });
    h.online();
    h.blocked.add('bloccato');
    for (const who of ['escluso', 'bloccato']) {
      h.chat(who, T0 + MIN);
      h.chat(who, T0 + 6 * MIN);
      expect(h.watched(who)).toBe(0);
    }
    h.chat('bot', T0 + MIN, { data: { isBot: true } });
    h.chat('bot', T0 + 6 * MIN, { data: { isBot: true } });
    expect(h.watched('bot')).toBe(0);
    h.chat('anna', T0 + MIN, { message: 'ciao a tutti' });
    h.chat('anna', T0 + 6 * MIN, { message: '!comando' });
    h.chat('anna', T0 + 7 * MIN, { message: 'ok' }); // sotto la lunghezza minima (3)
    h.chat('anna', T0 + 8 * MIN, { message: 'ok' });
    expect(h.store.presence(h.key('anna'))!.anchor_at).toBe(T0 + MIN);
    h.chat('anna', T0 + 9 * MIN, { message: 'eccomi qui' });
    h.chat('anna', T0 + 10 * MIN, { message: 'eccomi qui' }); // ripetizione
    expect(h.store.presence(h.key('anna'))!.anchor_at).toBe(T0 + 9 * MIN);
    expect(h.watched('anna')).toBe(1);
  });

  it('eventi di prova ignorati anche con countTestEvents', async () => {
    const h = await use({ settings: (s) => (s.earning.countTestEvents = true) });
    h.online(T0, { test: true });
    expect(h.store.live('twitch')).toBeUndefined();
    h.online();
    h.chat('anna', T0 + MIN, { test: true });
    h.chat('anna', T0 + 6 * MIN, { test: true });
    expect(h.watched('anna')).toBe(0);
    expect(h.store.presence(h.key('anna'))).toBeUndefined();
  });

  it('minIntervalSec non limita la permanenza', async () => {
    const h = await use({ settings: (s) => (s.earning.minIntervalSec = 3600) });
    h.online();
    h.chat('anna', T0 + MIN);
    h.chat('anna', T0 + 6 * MIN);
    h.chat('anna', T0 + 11 * MIN);
    expect(h.watched('anna')).toBe(2);
    // I punti di chat restano uno solo, per il loro throttling.
    expect(h.auto.ledger.list({ user: h.key('anna'), kind: 'earn', currency: 'points' })).toHaveLength(1);
  });
});

describe('sessioni Twitch', () => {
  it('prima di stream_online e dopo stream_offline niente; nessun intervallo a cavallo di due live', async () => {
    const h = await use();
    h.chat('anna', T0 - 10 * MIN);
    h.chat('anna', T0 - 4 * MIN);
    expect(h.watched('anna')).toBe(0);
    h.online();
    h.chat('anna', T0 + MIN);
    h.chat('anna', T0 + 8 * MIN); // 7 → 1, carry 2
    h.offline(T0 + 9 * MIN);
    h.chat('anna', T0 + 10 * MIN);
    expect(h.watched('anna')).toBe(1);
    const T1 = T0 + 11 * MIN;
    h.online(T1);
    h.chat('anna', T1 + MIN); // nuova sessione: ancora, carry azzerato
    expect(h.store.presence(h.key('anna'))).toMatchObject({ session: `twitch:${T1}`, carry_ms: 0, session_points: 0 });
    h.chat('anna', T1 + 4 * MIN); // 3 min: con il vecchio carry sarebbe 1
    expect(h.watched('anna')).toBe(1);
  });

  it('stream_online duplicata o più vecchia non cambia la live; stream_offline chiude solo quella aperta', async () => {
    const h = await use();
    h.online();
    h.online(T0, { id: 'dup-online' });
    expect(h.store.live('twitch')).toMatchObject({ session: LIVE, ended_at: null });
    h.online(T0 - HOUR);
    expect(h.store.live('twitch')!.session).toBe(LIVE);
    h.offline(T0 + HOUR);
    h.offline(T0 + 2 * HOUR, { id: 'off-2' });
    expect(h.store.live('twitch')!.ended_at).toBe(T0 + HOUR);
  });

  it('stream_offline perso: dopo 12 ore dall’inizio nessun accredito', async () => {
    const h = await use({ presence: { liveCap: 100_000, dailyCap: 100_000 } });
    h.online();
    const end = T0 + 12 * HOUR;
    h.chat('anna', end - 6 * MIN);
    h.chat('anna', end - MIN); // dentro: 5 min → 1
    expect(h.watched('anna')).toBe(1);
    h.chat('anna', end + 4 * MIN);
    expect(h.watched('anna')).toBe(1);
    expect(h.store.presence(h.key('anna'))!.anchor_at).toBe(end - MIN);
  });

  it('riavvio: la live e la presenza sono su disco', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    h.chat('anna', T0 + 8 * MIN);
    h.restart();
    h.chat('anna', T0 + 11 * MIN); // carry 2 + 3 = 5 → 1
    expect(h.watched('anna')).toBe(2);
  });
});

describe('sessioni YouTube', () => {
  it('senza liveChatId nessun accredito (eventi precedenti al W-1)', async () => {
    const h = await use();
    h.yt('uc1', T0, null);
    h.yt('uc1', T0 + 6 * MIN, null);
    expect(h.watched('uc1', 'youtube')).toBe(0);
    expect(h.store.presence('youtube:uc1')).toBeUndefined();
  });

  it('stesso liveChatId accumula; un id diverso è una nuova sessione', async () => {
    const h = await use();
    h.yt('uc1', T0, 'chat-A');
    h.yt('uc1', T0 + 7 * MIN, 'chat-A'); // 1, carry 2
    expect(h.watched('uc1', 'youtube')).toBe(1);
    expect(h.watch('uc1', 'youtube')[0]!.ref).toBe('youtube:chat-A');
    h.yt('uc1', T0 + 10 * MIN, 'chat-B');
    expect(h.store.presence('youtube:uc1')).toMatchObject({ session: 'youtube:chat-B', carry_ms: 0, first_at: T0 + 10 * MIN });
    h.yt('uc1', T0 + 13 * MIN, 'chat-B');
    expect(h.watched('uc1', 'youtube')).toBe(1);
  });

  it('12 ore al massimo per utente dal primo messaggio valido', async () => {
    const h = await use({ presence: { liveCap: 100_000, dailyCap: 100_000 } });
    let t = T0;
    h.yt('uc1', t, 'chat-A');
    while (t < T0 + 12 * HOUR - 5 * MIN) h.yt('uc1', (t += 5 * MIN), 'chat-A');
    const inside = h.watched('uc1', 'youtube');
    expect(inside).toBe(143);
    h.yt('uc1', T0 + 12 * HOUR + MIN, 'chat-A');
    expect(h.watched('uc1', 'youtube')).toBe(inside);
  });

  it('Twitch e YouTube sono profili separati', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    h.yt('anna', T0 + MIN, 'chat-A');
    h.chat('anna', T0 + 6 * MIN);
    h.yt('anna', T0 + 6 * MIN, 'chat-A');
    expect([h.watched('anna'), h.watched('anna', 'youtube')]).toEqual([1, 1]);
  });
});

describe('idempotenza, ordine e timestamp', () => {
  it('lo stesso evento consegnato due volte accredita una volta', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    const e = h.chat('anna', T0 + 6 * MIN);
    h.deliver(e);
    h.restart();
    h.deliver(e);
    expect(h.watched('anna')).toBe(1);
    expect(h.store.profile(h.key('anna'))!.earned).toBe(1 + 2 * DEFAULT_COMMUNITY_SETTINGS.earning.chatPoints);
  });

  it('controprova: riconsegna dopo la pulizia di community_seen → nessun accredito (ancora più avanti)', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    const e = h.chat('anna', T0 + 6 * MIN);
    h.db.run('DELETE FROM community_seen');
    h.deliver(e);
    expect(h.watched('anna')).toBe(1);
  });

  it('controprova: chiave watch già nel registro → nessun contatore incrementato', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    const e = h.event('chat_message', 'anna', { at: T0 + 6 * MIN, id: 'X1' });
    h.auto.ledger.post({ user: h.key('anna'), displayName: 'ANNA', delta: 1, kind: 'watch', idemKey: 'watch:X1' });
    const earned = h.store.profile(h.key('anna'))!.earned;
    h.deliver(e);
    expect(h.watched('anna')).toBe(1);
    expect(h.store.presence(h.key('anna'))).toMatchObject({ session_points: 0, day_points: 0, anchor_at: T0 + 6 * MIN });
    expect(h.store.profile(h.key('anna'))!.earned).toBe(earned + DEFAULT_COMMUNITY_SETTINGS.earning.chatPoints);
  });

  it('fuori ordine: nessun accredito e l’ancora non torna indietro', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + 10 * MIN);
    h.chat('anna', T0 + 4 * MIN);
    h.chat('anna', T0 + 10 * MIN, { id: 'same-time' });
    expect(h.store.presence(h.key('anna'))!.anchor_at).toBe(T0 + 10 * MIN);
    h.chat('anna', T0 + 15 * MIN);
    expect(h.watched('anna')).toBe(1);
  });

  it('fuori ordine tra sessioni: un messaggio tardivo della live precedente non riapre la sessione', async () => {
    const h = await use();
    h.yt('uc1', T0, 'chat-A');
    h.yt('uc1', T0 + 20 * MIN, 'chat-B');
    h.yt('uc1', T0 + 5 * MIN, 'chat-A');
    expect(h.store.presence('youtube:uc1')!.session).toBe('youtube:chat-B');
  });

  it('timestamp non valido: nessuno stato cambia', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    h.deliver(h.event('chat_message', 'anna', { receivedAt: 'non una data' }));
    expect(h.store.presence(h.key('anna'))!.anchor_at).toBe(T0 + MIN);
    h.deliver(h.event('stream_offline', 'canale', { receivedAt: 'boh' }));
    expect(h.store.live('twitch')!.ended_at).toBeNull();
  });

  it('usa receivedAt, non l’ora di elaborazione', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    h.clock.t += 5 * HOUR;
    h.chat('anna', T0 + 6 * MIN);
    expect(h.watched('anna')).toBe(1);
  });
});

describe('tetti', () => {
  it('tetto per live: il tempo oltre il tetto è perso, l’ancora avanza', async () => {
    const h = await use({ presence: { liveCap: 3 } });
    h.online();
    h.chat('anna', T0);
    h.chat('anna', T0 + 10 * MIN); // 2
    h.chat('anna', T0 + 20 * MIN); // 2 → solo 1 (tetto 3)
    h.chat('anna', T0 + 27 * MIN); // niente; carry solo frazione
    expect(h.watched('anna')).toBe(3);
    expect(h.store.presence(h.key('anna'))).toMatchObject({ session_points: 3, anchor_at: T0 + 27 * MIN, carry_ms: 2 * MIN });
    // Nuova live: il tetto per live riparte.
    h.online(T0 + HOUR);
    h.chat('anna', T0 + HOUR + MIN);
    h.chat('anna', T0 + HOUR + 6 * MIN);
    expect(h.watched('anna')).toBe(4);
  });

  it('tetto giornaliero tra più live e cambio di giorno locale', async () => {
    const h = await use({ presence: { liveCap: 100, dailyCap: 2 } });
    const mid = new Date(T0);
    mid.setHours(24, 0, 0, 0);
    const M = mid.getTime(); // mezzanotte locale del server
    h.online(M - 2 * HOUR);
    h.chat('anna', M - 60 * MIN);
    h.chat('anna', M - 50 * MIN); // 2
    h.chat('anna', M - 40 * MIN); // tetto giornaliero
    expect(h.watched('anna')).toBe(2);
    // Scarto a cavallo della mezzanotte: tutto al giorno del messaggio che accredita (non diviso).
    h.chat('anna', M - 5 * MIN);
    h.chat('anna', M + 5 * MIN);
    expect(h.watched('anna')).toBe(4);
    expect(h.store.presence(h.key('anna'))).toMatchObject({ day: dayKey(M + 5 * MIN), day_points: 2 });
  });

  it('entrambi i tetti raggiunti: nessuna riga; i punti di chat continuano col loro tetto', async () => {
    const h = await use({ presence: { liveCap: 1, dailyCap: 1 } });
    h.online();
    h.chat('anna', T0);
    h.chat('anna', T0 + 10 * MIN);
    h.chat('anna', T0 + 20 * MIN);
    expect(h.watch('anna')).toHaveLength(1);
    expect(h.auto.ledger.list({ user: h.key('anna'), kind: 'earn', currency: 'points' })).toHaveLength(3);
  });

  it('indipendenti dal dailyCap della chat, in entrambe le direzioni', async () => {
    const h = await use({ settings: (s) => (s.earning.dailyCap = 5) });
    h.online();
    for (let i = 0; i <= 6; i++) h.chat('anna', T0 + i * 5 * MIN);
    const earn = h.auto.ledger.list({ user: h.key('anna'), kind: 'earn', currency: 'points' }).reduce((a, r) => a + r.delta, 0);
    expect(earn).toBe(5); // tetto della chat raggiunto con il primo messaggio
    expect(h.watched('anna')).toBe(6); // la permanenza continua
    // E la permanenza non consuma il tetto della chat: un altro utente con solo chat arriva a 5.
    expect(h.auto.ledger.sumSince(h.key('anna'), 0, ['earn'])).toBe(5);
  });
});

describe('moltiplicatori, XP, quest e badge', () => {
  it('nessun moltiplicatore e nessun XP sulla permanenza', async () => {
    const h = await use({
      settings: (s) => {
        s.multipliers = { enabled: true, maxMultiplier: 10, roles: { subscriber: 5 }, windows: [{ id: 'w1', name: 'Tutto', start: 0, end: T0 + 100 * HOUR, factor: 2, sources: [] }] };
        s.earning.enabled = false;
      },
    });
    h.online();
    h.chat('anna', T0 + MIN, { data: { roles: ['subscriber'] } });
    h.chat('anna', T0 + 6 * MIN, { data: { roles: ['subscriber'] } });
    expect(h.watched('anna')).toBe(1);
    expect(h.watch('anna')[0]!.reason).toBe('Permanenza in chat');
    expect(h.store.profile(h.key('anna'))!.xp).toBe(0);
    expect(h.auto.ledger.list({ user: h.key('anna'), currency: 'xp' })).toHaveLength(0);
  });

  it('i punti di permanenza contano in earned, nelle quest e nei badge', async () => {
    const h = await use({ settings: (s) => (s.earning.enabled = false) });
    h.store.saveQuest({ id: 'q1', name: 'Resta con noi', description: '', metric: 'earned', goal: 2, period: 'daily', rewardPoints: 10, rewardXp: 0, enabled: true, startsAt: null, endsAt: null } as never);
    h.store.saveBadge({ id: 'b1', name: 'Fedele', description: '', icon: '🏅', metric: 'earned', threshold: 2, enabled: true });
    h.online();
    h.chat('anna', T0);
    h.chat('anna', T0 + 10 * MIN);
    expect(h.store.profile(h.key('anna'))!.earned).toBe(2);
    expect(h.store.userBadges(h.key('anna')).map((b) => b.badge_id)).toEqual(['b1']);
    expect(h.auto.ledger.list({ user: h.key('anna'), kind: 'reward', currency: 'points' })[0]).toMatchObject({ delta: 10, reason: 'Quest: Resta con noi' });
  });
});

describe('atomicità, verifica e storico', () => {
  it('errore del registro: tutto annullato, poi la riconsegna accredita una volta', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    const before = { pts: h.auto.points(h.key('anna')), pres: h.store.presence(h.key('anna')), earned: h.store.profile(h.key('anna'))!.earned };
    const post = h.auto.ledger.post.bind(h.auto.ledger);
    const spy = vi.spyOn(h.auto.ledger, 'post').mockImplementation((i) => {
      if (i.kind === 'watch') throw new Error('disco pieno');
      return post(i);
    });
    const e = h.event('chat_message', 'anna', { at: T0 + 6 * MIN, id: 'A1' });
    expect(() => h.deliver(e)).toThrow('disco pieno');
    expect(h.auto.points(h.key('anna'))).toBe(before.pts); // anche i punti di chat del messaggio
    expect(h.store.presence(h.key('anna'))).toEqual(before.pres);
    expect(h.store.profile(h.key('anna'))!.earned).toBe(before.earned);
    expect(h.db.get('SELECT 1 FROM community_seen WHERE event_id = ?', ['A1'])).toBeUndefined();
    spy.mockRestore();
    h.deliver(e);
    h.deliver(e);
    expect(h.watched('anna')).toBe(1);
    expect(h.auto.ledger.verify().ok).toBe(true);
  });

  it('esito non ok del registro: annullato come un errore', async () => {
    const h = await use();
    h.online();
    h.chat('anna', T0 + MIN);
    const post = h.auto.ledger.post.bind(h.auto.ledger);
    vi.spyOn(h.auto.ledger, 'post').mockImplementation((i) => (i.kind === 'watch' ? { ok: false, balance: 0, reason: 'invalid', duplicate: false } : post(i)));
    expect(() => h.chat('anna', T0 + 6 * MIN, { id: 'A2' })).toThrow();
    expect(h.store.presence(h.key('anna'))!.anchor_at).toBe(T0 + MIN);
  });

  it('verifica dei saldi e storico filtrato per «watch»', async () => {
    const h = await use();
    h.online();
    for (let i = 0; i <= 4; i++) h.chat('anna', T0 + i * 5 * MIN);
    h.yt('uc1', T0, 'chat-A');
    h.yt('uc1', T0 + 5 * MIN, 'chat-A');
    expect(h.auto.ledger.verify()).toMatchObject({ ok: true, mismatches: [] });
    const rows = ledgerHistory(h.auto.ledger, { kind: 'watch', limit: 50 });
    expect(rows.map((r) => r.kind)).toEqual(Array(5).fill('watch'));
    expect(ledgerHistory(h.auto.ledger, { kind: 'watch', user: 'youtube:uc1' })).toHaveLength(1);
    expect(ledgerHistory(h.auto.ledger, { kind: 'earn' }).every((r) => r.kind === 'earn')).toBe(true);
  });
});

// --- API: impostazioni con il server vero -------------------------------------------------
let srv: TestServer;
let s: Session;
let dir: string;
const OLD = (() => {
  const o = structuredClone(DEFAULT_COMMUNITY_SETTINGS) as Partial<CommunitySettings>;
  delete o.presence;
  o.currencyName = 'gemme';
  return o;
})();

describe('API impostazioni presence', () => {
  beforeAll(async () => {
    dir = tempDir('sf-p442-');
    const first = await startServer({ dataDir: dir });
    await first.close();
    const d = new Database(join(dir, 'streamforge.db'));
    d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
    d.run('INSERT INTO community_settings (id, def) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [JSON.stringify(OLD)]);
    d.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('default per impostazioni vecchie; salvataggio validato senza perdere le altre sezioni', async () => {
    const get = async () => (await call<{ settings: CommunitySettings }>(srv.base, s, 'GET', '/api/v1/community')).body.settings;
    const before = await get();
    expect(before.presence).toEqual(DEFAULT_COMMUNITY_SETTINGS.presence);
    expect(before.currencyName).toBe('gemme');
    const r = await call<CommunitySettings>(srv.base, s, 'PUT', '/api/v1/community/settings', { presence: { enabled: true, idleMin: 45, blockMin: 2, pointsPerBlock: 2, liveCap: 30, dailyCap: 50 } });
    expect(r.status).toBe(200);
    expect(r.body.presence).toEqual({ enabled: true, idleMin: 30, blockMin: 5, pointsPerBlock: 2, liveCap: 30, dailyCap: 50 });
    const after = await get();
    expect(after.presence).toEqual(r.body.presence);
    const { presence: _a, ...restA } = after;
    const { presence: _b, ...restB } = before;
    expect(restA).toEqual(restB);
    const noCsrf = await call(srv.base, null, 'PUT', '/api/v1/community/settings', { presence: { enabled: false } }, { cookie: s.cookie });
    expect(noCsrf.status).toBe(403);
    expect((await get()).presence.enabled).toBe(true);
    const ledger = await call<unknown[]>(srv.base, s, 'GET', '/api/v1/community/ledger?kind=watch');
    expect(ledger.status).toBe(200);
  });
});
