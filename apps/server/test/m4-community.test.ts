import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, levelForXp, xpForLevel, type CommunitySettings, type StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import type { EventInput } from '../src/core/events/bus.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import type { CommunityError} from '../src/modules/community/service.ts';
import { CommunityService, dayKey, weekKey } from '../src/modules/community/service.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// M4 — Community. Test automatici con database reale e porte simulate (nessuna API esterna).

const DAY = 86400_000;

function lcg(seed: number) {
  let x = seed >>> 0;
  return (max: number) => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x % max;
  };
}

async function setup(o: { settings?: (s: CommunitySettings) => void; random?: (max: number) => number; blocked?: string[]; start?: number } = {}) {
  const dir = tempDir('sf-community-');
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS], join(dir, 'bk'));
  const clock = { t: o.start ?? new Date(2026, 11, 1, 12, 0, 0).getTime() };
  const auto = new AutomationStore(db, () => clock.t);
  const store = new CommunityStore(db);
  const s = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  o.settings?.(s);
  store.saveSettings(s);
  const published: EventInput[] = [];
  const runs: { actionId: string; args: Record<string, unknown> }[] = [];
  const audits: string[] = [];
  const svc = new CommunityService(store, {
    ledger: auto.ledger,
    publish: (e) => published.push(e),
    blocked: (p, l) => (o.blocked ?? []).includes(`${p}:${l}`),
    runAction: (actionId, args) => (actionId === 'exists' ? (runs.push({ actionId, args }), 'run1') : null),
    notify: () => {},
    audit: (a) => audits.push(a),
    random: o.random ?? lcg(42),
    now: () => clock.t,
  });
  let n = 0;
  const chat = (login: string, message: string, extra: Partial<StreamEvent> & { roles?: string[]; isBot?: boolean } = {}): StreamEvent => {
    const e: StreamEvent = { id: `E${++n}`, platform: 'twitch', type: 'chat_message', sourceId: `s${n}`, occurredAt: '', receivedAt: '', user: { id: login, login, displayName: login.toUpperCase() }, amount: null, message, data: { roles: extra.roles ?? ['viewer'], ...(extra.isBot ? { isBot: true } : {}) }, test: false, ...extra };
    svc.onEvent(e);
    return e;
  };
  const event = (type: string, login: string, data: Record<string, unknown> = {}): StreamEvent => {
    const e: StreamEvent = { id: `E${++n}`, platform: 'twitch', type, sourceId: `s${n}`, occurredAt: '', receivedAt: '', user: { id: login, login, displayName: login }, amount: null, message: null, data, test: false };
    svc.onEvent(e);
    return e;
  };
  return { dir, db, auto, store, svc, clock, published, runs, audits, chat, event, close: () => (db.close(), cleanup(dir)) };
}

describe('livelli e periodi', () => {
  it('curva XP configurabile e livelli derivati', () => {
    const l = { base: 100, exponent: 1.5, max: 10 };
    expect(xpForLevel(1, l)).toBe(0);
    expect(xpForLevel(2, l)).toBe(100);
    expect(xpForLevel(3, l)).toBe(100 + 283);
    expect(levelForXp(99, l)).toBe(1);
    expect(levelForXp(100, l)).toBe(2);
    expect(levelForXp(10_000_000, l)).toBe(10);
  });
  it('chiavi di giorno e settimana ISO', () => {
    expect(dayKey(new Date(2026, 11, 1, 23, 59).getTime())).toBe('2026-12-01');
    expect(weekKey(new Date(2026, 11, 1).getTime())).toBe('2026-W49');
    expect(weekKey(new Date(2027, 0, 1).getTime())).toBe('2026-W53');
    expect(weekKey(new Date(2027, 0, 4).getTime())).toBe('2027-W01');
  });
});

describe('punti dalla chat (anti-farming)', () => {
  it('intervallo minimo, lunghezza, ripetizioni, comandi, bot, esclusi, bloccati, eventi di prova', async () => {
    const t = await setup({ blocked: ['twitch:cattivo'], settings: (s) => (s.earning.excludeUsers = ['ilbot']) });
    t.chat('anna', 'ciao a tutti');
    expect(t.auto.points('twitch:anna')).toBe(5);
    t.clock.t += 10_000;
    t.chat('anna', 'secondo messaggio');
    expect(t.auto.points('twitch:anna')).toBe(5);
    t.clock.t += 60_000;
    t.chat('anna', 'secondo messaggio');
    expect(t.auto.points('twitch:anna')).toBe(5); // uguale al precedente
    t.clock.t += 60_000;
    t.chat('anna', 'ok');
    expect(t.auto.points('twitch:anna')).toBe(5); // troppo corto
    t.chat('anna', '!comando qualsiasi');
    expect(t.auto.points('twitch:anna')).toBe(5); // comandi esclusi
    t.chat('anna', 'adesso sì, nuovo');
    expect(t.auto.points('twitch:anna')).toBe(10);
    t.chat('bot2', 'sono un bot', { isBot: true });
    t.chat('ilbot', 'messaggio escluso');
    t.chat('cattivo', 'utente bloccato');
    t.chat('prova', 'evento di prova', { test: true });
    for (const u of ['bot2', 'ilbot', 'cattivo', 'prova']) expect(t.auto.points(`twitch:${u}`)).toBe(0);
    expect(t.store.profile('twitch:anna')).toMatchObject({ messages: 6, earned: 10 });
    expect(t.auto.ledger.verify().ok).toBe(true);
    t.close();
  });

  it('limite giornaliero: si ferma al tetto e riparte il giorno dopo', async () => {
    const t = await setup({ settings: (s) => Object.assign(s.earning, { dailyCap: 12, minIntervalSec: 0, ignoreRepeats: false }) });
    for (let i = 0; i < 5; i++) t.chat('anna', `messaggio numero ${i}`);
    expect(t.auto.points('twitch:anna')).toBe(12);
    t.clock.t += DAY;
    t.chat('anna', 'nuovo giorno');
    expect(t.auto.points('twitch:anna')).toBe(17);
    t.close();
  });

  it('una consegna ripetuta dello stesso evento non assegna nulla due volte', async () => {
    const t = await setup();
    const e = t.chat('anna', 'ciao a tutti');
    t.clock.t += 120_000;
    t.svc.onEvent(e);
    t.svc.onEvent(e);
    expect(t.auto.points('twitch:anna')).toBe(5);
    expect(t.store.profile('twitch:anna')).toMatchObject({ messages: 1, xp: 10 });
    const f = t.event('follow', 'bob');
    t.svc.onEvent(f);
    expect(t.auto.points('twitch:bob')).toBe(50);
    expect(t.auto.ledger.list({ user: 'twitch:bob', currency: 'points' })).toHaveLength(1);
    expect(t.auto.ledger.list({ user: 'twitch:bob', currency: 'xp' })).toHaveLength(1);
    t.close();
  });

  it('bonus fissi per evento, nessun bonus proporzionale al denaro', async () => {
    const t = await setup();
    t.event('sub', 'anna');
    t.event('raid', 'bob', { viewers: 300 });
    const d: StreamEvent = { id: 'D1', platform: 'twitch', type: 'bits', sourceId: 'd1', occurredAt: '', receivedAt: '', user: { id: 'c', login: 'carla', displayName: 'carla' }, amount: { value: 10000, currency: 'bits' }, message: null, data: {}, test: false };
    t.svc.onEvent(d);
    expect([t.auto.points('twitch:anna'), t.auto.points('twitch:bob'), t.auto.points('twitch:carla')]).toEqual([200, 100, 0]);
    t.close();
  });
});

describe('XP, livelli, badge, quest', () => {
  it('level up pubblicato una volta, badge assegnato una volta', async () => {
    const t = await setup({ settings: (s) => Object.assign(s.earning, { minIntervalSec: 0, ignoreRepeats: false, chatXp: 60 }) });
    t.store.saveBadge({ id: 'chiacchierone', name: 'Chiacchierone', description: '', icon: '💬', metric: 'messages', threshold: 3, enabled: true });
    t.store.saveBadge({ id: 'liv2', name: 'Livello 2', description: '', icon: '⭐', metric: 'level', threshold: 2, enabled: true });
    for (let i = 0; i < 5; i++) t.chat('anna', `messaggio ${i}`);
    const types = t.published.map((e) => e.type);
    // 300 XP: livello 2 (da 100); il 3 richiede 383.
    expect(types.filter((x) => x === 'community_level_up')).toHaveLength(1);
    expect(types.filter((x) => x === 'community_badge')).toHaveLength(2);
    expect(t.svc.profile('twitch:anna')).toMatchObject({ level: 2, xp: 300, xpToNext: 83 });
    t.chat('anna', 'ancora uno');
    t.chat('anna', 'ancora due'); // 420 XP: livello 3
    expect(t.published.filter((e) => e.type === 'community_level_up')).toHaveLength(2);
    expect(t.published.filter((e) => e.type === 'community_badge')).toHaveLength(2);
    t.close();
  });

  it('quest giornaliera: premio una sola volta, nuovo periodo il giorno dopo', async () => {
    const t = await setup({ settings: (s) => Object.assign(s.earning, { minIntervalSec: 0, ignoreRepeats: false }) });
    t.store.saveQuest({ id: 'q1', name: 'Tre messaggi', description: '', period: 'daily', metric: 'messages', goal: 3, rewardPoints: 100, rewardXp: 0, startsAt: null, endsAt: null, enabled: true });
    for (let i = 0; i < 6; i++) t.chat('anna', `messaggio ${i}`);
    expect(t.auto.ledger.list({ user: 'twitch:anna', kind: 'reward' })).toHaveLength(1);
    expect(t.published.filter((e) => e.type === 'community_quest_completed')).toHaveLength(1);
    t.clock.t += DAY;
    for (let i = 0; i < 3; i++) t.chat('anna', `domani ${i}`);
    expect(t.auto.ledger.list({ user: 'twitch:anna', kind: 'reward' })).toHaveLength(2);
    expect(t.store.profile('twitch:anna')?.quests).toBe(2);
    t.close();
  });

  it('quest personalizzata: conta solo dentro il periodo', async () => {
    const t = await setup({ settings: (s) => Object.assign(s.earning, { minIntervalSec: 0, ignoreRepeats: false }) });
    const start = new Date(t.clock.t + DAY).toISOString();
    t.store.saveQuest({ id: 'q2', name: 'Evento', description: '', period: 'custom', metric: 'messages', goal: 1, rewardPoints: 7, rewardXp: 0, startsAt: start, endsAt: null, enabled: true });
    t.chat('anna', 'prima del periodo');
    expect(t.auto.ledger.list({ kind: 'reward' })).toHaveLength(0);
    t.clock.t += 2 * DAY;
    t.chat('anna', 'durante il periodo');
    expect(t.auto.ledger.list({ kind: 'reward' })).toHaveLength(1);
    t.close();
  });
});

describe('shop', () => {
  const item = (o: Record<string, unknown> = {}) => ({ id: 'i1', name: 'Saluto', description: '', cost: 30, stock: null, perUserLimit: 0, perUserWindow: 'day' as const, cooldownSec: 0, minLevel: 1, roles: [], fulfil: { kind: 'manual' as const }, enabled: true, ...o });

  it('punti insufficienti, livello, ruoli, limite, cooldown, esaurito: nessun addebito', async () => {
    const t = await setup();
    t.auto.addPoints('twitch:anna', 'anna', 100, false, { kind: 'admin' });
    t.store.saveItem(item({ minLevel: 3 }));
    const err = (fn: () => unknown) => {
      try {
        fn();
        return 'ok';
      } catch (e) {
        return (e as CommunityError).code;
      }
    };
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'saluto' }))).toBe('level');
    t.store.saveItem(item({ roles: ['subscriber'] }));
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'saluto' }))).toBe('permission');
    t.store.saveItem(item({ perUserLimit: 1, cooldownSec: 0 }));
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'Saluto' }))).toBe('ok');
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'Saluto' }))).toBe('limit');
    t.store.saveItem(item({ id: 'i2', name: 'Raro', stock: 1, cooldownSec: 600 }));
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'raro' }))).toBe('ok');
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'raro' }))).toBe('sold_out');
    t.store.saveItem(item({ id: 'i3', name: 'Caro', cost: 1000 }));
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'caro' }))).toBe('insufficient');
    expect(err(() => t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'inesistente' }))).toBe('not_found');
    expect(t.auto.points('twitch:anna')).toBe(40);
    expect(t.auto.ledger.verify().ok).toBe(true);
    t.close();
  });

  it('acquisti concorrenti: scorte e saldo rispettati esattamente', async () => {
    const t = await setup();
    t.store.saveItem(item({ stock: 50, cost: 10 }));
    for (let u = 0; u < 20; u++) t.auto.addPoints(`twitch:u${u}`, `u${u}`, 100, false, { kind: 'admin' });
    const tries = await Promise.allSettled(Array.from({ length: 200 }, (_, i) => Promise.resolve().then(() => t.svc.buy({ user: `twitch:u${i % 20}`, displayName: `u${i % 20}`, item: 'i1' }))));
    expect(tries.filter((r) => r.status === 'fulfilled')).toHaveLength(50);
    expect(t.store.activeRedemptions('i1')).toBe(50);
    expect(t.auto.ledger.verify().ok).toBe(true);
    const spent = Array.from({ length: 20 }, (_, u) => 100 - t.auto.points(`twitch:u${u}`)).reduce((a, b) => a + b, 0);
    expect(spent).toBe(500);
    t.close();
  });

  it('idempotenza, rimborso tracciato, adempimento automatico e rimborso se fallisce', async () => {
    const t = await setup();
    t.auto.addPoints('twitch:anna', 'anna', 100, false, { kind: 'admin' });
    t.store.saveItem(item());
    const a = t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'i1', idemKey: 'buy:E1:a1' });
    const b = t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'i1', idemKey: 'buy:E1:a1' });
    expect(b.duplicate).toBe(true);
    expect(b.redemption.id).toBe(a.redemption.id);
    expect(t.auto.points('twitch:anna')).toBe(70);
    t.svc.refund(a.redemption.id, 'admin', 'prova');
    expect(t.auto.points('twitch:anna')).toBe(100);
    expect(() => t.svc.refund(a.redemption.id, 'admin')).toThrow(/Già rimborsato/);
    t.store.saveItem(item({ id: 'act', name: 'Azione', fulfil: { kind: 'action', actionId: 'exists' } }));
    expect(t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'act' }).redemption.status).toBe('fulfilled');
    expect(t.runs[0]?.args).toMatchObject({ itemName: 'Azione', userKey: 'twitch:anna' });
    t.store.saveItem(item({ id: 'gone', name: 'Persa', fulfil: { kind: 'action', actionId: 'missing' } }));
    expect(t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'persa' }).redemption.status).toBe('refunded');
    t.store.saveItem(item({ id: 'snd', name: 'Suono', fulfil: { kind: 'sound', soundId: 'x' } }));
    expect(t.svc.buy({ user: 'twitch:anna', displayName: 'anna', item: 'suono' }).redemption.status).toBe('refunded');
    expect(t.auto.points('twitch:anna')).toBe(70);
    expect(t.auto.ledger.verify().ok).toBe(true);
    t.close();
  });
});

describe('giveaway e sondaggi', () => {
  it('iscrizione una volta, costo, estrazione solo tra gli iscritti, re-roll, annullamento con rimborso', async () => {
    const t = await setup();
    for (const u of ['a', 'b', 'c', 'd']) t.auto.addPoints(`twitch:${u}`, u, 20, false, { kind: 'admin' });
    const g = t.svc.createGiveaway({ title: 'Premio', keyword: '!join', cost: 10, roles: [], minLevel: 1, subscriberTickets: 3, winners: 2, closesAt: null }, 'admin');
    for (const u of ['a', 'b', 'c']) expect(t.svc.enterGiveaway({ user: `twitch:${u}`, displayName: u, roles: u === 'a' ? ['subscriber'] : [] }).ok).toBe(true);
    expect(t.svc.enterGiveaway({ user: 'twitch:a', displayName: 'a' })).toMatchObject({ ok: false, reason: 'Già iscritto' });
    expect(t.auto.points('twitch:a')).toBe(10);
    expect(t.svc.giveawayDto(t.store.giveaway(g.id)!)).toMatchObject({ entries: 3, tickets: 5 });
    const d = t.svc.drawGiveaway(g.id, 'admin');
    expect(d.drawn).toHaveLength(2);
    expect(d.drawn.every((w) => ['twitch:a', 'twitch:b', 'twitch:c'].includes(w.user))).toBe(true);
    const r = t.svc.rerollGiveaway(g.id, d.drawn[0]!.user, 'admin');
    expect(new Set(r.drawn.map((w) => w.user)).size).toBe(3);
    expect(() => t.svc.rerollGiveaway(g.id, d.drawn[0]!.user, 'admin')).toThrow();
    const g2 = t.svc.createGiveaway({ title: 'Annullato', keyword: '!join', cost: 10, roles: ['subscriber'], minLevel: 1, subscriberTickets: 1, winners: 1, closesAt: null }, 'admin');
    expect(t.svc.enterGiveaway({ user: 'twitch:d', displayName: 'd', giveawayId: g2.id })).toMatchObject({ ok: false, reason: 'Giveaway riservato' });
    expect(t.svc.enterGiveaway({ user: 'twitch:d', displayName: 'd', roles: ['subscriber'], giveawayId: g2.id }).ok).toBe(true);
    expect(t.auto.points('twitch:d')).toBe(10);
    t.svc.cancelGiveaway(g2.id, 'admin');
    expect(t.auto.points('twitch:d')).toBe(20);
    expect(t.auto.ledger.verify().ok).toBe(true);
    t.close();
  });

  it('estrazione pesata per biglietti (10.000 estrazioni)', async () => {
    const t = await setup({ random: lcg(7) });
    const g = t.svc.createGiveaway({ title: 'Peso', keyword: '!join', cost: 0, roles: [], minLevel: 1, subscriberTickets: 4, winners: 1, closesAt: null }, 'admin');
    t.svc.enterGiveaway({ user: 'twitch:sub', displayName: 'sub', roles: ['subscriber'] });
    t.svc.enterGiveaway({ user: 'twitch:viewer', displayName: 'viewer' });
    const entries = t.store.entries(g.id);
    let sub = 0;
    const rnd = lcg(99);
    for (let i = 0; i < 10_000; i++) {
      let pick = rnd(5);
      if (entries.find((e) => (pick -= e.tickets) < 0)!.user === 'twitch:sub') sub++;
    }
    expect(sub / 10_000).toBeGreaterThan(0.77);
    expect(sub / 10_000).toBeLessThan(0.83);
    t.close();
  });

  it('un voto per utente, opzione valida, chiusura con risultati', async () => {
    const t = await setup();
    const p = t.svc.createPoll('Gioco?', ['A', 'B', 'C'], null, 'admin');
    expect(t.svc.vote({ user: 'twitch:a', displayName: 'a', option: 2 }).ok).toBe(true);
    expect(t.svc.vote({ user: 'twitch:a', displayName: 'a', option: 1 })).toMatchObject({ ok: false, reason: 'Hai già votato' });
    expect(t.svc.vote({ user: 'twitch:b', displayName: 'b', option: 9 }).ok).toBe(false);
    expect(t.svc.vote({ user: 'twitch:b', displayName: 'b', option: 2 }).ok).toBe(true);
    const closed = t.svc.closePoll(p.id, 'admin');
    expect(closed).toMatchObject({ status: 'closed', votes: [0, 2, 0], total: 2 });
    expect(t.published.find((e) => e.type === 'community_poll_closed')?.data).toMatchObject({ winner: 'B', total: 2 });
    expect(t.svc.vote({ user: 'twitch:c', displayName: 'c', option: 1 }).ok).toBe(false);
    expect(() => t.svc.createPoll('x', ['solo'], null, 'admin')).toThrow();
    t.close();
  });
});

describe('giochi con punti virtuali', () => {
  it('spenti per impostazione predefinita', async () => {
    const t = await setup();
    t.auto.addPoints('twitch:a', 'a', 100, false, { kind: 'admin' });
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'dice', bet: 10, choice: '3' })).toMatchObject({ ok: false, reason: 'Giochi disattivati' });
    expect(t.auto.points('twitch:a')).toBe(100);
    t.close();
  });

  it('dadi e roulette: puntate, vincite, limiti, cooldown, perdita giornaliera', async () => {
    let next = 2;
    const t = await setup({ random: () => next, settings: (s) => Object.assign(s.games, { enabled: true, cooldownSec: 30, dailyLossCap: 25, minBet: 5, maxBet: 50 }) });
    t.auto.addPoints('twitch:a', 'a', 100, false, { kind: 'admin' });
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'dice', bet: 1, choice: '3' }).ok).toBe(false);
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'dice', bet: 10, choice: '7' }).ok).toBe(false);
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'dice', bet: 10, choice: '3' })).toMatchObject({ ok: true, win: true, payout: 60, balance: 150 });
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'dice', bet: 10, choice: '3' }).reason).toMatch(/Riprova/);
    t.clock.t += 31_000;
    next = 0; // roulette: 0 verde, perde su rosso
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'roulette', bet: 20, choice: 'rosso' })).toMatchObject({ ok: true, win: false, outcome: '0 verde', balance: 130 });
    t.clock.t += 31_000;
    // Netto del giorno: +50 −20 = +30: la perdita giornaliera conta il netto.
    next = 1; // 1 rosso
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'roulette', bet: 50, choice: 'nero' })).toMatchObject({ ok: true, win: false });
    t.clock.t += 31_000;
    expect(t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'roulette', bet: 10, choice: 'pari' }).reason).toBe('Limite giornaliero di perdita raggiunto');
    expect(t.auto.ledger.list({ user: 'twitch:a', kind: 'game' })).toHaveLength(4);
    expect(t.auto.ledger.verify().ok).toBe(true);
    t.close();
  });

  it('distribuzione: roulette con 0 verde, 10.000 giocate (generatore deterministico)', async () => {
    const t = await setup({ random: lcg(1234), settings: (s) => Object.assign(s.games, { enabled: true, cooldownSec: 0, dailyLossCap: 0, maxBet: 10 }) });
    t.auto.addPoints('twitch:a', 'a', 1_000_000, false, { kind: 'admin' });
    let wins = 0;
    for (let i = 0; i < 10_000; i++) if (t.svc.play({ user: 'twitch:a', displayName: 'a', game: 'roulette', bet: 10, choice: 'rosso' }).win) wins++;
    expect(wins / 10_000).toBeGreaterThan(0.46);
    expect(wins / 10_000).toBeLessThan(0.51); // 18/37 = 0,486
    expect(t.auto.ledger.verify().ok).toBe(true);
    t.close();
  });
});

describe('modulo Community dall’API', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  beforeAll(async () => {
    dir = tempDir();
    const first = await startServer({ dataDir: dir });
    await first.close();
    const db = new Database(join(dir, 'streamforge.db'));
    db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '')");
    db.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('chat → punti tramite l’Event Bus, profilo, classifica, correzione con audit', async () => {
    srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', sourceId: 'm1', user: { id: '1', login: 'anna', displayName: 'Anna' }, message: 'ciao a tutti', data: { roles: ['viewer'] } });
    await waitFor(async () => (await call<{ points: number }>(srv.base, s, 'GET', '/api/v1/community/profiles/twitch:anna')).status === 200);
    const prof = await call<{ profile: { points: number; xp: number } }>(srv.base, s, 'GET', '/api/v1/community/profiles/twitch:anna');
    expect(prof.body.profile).toMatchObject({ points: 5, xp: 10 });
    expect((await call<{ value: number }[]>(srv.base, s, 'GET', '/api/v1/community/leaderboard?by=xp')).body[0]).toMatchObject({ user: 'twitch:anna', value: 10 });
    const adj = await call(srv.base, s, 'POST', '/api/v1/community/profiles/twitch:anna/adjust', { currency: 'points', delta: -3, reason: 'correzione' });
    expect(adj.body).toMatchObject({ ok: true, balance: 2 });
    expect(srv.sf.ctx.db.all("SELECT 1 FROM audit_log WHERE action = 'community.adjusted'")).toHaveLength(1);
    expect((await call(srv.base, s, 'GET', '/api/v1/community/stats')).body).toMatchObject({ verify: { ok: true } });
  });

  it('impostazioni validate; giochi spenti finché il proprietario non li accende', async () => {
    const r = await call<CommunitySettings>(srv.base, s, 'PUT', '/api/v1/community/settings', { games: { minBet: 100, maxBet: 10 } });
    expect(r.status).toBe(400);
    const ok = await call<CommunitySettings>(srv.base, s, 'PUT', '/api/v1/community/settings', { earning: { chatPoints: 99999 }, games: { enabled: true } });
    expect(ok.body.earning.chatPoints).toBe(10_000);
    expect(ok.body.games.enabled).toBe(true);
  });

  it('premi, badge e quest validati; riscatto manuale e rimborso', async () => {
    expect((await call(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: '' })).status).toBe(400);
    const it1 = await call<{ id: string }>(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Shoutout', cost: 1 });
    expect(it1.status).toBe(200);
    expect((await call(srv.base, s, 'PUT', '/api/v1/community/badges/new', { name: 'X', metric: 'soldi', threshold: 1 })).status).toBe(400);
    expect((await call(srv.base, s, 'PUT', '/api/v1/community/quests/new', { name: 'Q', metric: 'messages', goal: 2, period: 'weekly' })).status).toBe(200);
    const g = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/community/giveaways', { title: 'Prova', durationSec: 60 });
    expect((await call(srv.base, s, 'POST', `/api/v1/community/giveaways/${g.body.id}/enter`, { user: 'anna' })).status).toBe(200);
    expect((await call(srv.base, s, 'POST', `/api/v1/community/giveaways/${g.body.id}/enter`, { user: 'anna' })).status).toBe(409);
    const drawn = await call<{ drawn: { user: string }[] }>(srv.base, s, 'POST', `/api/v1/community/giveaways/${g.body.id}/draw`, {});
    expect(drawn.body.drawn[0]?.user).toBe('twitch:anna');
    expect(srv.sf.ctx.scheduler.list().some((x) => x.owner === 'community')).toBe(true);
  });
});

async function waitFor(fn: () => Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timeout');
}
