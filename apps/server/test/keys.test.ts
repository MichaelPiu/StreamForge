import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { KEY_MIGRATIONS, KeyManager, KeysLockedError, RecoveryKeyError, masterKeyId, unwrapMasterKey, wrapMasterKey, writeFileAtomic } from '../src/core/security/keys.ts';
import { RECOVERY_KEY_BYTES, RecoveryKeyFormatError, formatRecoveryKey, generateRecoveryKey, parseRecoveryKey } from '../src/core/security/recovery-key.ts';
import { createLogger } from '../src/core/logger.ts';
import { LogCapture, cleanup, tempDir } from './helpers.ts';

const SECRETS_TABLE = { id: 'test/0001_secrets', sql: "CREATE TABLE secrets (id TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')" };

async function setup(dir: string, logs = new LogCapture()) {
  const db = new Database(join(dir, 'streamforge.db'));
  await migrate(db, [...KEY_MIGRATIONS, SECRETS_TABLE], null);
  const keys = new KeyManager({ dataDir: dir, db, log: createLogger({ level: 'debug', destination: logs }) });
  let resets = 0;
  keys.registerField({ name: 'test', table: 'secrets', idColumn: 'id', column: 'value', aad: (id) => `secrets:value:${id}`, onReset: () => resets++ });
  keys.open();
  const put = (id: string, v: string) => db.run('INSERT OR REPLACE INTO secrets (id, value) VALUES (?, ?)', [id, keys.encrypt(v, `secrets:value:${id}`)]);
  const read = (id: string) => keys.decrypt(db.get<{ value: string }>('SELECT value FROM secrets WHERE id = ?', [id])!.value, `secrets:value:${id}`);
  return { db, keys, put, read, logs, resets: () => resets, close: () => db.close() };
}

/** Tutti i byte di tutti i file sotto una cartella (per cercare chiavi dove non devono stare). */
function filesUnder(dir: string): { path: string; data: Buffer }[] {
  const out: { path: string; data: Buffer }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push({ path: join(e.parentPath, e.name), data: readFileSync(join(e.parentPath, e.name)) });
  }
  return out;
}

describe('recovery key: formato', () => {
  it('256 bit casuali, 11 gruppi da 5 caratteri, ogni chiave diversa', () => {
    const a = generateRecoveryKey();
    const b = generateRecoveryKey();
    expect(a.key.length).toBe(RECOVERY_KEY_BYTES);
    expect(a.text).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){10}$/);
    expect(a.text).not.toBe(b.text);
    expect(parseRecoveryKey(a.text).equals(a.key)).toBe(true);
  });

  it('accetta minuscole, spazi e le sostituzioni O→0, I/L→1', () => {
    const key = Buffer.alloc(32, 0);
    const text = formatRecoveryKey(key);
    expect(text.startsWith('00000')).toBe(true);
    expect(parseRecoveryKey(text.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o')).equals(key)).toBe(true);
  });

  it('rileva errori di battitura (un carattere cambiato) e lunghezze sbagliate', () => {
    const { text } = generateRecoveryKey();
    let detected = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '-') continue;
      const swapped = text.slice(0, i) + (text[i] === 'A' ? 'B' : 'A') + text.slice(i + 1);
      try {
        parseRecoveryKey(swapped);
      } catch (e) {
        expect(e).toBeInstanceOf(RecoveryKeyFormatError);
        detected++;
      }
    }
    expect(detected).toBe(55);
    expect(() => parseRecoveryKey(text.slice(0, -1))).toThrow(RecoveryKeyFormatError);
    expect(() => parseRecoveryKey(`${text}-AAAAA`)).toThrow(RecoveryKeyFormatError);
    expect(() => parseRecoveryKey(text.replace(/^./, 'U'))).toThrow(RecoveryKeyFormatError);
  });

  it('busta di recupero: si apre solo con la recovery key giusta e non è modificabile', () => {
    const mk = randomBytes(32);
    const rk = generateRecoveryKey();
    const env = wrapMasterKey(mk, rk.key, new Date().toISOString());
    expect(JSON.stringify(env)).not.toContain(mk.toString('base64url'));
    expect(unwrapMasterKey(env, rk.text).equals(mk)).toBe(true);
    const other = generateRecoveryKey();
    expect(() => unwrapMasterKey(env, other.text)).toThrow(RecoveryKeyError);
    // Stessa recovery key, busta manomessa (cambiato il testo cifrato o l'id della chiave).
    const tampered = { ...env, ct: Buffer.from(randomBytes(32)).toString('base64url') };
    expect(() => unwrapMasterKey(tampered, rk.text)).toThrow(/non apre/);
    expect(() => unwrapMasterKey({ ...env, masterKeyId: masterKeyId(randomBytes(32)) }, rk.text)).toThrow(RecoveryKeyError);
  });
});

describe('KeyManager', () => {
  it('primo avvio: master key casuale in keys/master.key (0600), mai nel database', async () => {
    const dir = tempDir();
    try {
      const s = await setup(dir);
      expect(s.keys.created).toBe(true);
      expect(s.keys.state).toBe('ready');
      const file = join(dir, 'keys', 'master.key');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'keys')).mode & 0o777).toBe(0o700);
      const mk = Buffer.from(JSON.parse(readFileSync(file, 'utf8')).key, 'base64url');
      expect(mk.length).toBe(32);
      s.put('a', 'token-segreto-123');
      expect(s.read('a')).toBe('token-segreto-123');
      s.db.checkpoint();
      s.close();
      const dbBytes = readFileSync(join(dir, 'streamforge.db'));
      for (const enc of ['base64url', 'base64', 'hex'] as const) expect(dbBytes.includes(mk.toString(enc))).toBe(false);
      expect(dbBytes.includes(mk)).toBe(false);
      expect(dbBytes.includes('token-segreto-123')).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  it('cifratura legata al contesto: un valore spostato su un’altra riga non si decifra', async () => {
    const dir = tempDir();
    try {
      const s = await setup(dir);
      const sealed = s.keys.encrypt('x', 'secrets:value:1');
      expect(sealed.startsWith(`v2.${s.keys.currentKeyId}.`)).toBe(true);
      expect(() => s.keys.decrypt(sealed, 'secrets:value:2')).toThrow();
      const parts = sealed.split('.');
      parts[3] = Buffer.from('manomesso').toString('base64url');
      expect(() => s.keys.decrypt(parts.join('.'), 'secrets:value:1')).toThrow();
      s.close();
    } finally {
      cleanup(dir);
    }
  });

  it('riavvio: la chiave viene riletta, non rigenerata', async () => {
    const dir = tempDir();
    try {
      const a = await setup(dir);
      a.put('a', 'valore');
      const id = a.keys.currentKeyId;
      a.close();
      const b = await setup(dir);
      expect(b.keys.created).toBe(false);
      expect(b.keys.currentKeyId).toBe(id);
      expect(b.read('a')).toBe('valore');
      b.close();
    } finally {
      cleanup(dir);
    }
  });

  it('migra la chiave dello Sprint 1 (secret.key) e legge ancora il formato v1', async () => {
    const dir = tempDir();
    try {
      const { createCipheriv } = await import('node:crypto');
      const legacy = randomBytes(32);
      writeFileSync(join(dir, 'secret.key'), legacy.toString('base64url') + '\n', { mode: 0o600 });
      // Cifratura v1 come nello Sprint 1 (chiave diretta, AAD = contesto).
      const nonce = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', legacy, nonce);
      c.setAAD(Buffer.from('secrets:value:old'));
      const ct = Buffer.concat([c.update('vecchio-token'), c.final()]);
      const v1 = ['v1', nonce.toString('base64url'), ct.toString('base64url'), c.getAuthTag().toString('base64url')].join('.');
      const db = new Database(join(dir, 'streamforge.db'));
      await migrate(db, [SECRETS_TABLE], null);
      db.run('INSERT INTO secrets (id, value) VALUES (?, ?)', ['old', v1]);
      db.close();

      const s = await setup(dir);
      expect(existsSync(join(dir, 'secret.key'))).toBe(false);
      expect(s.keys.currentKeyId).toBe(masterKeyId(legacy));
      expect(s.read('old')).toBe('vecchio-token');
      // Dopo una rotazione anche il vecchio valore è nel formato v2 con la nuova chiave.
      s.keys.rotateMasterKey();
      expect(s.db.get<{ value: string }>("SELECT value FROM secrets WHERE id = 'old'")!.value.startsWith('v2.')).toBe(true);
      expect(s.read('old')).toBe('vecchio-token');
      s.close();
    } finally {
      cleanup(dir);
    }
  });

  it('master key persa con dati cifrati: NON ne genera una nuova, resta bloccato; sblocco con la recovery key', async () => {
    const dir = tempDir();
    try {
      const a = await setup(dir);
      a.put('a', 'token-da-recuperare');
      const { recoveryKey } = a.keys.createRecoveryKey();
      a.close();
      const originalId = a.keys.currentKeyId;
      writeFileSync(join(dir, 'keys', 'master.key.bak-test'), readFileSync(join(dir, 'keys', 'master.key')));
      // Simula la perdita del file.
      (await import('node:fs')).rmSync(join(dir, 'keys', 'master.key'));

      const b = await setup(dir);
      expect(b.keys.state).toBe('locked');
      expect(b.keys.status().lockReason).toBe('missing');
      expect(b.keys.status().canUnlockWithRecoveryKey).toBe(true);
      expect(existsSync(join(dir, 'keys', 'master.key'))).toBe(false);
      expect(() => b.keys.encrypt('x', 'y')).toThrow(KeysLockedError);
      expect(() => b.read('a')).toThrow(KeysLockedError);

      expect(() => b.keys.unlock(generateRecoveryKey().text)).toThrow(RecoveryKeyError);
      expect(() => b.keys.unlock(recoveryKey.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A')))).toThrow(/battitura|caratteri/);
      b.keys.unlock(recoveryKey);
      expect(b.keys.state).toBe('ready');
      expect(b.keys.currentKeyId).toBe(originalId);
      expect(b.read('a')).toBe('token-da-recuperare');
      b.close();
    } finally {
      cleanup(dir);
    }
  });

  it('master key sbagliata su disco: bloccato, il file non viene sovrascritto', async () => {
    const dir = tempDir();
    try {
      const a = await setup(dir);
      a.put('a', 'v');
      a.close();
      const wrong = JSON.stringify({ v: 1, id: 'x', key: randomBytes(32).toString('base64url'), createdAt: '' });
      writeFileSync(join(dir, 'keys', 'master.key'), wrong);
      const b = await setup(dir);
      expect(b.keys.state).toBe('locked');
      expect(b.keys.status().lockReason).toBe('mismatch');
      expect(readFileSync(join(dir, 'keys', 'master.key'), 'utf8')).toBe(wrong);
      b.close();
    } finally {
      cleanup(dir);
    }
  });

  it('nessuna recovery key e master key persa: si può solo scartare i segreti (il resto dei dati resta)', async () => {
    const dir = tempDir();
    try {
      const a = await setup(dir);
      a.put('a', 'irrecuperabile');
      a.close();
      (await import('node:fs')).rmSync(join(dir, 'keys', 'master.key'));
      const b = await setup(dir);
      expect(b.keys.state).toBe('locked');
      expect(b.keys.status().canUnlockWithRecoveryKey).toBe(false);
      const { discarded } = b.keys.resetSecrets();
      expect(discarded).toBe(1);
      expect(b.resets()).toBe(1);
      expect(b.keys.state).toBe('ready');
      expect(b.db.get<{ value: string }>("SELECT value FROM secrets WHERE id = 'a'")!.value).toBe('');
      expect(b.keys.status().recovery.status).toBe('none');
      b.close();
    } finally {
      cleanup(dir);
    }
  });

  it('conferma del salvataggio: pending → confirmed solo con la chiave giusta', async () => {
    const dir = tempDir();
    try {
      const s = await setup(dir);
      expect(s.keys.status().recovery.status).toBe('none');
      expect(() => s.keys.confirmRecoveryKey(generateRecoveryKey().text)).toThrow(RecoveryKeyError);
      const { recoveryKey, recoveryId } = s.keys.createRecoveryKey();
      expect(s.keys.status().recovery).toMatchObject({ status: 'pending', id: recoveryId, fileMatches: true });
      expect(() => s.keys.confirmRecoveryKey(generateRecoveryKey().text)).toThrow(/non corrisponde/);
      s.keys.confirmRecoveryKey(recoveryKey);
      expect(s.keys.status().recovery.status).toBe('confirmed');
      // La recovery key non è salvata da nessuna parte nella cartella dati.
      const rk = parseRecoveryKey(recoveryKey);
      s.db.checkpoint();
      for (const f of filesUnder(dir)) {
        expect(f.data.includes(recoveryKey), f.path).toBe(false);
        expect(f.data.includes(recoveryKey.replace(/-/g, '')), f.path).toBe(false);
        expect(f.data.includes(rk), f.path).toBe(false);
        expect(f.data.includes(rk.toString('base64url')), f.path).toBe(false);
        expect(f.data.includes(rk.toString('hex')), f.path).toBe(false);
      }
      s.close();
    } finally {
      cleanup(dir);
    }
  });

  it('nuova recovery key: la precedente smette di valere', async () => {
    const dir = tempDir();
    try {
      const s = await setup(dir);
      const first = s.keys.createRecoveryKey();
      const second = s.keys.createRecoveryKey();
      expect(second.recoveryId).not.toBe(first.recoveryId);
      expect(() => s.keys.confirmRecoveryKey(first.recoveryKey)).toThrow(RecoveryKeyError);
      s.keys.confirmRecoveryKey(second.recoveryKey);
      s.close();
    } finally {
      cleanup(dir);
    }
  });

  it('rotazione della master key: tutti i segreti ricifrati, recovery key mantenuta se fornita', async () => {
    const dir = tempDir();
    try {
      const s = await setup(dir);
      for (let i = 0; i < 20; i++) s.put(`k${i}`, `segreto-${i}`);
      const { recoveryKey, recoveryId } = s.keys.createRecoveryKey();
      s.keys.confirmRecoveryKey(recoveryKey);
      const before = s.keys.currentKeyId;

      const kept = s.keys.rotateMasterKey(recoveryKey);
      expect(kept.recoveryKey).toBeNull();
      expect(kept.recoveryId).toBe(recoveryId);
      expect(kept.reencrypted).toBe(20);
      expect(kept.masterKeyId).not.toBe(before);
      expect(s.keys.status().recovery.status).toBe('confirmed');
      for (let i = 0; i < 20; i++) expect(s.read(`k${i}`)).toBe(`segreto-${i}`);
      expect(s.db.all<{ value: string }>('SELECT value FROM secrets').every((r) => r.value.startsWith(`v2.${kept.masterKeyId}.`))).toBe(true);
      // La stessa recovery key apre la busta della nuova chiave.
      s.keys.confirmRecoveryKey(recoveryKey);

      // Rotazione senza recovery key: ne viene emessa una nuova, da confermare.
      const fresh = s.keys.rotateMasterKey();
      expect(fresh.recoveryKey).toMatch(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){10}$/);
      expect(s.keys.status().recovery.status).toBe('pending');
      expect(() => s.keys.confirmRecoveryKey(recoveryKey)).toThrow(RecoveryKeyError);
      s.keys.confirmRecoveryKey(fresh.recoveryKey!);
      for (let i = 0; i < 20; i++) expect(s.read(`k${i}`)).toBe(`segreto-${i}`);
      expect(() => s.keys.rotateMasterKey(generateRecoveryKey().text)).toThrow(RecoveryKeyError);
      expect(existsSync(join(dir, 'keys', 'master.key.next'))).toBe(false);
      s.close();
      // Dopo il riavvio la chiave ruotata è quella in uso.
      const again = await setup(dir);
      expect(again.keys.currentKeyId).toBe(fresh.masterKeyId);
      expect(again.read('k7')).toBe('segreto-7');
      again.close();
    } finally {
      cleanup(dir);
    }
  });

  it('rotazione interrotta da un crash: annullata se il database non l’ha registrata, completata se sì', async () => {
    const dir = tempDir();
    try {
      const a = await setup(dir);
      a.put('a', 'v');
      const id = a.keys.currentKeyId;
      a.close();
      // Crash prima del commit: resta master.key.next, il database punta alla vecchia chiave.
      const orphan = randomBytes(32);
      writeFileSync(join(dir, 'keys', 'master.key.next'), JSON.stringify({ v: 1, id: masterKeyId(orphan), key: orphan.toString('base64url'), createdAt: '' }));
      const b = await setup(dir);
      expect(b.keys.currentKeyId).toBe(id);
      expect(existsSync(join(dir, 'keys', 'master.key.next'))).toBe(false);
      expect(b.read('a')).toBe('v');

      // Crash dopo il commit: il database punta già alla nuova chiave, il file non è stato rinominato.
      const next = randomBytes(32);
      b.db.run('UPDATE key_state SET master_key_id = ? WHERE id = 1', [masterKeyId(next)]);
      b.close();
      writeFileSync(join(dir, 'keys', 'master.key.next'), JSON.stringify({ v: 1, id: masterKeyId(next), key: next.toString('base64url'), createdAt: '' }));
      const c = await setup(dir);
      expect(c.keys.state).toBe('ready');
      expect(c.keys.currentKeyId).toBe(masterKeyId(next));
      expect(existsSync(join(dir, 'keys', 'master.key.next'))).toBe(false);
      c.close();
    } finally {
      cleanup(dir);
    }
  });

  it('permessi troppo larghi su cartella e file di chiave: corretti all’avvio', async () => {
    const dir = tempDir();
    try {
      const a = await setup(dir);
      a.keys.createRecoveryKey();
      a.close();
      chmodSync(join(dir, 'keys'), 0o755);
      chmodSync(join(dir, 'keys', 'master.key'), 0o644);
      chmodSync(join(dir, 'keys', 'recovery.json'), 0o644);
      const logs = new LogCapture();
      const b = await setup(dir, logs);
      expect(b.keys.state).toBe('ready');
      expect(statSync(join(dir, 'keys')).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'keys', 'master.key')).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'keys', 'recovery.json')).mode & 0o777).toBe(0o600);
      expect(logs.text).toContain('Permessi troppo larghi');
      b.close();
      // Un file temporaneo rimasto da un crash con permessi larghi non li trasmette al file finale.
      const target = join(dir, 'keys', 'x.json');
      writeFileSync(`${target}.tmp-${process.pid}`, 'vecchio', { mode: 0o666 });
      writeFileAtomic(target, 'nuovo');
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(readFileSync(target, 'utf8')).toBe('nuovo');
    } finally {
      cleanup(dir);
    }
  });

  it('tag di autenticazione accorciato: rifiutato (segreti e busta di recupero)', async () => {
    const dir = tempDir();
    try {
      const s = await setup(dir);
      const parts = s.keys.encrypt('x', 'secrets:value:1').split('.');
      parts[4] = Buffer.from(parts[4]!, 'base64url').subarray(0, 4).toString('base64url');
      expect(() => s.keys.decrypt(parts.join('.'), 'secrets:value:1')).toThrow();
      const { key, text } = generateRecoveryKey();
      const env = wrapMasterKey(randomBytes(32), key, new Date().toISOString());
      expect(() => unwrapMasterKey({ ...env, tag: Buffer.from(env.tag, 'base64url').subarray(0, 4).toString('base64url') }, text)).toThrow(RecoveryKeyError);
      s.close();
    } finally {
      cleanup(dir);
    }
  });

  it('nessuna chiave nei log', async () => {
    const dir = tempDir();
    try {
      const logs = new LogCapture();
      const s = await setup(dir, logs);
      const { recoveryKey } = s.keys.createRecoveryKey();
      s.keys.rotateMasterKey(recoveryKey);
      const mk = JSON.parse(readFileSync(join(dir, 'keys', 'master.key'), 'utf8')).key as string;
      expect(logs.text).not.toContain(mk);
      expect(logs.text).not.toContain(recoveryKey);
      expect(logs.text).not.toContain(recoveryKey.replace(/-/g, ''));
      s.close();
    } finally {
      cleanup(dir);
    }
  });
});
