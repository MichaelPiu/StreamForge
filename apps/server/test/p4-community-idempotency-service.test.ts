import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { sameEffect } from '../src/modules/automation/ledger.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { CommunityError, CommunityService } from '../src/modules/community/service.ts';
import { cleanup, tempDir } from './helpers.ts';

// Step 4.4.7 — idempotenza a livello di servizio: giochi (dado e roulette, K-3 / G-1), addXp e buy
// con chiave già registrata (stessi dati → successo idempotente; dati diversi → conflitto, nessun effetto).
// Database temporaneo, lanci deterministici (random iniettato), nessuna rete.

const U = 'twitch:sv';

let closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers) c();
  closers = [];
});

async function setup(games: Record<string, unknown> = {}) {
  const dir = tempDir('sf-p447-');
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS], join(dir, 'bk'));
  const clock = { t: new Date(2026, 11, 1, 12, 0, 0).getTime() };
  const auto = new AutomationStore(db, () => clock.t);
  const store = new CommunityStore(db);
  const s = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  Object.assign(s.games, { enabled: true, dice: true, roulette: true, cooldownSec: 0, dailyLossCap: 0, minBet: 10, maxBet: 500, ...games });
  store.saveSettings(s);
  const queue: number[] = [];
  let rolls = 0;
  const svc = new CommunityService(store, {
    ledger: auto.ledger,
    publish: () => {},
    blocked: () => false,
    runAction: () => null,
    notify: () => {},
    audit: () => {},
    random: (max) => {
      const v = queue.shift();
      if (v === undefined) throw new Error('coda random vuota');
      rolls++;
      return v % max;
    },
    now: () => clock.t,
  });
  closers.push(() => (db.close(), cleanup(dir)));
  auto.ledger.post({ user: U, displayName: 'sv', delta: 1000, kind: 'admin', reason: 'fondi test' });
  const rows = () => db.all<{ id: string; user: string; currency: string; delta: number; idem_key: string | null; balance_after: number; reason: string }>('SELECT id, user, currency, delta, idem_key, balance_after, reason FROM points_ledger ORDER BY created_at, id');
  return { db, auto, store, svc, clock, queue, rolls: () => rolls, rows };
}

describe('community.game — roulette (stesso percorso del dado)', () => {
  it('giocata vinta: il nuovo tentativo ricostruisce esito e vincita, nessun lancio', async () => {
    const t = await setup();
    t.queue.push(1); // 1 = rosso
    const first = t.svc.play({ user: U, displayName: 'sv', game: 'roulette', bet: 20, choice: 'rosso', idemKey: 'sa:R:a:n:1' });
    expect(first).toMatchObject({ ok: true, win: true, payout: 40, outcome: '1 rosso', balance: 1020 });
    const before = t.rows();
    t.clock.t += 1000;
    t.queue.push(2); // 2 = nero: perderebbe
    const again = t.svc.play({ user: U, displayName: 'sv', game: 'roulette', bet: 20, choice: 'rosso', idemKey: 'sa:R:a:n:1' });
    expect(again).toMatchObject({ ok: true, duplicate: true, win: true, payout: 40, outcome: '1 rosso', balance: 1020 });
    expect(t.queue).toEqual([2]);
    expect(t.rolls()).toBe(1);
    expect(t.rows()).toEqual(before);
    expect(before.filter((r) => r.idem_key?.startsWith('game:sa:R:a:n:1:')).map((r) => [r.idem_key, r.delta])).toEqual([
      ['game:sa:R:a:n:1:bet', -20],
      ['game:sa:R:a:n:1:win', 40],
    ]);
  });

  it('giocata persa: esito non ricostruibile (outcome vuoto), nessuna vincita dichiarata, nessun lancio', async () => {
    const t = await setup();
    t.queue.push(0); // 0 verde: perde
    expect(t.svc.play({ user: U, displayName: 'sv', game: 'roulette', bet: 20, choice: 'nero', idemKey: 'sa:R:a:n:2' })).toMatchObject({ ok: true, win: false, outcome: '0 verde', balance: 980 });
    t.queue.push(2); // 2 = nero: vincerebbe
    const again = t.svc.play({ user: U, displayName: 'sv', game: 'roulette', bet: 20, choice: 'nero', idemKey: 'sa:R:a:n:2' });
    expect(again).toMatchObject({ ok: true, duplicate: true, win: false, payout: 0, outcome: '', balance: 980 });
    expect(t.rolls()).toBe(1);
    expect(t.auto.ledger.balance(U)).toBe(980);
    expect(t.auto.ledger.verify().ok).toBe(true);
  });
});

describe('community.game — controlli prima del nuovo tentativo', () => {
  it('cooldown attivo: il nuovo tentativo è un successo idempotente, non «Riprova tra…»', async () => {
    const t = await setup({ cooldownSec: 30, dailyLossCap: 15 });
    t.queue.push(0);
    expect(t.svc.play({ user: U, displayName: 'sv', game: 'dice', bet: 10, choice: '3', idemKey: 'sa:C:a:n:1' })).toMatchObject({ ok: true, win: false });
    // Una nuova giocata è bloccata dal cooldown…
    expect(t.svc.play({ user: U, displayName: 'sv', game: 'dice', bet: 10, choice: '3', idemKey: 'sa:C:a:n:2' }).reason).toMatch(/Riprova/);
    // …ma il nuovo tentativo della stessa giocata riporta l'esito registrato.
    expect(t.svc.play({ user: U, displayName: 'sv', game: 'dice', bet: 10, choice: '3', idemKey: 'sa:C:a:n:1' })).toMatchObject({ ok: true, duplicate: true, win: false });
    expect(t.rolls()).toBe(1);
  });

  it('senza chiave ogni giocata è nuova: due lanci, due puntate', async () => {
    const t = await setup();
    t.queue.push(0, 0);
    t.svc.play({ user: U, displayName: 'sv', game: 'dice', bet: 10, choice: '3', idemKey: null });
    t.clock.t += 1000;
    t.svc.play({ user: U, displayName: 'sv', game: 'dice', bet: 10, choice: '3', idemKey: null });
    expect(t.rolls()).toBe(2);
    expect(t.auto.ledger.balance(U)).toBe(980);
  });

  it.each([
    ['importo diverso', { bet: 20 }],
    ['gioco diverso', { game: 'roulette' as const, choice: 'rosso' }],
    ['utente diverso', { user: 'twitch:altro' }],
  ])('chiave già registrata con %s: conflitto, nessun lancio, nessuna riga', async (_label, over) => {
    const t = await setup();
    t.auto.ledger.post({ user: 'twitch:altro', displayName: 'altro', delta: 1000, kind: 'admin' });
    t.queue.push(0);
    t.svc.play({ user: U, displayName: 'sv', game: 'dice', bet: 10, choice: '3', idemKey: 'sa:X:a:n:1' });
    const before = t.rows();
    t.queue.push(2);
    const r = t.svc.play({ user: U, displayName: 'sv', game: 'dice', bet: 10, choice: '3', idemKey: 'sa:X:a:n:1', ...over });
    expect(r).toMatchObject({ ok: false, conflict: true, win: false, payout: 0 });
    expect(r.reason).toMatch(/Conflitto/);
    expect(r.duplicate).toBeUndefined();
    expect(t.rolls()).toBe(1);
    expect(t.rows()).toEqual(before);
  });
});

describe('addXp con chiave', () => {
  it('stessa chiave e stessi dati: successo idempotente; dati diversi: conflitto senza effetto', async () => {
    const t = await setup();
    expect(t.svc.addXp(U, 'sv', 7, { idemKey: 'autoxp:sa:X:a:n:1' })).toMatchObject({ xp: 7, ok: true, duplicate: false, error: null });
    expect(t.svc.addXp(U, 'sv', 7, { idemKey: 'autoxp:sa:X:a:n:1' })).toMatchObject({ xp: 7, ok: true, duplicate: true, error: null, leveledUp: false });
    expect(t.svc.addXp(U, 'sv', 9, { idemKey: 'autoxp:sa:X:a:n:1' })).toMatchObject({ xp: 7, ok: false, duplicate: false, error: 'conflict' });
    expect(t.svc.addXp('twitch:altro', 'altro', 7, { idemKey: 'autoxp:sa:X:a:n:1' })).toMatchObject({ xp: 0, ok: false, error: 'conflict' });
    expect(t.rows().filter((r) => r.currency === 'xp')).toHaveLength(1);
  });

  it('errore di dominio: XP insufficienti per un addebito', async () => {
    const t = await setup();
    expect(t.svc.addXp(U, 'sv', -5, { idemKey: 'autoxp:sa:X:a:n:2' })).toMatchObject({ ok: false, duplicate: false, error: 'insufficient' });
  });
});

describe('buy con chiave', () => {
  const shop = (t: Awaited<ReturnType<typeof setup>>) => {
    for (const [id, name] of [['p1', 'Premio uno'], ['p2', 'Premio due']] as const)
      t.store.saveItem({ id, name, description: '', cost: 10, enabled: true, stock: null, perUserLimit: 0, perUserWindow: 'ever', cooldownSec: 0, minLevel: 1, roles: [], fulfil: { kind: 'manual' } });
  };

  it('stessi utente e premio: restituisce lo stesso riscatto (duplicate); premio o utente diversi: conflitto', async () => {
    const t = await setup();
    shop(t);
    t.auto.ledger.post({ user: 'twitch:altro', displayName: 'altro', delta: 100, kind: 'admin' });
    const first = t.svc.buy({ user: U, displayName: 'sv', item: 'p1', idemKey: 'buy:sa:X:a:n:1' });
    expect(first.duplicate).toBe(false);
    const again = t.svc.buy({ user: U, displayName: 'sv', item: 'Premio uno', idemKey: 'buy:sa:X:a:n:1' });
    expect(again).toMatchObject({ duplicate: true, redemption: { id: first.redemption.id } });
    const before = { rows: t.rows() };
    for (const o of [{ user: U, item: 'p2' }, { user: 'twitch:altro', item: 'p1' }]) {
      let err: unknown = null;
      try {
        t.svc.buy({ ...o, displayName: 'x', idemKey: 'buy:sa:X:a:n:1' });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(CommunityError);
      expect(err).toMatchObject({ status: 409, code: 'conflict' });
    }
    expect(t.rows()).toEqual(before.rows);
    expect(t.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_redemptions')!.n).toBe(1);
  });
});

describe('sameEffect', () => {
  it('confronta utente, valuta e importo della riga registrata', () => {
    const e = { id: 'x', user: 'twitch:a', currency: 'points' as const, delta: 5, balanceAfter: 5, kind: 'reward', reason: '', idemKey: 'k', ref: null, actor: null, reverses: null, reversedBy: null, createdAt: 0 };
    expect(sameEffect(e, 'twitch:a', 'points', 5)).toBe(true);
    expect(sameEffect(e, 'twitch:b', 'points', 5)).toBe(false);
    expect(sameEffect(e, 'twitch:a', 'xp', 5)).toBe(false);
    expect(sameEffect(e, 'twitch:a', 'points', -5)).toBe(false);
    expect(sameEffect(null, 'twitch:a', 'points', 5)).toBe(false);
  });
});
