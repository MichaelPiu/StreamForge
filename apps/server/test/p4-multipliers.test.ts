import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, type CommunitySettings, type MultiplierSettings, type StreamEvent } from '@streamforge/shared';
import { HttpError } from '../src/api/http.ts';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { cleanSettings } from '../src/modules/community/module.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { CommunityService, applyMultiplier, multiplierFor, multiplierReason } from '../src/modules/community/service.ts';
import { cleanup, tempDir } from './helpers.ts';

// Step 4.3.1 — Moltiplicatori Loyalty (decisioni M-1…M-9). Database reale, porte simulate.

const T0 = Date.UTC(2026, 11, 5, 18, 0, 0);
const HOUR = 3600_000;
const iso = (t: number) => new Date(t).toISOString();

const mult = (o: Partial<MultiplierSettings> = {}): MultiplierSettings => ({ enabled: true, maxMultiplier: 10, roles: {}, windows: [], ...o });
const ev = (type: string, o: { roles?: string[]; at?: number } = {}) => ({ type, receivedAt: iso(o.at ?? T0), data: o.roles ? { roles: o.roles } : {} });

/** Tipi di evento mai moltiplicabili (M-2, D-39). */
const EXCLUDED = ['bits', 'donation', 'superchat', 'sub', 'resub', 'gift_sub', 'membership', 'channel_points'];

async function setup(o: { settings?: (s: CommunitySettings) => void; start?: number } = {}) {
  const dir = tempDir('sf-mult-');
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS], join(dir, 'bk'));
  const clock = { t: o.start ?? T0 };
  const auto = new AutomationStore(db, () => clock.t);
  const store = new CommunityStore(db);
  const s = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  Object.assign(s.earning, { minIntervalSec: 0, ignoreRepeats: false });
  o.settings?.(s);
  store.saveSettings(s);
  const svc = new CommunityService(store, {
    ledger: auto.ledger,
    publish: () => {},
    blocked: () => false,
    runAction: () => null,
    notify: () => {},
    audit: () => {},
    random: () => 0,
    now: () => clock.t,
  });
  let n = 0;
  const send = (type: string, login: string, o2: { roles?: string[]; at?: number; id?: string; message?: string } = {}): StreamEvent => {
    const id = o2.id ?? `E${++n}`;
    const e: StreamEvent = {
      id,
      platform: 'twitch',
      type,
      sourceId: `s-${id}`,
      occurredAt: iso(o2.at ?? clock.t),
      receivedAt: iso(o2.at ?? clock.t),
      user: { id: login, login, displayName: login.toUpperCase() },
      amount: type === 'bits' || type === 'donation' || type === 'superchat' ? { value: 5000, currency: 'bits' } : null,
      message: type === 'chat_message' ? (o2.message ?? `ciao numero ${n}`) : null,
      data: { roles: o2.roles ?? ['viewer'] },
      test: false,
    };
    svc.onEvent(e);
    return e;
  };
  const pts = (login: string) => auto.points(`twitch:${login}`);
  const xp = (login: string) => store.profile(`twitch:${login}`)?.xp ?? 0;
  const rows = (login: string) => auto.ledger.list({ user: `twitch:${login}`, currency: 'points' });
  return { dir, db, auto, store, svc, clock, send, pts, xp, rows, close: () => (db.close(), cleanup(dir)) };
}

let open: { close(): void } | null = null;
afterEach(() => {
  open?.close();
  open = null;
  vi.restoreAllMocks();
});
const use = async (o?: Parameters<typeof setup>[0]) => (open = await setup(o));

describe('multiplierFor: funzione pura', () => {
  it('spenti, assenti o senza regole: fattore 1', () => {
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), undefined).hundredths).toBe(100);
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), mult({ enabled: false, roles: { vip: 5 } })).hundredths).toBe(100);
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), mult()).hundredths).toBe(100);
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), DEFAULT_COMMUNITY_SETTINGS.multipliers).hundredths).toBe(100);
  });

  it('massimo tra i ruoli, non la somma né il prodotto (M-1)', () => {
    const m = mult({ roles: { vip: 1.5, subscriber: 2, moderator: 1.25 } });
    expect(multiplierFor(ev('chat_message', { roles: ['vip', 'subscriber', 'moderator'] }), m)).toEqual({ hundredths: 200, labels: ['subscriber'] });
    expect(multiplierFor(ev('chat_message', { roles: ['VIP'] }), m)).toEqual({ hundredths: 150, labels: ['vip'] });
    expect(multiplierFor(ev('chat_message', { roles: ['viewer'] }), m).hundredths).toBe(100);
  });

  it('massimo tra le finestre attive, prodotto con il ruolo, tetto maxMultiplier', () => {
    const windows = [
      { id: 'a', name: 'Serata', start: T0 - HOUR, end: T0 + HOUR, factor: 1.5, sources: [] },
      { id: 'b', name: 'Maratona', start: T0 - HOUR, end: T0 + HOUR, factor: 2, sources: [] },
      { id: 'c', name: 'Passata', start: T0 - 3 * HOUR, end: T0 - HOUR, factor: 9, sources: [] },
    ];
    expect(multiplierFor(ev('chat_message'), mult({ windows }))).toEqual({ hundredths: 200, labels: ['Maratona'] });
    const both = mult({ windows, roles: { vip: 1.5 } });
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), both)).toEqual({ hundredths: 300, labels: ['vip', 'Maratona'] });
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), { ...both, maxMultiplier: 2.5 }).hundredths).toBe(250);
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), mult({ roles: { vip: 10 }, windows: [{ ...windows[0]!, factor: 10 }] })).hundredths).toBe(1000);
  });

  it('confini temporali: inizio incluso, fine esclusa, solo receivedAt', () => {
    const m = mult({ windows: [{ id: 'w', name: 'W', start: T0, end: T0 + HOUR, factor: 2, sources: [] }] });
    expect(multiplierFor(ev('chat_message', { at: T0 - 1 }), m).hundredths).toBe(100);
    expect(multiplierFor(ev('chat_message', { at: T0 }), m).hundredths).toBe(200);
    expect(multiplierFor(ev('chat_message', { at: T0 + HOUR - 1 }), m).hundredths).toBe(200);
    expect(multiplierFor(ev('chat_message', { at: T0 + HOUR }), m).hundredths).toBe(100);
    expect(multiplierFor({ type: 'chat_message', receivedAt: '', data: {} }, m).hundredths).toBe(100);
    expect(multiplierFor({ type: 'chat_message', receivedAt: 'non una data', data: {} }, m).hundredths).toBe(100);
  });

  it('fonti della finestra: vuoto = tutte, altrimenti solo quelle elencate', () => {
    const m = mult({ windows: [{ id: 'r', name: 'Raid night', start: T0 - HOUR, end: T0 + HOUR, factor: 3, sources: ['raid'] }] });
    expect(multiplierFor(ev('raid'), m).hundredths).toBe(300);
    expect(multiplierFor(ev('follow'), m).hundredths).toBe(100);
    expect(multiplierFor(ev('chat_message'), m).hundredths).toBe(100);
  });

  it('il ruolo vale solo se l’evento porta i ruoli (M-4)', () => {
    const m = mult({ roles: { subscriber: 2 } });
    expect(multiplierFor({ type: 'follow', receivedAt: iso(T0), data: {} }, m).hundredths).toBe(100);
    expect(multiplierFor({ type: 'raid', receivedAt: iso(T0), data: { roles: 'subscriber' } }, m).hundredths).toBe(100);
    expect(multiplierFor(ev('follow', { roles: ['subscriber'] }), m).hundredths).toBe(200);
  });

  it('fonti escluse dal codice: fattore 1 anche con tutto al massimo (M-2, D-39)', () => {
    const all = mult({
      roles: { broadcaster: 10, moderator: 10, vip: 10, subscriber: 10 },
      windows: [{ id: 'x', name: 'Tutto', start: 0, end: T0 * 2, factor: 10, sources: ['bits', 'donation', 'sub'] as never }],
    });
    for (const type of [...EXCLUDED, 'custom', 'cheer', '__proto__', 'constructor', 'toString']) {
      expect(multiplierFor(ev(type, { roles: ['subscriber', 'vip', 'moderator', 'broadcaster'] }), all), type).toEqual({ hundredths: 100, labels: [] });
    }
  });

  it('fattori non validi o sotto 1 valgono 1 (M-7)', () => {
    const bad = mult({ roles: { vip: 0.5, subscriber: Number.NaN, moderator: -3 }, windows: [{ id: 'w', name: 'W', start: 0, end: T0 * 2, factor: 0.1, sources: [] }] });
    expect(multiplierFor(ev('chat_message', { roles: ['vip', 'subscriber', 'moderator'] }), bad).hundredths).toBe(100);
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), mult({ roles: { vip: 99 } })).hundredths).toBe(1000);
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), mult({ roles: { vip: 5 }, maxMultiplier: 0 })).hundredths).toBe(100);
  });

  it('arrotondamento per difetto, aritmetica intera', () => {
    expect(applyMultiplier(5, { hundredths: 150, labels: [] })).toBe(7);
    expect(applyMultiplier(3, { hundredths: 133, labels: [] })).toBe(3);
    expect(applyMultiplier(10, { hundredths: 110, labels: [] })).toBe(11);
    expect(applyMultiplier(7, { hundredths: 100, labels: [] })).toBe(7);
    // 1,29 × 1,1 = 1,419 → 1,41 (troncato ai centesimi prima dell'importo)
    const m = mult({ roles: { vip: 1.29 }, windows: [{ id: 'w', name: 'W', start: 0, end: T0 * 2, factor: 1.1, sources: [] }] });
    expect(multiplierFor(ev('chat_message', { roles: ['vip'] }), m).hundredths).toBe(141);
  });

  it('motivazione: invariata a fattore 1, altrimenti breve e senza dati utente (M-8)', () => {
    expect(multiplierReason('Messaggio in chat', { hundredths: 100, labels: ['vip'] })).toBe('Messaggio in chat');
    expect(multiplierReason('Bonus raid', { hundredths: 250, labels: ['vip', 'Maratona'] })).toBe('Bonus raid ×2,5 (vip, Maratona)');
    const long = multiplierReason('Messaggio in chat', { hundredths: 1000, labels: ['subscriber', 'x'.repeat(40)] });
    expect(long.length).toBeLessThanOrEqual(120);
  });
});

describe('cleanSettings: validazione dei moltiplicatori', () => {
  const cur = () => structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  const err = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof HttpError ? `${e.statusCode}:${e.code}` : String(e);
    }
    return 'nessun errore';
  };

  it('default spento e corpo senza moltiplicatori: impostazioni correnti invariate', () => {
    expect(DEFAULT_COMMUNITY_SETTINGS.multipliers).toEqual({ enabled: false, maxMultiplier: 3, roles: {}, windows: [] });
    const c = cur();
    c.multipliers = mult({ roles: { vip: 2 } });
    expect(cleanSettings({ earning: { chatPoints: 7 } }, c).multipliers).toEqual(c.multipliers);
    // Lo stato generale del modulo e del guadagno non cambia (M-9).
    expect(cleanSettings({ multipliers: { enabled: true } }, cur()).earning).toEqual(DEFAULT_COMMUNITY_SETTINGS.earning);
  });

  it('fattori da 1,00 a 10,00 troncati a due decimali; ruoli sconosciuti scartati', () => {
    const m = cleanSettings({ multipliers: { enabled: true, maxMultiplier: 50, roles: { vip: 1.239, subscriber: 0.5, moderator: 2, admin: 5, broadcaster: '3' } } }, cur()).multipliers;
    expect(m).toEqual({ enabled: true, maxMultiplier: 10, roles: { vip: 1.23, moderator: 2 }, windows: [] });
    expect(cleanSettings({ multipliers: { maxMultiplier: 0.2 } }, cur()).multipliers.maxMultiplier).toBe(1);
  });

  it('finestre: fonti filtrate dal codice, nome ripulito, id unici', () => {
    const m = cleanSettings(
      {
        multipliers: {
          windows: [
            { id: 'w1', name: '  Maratona\u0000‮\n  di   Natale ', start: T0, end: T0 + HOUR, factor: 2, sources: ['bits', 'donation', 'raid', 'raid', 'sub', 'chat'] },
            { id: 'w1', name: 'N'.repeat(80), start: T0, end: T0 + 1, factor: 3.456 },
          ],
        },
      },
      cur(),
    ).multipliers;
    expect(m.windows[0]).toEqual({ id: 'w1', name: 'Maratona di Natale', start: T0, end: T0 + HOUR, factor: 2, sources: ['raid', 'chat'] });
    expect(m.windows[1]).toMatchObject({ name: 'N'.repeat(40), factor: 3.45, sources: [] });
    expect(m.windows[1]!.id).not.toBe('w1');
  });

  it('finestre non valide: 400 invalid_input', () => {
    const w = { name: 'W', start: T0, end: T0 + HOUR, factor: 2 };
    expect(err(() => cleanSettings({ multipliers: { windows: Array.from({ length: 21 }, () => w) } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: Array.from({ length: 20 }, () => w) } }, cur()))).toBe('nessun errore');
    expect(err(() => cleanSettings({ multipliers: { windows: [{ ...w, end: T0 }] } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: [{ ...w, start: T0 + 0.5 }] } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: [{ ...w, start: -1 }] } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: [{ ...w, end: 9e15 }] } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: [{ ...w, start: String(T0) }] } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: [{ ...w, name: '\u0000 ‮' }] } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: 'tutte' } }, cur()))).toBe('400:invalid_input');
    expect(err(() => cleanSettings({ multipliers: { windows: [null] } }, cur()))).toBe('400:invalid_input');
  });
});

describe('integrazione con il guadagno', () => {
  const SERATA = (factor: number, o: Partial<MultiplierSettings['windows'][number]> = {}) => ({ id: 'w', name: 'Maratona', start: T0 - HOUR, end: T0 + HOUR, factor, sources: [], ...o });

  it('impostazioni vecchie (senza sezione moltiplicatori): comportamento identico', async () => {
    const t = await use();
    const raw = JSON.parse(t.db.get<{ def: string }>('SELECT def FROM community_settings WHERE id = 1')!.def) as Record<string, unknown>;
    delete raw.multipliers;
    t.db.run('UPDATE community_settings SET def = ? WHERE id = 1', [JSON.stringify(raw)]);
    const store = new CommunityStore(t.db);
    expect(store.settings().multipliers).toEqual(DEFAULT_COMMUNITY_SETTINGS.multipliers);
    t.store.saveSettings(store.settings());
    t.send('chat_message', 'anna', { roles: ['vip', 'subscriber'] });
    t.send('follow', 'anna');
    t.send('raid', 'anna');
    expect(t.pts('anna')).toBe(5 + 50 + 100);
    expect(t.rows('anna').map((r) => r.reason).sort()).toEqual(['Bonus follow', 'Bonus raid', 'Messaggio in chat']);
  });

  it('moltiplicatori configurati ma spenti: saldi, XP e motivazioni come oggi', async () => {
    const t = await use({ settings: (s) => (s.multipliers = mult({ enabled: false, roles: { vip: 10 }, windows: [SERATA(10)] })) });
    t.send('chat_message', 'anna', { roles: ['vip'] });
    t.send('follow', 'bob');
    t.send('raid', 'carla');
    expect([t.pts('anna'), t.pts('bob'), t.pts('carla')]).toEqual([5, 50, 100]);
    expect([t.xp('anna'), t.xp('bob'), t.xp('carla')]).toEqual([10, 25, 50]);
    expect(t.rows('anna')[0]!.reason).toBe('Messaggio in chat');
  });

  it('chat: ruolo × finestra sui punti, XP invariato, chiave idempotente invariata', async () => {
    const t = await use({ settings: (s) => (s.multipliers = mult({ maxMultiplier: 3, roles: { vip: 2, subscriber: 1.5 }, windows: [SERATA(1.5)] })) });
    const e = t.send('chat_message', 'anna', { roles: ['vip', 'subscriber'] });
    expect(t.pts('anna')).toBe(15);
    expect(t.xp('anna')).toBe(10);
    const [row] = t.rows('anna');
    expect(row).toMatchObject({ delta: 15, kind: 'earn', reason: 'Messaggio in chat ×3 (vip, Maratona)' });
    expect(t.db.get<{ idem_key: string }>('SELECT idem_key FROM points_ledger WHERE id = ?', [row!.id])!.idem_key).toBe(`earn:${e.id}`);
    expect(t.auto.ledger.list({ user: 'twitch:anna', currency: 'xp' })[0]).toMatchObject({ delta: 10, reason: 'Messaggio in chat' });
  });

  it('tetto giornaliero applicato dopo il moltiplicatore, sul giorno locale del server (M-6)', async () => {
    const t = await use({
      settings: (s) => {
        s.earning.dailyCap = 20;
        s.multipliers = mult({ roles: { vip: 3 } });
      },
    });
    t.send('chat_message', 'anna', { roles: ['vip'] });
    t.send('chat_message', 'anna', { roles: ['vip'] });
    t.send('chat_message', 'anna', { roles: ['vip'] });
    expect(t.rows('anna').map((r) => r.delta).sort((a, b) => b - a)).toEqual([15, 5]);
    expect(t.pts('anna')).toBe(20);
    // Il giorno dopo (giorno locale del server) il tetto riparte.
    const tomorrow = new Date(T0);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    t.clock.t = tomorrow.getTime();
    t.send('chat_message', 'anna', { roles: ['vip'] });
    expect(t.pts('anna')).toBe(35);
  });

  it('follow e raid moltiplicati sui punti, XP dei bonus invariato', async () => {
    const t = await use({ settings: (s) => (s.multipliers = mult({ windows: [SERATA(2)] })) });
    t.send('follow', 'bob');
    t.send('raid', 'carla');
    expect([t.pts('bob'), t.pts('carla')]).toEqual([100, 200]);
    expect([t.xp('bob'), t.xp('carla')]).toEqual([25, 50]);
    expect(t.rows('carla')[0]).toMatchObject({ kind: 'reward', reason: 'Bonus raid ×2 (Maratona)' });
  });

  it('fonti escluse: importi base esatti anche con ogni fattore al massimo (D-39)', async () => {
    const t = await use({
      settings: (s) => {
        Object.assign(s.earning.bonuses, { bits: 11, donation: 13, channelPoints: 17, sub: 200, resub: 150, giftSub: 100 });
        s.multipliers = mult({
          maxMultiplier: 10,
          roles: { broadcaster: 10, moderator: 10, vip: 10, subscriber: 10 },
          windows: [SERATA(10, { sources: ['bits', 'donation', 'superchat', 'sub', 'chat', 'follow', 'raid'] as never })],
        });
      },
    });
    const expected: Record<string, number> = { bits: 11, donation: 13, superchat: 13, channel_points: 17, sub: 200, resub: 150, gift_sub: 100, membership: 200 };
    for (const type of EXCLUDED) t.send(type, `u_${type}`, { roles: ['subscriber', 'vip', 'moderator', 'broadcaster'] });
    for (const type of EXCLUDED) {
      expect(t.pts(`u_${type}`), type).toBe(expected[type]);
      expect(t.rows(`u_${type}`)[0]!.reason, type).toBe(`Bonus ${type}`);
    }
    // Controprova: nella stessa configurazione la chat è moltiplicata.
    t.send('chat_message', 'anna', { roles: ['vip'] });
    expect(t.pts('anna')).toBe(50);
  });

  it('duplicato e replay dopo la fine della finestra: un solo accredito, stesso importo', async () => {
    const t = await use({ settings: (s) => (s.multipliers = mult({ windows: [SERATA(2)] })) });
    const e = t.send('raid', 'carla');
    expect(t.pts('carla')).toBe(200);
    t.clock.t = T0 + 5 * HOUR;
    t.svc.onEvent(e);
    t.svc.onEvent({ ...e });
    expect(t.pts('carla')).toBe(200);
    expect(t.rows('carla')).toHaveLength(1);
    // Primo tentativo mai arrivato al commit: l'evento ricevuto nella finestra, elaborato dopo la fine, vale ancora ×2.
    t.send('follow', 'dario', { at: T0 });
    expect(t.pts('dario')).toBe(100);
    // L'ora di elaborazione non conta: ricevuto fuori finestra, elaborato dentro, nessun moltiplicatore.
    t.clock.t = T0;
    t.send('follow', 'elena', { at: T0 + 2 * HOUR });
    expect(t.pts('elena')).toBe(50);
    expect(t.auto.ledger.verify().ok).toBe(true);
  });

  it('operazioni esplicite mai moltiplicate: quest, admin, trasferimenti, shop e rimborso', async () => {
    const t = await use({ settings: (s) => (s.multipliers = mult({ roles: { vip: 10, broadcaster: 10 }, windows: [SERATA(10)] })) });
    t.store.saveQuest({ id: 'q1', name: 'Un messaggio', description: '', period: 'daily', metric: 'messages', goal: 1, rewardPoints: 40, rewardXp: 0, startsAt: null, endsAt: null, enabled: true });
    t.send('chat_message', 'anna', { roles: ['vip'] });
    expect(t.auto.ledger.list({ user: 'twitch:anna', kind: 'reward' })[0]).toMatchObject({ delta: 40, reason: 'Quest: Un messaggio' });
    t.auto.addPoints('twitch:bob', 'bob', 70, false, { kind: 'admin', actor: 'owner', reason: 'Modifica manuale' });
    t.auto.addPoints('twitch:bob', 'bob', 30, false, { kind: 'automation', idemKey: 'run:1', reason: 'Azione x' });
    t.auto.ledger.transfer({ from: 'twitch:bob', to: 'twitch:carla', amount: 25, idemKey: 'tr1', reason: 'regalo' });
    expect([t.pts('bob'), t.pts('carla')]).toEqual([75, 25]);
    t.store.saveItem({ id: 'i1', name: 'Saluto', description: '', cost: 20, stock: null, perUserLimit: 0, perUserWindow: 'day', cooldownSec: 0, minLevel: 0, roles: [], fulfil: { kind: 'manual' }, enabled: true });
    const r = t.svc.buy({ user: 'twitch:bob', displayName: 'bob', item: 'i1', roles: ['vip'] });
    expect(t.pts('bob')).toBe(55);
    t.svc.refund(r.redemption.id, 'owner');
    expect(t.pts('bob')).toBe(75);
    expect(t.auto.ledger.list({ user: 'twitch:bob', kind: 'refund' })[0]).toMatchObject({ delta: 20 });
    expect(t.auto.ledger.verify().ok).toBe(true);
  });

  it('nessun timer: il guadagno con moltiplicatori non pianifica nulla', async () => {
    const t = await use({ settings: (s) => (s.multipliers = mult({ roles: { vip: 2 }, windows: [SERATA(2)] })) });
    const timers = [vi.spyOn(globalThis, 'setTimeout'), vi.spyOn(globalThis, 'setInterval'), vi.spyOn(globalThis, 'setImmediate')];
    for (let i = 0; i < 20; i++) t.send(i % 3 === 0 ? 'chat_message' : i % 3 === 1 ? 'follow' : 'raid', `u${i}`, { roles: ['vip'] });
    for (const s of timers) expect(s).not.toHaveBeenCalled();
  });

  it('motivazione entro i limiti del registro e senza dati dell’utente', async () => {
    const t = await use({
      settings: (s) =>
        (s.multipliers = cleanSettings({ multipliers: { enabled: true, maxMultiplier: 10, roles: { subscriber: 9.99 }, windows: [{ name: `${'Z'.repeat(60)}‮`, start: T0 - HOUR, end: T0 + HOUR, factor: 1.01 }] } }, s).multipliers),
    });
    t.send('chat_message', 'utente_segreto', { roles: ['subscriber'], message: 'messaggio privato con dati' });
    const [row] = t.rows('utente_segreto');
    expect(row!.reason).toBe(`Messaggio in chat ×10 (subscriber, ${'Z'.repeat(40)})`);
    expect(row!.reason.length).toBeLessThanOrEqual(120);
    expect(row!.reason).not.toMatch(/utente_segreto|UTENTE_SEGRETO|privato|‮/);
    expect(row!.delta).toBe(50);
  });

  it('il moltiplicatore è applicato solo nel guadagno automatico del servizio', () => {
    const root = fileURLToPath(new URL('../src/modules/', import.meta.url));
    const count = (file: string) => (readFileSync(join(root, file), 'utf8').match(/multiplierFor\(/g) ?? []).length;
    // Definizione + chat + bonus (follow/raid).
    expect(count('community/service.ts')).toBe(3);
    for (const f of ['community/module.ts', 'automation/core-subactions.ts', 'automation/commands.ts', 'automation/ledger.ts', 'automation/store.ts', 'soundboard/engine.ts']) expect(count(f), f).toBe(0);
  });
});
