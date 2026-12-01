// Tabella del costo del modulo Creator (perf-compare.yml) dalle ripetizioni di measure-creator.mjs.
//
//   node scripts/creator-table.mjs <cartella> > tabella.md
//
// Nella cartella: creator-<n>.json. Per ogni misura: mediana delle ripetizioni (min–max).

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const runs = readdirSync(dir)
  .filter((f) => f.startsWith('creator-') && f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
if (!runs.length) {
  console.error('nessuna misura del modulo Creator');
  process.exit(1);
}
const med = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const cell = (vals, d = 3) => `${med(vals).toFixed(d)} <sub>${Math.min(...vals).toFixed(d)}–${Math.max(...vals).toFixed(d)}</sub>`;
const first = runs[0];
const e0 = first.engine[0];
const out = [`**Creator Tools** (measure-creator.mjs; ${e0.events} eventi di ${e0.users} utenti, uno ogni 20 ms simulati, ${e0.goals} obiettivi; mediana di ${runs.length} ripetizioni; ${first.host.arch}, Node ${first.host.node})`, ''];
out.push('| Per evento (ms) | checkpoint WAL | p50 | p95 | p99 | max | eventi > 1 ms |', '|---|---|---:|---:|---:|---:|---:|');
for (const [i, cp] of [[0, 'predefinito'], [1, 'disattivato']]) {
  for (const [label, key] of [['Totale', 'total'], ['Elaborazione', 'processing'], ['Persistenza (SQL + BEGIN/COMMIT)', 'persistence'], ['  di cui BEGIN/COMMIT', 'beginCommit']]) {
    const g = (r) => r.engine[i].perEventMs[key];
    const over = key === 'processing' ? '—' : Math.round(med(runs.map((r) => r.engine[i].eventsOver1ms[key === 'beginCommit' ? 'beginCommit' : key === 'total' ? 'total' : 'persistence'])));
    out.push(`| ${label} | ${cp} | ${cell(runs.map((r) => g(r).p50), 4)} | ${cell(runs.map((r) => g(r).p95), 4)} | ${cell(runs.map((r) => g(r).p99), 4)} | ${cell(runs.map((r) => g(r).max), 2)} | ${over} |`);
  }
}
out.push('', `Checkpoint esplicito a fine giro (WAL non riportato): predefinito ${cell(runs.map((r) => r.engine[0].explicitCheckpointMs), 2)} ms, disattivato ${cell(runs.map((r) => r.engine[1].explicitCheckpointMs), 2)} ms.`);
const st = (k) => cell(runs.map((r) => r.engine[0].overlayStateMs[k].p50), 3);
out.push(`Stato per gli overlay (p50 ms): tutto dal database ${st('fullFromDatabase')}; dopo un evento di supporto ${st('afterSupportEvent')}; senza cambiamenti ${st('noChange')}.`);
if (first.idle) {
  const off = runs.map((r) => r.idle[0]);
  const on = runs.map((r) => r.idle[1]);
  out.push('', '| Server a riposo | RSS MB | CPU % | compiti dello Scheduler del modulo |', '|---|---:|---:|---|');
  out.push(`| Creator spento (predefinito) | ${cell(off.map((x) => x.rssMb), 1)} | ${cell(off.map((x) => x.cpuPercentAvg), 2)} | ${off[0].creatorTasks.join(', ') || 'nessuno'} |`);
  out.push(`| Creator acceso | ${cell(on.map((x) => x.rssMb), 1)} | ${cell(on.map((x) => x.cpuPercentAvg), 2)} | ${on[0].creatorTasks.join(', ') || 'nessuno'} |`);
  out.push(`| Differenza (acceso − spento) | ${cell(runs.map((r) => r.idle[1].rssMb - r.idle[0].rssMb), 1)} | | |`);
}
console.log(out.join('\n'));
