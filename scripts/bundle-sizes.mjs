#!/usr/bin/env node
// Dimensioni dei bundle di più build, separate per server, dashboard e Browser Source (M5, verifica di
// chiusura). Uso: node scripts/bundle-sizes.mjs v020=/percorso/build m1=/percorso … m5=.
// Per ogni build legge i file prodotti da `npm run build`: grezzi e compressi gzip (livello 9). I file
// .map non contano. Stampa una tabella Markdown; con --json stampa i numeri.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const args = process.argv.slice(2).filter((a) => a !== '--json');
const asJson = process.argv.includes('--json');
if (!args.length) {
  console.error('uso: node scripts/bundle-sizes.mjs nome=percorso …');
  process.exit(2);
}

const size = (f) => {
  const b = readFileSync(f);
  return { raw: b.length, gz: gzipSync(b, { level: 9 }).length };
};
const sum = (files) => files.reduce((a, f) => {
  const s = size(f);
  return { raw: a.raw + s.raw, gz: a.gz + s.gz, n: a.n + 1 };
}, { raw: 0, gz: 0, n: 0 });
const list = (dir, re) => (existsSync(dir) ? readdirSync(dir).filter((f) => re.test(f) && statSync(join(dir, f)).isFile()).map((f) => join(dir, f)) : []);
/** File JavaScript d'ingresso indicato dall'index.html (quello che il browser scarica per primo). */
const entry = (dist, prefix) => {
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const m = /<script[^>]+src="([^"]+\.js)"/.exec(html);
  if (!m) throw new Error(`nessuno script d'ingresso in ${dist}/index.html`);
  return join(dist, m[1].replace(prefix, ''));
};

const out = {};
for (const a of args) {
  const [name, dir] = a.split('=');
  const server = join(dir, 'apps/server/dist');
  const dash = join(dir, 'apps/dashboard/dist');
  const ov = join(dir, 'apps/overlay/dist');
  out[name] = {
    serverMain: size(join(server, 'main.js')),
    serverAll: sum([join(server, 'main.js'), ...list(join(server, 'chunks'), /\.js$/)]),
    dashboardEntry: size(entry(dash, /^\//)),
    dashboardJs: sum(list(join(dash, 'assets'), /\.js$/)),
    dashboardCss: sum(list(join(dash, 'assets'), /\.css$/)),
    overlayEntry: size(entry(ov, /^\/overlay-assets\//)),
    overlayAll: sum([...list(join(ov, 'assets'), /\.(js|css)$/)]),
  };
}

if (asJson) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}
const names = Object.keys(out);
const kb = (n) => (n / 1000).toFixed(2);
const cell = (s) => `${kb(s.raw)} · ${kb(s.gz)}`;
const last = names[names.length - 1];
const prev = names[names.length - 2];
const delta = (k) => {
  if (!prev) return '';
  const d = out[last][k].raw - out[prev][k].raw;
  return `${d >= 0 ? '+' : ''}${kb(d)}`;
};
const rows = [
  ['Server: main.js', 'serverMain'],
  ['Server: main.js + moduli caricati a richiesta', 'serverAll'],
  ['Dashboard: JS d’ingresso (primo caricamento)', 'dashboardEntry'],
  ['Dashboard: tutto il JS (pagine a richiesta incluse)', 'dashboardJs'],
  ['Dashboard: CSS', 'dashboardCss'],
  ['Browser Source: JS d’ingresso', 'overlayEntry'],
  ['Browser Source: tutti i JS e CSS', 'overlayAll'],
];
const dHead = prev ? ` Δ ${last} vs ${prev} (kB) |` : '';
console.log(`**Dimensioni dei bundle** (kB grezzi · kB gzip -9; file .map esclusi${prev ? `; Δ = ${last} − ${prev}, grezzi` : ''})\n`);
console.log(`| Bundle | ${names.join(' | ')} |${dHead}`);
console.log(`|---|${names.map(() => '---:').join('|')}|${prev ? '---:|' : ''}`);
for (const [label, k] of rows) console.log(`| ${label} | ${names.map((n) => cell(out[n][k])).join(' | ')} |${prev ? ` ${delta(k)} |` : ''}`);
