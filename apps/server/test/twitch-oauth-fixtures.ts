import type { Database } from '../src/core/db/database.ts';

const TRIGGERS = ['integration_secrets', 'integration_config'].flatMap((table) => ['INSERT', 'UPDATE', 'DELETE'].map((op) => ({ name: `sf_guasto_${table}_${op}`, table, op })));

/** Toglie i guasti simulati, anche quelli lasciati da una prova interrotta. */
export function clearFailures(db: Database): void {
  for (const t of TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS temp.${t.name}`);
  db.exec('DROP TABLE IF EXISTS temp.sf_guasto');
}

/** Fa fallire la k-esima scrittura sulle tabelle delle integrazioni (trigger TEMP, solo in questa connessione). Restituisce il ripristino. */
export function failWrite(db: Database, k: number): () => void {
  db.exec('CREATE TEMP TABLE sf_guasto (n INTEGER NOT NULL)');
  db.run('INSERT INTO temp.sf_guasto VALUES (?)', [k]);
  for (const t of TRIGGERS) {
    db.exec(`CREATE TEMP TRIGGER ${t.name} AFTER ${t.op} ON main.${t.table} BEGIN UPDATE sf_guasto SET n = n - 1; SELECT RAISE(ABORT, 'guasto simulato') WHERE (SELECT n FROM sf_guasto) = 0; END`);
  }
  return () => clearFailures(db);
}
