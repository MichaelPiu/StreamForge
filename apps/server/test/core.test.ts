import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '../src/core/db/database.ts';
import { migrate, MigrationError } from '../src/core/db/migrate.ts';
import { hashPassword, needsRehash, verifyPassword } from '../src/core/security/password.ts';
import { ulid } from '../src/core/ids.ts';
import { ModuleHost } from '../src/core/modules.ts';
import { IntegrationRegistry, type Connector } from '../src/core/integrations.ts';
import { EVENT_BUS_MIGRATIONS, EventBus } from '../src/core/events/bus.ts';
import { createLogger, maskUrl } from '../src/core/logger.ts';
import { LogCapture, cleanup, tempDir } from './helpers.ts';

const quietLog = () => createLogger({ level: 'silent', destination: new LogCapture() });

describe('password (argon2id integrato)', () => {
  it('produce un hash PHC verificabile e rifiuta password errate', async () => {
    const h = await hashPassword('una-password-lunga');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword('una-password-lunga', h)).toBe(true);
    expect(await verifyPassword('una-password-sbagliata', h)).toBe(false);
    expect(needsRehash(h)).toBe(false);
  });

  it('due hash della stessa password sono diversi (salt casuale)', async () => {
    expect(await hashPassword('x'.repeat(12))).not.toBe(await hashPassword('x'.repeat(12)));
  });

  it('un hash malformato non è mai valido', async () => {
    expect(await verifyPassword('qualsiasi', 'non-un-hash')).toBe(false);
  });
});

describe('migrazioni', () => {
  it('applica una volta sola, crea un backup prima di modificare un DB esistente, blocca migrazioni modificate', async () => {
    const dir = tempDir();
    try {
      const db = new Database(join(dir, 'a.db'));
      const m1 = { id: 'x/0001', sql: 'CREATE TABLE t1 (id INTEGER)' };
      const r1 = await migrate(db, [m1], join(dir, 'backups'));
      expect(r1.applied).toEqual(['x/0001']);
      expect(r1.backupFile).toBeNull(); // database nuovo: niente da salvare
      expect((await migrate(db, [m1], join(dir, 'backups'))).applied).toEqual([]);

      const r2 = await migrate(db, [m1, { id: 'x/0002', sql: 'CREATE TABLE t2 (id INTEGER)' }], join(dir, 'backups'));
      expect(r2.applied).toEqual(['x/0002']);
      expect(r2.backupFile && existsSync(r2.backupFile)).toBe(true);
      expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);

      await expect(migrate(db, [{ id: 'x/0001', sql: 'CREATE TABLE t1 (id TEXT)' }], null)).rejects.toThrow(MigrationError);
      db.close();
    } finally {
      cleanup(dir);
    }
  });

  it('rollback: una versione vecchia non si avvia su un database aggiornato da una più recente', async () => {
    const dir = tempDir();
    try {
      const db = new Database(join(dir, 'a.db'));
      const m1 = { id: 'x/0001', sql: 'CREATE TABLE t1 (id INTEGER)' };
      await migrate(db, [m1, { id: 'x/0002', sql: 'CREATE TABLE t2 (id INTEGER)' }], null);
      await expect(migrate(db, [m1], null)).rejects.toThrow(/versione più recente.*x\/0002/);
      // Nulla è stato modificato: la versione nuova riparte normalmente.
      expect((await migrate(db, [m1, { id: 'x/0002', sql: 'CREATE TABLE t2 (id INTEGER)' }], null)).applied).toEqual([]);
      db.close();
    } finally {
      cleanup(dir);
    }
  });

  it('una migrazione fallita non lascia modifiche parziali', async () => {
    const db = new Database(':memory:');
    await expect(migrate(db, [{ id: 'x/0001', sql: 'CREATE TABLE ok (id INTEGER); CREATE TABLE ok (id INTEGER);' }], null)).rejects.toThrow();
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'ok'")).toBeUndefined();
    expect(db.get('SELECT COUNT(*) AS n FROM schema_migrations')).toEqual({ n: 0 });
    db.close();
  });
});

describe('ulid', () => {
  it('è ordinabile e unico anche nello stesso millisecondo', () => {
    const ids = Array.from({ length: 1000 }, () => ulid(1_700_000_000_000));
    expect(new Set(ids).size).toBe(1000);
    expect([...ids].sort()).toEqual(ids);
    expect(ids[0]).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});

describe('ModuleHost', () => {
  it('ordina per dipendenze, rileva cicli e dipendenze mancanti, ferma in ordine inverso', async () => {
    const order: string[] = [];
    const host = new ModuleHost(quietLog());
    host.add({ name: 'b', dependsOn: ['a'], start: () => void order.push('start b'), stop: () => void order.push('stop b') });
    host.add({ name: 'a', start: () => void order.push('start a'), stop: () => void order.push('stop a') });
    await host.init();
    await host.start();
    await host.stop();
    expect(order).toEqual(['start a', 'start b', 'stop b', 'stop a']);

    const cyclic = new ModuleHost(quietLog()).add({ name: 'x', dependsOn: ['y'] }).add({ name: 'y', dependsOn: ['x'] });
    expect(() => cyclic.resolveOrder()).toThrow(/circolare/);
    expect(() => new ModuleHost(quietLog()).add({ name: 'x', dependsOn: ['z'] }).resolveOrder()).toThrow(/mancante/);
  });
});

describe('IntegrationRegistry (estendibilità senza modificare il Core)', () => {
  it('registra un connettore, gli dà un contesto per emettere eventi e isola i suoi errori', async () => {
    const db = new Database(':memory:');
    await migrate(db, EVENT_BUS_MIGRATIONS, null);
    const log = quietLog();
    const bus = new EventBus({ db, log });
    const reg = new IntegrationRegistry({ bus, log });

    // Connettore definito solo nel test: dimostra il contratto, non è un'integrazione reale.
    const fixture: Connector = {
      manifest: { id: 'fixture', name: 'Fixture', capabilities: ['events:custom'] },
      start(ctx) {
        ctx.setStatus('connected');
        ctx.emit({ type: 'custom', sourceId: 'f-1', data: { hello: 'world' } });
      },
      stop() {},
    };
    const broken: Connector = {
      manifest: { id: 'broken', name: 'Broken', capabilities: [] },
      start() {
        throw new Error('avvio impossibile');
      },
      stop() {},
    };
    reg.register(fixture);
    reg.register(broken);
    expect(() => reg.register(fixture)).toThrow(/già registrata/);
    expect(() => reg.register({ ...fixture, manifest: { ...fixture.manifest, id: 'NON VALIDO' } })).toThrow();

    await reg.startAll();
    const list = reg.list();
    expect(list.find((i) => i.id === 'fixture')?.status).toBe('connected');
    expect(list.find((i) => i.id === 'broken')).toMatchObject({ status: 'error', statusDetail: 'avvio impossibile' });
    const ev = bus.listEvents()[0]!;
    expect(ev).toMatchObject({ platform: 'fixture', type: 'custom', sourceId: 'f-1', data: { hello: 'world' } });
    db.close();
  });
});

describe('logger', () => {
  it('oscura segreti e token overlay negli URL', () => {
    const cap = new LogCapture();
    const log = createLogger({ level: 'info', destination: cap });
    log.info({ password: 'pw-segreta', token: 'tok-segreto', nested: { secret: 'sec-segreto' } }, 'prova');
    log.info({ req: { method: 'GET', url: '/overlay/events/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', ip: '1.2.3.4' } }, 'richiesta');
    expect(cap.text).not.toMatch(/pw-segreta|tok-segreto|sec-segreto|AbCdEfGhIjKlMnOp/);
    expect(maskUrl('/overlay/events/AbCdEfGhIjKlMnOpQrSt')).toBe('/overlay/events/***');
  });
});
