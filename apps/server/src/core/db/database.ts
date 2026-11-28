import { DatabaseSync, backup, type SQLInputValue } from 'node:sqlite';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type Row = Record<string, SQLInputValue>;
export type Params = Record<string, SQLInputValue> | SQLInputValue[];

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
  private depth = 0;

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

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, params: Params = {}): { changes: number; lastInsertRowid: number } {
    const r = Array.isArray(params) ? this.stmt(sql).run(...params) : this.stmt(sql).run(params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T = Row>(sql: string, params: Params = {}): T | undefined {
    const r = Array.isArray(params) ? this.stmt(sql).get(...params) : this.stmt(sql).get(params);
    return r as T | undefined;
  }

  all<T = Row>(sql: string, params: Params = {}): T[] {
    const r = Array.isArray(params) ? this.stmt(sql).all(...params) : this.stmt(sql).all(params);
    return r as T[];
  }

  /** Transazione annidabile (savepoint). Il callback deve essere sincrono. */
  transaction<T>(fn: () => T): T {
    const name = `sp${this.depth}`;
    if (this.depth === 0) this.db.exec('BEGIN IMMEDIATE');
    else this.db.exec(`SAVEPOINT ${name}`);
    this.depth++;
    try {
      const out = fn();
      this.depth--;
      if (this.depth === 0) this.db.exec('COMMIT');
      else this.db.exec(`RELEASE ${name}`);
      return out;
    } catch (e) {
      this.depth--;
      if (this.depth === 0) this.db.exec('ROLLBACK');
      else this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw e;
    }
  }

  /** Copia coerente a caldo del database (API di backup di SQLite). */
  async backupTo(path: string): Promise<void> {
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
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  close(): void {
    this.cache.clear();
    if (this.db.isOpen) this.db.close();
  }
}
