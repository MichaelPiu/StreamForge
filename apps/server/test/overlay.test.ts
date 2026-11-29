import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { OVERLAY_CLOSE, OVERLAY_PROTOCOL_VERSION, type OverlayDto, type OverlayEventPayload } from '@streamforge/shared';
import { OverlayConnection, type ConnectionState } from '../../overlay/src/connection.ts';
import { RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer, testEvent, tempDir, waitUntil } from './helpers.ts';

const tokenOf = (url: string) => url.split('/').pop()!;

async function createOverlay(s: TestServer, sess: Session, name = 'Overlay test') {
  const r = await call<OverlayDto>(s.base, sess, 'POST', '/api/v1/overlays', { name });
  expect(r.status).toBe(201);
  return r.body;
}

async function hello(s: TestServer, token: string, lastSeq: number | null = null) {
  const c = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
  await c.opened();
  c.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token, lastSeq });
  return c;
}

class MemStorage {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
}

describe('overlay: token e protocollo', () => {
  let s: TestServer;
  let sess: Session;
  beforeAll(async () => {
    s = await startServer();
    sess = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });

  it('crea un overlay con URL univoco; il token è salvato cifrato e come hash, mai in chiaro', async () => {
    const o = await createOverlay(s, sess);
    expect(o.url).toMatch(new RegExp(`^${s.base}/overlay/events/[A-Za-z0-9_-]{43}$`));
    const token = tokenOf(o.url!);
    const row = s.sf.ctx.db.get<{ token_hash: string; token_enc: string }>('SELECT token_hash, token_enc FROM overlay_tokens WHERE overlay_id = ?', [o.id])!;
    expect(row.token_hash).not.toContain(token);
    expect(row.token_enc).not.toContain(token);
    // La lista restituisce lo stesso URL (il token è decifrato per l'amministratore).
    const list = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
    expect(list.body.find((x) => x.id === o.id)?.url).toBe(o.url);
  });

  it('serve la pagina overlay senza login (OBS non può autenticarsi)', async () => {
    const o = await createOverlay(s, sess);
    const res = await fetch(o.url!);
    // In test l'interfaccia web non è compilata: conta solo che la rotta non richieda sessione.
    expect(res.status).not.toBe(401);
  });

  it('token non valido → chiusura 4401; nessun hello → chiusura per timeout', async () => {
    const bad = await hello(s, 'x'.repeat(43));
    await bad.waitFor((c) => c.closed !== null);
    expect(bad.closed!.code).toBe(OVERLAY_CLOSE.invalidToken);
    expect(bad.messages[0]).toMatchObject({ type: 'error', code: 'invalid_token' });

    const silent = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
    await silent.opened();
    await silent.waitFor((c) => c.closed !== null, 7000);
    expect(silent.closed!.code).toBe(OVERLAY_CLOSE.protocol);
  });

  it('versione di protocollo diversa → errore esplicito', async () => {
    const o = await createOverlay(s, sess);
    const c = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
    await c.opened();
    c.send({ type: 'hello', protocol: 999, token: tokenOf(o.url!), lastSeq: null });
    await c.waitFor((x) => x.closed !== null);
    expect(c.closed!.code).toBe(OVERLAY_CLOSE.protocol);
  });

  it('riceve un evento di test, risponde all’ack e lo registra', async () => {
    const o = await createOverlay(s, sess);
    const c = await hello(s, tokenOf(o.url!));
    await c.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
    const r = await call<{ event: { id: string } }>(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ type: 'donation', displayName: '<img src=x onerror=alert(1)>', amount: 50, currency: 'EUR', message: 'ciao' }));
    await c.waitFor((x) => x.events().length === 1);
    const ev = c.events()[0]!;
    expect(ev.payload).toMatchObject({ eventId: r.body.event.id, type: 'donation', amount: { value: 50, currency: 'EUR' }, message: 'ciao', test: true, platform: 'system' });
    // Il testo arriva come dato: l'overlay lo inserisce con textContent (vedi apps/overlay/src/main.ts).
    expect(ev.payload.displayName).toBe('<img src=x onerror=alert(1)>');
    c.send({ type: 'ack', seq: ev.seq });
    await waitUntil(() => s.sf.ctx.db.get<{ acked_at: number | null }>('SELECT acked_at FROM overlay_messages WHERE seq = ?', [ev.seq])?.acked_at != null);
    c.close();
  });

  it('resume: dopo una disconnessione rimanda gli eventi persi, senza duplicati', async () => {
    const o = await createOverlay(s, sess);
    const token = tokenOf(o.url!);
    const c1 = await hello(s, token);
    await c1.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
    await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: 'Uno' }));
    await c1.waitFor((x) => x.events().length === 1);
    const lastSeq = c1.events()[0]!.seq;
    c1.close();
    await c1.waitFor((x) => x.closed !== null);

    // Eventi arrivati mentre l'overlay era scollegato.
    await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: 'Due' }));
    await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: 'Tre' }));
    await waitUntil(() => s.sf.ctx.bus.stats().pending === 0);

    const c2 = await hello(s, token, lastSeq);
    await c2.waitFor((x) => x.events().length === 2);
    expect(c2.messages[0]).toMatchObject({ type: 'welcome', replayed: 2 });
    expect(c2.events().map((e) => e.payload.displayName)).toEqual(['Due', 'Tre']);

    // Primo collegamento (lastSeq null): nessuna riproduzione di eventi vecchi.
    const c3 = await hello(s, token, null);
    await c3.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
    await new Promise((r) => setTimeout(r, 100));
    expect(c3.events()).toHaveLength(0);
    c2.close();
    c3.close();
  });

  it('lo stesso evento inviato due volte (idempotency key) arriva una volta sola', async () => {
    const o = await createOverlay(s, sess);
    const c = await hello(s, tokenOf(o.url!));
    await c.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
    const ev = testEvent({ displayName: 'Doppio' });
    const a = await call(s.base, sess, 'POST', '/api/v1/events/test', ev);
    const b = await call<{ duplicate: boolean }>(s.base, sess, 'POST', '/api/v1/events/test', ev);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.duplicate).toBe(true);
    await c.waitFor((x) => x.events().length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(c.events()).toHaveLength(1);
    c.close();
  });

  it('rigenerare il token chiude le connessioni aperte e invalida il vecchio URL', async () => {
    const o = await createOverlay(s, sess);
    const old = tokenOf(o.url!);
    const c = await hello(s, old);
    await c.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
    const r = await call<{ url: string }>(s.base, sess, 'POST', `/api/v1/overlays/${o.id}/regenerate`);
    expect(tokenOf(r.body.url)).not.toBe(old);
    await c.waitFor((x) => x.closed !== null);
    expect(c.closed!.code).toBe(OVERLAY_CLOSE.revoked);

    const again = await hello(s, old);
    await again.waitFor((x) => x.closed !== null);
    expect(again.closed!.code).toBe(OVERLAY_CLOSE.revoked);

    const fresh = await hello(s, tokenOf(r.body.url));
    await fresh.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
    fresh.close();
  });

  it('revoca: nessun URL valido finché non se ne genera uno nuovo; tutto finisce nell’audit log', async () => {
    const o = await createOverlay(s, sess);
    expect((await call(s.base, sess, 'POST', `/api/v1/overlays/${o.id}/revoke`)).status).toBe(200);
    const list = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
    expect(list.body.find((x) => x.id === o.id)?.url).toBeNull();
    const c = await hello(s, tokenOf(o.url!));
    await c.waitFor((x) => x.closed !== null);
    expect(c.closed!.code).toBe(OVERLAY_CLOSE.revoked);
    const audit = await call<{ action: string; target: string }[]>(s.base, sess, 'GET', '/api/v1/system/audit');
    expect(audit.body.some((a) => a.action === 'overlay.token_revoked' && a.target === o.id)).toBe(true);
  });

  it('le API overlay richiedono sessione e CSRF', async () => {
    expect((await call(s.base, null, 'POST', '/api/v1/overlays', { name: 'x' })).status).toBe(401);
    expect((await call(s.base, { cookie: sess.cookie, csrf: '' }, 'POST', '/api/v1/overlays', { name: 'x' })).status).toBe(403);
  });
});

describe('overlay: client reale con riconnessione automatica', () => {
  it('si riconnette da solo dopo il riavvio del server e recupera gli eventi persi', async () => {
    const dataDir = tempDir();
    let s = await startServer({ dataDir });
    const port = Number(new URL(s.base).port);
    try {
      const sess = await login(s.base);
      const o = await createOverlay(s, sess);
      const shown: OverlayEventPayload[] = [];
      const states: ConnectionState[] = [];
      const storage = new MemStorage();
      const conn = new OverlayConnection({
        url: `${s.wsBase}/ws/overlay`,
        token: tokenOf(o.url!),
        storage,
        WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
        minDelayMs: 100,
        maxDelayMs: 400,
        onEvent: (p) => void shown.push(p as OverlayEventPayload),
        onState: (st) => states.push(st),
      });
      conn.start();
      await waitUntil(() => conn.state === 'open');

      await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: 'Prima' }));
      await waitUntil(() => shown.length === 1);

      // Il server si spegne (aggiornamento Umbrel, riavvio, crash).
      await s.close();
      await waitUntil(() => conn.state === 'reconnecting');

      // Il server riparte sullo stesso volume dati e la stessa porta.
      s = await startServer({ dataDir, port });
      await waitUntil(() => conn.state === 'open', 5000);
      expect(conn.stats.reconnects).toBeGreaterThanOrEqual(1);

      // Evento pubblicato mentre il client è scollegato: chiusura forzata lato server, poi evento.
      const sess2 = await login(s.base);
      s.sf.ctx.app.websocketServer.clients.forEach((c) => c.terminate());
      await call(s.base, sess2, 'POST', '/api/v1/events/test', testEvent({ displayName: 'Durante la disconnessione' }));
      await waitUntil(() => shown.length === 2, 5000);
      expect(shown.map((p) => p.displayName)).toEqual(['Prima', 'Durante la disconnessione']);
      expect(conn.lastShownSeq).toBeGreaterThan(0);
      expect(storage.m.size).toBe(1);

      // Una Browser Source ricaricata (nuovo client, stesso storage) non rimostra eventi già visti.
      conn.stop();
      const shownAfterReload: OverlayEventPayload[] = [];
      const reloaded = new OverlayConnection({
        url: `${s.wsBase}/ws/overlay`,
        token: tokenOf(o.url!),
        storage,
        WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
        onEvent: (p) => void shownAfterReload.push(p as OverlayEventPayload),
      });
      reloaded.start();
      await waitUntil(() => reloaded.state === 'open');
      await new Promise((r) => setTimeout(r, 150));
      expect(shownAfterReload).toHaveLength(0);
      expect(reloaded.stats.duplicates).toBe(0);
      reloaded.stop();
    } finally {
      await s.close();
      cleanup(dataDir);
    }
  });

  it('con token revocato non tempesta il server: stato "fatal" e un tentativo al minuto', async () => {
    const s = await startServer();
    try {
      const sess = await login(s.base);
      const o = await createOverlay(s, sess);
      await call(s.base, sess, 'POST', `/api/v1/overlays/${o.id}/revoke`);
      let opens = 0;
      const Counting = class extends WebSocket {
        constructor(url: string) {
          super(url);
          opens++;
        }
      };
      const conn = new OverlayConnection({ url: `${s.wsBase}/ws/overlay`, token: tokenOf(o.url!), WebSocketImpl: Counting as unknown as typeof globalThis.WebSocket, minDelayMs: 20, onEvent: () => {} });
      conn.start();
      await waitUntil(() => conn.state === 'fatal');
      await new Promise((r) => setTimeout(r, 400));
      expect(opens).toBe(1);
      conn.stop();
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  });
});

describe('recupero dopo una disconnessione lunga durante un picco', () => {
  it('rimanda TUTTI gli eventi persi (non solo i primi 100), in ordine e senza duplicati', async () => {
    const s = await startServer({ env: { TEST_EVENTS_PER_MINUTE: '100000', API_RATE_LIMIT_PER_MINUTE: '100000' } });
    try {
      const sess = await login(s.base);
      const ov = await call<OverlayDto>(s.base, sess, 'POST', '/api/v1/overlays', { name: 'Picco' });
      const token = ov.body.url!.split('/').pop()!;
      const a = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
      await a.opened();
      a.send({ type: 'hello', protocol: 1, token, lastSeq: null });
      await a.waitFor((c) => c.messages.some((m) => m.type === 'welcome'));
      a.close();
      await waitUntil(() => a.closed !== null);

      const N = 250;
      for (let i = 0; i < N; i++) await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `P${i}` }));
      await waitUntil(() => s.sf.ctx.bus.stats().pending === 0, 10_000);

      const b = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
      await b.opened();
      b.send({ type: 'hello', protocol: 1, token, lastSeq: 0 });
      await b.waitFor((c) => c.events().length >= N, 10_000);
      const welcome = b.messages.find((m) => m.type === 'welcome') as { replayed: number };
      expect(welcome.replayed).toBe(N);
      const seqs = b.events().map((e) => e.seq);
      expect(new Set(seqs).size).toBe(N);
      expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
      expect(b.events().map((e) => e.payload.displayName)).toEqual(Array.from({ length: N }, (_, i) => `P${i}`));
      b.close();
    } finally {
      await s.close();
      cleanup(s.dataDir);
    }
  }, 30_000);
});
