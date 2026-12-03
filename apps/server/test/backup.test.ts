import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BackupInfoDto, OverlayDto, SecurityStatusDto } from '@streamforge/shared';
import { generateRecoveryKey } from '../src/core/security/recovery-key.ts';
import { ADMIN_PASSWORD, RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer, testEvent } from './helpers.ts';

async function downloadBackup(s: TestServer, sess: Session): Promise<{ data: Buffer; recovery: string | null; name: string }> {
  const res = await fetch(`${s.base}/api/v1/backup`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) }); // SR-10: password richiesta
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')![1]!;
  return { data: Buffer.from(await res.arrayBuffer()), recovery: res.headers.get('x-streamforge-backup-recovery'), name };
}

async function upload(s: TestServer, sess: Session, data: Buffer) {
  const res = await fetch(`${s.base}/api/v1/backup/restore/upload`, {
    method: 'POST',
    headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream' },
    body: data,
  });
  return { status: res.status, body: (await res.json()) as BackupInfoDto & { error?: string; message?: string } };
}

/** Applica il ripristino e attende il riavvio richiesto dal server, poi lo riavvia sulla stessa cartella dati. */
async function applyAndRestart(s: TestServer, sess: Session, body: Record<string, string>, env: Record<string, string> = {}): Promise<TestServer> {
  const r = await call<{ restartRequired: boolean }>(s.base, sess, 'POST', '/api/v1/backup/restore/apply', body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body.restartRequired).toBe(true);
  expect(await Promise.race([s.sf.restartRequested, new Promise((res) => setTimeout(() => res('timeout'), 3000))])).toBe('restore');
  await s.close();
  return startServer({ dataDir: s.dataDir, env });
}

async function makeSourceInstallation() {
  const s = await startServer();
  const sess = await login(s.base);
  const ov = await call<OverlayDto>(s.base, sess, 'POST', '/api/v1/overlays', { name: 'Avvisi' });
  for (let i = 0; i < 5; i++) await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `Utente${i}` }));
  return { s, sess, overlayUrl: ov.body.url! };
}

describe('recovery key via API', () => {
  it('prima configurazione: mostrata una sola volta, richiede la password, conferma del salvataggio', async () => {
    const s = await startServer();
    try {
      const sess = await login(s.base);
      const st0 = await call<SecurityStatusDto>(s.base, sess, 'GET', '/api/v1/security/status');
      expect(st0.body).toMatchObject({ state: 'ready', recovery: { status: 'none' } });
      expect(st0.body.masterKeyId).toMatch(/^[0-9a-f]{16}$/);

      expect((await call(s.base, sess, 'POST', '/api/v1/security/recovery-key', { password: 'sbagliata' })).status).toBe(403);
      expect((await call(s.base, null, 'POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD })).status).toBe(401);
      const created = await call<{ recoveryKey: string; recoveryId: string }>(s.base, sess, 'POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD });
      expect(created.status).toBe(200);
      const rk = created.body.recoveryKey;
      expect(rk).toMatch(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){10}$/);

      // Lo stato non la contiene: dopo questa risposta non è più ottenibile da nessuna API.
      const st1 = await call<SecurityStatusDto>(s.base, sess, 'GET', '/api/v1/security/status');
      expect(JSON.stringify(st1.body)).not.toContain(rk);
      expect(st1.body.recovery).toMatchObject({ status: 'pending', id: created.body.recoveryId, fileMatches: true });

      const typo = await call<{ error: string }>(s.base, sess, 'POST', '/api/v1/security/recovery-key/confirm', { recoveryKey: rk.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) });
      expect(typo.status).toBe(400);
      expect(typo.body.error).toBe('recovery_key_malformed');
      const wrong = await call<{ error: string }>(s.base, sess, 'POST', '/api/v1/security/recovery-key/confirm', { recoveryKey: generateRecoveryKey().text });
      expect(wrong.body.error).toBe('recovery_key_wrong');
      const ok = await call<SecurityStatusDto>(s.base, sess, 'POST', '/api/v1/security/recovery-key/confirm', { recoveryKey: rk.toLowerCase() });
      expect(ok.status).toBe(200);
      expect(ok.body.recovery.status).toBe('confirmed');

      // Nessuna chiave nei log, nell'audit, nei file della cartella dati.
      const audit = await call<unknown[]>(s.base, sess, 'GET', '/api/v1/system/audit');
      expect(JSON.stringify(audit.body)).not.toContain(rk);
      expect(s.logs.text).not.toContain(rk);
      const mk = JSON.parse(readFileSync(join(s.dataDir, 'keys', 'master.key'), 'utf8')).key as string;
      expect(s.logs.text).not.toContain(mk);
      for (const e of readdirSync(s.dataDir, { recursive: true, withFileTypes: true })) {
        if (e.isFile()) expect(readFileSync(join(e.parentPath, e.name)).includes(rk), e.name).toBe(false);
      }
      // Nessuna API restituisce la master key.
      for (const path of ['/api/v1/security/status', '/api/v1/system/diagnostics', '/api/v1/overlays', '/api/v1/system/logs']) {
        expect(JSON.stringify((await call(s.base, sess, 'GET', path)).body), path).not.toContain(mk);
      }
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });

  it('rotazione della master key via API: gli URL degli overlay restano validi e visibili', async () => {
    const { s, sess, overlayUrl } = await makeSourceInstallation();
    try {
      const before = (await call<SecurityStatusDto>(s.base, sess, 'GET', '/api/v1/security/status')).body.masterKeyId;
      const r = await call<{ masterKeyId: string; recoveryKey: string | null; reencrypted: number }>(s.base, sess, 'POST', '/api/v1/security/rotate', { password: ADMIN_PASSWORD });
      expect(r.status).toBe(200);
      expect(r.body.masterKeyId).not.toBe(before);
      expect(r.body.reencrypted).toBe(1);
      expect(r.body.recoveryKey).toBeTruthy();
      const list = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
      expect(list.body[0]!.url).toBe(overlayUrl);
      const audit = await call<{ action: string }[]>(s.base, sess, 'GET', '/api/v1/system/audit');
      expect(audit.body.map((a) => a.action)).toContain('security.master_key_rotated');
      expect(JSON.stringify(audit.body)).not.toContain(r.body.recoveryKey!);
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });
});

describe('backup e ripristino', () => {
  it('backup cifrato: nessun dato leggibile, nessuna chiave', async () => {
    const { s, sess } = await makeSourceInstallation();
    try {
      const { recoveryKey } = (await call<{ recoveryKey: string }>(s.base, sess, 'POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD })).body;
      const b = await downloadBackup(s, sess);
      expect(b.name).toMatch(/^streamforge-backup-.*\.sfbak$/);
      expect(b.recovery).toBe('included');
      const mk = JSON.parse(readFileSync(join(s.dataDir, 'keys', 'master.key'), 'utf8')).key as string;
      expect(b.data.includes(mk)).toBe(false);
      expect(b.data.includes(Buffer.from(mk, 'base64url'))).toBe(false);
      expect(b.data.includes(recoveryKey)).toBe(false);
      expect(b.data.includes('Utente3')).toBe(false); // eventi cifrati
      expect(b.data.includes('SQLite format 3')).toBe(false);
      expect(b.data.includes('$argon2id$')).toBe(false); // nemmeno gli hash delle password
      const st = await call<SecurityStatusDto>(s.base, sess, 'GET', '/api/v1/security/status');
      expect(st.body.lastBackupAt).toBeTruthy();
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });

  it('ripristino su un’altra installazione con la recovery key: dati, account e URL degli overlay tornano', async () => {
    const src = await makeSourceInstallation();
    const { recoveryKey } = (await call<{ recoveryKey: string }>(src.s.base, src.sess, 'POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD })).body;
    const backup = await downloadBackup(src.s, src.sess);
    const srcKeyId = (await call<SecurityStatusDto>(src.s.base, src.sess, 'GET', '/api/v1/security/status')).body.masterKeyId;
    await src.s.close();
    cleanup(src.s.dataDir);

    // Nuova installazione, con un'altra password di amministratore e un'altra master key.
    let dst = await startServer({ env: { ADMIN_PASSWORD: 'password-nuovo-server-1' } });
    try {
      const sess = await login(dst.base, 'admin', 'password-nuovo-server-1');
      const info = await upload(dst, sess, backup.data);
      expect(info.status).toBe(200);
      expect(info.body).toMatchObject({ sameInstallation: false, needsRecoveryKey: true, restorable: true });

      // Senza recovery key: rifiutato, nulla cambia.
      const noKey = await call<{ error: string; message: string }>(dst.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: 'password-nuovo-server-1' });
      expect(noKey.status).toBe(422);
      expect(noKey.body.error).toBe('recovery_key_required');
      // Recovery key errata: rifiutato, nulla cambia.
      const wrong = await call<{ error: string }>(dst.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: 'password-nuovo-server-1', recoveryKey: generateRecoveryKey().text });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe('recovery_key_wrong');
      expect(existsSync(join(dst.dataDir, 'restore', 'pending.json'))).toBe(false);
      expect((await call(dst.base, sess, 'GET', '/api/v1/events')).status).toBe(200);

      dst = await applyAndRestart(dst, sess, { password: 'password-nuovo-server-1', recoveryKey }, { ADMIN_PASSWORD: 'password-nuovo-server-1' });

      // Le sessioni sono state invalidate; valgono gli account del backup.
      expect((await call(dst.base, sess, 'GET', '/api/v1/events')).status).toBe(401);
      await expect(login(dst.base, 'admin', 'password-nuovo-server-1')).rejects.toThrow();
      const s2 = await login(dst.base);
      const st = await call<SecurityStatusDto>(dst.base, s2, 'GET', '/api/v1/security/status');
      expect(st.body).toMatchObject({ state: 'ready', masterKeyId: srcKeyId, recovery: { status: 'pending', fileMatches: true } });
      const events = await call<{ user: { displayName: string } | null }[]>(dst.base, s2, 'GET', '/api/v1/events');
      expect(events.body.filter((e) => e.user?.displayName.startsWith('Utente'))).toHaveLength(5);

      // L'URL dell'overlay del vecchio server è ancora valido e rivisualizzabile.
      const ovs = await call<OverlayDto[]>(dst.base, s2, 'GET', '/api/v1/overlays');
      const oldToken = src.overlayUrl.split('/').pop()!;
      expect(ovs.body[0]!.url!.split('/').pop()).toBe(oldToken);
      const c = new RawOverlayClient(`${dst.wsBase}/ws/overlay`);
      await c.opened();
      c.send({ type: 'hello', protocol: 1, token: oldToken, lastSeq: null });
      await c.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
      c.close();

      // La stessa recovery key resta valida sul nuovo server.
      expect((await call(dst.base, s2, 'POST', '/api/v1/security/recovery-key/confirm', { recoveryKey })).status).toBe(200);
      const audit = await call<{ action: string }[]>(dst.base, s2, 'GET', '/api/v1/system/audit');
      expect(audit.body.map((a) => a.action)).toContain('backup.restored');
      // Il database sostituito resta disponibile per tornare indietro a mano.
      const pre = readdirSync(join(dst.dataDir, 'backups')).find((d) => d.startsWith('pre-restore-'))!;
      expect(existsSync(join(dst.dataDir, 'backups', pre, 'streamforge.db'))).toBe(true);
    } finally {
      await dst.close();
      cleanup(dst.dataDir);
    }
  });

  it('ripristino sulla stessa installazione senza recovery key', async () => {
    const { s, sess } = await makeSourceInstallation();
    let cur = s;
    try {
      const backup = await downloadBackup(cur, sess);
      expect(backup.recovery).toBe('missing'); // nessuna recovery key generata
      await call(cur.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: 'DopoIlBackup' }));
      const info = await upload(cur, sess, backup.data);
      expect(info.body).toMatchObject({ sameInstallation: true, needsRecoveryKey: false, restorable: true });
      cur = await applyAndRestart(cur, sess, { password: ADMIN_PASSWORD });
      const s2 = await login(cur.base);
      const events = await call<{ user: { displayName: string } | null }[]>(cur.base, s2, 'GET', '/api/v1/events');
      expect(events.body.some((e) => e.user?.displayName === 'DopoIlBackup')).toBe(false);
      expect(events.body.filter((e) => e.user?.displayName.startsWith('Utente'))).toHaveLength(5);
    } finally {
      await cur.close();
      cleanup(cur.dataDir);
    }
  });

  it('backup senza recovery key su un’altra installazione: rifiutato con spiegazione', async () => {
    const src = await makeSourceInstallation();
    const backup = await downloadBackup(src.s, src.sess);
    await src.s.close();
    cleanup(src.s.dataDir);
    const dst = await startServer();
    try {
      const sess = await login(dst.base);
      const info = await upload(dst, sess, backup.data);
      expect(info.body).toMatchObject({ sameInstallation: false, restorable: false });
      expect(info.body.problem).toMatch(/busta di recupero/);
      const r = await call<{ error: string }>(dst.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD, recoveryKey: generateRecoveryKey().text });
      expect(r.status).toBe(422);
      expect(r.body.error).toBe('backup_no_recovery');
    } finally {
      await dst.close();
      cleanup(dst.dataDir);
    }
  });

  it('backup manomesso, troncato o non valido: rifiutato senza toccare nulla', async () => {
    const { s, sess } = await makeSourceInstallation();
    try {
      const { data } = await downloadBackup(s, sess);
      const flipped = Buffer.from(data);
      flipped[flipped.length - 100]! ^= 0xff;
      expect((await upload(s, sess, flipped)).status).toBe(200); // l'intestazione è integra…
      const r = await call<{ error: string }>(s.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
      expect(r.body.error).toBe('backup_corrupt'); // …ma la decifratura autenticata no
      // Intestazione modificata (es. versione): fa parte dei dati autenticati.
      const text = data.toString('latin1').replace('"appVersion":"', '"appVersion":"X');
      await upload(s, sess, Buffer.from(text, 'latin1'));
      expect((await call<{ error: string }>(s.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD })).body.error).toBe('backup_corrupt');
      expect((await upload(s, sess, data.subarray(0, 40))).body.error).toBe('backup_format');
      expect((await upload(s, sess, Buffer.from('non sono un backup'))).body.error).toBe('backup_format');
      // Intestazione con campi di tipo sbagliato (file costruito ad arte): errore di formato, mai un 500.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- intestazione volutamente malformata
      type H = Record<string, any>;
      const rebuild = (mutate: (h: H) => void) => {
        const len = data.readUInt32BE(8);
        const h = JSON.parse(data.subarray(12, 12 + len).toString('utf8'));
        mutate(h);
        const hb = Buffer.from(JSON.stringify(h));
        const lb = Buffer.alloc(4);
        lb.writeUInt32BE(hb.length);
        return Buffer.concat([data.subarray(0, 8), lb, hb, data.subarray(12 + len)]);
      };
      for (const mutate of [
        (h: H) => (h.migrations = 'core/0001'),
        (h: H) => (h.cipher.nonce = 'AAAA'),
        (h: H) => (h.cipher = null),
        (h: H) => (h.recovery = { recoveryId: 1 }),
        (h: H) => (h.masterKeyId = 42),
      ]) {
        const r = await upload(s, sess, rebuild(mutate));
        expect(r.status, JSON.stringify(r.body)).toBe(400);
        expect(r.body.error).toBe('backup_format');
      }
      expect(existsSync(join(s.dataDir, 'restore', 'pending.json'))).toBe(false);
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });

  it('backup di una versione più recente (migrazioni sconosciute): rifiutato', async () => {
    const { s, sess } = await makeSourceInstallation();
    try {
      s.sf.ctx.db.run("INSERT INTO schema_migrations (id, checksum, applied_at) VALUES ('futuro/0001_x', 'x', 'x')");
      const { data } = await downloadBackup(s, sess);
      s.sf.ctx.db.run("DELETE FROM schema_migrations WHERE id = 'futuro/0001_x'");
      const info = await upload(s, sess, data);
      expect(info.body.restorable).toBe(false);
      expect(info.body.problem).toMatch(/più recente/);
      const r = await call<{ error: string }>(s.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
      expect(r.status).toBe(409);
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });

  it('il caricamento richiede sessione e CSRF prima di leggere il file; la conferma richiede la password', async () => {
    const { s, sess } = await makeSourceInstallation();
    try {
      const { data } = await downloadBackup(s, sess);
      const anon = await fetch(`${s.base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: data });
      expect(anon.status).toBe(401);
      const noCsrf = await fetch(`${s.base}/api/v1/backup/restore/upload`, { method: 'POST', headers: { cookie: sess.cookie, 'content-type': 'application/octet-stream' }, body: data });
      expect(noCsrf.status).toBe(403);
      expect((await call(s.base, null, 'POST', '/api/v1/backup')).status).toBe(401);
      await upload(s, sess, data);
      expect((await call(s.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: 'sbagliata' })).status).toBe(403);
      expect((await call(s.base, sess, 'DELETE', '/api/v1/backup/restore')).status).toBe(200);
      expect((await call<{ error: string }>(s.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD })).body.error).toBe('backup_no_upload');
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });

  it('master key persa sul server: l’overlay continua a funzionare, sblocco con la recovery key dalla dashboard', async () => {
    const src = await makeSourceInstallation();
    const { recoveryKey } = (await call<{ recoveryKey: string }>(src.s.base, src.sess, 'POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD })).body;
    await src.s.close();
    rmSync(join(src.s.dataDir, 'keys', 'master.key'));
    const s = await startServer({ dataDir: src.s.dataDir });
    try {
      const sess = await login(s.base);
      const st = await call<SecurityStatusDto>(s.base, sess, 'GET', '/api/v1/security/status');
      expect(st.body).toMatchObject({ state: 'locked', lockReason: 'missing', canUnlockWithRecoveryKey: true });
      // L'URL non è rivisualizzabile, ma OBS continua a collegarsi (verifica via hash).
      const ovs = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
      expect(ovs.status).toBe(200);
      expect(ovs.body[0]!.url).toBeNull();
      const c = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
      await c.opened();
      c.send({ type: 'hello', protocol: 1, token: src.overlayUrl.split('/').pop(), lastSeq: null });
      await c.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
      c.close();
      // Creare segreti nuovi non è possibile finché è bloccato.
      expect((await call<{ error: string }>(s.base, sess, 'POST', '/api/v1/overlays', { name: 'Nuovo' })).status).toBe(423);

      expect((await call(s.base, sess, 'POST', '/api/v1/security/unlock', { recoveryKey: generateRecoveryKey().text })).status).toBe(400);
      const ok = await call<SecurityStatusDto>(s.base, sess, 'POST', '/api/v1/security/unlock', { recoveryKey });
      expect(ok.body.state).toBe('ready');
      expect((await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays')).body[0]!.url!.split('/').pop()).toBe(src.overlayUrl.split('/').pop());
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });

  it('master key persa senza recovery key: scartare i segreti richiede conferma esplicita e revoca gli URL', async () => {
    const src = await makeSourceInstallation();
    await src.s.close();
    rmSync(join(src.s.dataDir, 'keys', 'master.key'));
    const s = await startServer({ dataDir: src.s.dataDir });
    try {
      const sess = await login(s.base);
      expect((await call<SecurityStatusDto>(s.base, sess, 'GET', '/api/v1/security/status')).body.canUnlockWithRecoveryKey).toBe(false);
      expect((await call(s.base, sess, 'POST', '/api/v1/security/reset', { password: ADMIN_PASSWORD, confirm: 'si' })).status).toBe(400);
      const r = await call<SecurityStatusDto & { discarded: number }>(s.base, sess, 'POST', '/api/v1/security/reset', { password: ADMIN_PASSWORD, confirm: 'SCARTA I SEGRETI' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ state: 'ready', discarded: 1, recovery: { status: 'none' } });
      // Il vecchio URL è revocato (non "non valido"): OBS mostra il messaggio giusto.
      const c = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
      await c.opened();
      c.send({ type: 'hello', protocol: 1, token: src.overlayUrl.split('/').pop(), lastSeq: null });
      await c.waitFor((x) => x.closed !== null);
      expect(c.closed!.code).toBe(4403);
      // Eventi e overlay restano; un nuovo URL funziona.
      const events = await call<unknown[]>(s.base, sess, 'GET', '/api/v1/events');
      expect(events.body.length).toBeGreaterThanOrEqual(5);
      const ovs = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
      const regen = await call<{ url: string }>(s.base, sess, 'POST', `/api/v1/overlays/${ovs.body[0]!.id}/regenerate`);
      expect(regen.body.url).toMatch(/\/overlay\/events\//);
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });
});
