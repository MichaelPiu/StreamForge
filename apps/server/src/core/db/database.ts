import { DatabaseSync, backup, type SQLInputValue } from 'node:sqlite';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type Row = Record<string, SQLInputValue>;
export type Params = Record<string, SQLInputValue> | SQLInputValue[];

/**
 * La transazione corrente è stata annullata da SQLite (rollback implicito, es. SQLITE_FULL) o il suo
 * livello non è più recuperabile. Finché il contesto esterno non termina, il wrapper rifiuta ogni accesso:
 * le istruzioni successive andrebbero in autocommit e resterebbero persistenti. `cause` è l'errore originale.
 */
export class TransactionInvalidatedError extends Error {
  constructor(cause: Error) {
    super(`Transazione annullata: ${cause.message}`, { cause });
    this.name = 'TransactionInvalidatedError';
  }
}

/**
 * Il rollback esterno è fallito e SQLite ha ancora una transazione aperta: lo stato della connessione non è
 * affidabile. Ogni accesso è rifiutato (anche in lettura) finché il processo non viene riavviato; `close()`
 * resta possibile. `cause` è l'errore del rollback fallito, `original` quello che ha causato il recupero.
 */
export class ConnectionUnreliableError extends Error {
  readonly original: unknown;
  constructor(recovery: Error, original: unknown) {
    super(`Connessione al database inaffidabile (rollback fallito: ${recovery.message}). Riavvia StreamForge.`, { cause: recovery });
    this.name = 'ConnectionUnreliableError';
    this.original = original;
  }
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

/**
 * Involucro minimo e tipizzato attorno a node:sqlite (modulo integrato di Node:
 * nessuna dipendenza nativa da compilare per ARM64/AMD64, vedi DECISIONS ADR-004).
 *
 * Tutte le operazioni sono sincrone: all'interno dell'unico processo sono atomiche
 * rispetto all'event loop, e `transaction()` le rende atomiche anche su disco.
 */
export class Database {
  readonly file: string;
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  /** Livelli di transazione aperti dal wrapper (0 = autocommit). Mai negativo. */
  private depth = 0;
  /** Causa del rollback implicito / del livello irrecuperabile; vale fino alla fine del contesto esterno. */
  private invalid: Error | null = null;
  /** Rollback esterno fallito con transazione ancora aperta: connessione inaffidabile fino al riavvio. */
  private fatal: ConnectionUnreliableError | null = null;
  /** Ultimo errore di un rollback di recupero fallito (diagnostica; non sostituisce mai la causa). */
  private lastRecoveryError: Error | null = null;

  constructor(file: string) {
    this.file = file;
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    if (file !== ':memory:') {
      try {
        chmodSync(file, 0o600);
      } catch {
        /* filesystem senza permessi POSIX */
      }
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;
    `);
  }

  private stmt(sql: string) {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  /** Stato diagnostico del wrapper (nessun accesso alla connessione). */
  get health(): { state: 'ok' | 'invalid' | 'fatal'; depth: number; recoveryError: Error | null } {
    return { state: this.fatal ? 'fatal' : this.invalid ? 'invalid' : 'ok', depth: this.depth, recoveryError: this.lastRecoveryError };
  }

  /**
   * Verifica preventiva, prima di ogni istruzione applicativa: la connessione deve essere affidabile e, se il
   * wrapper si crede in una transazione, SQLite deve esserlo davvero. Altrimenti la scrittura andrebbe in autocommit.
   */
  private guard(): void {
    if (this.fatal) throw this.fatal;
    if (this.depth > 0) {
      if (!this.invalid && !this.db.isTransaction) this.invalid = new Error('SQLite ha annullato la transazione (rollback implicito)');
      if (this.invalid) throw new TransactionInvalidatedError(this.invalid);
    }
  }

  /** Dopo un'istruzione fallita: se SQLite ha annullato la transazione, invalida il contesto (la causa resta quella). */
  private noteFailure(e: unknown): void {
    if (this.depth > 0 && !this.invalid && !this.db.isTransaction) this.invalid = asError(e);
  }

  exec(sql: string): void {
    this.guard();
    try {
      this.db.exec(sql);
    } catch (e) {
      this.noteFailure(e);
      throw e;
    }
  }

  run(sql: string, params: Params = {}): { changes: number; lastInsertRowid: number } {
    this.guard();
    try {
      const r = Array.isArray(params) ? this.stmt(sql).run(...params) : this.stmt(sql).run(params);
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    } catch (e) {
      this.noteFailure(e);
      throw e;
    }
  }

  get<T = Row>(sql: string, params: Params = {}): T | undefined {
    this.guard();
    try {
      const r = Array.isArray(params) ? this.stmt(sql).get(...params) : this.stmt(sql).get(params);
      return r as T | undefined;
    } catch (e) {
      this.noteFailure(e);
      throw e;
    }
  }

  all<T = Row>(sql: string, params: Params = {}): T[] {
    this.guard();
    try {
      const r = Array.isArray(params) ? this.stmt(sql).all(...params) : this.stmt(sql).all(params);
      return r as T[];
    } catch (e) {
      this.noteFailure(e);
      throw e;
    }
  }

  /**
   * Transazione annidabile (savepoint). Il callback deve essere sincrono.
   * Ogni livello si chiude una sola volta (`depth` non scende mai sotto zero) e l'errore originale non viene mai
   * sostituito da quello del recupero. Un errore SQL che lascia SQLite in transazione (UNIQUE, CHECK…) annulla solo
   * il livello corrente; un rollback implicito invalida il contesto esterno fino alla sua conclusione.
   */
  transaction<T>(fn: () => T): T {
    this.guard();
    const outer = this.depth === 0;
    const name = `sp${this.depth}`;
    this.db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`); // se fallisce, nessuno stato è cambiato
    this.depth++;
    let out: T;
    try {
      out = fn();
    } catch (e) {
      this.abort(name, outer, e);
      throw e;
    }
    if (this.invalid || !this.db.isTransaction) {
      // Il callback ha intercettato l'errore e ritorna normalmente: la transazione non può risultare riuscita.
      const err = new TransactionInvalidatedError(this.invalid ?? new Error('SQLite ha annullato la transazione (rollback implicito)'));
      this.abort(name, outer, err);
      throw err;
    }
    try {
      this.db.exec(outer ? 'COMMIT' : `RELEASE ${name}`);
    } catch (e) {
      this.abort(name, outer, e);
      throw e;
    }
    this.depth--;
    return out;
  }

  /**
   * Chiude il livello corrente senza riuscita. Decrementa `depth` esattamente una volta. Prima del recupero
   * verifica lo stato reale di SQLite: nessun rollback inutile se la transazione è già stata annullata.
   */
  private abort(name: string, outer: boolean, cause: unknown): void {
    try {
      if (this.db.isTransaction) this.db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      else if (!outer && !this.invalid) this.invalid = asError(cause);
    } catch (rb) {
      const recovery = asError(rb);
      this.lastRecoveryError = recovery;
      if (outer) {
        if (this.db.isTransaction) this.fatal = new ConnectionUnreliableError(recovery, cause);
      } else if (!this.invalid) this.invalid = recovery; // il livello locale non è annullabile: l'esterno dovrà essere annullato
    } finally {
      this.depth--;
      if (outer) this.invalid = null;
    }
  }

  /** Copia coerente a caldo del database (API di backup di SQLite). */
  async backupTo(path: string): Promise<void> {
    if (this.fatal) throw this.fatal;
    mkdirSync(dirname(path), { recursive: true });
    await backup(this.db, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      /* */
    }
  }

  sizes(): { sizeMb: number; walMb: number } {
    const mb = (p: string) => {
      try {
        return Math.round((statSync(p).size / 1048576) * 100) / 100;
      } catch {
        return 0;
      }
    };
    return { sizeMb: mb(this.file), walMb: mb(`${this.file}-wal`) };
  }

  checkpoint(): void {
    this.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  /** Sempre consentita, anche dopo lo stato fatal: SQLite annulla l'eventuale transazione aperta. */
  close(): void {
    this.cache.clear();
    this.depth = 0;
    this.invalid = null;
    if (this.db.isOpen) this.db.close();
  }
}
