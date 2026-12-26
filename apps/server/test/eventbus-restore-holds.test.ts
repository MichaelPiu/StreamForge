import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { EVENT_BUS_MIGRATIONS, EventBus } from '../src/core/events/bus.ts';
import { createLogger } from '../src/core/logger.ts';
import { RestoreHoldError } from '../src/core/restore-holds.ts';
import { RESTORE_SAFETY_MIGRATIONS } from '../src/core/restore-safety.ts';
import { LogCapture, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.3.4b — una consegna sospesa dopo un ripristino non riparte: né su richiesta, né se la riga è di nuovo viva. SQLite vero;
// prima il bus da solo, poi StreamForge intero. Dati sintetici.

type Delivery = { event_id: string; subscriber: string; status: string; attempts: number; next_attempt_at: number; last_error: string | null; updated_at: number };
let seq = 0;
const hold = (d: Database, eventId: string, subscriber: string, released = false) => {
  const id = `b${++seq}`;
  d.run('INSERT INTO restore_finalizations VALUES (?, 3, ?, ?, ?, 0, 0)', [id, id, 'x', 'x']);
  d.run('INSERT INTO restore_holds (id, restore_id, kind, ref, reason, held_at, released_at, released_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [`h${id}`, id, 'delivery', `${eventId}:${subscriber}`, 'prova', 'x', released ? 'y' : null, released ? 'admin' : null]);
};
const event = (d: Database, id: string) => d.run("INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, data, is_test) VALUES (?, 'twitch', 'channel_points', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, 0)", [id, id, JSON.stringify({ n: id })]);
const delivery = (d: Database, eventId: string, subscriber: string, o: Partial<Delivery> = {}) => {
  const r = { status: 'pending', attempts: 2, next_attempt_at: 5, last_error: null, updated_at: 1, ...o };
  d.run('INSERT INTO event_deliveries (event_id, subscriber, status, attempts, next_attempt_at, last_error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [eventId, subscriber, r.status, r.attempts, r.next_attempt_at, r.last_error, r.updated_at]);
};
const row = (d: Database, eventId: string, subscriber: string) => ({ ...d.get<Delivery>('SELECT * FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [eventId, subscriber])! });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Aspetta che le consegne si fermino, senza fallire: a decidere sono i confronti che seguono. */
const settled = (d: Database) => waitUntil(() => d.get<{ n: number }>("SELECT COUNT(*) AS n FROM event_deliveries WHERE status IN ('pending', 'processing')")!.n === 0, 1500).catch(() => {});
const HELD = /^Sospesa dopo il ripristino di un backup/;

describe('bus', () => {
  let db: Database;
  let bus: EventBus;
  let logs: LogCapture;
  let got: string[];
  const handler = (name: string) => (e: StreamEvent, attempt: number) => void got.push(`${name}:${e.id}:${attempt}`);
  beforeEach(async () => {
    db = new Database(':memory:');
    await migrate(db, [...EVENT_BUS_MIGRATIONS, ...RESTORE_SAFETY_MIGRATIONS], null);
    logs = new LogCapture();
    bus = new EventBus({ db, log: createLogger({ level: 'debug', destination: logs }) });
    got = [];
    bus.subscribe('a', handler('a'), { backoff: () => 20 });
    bus.subscribe('b', handler('b'), { backoff: () => 20 });
  });
  afterEach(async () => {
    await bus.stop();
    db.close();
  });

  it('retryDead rifiuta la consegna sospesa senza toccarla, in qualunque stato; le altre ripartono', async () => {
    for (const id of ['E', 'F']) {
      event(db, id);
      for (const s of ['a', 'b']) delivery(db, id, s, { status: 'dead', last_error: 'guasto', attempts: 8 });
    }
    hold(db, 'E', 'a');
    bus.start();
    for (const status of ['dead', 'pending', 'processing', 'done']) {
      db.run("UPDATE event_deliveries SET status = ?, next_attempt_at = ? WHERE event_id = 'E' AND subscriber = 'a'", [status, Date.now() + 3_600_000]);
      const before = row(db, 'E', 'a');
      expect(() => bus.retryDead('E', 'a'), status).toThrow(RestoreHoldError);
      expect(row(db, 'E', 'a')).toEqual(before);
    }
    db.run("UPDATE event_deliveries SET status = 'dead' WHERE event_id = 'E' AND subscriber = 'a'");
    expect([bus.retryDead('E', 'b'), bus.retryDead('F', 'a'), bus.retryDead('F', 'assente'), bus.retryDead('G', 'a')]).toEqual([true, true, false, false]);
    await waitUntil(() => got.length === 2);
    await pause(60);
    expect(got.sort()).toEqual(['a:F:1', 'b:E:1']);
  });

  it('una sospensione rimasta senza la sua consegna non inventa un rifiuto: la consegna non esiste', () => {
    hold(db, 'ASSENTE', 'a');
    expect(bus.retryDead('ASSENTE', 'a')).toBe(false);
  });

  it('di nuovo in attesa o in corso: torna ferma con gli stessi tentativi, senza bloccare le altre né girare a vuoto', async () => {
    for (const id of ['E1', 'E2', 'E3', 'E4']) event(db, id);
    delivery(db, 'E1', 'a', { last_error: 'guasto' });
    delivery(db, 'E2', 'a', { status: 'processing', attempts: 5, last_error: 'Sospesa dopo il ripristino di un backup: motivo originale' });
    delivery(db, 'E3', 'a');
    for (const id of ['E1', 'E2']) delivery(db, id, 'b');
    for (const id of ['E1', 'E2']) hold(db, id, 'a');
    const events = db.all('SELECT * FROM events ORDER BY id');
    const holds = db.all('SELECT * FROM restore_holds');
    bus.start();
    await settled(db);
    await pause(80);
    expect(got.sort()).toEqual(['a:E3:3', 'b:E1:3', 'b:E2:3']);
    expect(row(db, 'E1', 'a')).toMatchObject({ status: 'dead', attempts: 2, next_attempt_at: 5, last_error: expect.stringMatching(/^Sospesa dopo il ripristino di un backup: .*Errore precedente: guasto$/) });
    expect(row(db, 'E2', 'a')).toMatchObject({ status: 'dead', attempts: 5, next_attempt_at: 5, last_error: 'Sospesa dopo il ripristino di un backup: motivo originale' });
    expect(logs.text.match(/Consegna sospesa dopo un ripristino/g)).toHaveLength(2);
    expect(db.all('SELECT * FROM events ORDER BY id')).toEqual(events);
    expect(db.all('SELECT * FROM restore_holds')).toEqual(holds);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM event_deliveries')!.n).toBe(5);
    // Il bus continua a lavorare per lo stesso sottoscrittore.
    const { event: e } = bus.publish({ platform: 'system', type: 'follow', sourceId: 'dopo' });
    await waitUntil(() => got.includes(`a:${e.id}:1`));
  });

  it('una sospensione rilasciata non ferma nulla; più sospensioni attive valgono come una', async () => {
    for (const id of ['LIBERA', 'MISTA', 'DOPPIA']) event(db, id);
    delivery(db, 'LIBERA', 'a', { status: 'dead' });
    delivery(db, 'MISTA', 'a');
    delivery(db, 'DOPPIA', 'a');
    hold(db, 'LIBERA', 'a', true);
    hold(db, 'MISTA', 'a', true);
    hold(db, 'MISTA', 'a');
    hold(db, 'DOPPIA', 'a');
    hold(db, 'DOPPIA', 'a');
    bus.start();
    expect(bus.retryDead('LIBERA', 'a')).toBe(true);
    await settled(db);
    await pause(60);
    expect(got).toEqual(['a:LIBERA:1']);
    expect([row(db, 'MISTA', 'a').status, row(db, 'DOPPIA', 'a').status]).toEqual(['dead', 'dead']);
    db.run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE released_at IS NULL AND ref = 'DOPPIA:a'");
    expect(bus.retryDead('DOPPIA', 'a')).toBe(true);
    await waitUntil(() => got.length === 2);
  });

  it('sospensioni illeggibili: nulla si consegna e nulla si ripete, nemmeno le consegne ordinarie', async () => {
    event(db, 'E');
    delivery(db, 'E', 'a');
    delivery(db, 'E', 'b', { status: 'dead' });
    bus.start();
    db.exec('ALTER TABLE restore_holds RENAME TO altrove');
    const before = row(db, 'E', 'b');
    expect(() => bus.retryDead('E', 'b')).toThrow(/no such table/);
    expect(row(db, 'E', 'b')).toEqual(before);
    await waitUntil(() => logs.text.includes('Dispatcher eventi: errore'));
    await pause(60);
    expect(got).toEqual([]);
    expect(row(db, 'E', 'a')).toMatchObject({ status: 'pending', attempts: 2 });
    expect(logs.text.match(/Dispatcher eventi: errore/g)).toHaveLength(1);
    db.exec('ALTER TABLE altrove RENAME TO restore_holds');
    expect(bus.retryDead('E', 'b')).toBe(true);
    await waitUntil(() => got.length === 2);
    expect(got.sort()).toEqual(['a:E:3', 'b:E:1']);
  });
});

describe('StreamForge', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  const db = () => srv.sf.ctx.db;
  const SUB = 'automation.engine';
  const retry = (eventId: string, subscriber = SUB, as: Session | null = s, headers?: Record<string, string>) => call<{ error?: string; message?: string }>(srv.base, as, 'POST', '/api/v1/events/deliveries/retry', { eventId, subscriber }, headers);
  const audits = (target: string) => db().all<{ action: string; actor_type: string; actor_id: string | null; details: string | null }>('SELECT action, actor_type, actor_id, details FROM audit_log WHERE target = ? ORDER BY id', [target]);
  const BLOCKED = 'events.restore_hold_blocked';

  beforeAll(async () => {
    dir = tempDir('sf-bus-holds-');
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
  }, 30_000);
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('Riprova su una consegna sospesa: 409 `restore_hold`, riga identica, una voce di audit per richiesta', async () => {
    event(db(), 'H');
    delivery(db(), 'H', SUB, { status: 'dead', last_error: 'x' });
    hold(db(), 'H', SUB);
    const before = row(db(), 'H', SUB);
    for (const n of [1, 2]) {
      const r = await retry('H');
      expect([r.status, r.body.error]).toEqual([409, 'restore_hold']);
      expect(r.body.message).toMatch(/ripristino/);
      const me = db().get<{ id: string }>("SELECT id FROM users WHERE username = 'admin'")!.id;
      expect(audits(`H/${SUB}`)).toEqual(Array.from({ length: n }, () => ({ action: BLOCKED, actor_type: 'user', actor_id: me, details: null })));
    }
    expect(row(db(), 'H', SUB)).toEqual(before);
  });

  it('assente, non fallita, corpo non valido, senza sessione, CSRF e Origin: come prima, senza audit', async () => {
    event(db(), 'N');
    delivery(db(), 'N', SUB, { status: 'done' });
    expect((await retry('N')).status).toBe(404);
    expect((await retry('MAI')).status).toBe(404);
    expect((await call(srv.base, s, 'POST', '/api/v1/events/deliveries/retry', { eventId: 'H' })).status).toBe(400);
    const was = audits(`H/${SUB}`);
    expect((await retry('H', SUB, null)).status).toBe(401);
    expect((await retry('H', SUB, { ...s, csrf: 'errato' })).status).toBe(403);
    expect((await retry('H', SUB, s, { origin: 'https://altrove.example' })).status).toBe(403);
    expect([audits(`N/${SUB}`), audits(`MAI/${SUB}`), audits(`H/${SUB}`)]).toEqual([[], [], was]);
  });

  it('ordinaria o con la sospensione rilasciata: riparte e l’audit è quello di sempre', async () => {
    for (const id of ['O', 'R']) {
      event(db(), id);
      delivery(db(), id, SUB, { status: 'dead' });
    }
    hold(db(), 'R', SUB, true);
    for (const id of ['O', 'R']) {
      expect((await retry(id)).status).toBe(200);
      await waitUntil(() => row(db(), id, SUB).status === 'done');
      expect(audits(`${id}/${SUB}`).map((x) => x.action)).toEqual(['events.delivery_retry']);
    }
  });

  it('audit non scrivibile: resta 409 e nulla riparte. Sospensioni illeggibili: 500, mai un falso `restore_hold`', async () => {
    const before = row(db(), 'H', SUB);
    const n = audits(`H/${SUB}`).length;
    db().exec("CREATE TRIGGER ferma BEFORE INSERT ON audit_log WHEN NEW.action = 'events.restore_hold_blocked' BEGIN SELECT RAISE(ABORT, 'audit pieno'); END");
    const refused = await retry('H');
    db().exec('DROP TRIGGER ferma');
    expect([refused.status, refused.body.error]).toEqual([409, 'restore_hold']);
    db().exec('ALTER TABLE restore_holds RENAME TO altrove');
    const broken = await retry('H');
    db().exec('ALTER TABLE altrove RENAME TO restore_holds');
    expect(broken.status).toBe(500);
    expect(broken.body.error).not.toBe('restore_hold');
    expect(audits(`H/${SUB}`)).toHaveLength(n);
    expect(row(db(), 'H', SUB)).toEqual(before);
  });

  it('riavvio con una consegna sospesa di nuovo in corso: resta ferma, le ordinarie si concludono', async () => {
    await srv.close();
    const d = new Database(join(dir, 'streamforge.db'));
    for (const id of ['P', 'Q', 'Z']) event(d, id);
    delivery(d, 'P', SUB, { status: 'processing' });
    delivery(d, 'Q', SUB);
    delivery(d, 'Z', SUB, { status: 'processing' });
    for (const id of ['P', 'Q']) hold(d, id, SUB);
    d.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    await settled(db());
    expect(row(db(), 'Z', SUB).status).toBe('done');
    for (const id of ['P', 'Q']) expect(row(db(), id, SUB)).toMatchObject({ status: 'dead', attempts: 2, next_attempt_at: 5, last_error: expect.stringMatching(HELD) });
    expect((await retry('P')).status).toBe(409);
  }, 20_000);
});
