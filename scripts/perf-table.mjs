// Tabella del confronto prestazionale tra più build misurati sulla stessa macchina (perf-compare.yml).
//
//   node scripts/perf-table.mjs <cartella> <etichetta1> <etichetta2> … > compare.md
//
// Nella cartella: <etichetta>-bus-<n>.json (measure.mjs) e <etichetta>-auto-<n>.json
// (measure-automation.mjs), n = 1…ripetizioni. Per ogni misura: mediana delle ripetizioni,
// intervallo min–max e differenza della mediana rispetto alla prima e alla seconda colonna.
// Esce con codice 1 se una ripetizione ha perso o duplicato eventi o esecuzioni.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, ...labels] = process.argv.slice(2);
if (!dir || labels.length < 2) {
  console.error('Uso: node scripts/perf-table.mjs <cartella> <etichetta1> <etichetta2> …');
  process.exit(2);
}
const files = readdirSync(dir);
const load = (label, kind) =>
  files
    .filter((f) => f.startsWith(`${label}-${kind}-`) && f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
const data = Object.fromEntries(labels.map((l) => [l, { bus: load(l, 'bus'), auto: load(l, 'auto') }]));
const rounds = Math.min(...labels.map((l) => Math.min(data[l].bus.length, data[l].auto.length)));
if (!rounds) {
  console.error('nessuna misura trovata');
  process.exit(1);
}
const med = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const f1 = (n) => (Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1));
const delta = (v, ref) => (ref ? `${v >= ref ? '+' : ''}${(((v - ref) / ref) * 100).toFixed(1)}%` : '—');

function table(title, kind, rows) {
  const head = `| ${title} (mediana di ${rounds}, min–max) | ${labels.join(' | ')} | Δ ${labels.at(-1)} vs ${labels[0]} | Δ ${labels.at(-1)} vs ${labels.at(-2)} |`;
  const out = [head, `|---|${labels.map(() => '---:').join('|')}|---:|---:|`];
  for (const [name, get] of rows) {
    const cells = labels.map((l) => {
      const v = data[l][kind].map(get).filter((x) => typeof x === 'number' && Number.isFinite(x));
      return { m: med(v), lo: Math.min(...v), hi: Math.max(...v) };
    });
    const last = cells.at(-1).m;
    out.push(`| ${name} | ${cells.map((c) => `${f1(c.m)} <sub>${f1(c.lo)}–${f1(c.hi)}</sub>`).join(' | ')} | ${delta(last, cells[0].m)} | ${delta(last, cells.at(-2).m)} |`);
  }
  return out.join('\n');
}

const bursts = data[labels[0]].bus[0].bursts.map((b) => b.events);
const busRows = [
  ['RAM a riposo, RSS (MB)', (o) => o.idle.rssMb],
  ['CPU a riposo (%)', (o) => o.idle.cpuPercentAvg],
  ['Latenza a 20 eventi/s, p50 (ms)', (o) => o.latencySteady.p50Ms],
  ['Latenza a 20 eventi/s, p95 (ms)', (o) => o.latencySteady.p95Ms],
  ...bursts.map((n, j) => [`Raffica ${n}: eventi/s`, (o) => o.bursts[j]?.eventsPerSec]),
  ...bursts.map((n, j) => [`Raffica ${n}: latenza p95 (ms)`, (o) => o.bursts[j]?.latency.p95Ms]),
  ...bursts.map((n, j) => [`Raffica ${n}: RAM di picco (MB)`, (o) => o.bursts[j]?.peakRssMb]),
  ['RAM dopo le raffiche (MB)', (o) => o.afterBurstsRssMb],
  ['Recupero di 1000 eventi persi (ms)', (o) => o.recovery.allRecoveredMs],
];
const a0 = data[labels[0]].auto[0];
const autoRows = [
  ['Esecuzioni/s', (o) => o.runsPerSec],
  ['Tempo totale per 1000 esecuzioni (ms)', (o) => o.totalMs],
  ['Durata esecuzione p50 (ms)', (o) => o.runMs.p50],
  ['Durata esecuzione p95 (ms)', (o) => o.runMs.p95],
  ['Attesa in coda p50 (ms)', (o) => o.queueWaitMs.p50],
  ['Attesa in coda p95 (ms)', (o) => o.queueWaitMs.p95],
  ['RAM a riposo con l’azione caricata (MB)', (o) => o.rssBeforeMb],
  ['RAM di picco sotto carico (MB)', (o) => o.rssPeakMb],
  ['RAM dopo il carico (MB)', (o) => o.rssAfterMb],
];
const okBus = labels.every((l) => data[l].bus.every((o) => o.final.ok && o.recovery.ok && o.bursts.every((b) => b.check.ok)));
const okAuto = labels.every((l) => data[l].auto.every((o) => o.ok));
const host = data[labels.at(-1)].bus[0].host ?? {};
console.log(
  [
    `CPU: ${host.cpuModel ?? '?'} · ${host.arch ?? ''} · Node ${host.node ?? '?'} · ${rounds} ripetizioni per build, ordine ruotato a ogni giro`,
    '',
    '**Event Bus, overlay, RAM** (measure.mjs)',
    '',
    table('Misura', 'bus', busRows),
    '',
    `**Motore di automazione** (measure-automation.mjs: ${a0.events} eventi follow, ${a0.stepsPerRun} passi per esecuzione)`,
    '',
    table('Misura', 'auto', autoRows),
    '',
    `Eventi persi o duplicati (Event Bus): ${okBus ? 'nessuno' : 'SÌ'} · Esecuzioni perse, fallite o duplicate (automazione): ${okAuto ? 'nessuna' : 'SÌ'}`,
  ].join('\n'),
);
if (!okBus || !okAuto) process.exit(1);
