import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import type { StreamEvent } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { EVENT_BUS_MIGRATIONS, EventBus, EventValidationError, backoffMs } from '../src/core/events/bus.ts';
import { createLogger } from '../src/core/logger.ts';
import { LogCapture, cleanup, tempDir, waitUntil } from './helpers.ts';

const log = () => createLogger({ level: 'silent', destination: new LogCapture() });

async function openDb(file: string) {
  const db = new Database(file);
  await migrate(db, EVENT_BUS_MIGRATIONS, null);
  return db;
}

const fast = { backoff: () => 20 };

describe('EventBus persistente', () => {
  it('persiste l’evento prima della consegna e lo consegna ai sottoscrittori durevoli', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    const got: StreamEvent[] = [];
    bus.subscribe('a', (e) => void got.push(e));
    bus.start();
    const { event, duplicate } = bus.publish({ platform: 'system', type: 'follow', sourceId: 's1', user: { id: 'u1', login: 'u1', displayName: 'U1' }, test: true });
    expect(duplicate).toBe(false);
    // Già nel database al ritorno di publish(), prima di qualsiasi consegna.
    expect(bus.getEvent(event.id)).toMatchObject({ type: 'follow', sourceId: 's1', test: true });
    await waitUntil(() => got.length === 1);
    expect(got[0]!.id).toBe(event.id);
    expect(bus.stats()).toMatchObject({ pending: 0, processing: 0, dead: 0, done24h: 1 });
    await bus.stop();
    db.close();
  });

  it('deduplica su (platform, type, sourceId): una sola consegna', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    let n = 0;
    bus.subscribe('a', () => void n++);
    bus.start();
    const first = bus.publish({ platform: 'twitch', type: 'sub', sourceId: 'msg-1' });
    const second = bus.publish({ platform: 'twitch', type: 'sub', sourceId: 'msg-1' });
    const other = bus.publish({ platform: 'twitch', type: 'follow', sourceId: 'msg-1' });
    expect(second.duplicate).toBe(true);
    expect(second.event.id).toBe(first.event.id);
    expect(other.duplicate).toBe(false);
    await waitUntil(() => n === 2);
    await new Promise((r) => setTimeout(r, 80));
    expect(n).toBe(2);
    expect(bus.listEvents()).toHaveLength(2);
    await bus.stop();
    db.close();
  });

  it('ritenta con backoff e passa in dead letter dopo maxAttempts; retryDead la rimette in coda', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    let calls = 0;
    let failUntil = 99;
    bus.subscribe(
      'flaky',
      () => {
        calls++;
        if (calls <= failUntil) throw new Error(`fallimento ${calls}`);
      },
      { maxAttempts: 3, ...fast },
    );
    bus.start();
    const { event } = bus.publish({ platform: 'system', type: 'custom' });
    await waitUntil(() => bus.stats().dead === 1, 3000);
    expect(calls).toBe(3);
    expect(bus.listDead()[0]).toMatchObject({ eventId: event.id, subscriber: 'flaky', attempts: 3, lastError: 'fallimento 3' });

    failUntil = 0; // il problema è stato risolto
    expect(bus.retryDead(event.id, 'flaky')).toBe(true);
    await waitUntil(() => bus.stats().dead === 0 && bus.stats().done24h === 1);
    expect(calls).toBe(4);
    await bus.stop();
    db.close();
  });

  it('un errore temporaneo viene superato dal retry', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    let calls = 0;
    bus.subscribe('a', (_e, attempt) => {
      calls++;
      if (attempt < 3) throw new Error('rete non disponibile');
    }, fast);
    bus.start();
    bus.publish({ platform: 'system', type: 'custom' });
    await waitUntil(() => bus.stats().done24h === 1);
    expect(calls).toBe(3);
    await bus.stop();
    db.close();
  });

  it('un sottoscrittore lento va in timeout e viene ritentato', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    let calls = 0;
    bus.subscribe('slow', async () => {
      calls++;
      if (calls === 1) await new Promise((r) => setTimeout(r, 500));
    }, { timeoutMs: 50, ...fast });
    bus.start();
    bus.publish({ platform: 'system', type: 'custom' });
    await waitUntil(() => bus.stats().done24h === 1, 3000);
    expect(calls).toBeGreaterThanOrEqual(2);
    await bus.stop();
    db.close();
  });

  it('un sottoscrittore in errore non blocca gli altri', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    let good = 0;
    bus.subscribe('bad', () => {
      throw new Error('sempre');
    }, { maxAttempts: 2, ...fast });
    bus.subscribe('good', () => void good++);
    bus.start();
    for (let i = 0; i < 5; i++) bus.publish({ platform: 'system', type: 'custom' });
    await waitUntil(() => good === 5 && bus.stats().dead === 5, 3000);
    await bus.stop();
    db.close();
  });

  it('recupera dopo un riavvio: consegne pendenti e interrotte a metà vengono eseguite', async () => {
    const dir = tempDir();
    const file = join(dir, 'bus.db');
    try {
      // Primo "processo": pubblica 3 eventi ma il sottoscrittore resta bloccato sul primo, poi il processo "muore".
      const db1 = await openDb(file);
      const bus1 = new EventBus({ db: db1, log: log() });
      bus1.subscribe('a', () => new Promise(() => {}), { timeoutMs: 60_000 }); // non termina mai
      bus1.start();
      const ids = [1, 2, 3].map((i) => bus1.publish({ platform: 'system', type: 'custom', sourceId: `e${i}` }).event.id);
      await waitUntil(() => bus1.stats().processing === 1);
      // Crash simulato: il database si chiude e i timer del processo "muoiono" senza stop ordinato.
      db1.close();
      void bus1.stop(0);

      // Secondo "processo" sullo stesso file.
      const db2 = await openDb(file);
      const bus2 = new EventBus({ db: db2, log: log() });
      const got: string[] = [];
      bus2.subscribe('a', (e) => void got.push(e.id));
      expect(bus2.stats()).toMatchObject({ processing: 1, pending: 2 });
      bus2.start();
      await waitUntil(() => got.length === 3);
      expect(got.sort()).toEqual([...ids].sort());
      expect(bus2.stats()).toMatchObject({ pending: 0, processing: 0, done24h: 3 });
      await bus2.stop();
      db2.close();
    } finally {
      cleanup(dir);
    }
  });

  it('consegna in ordine per ciascun sottoscrittore', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    const got: string[] = [];
    bus.subscribe('ordered', async (e) => {
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      got.push(e.sourceId);
    });
    bus.start();
    const expected = Array.from({ length: 30 }, (_, i) => `n${String(i).padStart(2, '0')}`);
    for (const id of expected) bus.publish({ platform: 'system', type: 'custom', sourceId: id });
    await waitUntil(() => got.length === 30, 5000);
    expect(got).toEqual(expected);
    await bus.stop();
    db.close();
  });

  it('notifica gli ascoltatori effimeri dopo il commit (non per i duplicati)', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    const seen: string[] = [];
    bus.onEvent((e) => seen.push(e.sourceId));
    bus.publish({ platform: 'system', type: 'custom', sourceId: 'x' });
    bus.publish({ platform: 'system', type: 'custom', sourceId: 'x' });
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(['x']);
    db.close();
  });

  it('valida gli input', async () => {
    const db = await openDb(':memory:');
    const bus = new EventBus({ db, log: log() });
    expect(() => bus.publish({ platform: 'SYSTEM' as 'system', type: 'custom' })).toThrow(EventValidationError);
    expect(() => bus.publish({ platform: 'system', type: 'a b' })).toThrow(EventValidationError);
    expect(() => bus.publish({ platform: 'system', type: 'custom', amount: { value: Number.NaN, currency: 'EUR' } })).toThrow(EventValidationError);
    expect(() => bus.publish({ platform: 'system', type: 'custom', data: { big: 'x'.repeat(20_000) } })).toThrow(EventValidationError);
    db.close();
  });

  it('backoff esponenziale con tetto a 5 minuti', () => {
    expect(backoffMs(1, 0.5)).toBe(1000);
    expect(backoffMs(4, 0.5)).toBe(8000);
    expect(backoffMs(30, 0.5)).toBe(300_000);
  });
});
