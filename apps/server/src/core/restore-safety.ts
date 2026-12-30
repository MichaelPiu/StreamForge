import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { AuditLog } from './audit.ts';
import type { Database } from './db/database.ts';
import type { Migration } from './db/migrate.ts';
import type { Logger } from './logger.ts';

/**
 * Finalizzazione durevole di un ripristino (D-93, Step 4.6.2c.3).
 *
 * Dopo un ripristino alcune protezioni vanno applicate prima che parta qualunque modulo. Finché non sono confermate su disco esiste
 * sempre almeno un marker nella cartella `restore/`: `pending.json` (ripristino da applicare), poi `finalize.json` (applicato, da
 * finalizzare). Un marker illeggibile, sconosciuto o che non corrisponde al database blocca l'avvio: non si indovina.
 *
 * Il protocollo dice che cosa ha scritto la transazione, non che cosa controlla il codice in esecuzione:
 * 1 = revoca di sessioni e dispositivi Bridge, con audit; 2 = protocollo 1, più collegamenti Channel Points spenti e sospesi e riscatti
 * aperti sospesi; 3 = protocollo 2, più esecuzioni e consegne ad Automation pertinenti fermate e sospese; 4 = protocollo 3, più le derivate
 * delle esecuzioni sospese, anche concluse (G12), e il contrassegno di ciò che riparte con limiti (F4): esecuzioni pertinenti in coda, timer a
 * scatto singolo accesi, scatti già in attesa; 5 = protocollo 4, più la revoca di tutte le chiavi API esterne e di tutti i webhook
 * in entrata ripristinati: ciò che era stato revocato dopo il backup tornerebbe valido, quindi si rigenera tutto. Chi in futuro aggiungerà protezioni dovrà usare un numero maggiore; le righe già scritte non
 * si convertono.
 */
export const RESTORE_PROTOCOL = 5;

export const RESTORE_SAFETY_MIGRATIONS: Migration[] = [
  {
    id: 'core/0011_restore_safety',
    sql: `
      -- Una riga per ripristino finalizzato, scritta nella stessa transazione delle protezioni applicate.
      -- protocol dice QUALI protezioni: 1 = sole revoche di sessioni e Bridge. Non attesta altro.
      CREATE TABLE restore_finalizations (
        restore_id             TEXT PRIMARY KEY,
        protocol               INTEGER NOT NULL CHECK (protocol >= 1),
        binding                TEXT NOT NULL,
        backup_created_at      TEXT NOT NULL,
        finalized_at           TEXT NOT NULL,
        sessions_revoked       INTEGER NOT NULL CHECK (sessions_revoked >= 0),
        bridge_devices_revoked INTEGER NOT NULL CHECK (bridge_devices_revoked >= 0)
      );
      -- Sospensioni dopo un ripristino. Predisposta: nessun codice la usa ancora. Rilasciata = released_at valorizzato.
      -- previous: solo i valori necessari a ricostruire lo stato precedente. Mai segreti né argomenti di automazioni.
      CREATE TABLE restore_holds (
        id          TEXT PRIMARY KEY,
        restore_id  TEXT NOT NULL REFERENCES restore_finalizations(restore_id),
        kind        TEXT NOT NULL CHECK (kind IN ('link','redemption','run','delivery')),
        ref         TEXT NOT NULL CHECK (length(ref) BETWEEN 1 AND 300),
        reason      TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 60),
        previous    TEXT CHECK (previous IS NULL OR (json_valid(previous) AND length(previous) <= 1000)),
        held_at     TEXT NOT NULL,
        released_at TEXT,
        released_by TEXT,
        UNIQUE (restore_id, kind, ref),
        CHECK ((released_at IS NULL) = (released_by IS NULL))
      );
      CREATE INDEX restore_holds_active ON restore_holds(kind, ref) WHERE released_at IS NULL;
    `,
  },
];

export type RestoreSafetyCode = 'pending_invalid' | 'marker_invalid' | 'marker_version' | 'protocol_mismatch' | 'marker_mismatch' | 'not_associated' | 'sync_failed' | 'not_confirmed' | 'holds_unavailable';

/** Avvio bloccato. Il messaggio non riporta mai il contenuto dei marker: `pending.json` può contenere una master key. */
export class RestoreSafetyError extends Error {
  readonly code: RestoreSafetyCode;
  constructor(code: RestoreSafetyCode, message: string) {
    super(`${message}. Avvio bloccato per sicurezza: i file nella cartella "restore" sono stati conservati, non eliminarli (docs/CHANNEL_POINTS_INTEGRATION.md)`);
    this.name = 'RestoreSafetyError';
    this.code = code;
  }
}

/** Identità di UNA operazione di ripristino. `binding` lega tutti gli altri campi al contenuto del database ripristinato. */
export interface RestoreIdentity {
  restoreId: string;
  stagedAt: string;
  backupCreatedAt: string;
  preRestoreDir: string;
  /** Migrazioni presenti nel backup: quelle applicate dopo il ripristino non cambiano l'impronta. */
  migrations: number;
  binding: string;
}
const IDENTITY = ['restoreId', 'stagedAt', 'backupCreatedAt', 'preRestoreDir', 'migrations', 'binding'] as const;
const FINALIZE_VERSION = 1;
const finalizeFile = (dataDir: string) => join(dataDir, 'restore', 'finalize.json');

type Operation = Pick<RestoreIdentity, 'stagedAt' | 'backupCreatedAt' | 'preRestoreDir'>;
interface Query {
  all(sql: string): unknown[];
}

export function isIdentity(v: object): v is RestoreIdentity {
  const x = v as Record<string, unknown>;
  return (
    typeof x.restoreId === 'string' &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x.restoreId) &&
    typeof x.stagedAt === 'string' &&
    !Number.isNaN(Date.parse(x.stagedAt)) &&
    typeof x.backupCreatedAt === 'string' &&
    typeof x.preRestoreDir === 'string' &&
    /^backups[\\/]pre-restore-[\w-]+$/.test(x.preRestoreDir) &&
    Number.isInteger(x.migrations) &&
    (x.migrations as number) > 0 &&
    typeof x.binding === 'string' &&
    /^[0-9a-f]{64}$/.test(x.binding)
  );
}

export const sameRestore = (a: RestoreIdentity, b: RestoreIdentity) => IDENTITY.every((k) => a[k] === b[k]);

/**
 * Impronta di ciò che, nel database ripristinato, non cambia fino alla finalizzazione: migrazioni del backup con la loro data, id della
 * master key, registro di audit. Se il database è stato sostituito, o non è quello del marker, l'impronta non torna.
 */
function bind(q: Query, id: Omit<RestoreIdentity, 'migrations' | 'binding'>, migrations: number | null): { migrations: number; binding: string; masterKeyId: unknown } {
  const applied = q.all(`SELECT id, checksum, applied_at FROM schema_migrations ORDER BY rowid LIMIT ${migrations ?? -1}`);
  const [key] = q.all('SELECT master_key_id AS id FROM key_state WHERE id = 1') as { id: unknown }[];
  const audit = q.all('SELECT COUNT(*) AS n, MAX(id) AS last FROM audit_log');
  const facts = [id.restoreId, id.stagedAt, id.backupCreatedAt, id.preRestoreDir, applied, key, audit];
  return { migrations: applied.length, binding: createHash('sha256').update(JSON.stringify(facts)).digest('hex'), masterKeyId: key?.id };
}

/** Legge un database non in uso senza creare file accanto (`immutable`). */
function inspect<T>(file: string, fn: (q: Query) => T): T {
  const url = pathToFileURL(file);
  url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    return fn({ all: (sql) => db.prepare(sql).all() });
  } finally {
    db.close();
  }
}

/** Nuova identità per il database di un ripristino. L'id è casuale: due ripristini dello stesso backup sono operazioni diverse. */
export function identifyRestore(dbFile: string, op: Operation, masterKeyId: string): RestoreIdentity {
  const id = { restoreId: randomUUID(), stagedAt: op.stagedAt, backupCreatedAt: op.backupCreatedAt, preRestoreDir: op.preRestoreDir };
  let b: ReturnType<typeof bind>;
  try {
    b = inspect(dbFile, (q) => bind(q, id, null));
  } catch {
    throw new RestoreSafetyError('not_associated', 'Il database del ripristino non è leggibile');
  }
  if (b.masterKeyId !== masterKeyId) throw new RestoreSafetyError('not_associated', 'Il database presente non è quello del ripristino preparato');
  return { ...id, migrations: b.migrations, binding: b.binding };
}

function verify(id: RestoreIdentity, compute: () => { binding: string }): void {
  let ok = false;
  try {
    ok = compute().binding === id.binding;
  } catch {
    /* tabelle mancanti o file illeggibile: associazione non verificabile */
  }
  if (!ok) throw new RestoreSafetyError('not_associated', 'Il database presente non corrisponde al ripristino indicato dal marker');
}

export function verifyRestoreFile(dbFile: string, id: RestoreIdentity): void {
  verify(id, () => inspect(dbFile, (q) => bind(q, id, id.migrations)));
}

/** Contenuto JSON di un marker; `undefined` solo se il file non esiste. Ogni altro problema è un errore, senza citare il contenuto. */
export function readMarker(file: string, code: RestoreSafetyCode): Record<string, unknown> | undefined {
  const name = basename(file);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    const err = (e as NodeJS.ErrnoException).code;
    if (err === 'ENOENT') return undefined;
    throw new RestoreSafetyError(code, `Il file restore/${name} non è leggibile (${err ?? 'errore sconosciuto'})`);
  }
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    /* vuoto o danneggiato: l'errore di JSON.parse citerebbe il contenuto */
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new RestoreSafetyError(code, `Il file restore/${name} è ${raw.trim() ? 'danneggiato' : 'vuoto'}`);
  return v as Record<string, unknown>;
}

export function readFinalizeMarker(dataDir: string): RestoreIdentity | null {
  const m = readMarker(finalizeFile(dataDir), 'marker_invalid');
  if (!m) return null;
  if (m.v !== FINALIZE_VERSION) throw new RestoreSafetyError('marker_version', 'Il file restore/finalize.json ha una versione sconosciuta');
  const { v: _v, ...rest } = m;
  if (Object.keys(rest).length !== IDENTITY.length || !isIdentity(rest)) throw new RestoreSafetyError('marker_invalid', 'Il file restore/finalize.json non è valido');
  return rest;
}

const UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', ...(process.platform === 'win32' ? ['EPERM', 'EISDIR', 'EACCES'] : [])]);

/**
 * Sincronizza una cartella. A differenza di `fsyncDir` distingue i due casi: se il filesystem non prevede l'operazione lo segnala e
 * prosegue (`false`); un errore vero (I/O, spazio, permessi) blocca, perché non si può più dire che cosa sia su disco.
 */
export function syncDir(dir: string, log: Logger | null): boolean {
  let opened = process.platform === 'win32'; // lì è già l'apertura di una cartella a non essere prevista
  try {
    const fd = openSync(dir, 'r');
    opened = true;
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    if (!opened || !UNSUPPORTED.has(code)) throw new RestoreSafetyError('sync_failed', `Sincronizzazione su disco non riuscita (${code || 'errore sconosciuto'})`);
    log?.warn({ code }, 'Questo filesystem non permette di sincronizzare le cartelle: dopo una mancanza di corrente il ripristino può non essere protetto');
    return false;
  }
}

/**
 * Scrive un file del ripristino e ne attende la persistenza: temporaneo, fsync, rename, fsync della cartella. Sostituisce
 * `writeFileAtomic` in questo percorso, perché quella ignora gli errori sulla cartella: un errore può presentarsi una volta sola, e una
 * seconda sincronizzazione riuscita lo nasconderebbe.
 */
export function writeDurably(file: string, data: string | Buffer, log: Logger | null): void {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    rmSync(tmp, { force: true });
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true }); // può contenere chiavi
    } catch {
      /* lo toglie la pulizia dopo la finalizzazione */
    }
    throw new RestoreSafetyError('sync_failed', `Scrittura di ${basename(file)} non riuscita (${(e as NodeJS.ErrnoException).code ?? 'errore sconosciuto'})`);
  }
  syncDir(dirname(file), log);
}

/** Il numero nel nome è il PID di chi scriveva. Il nostro va bene: questo processo non sta scrivendo. Nel dubbio il file è di un altro. */
function inUse(pid: string | undefined): boolean {
  if (pid === undefined || Number(pid) === process.pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Toglie da UNA cartella i temporanei riconosciuti dal nome, senza leggerli: solo file normali, mai collegamenti simbolici.
 * Non lancia. Restituisce false se ne resta uno da togliere o se l'eliminazione non è confermata su disco: chi chiama deve poter riprovare.
 * `confirm`: sincronizza la cartella anche se non c'è nulla da togliere. Un avvio precedente può aver eliminato un file senza riuscire a
 * sincronizzare, e la sua assenza non dice se l'eliminazione sia su disco.
 */
function removeTemporaries(dir: string, pattern: RegExp, log: Logger, confirm = false): boolean {
  const warn = (file: string, why: string) => log.warn({ file, why }, 'File temporaneo di un ripristino non eliminato: può contenere chiavi o dati');
  let done = true;
  let removed = false;
  try {
    const found = readdirSync(dir).filter((f) => pattern.test(f));
    const linked = found.length > 0 && lstatSync(dir).isSymbolicLink();
    for (const f of found) {
      const path = join(dir, f);
      try {
        if (linked || !lstatSync(path).isFile()) {
          warn(f, 'collegamento o tipo di file non previsto: non riconosciuto come nostro');
        } else if (inUse(pattern.exec(f)?.[1])) {
          warn(f, 'il processo indicato nel nome è attivo');
          done = false;
        } else {
          rmSync(path);
          removed = true;
        }
      } catch (e) {
        warn(f, (e as NodeJS.ErrnoException).code ?? 'errore sconosciuto');
        done = false;
      }
    }
    if (removed || confirm) syncDir(dir, log);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
    if (e instanceof RestoreSafetyError) {
      log.warn({ dir: basename(dir) }, 'Eliminazione dei file temporanei di un ripristino non confermata su disco: sincronizzazione della cartella non riuscita');
      return false;
    }
    warn(basename(dir), (e as NodeJS.ErrnoException).code ?? 'errore sconosciuto');
    return false;
  }
  return done;
}

/** Nomi creati da writeDurably, writeFileAtomic e dalla verifica del database preparato. Nessun altro file va toccato. */
const RESTORE_TEMPORARY = /^(?:(?:pending\.json|finalize\.json|pending\.db\.tmp)\.tmp-(\d{1,9})|pending\.db\.tmp(?:-wal|-shm)?)$/;
const KEYS_TEMPORARY = /^(?:master\.key|recovery\.json)\.tmp-(\d{1,9})$/;
const MARKER_TEMPORARY = /^(?:pending|finalize)\.json\.tmp-(\d{1,9})$/;

/** Prima della finalizzazione: solo i temporanei dei marker (quello di `pending.json` può avere la master key). Il resto si toglie alla fine. */
export function clearMarkerTemporaries(dataDir: string, log: Logger): void {
  removeTemporaries(join(dataDir, 'restore'), MARKER_TEMPORARY, log);
}

/** Va chiamata PRIMA di togliere `pending.json`. */
export function writeFinalizeMarker(dataDir: string, id: RestoreIdentity, log: Logger): void {
  const cur = readFinalizeMarker(dataDir);
  if (cur && !sameRestore(cur, id)) throw new RestoreSafetyError('marker_mismatch', 'I due marker di ripristino appartengono a operazioni diverse');
  const marker: Record<string, unknown> = { v: FINALIZE_VERSION };
  for (const k of IDENTITY) marker[k] = id[k]; // solo questi campi: `pending.json` ha anche la master key
  clearMarkerTemporaries(dataDir, log);
  writeDurably(finalizeFile(dataDir), JSON.stringify(marker) + '\n', log);
}

/** Il marker da finalizzare, o null nell'avvio normale. Va chiamata prima di aprire il database: aprirlo lo creerebbe. */
export function restoreToFinalize(dataDir: string): RestoreIdentity | null {
  const m = readFinalizeMarker(dataDir);
  if (m && !existsSync(join(dataDir, 'streamforge.db'))) throw new RestoreSafetyError('not_associated', 'Il database del ripristino non è presente');
  return m;
}

/**
 * true se QUESTO ripristino è già registrato con il protocollo di questa versione. Stesso id con dati diversi: marker alterato. Un altro
 * protocollo attesta protezioni diverse dalle nostre: non si converte e non si ripete, ci si ferma.
 */
function isFinalized(db: Database, m: RestoreIdentity): boolean {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'restore_finalizations'")) return false;
  const row = db.get<{ binding: string; at: string; protocol: unknown }>('SELECT binding, backup_created_at AS at, protocol FROM restore_finalizations WHERE restore_id = ?', [m.restoreId]);
  if (row && (row.binding !== m.binding || row.at !== m.backupCreatedAt)) throw new RestoreSafetyError('marker_mismatch', 'Il marker non corrisponde alla finalizzazione registrata nel database');
  if (row && row.protocol !== RESTORE_PROTOCOL) throw new RestoreSafetyError('protocol_mismatch', 'La finalizzazione registrata nel database usa un protocollo diverso da quello di questa versione');
  return row !== undefined;
}

/** Prima delle migrazioni: il database aperto è quello del marker (o lo ha già finalizzato, e da allora può essere cambiato). */
export function verifyRestoredDatabase(db: Database, m: RestoreIdentity): void {
  if (!isFinalized(db, m)) verify(m, () => bind(db, m, m.migrations));
}

const FULL = 2;

/** Esegue la scrittura attendendo il disco (`synchronous = FULL`), poi rimette il livello di prima. */
function durably(db: Database, log: Logger, write: () => void): void {
  const level = () => db.get<{ synchronous: number }>('PRAGMA synchronous')!.synchronous;
  const before = level();
  // Non lancia mai: l'esito della scrittura è già deciso e non dipende da questo. Se non riesce si resta a FULL: più lento, non meno sicuro.
  const restore = (committed: boolean) => {
    if (before >= FULL) return;
    try {
      db.exec(`PRAGMA synchronous = ${before}`);
    } catch (err) {
      log.warn({ err, committed }, 'Livello di sincronizzazione di SQLite non ripristinato: resta FULL fino al riavvio');
    }
  };
  try {
    if (before < FULL) db.exec('PRAGMA synchronous = FULL');
    if (level() < FULL) throw new RestoreSafetyError('sync_failed', 'SQLite non ha accettato la scrittura durevole');
    write();
  } catch (e) {
    restore(false);
    throw e;
  }
  restore(true);
}

/**
 * Applica le protezioni del protocollo corrente in una sola transazione, poi toglie il marker. Va chiamata dopo migrazioni e
 * `keys.open()`, prima di `host.init()`. Se lancia, il server non deve partire: il marker resta e il prossimo avvio ripete tutto.
 * `hold` applica le altre protezioni (sospensioni in `restore_holds`, revoca di chiavi API e webhook) e restituisce solo conteggi, mai
 * identità né segreti: quali tabelle guardi lo sa chi la fornisce.
 */
export function finalizeRestore(
  db: Database,
  dataDir: string,
  m: RestoreIdentity,
  deps: { log: Logger; audit: AuditLog; revokeSessions: () => number; revokeBridgeDevices: () => number; hold: (restoreId: string, at: string) => object },
): void {
  const { log } = deps;
  if (isFinalized(db, m)) log.info({ restoreId: m.restoreId }, 'Ripristino già finalizzato: resta solo da togliere il marker');
  else {
    let held: object = {};
    durably(db, log, () =>
      db.transaction(() => {
        const sessionsRevoked = deps.revokeSessions();
        const bridgeDevicesRevoked = deps.revokeBridgeDevices();
        const at = new Date().toISOString();
        // Prima delle sospensioni, che vi fanno riferimento; l'audit per ultimo, con i conteggi. Fino al commit nulla di tutto questo esiste.
        db.run('INSERT INTO restore_finalizations (restore_id, protocol, binding, backup_created_at, finalized_at, sessions_revoked, bridge_devices_revoked) VALUES (?, ?, ?, ?, ?, ?, ?)', [
          m.restoreId,
          RESTORE_PROTOCOL,
          m.binding,
          m.backupCreatedAt,
          at,
          sessionsRevoked,
          bridgeDevicesRevoked,
        ]);
        held = deps.hold(m.restoreId, at);
        deps.audit.record({
          actorType: 'system',
          action: 'backup.restored',
          details: { restoreId: m.restoreId, protocol: RESTORE_PROTOCOL, backupCreatedAt: m.backupCreatedAt, preRestoreDir: m.preRestoreDir, sessionsRevoked, bridgeDevicesRevoked, ...held },
        });
      }),
    );
    if (!isFinalized(db, m)) throw new RestoreSafetyError('not_confirmed', 'La finalizzazione del ripristino non risulta registrata');
    log.warn({ restoreId: m.restoreId, protocol: RESTORE_PROTOCOL, ...held }, 'Ripristino finalizzato: sessioni, dispositivi Bridge, chiavi API esterne e webhook in entrata revocati, collegamenti, riscatti, esecuzioni e consegne Channel Points sospesi');
  }
  // Il marker si toglie per ultimo: finché resta un temporaneo o una cartella non è sincronizzata, o se ci si ferma a metà, il prossimo avvio
  // riprende da qui.
  const clean = [removeTemporaries(join(dataDir, 'restore'), RESTORE_TEMPORARY, log, true), removeTemporaries(join(dataDir, 'keys'), KEYS_TEMPORARY, log, true)];
  if (clean.includes(false)) {
    log.warn({ restoreId: m.restoreId }, 'Ripristino finalizzato, ma la pulizia dei file temporanei non è completa: il marker resta e si riprova al prossimo avvio');
    return;
  }
  // Le protezioni sono già su disco: se il marker non si toglie, il prossimo avvio lo riconosce e riprova senza ripetere nulla.
  try {
    rmSync(finalizeFile(dataDir));
    syncDir(join(dataDir, 'restore'), log);
  } catch (err) {
    log.warn({ err }, 'Ripristino finalizzato, ma il marker non è stato rimosso in modo certo: si riprova al prossimo avvio');
  }
}
