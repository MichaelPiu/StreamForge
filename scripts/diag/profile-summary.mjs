// Riassunto di un profilo CPU di Node (.cpuprofile): tempo "self" per funzione e per categoria.
//   node scripts/diag/profile-summary.mjs <file.cpuprofile> [top=25]
import { readFileSync } from 'node:fs';

const [file, topArg] = process.argv.slice(2);
const prof = JSON.parse(readFileSync(file, 'utf8'));
const top = Number(topArg ?? 25);
const byId = new Map(prof.nodes.map((n) => [n.id, n]));
const self = new Map();
const dt = prof.timeDeltas;
for (let i = 0; i < prof.samples.length; i++) {
  const n = byId.get(prof.samples[i]);
  const d = dt[i] ?? 0;
  self.set(n.id, (self.get(n.id) ?? 0) + d);
}
const total = [...self.values()].reduce((a, b) => a + b, 0);
const fn = new Map();
const cat = new Map();
const category = (cf) => {
  const u = cf.url || '';
  if (cf.functionName === '(idle)') return 'idle';
  if (cf.functionName === '(garbage collector)') return 'gc';
  if (cf.functionName === '(program)') return 'program (native/V8)';
  if (/scripts\/diag\/preload\.mjs/.test(u)) return 'sqlite (chiamate native, misurate dal preload)';
  if (/node_modules\/(fastify|find-my-way|avvio|light-my-request|@fastify)/.test(u)) return 'fastify';
  if (/node_modules\/pino/.test(u)) return 'pino';
  if (/node_modules\/ws\//.test(u)) return 'ws';
  if (/node_modules\/typebox/.test(u)) return 'typebox';
  if (/node_modules\//.test(u)) return 'other deps';
  if (/dist\/main\.js/.test(u)) return 'streamforge';
  if (u.startsWith('node:')) return 'node core';
  if (!u) return `native: ${cf.functionName || '(anon)'}`;
  return 'other';
};
for (const [id, t] of self) {
  const cf = byId.get(id).callFrame;
  const key = `${cf.functionName || '(anon)'} ${cf.url ? cf.url.replace(/^.*\/(node_modules\/|dist\/)/, '$1') : ''}:${cf.lineNumber + 1}`;
  fn.set(key, (fn.get(key) ?? 0) + t);
  const c = category(cf).replace(/^native: (.*)$/, (_, f) => (/Statement|Database|exec|run|get|all/.test(f) ? 'native: sqlite' : `native: ${f}`));
  cat.set(c, (cat.get(c) ?? 0) + t);
}
const idle = cat.get('idle') ?? 0;
const pct = (t) => Math.round((t / total) * 1000) / 10;
/** Percentuale del tempo in cui il processo lavorava (idle escluso). */
const busyPct = (t) => Math.round((t / (total - idle)) * 1000) / 10;
const sort = (m) => [...m].sort((a, b) => b[1] - a[1]);
console.log(
  JSON.stringify(
    {
      totalMs: Math.round(total / 1000),
      busyMs: Math.round((total - idle) / 1000),
      categories: sort(cat).map(([k, t]) => ({ k, pct: pct(t), busyPct: k === 'idle' ? null : busyPct(t), ms: Math.round(t / 1000) })),
      topSelf: sort(fn).filter(([k]) => !k.startsWith('(idle)')).slice(0, top).map(([k, t]) => ({ k, busyPct: busyPct(t), ms: Math.round(t / 1000) })),
    },
    null,
    2,
  ),
);
