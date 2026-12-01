// Tabella del costo della moderazione (perf-compare.yml) dalle ripetizioni di measure-moderation.mjs.
//
//   node scripts/moderation-table.mjs <cartella> > tabella.md
//
// Nella cartella: moderation-<n>.json. Per ogni scenario: mediana delle ripetizioni (min–max per p50).
// Poi, per lo scenario con più regole applicate e per quello con 20, il dettaglio per tipo di messaggio.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const runs = readdirSync(dir)
  .filter((f) => f.startsWith('moderation-') && f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
if (!runs.length) {
  console.error('nessuna misura della moderazione');
  process.exit(1);
}
const med = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const f = (n, d = 3) => n.toFixed(d);
const first = runs[0];
const out = [];
out.push(`**Moderazione** (measure-moderation.mjs: ${first.results[0].messages} messaggi di ${first.results[0].users} utenti, uno ogni ${first.stepMs} ms simulati; mediana di ${runs.length} ripetizioni; ${first.host.arch}, Node ${first.host.node})`);
out.push('');
out.push('| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |');
out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
first.results.forEach((r, j) => {
  const v = (g) => runs.map((x) => g(x.results[j]));
  const p50 = v((x) => x.perMessageMs.p50);
  out.push(
    `| ${r.scenario} | ${f(med(p50), 4)} <sub>${f(Math.min(...p50), 4)}–${f(Math.max(...p50), 4)}</sub> | ${f(med(v((x) => x.perMessageMs.p95)), 4)} | ${f(med(v((x) => x.perMessageMs.p99)), 4)} | ${f(med(v((x) => x.perMessageMs.maxAfterWarmup)), 1)} | ${f(med(v((x) => x.warmupMaxMs)), 1)} | ${Math.round(med(v((x) => x.messagesPerSec)))} | ${r.matchedMessages} | ${r.dbWrites} | ${r.invoked} | ${r.queueRejected} |`,
  );
});
out.push('', '¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).');
for (const name of [first.results.find((r) => r.rules === 20 && r.mode === 'enforce')?.scenario, first.results.at(-1).scenario].filter(Boolean)) {
  const j = first.results.findIndex((r) => r.scenario === name);
  out.push('', `Per tipo di messaggio, ${name} (mediana di ${runs.length})`, '', '| Tipo | messaggi | segnalati | p50 ms | p95 ms |', '|---|---:|---:|---:|---:|');
  for (const k of first.results[j].byKind) {
    const v = (g) => med(runs.map((x) => g(x.results[j].byKind.find((y) => y.kind === k.kind))));
    out.push(`| ${k.kind} | ${k.messages} | ${k.matched} | ${f(v((y) => y.p50), 4)} | ${f(v((y) => y.p95), 4)} |`);
  }
}
console.log(out.join('\n'));
