import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { LEDGER_MIGRATIONS } from '../src/modules/automation/ledger.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// M4 — registro dei punti (core, D-38). Test automatici, nessuna integrazione esterna.

const BEFORE_LEDGER = AUTOMATION_MIGRATIONS.filter((m) => !LEDGER_MIGRATIONS.includes(m));

async function freshStore(seed?: (db: Database) => void) {
  const dir = tempDir('sf-ledger-');
  const db = new Database(join(dir, 'db.sqlite'));
  if (seed) {
    await migrate(db, BEFORE_LEDGER, join(dir, 'bk'));
    seed(db);
  }
  await migrate(db, AUTOMATION_MIGRATIONS, join(dir, 'bk'));
  return { dir, db, store: new AutomationStore(db) };
}

describe('registro dei punti', () => {
  it('la migrazione apre il registro con i saldi esistenti (0.2.0–M3): SUM(delta) = saldo', async () => {
    const { dir, db, store } = await freshStore((d) => {
      d.run("INSERT INTO automation_points (user, display_name, points, updated_at) VALUES ('twitch:anna', 'Anna', 150, 1), ('twitch:bob', 'Bob', -20, 2), ('twitch:zero', 'Zero', 0, 3)");
    });
    const open = store.ledger.list({ kind: 'opening' });
    expect(open.map((e) => [e.user, e.delta]).sort()).toEqual([
      ['twitch:anna', 150],
      ['twitch:bob', -20],
    ]);
    expect(store.ledger.verify()).toMatchObject({ ok: true, mismatches: [] });
    expect(store.points('twitch:anna')).toBe(150);
    db.close();
    cleanup(dir);
  });

  it('idempotenza: la stessa chiave due volte produce una sola riga e un solo addebito', async () => {
    const { dir, db, store } = await freshStore();
    store.addPoints('twitch:anna', 'Anna', 100, false, { kind: 'admin' });
    const a = store.addPoints('twitch:anna', 'Anna', -30, true, { kind: 'command', idemKey: 'cmd:evt1:c1' });
    const b = store.addPoints('twitch:anna', 'Anna', -30, true, { kind: 'command', idemKey: 'cmd:evt1:c1' });
    expect(a).toMatchObject({ ok: true, balance: 70, duplicate: false });
    expect(b).toMatchObject({ ok: true, balance: 70, duplicate: true });
    expect(store.ledger.list({ user: 'twitch:anna' })).toHaveLength(2);
    expect(store.ledger.verify().ok).toBe(true);
    db.close();
    cleanup(dir);
  });

  it('il saldo non va mai sotto zero con requireBalance, anche con 200 addebiti in parallelo', async () => {
    const { dir, db, store } = await freshStore();
    store.addPoints('twitch:anna', 'Anna', 500, false, { kind: 'admin' });
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => Promise.resolve().then(() => store.addPoints('twitch:anna', 'Anna', -10, true, { kind: 'spend', idemKey: `buy:${i}` }))));
    expect(results.filter((r) => r.ok)).toHaveLength(50);
    expect(store.points('twitch:anna')).toBe(0);
    expect(store.ledger.verify().ok).toBe(true);
    db.close();
    cleanup(dir);
  });

  it('trasferimento atomico: entrambe le righe o nessuna', async () => {
    const { dir, db, store } = await freshStore();
    store.addPoints('twitch:anna', 'Anna', 40, false, { kind: 'admin' });
    expect(store.ledger.transfer({ from: 'twitch:anna', to: 'twitch:bob', amount: 50 }).ok).toBe(false);
    expect(store.ledger.list({ kind: 'transfer' })).toHaveLength(0);
    expect(store.ledger.transfer({ from: 'twitch:anna', to: 'twitch:bob', amount: 25 }).ok).toBe(true);
    expect([store.points('twitch:anna'), store.points('twitch:bob')]).toEqual([15, 25]);
    expect(store.ledger.transfer({ from: 'twitch:anna', to: 'TWITCH:ANNA', amount: 1 }).ok).toBe(false);
    expect(store.ledger.verify().ok).toBe(true);
    db.close();
    cleanup(dir);
  });

  it('storno: una sola volta, mai di un\'apertura, e non sotto zero se i punti sono già spesi', async () => {
    const { dir, db, store } = await freshStore((d) => d.run("INSERT INTO automation_points (user, display_name, points, updated_at) VALUES ('twitch:old', 'Old', 10, 1)"));
    const credit = store.ledger.post({ user: 'twitch:anna', delta: 100, kind: 'admin' });
    if (!credit.ok || !credit.entry) throw new Error('setup');
    store.addPoints('twitch:anna', 'Anna', -80, true, { kind: 'spend' });
    expect(store.ledger.reverse(credit.entry.id, { actor: 'admin', reason: 'errore' })).toMatchObject({ ok: false, reason: 'insufficient' });
    const r = store.ledger.reverse(credit.entry.id, { actor: 'admin', reason: 'errore', allowNegative: true });
    expect(r).toMatchObject({ ok: true, balance: -80 });
    expect(store.ledger.reverse(credit.entry.id, { actor: 'admin', reason: 'di nuovo', allowNegative: true })).toMatchObject({ ok: false, reason: 'already_reversed' });
    const opening = store.ledger.list({ kind: 'opening' })[0]!;
    expect(store.ledger.reverse(opening.id, { actor: 'admin', reason: 'x' })).toMatchObject({ ok: false, reason: 'not_reversible' });
    expect(store.ledger.entry(credit.entry.id)?.reversedBy).toBeTruthy();
    expect(store.ledger.verify().ok).toBe(true);
    db.close();
    cleanup(dir);
  });

  it('azzeramento tracciato: righe reset invece di cancellazioni', async () => {
    const { dir, db, store } = await freshStore();
    store.addPoints('twitch:anna', 'Anna', 30, false, { kind: 'admin' });
    store.addPoints('twitch:bob', 'Bob', 20, false, { kind: 'admin' });
    expect(store.resetPoints(undefined, 'admin')).toBe(2);
    expect(store.leaderboard(10).every((e) => e.points === 0)).toBe(true);
    expect(store.ledger.list({ kind: 'reset' })).toHaveLength(2);
    expect(store.ledger.verify().ok).toBe(true);
    db.close();
    cleanup(dir);
  });

  it('valori non validi rifiutati senza scritture', async () => {
    const { dir, db, store } = await freshStore();
    expect(store.ledger.post({ user: '', delta: 1, kind: 'admin' }).ok).toBe(false);
    expect(store.ledger.post({ user: 'twitch:a', delta: 2e9, kind: 'admin' }).ok).toBe(false);
    expect(store.ledger.post({ user: 'twitch:a', delta: Number.NaN, kind: 'admin' }).ok).toBe(false);
    expect(store.ledger.post({ user: 'twitch:a', delta: 5, kind: 'admin', currency: 'xp' }).ok).toBe(false);
    expect(store.ledger.list()).toHaveLength(0);
    db.close();
    cleanup(dir);
  });
});

describe('registro dei punti dall’API', () => {
  let srv: TestServer;
  let s: Session;
  beforeAll(async () => {
    srv = await startServer();
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
  });

  it('modifica manuale, storico, verifica, storno e azzeramento sono tracciati e auditati', async () => {
    expect((await call(srv.base, s, 'POST', '/api/v1/automation/points', { user: 'anna', delta: 120, reason: 'premio' })).body).toMatchObject({ ok: true, balance: 120 });
    const list = await call<{ id: string; kind: string; actor: string; reason: string }[]>(srv.base, s, 'GET', '/api/v1/automation/points/ledger?user=twitch:anna');
    expect(list.body[0]).toMatchObject({ kind: 'admin', actor: 'admin', reason: 'premio' });
    const rev = await call(srv.base, s, 'POST', `/api/v1/automation/points/ledger/${list.body[0]!.id}/reverse`, { reason: 'errore di battitura' });
    expect(rev.body).toMatchObject({ ok: true, balance: 0 });
    expect((await call(srv.base, s, 'POST', `/api/v1/automation/points/ledger/${list.body[0]!.id}/reverse`, { reason: 'di nuovo' })).status).toBe(409);
    expect((await call(srv.base, s, 'POST', '/api/v1/automation/points/ledger/NOPE/reverse', { reason: 'xxx' })).status).toBe(404);
    await call(srv.base, s, 'POST', '/api/v1/automation/points', { user: 'bob', delta: 5 });
    expect((await call(srv.base, s, 'POST', '/api/v1/automation/points/reset', {})).body).toMatchObject({ removed: 1 });
    expect((await call(srv.base, s, 'GET', '/api/v1/automation/points/verify')).body).toMatchObject({ ok: true });
    const audit = srv.sf.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'points.%' OR action = 'automation.points_reset'");
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['points.adjusted', 'points.reversed', 'automation.points_reset']));
  });
});
