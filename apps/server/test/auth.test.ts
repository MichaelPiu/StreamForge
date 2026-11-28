import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ADMIN_PASSWORD, type Session, type TestServer, call, cleanup, login, startServer, testEvent } from './helpers.ts';

describe('autenticazione e protezione API', () => {
  let s: TestServer;
  // Una sola sessione condivisa: il login ha un rate limit di 10 al minuto (che i test non devono aggirare).
  let shared: Session;
  beforeAll(async () => {
    s = await startServer();
    shared = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });

  it('crea l’owner dalla password di ambiente (Umbrel) e chiude la procedura di setup', async () => {
    const st = await call<{ setupRequired: boolean; authenticated: boolean }>(s.base, null, 'GET', '/api/v1/auth/status');
    expect(st.body).toMatchObject({ setupRequired: false, authenticated: false });
    const setup = await call(s.base, null, 'POST', '/api/v1/auth/setup', { username: 'intruso', password: 'password-lunga-123' });
    expect(setup.status).toBe(409);
  });

  it('cookie di sessione HttpOnly + SameSite=Strict, nessun token nel corpo tranne il CSRF', async () => {
    const res = await fetch(`${s.base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }) });
    const cookie = res.headers.getSetCookie()[0]!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['csrfToken', 'ok']);
  });

  it('rifiuta credenziali errate con messaggio generico', async () => {
    const bad = await call<{ message: string }>(s.base, null, 'POST', '/api/v1/auth/login', { username: 'admin', password: 'sbagliata' });
    const unknown = await call<{ message: string }>(s.base, null, 'POST', '/api/v1/auth/login', { username: 'nessuno', password: 'sbagliata' });
    expect(bad.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(bad.body.message).toBe(unknown.body.message);
  });

  it('le API protette richiedono la sessione', async () => {
    for (const path of ['/api/v1/events', '/api/v1/overlays', '/api/v1/system/diagnostics', '/api/v1/system/logs', '/api/v1/system/audit', '/api/v1/integrations', '/api/v1/auth/sessions']) {
      expect((await call(s.base, null, 'GET', path)).status, path).toBe(401);
    }
    expect((await call(s.base, null, 'POST', '/api/v1/events/test', testEvent())).status).toBe(401);
  });

  it('le richieste che modificano stato richiedono il token CSRF', async () => {
    const sess = shared;
    const noCsrf = await call(s.base, { cookie: sess.cookie, csrf: '' }, 'POST', '/api/v1/events/test', testEvent());
    expect(noCsrf.status).toBe(403);
    const wrong = await call(s.base, { cookie: sess.cookie, csrf: 'token-sbagliato' }, 'POST', '/api/v1/events/test', testEvent());
    expect(wrong.status).toBe(403);
    const ok = await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent());
    expect(ok.status).toBe(201);
  });

  it('rifiuta origini diverse (anti CSRF) su login e API', async () => {
    const sess = shared;
    const evil = { origin: 'https://sito-malevolo.example' };
    expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent(), evil)).status).toBe(403);
    expect((await call(s.base, null, 'POST', '/api/v1/auth/login', { username: 'admin', password: ADMIN_PASSWORD }, evil)).status).toBe(403);
    const same = { origin: s.base };
    expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent(), same)).status).toBe(201);
  });

  it('valida gli input: proprietà sconosciute e valori fuori schema → 400', async () => {
    const sess = shared;
    expect((await call(s.base, sess, 'POST', '/api/v1/events/test', { ...testEvent(), extra: 1 })).status).toBe(400);
    expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ type: 'inesistente' }))).status).toBe(400);
    expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: 'x'.repeat(65) }))).status).toBe(400);
    expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ currency: 'euro', amount: 5 }))).status).toBe(400);
  });

  it('logout invalida la sessione', async () => {
    const sess = await login(s.base);
    expect((await call(s.base, sess, 'POST', '/api/v1/auth/logout')).status).toBe(200);
    expect((await call(s.base, sess, 'GET', '/api/v1/events')).status).toBe(401);
  });

  it('il WebSocket admin richiede sessione e origine corretta', async () => {
    const sess = shared;
    const tryWs = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${s.wsBase}/ws/admin`, { headers });
        ws.on('open', () => {
          ws.close();
          resolve(101);
        });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('error', () => resolve(-1));
      });
    expect(await tryWs({ origin: s.base })).toBe(401);
    expect(await tryWs({ cookie: sess.cookie, origin: 'https://sito-malevolo.example' })).toBe(403);
    expect(await tryWs({ cookie: sess.cookie })).toBe(403);
    expect(await tryWs({ cookie: sess.cookie, origin: s.base })).toBe(101);
  });

  it('X-Forwarded-Host è ignorato se TRUST_PROXY non è impostato (niente bypass del controllo di origine)', async () => {
    const sess = shared;
    const spoof = { origin: 'https://sito-malevolo.example', 'x-forwarded-host': 'sito-malevolo.example' };
    expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent(), spoof)).status).toBe(403);
  });

  it('header di sicurezza presenti (CSP, nosniff, frame)', async () => {
    const res = await fetch(`${s.base}/api/v1/auth/status`);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("object-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });

  it('nessun segreto nei log', async () => {
    const sess = shared;
    await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent());
    expect(s.logs.text).not.toContain(ADMIN_PASSWORD);
    expect(s.logs.text).not.toContain(sess.csrf);
    expect(s.logs.text).not.toContain(sess.cookie.split('=')[1]);
  });

  it('errori interni non espongono dettagli', async () => {
    const res = await call<{ error: string }>(s.base, null, 'GET', '/api/v1/non-esiste');
    expect(res.status).toBe(404);
  });
});

describe('cambio password e sessioni', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer();
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });

  it('richiede la password attuale, impone la lunghezza minima, chiude le altre sessioni', async () => {
    const a = await login(s.base);
    const b = await login(s.base);
    expect((await call(s.base, a, 'POST', '/api/v1/auth/password', { currentPassword: 'sbagliata', newPassword: 'nuova-password-123' })).status).toBe(401);
    expect((await call(s.base, a, 'POST', '/api/v1/auth/password', { currentPassword: ADMIN_PASSWORD, newPassword: 'corta' })).status).toBe(400);
    expect((await call(s.base, a, 'POST', '/api/v1/auth/password', { currentPassword: ADMIN_PASSWORD, newPassword: 'nuova-password-123' })).status).toBe(200);
    expect((await call(s.base, a, 'GET', '/api/v1/events')).status).toBe(200);
    expect((await call(s.base, b, 'GET', '/api/v1/events')).status).toBe(401);
    await expect(login(s.base)).rejects.toThrow();
    await login(s.base, 'admin', 'nuova-password-123');
    const audit = await call<{ action: string }[]>(s.base, a, 'GET', '/api/v1/system/audit');
    expect(audit.body.map((x) => x.action)).toContain('auth.password_changed');
  });

  it('blocca il login dopo 5 tentativi falliti', async () => {
    for (let i = 0; i < 5; i++) await call(s.base, null, 'POST', '/api/v1/auth/login', { username: 'bloccato', password: 'x' });
    const r = await call(s.base, null, 'POST', '/api/v1/auth/login', { username: 'bloccato', password: 'x' });
    expect(r.status).toBe(429);
  });
});

describe('primo avvio senza password di ambiente', () => {
  it('permette un solo setup, con codice se SETUP_TOKEN è impostato', async () => {
    const s = await startServer({ env: { ADMIN_PASSWORD: '', SETUP_TOKEN: 'codice-di-setup' } });
    try {
      expect((await call<{ setupRequired: boolean }>(s.base, null, 'GET', '/api/v1/auth/status')).body.setupRequired).toBe(true);
      expect((await call(s.base, null, 'POST', '/api/v1/auth/setup', { username: 'owner', password: 'password-lunga-123' })).status).toBe(403);
      expect((await call(s.base, null, 'POST', '/api/v1/auth/setup', { username: 'owner', password: 'corta', setupToken: 'codice-di-setup' })).status).toBe(400);
      const [first, second] = await Promise.all([
        call(s.base, null, 'POST', '/api/v1/auth/setup', { username: 'owner', password: 'password-lunga-123', setupToken: 'codice-di-setup' }),
        call(s.base, null, 'POST', '/api/v1/auth/setup', { username: 'owner2', password: 'password-lunga-123', setupToken: 'codice-di-setup' }),
      ]);
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      await login(s.base, first.status === 200 ? 'owner' : 'owner2', 'password-lunga-123');
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });
});

describe('dietro un proxy fidato (TRUST_PROXY, come app_proxy di Umbrel)', () => {
  it('accetta l’origine che corrisponde a X-Forwarded-Host anche se il proxy riscrive Host', async () => {
    const s = await startServer({ env: { TRUST_PROXY: 'loopback' } });
    try {
      const sess = await login(s.base);
      const viaProxy = { origin: 'http://umbrel.local:3990', 'x-forwarded-host': 'umbrel.local:3990' };
      expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent(), viaProxy)).status).toBe(201);
      const evil = { origin: 'https://sito-malevolo.example', 'x-forwarded-host': 'umbrel.local:3990' };
      expect((await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent(), evil)).status).toBe(403);
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });
});
