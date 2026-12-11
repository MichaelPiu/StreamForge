import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { CommunityService } from '../src/modules/community/service.ts';
import { cleanup, tempDir } from './helpers.ts';

// Step 4.4.6a — Riproduzione test-only del possibile difetto G-1 in CommunityService.play.
// play() cerca la chiave idempotente solo tra le ultime 5 righe 'game' dell'utente. Se la puntata
// originale è uscita da quella finestra, il nuovo tentativo con la stessa chiave non viene fermato:
// ledger.post della puntata risponde duplicate:true (nessun nuovo addebito), ma play non lo controlla,
// rilancia e, se vince, registra una vincita `game:<chiave>:win` mai esistita.
// Step 4.4.7: play cerca ora la puntata con la chiave esatta (ledger.entryByKey), prima di cooldown e
// limiti, e su una puntata già registrata ricostruisce l'esito dalle righe senza un nuovo lancio. Gli
// scenari di riproduzione restano; le aspettative «DIFETTO» sono diventate test di regressione.
// Esito del lancio deterministico: random iniettato (dado = random(6) + 1). Nessun timer, nessuna rete.

const USER = 'twitch:g1';
const KEY = 'K1';

type Rows = { kind: string; delta: number; idem_key: string | null; balance_after: number }[];

let closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers) c();
  closers = [];
});

async function setup() {
  const dir = tempDir('sf-g1-');
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS], join(dir, 'bk'));
  const clock = { t: new Date(2026, 11, 1, 12, 0, 0).getTime() };
  const auto = new AutomationStore(db, () => clock.t);
  const store = new CommunityStore(db);
  const s = structuredClone(DEFAULT_COMMUNITY_SETTINGS);
  // Nessun cooldown né limite di perdita: isolano la finestra delle 5 righe dagli altri controlli.
  Object.assign(s.games, { enabled: true, dice: true, cooldownSec: 0, dailyLossCap: 0, minBet: 10, maxBet: 500 });
  store.saveSettings(s);
  const rolls: number[] = [];
  const queue: number[] = [];
  const svc = new CommunityService(store, {
    ledger: auto.ledger,
    publish: () => {},
    blocked: () => false,
    runAction: () => null,
    notify: () => {},
    audit: () => {},
    // Ogni chiamata consuma il prossimo valore della coda; registra le chiamate per contare i lanci.
    random: (max) => {
      const v = queue.shift();
      if (v === undefined) throw new Error('coda random vuota');
      rolls.push(v);
      return v % max;
    },
    now: () => clock.t,
  });
  closers.push(() => (db.close(), cleanup(dir)));
  auto.ledger.post({ user: USER, displayName: 'g1', delta: 1000, kind: 'admin', reason: 'fondi test' });
  // Righe ordinate come le legge play (created_at DESC, id DESC): avanzare l'orologio rende l'ordine certo.
  const tick = () => (clock.t += 1000);
  const play = (idemKey: string | null, die: number) => {
    tick();
    queue.push(die - 1); // dado = random(6) + 1
    return svc.play({ user: USER, displayName: 'g1', game: 'dice', bet: 10, choice: '3', idemKey });
  };
  const rows = (): Rows => db.all('SELECT kind, delta, idem_key, balance_after FROM points_ledger WHERE user = ? ORDER BY created_at, id', [USER]);
  /** Nuovo tentativo: accoda un lancio che NON deve essere consumato; restituisce esito e coda residua. */
  const retry = (idemKey: string, die: number) => {
    const r = play(idemKey, die);
    return { r, unused: queue.splice(0) };
  };
  return { auto, svc, db, rolls, queue, play, retry, rows, balance: () => auto.ledger.balance(USER) };
}

describe('G-1 — nuovo tentativo dentro la finestra che il vecchio controllo leggeva (5 righe)', () => {
  it('CORRETTO: riconosciuto come già eseguito, nessun lancio, nessuna riga', async () => {
    const t = await setup();
    expect(t.play(KEY, 1)).toMatchObject({ ok: true, win: false }); // puntata persa: −10
    for (let i = 0; i < 4; i++) t.play(null, 1); // 4 giocate perse: la puntata originale è la 5ª riga
    const before = { rows: t.rows().length, balance: t.balance(), rolls: t.rolls.length };
    expect(before.balance).toBe(1000 - 50);
    // Prima: { ok: false, reason: 'Giocata già registrata' }. Ora successo idempotente.
    const { r, unused } = t.retry(KEY, 3);
    expect(r).toMatchObject({ ok: true, duplicate: true, win: false, payout: 0, outcome: '', balance: before.balance });
    expect(unused).toEqual([2]); // il valore accodato non è stato consumato: nessun lancio
    expect(t.rolls.length).toBe(before.rolls);
    expect(t.rows().length).toBe(before.rows);
    expect(t.balance()).toBe(before.balance);
  });
});

describe('G-1 — nuovo tentativo dopo che la puntata è uscita dalla finestra', () => {
  it('CORRETTO (era DIFETTO): puntata originale persa, lancio vincente accodato → nessun lancio, nessuna vincita', async () => {
    const t = await setup();
    expect(t.play(KEY, 1)).toMatchObject({ ok: true, win: false, balance: 990 });
    for (let i = 0; i < 5; i++) t.play(null, 1); // 5 giocate perse: la puntata originale è la 6ª riga
    const beforeRows = t.rows();
    const beforeBalance = t.balance();
    const beforeRolls = t.rolls.length;
    expect(beforeBalance).toBe(1000 - 60);
    expect(beforeRows.filter((r) => r.idem_key?.startsWith(`game:${KEY}:`)).map((r) => r.idem_key)).toEqual([`game:${KEY}:bet`]);

    const { r, unused } = t.retry(KEY, 3); // il 3 vincerebbe, ma non deve essere lanciato
    // Prima: { ok: true, win: true, payout: 60 } e +60 senza puntata.
    // Esito non ricostruibile nel testo (la riga di puntata non contiene il lancio): outcome vuoto.
    expect(r).toMatchObject({ ok: true, duplicate: true, win: false, payout: 0, outcome: '', bet: 10, balance: beforeBalance });
    expect(unused).toEqual([2]);
    expect(t.rolls.length).toBe(beforeRolls);
    expect(t.rows()).toEqual(beforeRows);
    expect(t.rows().some((x) => x.idem_key === `game:${KEY}:win`)).toBe(false);
    expect(t.balance()).toBe(beforeBalance);
    expect(t.auto.ledger.verify()).toMatchObject({ ok: true, mismatches: [] });
    // Bilancio della chiave K1: solo la puntata persa.
    expect(t.rows().filter((x) => x.idem_key?.startsWith(`game:${KEY}:`)).reduce((s, x) => s + x.delta, 0)).toBe(-10);
  });

  it('CORRETTO (era DIFETTO): puntata originale persa, lancio perdente accodato → nessun esito inventato', async () => {
    const t = await setup();
    t.play(KEY, 1);
    for (let i = 0; i < 5; i++) t.play(null, 1);
    const before = { rows: t.rows(), balance: t.balance(), rolls: t.rolls.length };
    const { r, unused } = t.retry(KEY, 6);
    // Prima: { ok: true, outcome: '6' } per un lancio mai registrato.
    expect(r).toMatchObject({ ok: true, duplicate: true, win: false, payout: 0, outcome: '' });
    expect(unused).toEqual([5]);
    expect(t.rolls.length).toBe(before.rolls);
    expect(t.rows()).toEqual(before.rows);
    expect(t.balance()).toBe(before.balance);
    expect(t.auto.ledger.verify().ok).toBe(true);
  });

  it('CORRETTO (era DIFETTO): puntata originale vinta → esito originale ricostruito, nessun nuovo accredito', async () => {
    const t = await setup();
    expect(t.play(KEY, 3)).toMatchObject({ ok: true, win: true, payout: 60, balance: 1050, outcome: '3' });
    // La giocata vinta occupa 2 righe (bet, win): 5 giocate perse spingono :bet al 7° posto.
    for (let i = 0; i < 5; i++) t.play(null, 1);
    const before = { rows: t.rows(), balance: t.balance(), rolls: t.rolls.length };
    const { r, unused } = t.retry(KEY, 1); // l'1 perderebbe: il risultato deve restare quello originale
    expect(r).toMatchObject({ ok: true, duplicate: true, win: true, payout: 60, outcome: '3', balance: before.balance });
    expect(unused).toEqual([0]);
    expect(t.rolls.length).toBe(before.rolls);
    expect(t.rows()).toEqual(before.rows);
    expect(t.balance()).toBe(before.balance);
    expect(t.auto.ledger.verify().ok).toBe(true);
  });

  it('CORRETTO (era DIFETTO): nessuna finestra — con 4, 5 o 20 giocate successive la chiave è sempre trovata', async () => {
    const t = await setup();
    t.play('W4', 1);
    for (let i = 0; i < 4; i++) t.play(null, 1);
    expect(t.retry('W4', 3).r).toMatchObject({ ok: true, duplicate: true, win: false });
    t.play(null, 1); // ora le giocate successive sono 5
    expect(t.retry('W4', 3).r).toMatchObject({ ok: true, duplicate: true, win: false }); // prima: { ok: true, win: true }
    for (let i = 0; i < 15; i++) t.play(null, 1);
    const before = { rows: t.rows().length, balance: t.balance() };
    expect(t.retry('W4', 3)).toEqual({ r: expect.objectContaining({ ok: true, duplicate: true, win: false }), unused: [2] });
    expect({ rows: t.rows().length, balance: t.balance() }).toEqual(before);
  });
});
