import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { AdminServerMessage } from '@streamforge/shared';
import { MESSAGE_CAPABILITY } from '../src/api/admin-hub.ts';
import { registeredRoutes } from '../src/api/http.ts';
import { join } from 'node:path';
import { AUDIT_MIGRATIONS, AuditLog } from '../src/core/audit.ts';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { createLogger } from '../src/core/logger.ts';
import { AUTH_MIGRATIONS, type AuthError, AuthService } from '../src/modules/auth/service.ts';
import { ADMIN_PASSWORD, LogCapture, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Correzioni di sicurezza della 0.3.0 (SR-03…SR-10, F-01). Ogni test riproduce la condizione
// trovata nell'audit e verifica che ora sia corretta.

function adminSocket(s: TestServer, sess: Session): Promise<{ ws: WebSocket; got: AdminServerMessage[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${s.wsBase}/ws/admin`, { headers: { cookie: sess.cookie, origin: s.base } });
    const got: AdminServerMessage[] = [];
    ws.on('message', (d) => got.push(JSON.parse(String(d)) as AdminServerMessage));
    ws.once('open', () => resolve({ ws, got }));
    ws.once('error', reject);
  });
}

let s: TestServer;
let owner: Session;
beforeAll(async () => {
  s = await startServer();
  owner = await login(s.base);
});
afterAll(async () => {
  await s.close();
  cleanup(s.dataDir);
});

describe('SR-03: canale live della dashboard filtrato per capability', () => {
  it('ogni tipo di messaggio ha una capability (o nessun dato)', () => {
    // La tabella è controllata dal compilatore (satisfies); qui si verifica solo che il ping sia l'unica eccezione.
    expect(Object.entries(MESSAGE_CAPABILITY).filter(([, c]) => c === null).map(([t]) => t)).toEqual(['ping']);
  });

  it('il moderatore non riceve ciò che non può leggere; il cambio di ruolo vale subito', async () => {
    const u = await call<{ id: string }>(s.base, owner, 'POST', '/api/v1/auth/users', { username: 'moderatore1', password: 'Moderatore-di-prova-9876', role: 'moderator' });
    expect(u.status).toBe(201);
    const mod = await login(s.base, 'moderatore1', 'Moderatore-di-prova-9876');
    const o = await adminSocket(s, owner);
    const m = await adminSocket(s, mod);
    const bridge: AdminServerMessage = { type: 'bridge', command: { op: 'notify', params: { title: 't' } } };
    const ev: AdminServerMessage = { type: 'delivery_stats', stats: { pending: 0, processing: 0, dead: 0, done24h: 42 } };
    s.sf.ctx.adminHub.broadcast(bridge);
    s.sf.ctx.adminHub.broadcast(ev);
    await waitUntil(() => o.got.filter((x) => x.type !== 'ping').length >= 2 && m.got.some((x) => x.type === 'delivery_stats'));
    expect(o.got.map((x) => x.type)).toEqual(expect.arrayContaining(['bridge', 'delivery_stats']));
    // Il moderatore non ha bridge:use (come per la REST /api/v1/bridge/*).
    expect(m.got.map((x) => x.type)).not.toContain('bridge');
    expect((await call(s.base, mod, 'POST', '/api/v1/bridge/heartbeat', { features: [] })).status).toBe(403);

    // Promosso ad amministratore: riceve subito i comandi del bridge, senza riconnettersi.
    expect((await call(s.base, owner, 'PATCH', `/api/v1/auth/users/${u.body.id}`, { role: 'admin' })).status).toBe(200);
    s.sf.ctx.adminHub.broadcast(bridge);
    await waitUntil(() => m.got.some((x) => x.type === 'bridge'));
    // E tornato moderatore li perde di nuovo.
    expect((await call(s.base, owner, 'PATCH', `/api/v1/auth/users/${u.body.id}`, { role: 'moderator' })).status).toBe(200);
    const before = m.got.length;
    s.sf.ctx.adminHub.broadcast(bridge);
    s.sf.ctx.adminHub.broadcast(ev);
    await waitUntil(() => m.got.length > before);
    expect(m.got.slice(before).map((x) => x.type)).toEqual(['delivery_stats']);
    o.ws.close();
    m.ws.close();
  });
});

describe('SR-05: limite di frequenza anche su /ws/ext', () => {
  const extSocket = async (key: string) => {
    const ws = new WebSocket(`${s.wsBase}/ws/ext`);
    const msgs: Record<string, unknown>[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d)) as Record<string, unknown>));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', key }));
    await waitUntil(() => msgs.some((m) => m.type === 'welcome'));
    return { ws, msgs };
  };

  it('stesso limite dell\'HTTP (120/min) per chiave, condiviso tra i socket; altre chiavi non toccate', async () => {
    const k = await call<{ key: string }>(s.base, owner, 'POST', '/api/v1/extapi/keys', { name: 'ws-limite', scopes: ['events:write'] });
    const k2 = await call<{ key: string }>(s.base, owner, 'POST', '/api/v1/extapi/keys', { name: 'ws-altra', scopes: ['events:write'] });
    const a = await extSocket(k.body.key);
    const b = await extSocket(k.body.key);
    // 125 eventi dalla stessa chiave su due socket: 120 accettati, 5 rifiutati.
    for (let i = 0; i < 125; i++) (i % 2 ? a : b).ws.send(JSON.stringify({ type: 'request', id: `r${i}`, method: 'publish', params: { name: 'raffica', data: { i } } }));
    const responses = () => [...a.msgs, ...b.msgs].filter((m) => m.type === 'response');
    await waitUntil(() => responses().length === 125, 5000);
    expect(responses().filter((m) => m.ok === true)).toHaveLength(120);
    const limited = responses().filter((m) => m.ok === false);
    expect(limited).toHaveLength(5);
    expect(limited.every((m) => m.code === 'rate_limited')).toBe(true);
    // Il socket resta aperto (il client può riprovare dopo) e un'altra chiave non è limitata.
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    const c = await extSocket(k2.body.key);
    c.ws.send(JSON.stringify({ type: 'request', id: 'x', method: 'publish', params: { name: 'altra' } }));
    await waitUntil(() => c.msgs.some((m) => m.id === 'x'));
    expect(c.msgs.find((m) => m.id === 'x')).toMatchObject({ ok: true });
    for (const x of [a, b, c]) x.ws.close();
  });
});

describe('SR-06: tentativi di accesso falliti, memoria limitata', () => {
  it('voci scadute eliminate col tempo; blocco attivo mai eliminato; il blocco funziona come prima', async () => {
    const dir = tempDir('sf-sr06-');
    const db = new Database(join(dir, 'db.sqlite'));
    await migrate(db, [...AUDIT_MIGRATIONS, ...AUTH_MIGRATIONS], join(dir, 'bk'));
    const clock = { t: 1_000_000 };
    const auth = new AuthService(db, new AuditLog(db), createLogger({ level: 'silent', destination: new LogCapture() }), () => clock.t);
    await auth.bootstrapFromEnv('owner', 'Password-di-prova-1234');
    const fail = (u: string, ip = '10.0.0.1') => auth.login(u, 'sbagliata', ip, null).then(() => 'ok', (e: AuthError) => e.code);

    // Blocco dopo 5 errori, invariato.
    for (let i = 0; i < 4; i++) expect(await fail('owner')).toBe('invalid_credentials');
    expect(await fail('owner')).toBe('locked');
    expect(await auth.login('owner', 'Password-di-prova-1234', '10.0.0.1', null).then(() => 'ok', (e: AuthError) => e.code)).toBe('locked');
    // Molti nomi diversi da altri IP: voci in memoria.
    for (let i = 0; i < 50; i++) await fail(`utente${i}`, `10.0.1.${i}`);
    expect(auth.failureEntries).toBe(51);

    // Dopo il blocco (5 min) ma prima di un'ora: il conteggio resta, un nuovo errore riblocca subito.
    clock.t += 6 * 60_000;
    expect(await fail('owner')).toBe('locked');
    expect(auth.failureEntries).toBe(51);

    // Oltre un'ora senza errori: le 50 voci vecchie si eliminano al primo nuovo errore; resta il blocco recente.
    clock.t += 58 * 60_000;
    await fail('nuovo', '10.0.2.1');
    expect(auth.failureEntries).toBe(2);
    // Un'ora dopo anche il blocco scaduto (e «nuovo») si elimina: resta solo l'ultimo errore.
    clock.t += 61 * 60_000;
    await fail('altro', '10.0.2.2');
    expect(auth.failureEntries).toBe(1);
    expect(await auth.login('owner', 'Password-di-prova-1234', '10.0.0.1', null).then(() => 'ok', (e: AuthError) => e.code)).toBe('ok');
    db.close();
    cleanup(dir);
  });

  it('oltre il massimo si eliminano le voci più vecchie non bloccate, mai un blocco attivo', async () => {
    const dir = tempDir('sf-sr06b-');
    const db = new Database(join(dir, 'db.sqlite'));
    await migrate(db, [...AUDIT_MIGRATIONS, ...AUTH_MIGRATIONS], join(dir, 'bk'));
    const clock = { t: 1_000_000 };
    const auth = new AuthService(db, new AuditLog(db), createLogger({ level: 'silent', destination: new LogCapture() }), () => clock.t);
    await auth.bootstrapFromEnv('owner', 'Password-di-prova-1234');
    const fail = (u: string, ip: string) => auth.login(u, 'x', ip, null).then(() => 'ok', (e: AuthError) => e.code);
    for (let i = 0; i < 5; i++) await fail('owner', '10.9.9.9'); // blocco attivo, voce più vecchia
    expect(await fail('owner', '10.9.9.9')).toBe('locked');
    // La verifica della password costa: si riempie la mappa direttamente oltre il massimo.
    const map = (auth as unknown as { failures: Map<string, { n: number; until: number; last: number }> }).failures;
    for (let i = 0; i < 10_050; i++) map.set(`riempi${i}|1.1.1.1`, { n: 1, until: 0, last: clock.t });
    await fail('ultimo', '10.0.0.9');
    expect(auth.failureEntries).toBe(10_000);
    expect(await fail('owner', '10.9.9.9')).toBe('locked');
    db.close();
    cleanup(dir);
  });
});

describe('SR-08: rotte delle integrazioni spente non raggiungibili con percorsi codificati', () => {
  const OFF = /^\/api\/v1\/(integrations\/(twitch|youtube|obs)|bridge\/)/;
  /** Varianti dello stesso percorso: semplice, una lettera codificata, tutte le lettere del segmento codificate, maiuscole nell'escape. */
  const variants = (url: string) => {
    const seg = url.split('/')[url.startsWith('/api/v1/bridge/') ? 3 : 4]!;
    const enc1 = '%' + seg.charCodeAt(0).toString(16) + seg.slice(1);
    const encAll = [...seg].map((c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()).join('');
    return [url, url.replace(`/${seg}`, `/${enc1}`), url.replace(`/${seg}`, `/${encAll}`)];
  };
  const routesOf = (srv: TestServer) => registeredRoutes(srv.sf.app).filter((r) => OFF.test(r.url) && r.method !== 'HEAD');

  it('moduli spenti: ogni rotta, in ogni forma, risponde 404 module_disabled', async () => {
    process.env.STREAMFORGE_DISABLED_MODULES = 'twitch,youtube,obs,bridge';
    const off = await startServer().finally(() => delete process.env.STREAMFORGE_DISABLED_MODULES);
    try {
      const sess = await login(off.base);
      const routes = routesOf(off);
      // Le rotte esistono (registrate), ma sono spente.
      expect(routes.length).toBeGreaterThanOrEqual(12);
      for (const r of routes)
        for (const u of variants(r.url)) {
          const res = await call<{ error?: string }>(off.base, sess, r.method, u, r.method === 'GET' ? undefined : {});
          expect(res.status, `${r.method} ${u}`).toBe(404);
        }
    } finally {
      await off.close();
      cleanup(off.dataDir);
    }
  });

  it('moduli accesi: nessuna rotta bloccata per errore', async () => {
    const routes = routesOf(s);
    expect(routes.length).toBeGreaterThanOrEqual(12);
    for (const r of routes) {
      const res = await call<{ error?: string }>(s.base, owner, r.method, r.url, r.method === 'GET' ? undefined : {});
      expect(res.body?.error, `${r.method} ${r.url}`).not.toBe('module_disabled');
    }
  });
});

describe('SR-10: scaricare il backup richiede di nuovo la password', () => {
  const post = (body?: unknown) =>
    fetch(`${s.base}/api/v1/backup`, { method: 'POST', headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it('senza password 400, password sbagliata 403 (nessun file), password giusta 200 e audit', async () => {
    const before = s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.created'")!.n;
    const none = await post();
    expect(none.status).toBe(400);
    expect(none.headers.get('content-disposition')).toBeNull();
    const wrong = await post({ password: 'non-è-questa' });
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { error: string }).error).toBe('wrong_password');
    expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.created'")!.n).toBe(before);
    const ok = await post({ password: ADMIN_PASSWORD });
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).subarray(0, 5).toString()).toBe('SFBAK');
    expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.created'")!.n).toBe(before + 1);
    // La password di conferma non compare nel registro.
    expect(JSON.stringify(s.sf.ctx.db.all('SELECT details FROM audit_log'))).not.toContain(ADMIN_PASSWORD);
  });
});

describe('SR-10: autorizzazione, input non validi, tentativi ripetuti e log', () => {
  const backupReq = (headers: Record<string, string>, body?: string) => fetch(`${s.base}/api/v1/backup`, { method: 'POST', headers, ...(body === undefined ? {} : { body }) });
  const json = { 'content-type': 'application/json' };
  const auth = (sess: Session) => ({ cookie: sess.cookie, 'x-csrf-token': sess.csrf });
  const created = () => s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.created'")!.n;
  const tried: string[] = [];

  it('autenticazione prima della validazione: senza sessione 401, senza CSRF 403, ruolo senza security:manage 403', async () => {
    const before = created();
    for (const body of [undefined, '{}', JSON.stringify({ password: ADMIN_PASSWORD })]) {
      const r = await backupReq(body === undefined ? {} : json, body);
      expect(r.status, `senza sessione, corpo ${body}`).toBe(401);
      expect(r.headers.get('content-disposition')).toBeNull();
    }
    const noCsrf = await backupReq({ ...json, cookie: owner.cookie }, JSON.stringify({ password: ADMIN_PASSWORD }));
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.headers.get('content-disposition')).toBeNull();
    // Amministratore e moderatore, con la propria password giusta: niente backup (serve security:manage).
    for (const [username, role] of [['sr10admin', 'admin'], ['sr10mod', 'moderator']] as const) {
      const pw = `Sr10-${role}-password-4821`;
      tried.push(pw);
      expect((await call(s.base, owner, 'POST', '/api/v1/auth/users', { username, password: pw, role })).status).toBe(201);
      const sess = await login(s.base, username, pw);
      const r = await backupReq({ ...json, ...auth(sess) }, JSON.stringify({ password: pw }));
      expect(r.status, role).toBe(403);
      expect(r.headers.get('content-disposition')).toBeNull();
    }
    expect(created()).toBe(before);
  });

  it('input non validi: rifiutati senza file e senza eco della password', async () => {
    const before = created();
    const long = 'x'.repeat(257);
    tried.push(long);
    // Il numero diventa la stringa «12345» (coerceTypes del server, uguale per tutte le rotte):
    // è una password sbagliata, quindi 403 senza file.
    const cases: [string, string, number][] = [
      ['vuota', JSON.stringify({ password: '' }), 400],
      ['troppo lunga', JSON.stringify({ password: long }), 400],
      ['campo in più', JSON.stringify({ password: ADMIN_PASSWORD, extra: 1 }), 400],
      ['JSON non valido', '{"password": "Sr10-json-rotto', 400],
      ['corpo non oggetto', JSON.stringify(ADMIN_PASSWORD), 400],
      ['tipo sbagliato', JSON.stringify({ password: 12345 }), 403],
    ];
    for (const [name, body, status] of cases) {
      const r = await backupReq({ ...json, ...auth(owner) }, body);
      expect(r.status, name).toBe(status);
      expect(r.headers.get('content-disposition'), name).toBeNull();
      const text = await r.text();
      expect(text, name).not.toContain(ADMIN_PASSWORD);
      expect(text, name).not.toContain('xxxxxxxxxx');
      expect(text, name).not.toContain('Sr10-json-rotto');
    }
    expect(created()).toBe(before);
  });

  it('password sbagliata: 403 generico, poi limite di 10 tentativi al minuto (429 anche con la password giusta)', async () => {
    // Server dedicato: il limite per indirizzo non deve toccare gli altri test.
    const t = await startServer();
    try {
      const o = await login(t.base);
      const post = (password: string) => fetch(`${t.base}/api/v1/backup`, { method: 'POST', headers: { ...json, ...auth(o) }, body: JSON.stringify({ password }) });
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) {
        const wrong = `Sr10-sbagliata-${i}-tentativo`;
        const r = await post(wrong);
        statuses.push(r.status);
        const text = await r.text();
        expect(text).not.toContain(wrong);
        if (r.status === 403) expect(JSON.parse(text)).toMatchObject({ error: 'wrong_password' });
      }
      expect(statuses).toEqual(Array(10).fill(403));
      const blocked = await post(ADMIN_PASSWORD);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('content-disposition')).toBeNull();
      expect(t.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.created'")!.n).toBe(0);
      // Nessuna password (sbagliata o giusta) nei log del server, nel registro di audit o nelle risposte.
      expect(t.logs.text.length).toBeGreaterThan(0);
      for (let i = 0; i < 10; i++) expect(t.logs.text).not.toContain(`Sr10-sbagliata-${i}-tentativo`);
      expect(t.logs.text).not.toContain(ADMIN_PASSWORD);
      expect(JSON.stringify(t.sf.ctx.db.all('SELECT * FROM audit_log'))).not.toContain('Sr10-sbagliata');
    } finally {
      await t.close();
      cleanup(t.dataDir);
    }
  });

  it('nessuna password provata compare nei log o nel registro di audit di questo server', () => {
    expect(s.logs.text.length).toBeGreaterThan(0);
    for (const pw of [ADMIN_PASSWORD, ...tried, 'non-è-questa', 'Sr10-json-rotto']) {
      expect(s.logs.text, pw.slice(0, 12)).not.toContain(pw);
      expect(JSON.stringify(s.sf.ctx.db.all('SELECT * FROM audit_log')), pw.slice(0, 12)).not.toContain(pw);
    }
  });
});

describe('SR-04: rete locale ammessa, ma non StreamForge stesso', () => {
  it('net.fetch verso il server (loopback) bloccato anche con «Consenti richieste verso la rete locale»', async () => {
    expect((await call(s.base, owner, 'PUT', '/api/v1/automation/settings', { allowPrivateNetwork: true })).status).toBe(200);
    try {
      const node = (url: string) => ({ id: `f${url.length}`, type: 'net.fetch', enabled: true, params: { url, into: 'r' } });
      const a = await call<{ id: string }>(s.base, owner, 'POST', '/api/v1/automation/actions', { name: 'Fetch interno', queueId: 'default', onError: 'continue', subActions: [node(`${s.base}/api/v1/auth/status`), node(s.base.replace('127.0.0.1', 'localhost') + '/healthz')], triggers: [] });
      expect(a.status, JSON.stringify(a.body)).toBe(201);
      expect((await call(s.base, owner, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, { args: {} })).status).toBeLessThan(300);
      const run = () => s.sf.ctx.db.get<{ status: string; log: string | null }>('SELECT status, log FROM automation_runs WHERE action_id = ? ORDER BY rowid DESC LIMIT 1', [a.body.id]);
      await waitUntil(() => ['done', 'failed'].includes(run()?.status ?? ''), 5000);
      const log = run()!.log ?? '';
      expect(log.match(/\(loopback\) bloccato anche con la rete locale ammessa/g)?.length).toBe(2);
      expect(log).not.toContain('attiva la rete locale');
    } finally {
      await call(s.base, owner, 'PUT', '/api/v1/automation/settings', { allowPrivateNetwork: false });
    }
  });
});
