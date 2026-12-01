// Tabella del costo di Community e Soundboard (perf-compare.yml) dalle ripetizioni di measure-community.mjs.
//
//   node scripts/community-table.mjs <cartella> > tabella.md
//
// Nella cartella: community-<n>.json. Per ogni misura: mediana delle ripetizioni (min–max).

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const runs = readdirSync(dir)
  .filter((f) => f.startsWith('community-') && f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
if (!runs.length) {
  console.error('nessuna misura di Community');
  process.exit(1);
}
const med = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const cell = (vals, d = 3) => `${med(vals).toFixed(d)} <sub>${Math.min(...vals).toFixed(d)}–${Math.max(...vals).toFixed(d)}</sub>`;
const first = runs[0];
const out = [`**Community e Soundboard** (measure-community.mjs; ${first.engines.chat.messages} messaggi di ${first.engines.chat.users} utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di ${runs.length} ripetizioni; ${first.host.arch}, Node ${first.host.node})`, ''];
out.push('| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |', '|---|---:|---:|---:|---:|---:|');
for (const [label, key] of [['Messaggio di chat → punti, XP, badge, quest (sottoscrittore)', 'chat'], ['Acquisto nello shop', 'shopBuy'], ['Giocata ai dadi (punti virtuali)', 'diceGame'], ['Suono della soundboard: controlli + consegna + ack', 'soundboardPlayAck']]) {
  const get = (r) => (key === 'chat' ? r.engines.chat.perMessageMs : r.engines[key]);
  out.push(`| ${label} | ${cell(runs.map((r) => get(r).p50), 4)} | ${cell(runs.map((r) => get(r).p95), 4)} | ${cell(runs.map((r) => get(r).p99), 4)} | ${cell(runs.map((r) => get(r).max), 2)} | ${Math.round(med(runs.map((r) => get(r).opsPerSec)))} |`);
}
out.push('', `Righe del registro per ${first.engines.chat.messages} messaggi: ${first.engines.chat.ledgerRows}; registro coerente in tutte le ripetizioni: ${runs.every((r) => r.engines.chat.ledgerConsistent) ? 'sì' : 'NO'}.`);
const idle = runs.filter((r) => r.idle);
if (idle.length) {
  out.push('', '| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |', '|---|---:|---:|---:|');
  for (const [label, i] of [['Community e Soundboard spenti (predefinito)', 0], ['Community e Soundboard accesi', 1]]) {
    out.push(`| ${label} | ${cell(idle.map((r) => r.idle[i].rssMb), 1)} | ${cell(idle.map((r) => r.idle[i].heapUsedMb ?? NaN), 1)} | ${cell(idle.map((r) => r.idle[i].cpuPercentAvg), 1)} |`);
  }
}
console.log(out.join('\n'));
