// Persistenza e recupero attraverso un riavvio reale (container, Umbrel o processo locale).
//
//   SF_BASE=… SF_PASSWORD=… node scripts/persistence-check.mjs write  <file-stato>
//   (riavvio: docker restart, docker kill + start, riavvio dell'app su Umbrel…)
//   SF_BASE=… SF_PASSWORD=… node scripts/persistence-check.mjs verify <file-stato>
//
// write:  crea un overlay, lo collega, invia l'evento A (ricevuto e confermato), scollega
//         l'overlay, invia l'evento B (perso dall'overlay), salva token e ultimo seq visto.
// verify: dopo il riavvio, A e B sono nel database; l'overlay che si ricollega con l'ultimo
//         seq visto riceve solo B (recupero, senza duplicare A); reinviare A non crea un
//         secondo evento (deduplicazione persistente).

import { readFileSync, writeFileSync } from 'node:fs';

const [mode, stateFile] = process.argv.slice(2);
const base = process.env.SF_BASE ?? 'http://127.0.0.1:3990';
const password = process.env.SF_PASSWORD;
if (!password || !['write', 'verify'].includes(mode) || !stateFile) {
  console.error('Uso: SF_PASSWORD=… node scripts/persistence-check.mjs write|verify <file-stato>');
  process.exit(2);
}
const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => {
  console.error(`✗ ${m}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${base}/healthz`)).ok) break;
  } catch {
    /* in avvio */
  }
  if (i > 300) fail('server non pronto dopo 30 s');
  await sleep(100);
}

const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: process.env.SF_USERNAME ?? 'admin', password }) });
if (res.status !== 200) fail(`login ${res.status}`);
const cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session=')).split(';')[0];
const { csrfToken } = await res.json();
const api = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, 'x-csrf-token': csrfToken, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};

function overlay(token, lastSeq) {
  const c = { events: [], welcome: null, ws: new WebSocket(`${base.replace(/^http/, 'ws')}/ws/overlay`) };
  c.ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'welcome') c.welcome = m;
    if (m.type === 'event') {
      c.events.push(m);
      c.ws.send(JSON.stringify({ type: 'ack', seq: m.seq }));
    }
  };
  c.ready = new Promise((resolve, reject) => {
    c.ws.onopen = () => {
      c.ws.send(JSON.stringify({ type: 'hello', protocol: 1, token, lastSeq }));
      resolve();
    };
    c.ws.onerror = reject;
  });
  return c;
}
const until = async (pred, ms = 5000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) return false;
    await sleep(10);
  }
  return true;
};

if (mode === 'write') {
  const ov = await api('POST', '/api/v1/overlays', { name: 'Persistenza' });
  if (ov.status !== 201) fail(`overlay ${ov.status}`);
  const token = ov.body.url.split('/').pop();
  const c = overlay(token, null);
  await c.ready;
  if (!(await until(() => c.welcome))) fail('welcome');
  const run = Date.now().toString(36);
  const a = await api('POST', '/api/v1/events/test', { type: 'follow', displayName: 'PersistA', idempotencyKey: `persist-a-${run}` });
  if (!(await until(() => c.events.length === 1))) fail('evento A non arrivato');
  const lastSeq = c.events[0].seq;
  await sleep(200); // ack registrato
  c.ws.close();
  await sleep(200);
  const b = await api('POST', '/api/v1/events/test', { type: 'raid', displayName: 'PersistB', idempotencyKey: `persist-b-${run}` });
  await sleep(500); // consegna al sottoscrittore durevole completata
  writeFileSync(stateFile, JSON.stringify({ token, lastSeq, a: a.body.event.id, b: b.body.event.id, run }));
  ok(`stato salvato: overlay collegato fino a seq ${lastSeq}, evento B inviato con overlay scollegato`);
} else {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  const list = await api('GET', '/api/v1/events?limit=200');
  const ids = new Set(list.body.map((e) => e.id));
  if (!ids.has(st.a) || !ids.has(st.b)) fail('eventi persi dopo il riavvio');
  ok('eventi A e B presenti nel database dopo il riavvio');
  const c = overlay(st.token, st.lastSeq);
  await c.ready;
  if (!(await until(() => c.welcome))) fail('welcome dopo il riavvio');
  if (!(await until(() => c.events.length >= 1))) fail('evento B non recuperato');
  await sleep(500);
  const got = c.events.map((e) => e.payload.eventId);
  if (got.length !== 1 || got[0] !== st.b) fail(`recupero errato: ricevuti ${JSON.stringify(got)}`);
  ok(`overlay ricollegato: recuperato solo l'evento perso (seq ${c.events[0].seq}), nessun duplicato`);
  const dup = await api('POST', '/api/v1/events/test', { type: 'follow', displayName: 'PersistA', idempotencyKey: `persist-a-${st.run}` });
  if (dup.status !== 200 || !dup.body.duplicate) fail('deduplicazione non persistente');
  ok('deduplicazione persistente dopo il riavvio');
  c.ws.close();
  console.log('Verifica di persistenza superata');
}
