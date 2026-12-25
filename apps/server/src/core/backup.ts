import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Database } from './db/database.ts';
import type { Logger } from './logger.ts';
import { ulid } from './ids.ts';
import {
  type KeyManager,
  type RecoveryEnvelope,
  RecoveryKeyError,
  backupKeyFromMaster,
  GCM,
  masterKeyId,
  unwrapMasterKey,
} from './security/keys.ts';
import { type RestoreIdentity, RestoreSafetyError, clearMarkerTemporaries, identifyRestore, isIdentity, readFinalizeMarker, readMarker, sameRestore, syncDir, verifyRestoreFile, writeDurably, writeFinalizeMarker } from './restore-safety.ts';

/**
 * Backup cifrato dell'intera installazione (database), ripristinabile su un altro server
 * con la recovery key, o sulla stessa installazione anche senza.
 *
 * File .sfbak:
 *   "SFBAK\0\x01\n"  8 byte, formato 1
 *   uint32 BE       lunghezza dell'intestazione
 *   intestazione    JSON in chiaro: versione, data, migrazioni, id della master key,
 *                   busta di recupero (la master key cifrata con la recovery key), sale e nonce
 *   contenuto       il database SQLite cifrato con AES-256-GCM; chiave = HKDF(master key, sale)
 *   tag             16 byte; l'intestazione intera è "associated data", quindi non modificabile
 *
 * Nel backup non c'è nessuna chiave in chiaro: senza recovery key (o senza la master key
 * dell'installazione d'origine) il contenuto non è leggibile da nessuno, noi compresi.
 */

const MAGIC = Buffer.from('SFBAK\x00\x01\n', 'latin1');
const MAX_HEADER = 64 * 1024;

export interface BackupHeader {
  format: 1;
  createdAt: string;
  appVersion: string;
  migrations: string[];
  masterKeyId: string;
  recovery: RecoveryEnvelope | null;
  cipher: { alg: 'AES-256-GCM'; kdf: 'HKDF-SHA256'; salt: string; nonce: string };
  size: number;
}

export type BackupErrorCode = 'format' | 'corrupt' | 'newer_version' | 'no_recovery' | 'invalid_db' | 'no_upload';
export class BackupError extends Error {
  readonly code: BackupErrorCode;
  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

interface Parsed {
  header: BackupHeader;
  aad: Buffer;
  ct: Buffer;
  tag: Buffer;
}

export async function createBackup(opts: { db: Database; keys: KeyManager; appVersion: string; tmpDir: string; now?: () => number }): Promise<{ data: Buffer; header: BackupHeader; fileName: string }> {
  const now = opts.now ?? Date.now;
  mkdirSync(opts.tmpDir, { recursive: true, mode: 0o700 });
  const tmp = join(opts.tmpDir, `backup-${ulid()}.db`);
  let plain: Buffer;
  try {
    await opts.db.backupTo(tmp);
    plain = readFileSync(tmp);
  } finally {
    rmSync(tmp, { force: true });
  }
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const { key, masterKeyId: mkId } = opts.keys.backupKey(salt);
  const createdAt = new Date(now()).toISOString();
  const header: BackupHeader = {
    format: 1,
    createdAt,
    appVersion: opts.appVersion,
    migrations: opts.db.all<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id').map((r) => r.id),
    masterKeyId: mkId,
    recovery: opts.keys.currentEnvelope(),
    cipher: { alg: 'AES-256-GCM', kdf: 'HKDF-SHA256', salt: salt.toString('base64url'), nonce: nonce.toString('base64url') },
    size: plain.length,
  };
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(headerBuf.length);
  const aad = Buffer.concat([MAGIC, len, headerBuf]);
  const c = createCipheriv('aes-256-gcm', key, nonce, GCM);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  key.fill(0);
  plain.fill(0);
  opts.keys.recordBackup();
  const stamp = createdAt.replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  return { data: Buffer.concat([aad, ct, c.getAuthTag()]), header, fileName: `streamforge-backup-${stamp}.sfbak` };
}

export function parseBackup(buf: Buffer): Parsed {
  if (buf.length < MAGIC.length + 4 + 16 || !buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError('format', 'Il file non è un backup di StreamForge');
  const len = buf.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4;
  if (len > MAX_HEADER || start + len + 16 > buf.length) throw new BackupError('format', 'Backup troncato o danneggiato');
  let header: BackupHeader;
  try {
    header = JSON.parse(buf.subarray(start, start + len).toString('utf8')) as BackupHeader;
  } catch {
    throw new BackupError('format', 'Intestazione del backup illeggibile');
  }
  if (header?.format !== 1) throw new BackupError('format', 'Formato di backup non supportato');
  if (!validHeader(header)) throw new BackupError('format', 'Intestazione del backup non valida');
  return { header, aad: buf.subarray(0, start + len), ct: buf.subarray(start + len, buf.length - 16), tag: buf.subarray(buf.length - 16) };
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const b64len = (v: unknown) => (isStr(v) ? Buffer.from(v, 'base64url').length : -1);

/** L'intestazione è in chiaro e controllabile da chi modifica il file: ogni campo usato va verificato. */
function validHeader(h: BackupHeader): boolean {
  const r = h.recovery;
  return (
    isStr(h.createdAt) &&
    isStr(h.appVersion) &&
    isStr(h.masterKeyId) &&
    Array.isArray(h.migrations) &&
    h.migrations.every(isStr) &&
    Number.isInteger(h.size) &&
    typeof h.cipher === 'object' &&
    h.cipher !== null &&
    b64len(h.cipher.salt) === 16 &&
    b64len(h.cipher.nonce) === 12 &&
    (r === null || (typeof r === 'object' && isStr(r.recoveryId) && isStr(r.masterKeyId) && isStr(r.salt) && isStr(r.nonce) && isStr(r.ct) && isStr(r.tag)))
  );
}

function decryptPayload(p: Parsed, key: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(p.header.cipher.nonce, 'base64url'), GCM);
  d.setAAD(p.aad);
  d.setAuthTag(p.tag);
  try {
    return Buffer.concat([d.update(p.ct), d.final()]);
  } catch {
    throw new BackupError('corrupt', 'Il backup è stato modificato o è danneggiato: verifica di integrità fallita');
  } finally {
    key.fill(0);
  }
}

export interface RestoreInfo {
  createdAt: string;
  appVersion: string;
  masterKeyId: string;
  recoveryId: string | null;
  sameInstallation: boolean;
  needsRecoveryKey: boolean;
  restorable: boolean;
  problem: string | null;
}

/** Cosa serve per ripristinare questo backup qui, senza decifrare nulla. */
export function describeBackup(buf: Buffer, keys: KeyManager, knownMigrations: Set<string>): RestoreInfo {
  const { header } = parseBackup(buf);
  const same = keys.currentKeyId === header.masterKeyId;
  const unknown = header.migrations.filter((m) => !knownMigrations.has(m));
  let problem: string | null = null;
  if (unknown.length) problem = `Backup creato da una versione più recente di StreamForge (${header.appVersion}): aggiorna prima l'app`;
  else if (!same && !header.recovery) problem = 'Questo backup non contiene la busta di recupero (creato prima di generare la recovery key): si può ripristinare solo sull’installazione originale, con la sua master key';
  return {
    createdAt: header.createdAt,
    appVersion: header.appVersion,
    masterKeyId: header.masterKeyId,
    recoveryId: header.recovery?.recoveryId ?? null,
    sameInstallation: same,
    needsRecoveryKey: !same,
    restorable: problem === null,
    problem,
  };
}

/** `restoreId`, `migrations` e `binding` mancano nei file preparati da una versione precedente: si aggiungono al primo avvio. */
interface PendingRestore extends Partial<RestoreIdentity> {
  v: 1;
  stagedAt: string;
  backupCreatedAt: string;
  appVersion: string;
  masterKeyId: string;
  /** null: stessa installazione, si tiene keys/master.key attuale. */
  masterKey: string | null;
  recovery: RecoveryEnvelope | null;
  preRestoreDir: string;
}

const restoreDir = (dataDir: string) => join(dataDir, 'restore');

/** `pending.json` verificato campo per campo; null se non c'è. Gli errori non ne citano mai il contenuto (può avere la master key). */
function readPending(dataDir: string): PendingRestore | null {
  const p = readMarker(join(restoreDir(dataDir), 'pending.json'), 'pending_invalid') as PendingRestore | undefined;
  if (!p) return null;
  const invalid = new RestoreSafetyError('pending_invalid', 'Il file restore/pending.json non è valido');
  const r = p.recovery;
  if (p.v !== 1 || !isStr(p.stagedAt) || !isStr(p.backupCreatedAt) || !isStr(p.masterKeyId) || !isStr(p.preRestoreDir) || !/^backups[\\/]pre-restore-[\w-]+$/.test(p.preRestoreDir)) throw invalid;
  if (r !== null && (typeof r !== 'object' || ![r.recoveryId, r.masterKeyId, r.salt, r.nonce, r.ct, r.tag].every(isStr))) throw invalid;
  if (p.masterKey !== null && (b64len(p.masterKey) !== 32 || masterKeyId(Buffer.from(p.masterKey, 'base64url')) !== p.masterKeyId)) throw invalid;
  const old = p.restoreId === undefined && p.migrations === undefined && p.binding === undefined;
  if (!old && !isIdentity(p)) throw invalid;
  return p;
}

/** Errore di scrittura mentre il server è in funzione: il testo di RestoreSafetyError parla di un avvio bloccato, che qui non c'è. */
function writing(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    const err = new BackupError('invalid_db', 'Ripristino non preparato: scrittura su disco non riuscita. I dati in uso non sono cambiati');
    err.cause = e;
    throw err;
  }
}

/**
 * Decifra e verifica il backup, poi lo prepara per l'avvio successivo: il database in uso
 * non viene toccato finché il server non si riavvia (applyPendingRestore). Ogni errore
 * lascia l'installazione esattamente com'era.
 */
export function stageRestore(opts: { dataDir: string; buf: Buffer; recoveryKey?: string | null; keys: KeyManager; knownMigrations: Set<string>; now?: () => number }): RestoreInfo {
  const now = opts.now ?? Date.now;
  const info = describeBackup(opts.buf, opts.keys, opts.knownMigrations);
  const p = parseBackup(opts.buf);
  // Il server è partito, quindi quella finalizzazione è registrata: il file va tolto dal prossimo avvio, non sovrascritto da un altro ripristino.
  if (existsSync(join(restoreDir(opts.dataDir), 'finalize.json'))) throw new BackupError('invalid_db', 'Il marker del ripristino precedente non è stato ancora rimosso: riavvia StreamForge e riprova');
  if (p.header.migrations.some((m) => !opts.knownMigrations.has(m))) throw new BackupError('newer_version', info.problem!);
  const salt = Buffer.from(p.header.cipher.salt, 'base64url');
  let key: Buffer;
  let mk: Buffer | null = null;
  if (info.sameInstallation) {
    key = opts.keys.backupKey(salt).key;
  } else {
    if (!opts.recoveryKey) {
      throw new RecoveryKeyError(
        'required',
        p.header.recovery
          ? 'Questo backup viene da un’altra installazione (o da una chiave sostituita): serve la recovery key che era attiva quando è stato creato'
          : 'Backup senza busta di recupero e master key d’origine non disponibile: i dati cifrati non sono recuperabili',
      );
    }
    if (!p.header.recovery) throw new BackupError('no_recovery', info.problem ?? 'Backup senza busta di recupero');
    mk = unwrapMasterKey(p.header.recovery, opts.recoveryKey);
    if (masterKeyId(mk) !== p.header.masterKeyId) throw new RecoveryKeyError('wrong', 'La recovery key non corrisponde a questo backup');
    key = backupKeyFromMaster(mk, salt);
  }
  const plain = decryptPayload(p, key);

  const dir = restoreDir(opts.dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpDb = join(dir, 'pending.db.tmp');
  try {
    writing(() => writeDurably(tmpDb, plain, null));
    plain.fill(0);
    const check = new DatabaseSync(tmpDb, { readOnly: true });
    try {
      const ok = check.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (ok.integrity_check !== 'ok') throw new BackupError('invalid_db', 'Il database nel backup non supera la verifica di integrità');
      const ks = check.prepare('SELECT master_key_id FROM key_state WHERE id = 1').get() as { master_key_id: string } | undefined;
      if (!ks || ks.master_key_id !== p.header.masterKeyId) throw new BackupError('invalid_db', 'Il database nel backup non corrisponde alla sua intestazione');
    } finally {
      check.close();
    }
  } catch (e) {
    for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) rmSync(f, { force: true });
    if (e instanceof BackupError) throw e;
    throw new BackupError('invalid_db', 'Il contenuto del backup non è un database valido');
  }
  // La verifica apre il database (in modalità WAL): i file -wal/-shm, vuoti, non vanno lasciati in giro.
  for (const f of [`${tmpDb}-wal`, `${tmpDb}-shm`]) rmSync(f, { force: true });
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const op = { stagedAt: new Date(now()).toISOString(), backupCreatedAt: p.header.createdAt, preRestoreDir: join('backups', `pre-restore-${stamp}`) };
  const pending: PendingRestore = {
    v: 1,
    ...identifyRestore(tmpDb, op, p.header.masterKeyId),
    appVersion: p.header.appVersion,
    masterKeyId: p.header.masterKeyId,
    masterKey: mk ? mk.toString('base64url') : null,
    recovery: p.header.recovery,
  };
  mk?.fill(0);
  const marker = join(dir, 'pending.json');
  try {
    writing(() => {
      // Un ripristino preparato prima e non ancora applicato decade qui: il suo marker non deve mai trovarsi accanto al nuovo database.
      if (existsSync(marker)) {
        rmSync(marker);
        syncDir(dir, null);
      }
      renameSync(tmpDb, join(dir, 'pending.db'));
      syncDir(dir, null);
      // pending.json è scritto per ultimo: è il segnale che il ripristino è pronto.
      writeDurably(marker, JSON.stringify(pending) + '\n', null);
    });
  } catch (e) {
    // Errore dichiarato a chi ha chiesto il ripristino: il prossimo avvio non deve applicarlo lo stesso.
    for (const f of [marker, join(dir, 'pending.db'), tmpDb]) {
      try {
        rmSync(f, { force: true });
      } catch {
        /* conta l'errore iniziale */
      }
    }
    throw e;
  }
  rmSync(join(dir, 'upload.sfbak'), { force: true });
  return info;
}

export function pendingRestore(dataDir: string): { backupCreatedAt: string; stagedAt: string } | null {
  const p = readPending(dataDir);
  if (!p) return null;
  return { backupCreatedAt: p.backupCreatedAt, stagedAt: p.stagedAt };
}

export function cancelRestore(dataDir: string): void {
  const dir = restoreDir(dataDir);
  for (const f of ['pending.json', 'pending.db', 'pending.db.tmp', 'pending.db.tmp-wal', 'pending.db.tmp-shm', 'upload.sfbak']) rmSync(join(dir, f), { force: true });
}

const move = (from: string, to: string) => {
  if (existsSync(from)) renameSync(from, to);
};

/**
 * Applica un ripristino preparato. Va chiamata all'avvio, PRIMA di aprire il database.
 * I passi sono idempotenti: se il processo si interrompe a metà, il riavvio successivo
 * riprende da dove era arrivato. Il database e le chiavi sostituiti restano in
 * backups/pre-restore-<data>/ per poter tornare indietro a mano.
 *
 * Prima di toccare qualunque file si verifica che il database preparato sia quello del marker. `pending.json` si toglie solo quando
 * tutto è su disco e `finalize.json` dice che manca la finalizzazione (restore-safety.ts), che buildApp esegue prima dei moduli.
 */
export type RestoreStep = 'old_moved' | 'db_installed' | 'master_key' | 'recovery' | 'finalize_marker' | 'done';

export function applyPendingRestore(
  dataDir: string,
  log: Logger,
  /** Solo per i test: chiamato dopo ogni passo (un'eccezione simula un crash in quel punto). */
  opts: { onStep?: (step: RestoreStep) => void } = {},
): { restored: boolean; backupCreatedAt?: string; preRestoreDir?: string } {
  const step = opts.onStep ?? (() => {});
  const dir = restoreDir(dataDir);
  const marker = join(dir, 'pending.json');
  const finalize = readFinalizeMarker(dataDir);
  const p = readPending(dataDir);
  if (!p) return { restored: false };
  const pre = join(dataDir, p.preRestoreDir);
  const pendingDb = join(dir, 'pending.db');
  const live = join(dataDir, 'streamforge.db');
  const keysDir = join(dataDir, 'keys');
  if (finalize && !(isIdentity(p) && sameRestore(p, finalize))) throw new RestoreSafetyError('marker_mismatch', 'I due marker di ripristino appartengono a operazioni diverse');
  const restored = existsSync(pendingDb) ? pendingDb : live;
  if (isIdentity(p)) verifyRestoreFile(restored, p);
  else {
    // Preparato da una versione precedente: l'identità si salva subito, così resta la stessa a ogni riavvio.
    Object.assign(p, identifyRestore(restored, p, p.masterKeyId));
    clearMarkerTemporaries(dataDir, log);
    writeDurably(marker, JSON.stringify(p) + '\n', log);
  }
  if (!isIdentity(p)) throw new RestoreSafetyError('pending_invalid', 'Il file restore/pending.json non è valido');
  mkdirSync(pre, { recursive: true, mode: 0o700 });

  if (existsSync(pendingDb)) {
    for (const suffix of ['', '-wal', '-shm']) move(live + suffix, join(pre, `streamforge.db${suffix}`));
    if (!existsSync(join(pre, 'master.key'))) move(join(keysDir, 'master.key'), join(pre, 'master.key'));
    if (!existsSync(join(pre, 'recovery.json'))) move(join(keysDir, 'recovery.json'), join(pre, 'recovery.json'));
    syncDir(pre, log);
    step('old_moved');
    renameSync(pendingDb, live);
    syncDir(dataDir, log);
    step('db_installed');
  }
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  // Stesso formato di writeMasterKeyFile (keys.ts), che però ignora gli errori di sincronizzazione della cartella.
  if (p.masterKey) writeDurably(join(keysDir, 'master.key'), JSON.stringify({ v: 1, id: p.masterKeyId, key: Buffer.from(p.masterKey, 'base64url').toString('base64url'), createdAt: p.stagedAt }) + '\n', log);
  else if (!existsSync(join(keysDir, 'master.key')) && existsSync(join(pre, 'master.key'))) {
    // Stessa installazione: la master key resta quella di prima.
    renameSync(join(pre, 'master.key'), join(keysDir, 'master.key'));
    syncDir(keysDir, log);
  }
  step('master_key');
  if (p.recovery) writeDurably(join(keysDir, 'recovery.json'), JSON.stringify(p.recovery, null, 2) + '\n', log);
  step('recovery');
  // Da qui in poi `pending.json` non serve più solo se tutto il resto è davvero su disco. Come sopra, un errore di sincronizzazione blocca.
  for (const d of [pre, join(dataDir, 'backups'), keysDir, dataDir]) syncDir(d, log);
  writeFinalizeMarker(dataDir, p, log);
  step('finalize_marker');
  clearMarkerTemporaries(dataDir, log);
  rmSync(marker);
  syncDir(dir, log);
  step('done');
  log.warn({ backupCreatedAt: p.backupCreatedAt, preRestoreDir: p.preRestoreDir }, 'Backup ripristinato');
  return { restored: true, backupCreatedAt: p.backupCreatedAt, preRestoreDir: p.preRestoreDir };
}
