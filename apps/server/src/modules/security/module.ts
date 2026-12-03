import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SecurityStatusDto } from '@streamforge/shared';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { BackupError, cancelRestore, createBackup, describeBackup, pendingRestore, stageRestore } from '../../core/backup.ts';
import { KeyStateError, KeysLockedError, RecoveryKeyError, writeFileAtomic } from '../../core/security/keys.ts';
import { AuthError } from '../auth/service.ts';

const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
/** Testo da digitare per scartare i segreti: un'azione distruttiva non parte con un clic. */
export const RESET_CONFIRMATION = 'SCARTA I SEGRETI';

const sensitive = { rateLimit: { max: 10, timeWindow: '1 minute' } };
const RecoveryKey = Type.String({ minLength: 1, maxLength: 200 });
const Password = Type.String({ minLength: 1, maxLength: 256 });

function toHttp(e: unknown): never {
  if (e instanceof RecoveryKeyError) {
    const status = { malformed: 400, wrong: 400, unavailable: 409, required: 422 }[e.code];
    throw new HttpError(status, `recovery_key_${e.code}`, e.message);
  }
  if (e instanceof BackupError) {
    const status = { format: 400, corrupt: 400, invalid_db: 400, newer_version: 409, no_recovery: 422, no_upload: 404 }[e.code];
    throw new HttpError(status, `backup_${e.code}`, e.message);
  }
  if (e instanceof KeysLockedError) throw new HttpError(423, 'keys_locked', e.message);
  if (e instanceof KeyStateError) throw new HttpError(409, 'key_state', e.message);
  throw e;
}

/**
 * Recovery key, rotazione delle chiavi, backup e ripristino (ADR-028).
 * Ogni operazione che crea o sostituisce chiavi chiede di nuovo la password.
 */
export function securityModule(ctx: AppContext, deps: { knownMigrations: () => Set<string> }): AppModule {
  const { keys, auth, audit, config } = ctx;
  const uploadFile = join(config.dataDir, 'restore', 'upload.sfbak');

  const reauth = async (req: FastifyRequest, password: string) => {
    try {
      await auth.confirmPassword(req.session!, password);
    } catch (e) {
      // 403 e non 401: la sessione è valida, è la password di conferma a essere sbagliata.
      if (e instanceof AuthError) throw new HttpError(403, 'wrong_password', 'Password non corretta');
      throw e;
    }
  };
  const actor = (req: FastifyRequest) => ({ actorType: 'user' as const, actorId: req.session!.user.id, ip: req.ip });
  const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store');

  const status = (): SecurityStatusDto => {
    const s = keys.status();
    const pending = pendingRestore(config.dataDir);
    return { ...s, pendingRestore: pending, uploadedBackup: existsSync(uploadFile) };
  };

  return {
    name: 'security',
    dependsOn: ['auth'],
    init() {
      const { app, guards } = ctx;

      app.get('/api/v1/security/status', { preHandler: guards.auth }, async () => status());

      app.post(
        '/api/v1/security/recovery-key',
        { preHandler: guards.mutate, config: sensitive, schema: { body: Type.Object({ password: Password }, { additionalProperties: false }) } },
        async (req, reply) => {
          await reauth(req, (req.body as { password: string }).password);
          const replacing = keys.status().recovery.status !== 'none';
          const out = (() => {
            try {
              return keys.createRecoveryKey();
            } catch (e) {
              toHttp(e);
            }
          })();
          audit.record({ ...actor(req), action: replacing ? 'security.recovery_key_rotated' : 'security.recovery_key_created', details: { recoveryId: out.recoveryId } });
          return noStore(reply).send({ recoveryKey: out.recoveryKey, recoveryId: out.recoveryId });
        },
      );

      app.post(
        '/api/v1/security/recovery-key/confirm',
        { preHandler: guards.mutate, config: sensitive, schema: { body: Type.Object({ recoveryKey: RecoveryKey }, { additionalProperties: false }) } },
        async (req) => {
          try {
            keys.confirmRecoveryKey((req.body as { recoveryKey: string }).recoveryKey);
          } catch (e) {
            toHttp(e);
          }
          audit.record({ ...actor(req), action: 'security.recovery_key_confirmed' });
          return status();
        },
      );

      app.post(
        '/api/v1/security/rotate',
        { preHandler: guards.mutate, config: sensitive, schema: { body: Type.Object({ password: Password, recoveryKey: Type.Optional(RecoveryKey) }, { additionalProperties: false }) } },
        async (req, reply) => {
          const body = req.body as { password: string; recoveryKey?: string };
          await reauth(req, body.password);
          const out = (() => {
            try {
              return keys.rotateMasterKey(body.recoveryKey);
            } catch (e) {
              toHttp(e);
            }
          })();
          audit.record({ ...actor(req), action: 'security.master_key_rotated', details: { masterKeyId: out.masterKeyId, reencrypted: out.reencrypted, newRecoveryKey: Boolean(out.recoveryKey) } });
          return noStore(reply).send(out);
        },
      );

      app.post(
        '/api/v1/security/unlock',
        { preHandler: guards.mutate, config: sensitive, schema: { body: Type.Object({ recoveryKey: RecoveryKey }, { additionalProperties: false }) } },
        async (req) => {
          try {
            keys.unlock((req.body as { recoveryKey: string }).recoveryKey);
          } catch (e) {
            toHttp(e);
          }
          audit.record({ ...actor(req), action: 'security.keys_unlocked' });
          return status();
        },
      );

      app.post(
        '/api/v1/security/reset',
        { preHandler: guards.mutate, config: sensitive, schema: { body: Type.Object({ password: Password, confirm: Type.String({ maxLength: 40 }) }, { additionalProperties: false }) } },
        async (req) => {
          const body = req.body as { password: string; confirm: string };
          if (body.confirm !== RESET_CONFIRMATION) throw new HttpError(400, 'confirmation', `Per confermare scrivi esattamente: ${RESET_CONFIRMATION}`);
          await reauth(req, body.password);
          const { discarded } = keys.resetSecrets();
          audit.record({ ...actor(req), action: 'security.secrets_reset', details: { discarded } });
          return { ...status(), discarded };
        },
      );

      // --- Backup ---

      // SR-10: il backup contiene l'intero database (cifrato) e la busta di recupero: si chiede di
      // nuovo la password, come per la recovery key e la rotazione delle chiavi.
      app.post('/api/v1/backup', { onRequest: guards.mutate, config: sensitive, schema: { body: Type.Object({ password: Password }, { additionalProperties: false }) } }, async (req, reply) => {
        await reauth(req, (req.body as { password: string }).password);
        const out = await createBackup({ db: ctx.db, keys, appVersion: config.version, tmpDir: join(config.dataDir, 'tmp') }).catch(toHttp);
        audit.record({ ...actor(req), action: 'backup.created', details: { size: out.data.length, withRecovery: Boolean(out.header.recovery) } });
        return noStore(reply)
          .header('Content-Type', 'application/octet-stream')
          .header('Content-Disposition', `attachment; filename="${out.fileName}"`)
          .header('X-StreamForge-Backup-Recovery', out.header.recovery ? 'included' : 'missing')
          .send(out.data);
      });

      // Caricamento del backup: contesto separato, così il parser binario e il limite di
      // 512 MB valgono solo qui, e l'autenticazione è verificata PRIMA di leggere il corpo.
      app.register(async (sub) => {
        sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_BACKUP_BYTES }, (_req, body, done) => done(null, body));
        sub.post('/api/v1/backup/restore/upload', { onRequest: guards.mutate, bodyLimit: MAX_BACKUP_BYTES, config: sensitive }, async (req) => {
          const buf = req.body;
          if (!Buffer.isBuffer(buf)) throw new HttpError(415, 'content_type', 'Invia il file come application/octet-stream');
          let info;
          try {
            info = describeBackup(buf, keys, deps.knownMigrations());
          } catch (e) {
            toHttp(e);
          }
          writeFileAtomic(uploadFile, buf);
          return info;
        });
      });

      app.get('/api/v1/backup/restore', { preHandler: guards.auth }, async () => {
        if (!existsSync(uploadFile)) return { uploaded: null, pending: pendingRestore(config.dataDir) };
        try {
          return { uploaded: describeBackup(readFileSync(uploadFile), keys, deps.knownMigrations()), pending: pendingRestore(config.dataDir) };
        } catch (e) {
          toHttp(e);
        }
      });

      app.post(
        '/api/v1/backup/restore/apply',
        { preHandler: guards.mutate, config: sensitive, schema: { body: Type.Object({ password: Password, recoveryKey: Type.Optional(RecoveryKey) }, { additionalProperties: false }) } },
        async (req, reply) => {
          const body = req.body as { password: string; recoveryKey?: string };
          await reauth(req, body.password);
          if (!existsSync(uploadFile)) throw new HttpError(404, 'backup_no_upload', 'Carica prima il file di backup');
          let info;
          try {
            info = stageRestore({ dataDir: config.dataDir, buf: readFileSync(uploadFile), recoveryKey: body.recoveryKey ?? null, keys, knownMigrations: deps.knownMigrations() });
          } catch (e) {
            toHttp(e);
          }
          audit.record({ ...actor(req), action: 'backup.restore_staged', details: { backupCreatedAt: info.createdAt, sameInstallation: info.sameInstallation } });
          // Il ripristino si applica al riavvio (database chiuso): il server si riavvia da solo.
          reply.raw.once('finish', () => ctx.requestRestart('restore'));
          return { restartRequired: true, backup: info };
        },
      );

      app.delete('/api/v1/backup/restore', { preHandler: guards.mutate }, async (req) => {
        cancelRestore(config.dataDir);
        audit.record({ ...actor(req), action: 'backup.restore_cancelled' });
        return { ok: true };
      });
    },
  };
}
