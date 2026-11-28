// Prova end-to-end contro un'istanza in esecuzione (locale, container o Umbrel in LAN).
// Nessuna dipendenza: solo fetch e WebSocket integrati in Node ≥ 22.
//
//   SF_BASE=http://127.0.0.1:3990 SF_PASSWORD=... node scripts/smoke.mjs
//
// Verifica: health check, login, creazione overlay, connessione overlay via
// WebSocket, evento di test → overlay, deduplicazione; poi elimina l'overlay creato.

const base = process.env.SF_BASE ?? 'http://127.0.0.1:3990';
const password = process.env.SF_PASSWORD;
const username = process.env.SF_USERNAME ?? 'admin';
if (!password) {
  console.error('Imposta SF_PASSWORD');
  process.exit(2);
}

const step = (name) => console.log(`✓ ${name}`);
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

const health = await fetch(`${base}/healthz`).then((r) => r.json());
if (health.status !== 'ok') fail('health check');
step('health check');

const loginRes = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
if (loginRes.status !== 200) fail(`login: ${loginRes.status}`);
const cookie = loginRes.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
const { csrfToken } = await loginRes.json();
const api = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, 'x-csrf-token': csrfToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
step('login');

const ov = await api('POST', '/api/v1/overlays', { name: 'Smoke test' });
if (ov.status !== 201) fail(`creazione overlay: ${ov.status}`);
const token = ov.body.url.split('/').pop();
step('overlay creato');

const page = await fetch(`${base}/overlay/events/${token}`);
if (page.status !== 200 || !(await page.text()).includes('StreamForge Overlay')) fail('pagina overlay non servita');
step('pagina overlay servita senza login');

const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws/overlay`);
const received = [];
let welcome = false;
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.type === 'welcome') welcome = true;
  if (m.type === 'event') {
    received.push({ m, at: performance.now() });
    ws.send(JSON.stringify({ type: 'ack', seq: m.seq }));
  }
};
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
ws.send(JSON.stringify({ type: 'hello', protocol: 1, token, lastSeq: null }));
const until = async (pred, ms = 5000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
  return true;
};
if (!(await until(() => welcome))) fail('welcome overlay');
step('overlay collegato via WebSocket');

const key = `smoke-${Date.now()}`;
const t0 = performance.now();
const ev = await api('POST', '/api/v1/events/test', { type: 'follow', displayName: 'SmokeTest', idempotencyKey: key });
if (ev.status !== 201) fail(`evento di test: ${ev.status}`);
if (!(await until(() => received.length === 1))) fail('evento non arrivato all overlay');
step(`evento di test arrivato all'overlay in ${Math.round(received[0].at - t0)} ms`);

const dup = await api('POST', '/api/v1/events/test', { type: 'follow', displayName: 'SmokeTest', idempotencyKey: key });
await new Promise((r) => setTimeout(r, 300));
if (!dup.body.duplicate || received.length !== 1) fail('deduplicazione');
step('deduplicazione');

ws.close();
await api('DELETE', `/api/v1/overlays/${ov.body.id}`);
step('pulizia');
console.log('Smoke test superato');
