import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Database } from '../db/database.ts';
import type { Migration } from '../db/migrate.ts';
import type { Logger } from '../logger.ts';
import { RecoveryKeyFormatError, generateRecoveryKey, parseRecoveryKey } from './recovery-key.ts';

/**
 * Gestione delle chiavi di cifratura (ADR-028, SECURITY_PLAN §4).
 *
 *   master key (MK)  32 byte casuali, in DATA_DIR/keys/master.key (0600). Mai nel database,
 *                    mai nei backup, mai nei log, mai inviata alla dashboard.
 *   recovery key (RK) 32 byte casuali mostrati UNA volta all'utente e mai salvati.
 *                    Serve solo a decifrare la "busta di recupero": la MK cifrata con una
 *                    chiave derivata dalla RK (HKDF-SHA256 → AES-256-GCM). La busta è in
 *                    keys/recovery.json e viene copiata dentro ogni backup.
 *
 * I segreti nel database (token overlay, in futuro token OAuth) sono cifrati con AES-256-GCM
 * usando una sottochiave derivata dalla MK (HKDF, separazione dei domini) e "associated data"
 * che li lega alla riga. Formato: v2.<keyId>.<nonce>.<ciphertext>.<tag> (base64url). Il
 * formato v1 dello Sprint 1 (chiave diretta, senza keyId) è ancora leggibile e viene
 * convertito alla prima rotazione.
 *
 * Solo primitive standard di node:crypto (OpenSSL): AES-256-GCM, HKDF-SHA256, HMAC-SHA256,
 * randomBytes. Nessun algoritmo proprio.
 */

export const KEY_MIGRATIONS: Migration[] = [
  {
    id: 'core/0003_key_state',
    sql: `
      -- Solo metadati: identificativi e date. Nessuna chiave, nemmeno cifrata.
      CREATE TABLE key_state (
        id                     INTEGER PRIMARY KEY CHECK (id = 1),
        master_key_id          TEXT,
        master_key_created_at  TEXT,
        recovery_id            TEXT,
        recovery_status        TEXT NOT NULL DEFAULT 'none' CHECK (recovery_status IN ('none','pending','confirmed')),
        recovery_created_at    TEXT,
        recovery_confirmed_at  TEXT,
        last_rotation_at       TEXT,
        last_backup_at         TEXT
      );
      INSERT INTO key_state (id) VALUES (1);
    `,
  },
];

/** Un campo cifrato in una tabella: serve per la rotazione e per l'azzeramento dei segreti. */
export interface SecretField {
  name: string;
  table: string;
  idColumn: string;
  column: string;
  aad(id: string): string;
  /** Azione del modulo quando i segreti vengono scartati (es. revocare i token). */
  onReset?(): void;
}

export type KeyStateName = 'ready' | 'locked';
export type LockReason = 'missing' | 'mismatch';
export type RecoveryStatus = 'none' | 'pending' | 'confirmed';

export interface KeyStatus {
  state: KeyStateName;
  lockReason: LockReason | null;
  masterKeyId: string | null;
  masterKeyCreatedAt: string | null;
  lastRotationAt: string | null;
  lastBackupAt: string | null;
  recovery: { status: RecoveryStatus; id: string | null; createdAt: string | null; confirmedAt: string | null; fileMatches: boolean };
  /** Sblocco possibile con la recovery key (busta presente e relativa alla chiave attesa). */
  canUnlockWithRecoveryKey: boolean;
}

export interface RecoveryEnvelope {
  v: 1;
  recoveryId: string;
  masterKeyId: string;
  kdf: 'HKDF-SHA256';
  cipher: 'AES-256-GCM';
  salt: string;
  nonce: string;
  ct: string;
  tag: string;
  createdAt: string;
}

interface MasterKeyFile {
  v: 1;
  id: string;
  key: string;
  createdAt: string;
}

export class KeysLockedError extends Error {
  constructor() {
    super('Le chiavi di cifratura non sono disponibili: sblocca con la recovery key o ripristina un backup');
  }
}

export type RecoveryErrorCode = 'malformed' | 'wrong' | 'unavailable' | 'required';
export class RecoveryKeyError extends Error {
  readonly code: RecoveryErrorCode;
  constructor(code: RecoveryErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export class KeyStateError extends Error {}

const b64 = (b: Buffer) => b.toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url');
/** Tag GCM sempre di 16 byte: un tag accorciato renderebbe più facile falsificare un messaggio. */
export const GCM = { authTagLength: 16 } as const;
const hkdf = (ikm: Buffer, salt: Buffer, info: string, len = 32) => Buffer.from(hkdfSync('sha256', ikm, salt, info, len));

/** Identificativo pubblico di una master key: HMAC con etichetta fissa, non rivela la chiave. */
export const masterKeyId = (mk: Buffer) => createHmac('sha256', mk).update('streamforge/key-id/v1').digest('hex').slice(0, 16);
const recoveryId = (rk: Buffer) => hkdf(rk, Buffer.alloc(0), 'streamforge/recovery-id/v1', 8).toString('hex');

/** Scrittura atomica e durevole: file temporaneo, fsync, rename, fsync della cartella. */
export function writeFileAtomic(path: string, data: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  // Un temporaneo rimasto da un crash potrebbe avere permessi più larghi: si ricrea da zero ('wx').
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, 'wx', mode);
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, mode);
  } catch {
    /* filesystem senza permessi POSIX */
  }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

export function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* non supportato su alcuni filesystem */
  }
}

export function wrapMasterKey(mk: Buffer, rk: Buffer, createdAt: string): RecoveryEnvelope {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const mkId = masterKeyId(mk);
  const rid = recoveryId(rk);
  const kek = hkdf(rk, salt, 'streamforge/recovery-wrap/v1');
  const c = createCipheriv('aes-256-gcm', kek, nonce, GCM);
  c.setAAD(Buffer.from(`streamforge/recovery/v1|${mkId}|${rid}`));
  const ct = Buffer.concat([c.update(mk), c.final()]);
  kek.fill(0);
  return { v: 1, recoveryId: rid, masterKeyId: mkId, kdf: 'HKDF-SHA256', cipher: 'AES-256-GCM', salt: b64(salt), nonce: b64(nonce), ct: b64(ct), tag: b64(c.getAuthTag()), createdAt };
}

/** Apre una busta di recupero. Errori distinti per battitura (malformed) e chiave sbagliata (wrong). */
export function unwrapMasterKey(env: RecoveryEnvelope, recoveryKeyText: string): Buffer {
  let rk: Buffer;
  try {
    rk = parseRecoveryKey(recoveryKeyText);
  } catch (e) {
    if (e instanceof RecoveryKeyFormatError) throw new RecoveryKeyError('malformed', e.message);
    throw e;
  }
  try {
    if (recoveryId(rk) !== env.recoveryId) throw new RecoveryKeyError('wrong', 'Questa recovery key non corrisponde: è valida, ma appartiene a un’altra installazione o a una chiave sostituita');
    const salt = typeof env.salt === 'string' ? unb64(env.salt) : Buffer.alloc(0);
    const nonce = typeof env.nonce === 'string' ? unb64(env.nonce) : Buffer.alloc(0);
    if (salt.length !== 16 || nonce.length !== 12 || typeof env.ct !== 'string' || typeof env.tag !== 'string' || typeof env.masterKeyId !== 'string') {
      throw new RecoveryKeyError('wrong', 'File di recupero danneggiato');
    }
    const kek = hkdf(rk, salt, 'streamforge/recovery-wrap/v1');
    const d = createDecipheriv('aes-256-gcm', kek, nonce, GCM);
    d.setAAD(Buffer.from(`streamforge/recovery/v1|${env.masterKeyId}|${env.recoveryId}`));
    let mk: Buffer;
    try {
      // Dentro il try: un tag di lunghezza sbagliata (file manomesso) è "busta danneggiata", non un errore interno.
      d.setAuthTag(unb64(env.tag));
      mk = Buffer.concat([d.update(unb64(env.ct)), d.final()]);
    } catch {
      throw new RecoveryKeyError('wrong', 'La recovery key non apre questa busta: chiave errata o file di recupero danneggiato');
    } finally {
      kek.fill(0);
    }
    if (masterKeyId(mk) !== env.masterKeyId) throw new RecoveryKeyError('wrong', 'Busta di recupero incoerente');
    return mk;
  } finally {
    rk.fill(0);
  }
}

function encryptWith(key: Buffer, kid: string, plaintext: string, aad: string): string {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce, GCM);
  c.setAAD(Buffer.from(`${kid}|${aad}`, 'utf8'));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return ['v2', kid, b64(nonce), b64(ct), b64(c.getAuthTag())].join('.');
}

function decryptWith(key: Buffer, kid: string, parts: string[], aad: string): string {
  const d = createDecipheriv('aes-256-gcm', key, unb64(parts[2]!), GCM);
  d.setAAD(Buffer.from(`${kid}|${aad}`, 'utf8'));
  d.setAuthTag(unb64(parts[4]!));
  return Buffer.concat([d.update(unb64(parts[3]!)), d.final()]).toString('utf8');
}

/** Formato v1 dello Sprint 1: AES-256-GCM con la chiave diretta. Solo lettura. */
function decryptV1(rawKey: Buffer, parts: string[], aad: string): string {
  const d = createDecipheriv('aes-256-gcm', rawKey, unb64(parts[1]!), GCM);
  d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(unb64(parts[3]!));
  return Buffer.concat([d.update(unb64(parts[2]!)), d.final()]).toString('utf8');
}

interface KeyRow {
  master_key_id: string | null;
  master_key_created_at: string | null;
  recovery_id: string | null;
  recovery_status: RecoveryStatus;
  recovery_created_at: string | null;
  recovery_confirmed_at: string | null;
  last_rotation_at: string | null;
  last_backup_at: string | null;
}

interface Loaded {
  mk: Buffer;
  id: string;
  secretsKey: Buffer;
}

export class KeyManager {
  readonly dir: string;
  private readonly dataDir: string;
  private readonly db: Database;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly fields: SecretField[] = [];
  private current: Loaded | null = null;
  private lock: LockReason | null = null;
  private opened = false;
  /** true se all'apertura è stata generata una nuova master key (primo avvio). */
  created = false;

  constructor(opts: { dataDir: string; db: Database; log: Logger; now?: () => number }) {
    this.dataDir = opts.dataDir;
    this.dir = join(opts.dataDir, 'keys');
    this.db = opts.db;
    this.log = opts.log.child({ module: 'keys' });
    this.now = opts.now ?? Date.now;
  }

  private get masterFile() {
    return join(this.dir, 'master.key');
  }
  private get recoveryFile() {
    return join(this.dir, 'recovery.json');
  }
  private iso() {
    return new Date(this.now()).toISOString();
  }
  private row(): KeyRow {
    return this.db.get<KeyRow>('SELECT * FROM key_state WHERE id = 1')!;
  }

  registerField(f: SecretField): void {
    if (this.opened) throw new Error('I campi cifrati vanno registrati prima di open()');
    this.fields.push(f);
  }

  private hasEncryptedData(): boolean {
    return this.fields.some((f) => Boolean(this.db.get(`SELECT 1 AS x FROM ${f.table} WHERE ${f.column} <> '' LIMIT 1`)));
  }

  private load(mk: Buffer): Loaded {
    return { mk, id: masterKeyId(mk), secretsKey: hkdf(mk, Buffer.alloc(0), 'streamforge/secrets/v2') };
  }

  private writeMaster(path: string, mk: Buffer, createdAt: string) {
    const file: MasterKeyFile = { v: 1, id: masterKeyId(mk), key: b64(mk), createdAt };
    writeFileAtomic(path, JSON.stringify(file) + '\n');
  }

  private readMaster(path: string): Buffer {
    this.tightenMode(path, 0o600);
    const raw = readFileSync(path, 'utf8').trim();
    // Sprint 1: il file conteneva solo la chiave in base64url.
    const mk = raw.startsWith('{') ? unb64((JSON.parse(raw) as MasterKeyFile).key) : unb64(raw);
    if (mk.length !== 32) throw new KeyStateError(`File di chiave non valido: ${path}`);
    return mk;
  }

  /**
   * Permessi corretti anche su file e cartelle già esistenti (copiati a mano, volume Docker
   * creato da un altro utente): mkdir/open applicano il modo solo quando creano.
   */
  private tightenMode(path: string, mode: number) {
    try {
      const cur = statSync(path).mode & 0o777;
      if (cur & 0o077) {
        chmodSync(path, mode);
        this.log.warn({ path: path.slice(this.dataDir.length + 1), mode: cur.toString(8) }, 'Permessi troppo larghi su un file di chiave: corretti');
      }
    } catch {
      /* file assente o filesystem senza permessi POSIX */
    }
  }

  readEnvelope(): RecoveryEnvelope | null {
    if (!existsSync(this.recoveryFile)) return null;
    try {
      return JSON.parse(readFileSync(this.recoveryFile, 'utf8')) as RecoveryEnvelope;
    } catch {
      this.log.warn('File di recupero illeggibile');
      return null;
    }
  }

  /**
   * Da chiamare dopo le migrazioni. Non genera MAI una nuova chiave se il database contiene
   * già dati cifrati: in quel caso resta "bloccato" e aspetta la recovery key o un backup,
   * invece di rendere i dati illeggibili in silenzio.
   */
  open(): void {
    this.opened = true;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.tightenMode(this.dir, 0o700);
    this.tightenMode(this.recoveryFile, 0o600);
    this.migrateLegacyKey();
    this.reconcileRotation();

    const row = this.row();
    if (existsSync(this.masterFile)) {
      const loaded = this.load(this.readMaster(this.masterFile));
      if (!row.master_key_id) {
        this.db.run('UPDATE key_state SET master_key_id = ?, master_key_created_at = ? WHERE id = 1', [loaded.id, this.iso()]);
      } else if (row.master_key_id !== loaded.id) {
        this.lock = 'mismatch';
        this.log.error({ expected: row.master_key_id, found: loaded.id }, 'La master key su disco non corrisponde al database: cifratura bloccata');
        return;
      }
      this.current = loaded;
      return;
    }

    if (!row.master_key_id && !this.hasEncryptedData()) {
      const mk = randomBytes(32);
      const at = this.iso();
      this.writeMaster(this.masterFile, mk, at);
      this.current = this.load(mk);
      this.db.run('UPDATE key_state SET master_key_id = ?, master_key_created_at = ? WHERE id = 1', [this.current.id, at]);
      this.created = true;
      this.log.info('Master key generata');
      return;
    }
    this.lock = 'missing';
    this.log.error('Master key mancante ma il database contiene dati cifrati: cifratura bloccata');
  }

  private migrateLegacyKey() {
    const legacy = join(this.dataDir, 'secret.key');
    if (!existsSync(legacy) || existsSync(this.masterFile)) return;
    const mk = this.readMaster(legacy);
    this.writeMaster(this.masterFile, mk, this.iso());
    rmSync(legacy);
    fsyncDir(this.dataDir);
    this.log.info('Chiave dello Sprint 1 spostata in keys/master.key');
  }

  /** Completa o annulla una rotazione interrotta (crash tra la transazione e la sostituzione dei file). */
  private reconcileRotation() {
    const next = `${this.masterFile}.next`;
    const nextRec = `${this.recoveryFile}.next`;
    if (!existsSync(next)) {
      rmSync(nextRec, { force: true });
      return;
    }
    const nextId = masterKeyId(this.readMaster(next));
    if (this.row().master_key_id === nextId) {
      if (existsSync(nextRec)) renameSync(nextRec, this.recoveryFile);
      renameSync(next, this.masterFile);
      fsyncDir(this.dir);
      this.log.warn('Rotazione delle chiavi interrotta: completata all’avvio');
    } else {
      rmSync(next, { force: true });
      rmSync(nextRec, { force: true });
      this.log.warn('Rotazione delle chiavi interrotta prima del commit: annullata');
    }
  }

  get state(): KeyStateName {
    return this.current ? 'ready' : 'locked';
  }

  get currentKeyId(): string | null {
    return this.current?.id ?? null;
  }

  private requireReady(): Loaded {
    if (!this.current) throw new KeysLockedError();
    return this.current;
  }

  encrypt(plaintext: string, aad: string): string {
    const k = this.requireReady();
    return encryptWith(k.secretsKey, k.id, plaintext, aad);
  }

  decrypt(sealed: string, aad: string): string {
    const k = this.requireReady();
    const parts = sealed.split('.');
    if (parts[0] === 'v2' && parts.length === 5) {
      if (parts[1] !== k.id) throw new KeyStateError('Segreto cifrato con una chiave diversa da quella attuale');
      return decryptWith(k.secretsKey, k.id, parts, aad);
    }
    if (parts[0] === 'v1' && parts.length === 4) return decryptV1(k.mk, parts, aad);
    throw new KeyStateError('Formato del segreto non riconosciuto');
  }

  status(): KeyStatus {
    const r = this.row();
    const env = this.readEnvelope();
    const expected = this.current?.id ?? r.master_key_id;
    return {
      state: this.state,
      lockReason: this.lock,
      masterKeyId: r.master_key_id,
      masterKeyCreatedAt: r.master_key_created_at,
      lastRotationAt: r.last_rotation_at,
      lastBackupAt: r.last_backup_at,
      recovery: {
        status: r.recovery_status,
        id: r.recovery_id,
        createdAt: r.recovery_created_at,
        confirmedAt: r.recovery_confirmed_at,
        fileMatches: Boolean(env && env.masterKeyId === expected && env.recoveryId === r.recovery_id),
      },
      canUnlockWithRecoveryKey: !this.current && Boolean(env && env.masterKeyId === r.master_key_id),
    };
  }

  /** Genera (o sostituisce) la recovery key. Il testo restituito non viene salvato da nessuna parte. */
  createRecoveryKey(): { recoveryKey: string; recoveryId: string } {
    const k = this.requireReady();
    const { key, text } = generateRecoveryKey();
    const at = this.iso();
    const env = wrapMasterKey(k.mk, key, at);
    key.fill(0);
    writeFileAtomic(this.recoveryFile, JSON.stringify(env, null, 2) + '\n');
    this.db.run("UPDATE key_state SET recovery_id = ?, recovery_status = 'pending', recovery_created_at = ?, recovery_confirmed_at = NULL WHERE id = 1", [env.recoveryId, at]);
    return { recoveryKey: text, recoveryId: env.recoveryId };
  }

  /** L'utente reinserisce la recovery key per dimostrare di averla salvata. */
  confirmRecoveryKey(text: string): void {
    const env = this.readEnvelope();
    const r = this.row();
    if (!env || env.recoveryId !== r.recovery_id) throw new RecoveryKeyError('unavailable', 'Nessuna recovery key da confermare: generane una');
    const mk = unwrapMasterKey(env, text);
    mk.fill(0);
    this.db.run("UPDATE key_state SET recovery_status = 'confirmed', recovery_confirmed_at = ? WHERE id = 1", [this.iso()]);
  }

  /** Sblocco dopo la perdita di master.key, usando la busta di recupero ancora presente. */
  unlock(text: string): void {
    if (this.current) throw new KeyStateError('Le chiavi sono già disponibili');
    const env = this.readEnvelope();
    const r = this.row();
    if (!env) throw new RecoveryKeyError('unavailable', 'Il file di recupero (keys/recovery.json) non c’è: ripristina un backup');
    if (env.masterKeyId !== r.master_key_id) throw new RecoveryKeyError('unavailable', 'Il file di recupero appartiene a un’altra chiave: ripristina un backup');
    const mk = unwrapMasterKey(env, text);
    if (this.lock === 'mismatch' && existsSync(this.masterFile)) renameSync(this.masterFile, `${this.masterFile}.mismatch-${this.now()}`);
    this.writeMaster(this.masterFile, mk, r.master_key_created_at ?? this.iso());
    this.current = this.load(mk);
    this.lock = null;
    this.log.warn('Chiavi sbloccate con la recovery key');
  }

  /**
   * Rotazione della master key: nuova chiave, tutti i segreti cifrati di nuovo in una sola
   * transazione. Con la recovery key attuale la si mantiene (busta rifatta per la nuova
   * chiave); senza, ne viene generata una nuova da mostrare all'utente.
   */
  rotateMasterKey(currentRecoveryKey?: string): { masterKeyId: string; recoveryKey: string | null; recoveryId: string; reencrypted: number } {
    const old = this.requireReady();
    let rk: Buffer;
    let newText: string | null = null;
    if (currentRecoveryKey) {
      const env = this.readEnvelope();
      if (!env || env.recoveryId !== this.row().recovery_id) throw new RecoveryKeyError('unavailable', 'Nessuna recovery key attiva da mantenere');
      unwrapMasterKey(env, currentRecoveryKey).fill(0);
      rk = parseRecoveryKey(currentRecoveryKey);
    } else {
      const g = generateRecoveryKey();
      rk = g.key;
      newText = g.text;
    }
    const at = this.iso();
    const next = this.load(randomBytes(32));
    const env = wrapMasterKey(next.mk, rk, at);
    rk.fill(0);

    this.writeMaster(`${this.masterFile}.next`, next.mk, at);
    writeFileAtomic(`${this.recoveryFile}.next`, JSON.stringify(env, null, 2) + '\n');

    let reencrypted = 0;
    this.db.transaction(() => {
      for (const f of this.fields) {
        const rows = this.db.all<{ id: string; v: string }>(`SELECT ${f.idColumn} AS id, ${f.column} AS v FROM ${f.table} WHERE ${f.column} <> ''`);
        for (const r of rows) {
          const plain = this.decrypt(r.v, f.aad(r.id));
          this.db.run(`UPDATE ${f.table} SET ${f.column} = ? WHERE ${f.idColumn} = ?`, [encryptWith(next.secretsKey, next.id, plain, f.aad(r.id)), r.id]);
          reencrypted++;
        }
      }
      this.db.run(
        newText
          ? "UPDATE key_state SET master_key_id = ?, master_key_created_at = ?, last_rotation_at = ?, recovery_id = ?, recovery_status = 'pending', recovery_created_at = ?, recovery_confirmed_at = NULL WHERE id = 1"
          : 'UPDATE key_state SET master_key_id = ?, master_key_created_at = ?, last_rotation_at = ?, recovery_id = ? WHERE id = 1',
        newText ? [next.id, at, at, env.recoveryId, at] : [next.id, at, at, env.recoveryId],
      );
    });
    renameSync(`${this.recoveryFile}.next`, this.recoveryFile);
    renameSync(`${this.masterFile}.next`, this.masterFile);
    fsyncDir(this.dir);
    old.mk.fill(0);
    old.secretsKey.fill(0);
    this.current = next;
    return { masterKeyId: next.id, recoveryKey: newText, recoveryId: env.recoveryId, reencrypted };
  }

  /**
   * Ultima risorsa quando la master key è persa e non c'è recovery key né backup: i segreti
   * cifrati vengono scartati (i moduli revocano ciò che ne dipende) e si riparte con una
   * chiave nuova. Il resto dei dati (eventi, overlay, account) resta intatto.
   */
  resetSecrets(): { discarded: number } {
    let discarded = 0;
    const mk = randomBytes(32);
    const at = this.iso();
    const loaded = this.load(mk);
    this.db.transaction(() => {
      for (const f of this.fields) {
        discarded += this.db.run(`UPDATE ${f.table} SET ${f.column} = '' WHERE ${f.column} <> ''`).changes;
        f.onReset?.();
      }
      this.db.run(
        "UPDATE key_state SET master_key_id = ?, master_key_created_at = ?, last_rotation_at = ?, recovery_id = NULL, recovery_status = 'none', recovery_created_at = NULL, recovery_confirmed_at = NULL WHERE id = 1",
        [loaded.id, at, at],
      );
    });
    if (existsSync(this.masterFile)) renameSync(this.masterFile, `${this.masterFile}.discarded-${this.now()}`);
    rmSync(this.recoveryFile, { force: true });
    this.writeMaster(this.masterFile, mk, at);
    this.current = loaded;
    this.lock = null;
    return { discarded };
  }

  // --- Supporto ai backup (core/backup.ts) ---

  /** Chiave del contenuto di un backup, derivata dalla master key attuale con un sale casuale. */
  backupKey(salt: Buffer): { key: Buffer; masterKeyId: string } {
    const k = this.requireReady();
    return { key: hkdf(k.mk, salt, 'streamforge/backup/v1'), masterKeyId: k.id };
  }

  recordBackup(): void {
    this.db.run('UPDATE key_state SET last_backup_at = ? WHERE id = 1', [this.iso()]);
  }

  /** La busta di recupero attuale, se valida per la chiave in uso: viene copiata nel backup. */
  currentEnvelope(): RecoveryEnvelope | null {
    const env = this.readEnvelope();
    return env && this.current && env.masterKeyId === this.current.id && env.recoveryId === this.row().recovery_id ? env : null;
  }
}

export const backupKeyFromMaster = (mk: Buffer, salt: Buffer) => hkdf(mk, salt, 'streamforge/backup/v1');

/** Scrive keys/master.key (usato solo dal ripristino di un backup, prima dell'apertura). */
export function writeMasterKeyFile(dataDir: string, mk: Buffer, createdAt: string): void {
  const file: MasterKeyFile = { v: 1, id: masterKeyId(mk), key: b64(mk), createdAt };
  writeFileAtomic(join(dataDir, 'keys', 'master.key'), JSON.stringify(file) + '\n');
}
