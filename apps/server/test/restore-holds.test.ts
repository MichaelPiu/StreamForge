import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { deliveryRef, heldReason, isHeld, tracksHolds, type HoldKind } from '../src/core/restore-holds.ts';
import { RESTORE_SAFETY_MIGRATIONS } from '../src/core/restore-safety.ts';
import { AUTOMATION_SUBSCRIBER } from '../src/modules/automation/engine.ts';
import { redemptionRef } from '../src/modules/community/channel-rewards-delivery.ts';

// Step 4.6.2c.3.4b — lettura delle sospensioni. SQLite vero, con la tabella creata dalla sua migrazione.

let db: Database;
let seq = 0;
const KINDS: HoldKind[] = ['link', 'redemption', 'run', 'delivery'];
const hold = (kind: HoldKind, ref: string, released = false) => {
  const id = `r${++seq}`;
  db.run('INSERT INTO restore_finalizations VALUES (?, 3, ?, ?, ?, 0, 0)', [id, id, 'x', 'x']);
  db.run('INSERT INTO restore_holds (id, restore_id, kind, ref, reason, held_at, released_at, released_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [`h${id}`, id, kind, ref, 'prova', 'x', released ? 'y' : null, released ? 'admin' : null]);
};

beforeEach(async () => {
  db = new Database(':memory:');
  await migrate(db, RESTORE_SAFETY_MIGRATIONS, null);
});
afterEach(() => db.close());

describe('sospensioni: lettura', () => {
  for (const kind of KINDS) {
    it(`${kind}: vale solo una sospensione attiva, dello stesso tipo e della stessa identità`, () => {
      expect(isHeld(db, kind, 'a')).toBe(false);
      hold(kind, 'a', true);
      expect(isHeld(db, kind, 'a'), 'solo rilasciata').toBe(false);
      hold(kind, 'a');
      expect(isHeld(db, kind, 'a'), 'attiva e rilasciata').toBe(true);
      hold(kind, 'a');
      expect(isHeld(db, kind, 'a'), 'più attive').toBe(true);
      for (const other of ['b', 'A', 'a ', 'aa', '', '%']) expect(isHeld(db, kind, other), other).toBe(false);
      for (const k of KINDS) expect(isHeld(db, k, 'a'), k).toBe(k === kind);
      db.run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE released_at IS NULL AND id = (SELECT MIN(id) FROM restore_holds WHERE released_at IS NULL)");
      expect(isHeld(db, kind, 'a'), 'una delle due rilasciata').toBe(true);
      db.run("UPDATE restore_holds SET released_at = 'y', released_by = 'admin' WHERE released_at IS NULL");
      expect(isHeld(db, kind, 'a'), 'tutte rilasciate').toBe(false);
    });
  }

  it('non serve che l’elemento esista ancora: qui la tabella è l’unica', () => {
    hold('run', 'eliminata');
    expect(isHeld(db, 'run', 'eliminata')).toBe(true);
  });

  it('le identità sono quelle scritte dalla finalizzazione', () => {
    expect(deliveryRef('E', AUTOMATION_SUBSCRIBER)).toBe('E:automation.engine');
    hold('delivery', 'E:automation.engine');
    expect([isHeld(db, 'delivery', deliveryRef('E', AUTOMATION_SUBSCRIBER)), isHeld(db, 'delivery', deliveryRef('E', 'community'))]).toEqual([true, false]);
    hold('redemption', redemptionRef({ platform: 'twitch', broadcasterId: '1', redemptionId: 'x' }));
    expect(isHeld(db, 'redemption', 'twitch:1:x')).toBe(true);
  });

  it('un errore SQL vero si propaga: mai «non sospeso»', () => {
    hold('run', 'a');
    expect(isHeld(db, 'run', 'a')).toBe(true);
    db.exec('ALTER TABLE restore_holds RENAME TO altrove');
    for (const ref of ['a', 'b']) expect(() => isHeld(db, 'run', ref)).toThrow(/no such table/);
    db.exec('ALTER TABLE altrove RENAME TO restore_holds');
    expect(isHeld(db, 'run', 'a')).toBe(true);
  });

  it('non scrive nulla e usa l’indice delle sospensioni attive', () => {
    for (let i = 0; i < 50; i++) hold(KINDS[i % 4]!, `e${i}`, i % 3 === 0);
    const all = () => db.all('SELECT * FROM restore_holds ORDER BY id');
    const before = [all(), db.get('SELECT total_changes() AS n')];
    for (const k of KINDS) for (let i = 0; i < 50; i++) isHeld(db, k, `e${i}`);
    expect([all(), db.get('SELECT total_changes() AS n')]).toEqual(before);
    const seen: string[] = [];
    isHeld({ get: (sql: string) => void seen.push(sql) } as never, 'run', 'x');
    expect(db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${seen[0]!}`, ['run', 'x']).map((r) => r.detail)).toEqual([expect.stringMatching(/^SEARCH restore_holds USING (COVERING )?INDEX restore_holds_active \(kind=\? AND ref=\?\)$/)]);
  });

  it('riconosce un database che non può contenerne', async () => {
    expect(tracksHolds(db)).toBe(true);
    const bare = new Database(':memory:');
    expect(tracksHolds(bare)).toBe(false);
    bare.close();
  });

  it('il motivo della finalizzazione resta; un altro errore si conserva in coda', () => {
    const first = 'Sospesa dopo il ripristino di un backup: dettaglio. Errore precedente: x';
    expect(heldReason(first)).toBe(first);
    expect(heldReason(null)).toMatch(/^Sospesa dopo il ripristino di un backup: .*attiva$/);
    expect(heldReason('guasto')).toMatch(/\. Errore precedente: guasto$/);
    expect(heldReason('x'.repeat(2000))).toHaveLength(1000);
  });
});
