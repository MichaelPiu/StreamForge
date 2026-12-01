// La raccolta della memoria dopo l'avvio è un'ottimizzazione facoltativa: il server deve
// funzionare identico senza --expose-gc. Avvia dist/main.js SENZA il flag, attende oltre i
// 5 s in cui scatterebbe la raccolta, ricostruisce l'app due volte (modulo spento e riacceso),
// controlla che i dati e i moduli siano coerenti e che l'arresto sia pulito.
//
//   npm run build && node scripts/smoke-nogc.mjs

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.SF_SMOKE_PORT ?? 39912);
const PASSWORD = 'nogc-password-12345';
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dataDir = mkdtempSync(join(tmpdir(), 'sf-nogc-'));
let log = '';

const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/main.js'], {
  cwd: new URL('../apps/server/', import.meta.url),
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'info' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));

function check(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`ok  ${msg}`);
}
async function healthy(timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {
      /* in avvio */
    }
    if (Date.now() > end) throw new Error('server non pronto');
    await sleep(100);
  }
}

try {
  await healthy();
  const r = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PASSWORD }) });
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
  const h = { cookie, 'x-csrf-token': (await r.json()).csrfToken, 'content-type': 'application/json' };
  const api = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };

  const q = await api('PUT', '/api/v1/automation/queues/new', { name: 'nogc', blocking: true, paused: false });
  check(q.status < 300, 'coda creata');
  await sleep(6000); // oltre la finestra della raccolta post-avvio
  check((await api('GET', '/api/v1/system/diagnostics')).status === 200, 'diagnostica dopo 6 s senza --expose-gc');

  for (const enabled of [false, true]) {
    const t = await api('PUT', '/api/v1/system/modules/effects', { enabled });
    check(t.body.restarting === true, `effetti ${enabled ? 'riattivati' : 'disattivati'}: ricostruzione richiesta`);
    await sleep(500);
    await healthy();
  }
  await sleep(6000);
  const d = await api('GET', '/api/v1/system/diagnostics');
  check(d.body.modules.includes('effects'), 'modulo effetti di nuovo attivo dopo due ricostruzioni');
  const queues = await api('GET', '/api/v1/automation/queues');
  check(queues.body.some((x) => x.name === 'nogc'), 'dati intatti dopo le ricostruzioni');

  const exited = new Promise((res) => server.once('exit', res));
  server.kill('SIGTERM');
  check((await exited) === 0, 'arresto pulito (codice 0)');
  check(log.includes('Arresto completato'), 'log di arresto presente');
  check(!/"level":(50|60)/.test(log), 'nessun errore nei log');
  console.log('Senza --expose-gc: OK');
} catch (e) {
  console.error(e);
  console.error(log.slice(-4000));
  server.kill('SIGKILL');
  process.exitCode = 1;
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
