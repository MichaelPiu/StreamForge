import { join } from 'node:path';
import { constants, DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectionUnreliableError, Database, TransactionInvalidatedError } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { AUTOMATION_MIGRATIONS } from '../src/modules/automation/store.ts';
import { INVENTORY_MIGRATION, InventoryStore, InventoryStoreError, type InventoryChange } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { COMMUNITY_MIGRATIONS } from '../src/modules/community/store.ts';
import { cleanup, tempDir } from './helpers.ts';

// Step 4.5.2e — gestore transazionale del Core (CORE-TX-1 e CORE-TX-2).
// Tutti i test usano SQLite reale su file temporanei isolati (WAL), nessuna attesa temporale.
// Natura degli errori provocati:
//  - REALE: SQLITE_FULL ottenuto con PRAGMA max_page_count (nessun esaurimento del disco), violazioni UNIQUE/CHECK/FK differita;
//  - AUTORIZZATORE: DatabaseSync.setAuthorizer nega BEGIN/SAVEPOINT/COMMIT/RELEASE/ROLLBACK. È fault injection reale di SQLite,
//    ma NON è equivalente a un SQLITE_FULL o a un errore di I/O durante COMMIT;
//  - SIMULAZIONE: ROLLBACK eseguito direttamente sulla connessione privata (accesso di test, non API supportata).

const BIG = 'x'.repeat(400_000);
const SAVEPOINT = 32; // SQLITE_SAVEPOINT: azione dell'autorizzatore per SAVEPOINT / RELEASE / ROLLBACK TO (a1 = 'BEGIN' | 'RELEASE' | 'ROLLBACK')

interface Private {
  db: DatabaseSync;
  depth: number;
}
const priv = (db: Database) => db as unknown as Private;

const open: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) {
    // Mai su una connessione chiusa: prima di Node 26.7.0 (nodejs/node#64811) setAuthorizer() termina il processo invece di lanciare.
    if (priv(db).db.isOpen) priv(db).db.setAuthorizer(null);
    db.close();
  }
  for (const dir of dirs.splice(0)) cleanup(dir);
});

function fresh() {
  const dir = tempDir('sf-coretx-');
  dirs.push(dir);
  const file = join(dir, 'db.sqlite');
  const db = new Database(file);
  open.push(db);
  db.exec(`
    CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, n INTEGER CHECK (n IS NULL OR n >= 0));
    CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id));
  `);
  db.run("INSERT INTO t (id, v) VALUES (0, 'base')");
  return { db, file, dir };
}

/** Righe `t` lette da una connessione separata (quindi davvero persistenti), prima o dopo la riapertura. */
function persisted(file: string, table = 't'): number[] {
  const r = new DatabaseSync(file, { readOnly: true });
  try {
    return (r.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: number }[]).map((x) => x.id);
  } finally {
    r.close();
  }
}
const ids = (db: Database) => db.all<{ id: number }>('SELECT id FROM t ORDER BY id').map((r) => r.id);
const ins = (db: Database, id: number, v = 'x') => db.run('INSERT INTO t (id, v) VALUES (?, ?)', [id, v]);

/** Limita il file a pochi pagine oltre quelle in uso: una scrittura grande provoca SQLITE_FULL reale. */
function limitPages(db: Database) {
  const raw = priv(db).db;
  const n = (raw.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
  raw.exec(`PRAGMA max_page_count = ${n + 8}`);
}
const insertBig = (db: Database, id: number) => db.run('INSERT INTO t (id, v) VALUES (?, ?)', [id, BIG]);
const FULL = /database or disk is full/i;

function deny(db: Database, action: number, verb: string) {
  priv(db).db.setAuthorizer((a, a1) => (a === action && a1 === verb ? constants.SQLITE_DENY : constants.SQLITE_OK));
}
const allow = (db: Database) => priv(db).db.setAuthorizer(null);
const caught = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};
const state = (db: Database) => ({ sqliteTx: priv(db).db.isTransaction, depth: priv(db).depth });

/** Un'altra connessione riesce a scrivere solo se il lock di scrittura è stato rilasciato. */
function otherConnectionCanWrite(file: string): boolean {
  const r = new DatabaseSync(file);
  try {
    r.exec('PRAGMA busy_timeout = 100');
    r.exec("INSERT INTO t (id, v) VALUES (4242, 'altra')");
    r.exec('DELETE FROM t WHERE id = 4242');
    return true;
  } catch {
    return false;
  } finally {
    r.close();
  }
}

describe('A. semantica ordinaria delle transazioni', () => {
  it('T1: transazione autonoma riuscita; valore restituito; persistenza dopo la riapertura', () => {
    const { db, file } = fresh();
    const out = db.transaction(() => {
      ins(db, 1);
      return { ok: 42 };
    });
    expect(out).toEqual({ ok: 42 });
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    db.close();
    expect(persisted(file)).toEqual([0, 1]);
  });

  it('T2: rollback per eccezione del callback; l’errore è lo stesso oggetto', () => {
    const { db, file } = fresh();
    const boom = new Error('boom');
    expect(caught(() => db.transaction(() => (ins(db, 1), (() => { throw boom; })())))).toBe(boom);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]);
    expect(otherConnectionCanWrite(file)).toBe(true);
  });

  it('T3: transazioni annidate riuscite (tre livelli)', () => {
    const { db, file } = fresh();
    const out = db.transaction(() => {
      ins(db, 1);
      return db.transaction(() => {
        ins(db, 2);
        return db.transaction(() => (ins(db, 3), 'deep'));
      });
    });
    expect(out).toBe('deep');
    expect(state(db).depth).toBe(0);
    expect(persisted(file)).toEqual([0, 1, 2, 3]);
  });

  it('T4: errore annidato propagato: annulla tutto, stessa causa, depth a zero', () => {
    const { db, file } = fresh();
    const boom = new Error('interno');
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        db.transaction(() => {
          ins(db, 2);
          throw boom;
        });
      }),
    );
    expect(e).toBe(boom);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]);
  });

  it('T5: errore UNIQUE e CHECK recuperabili, intercettati dal chiamante: la transazione esterna non è invalidata', () => {
    const { db, file } = fresh();
    db.transaction(() => {
      ins(db, 1);
      expect(String(caught(() => ins(db, 1, 'dup')))).toMatch(/UNIQUE/);
      expect(priv(db).db.isTransaction).toBe(true);
      expect(String(caught(() => db.run('INSERT INTO t (id, n) VALUES (7, -1)')))).toMatch(/CHECK/);
      expect(db.health.state).toBe('ok');
      ins(db, 2);
    });
    expect(persisted(file)).toEqual([0, 1, 2]);
    expect(db.health.state).toBe('ok');
  });

  it('T6: rollback locale di un savepoint, poi altre scritture valide nell’esterna', () => {
    const { db, file } = fresh();
    db.transaction(() => {
      ins(db, 1);
      const e = caught(() =>
        db.transaction(() => {
          ins(db, 2);
          ins(db, 2, 'dup'); // UNIQUE: annulla il solo savepoint
        }),
      );
      expect(String(e)).toMatch(/UNIQUE/);
      expect(ids(db)).toEqual([0, 1]);
      db.transaction(() => ins(db, 3));
      ins(db, 4);
    });
    expect(persisted(file)).toEqual([0, 1, 3, 4]);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
  });
});

describe('B. CORE-TX-1: rollback implicito (SQLITE_FULL reale)', () => {
  it('T7+T8: SQLITE_FULL propagato: la causa originale non è mascherata e nulla è persistente', () => {
    const { db, file } = fresh();
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        limitPages(db);
        insertBig(db, 2);
      }),
    ) as Error;
    expect(e.message).toMatch(FULL);
    expect(e).not.toBeInstanceOf(TransactionInvalidatedError);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(db.health.state).toBe('ok');
    expect(db.health.recoveryError).toBeNull(); // nessun ROLLBACK inutile tentato su una transazione già annullata
    db.close();
    expect(persisted(file)).toEqual([0]);
  });

  it('T9+T11+T12+T13+T16: errore intercettato dal callback esterno: scritture, letture e nuove transazioni bloccate; nulla persiste', () => {
    const { db, file } = fresh();
    const seen: Record<string, unknown> = {};
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        limitPages(db);
        const first = caught(() => insertBig(db, 2));
        expect(String(first)).toMatch(FULL);
        expect(priv(db).db.isTransaction).toBe(false); // SQLite ha annullato da solo
        seen.write = caught(() => ins(db, 3));
        seen.run = caught(() => db.run('UPDATE t SET v = ?', ['y']));
        seen.exec = caught(() => db.exec("INSERT INTO t (id, v) VALUES (5, 'e')"));
        seen.get = caught(() => db.get('SELECT 1'));
        seen.all = caught(() => db.all('SELECT * FROM t'));
        seen.nested = caught(() => db.transaction(() => ins(db, 6)));
        seen.healthInside = db.health.state;
        expect(otherConnectionCanWrite(file)).toBe(true); // nessuna scrittura in autocommit ha preso un lock o dati
        expect(persistedRows(file)).toEqual([0]); // né la 3 né la 5 né la 6 sono visibili
      }),
    );
    for (const k of ['write', 'run', 'exec', 'get', 'all', 'nested']) {
      expect(seen[k], k).toBeInstanceOf(TransactionInvalidatedError);
      expect(((seen[k] as Error).cause as Error).message, k).toMatch(FULL);
    }
    expect(seen.healthInside).toBe('invalid');
    expect(e).toBeInstanceOf(TransactionInvalidatedError); // il callback è tornato normalmente, ma la tx non è riuscita
    expect(((e as Error).cause as Error).message).toMatch(FULL);
    db.close();
    expect(persisted(file)).toEqual([0]);
  });

  it('T10: errore dentro una transazione annidata, intercettato dall’esterna: causa originale e contesto invalidato', () => {
    const { db, file } = fresh();
    let inner: unknown;
    let after: unknown;
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        limitPages(db);
        inner = caught(() => db.transaction(() => (ins(db, 2), insertBig(db, 3))));
        after = caught(() => ins(db, 4));
      }),
    );
    expect(String(inner)).toMatch(FULL); // non «no such savepoint»
    expect(inner).not.toBeInstanceOf(TransactionInvalidatedError);
    expect(after).toBeInstanceOf(TransactionInvalidatedError);
    expect(e).toBeInstanceOf(TransactionInvalidatedError);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    db.close();
    expect(persisted(file)).toEqual([0]);
  });

  it('livello annidato che lancia dopo un rollback implicito non rilevato: l’esterna è invalidata con la causa dell’interno', () => {
    const { db, file } = fresh();
    const boom = new Error('interno dopo rollback implicito');
    let inner: unknown;
    let after: unknown;
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        inner = caught(() =>
          db.transaction(() => {
            priv(db).db.exec('ROLLBACK'); // simulazione: nessuna istruzione del wrapper fallisce, nessun rilevamento
            throw boom;
          }),
        );
        after = caught(() => ins(db, 2));
      }),
    );
    expect(inner).toBe(boom);
    expect(after).toBeInstanceOf(TransactionInvalidatedError);
    expect((after as Error).cause).toBe(boom);
    expect(e).toBeInstanceOf(TransactionInvalidatedError);
    expect(db.health.recoveryError).toBeNull();
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]);
  });

  it('T14: il callback intercetta l’errore e ritorna normalmente: la transazione fallisce comunque', () => {
    const { db, file } = fresh();
    let returned = false;
    const e = caught(() =>
      db.transaction(() => {
        limitPages(db);
        try {
          insertBig(db, 1);
        } catch {
          /* ignorato di proposito */
        }
        returned = true;
        return 'sembra riuscita';
      }),
    );
    expect(returned).toBe(true);
    expect(e).toBeInstanceOf(TransactionInvalidatedError);
    expect(persisted(file)).toEqual([0]);
  });

  it('T14b: nessun risultato apparentemente riuscito nemmeno per un livello annidato che ritorna normalmente', () => {
    const { db, file } = fresh();
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        limitPages(db);
        const r = caught(() =>
          db.transaction(() => {
            try {
              insertBig(db, 2);
            } catch {
              /* ignorato */
            }
            return 'interno ok?';
          }),
        );
        expect(r).toBeInstanceOf(TransactionInvalidatedError);
      }),
    );
    expect(e).toBeInstanceOf(TransactionInvalidatedError);
    expect(persisted(file)).toEqual([0]);
  });

  it('T15+T16: dopo la conclusione del contesto invalidato una transazione indipendente riesce e persiste', () => {
    const { db, file } = fresh();
    caught(() =>
      db.transaction(() => {
        ins(db, 1);
        limitPages(db);
        caught(() => insertBig(db, 2));
        ins(db, 3); // bloccata
      }),
    );
    expect(db.health.state).toBe('ok');
    priv(db).db.exec('PRAGMA max_page_count = 1073741823');
    db.transaction(() => ins(db, 9));
    expect(ids(db)).toEqual([0, 9]);
    db.close();
    expect(persisted(file)).toEqual([0, 9]);
  });

  it('simulazione: ROLLBACK diretto sulla connessione (accesso di test) invalida il contesto prima della scrittura successiva', () => {
    const { db, file } = fresh();
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        priv(db).db.exec('ROLLBACK');
        expect(caught(() => ins(db, 2))).toBeInstanceOf(TransactionInvalidatedError);
      }),
    );
    expect(e).toBeInstanceOf(TransactionInvalidatedError);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]);
  });
});

/** Come `persisted`, ma ammette di essere chiamata con una scrittura in corso (lettura WAL). */
function persistedRows(file: string) {
  return persisted(file);
}

describe('C. CORE-TX-2: COMMIT, RELEASE e ROLLBACK TO falliti', () => {
  const deferredFk = (db: Database) => {
    priv(db).db.exec('PRAGMA defer_foreign_keys = ON');
    ins(db, 1);
    db.run('INSERT INTO c (id, pid) VALUES (1, 999)');
  };

  it('T17–T21: COMMIT fallito per foreign key differita (errore reale): causa preservata, rollback, lock rilasciato, nuova tx riuscita', () => {
    const { db, file } = fresh();
    const e = caught(() => db.transaction(() => deferredFk(db))) as Error;
    expect(e.message).toMatch(/FOREIGN KEY/i); // T18: non «no such savepoint»
    expect(e).not.toBeInstanceOf(TransactionInvalidatedError);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 }); // depth mai negativo, nessuna tx aperta
    expect(persisted(file)).toEqual([0]); // T19
    expect(persisted(file, 'c')).toEqual([]);
    expect(otherConnectionCanWrite(file)).toBe(true); // T20
    expect(db.health.state).toBe('ok');
    db.transaction(() => ins(db, 2)); // T21
    expect(persisted(file)).toEqual([0, 2]);
  });

  it('T17b: violazione differita introdotta in un savepoint annidato; COMMIT esterno fallisce', () => {
    const { db, file } = fresh();
    const e = caught(() =>
      db.transaction(() => {
        priv(db).db.exec('PRAGMA defer_foreign_keys = ON');
        ins(db, 1);
        db.transaction(() => db.run('INSERT INTO c (id, pid) VALUES (1, 999)'));
        expect(state(db)).toEqual({ sqliteTx: true, depth: 1 });
      }),
    ) as Error;
    expect(e.message).toMatch(/FOREIGN KEY/i);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]);
    db.transaction(() => ins(db, 2));
    expect(persisted(file)).toEqual([0, 2]);
  });

  it('COMMIT negato dall’autorizzatore (fault injection, non SQLITE_FULL): la transazione resta aperta, il recupero la annulla', () => {
    const { db, file } = fresh();
    deny(db, constants.SQLITE_TRANSACTION, 'COMMIT');
    const e = caught(() => db.transaction(() => ins(db, 1))) as Error;
    expect(e.message).toMatch(/not authorized/i);
    allow(db);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]);
    expect(otherConnectionCanWrite(file)).toBe(true);
    db.transaction(() => ins(db, 2));
    expect(persisted(file)).toEqual([0, 2]);
  });

  it('T22: RELEASE di un savepoint negato: causa preservata; il contesto esterno si annulla e il wrapper si riprende', () => {
    const { db, file } = fresh();
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        db.transaction(() => {
          ins(db, 2);
          deny(db, SAVEPOINT, 'RELEASE');
        });
      }),
    ) as Error;
    allow(db);
    expect(e.message).toMatch(/not authorized/i);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]);
    db.transaction(() => ins(db, 3));
    expect(persisted(file)).toEqual([0, 3]);
  });

  it('T23+T24: ROLLBACK TO negato: errore interno preservato, scritture dell’interno non persistono, esterna invalidata e annullata', () => {
    const { db, file } = fresh();
    const boom = new Error('interno');
    let inner: unknown;
    let after: unknown;
    const e = caught(() =>
      db.transaction(() => {
        ins(db, 1);
        inner = caught(() =>
          db.transaction(() => {
            ins(db, 2);
            deny(db, SAVEPOINT, 'ROLLBACK');
            throw boom;
          }),
        );
        allow(db);
        expect(state(db)).toEqual({ sqliteTx: true, depth: 1 }); // il livello locale non è stato annullato
        after = caught(() => ins(db, 3));
      }),
    );
    expect(inner).toBe(boom); // non sostituito dall’errore del recupero
    expect(after).toBeInstanceOf(TransactionInvalidatedError);
    expect(e).toBeInstanceOf(TransactionInvalidatedError);
    expect(db.health.recoveryError?.message).toMatch(/not authorized/i); // diagnosticabile
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0]); // né la 1 né la 2 né la 3
    db.transaction(() => ins(db, 4));
    expect(persisted(file)).toEqual([0, 4]);
  });
});

describe('D. stato fatal (fail-closed)', () => {
  function makeFatal() {
    const x = fresh();
    const boom = new Error('causa originale');
    deny(x.db, constants.SQLITE_TRANSACTION, 'ROLLBACK');
    const e = caught(() =>
      x.db.transaction(() => {
        ins(x.db, 1);
        throw boom;
      }),
    );
    return { ...x, boom, e };
  }

  it('T25+T26+T28: rollback esterno negato con transazione aperta: stato fatal, errore originale preservato, recupero diagnosticabile', () => {
    const { db, boom, e } = makeFatal();
    expect(e).toBe(boom); // la causa non è sostituita
    expect(priv(db).db.isTransaction).toBe(true); // la transazione è rimasta aperta
    expect(priv(db).depth).toBe(0);
    expect(db.health.state).toBe('fatal');
    expect(db.health.recoveryError?.message).toMatch(/not authorized/i);
    const f = caught(() => db.get('SELECT 1')) as ConnectionUnreliableError;
    expect(f).toBeInstanceOf(ConnectionUnreliableError);
    expect(f.original).toBe(boom);
    expect((f.cause as Error).message).toMatch(/not authorized/i);
  });

  it('T27: dopo lo stato fatal ogni accesso applicativo è rifiutato (anche con l’autorizzatore rimosso)', async () => {
    const { db } = makeFatal();
    allow(db);
    const ops: [string, () => unknown][] = [
      ['run', () => ins(db, 5)],
      ['get', () => db.get('SELECT 1')],
      ['all', () => db.all('SELECT 1')],
      ['exec', () => db.exec('SELECT 1')],
      ['transaction', () => db.transaction(() => 1)],
      ['checkpoint', () => db.checkpoint()],
    ];
    for (const [name, fn] of ops) expect(caught(fn), name).toBeInstanceOf(ConnectionUnreliableError);
    await expect(db.backupTo(join(tempDirTracked(), 'b.db'))).rejects.toBeInstanceOf(ConnectionUnreliableError);
  });

  it('T29: nessun retry né riapertura automatica: lo stato resta fatal e la transazione aperta non viene toccata', () => {
    const { db } = makeFatal();
    allow(db);
    for (let i = 0; i < 3; i++) caught(() => db.transaction(() => 1));
    expect(db.health.state).toBe('fatal');
    expect(priv(db).db.isTransaction).toBe(true); // nessun rollback ritentato in silenzio
    expect(priv(db).db.isOpen).toBe(true);
  });

  it('T30: la chiusura esplicita resta possibile; la transazione aperta non viene persistita', () => {
    const { db, file } = makeFatal();
    allow(db);
    expect(() => db.close()).not.toThrow();
    expect(priv(db).db.isOpen).toBe(false);
    expect(persisted(file)).toEqual([0]);
    expect(otherConnectionCanWrite(file)).toBe(true);
  });

  it('rollback esterno negato dopo un COMMIT negato: stato fatal con causa originale del COMMIT', () => {
    const { db } = fresh();
    priv(db).db.setAuthorizer((a, a1) => (a === constants.SQLITE_TRANSACTION && (a1 === 'COMMIT' || a1 === 'ROLLBACK') ? constants.SQLITE_DENY : constants.SQLITE_OK));
    const e = caught(() => db.transaction(() => ins(db, 1))) as Error;
    expect(e.message).toMatch(/not authorized/i);
    expect(db.health.state).toBe('fatal');
    expect(caught(() => db.run('SELECT 1'))).toBeInstanceOf(ConnectionUnreliableError);
  });
});

function tempDirTracked() {
  const d = tempDir('sf-coretx-b-');
  dirs.push(d);
  return d;
}

describe('E. compatibilità e confini', () => {
  it('T31: BEGIN negato: nessuna modifica dello stato interno e uso normale dopo la rimozione dell’autorizzatore', () => {
    const { db, file } = fresh();
    deny(db, constants.SQLITE_TRANSACTION, 'BEGIN');
    let ran = false;
    const e = caught(() => db.transaction(() => ((ran = true), ins(db, 1)))) as Error;
    allow(db);
    expect(e.message).toMatch(/not authorized/i);
    expect(ran).toBe(false);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(db.health.state).toBe('ok');
    db.transaction(() => ins(db, 2));
    expect(persisted(file)).toEqual([0, 2]);
  });

  it('T32: SAVEPOINT negato: nessun decremento indebito; l’esterna resta valida e continua', () => {
    const { db, file } = fresh();
    db.transaction(() => {
      ins(db, 1);
      deny(db, SAVEPOINT, 'BEGIN');
      let ran = false;
      const e = caught(() => db.transaction(() => ((ran = true), ins(db, 2)))) as Error;
      allow(db);
      expect(e.message).toMatch(/not authorized/i);
      expect(ran).toBe(false);
      expect(state(db)).toEqual({ sqliteTx: true, depth: 1 });
      expect(db.health.state).toBe('ok');
      ins(db, 3);
    });
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(persisted(file)).toEqual([0, 1, 3]);
  });

  it('T33: le prepared statement della cache interna restano valide dopo errori, rollback e recupero', () => {
    const { db, file } = fresh();
    const sql = 'INSERT INTO t (id, v) VALUES (?, ?)';
    db.run(sql, [10, 'a']);
    caught(() => db.transaction(() => (db.run(sql, [11, 'b']), (() => { throw new Error('x'); })())));
    caught(() => db.transaction(() => (db.run(sql, [12, 'c']), deferredCommitFailure(db))));
    caught(() =>
      db.transaction(() => {
        limitPages(db);
        caught(() => db.run(sql, [13, BIG]));
      }),
    );
    priv(db).db.exec('PRAGMA max_page_count = 1073741823');
    db.run(sql, [14, 'd']);
    db.transaction(() => db.run(sql, [15, 'e']));
    expect(persisted(file)).toEqual([0, 10, 14, 15]);
  });

  it('T34: LIMITE DOCUMENTATO — una prepared statement nativa ottenuta aggirando il wrapper non è protetta', () => {
    // La connessione nativa è `private` (nessuna API pubblica la espone) e nessun chiamante di produzione la usa: qui
    // la si raggiunge deliberatamente per fissare il limite. Questo NON è un comportamento supportato né protetto.
    const { db, file } = fresh();
    const native = priv(db).db.prepare("INSERT INTO t (id, v) VALUES (?, 'nativa')");
    caught(() =>
      db.transaction(() => {
        ins(db, 1);
        priv(db).db.exec('ROLLBACK'); // rollback implicito simulato
        native.run(77); // aggira guard(): finisce in autocommit
      }),
    );
    expect(persisted(file)).toContain(77);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
  });

  it('nessuna API pubblica espone la connessione nativa o statement native', () => {
    const { db } = fresh();
    // Membri TypeScript `private` (esistono a runtime ma non sono API): stmt, guard, noteFailure, abort.
    const internal = new Set(['constructor', 'stmt', 'guard', 'noteFailure', 'abort']);
    const proto = Object.getOwnPropertyNames(Database.prototype).filter((k) => !internal.has(k));
    expect(proto.sort()).toEqual(['all', 'backupTo', 'checkpoint', 'close', 'exec', 'get', 'health', 'run', 'sizes', 'transaction']);
    // Nessun metodo pubblico restituisce la connessione o uno statement nativo.
    expect(Object.keys(db.run('SELECT 1')).sort()).toEqual(['changes', 'lastInsertRowid']);
    expect(db.get('SELECT 1 AS x')).toEqual({ x: 1 });
    expect(db.all('SELECT 1 AS x')).toEqual([{ x: 1 }]);
    const health = db.health;
    expect(Object.keys(health).sort()).toEqual(['depth', 'recoveryError', 'state']);
  });
});

function deferredCommitFailure(db: Database) {
  priv(db).db.exec('PRAGMA defer_foreign_keys = ON');
  db.run('INSERT INTO c (id, pid) VALUES (99, 12345)');
}

describe('E2. T35: compatibilità con i savepoint dell’Inventory', () => {
  async function inventory() {
    const dir = tempDir('sf-coretx-inv-');
    dirs.push(dir);
    const file = join(dir, 'db.sqlite');
    const db = new Database(file);
    open.push(db);
    await migrate(db, [...AUTOMATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS], join(dir, 'bk'));
    const store = new InventoryStore(db);
    const item = store.createItem({ name: 'Gettone', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null });
    return { db, file, store, item };
  }
  let n = 0;
  const op = (key: string) => ({ id: `op-${++n}-${key}`, idemKey: key, fingerprint: String(++n).padStart(64, '0'), kind: 'grant' as const, ref: null, actor: null, reason: '', result: {}, createdAt: 1_800_000_000_000 });
  const chg = (itemId: string, delta: number): InventoryChange => ({ user: 'twitch:ada', itemId, itemName: 'Gettone', expiresAt: 0, delta });
  const lots = (file: string) => {
    const r = new DatabaseSync(file, { readOnly: true });
    try {
      return (r.prepare('SELECT COALESCE(SUM(quantity), 0) AS q FROM community_inventory').get() as { q: number }).q;
    } finally {
      r.close();
    }
  };

  it('record() resta atomico: un errore di business annulla il solo savepoint e l’esterna prosegue', async () => {
    const { db, file, store, item } = await inventory();
    db.transaction(() => {
      store.record(op('a'), [chg(item.id, 2)]);
      const dup = caught(() => store.record(op('a'), [chg(item.id, 5)]));
      expect(dup).toBeInstanceOf(InventoryStoreError);
      expect((dup as InventoryStoreError).code).toBe('duplicate_key');
      store.record(op('b'), [chg(item.id, 3)]);
    });
    expect(lots(file)).toBe(5);
    expect(inventoryVerify(db).issues).toEqual([]);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
  });

  it('record() dentro una transazione esterna con SQLITE_FULL: tutta l’esterna è annullata, nessuna scrittura parziale', async () => {
    const { db, file, store, item } = await inventory();
    const e = caught(() =>
      db.transaction(() => {
        store.record(op('c'), [chg(item.id, 1)]);
        limitPages(db);
        db.run('UPDATE community_inventory_items SET def = ? WHERE id = ?', [JSON.stringify({ junk: BIG }), item.id]);
      }),
    ) as Error;
    expect(e.message).toMatch(FULL);
    priv(db).db.exec('PRAGMA max_page_count = 1073741823');
    expect(lots(file)).toBe(0);
    expect(inventoryVerify(db).issues).toEqual([]);
    expect(store.record(op('d'), [chg(item.id, 4)])).toHaveLength(1);
    expect(lots(file)).toBe(4);
  });

  it('materializeExpired() invocata in una transazione esterna usa il savepoint senza alterare depth', async () => {
    const { db, store } = await inventory();
    db.transaction(() => {
      expect(store.materializeExpired(1_900_000_000_000)).toEqual({ lots: 0, units: 0, operations: 0 });
      expect(state(db)).toEqual({ sqliteTx: true, depth: 1 });
    });
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
  });
});

describe('integrazione con le migrazioni', () => {
  it('una migrazione che fallisce a metà viene annullata e il wrapper resta utilizzabile', async () => {
    const dir = tempDir('sf-coretx-mig-');
    dirs.push(dir);
    const db = new Database(join(dir, 'db.sqlite'));
    open.push(db);
    const bad = [{ id: 'x/0001', sql: 'CREATE TABLE ok_t (id INTEGER); INSERT INTO nonexistent VALUES (1);' }];
    await expect(migrate(db, bad, null)).rejects.toThrow(/nonexistent/);
    expect(state(db)).toEqual({ sqliteTx: false, depth: 0 });
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'ok_t'")).toBeUndefined();
    await migrate(db, [{ id: 'x/0002', sql: 'CREATE TABLE good (id INTEGER);' }], null);
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'good'")).toBeDefined();
    expect(INVENTORY_MIGRATION.id).toBe('community/0003_inventory');
  });
});
