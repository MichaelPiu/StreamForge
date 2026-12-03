import { describe, expect, it } from 'vitest';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BackupInfoDto, OverlayDto, SecurityStatusDto } from '@streamforge/shared';
import { ADMIN_PASSWORD, type Session, type TestServer, call, cleanup, login, startServer } from './helpers.ts';

// R2 (D-60): rollback e recupero con le chiavi. Il codice di chiavi, backup e migrazioni è identico a
// quello della 0.2.0 (git diff v0.2.0 -- core/security core/backup.ts core/db/migrate.ts modules/security:
// nessuna differenza), quindi qui il "server della 0.2.0" è lo stesso codice riavviato sulla stessa
// cartella dati. Il ripristino del .sfbak con la 0.2.0 vera, dopo il rollback e senza copia pre-migration,
// è in scripts/upgrade-check.mjs (fasi sfbak-restore e no-copy).
//
// "Copia pre-migration" = copia del file del database a server fermo, come quella che le migrazioni
// salvano in backups/pre-migration-<data>.db.

const DB_FILES = ['streamforge.db', 'streamforge.db-wal', 'streamforge.db-shm'];

async function backup(s: TestServer, sess: Session): Promise<{ data: Buffer; recovery: string | null }> {
  const res = await fetch(`${s.base}/api/v1/backup`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) }); // SR-10: password richiesta
  expect(res.status).toBe(200);
  return { data: Buffer.from(await res.arrayBuffer()), recovery: res.headers.get('x-streamforge-backup-recovery') };
}
async function upload(s: TestServer, sess: Session, data: Buffer) {
  const res = await fetch(`${s.base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream' }, body: data });
  return { status: res.status, body: (await res.json()) as BackupInfoDto & { error?: string; message?: string } };
}
async function apply(s: TestServer, sess: Session, body: Record<string, string>): Promise<TestServer> {
  const r = await call<{ restartRequired: boolean; error?: string }>(s.base, sess, 'POST', '/api/v1/backup/restore/apply', body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(await Promise.race([s.sf.restartRequested, new Promise((res) => setTimeout(() => res('timeout'), 3000))])).toBe('restore');
  await s.close();
  return startServer({ dataDir: s.dataDir });
}
/** Copia "pre-migration": il database a server fermo. */
function preMigrationCopy(dir: string): string {
  mkdirSync(join(dir, 'backups'), { recursive: true });
  const to = join(dir, 'backups', 'pre-migration-r2.db');
  copyFileSync(join(dir, 'streamforge.db'), to);
  for (const f of DB_FILES.slice(1)) expect(existsSync(join(dir, f)), `${f} dopo la chiusura`).toBe(false);
  return to;
}
/** ROLLBACK.md punto B: database attuale messo da parte, copia pre-migration al suo posto. */
function rollbackDb(dir: string, pre: string) {
  const aside = join(dir, 'backups', `rollback-${Date.now()}`);
  mkdirSync(aside, { recursive: true });
  for (const f of DB_FILES) if (existsSync(join(dir, f))) renameSync(join(dir, f), join(aside, f));
  copyFileSync(pre, join(dir, 'streamforge.db'));
}
const status = async (s: TestServer, sess: Session) => (await call<SecurityStatusDto>(s.base, sess, 'GET', '/api/v1/security/status')).body;
/** Percorso dell'URL dell'overlay (contiene il token, che è il segreto cifrato); host e porta cambiano a ogni avvio. */
const overlayUrl = async (s: TestServer, sess: Session, id: string) => {
  const url = (await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays')).body.find((o) => o.id === id)?.url;
  return url ? new URL(url).pathname : null;
};

/** Installazione "0.2.0" con un segreto cifrato (token dell'overlay), recovery key confermata, backup e copia di keys/. */
async function before(withRecovery: boolean) {
  const s = await startServer();
  const sess = await login(s.base);
  const ov = await call<OverlayDto>(s.base, sess, 'POST', '/api/v1/overlays', { name: 'Avvisi R2' });
  const url = new URL(ov.body.url!).pathname;
  let rk: string | null = null;
  if (withRecovery) {
    rk = (await call<{ recoveryKey: string }>(s.base, sess, 'POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD })).body.recoveryKey;
    expect((await call(s.base, sess, 'POST', '/api/v1/security/recovery-key/confirm', { recoveryKey: rk })).status).toBe(200);
  }
  const bk = await backup(s, sess);
  expect(bk.recovery).toBe(withRecovery ? 'included' : 'missing');
  const keyId = (await status(s, sess)).masterKeyId;
  await s.close();
  const keysCopy = join(s.dataDir, '..', `${s.dataDir.split('/').pop()}-keys-copy`);
  cpSync(join(s.dataDir, 'keys'), keysCopy, { recursive: true });
  const pre = preMigrationCopy(s.dataDir);
  return { dir: s.dataDir, overlayId: ov.body.id, url, rk, sfbak: bk.data, keyId, keysCopy, pre };
}

describe('R2: rotazione della master key dopo l’aggiornamento, poi rollback con la copia pre-migration', () => {
  it('la copia pre-migration da sola blocca la cifratura (mismatch); la recovery key non basta; tornano le chiavi messe da parte', async () => {
    const b = await before(true);
    let s = await startServer({ dataDir: b.dir });
    try {
      let sess = await login(s.base);
      const rot = await call<{ masterKeyId: string; recoveryKey: string | null }>(s.base, sess, 'POST', '/api/v1/security/rotate', { password: ADMIN_PASSWORD, recoveryKey: b.rk! });
      expect(rot.status).toBe(200);
      expect(rot.body.masterKeyId).not.toBe(b.keyId);
      expect(rot.body.recoveryKey).toBeNull(); // recovery key mantenuta
      expect(await overlayUrl(s, sess, b.overlayId)).toBe(b.url);
      await s.close();

      rollbackDb(b.dir, b.pre);
      s = await startServer({ dataDir: b.dir });
      sess = await login(s.base);
      const st = await status(s, sess);
      expect(st.state).toBe('locked');
      expect(st.lockReason).toBe('mismatch');
      expect(st.masterKeyId).toBe(b.keyId);
      expect(st.canUnlockWithRecoveryKey).toBe(false);
      // La recovery key è la stessa, ma la sua busta ora è per la chiave nuova.
      const un = await call<{ error: string; message: string }>(s.base, sess, 'POST', '/api/v1/security/unlock', { recoveryKey: b.rk! });
      expect(un.status).toBeGreaterThanOrEqual(400);
      expect(un.body.message).toMatch(/un’altra chiave/);
      await s.close();

      // Recupero: la cartella keys/ copiata prima dell'aggiornamento.
      rmSync(join(b.dir, 'keys'), { recursive: true });
      cpSync(b.keysCopy, join(b.dir, 'keys'), { recursive: true });
      s = await startServer({ dataDir: b.dir });
      sess = await login(s.base);
      expect((await status(s, sess)).state).toBe('ready');
      expect(await overlayUrl(s, sess, b.overlayId)).toBe(b.url);
    } finally {
      await s.close();
      cleanup(b.dir);
      cleanup(b.keysCopy);
    }
  });

  it('senza la copia di keys/: il .sfbak di prima dell’aggiornamento con la recovery key di allora riporta segreti e chiave', async () => {
    const b = await before(true);
    let s = await startServer({ dataDir: b.dir });
    try {
      let sess = await login(s.base);
      // Rotazione con recovery key NUOVA (quella vecchia sostituita).
      const rot = await call<{ recoveryKey: string | null }>(s.base, sess, 'POST', '/api/v1/security/rotate', { password: ADMIN_PASSWORD });
      expect(rot.body.recoveryKey).toBeTruthy();
      await s.close();
      rollbackDb(b.dir, b.pre);
      s = await startServer({ dataDir: b.dir });
      sess = await login(s.base);
      expect((await status(s, sess)).lockReason).toBe('mismatch');
      const info = await upload(s, sess, b.sfbak);
      expect(info.status, JSON.stringify(info.body)).toBe(200);
      expect(info.body).toMatchObject({ sameInstallation: false, needsRecoveryKey: true, restorable: true });
      s = await apply(s, sess, { password: ADMIN_PASSWORD, recoveryKey: b.rk! });
      sess = await login(s.base);
      const st = await status(s, sess);
      expect(st.state).toBe('ready');
      expect(st.masterKeyId).toBe(b.keyId);
      expect(await overlayUrl(s, sess, b.overlayId)).toBe(b.url);
      // La chiave della rotazione è conservata nella copia pre-restore.
      expect(readdirSync(join(b.dir, 'backups')).some((f) => f.startsWith('pre-restore-'))).toBe(true);
    } finally {
      await s.close();
      cleanup(b.dir);
      cleanup(b.keysCopy);
    }
  });

  it('senza copia di keys/ e senza recovery key nel backup: si può solo scartare i segreti, il resto resta', async () => {
    const b = await before(false);
    let s = await startServer({ dataDir: b.dir });
    try {
      let sess = await login(s.base);
      expect((await call(s.base, sess, 'POST', '/api/v1/security/rotate', { password: ADMIN_PASSWORD })).status).toBe(200);
      await s.close();
      rollbackDb(b.dir, b.pre);
      s = await startServer({ dataDir: b.dir });
      sess = await login(s.base);
      expect((await status(s, sess)).lockReason).toBe('mismatch');
      const info = await upload(s, sess, b.sfbak);
      expect(info.body.restorable).toBe(false);
      const reset = await call<{ discarded: number }>(s.base, sess, 'POST', '/api/v1/security/reset', { password: ADMIN_PASSWORD, confirm: 'SCARTA I SEGRETI' });
      if (reset.status !== 200) throw new Error(`reset: ${reset.status} ${JSON.stringify(reset.body)}`);
      expect((await status(s, sess)).state).toBe('ready');
      const ov = (await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays')).body.find((o) => o.id === b.overlayId);
      expect(ov?.name).toBe('Avvisi R2');
      expect(await overlayUrl(s, sess, b.overlayId)).not.toBe(b.url);
    } finally {
      await s.close();
      cleanup(b.dir);
      cleanup(b.keysCopy);
    }
  });
});

describe('R2: recovery key sostituita dopo l’aggiornamento, poi rollback', () => {
  it('la cifratura resta disponibile (stessa master key); la recovery key va rigenerata', async () => {
    const b = await before(true);
    let s = await startServer({ dataDir: b.dir });
    try {
      let sess = await login(s.base);
      const repl = await call<{ recoveryKey: string }>(s.base, sess, 'POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD });
      expect(repl.status).toBe(200);
      await s.close();
      rollbackDb(b.dir, b.pre);
      s = await startServer({ dataDir: b.dir });
      sess = await login(s.base);
      const st = await status(s, sess);
      expect(st.state).toBe('ready');
      expect(await overlayUrl(s, sess, b.overlayId)).toBe(b.url);
      expect(st.recovery.fileMatches).toBe(false);
    } finally {
      await s.close();
      cleanup(b.dir);
      cleanup(b.keysCopy);
    }
  });
});

describe('R2: copia pre-migration mancante', () => {
  it('database vuoto con la stessa keys/, poi il .sfbak: stessa installazione, dati di prima', async () => {
    const b = await before(false);
    let s: TestServer | null = null;
    try {
      rmSync(b.pre);
      for (const f of DB_FILES) rmSync(join(b.dir, f), { force: true });
      s = await startServer({ dataDir: b.dir });
      let sess = await login(s.base);
      expect((await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays')).body.some((o) => o.id === b.overlayId)).toBe(false);
      const info = await upload(s, sess, b.sfbak);
      expect(info.body).toMatchObject({ sameInstallation: true, needsRecoveryKey: false, restorable: true });
      s = await apply(s, sess, { password: ADMIN_PASSWORD });
      sess = await login(s.base);
      expect(await overlayUrl(s, sess, b.overlayId)).toBe(b.url);
      expect((await status(s, sess)).state).toBe('ready');
    } finally {
      await s?.close();
      cleanup(b.dir);
      cleanup(b.keysCopy);
    }
  });
});
