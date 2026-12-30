import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/core/audit.ts';
import { Database } from '../src/core/db/database.ts';
import { createLogger } from '../src/core/logger.ts';
import { RESTORE_PROTOCOL, finalizeRestore, type RestoreIdentity } from '../src/core/restore-safety.ts';
import { redemptionIdemKey, redemptionRef } from '../src/modules/community/channel-rewards-delivery.ts';
import { holdChannelRewards, type ChannelRewardHolds } from '../src/modules/community/channel-rewards-restore.ts';
import { cleanup, login, startServer, tempDir } from './helpers.ts';

// Step 4.6.2c.3.2b — quali collegamenti e riscatti si sospendono dopo un ripristino, e che cosa non deve cambiare. SQLite vero, con lo schema
// completo dell'applicazione, e `finalizeRestore` vera; nessun modulo avviato. Arresti reali, backup e marker: restore-safety.test.ts.

const root = tempDir('sf-rewards-restore-');
const template = join(root, 'template');
const log = createLogger({ level: 'silent' });
let seq = 0;
const opened: Database[] = [];

beforeAll(async () => {
  const s = await startServer({ dataDir: template });
  await login(s.base);
  await s.close();
}, 20_000);
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.unstubAllGlobals();
});
afterAll(() => cleanup(root));

type Row = Record<string, unknown>;
const rows = (db: Database, sql: string): Row[] => db.all<Row>(sql).map((r) => ({ ...r }));

function open(): { db: Database; dir: string } {
  const dir = join(root, `d${++seq}`);
  mkdirSync(join(dir, 'restore'), { recursive: true });
  mkdirSync(join(dir, 'keys'));
  cpSync(join(template, 'streamforge.db'), join(dir, 'streamforge.db'));
  writeFileSync(join(dir, 'restore', 'finalize.json'), '{}');
  const db = new Database(join(dir, 'streamforge.db'));
  opened.push(db);
  return { db, dir };
}

/** La finalizzazione vera, con le sospensioni vere. */
function restore(db: Database, dir: string, restoreId: string, hold = (id: string, at: string): object => holdChannelRewards(db, id, at)): ChannelRewardHolds & Row {
  const m: RestoreIdentity = { restoreId, stagedAt: '2026-01-02', backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', migrations: 1, binding: `b-${restoreId}` } as never;
  finalizeRestore(db, dir, m, {
    log,
    audit: new AuditLog(db),
    revokeSessions: () => db.run('DELETE FROM sessions').changes,
    revokeBridgeDevices: () => db.run("UPDATE bridge_devices SET revoked_at = 'x' WHERE revoked_at IS NULL").changes,
    hold,
  });
  const all = rows(db, "SELECT details FROM audit_log WHERE action = 'backup.restored'").map((r) => JSON.parse(String(r.details)) as ChannelRewardHolds & Row);
  const mine = all.filter((d) => d.restoreId === restoreId);
  expect(mine).toHaveLength(1);
  return mine[0]!;
}

const insert = (db: Database, table: string, r: Row) => db.run(`INSERT INTO ${table} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, Object.values(r) as never);
const link = (db: Database, id: string, o: Row = {}) =>
  insert(db, 'community_reward_links', { id, platform: 'twitch', broadcaster_id: '1', reward_id: `r-${id}`, reward_title: 'Premio', kind: 'inventory', item_id: 'oggetto', quantity: 3, expires_in_sec: 60, action_id: `w-${id}`, auto_fulfill: 1, auto_cancel: 1, enabled: 1, active_since: 1000, archived_at: null, created_at: 1, updated_at: 7, ...o });
const redemption = (db: Database, id: string, o: Row = {}) =>
  insert(db, 'community_reward_redemptions', { platform: 'twitch', broadcaster_id: '1', redemption_id: id, reward_id: 'r-l', link_id: 'l', user: 'twitch:u', redeemed_at: 5, applied: '{"kind":"inventory","itemId":"oggetto"}', local_status: 'received', op_id: o.local_status === 'delivered' ? 'op' : null, remote_status: 'unknown', remote_observed_at: null, remote_pending: null, error_code: null, created_at: 1, updated_at: 7, ...o });
const holds = (db: Database, where = '1') => rows(db, `SELECT * FROM restore_holds WHERE ${where} ORDER BY kind, ref, held_at, id`);
const release = (db: Database, where: string) => db.run(`UPDATE restore_holds SET released_at = '2026-02-01', released_by = 'admin' WHERE ${where}`).changes;
/** Tutte le tabelle, tranne quelle indicate. */
function dump(db: Database, except: string[] = []): Record<string, Row[]> {
  const names = rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => String(r.name)).filter((n) => !except.includes(n));
  return Object.fromEntries(names.map((n) => [n, rows(db, `SELECT * FROM ${n}`)]));
}
const NONE = { linksHeld: 0, linksDisabled: 0, linkAnomalies: 0, redemptionsHeld: 0, redemptionAnomalies: 0, holdsAlreadyActive: 0, duplicateActiveHolds: 0 };

describe('collegamenti', () => {
  const cases: [string, Row, null | { enabled: number; activeSince: number | null }][] = [
    ['Inventory attivo', {}, { enabled: 1, activeSince: 1000 }],
    ['ad azione attivo', { kind: 'action', item_id: null, quantity: null, expires_in_sec: null, target_action_id: 'bersaglio', auto_fulfill: 0, auto_cancel: 0 }, { enabled: 1, activeSince: 1000 }],
    ['acceso senza inizio di attività', { active_since: null }, { enabled: 1, activeSince: null }],
    ['spento con inizio di attività', { enabled: 0 }, { enabled: 0, activeSince: 1000 }],
    ['mai attivato', { enabled: 0, active_since: null }, null],
    ['archiviato, con inizio di attività', { enabled: 0, archived_at: 9 }, null],
    ['oggetto inesistente e quantità oltre i limiti dell’oggetto', { item_id: 'inesistente', quantity: 10_000 }, { enabled: 1, activeSince: 1000 }],
    ['di un altro canale', { broadcaster_id: '222' }, { enabled: 1, activeSince: 1000 }],
  ];
  for (const [name, o, previous] of cases) {
    it(`${name}: ${previous ? 'sospeso e spento, resto invariato' : 'invariato'}`, () => {
      const { db, dir } = open();
      link(db, 'l', o);
      const [before] = rows(db, 'SELECT * FROM community_reward_links');
      const counts = restore(db, dir, 'r1');
      const [after] = rows(db, 'SELECT * FROM community_reward_links');
      if (!previous) {
        expect(after).toEqual(before);
        expect(holds(db)).toEqual([]);
        expect(counts).toMatchObject(NONE);
        return;
      }
      expect(after).toEqual({ ...before, enabled: 0, active_since: null, updated_at: after!.updated_at });
      const [h, ...more] = holds(db);
      expect(more).toEqual([]);
      expect(h).toMatchObject({ restore_id: 'r1', kind: 'link', ref: 'l', reason: 'link_active', released_at: null, released_by: null });
      expect(JSON.parse(String(h!.previous))).toEqual({ ...previous, updatedAt: 7 });
      expect(after!.updated_at).toBe(Date.parse(String(h!.held_at)));
      expect(counts).toMatchObject({ ...NONE, linksHeld: 1, linksDisabled: previous.enabled });
    });
  }

  it('wrapper mancante, modificato o acceso: stessa regola, azioni e trigger non si toccano', () => {
    const { db, dir } = open();
    for (const id of ['manca', 'modificato', 'acceso']) link(db, id);
    for (const id of ['modificato', 'acceso']) {
      insert(db, 'automation_actions', { id: `w-${id}`, name: id, enabled: 1, def: '{"creata":"dall’utente"}', created_at: 'x', updated_at: 'x' });
      insert(db, 'automation_triggers', { id: `t-${id}`, action_id: `w-${id}`, type: 'event.channel_points', enabled: 1, criteria: '{}' });
    }
    const pick = () => [rows(db, 'SELECT * FROM automation_actions'), rows(db, 'SELECT * FROM automation_triggers')];
    const before = pick();
    expect(restore(db, dir, 'r1')).toMatchObject({ ...NONE, linksHeld: 3, linksDisabled: 3 });
    expect(pick()).toEqual(before);
    expect(rows(db, 'SELECT DISTINCT enabled, active_since FROM community_reward_links')).toEqual([{ enabled: 0, active_since: null }]);
  });

  it('già sospeso e spento: nessun duplicato, l’originale resta identico', () => {
    const { db, dir } = open();
    link(db, 'l');
    restore(db, dir, 'r1');
    const [was, row] = [holds(db), rows(db, 'SELECT * FROM community_reward_links')];
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, holdsAlreadyActive: 1 });
    expect(holds(db)).toEqual(was);
    expect(rows(db, 'SELECT * FROM community_reward_links')).toEqual(row);
  });

  for (const [name, set, off] of [['riacceso', 'enabled = 1, active_since = 2000', 1], ['spento ma con un nuovo inizio di attività', 'active_since = 2000', 0]] as const) {
    it(`già sospeso ma ${name}: spento di nuovo, anomalia contata, nessuna seconda sospensione`, () => {
      const { db, dir } = open();
      link(db, 'l');
      restore(db, dir, 'r1');
      const was = holds(db);
      db.exec(`UPDATE community_reward_links SET ${set}`);
      expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, linksDisabled: off, linkAnomalies: 1, holdsAlreadyActive: 1 });
      expect(rows(db, 'SELECT enabled, active_since FROM community_reward_links')).toEqual([{ enabled: 0, active_since: null }]);
      expect(holds(db)).toEqual(was);
      expect(JSON.parse(String(was[0]!.previous))).toMatchObject({ enabled: 1, activeSince: 1000 });
    });
  }

  it('sospensione rilasciata: se è di nuovo attivo ne nasce una nuova, se è spento no; lo storico resta', () => {
    const { db, dir } = open();
    link(db, 'l');
    link(db, 'spento');
    restore(db, dir, 'r1');
    expect(release(db, '1')).toBe(2);
    const was = holds(db);
    db.exec("UPDATE community_reward_links SET enabled = 1, active_since = 3000 WHERE id = 'l'");
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, linksHeld: 1, linksDisabled: 1 });
    expect(holds(db, "restore_id = 'r1'")).toEqual(was);
    expect(holds(db, "restore_id = 'r2'")).toMatchObject([{ kind: 'link', ref: 'l', released_at: null }]);
  });

  it('archiviato dopo la sospensione: la sospensione resta e non se ne crea un’altra', () => {
    const { db, dir } = open();
    link(db, 'l');
    restore(db, dir, 'r1');
    db.exec('UPDATE community_reward_links SET archived_at = 5');
    const was = holds(db);
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, holdsAlreadyActive: 1 });
    expect(holds(db)).toEqual(was);
  });
});

describe('riscatti', () => {
  const LOCAL = ['received', 'started', 'delivered', 'rejected'];
  const PENDING = [null, 'FULFILLED', 'CANCELED'];
  const REMOTE = ['unknown', 'unfulfilled', 'fulfilled', 'canceled'];
  /** Scritta a mano, non con la stessa espressione del codice: `null` = non si sospende. */
  const COHERENT = new Set(['delivered FULFILLED unknown', 'delivered FULFILLED unfulfilled', 'rejected CANCELED unknown', 'rejected CANCELED unfulfilled']);
  const want = (local: string, pending: string | null, remote: string) => (pending ? (COHERENT.has(`${local} ${pending} ${remote}`) ? 'remote_pending' : 'incoherent') : local === 'received' || local === 'started' ? local : null);

  it('tutte le 48 combinazioni: 40 sospese (28 incoerenti), 8 no; nessuna riga cambia', () => {
    const { db, dir } = open();
    link(db, 'l');
    const expected = new Map<string, string | null>();
    for (const local of LOCAL) for (const pending of PENDING) for (const remote of REMOTE) {
      const id = `${local}-${pending}-${remote}`;
      redemption(db, id, { local_status: local, remote_pending: pending, remote_status: remote, remote_observed_at: remote === 'unknown' ? null : 77, run_id: 'run', error_code: local === 'rejected' ? 'limit' : null });
      expected.set(`twitch:1:${id}`, want(local, pending, remote));
    }
    const before = rows(db, 'SELECT * FROM community_reward_redemptions');
    expect(before).toHaveLength(48);
    const counts = restore(db, dir, 'r1');
    expect(rows(db, 'SELECT * FROM community_reward_redemptions')).toEqual(before);

    const got = new Map(holds(db, "kind = 'redemption'").map((h) => [h.ref, h]));
    for (const [ref, reason] of expected) expect(got.get(ref)?.reason ?? null, ref).toBe(reason);
    expect(got.size).toBe(40);
    expect([...got.values()].filter((h) => h.reason === 'incoherent')).toHaveLength(28);
    expect(counts).toMatchObject({ redemptionsHeld: 40, redemptionAnomalies: 28 });
    for (const r of before) {
      const h = got.get(`twitch:1:${String(r.redemption_id)}`);
      if (h) expect(JSON.parse(String(h.previous))).toEqual({ localStatus: r.local_status, remoteStatus: r.remote_status, remotePending: r.remote_pending, remoteObservedAt: r.remote_observed_at, errorCode: r.error_code, updatedAt: r.updated_at });
    }
  });

  it('identità canonica: la stessa di audit e inventario, separata per canale, indipendente dal collegamento', () => {
    const { db, dir } = open();
    link(db, 'l');
    const long = 'Z'.repeat(80);
    const keys = [['1', 'x'], ['2', 'x'], ['12', 'x'], ['1', '2x'], ['9'.repeat(20), long]] as const;
    for (const [broadcaster_id, id] of keys) redemption(db, id, { broadcaster_id });
    restore(db, dir, 'r1');
    const refs = holds(db, "kind = 'redemption'").map((h) => String(h.ref));
    const canonical = keys.map(([broadcasterId, redemptionId]) => ({ platform: 'twitch' as const, broadcasterId, redemptionId }));
    expect(refs.sort()).toEqual(canonical.map(redemptionRef).sort());
    expect(new Set(refs).size).toBe(5);
    for (const k of canonical) expect(redemptionIdemKey(k)).toBe(`cprw:${redemptionRef(k)}`);
    // Un altro collegamento per la stessa riga non cambia l'elemento sospeso.
    link(db, 'altro');
    db.exec("UPDATE community_reward_redemptions SET link_id = 'altro', reward_id = 'nuova', user = 'twitch:rinominato'");
    expect(restore(db, dir, 'r2')).toMatchObject({ redemptionsHeld: 0, holdsAlreadyActive: 6 });
  });

  it('riscatti di collegamenti spenti, mai attivati o archiviati: aperti, quindi sospesi', () => {
    const { db, dir } = open();
    link(db, 'l', { enabled: 0, active_since: null });
    link(db, 'arch', { enabled: 0, archived_at: 9 });
    redemption(db, 'a');
    redemption(db, 'b', { link_id: 'arch' });
    expect(restore(db, dir, 'r1')).toMatchObject({ ...NONE, redemptionsHeld: 2 });
  });

  it('sospensione già attiva: valori originali intatti anche se la riga è cambiata dopo; rilasciata, se ne crea una nuova', () => {
    const { db, dir } = open();
    link(db, 'l');
    redemption(db, 'a', { error_code: 'busy' });
    redemption(db, 'b');
    restore(db, dir, 'r1');
    const was = holds(db);
    expect(JSON.parse(String(was.find((h) => h.ref === 'twitch:1:a')!.previous))).toMatchObject({ errorCode: 'busy' });
    db.exec("UPDATE community_reward_redemptions SET error_code = 'unexpected_state', updated_at = 99, remote_pending = 'CANCELED'");
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, holdsAlreadyActive: 3 });
    expect(holds(db)).toEqual(was);
    expect(release(db, "ref = 'twitch:1:b'")).toBe(1);
    const released = holds(db, 'released_at IS NOT NULL');
    expect(restore(db, dir, 'r3')).toMatchObject({ ...NONE, redemptionsHeld: 1, redemptionAnomalies: 1, holdsAlreadyActive: 2 });
    expect(holds(db, 'released_at IS NOT NULL')).toEqual(released);
    expect(holds(db, "restore_id = 'r3'")).toMatchObject([{ ref: 'twitch:1:b', reason: 'incoherent' }]);
  });

  it('più sospensioni attive per lo stesso elemento, già nel database: conservate tutte e segnalate', () => {
    const { db, dir } = open();
    link(db, 'l');
    redemption(db, 'a');
    restore(db, dir, 'r1');
    restore(db, dir, 'r2');
    db.exec("INSERT INTO restore_holds SELECT id || '-bis', 'r2', kind, ref, 'altra', previous, held_at, released_at, released_by FROM restore_holds");
    const was = holds(db);
    expect(was).toHaveLength(4);
    expect(restore(db, dir, 'r3')).toMatchObject({ ...NONE, holdsAlreadyActive: 2, duplicateActiveHolds: 2 });
    expect(holds(db)).toEqual(was);
  });

  it('una sospensione di altro tipo con lo stesso riferimento non conta', () => {
    const { db, dir } = open();
    link(db, 'l');
    redemption(db, 'a');
    restore(db, dir, 'r0', () => ({}));
    for (const [i, [kind, ref]] of [['run', 'twitch:1:a'], ['delivery', 'l'], ['link', 'twitch:1:a']].entries()) insert(db, 'restore_holds', { id: `x${i}`, restore_id: 'r0', kind, ref, reason: 'x', held_at: 'x' });
    expect(restore(db, dir, 'r1')).toMatchObject({ ...NONE, linksHeld: 1, linksDisabled: 1, redemptionsHeld: 1, holdsAlreadyActive: 1 });
  });

  it('previous contiene per intero l’errore più lungo ammesso; un riferimento oltre il limite è un errore, non un troncamento', () => {
    const { db, dir } = open();
    link(db, 'l');
    // Ogni carattere di controllo occupa sei caratteri in JSON: è il caso più lungo che lo schema dei riscatti accetta.
    const worst = '\u0001'.repeat(60);
    redemption(db, 'a', { error_code: worst, remote_status: 'unfulfilled', remote_observed_at: 8_640_000_000_000_000, updated_at: 8_640_000_000_000_000 });
    restore(db, dir, 'r1');
    expect(JSON.parse(String(holds(db, "kind = 'redemption'")[0]!.previous))).toMatchObject({ errorCode: worst });
    redemption(db, 'Z'.repeat(300));
    const was = dump(db);
    expect(() => restore(db, dir, 'r2')).toThrow(/CHECK/);
    expect(dump(db)).toEqual(was);
  });
});

describe('una sola transazione', () => {
  const seeded = () => {
    const o = open();
    const { db } = o;
    insert(db, 'bridge_devices', { id: 'pc', name: 'PC', token_hash: 'h', token_hint: 't', permissions: '[]', allowlist: '[]', created_at: 'x' });
    link(db, 'l');
    for (let i = 0; i < 5; i++) redemption(db, `a${i}`);
    redemption(db, 'fatto', { local_status: 'delivered' });
    insert(db, 'community_inventory_items', { id: 'oggetto', name_key: 'oggetto', def: '{}' });
    insert(db, 'community_inventory', { user: 'twitch:u', item_id: 'oggetto', expires_at: 0, quantity: 3 });
    insert(db, 'community_inventory_ops', { id: 'op', idem_key: 'cprw:twitch:1:fatto', fingerprint: 'a'.repeat(64), kind: 'grant', ref: 'twitch:1:fatto', result: '{}', created_at: 1 });
    insert(db, 'community_inventory_moves', { op_id: 'op', user: 'twitch:u', item_id: 'oggetto', item_name: 'Oggetto', expires_at: 0, delta: 3, lot_after: 3, created_at: 1 });
    db.exec("INSERT INTO automation_points (user, display_name, points, updated_at) VALUES ('twitch:u', 'U', 500, 1)");
    insert(db, 'automation_actions', { id: 'utente', name: 'utente', enabled: 1, def: '{}', created_at: 'x', updated_at: 'x' });
    insert(db, 'automation_triggers', { id: 't', action_id: 'utente', type: 'event.channel_points', enabled: 1, criteria: '{}' });
    return o;
  };

  it('riuscita: cambiano solo sessioni, Bridge, collegamenti, audit e tabelle del ripristino; nessuna richiesta di rete', () => {
    const { db, dir } = seeded();
    const net = vi.fn(() => { throw new Error('rete'); });
    vi.stubGlobal('fetch', net);
    const CHANGED = ['sessions', 'bridge_devices', 'community_reward_links', 'audit_log', 'restore_finalizations', 'restore_holds'];
    const before = dump(db, CHANGED);
    for (const t of ['community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'automation_points', 'automation_actions', 'automation_triggers', 'community_reward_redemptions']) expect(before[t]!.length, t).toBeGreaterThan(0);
    const details = restore(db, dir, 'r1');
    expect(dump(db, CHANGED)).toEqual(before);
    expect(net).not.toHaveBeenCalled();
    expect(details).toEqual({ restoreId: 'r1', protocol: RESTORE_PROTOCOL, backupCreatedAt: '2026-01-01', preRestoreDir: 'pre', sessionsRevoked: 1, bridgeDevicesRevoked: 1, ...NONE, linksHeld: 1, linksDisabled: 1, redemptionsHeld: 5 });
    expect(rows(db, 'SELECT protocol, sessions_revoked, bridge_devices_revoked FROM restore_finalizations')).toEqual([{ protocol: 5, sessions_revoked: 1, bridge_devices_revoked: 1 }]);
    expect(existsSync(join(dir, 'restore', 'finalize.json'))).toBe(false);
  });

  const abort = (on: string) => `CREATE TRIGGER guasto ${on} BEGIN SELECT RAISE(ABORT, 'guasto'); END`;
  const faults: [string, string][] = [
    ['revoca dei Bridge', abort('BEFORE UPDATE ON bridge_devices')],
    ['registrazione della finalizzazione', abort('BEFORE INSERT ON restore_finalizations')],
    ['sospensione dei collegamenti', abort("BEFORE INSERT ON restore_holds WHEN NEW.kind = 'link'")],
    ['spegnimento dei collegamenti', abort('BEFORE UPDATE ON community_reward_links')],
    ['a metà delle sospensioni dei riscatti', abort("BEFORE INSERT ON restore_holds WHEN NEW.ref = 'twitch:1:a3'")],
    ['audit', abort("BEFORE INSERT ON audit_log WHEN NEW.action = 'backup.restored'")],
    ['COMMIT', "CREATE TABLE guasto_t (x TEXT REFERENCES restore_finalizations(restore_id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER guasto AFTER INSERT ON audit_log BEGIN INSERT INTO guasto_t VALUES ('orfano'); END"],
  ];
  for (const [name, sql] of faults) {
    it(`errore vero di SQLite — ${name}: nulla resta, marker conservato, poi si completa`, () => {
      const { db, dir } = seeded();
      db.exec(sql);
      const before = dump(db);
      expect(() => restore(db, dir, 'r1')).toThrow(/guasto|FOREIGN KEY/);
      expect(dump(db)).toEqual(before);
      expect(db.get('PRAGMA synchronous')).toMatchObject({ synchronous: 1 });
      expect(existsSync(join(dir, 'restore', 'finalize.json'))).toBe(true);
      db.exec('DROP TRIGGER guasto');
      expect(restore(db, dir, 'r1')).toMatchObject({ linksHeld: 1, redemptionsHeld: 5 });
    });
  }

  it('stesso ripristino finalizzato due volte: la seconda non fa nulla', () => {
    const { db, dir } = seeded();
    restore(db, dir, 'r1');
    db.exec("UPDATE community_reward_links SET enabled = 1, active_since = 5000 WHERE id = 'l'");
    const was = dump(db);
    restore(db, dir, 'r1', () => { throw new Error('non deve essere chiamata'); });
    expect(dump(db)).toEqual(was);
  });

  for (const protocol of [1, 2, 3, 4, 6]) {
    it(`stesso ripristino registrato con il protocollo ${protocol}: bloccato, nulla cambia`, () => {
      const { db, dir } = seeded();
      insert(db, 'restore_finalizations', { restore_id: 'r1', protocol, binding: 'b-r1', backup_created_at: '2026-01-01', finalized_at: 'x', sessions_revoked: 0, bridge_devices_revoked: 0 });
      const was = dump(db);
      expect(() => restore(db, dir, 'r1')).toThrow(/protocollo diverso/);
      expect(dump(db)).toEqual(was);
      expect(existsSync(join(dir, 'restore', 'finalize.json'))).toBe(true);
    });
  }

  it('nessun collegamento e nessun riscatto: finalizzato con conteggi a zero', () => {
    const { db, dir } = open();
    expect(restore(db, dir, 'r1')).toMatchObject({ ...NONE, protocol: 5 });
    expect(holds(db)).toEqual([]);
  });

  it('10.000 riscatti: conteggi esatti, un solo audit, nessun duplicato; un errore sull’ultimo annulla tutto', () => {
    const { db, dir } = open();
    link(db, 'l');
    db.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 10000)
      INSERT INTO community_reward_redemptions (platform, broadcaster_id, redemption_id, reward_id, link_id, user, redeemed_at, applied, local_status, op_id, created_at, updated_at)
      SELECT 'twitch', '1', printf('%05d', i), 'r-l', 'l', 'twitch:u', 5, '{}', CASE WHEN i % 4 = 0 THEN 'delivered' ELSE 'received' END, CASE WHEN i % 4 = 0 THEN 'op' END, 1, 1 FROM c`);
    db.exec(abort("BEFORE INSERT ON restore_holds WHEN NEW.ref = 'twitch:1:09999'"));
    expect(() => restore(db, dir, 'r1')).toThrow('guasto');
    expect(rows(db, "SELECT (SELECT COUNT(*) FROM restore_holds) AS holds, (SELECT COUNT(*) FROM restore_finalizations) AS f, (SELECT enabled FROM community_reward_links) AS enabled, (SELECT COUNT(*) FROM audit_log WHERE action = 'backup.restored') AS audits")).toEqual([{ holds: 0, f: 0, enabled: 1, audits: 0 }]);
    db.exec('DROP TRIGGER guasto');
    expect(restore(db, dir, 'r1')).toMatchObject({ ...NONE, linksHeld: 1, linksDisabled: 1, redemptionsHeld: 7500 });
    expect(restore(db, dir, 'r2')).toMatchObject({ ...NONE, holdsAlreadyActive: 7501 });
    expect(rows(db, "SELECT COUNT(*) AS n, COUNT(DISTINCT ref) AS refs FROM restore_holds WHERE kind = 'redemption'")).toEqual([{ n: 7500, refs: 7500 }]);
  });
});
