// Prova end-to-end di StreamForge installato da Umbrel, attraverso l'app gateway di umbrelOS
// (lo stesso percorso di un browser e di OBS). Usato dal workflow `umbrel-e2e.yml`.
//
//   UMBREL_PASSWORD=… APP_PASSWORD=… node scripts/umbrel-e2e.mjs
//   APP_BASE=https://<ip>:3990 UMBREL_BASE=https://<ip> (certificato di Umbrel: NODE_TLS_REJECT_UNAUTHORIZED=0)
//
// Verifica:
//   1. senza login di Umbrel: dashboard, API e health check reindirizzano al login di Umbrel;
//   2. login di Umbrel: la dashboard di StreamForge si apre dalla porta dell'app;
//   3. dietro Umbrel resta il login di StreamForge (401 senza sessione, 401 con password errata);
//   4. l'account `admin` creato da Umbrel (deterministicPassword) funziona: nessuna configurazione manuale;
//   5. overlay: pagina e asset raggiungibili SENZA login di Umbrel (come OBS);
//   6. WebSocket dell'overlay attraverso il gateway, senza cookie: evento di test consegnato;
//   7. token dell'overlay non valido: nessun welcome, connessione chiusa dall'app.
// Non stampa mai password, cookie o token.

const base = process.env.APP_BASE ?? 'http://127.0.0.1:3990';
const umbrel = process.env.UMBREL_BASE ?? 'http://127.0.0.1';
const umbrelPassword = process.env.UMBREL_PASSWORD;
const appPassword = process.env.APP_PASSWORD;
const appUser = process.env.APP_USERNAME ?? 'admin';
if (!umbrelPassword || !appPassword) {
  console.error('Imposta UMBREL_PASSWORD e APP_PASSWORD');
  process.exit(2);
}

const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => {
  console.error(`✗ ${m}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookiesFrom = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]);

// 1. Senza login di Umbrel
for (const path of ['/', '/api/v1/events', '/healthz']) {
  const r = await fetch(`${base}${path}`, { redirect: 'manual' });
  const loc = r.headers.get('location') ?? '';
  if (![301, 302, 303, 307, 308].includes(r.status) || !loc.includes('/app-auth')) fail(`${path} senza login di Umbrel: HTTP ${r.status} ${loc ? '→ ' + new URL(loc, base).pathname : ''}`);
}
ok('senza login di Umbrel: dashboard, API e health check reindirizzano al login di Umbrel');

// 2. Login di Umbrel (tRPC user.login: imposta il cookie dell'app gateway)
const ul = await fetch(`${umbrel}/trpc/user.login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: umbrelPassword }) });
if (ul.status !== 200) fail(`login di Umbrel: HTTP ${ul.status}`);
// HTTP: UMBREL_APP_SESSION; HTTPS (umbrelOS 2.0, stessa porta): __Host-UMBREL_APP_SESSION_HTTPS.
const umbrelCookies = cookiesFrom(ul).filter((c) => c.startsWith('UMBREL_APP_SESSION=') || c.startsWith('__Host-UMBREL_APP_SESSION_HTTPS='));
if (!umbrelCookies.length) fail('login di Umbrel: cookie dell\'app gateway assente');
const U = umbrelCookies.join('; ');
ok('login di Umbrel');

const dash = await fetch(`${base}/`, { headers: { cookie: U }, redirect: 'manual' });
const dashHtml = await dash.text();
if (dash.status !== 200 || !dashHtml.includes('<title>StreamForge</title>')) fail(`dashboard con login di Umbrel: HTTP ${dash.status}`);
ok('dashboard di StreamForge aperta attraverso l\'app gateway');
const health = await fetch(`${base}/healthz`, { headers: { cookie: U } }).then((r) => r.json());
if (health.status !== 'ok') fail('health check attraverso il gateway');
ok('health check attraverso il gateway');

// 3. Il login di StreamForge resta attivo dietro Umbrel
const noSession = await fetch(`${base}/api/v1/events`, { headers: { cookie: U } });
if (noSession.status !== 401) fail(`API con login di Umbrel ma senza sessione StreamForge: HTTP ${noSession.status}`);
const wrong = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { cookie: U, 'content-type': 'application/json' }, body: JSON.stringify({ username: appUser, password: `${appPassword}-sbagliata` }) });
if (wrong.status !== 401) fail(`password StreamForge errata: HTTP ${wrong.status}`);
ok('dietro Umbrel resta il login di StreamForge (401 senza sessione e con password errata)');

// 4. Account creato da Umbrel con la password deterministica
const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { cookie: U, 'content-type': 'application/json' }, body: JSON.stringify({ username: appUser, password: appPassword }) });
if (login.status !== 200) fail(`login StreamForge con le credenziali mostrate da Umbrel: HTTP ${login.status}`);
const sf = cookiesFrom(login).find((c) => c.startsWith('sf_session='));
const { csrfToken } = await login.json();
const all = `${U}; ${sf}`;
const api = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie: all, 'x-csrf-token': csrfToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
ok(`login StreamForge con l'utente "${appUser}" e la password mostrata da Umbrel (nessuna configurazione manuale)`);

// 5. Overlay senza login di Umbrel
const ov = await api('POST', '/api/v1/overlays', { name: 'Umbrel e2e' });
if (ov.status !== 201) fail(`creazione overlay: HTTP ${ov.status}`);
const token = ov.body.url.split('/').pop();
const page = await fetch(`${base}/overlay/events/${token}`, { redirect: 'manual' });
const pageHtml = await page.text();
if (page.status !== 200 || !pageHtml.includes('StreamForge Overlay')) fail(`pagina overlay senza login di Umbrel: HTTP ${page.status}`);
const assets = [...pageHtml.matchAll(/(?:src|href)="(\/overlay-assets\/[^"]+)"/g)].map((m) => m[1]);
if (!assets.length) fail('nessun asset /overlay-assets/ nella pagina overlay');
for (const a of assets) {
  const r = await fetch(`${base}${a}`, { redirect: 'manual' });
  if (r.status !== 200) fail(`asset overlay ${a} senza login di Umbrel: HTTP ${r.status}`);
}
ok(`pagina overlay e ${assets.length} asset raggiungibili senza login di Umbrel (come OBS)`);

// 6. WebSocket attraverso il gateway, senza cookie
const wsUrl = `${base.replace(/^http/, 'ws')}/ws/overlay`;
const ws = new WebSocket(wsUrl);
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
  ws.onerror = () => rej(new Error('WebSocket non aperto attraverso il gateway'));
}).catch((e) => fail(e.message));
ws.send(JSON.stringify({ type: 'hello', protocol: 1, token, lastSeq: null }));
const until = async (pred, ms = 5000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) return false;
    await sleep(10);
  }
  return true;
};
if (!(await until(() => welcome))) fail('welcome dell\'overlay attraverso il gateway');
ok('overlay collegato via WebSocket attraverso il gateway, senza login di Umbrel');
const t0 = performance.now();
const ev = await api('POST', '/api/v1/events/test', { type: 'follow', displayName: 'UmbrelE2E', idempotencyKey: `umbrel-e2e-${Date.now()}` });
if (ev.status !== 201) fail(`evento di test: HTTP ${ev.status}`);
if (!(await until(() => received.length === 1))) fail('evento non arrivato all\'overlay attraverso il gateway');
ok(`evento di test arrivato all'overlay attraverso il gateway in ${Math.round(received[0].at - t0)} ms`);
ws.close();

// 7. Token non valido
const bad = new WebSocket(wsUrl);
let badWelcome = false;
let badError = null;
let closed = false;
bad.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.type === 'welcome') badWelcome = true;
  if (m.type === 'error') badError = m.code;
};
bad.onclose = () => (closed = true);
await new Promise((res) => (bad.onopen = res));
bad.send(JSON.stringify({ type: 'hello', protocol: 1, token: 'x'.repeat(43), lastSeq: null }));
await until(() => closed, 5000);
if (badWelcome || !closed) fail('un token overlay non valido è stato accettato');
ok(`token overlay non valido rifiutato dall'app (${badError ?? 'connessione chiusa'})`);

// 8. API esterne e webhook (dalla 0.2.0): fuori dal login di Umbrel, ma protetti da chiave/token.
// Si attiva con CHECK_EXT=1: la 0.1.0 non ha queste rotte.
let extCleanup = async () => {};
if (process.env.CHECK_EXT === '1') {
  const noKey = await fetch(`${base}/api/ext/v1/actions`, { redirect: 'manual' });
  if (noKey.status !== 401) fail(`API esterna senza chiave: atteso 401 dall'app, ricevuto HTTP ${noKey.status} ${noKey.headers.get('location') ?? ''}`);
  const key = await api('POST', '/api/v1/extapi/keys', { name: 'umbrel-e2e', scopes: ['actions:read'] });
  if (key.status !== 201) fail(`creazione chiave API: HTTP ${key.status}`);
  const withKey = await fetch(`${base}/api/ext/v1/actions`, { redirect: 'manual', headers: { authorization: `Bearer ${key.body.key}` } });
  if (withKey.status !== 200 || !Array.isArray(await withKey.json())) fail(`API esterna con chiave: HTTP ${withKey.status}`);
  const hook = await api('POST', '/api/v1/extapi/webhooks', { name: 'umbrel-e2e' });
  if (hook.status !== 201) fail(`creazione webhook: HTTP ${hook.status}`);
  const badHook = await fetch(`${base}/hooks/wh_${'x'.repeat(43)}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: '{}' });
  if (badHook.status !== 404) fail(`webhook con token errato: atteso 404 dall'app, ricevuto HTTP ${badHook.status}`);
  const goodHook = await fetch(`${base}${hook.body.path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: '{"from":"umbrel-e2e"}' });
  if (goodHook.status !== 202) fail(`webhook valido senza login di Umbrel: HTTP ${goodHook.status}`);
  ok('API esterne e webhook raggiungibili senza login di Umbrel e protetti da chiave/token (401 e 404 senza credenziali valide)');
  extCleanup = async () => {
    await api('DELETE', `/api/v1/extapi/keys/${key.body.id}`);
    await api('DELETE', `/api/v1/extapi/webhooks/${hook.body.id}`);
  };
}

await api('DELETE', `/api/v1/overlays/${ov.body.id}`);
await extCleanup();
ok('pulizia');
console.log('Prova attraverso Umbrel superata');
