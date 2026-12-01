// Impronta logica di un database StreamForge: schema e contenuto di ogni tabella (righe in ordine
// di rowid), indipendente da come SQLite dispone le pagine o dal checkpoint del WAL.
//
//   node scripts/db-digest.mjs /percorso/streamforge.db            → sha256 su stdout
//   node scripts/db-digest.mjs /percorso/streamforge.db --tables   → anche una riga per tabella
//                                                                   (nome, righe, hash: mai i valori)
//
// Lavora su una copia (con l'eventuale -wal accanto), così non scrive mai sul file indicato.
// Usato da umbrel-update.yml per verificare che la versione precedente, rifiutando il database
// migrato, non ne abbia cambiato i dati.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const src = process.argv[2];
const perTable = process.argv.includes('--tables');
if (!src || !existsSync(src)) {
  console.error('Uso: node scripts/db-digest.mjs <file .db>');
  process.exit(2);
}
const dir = mkdtempSync(join(tmpdir(), 'sf-digest-'));
try {
  const db = join(dir, 'x.db');
  copyFileSync(src, db);
  if (existsSync(`${src}-wal`)) copyFileSync(`${src}-wal`, `${db}-wal`);
  const d = new DatabaseSync(db);
  const h = createHash('sha256');
  const tables = d.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  for (const t of tables) h.update(`${t.name}\n${t.sql ?? ''}\n`);
  let rows = 0;
  const lines = [];
  for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const withoutRowid = /WITHOUT\s+ROWID/i.test(tables.find((t) => t.name === name)?.sql ?? '');
    const th = createHash('sha256');
    let n = 0;
    for (const r of d.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"${withoutRowid ? '' : ' ORDER BY rowid'}`).all()) {
      const line = `${name}:${JSON.stringify(r, (_, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v))}\n`;
      h.update(line);
      th.update(line);
      n++;
    }
    rows += n;
    lines.push(`  ${name} ${n} ${th.digest('hex').slice(0, 16)}`);
  }
  d.close();
  console.log(`${h.digest('hex')} (${tables.length} oggetti, ${rows} righe)`);
  if (perTable) console.log(lines.join('\n'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
