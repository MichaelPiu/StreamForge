import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ExternalWsClient, MAX_WS_MESSAGE_BYTES, type ExternalWsError, type WsClientSocket, type WsCloseInfo, type WsExtendedClientOptions } from '../src/ws-client.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from '../../server/test/helpers.ts';

const SYNTHETIC_KEY = 'sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_syntheticSecretTokenValue0123456789abcdef';

class MockWsSocket extends EventEmitter implements WsClientSocket {
  readyState = 1; // OPEN
  sent: string[] = [];
  terminated = false;
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
    this.emit('close', 1006, Buffer.alloc(0));
  }
}

describe('ExternalWsClient — unit test (header, timeout, maxPayload, dispose)', () => {
  it('invia Authorization Bearer e X-Session-Id senza Origin e rispetta opzioni sicurezza ws', async () => {
    let capturedUrl = '';
    let capturedOpts: WsExtendedClientOptions | null = null;
    const sock = new MockWsSocket();

    const client = new ExternalWsClient({
      baseUrl: 'wss://streamforge.example.com',
      sessionId: 'deck-session-1',
      secretProvider: async () => SYNTHETIC_KEY,
      socketFactory: (url, opts) => {
        capturedUrl = url;
        capturedOpts = opts;
        queueMicrotask(() => {
          sock.emit('open');
          sock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Deck', scopes: ['status:read'], version: '0.4.0' })), false);
        });
        return sock;
      },
    });

    const welcome = await client.connect();
    expect(welcome).toEqual({ name: 'Deck', scopes: ['status:read'], version: '0.4.0' });
    expect(capturedUrl).toBe('wss://streamforge.example.com/ws/ext');
    expect(capturedOpts!.headers).toEqual({
      'x-session-id': 'deck-session-1',
      authorization: `Bearer ${SYNTHETIC_KEY}`,
    });
    expect(capturedOpts!.origin).toBeUndefined();
    expect(capturedOpts!.followRedirects).toBe(false);
    expect(capturedOpts!.perMessageDeflate).toBe(false);
    expect(capturedOpts!.maxPayload).toBe(MAX_WS_MESSAGE_BYTES);
    expect(capturedOpts!.agent).toBe(false);
    expect(capturedOpts!.rejectUnauthorized).toBe(true);
    expect(inspect(client, { depth: 4 })).not.toContain(SYNTHETIC_KEY);
    client.dispose();
    expect(JSON.stringify(client)).not.toContain(SYNTHETIC_KEY);
  });

  it('gestisce HTTP handshake 401, 403 e 429 (con e senza Retry-After)', async () => {
    const server = http.createServer((req, res) => {
      const code = Number(req.headers['x-test-status'] ?? 401);
      const headers: Record<string, string> = {};
      if (req.headers['x-test-retry']) headers['retry-after'] = String(req.headers['x-test-retry']);
      res.writeHead(code, headers);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    let statusToSend = 401;
    let retryToSend = '';
    server.removeAllListeners('request');
    server.on('request', (_req, res) => {
      const h: Record<string, string> = {};
      if (retryToSend) h['retry-after'] = retryToSend;
      res.writeHead(statusToSend, h);
      res.end();
    });

    try {
      const c = new ExternalWsClient({ baseUrl: `http://127.0.0.1:${port}`, secretProvider: async () => SYNTHETIC_KEY });

      statusToSend = 401;
      await expect(c.connect()).rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 });

      statusToSend = 403;
      await expect(c.connect()).rejects.toMatchObject({ code: 'forbidden', statusCode: 403 });

      statusToSend = 429;
      retryToSend = '';
      await expect(c.connect()).rejects.toMatchObject({ code: 'rate_limited', statusCode: 429, retryAfterMs: 30_000 });

      retryToSend = '45';
      await expect(c.connect()).rejects.toMatchObject({ code: 'rate_limited', statusCode: 429, retryAfterMs: 45_000 });
      c.dispose();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('applica welcome timeout, request timeout e pong timeout (terminate + reconnect)', async () => {
    const sock1 = new MockWsSocket();
    const slowWelcomeClient = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      handshakeTimeoutMs: 500,
      welcomeTimeoutMs: 50,
      socketFactory: () => {
        queueMicrotask(() => sock1.emit('open'));
        return sock1;
      },
    });
    await expect(slowWelcomeClient.connect()).rejects.toMatchObject({ code: 'timeout' });
    expect(sock1.terminated).toBe(true);

    const sock2 = new MockWsSocket();
    const closedEvents: WsCloseInfo[] = [];
    const errors: ExternalWsError[] = [];
    const hbClient = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      heartbeatIntervalMs: 35,
      pongTimeoutMs: 45,
      requestTimeoutMs: 50,
      socketFactory: () => {
        queueMicrotask(() => {
          sock2.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'D', scopes: ['status:read'], version: '0.4.0' })), false);
        });
        return sock2;
      },
    });
    hbClient.onClose((info) => closedEvents.push(info));
    hbClient.onError((e) => errors.push(e));

    await hbClient.connect();
    await expect(hbClient.request('getStatus')).rejects.toMatchObject({ code: 'timeout' });

    await waitUntil(() => sock2.terminated && closedEvents.length === 1, 2000);
    expect(sock2.sent.some((m) => m.includes('"type":"ping"'))).toBe(true);
    expect(errors.some((e) => e.code === 'timeout')).toBe(true);
    expect(closedEvents[0]).toMatchObject({ action: 'reconnect' });
    hbClient.dispose();
  });

  it('rifiuta frame > 16 KiB (in/out), gestisce JSON malformato senza crash e cancella tutto su dispose()', async () => {
    const sock = new MockWsSocket();
    const errors: ExternalWsError[] = [];
    const client = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      heartbeatIntervalMs: 5000,
      requestTimeoutMs: 5000,
      socketFactory: () => {
        queueMicrotask(() => {
          sock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'D', scopes: ['events:write'], version: '0.4.0' })), false);
        });
        return sock;
      },
    });
    client.onError((e) => errors.push(e));
    await client.connect();

    // JSON malformato in ingresso: segnalato come invalid_response senza crash.
    sock.emit('message', Buffer.from('{bad-json'), false);
    expect(errors.some((e) => e.code === 'invalid_response')).toBe(true);

    // Messaggio in uscita > 16 KiB: rifiutato prima dell'invio.
    await expect(client.request('publish', { name: 'big', data: { pad: 'x'.repeat(20 * 1024) } })).rejects.toMatchObject({
      code: 'message_too_big',
    });

    // Messaggio in ingresso > 16 KiB: chiuso con 1009 senza JSON.parse.
    sock.emit('message', Buffer.alloc(MAX_WS_MESSAGE_BYTES + 10, 'a'), false);
    expect(errors.some((e) => e.code === 'message_too_big')).toBe(true);
    expect(sock.closedWith?.code).toBe(1009);

    // Dispose con richiesta pendente su nuovo client: rigetta con aborted.
    const sock3 = new MockWsSocket();
    const client3 = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      requestTimeoutMs: 5000,
      socketFactory: () => {
        queueMicrotask(() => {
          sock3.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'D', scopes: ['status:read'], version: '0.4.0' })), false);
        });
        return sock3;
      },
    });
    await client3.connect();
    const pending = client3.request('getStatus');
    client3.dispose();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    expect(JSON.stringify(client3)).not.toContain(SYNTHETIC_KEY);
  });

  it('DNS non autorizzato blocca la connessione TCP senza fallback al resolver OS', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    let connections = 0;
    wss.on('connection', () => {
      connections++;
    });

    try {
      const client = new ExternalWsClient({
        baseUrl: `http://localhost:${port}`,
        secretProvider: async () => SYNTHETIC_KEY,
        dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      await expect(client.connect()).rejects.toMatchObject({ code: 'transport_error' });
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it('copre edge case post-audit: dispose in welcome, connect concorrenti, close 4429/1001, frame binario e send sincrono', async () => {
    // 1. dispose() durante connect() prima di welcome -> aborted (mai network_error).
    const sockWait = new MockWsSocket();
    const cWait = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      socketFactory: () => {
        queueMicrotask(() => sockWait.emit('open'));
        return sockWait;
      },
    });
    const waitConnect = cWait.connect();
    await waitUntil(() => sockWait.listenerCount('close') > 0, 1000);
    cWait.dispose();
    await expect(waitConnect).rejects.toMatchObject({ code: 'aborted' });

    // 2. Chiamate concorrenti a connect() -> una sola creazione socket e risultato condiviso.
    let factoryCalls = 0;
    const sockShared = new MockWsSocket();
    const cShared = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      socketFactory: () => {
        factoryCalls++;
        queueMicrotask(() => {
          sockShared.emit('open');
          sockShared.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Shared', scopes: ['status:read'], version: '0.4.0' })), false);
        });
        return sockShared;
      },
    });
    const [wA, wB, wC] = await Promise.all([cShared.connect(), cShared.connect(), cShared.connect()]);
    expect(factoryCalls).toBe(1);
    expect(wA).toEqual(wB);
    expect(wB).toEqual(wC);

    // 3. Frame binario in ingresso -> errore tipizzato invalid_response, nessun crash.
    const binErrors: ExternalWsError[] = [];
    cShared.onError((e) => binErrors.push(e));
    sockShared.emit('message', Buffer.from([0x01, 0x02, 0x03]), true);
    expect(binErrors.some((e) => e.code === 'invalid_response')).toBe(true);

    // 4. Close 4429 dopo welcome -> action 'rate_limited'.
    const closes: WsCloseInfo[] = [];
    cShared.onClose((info) => closes.push(info));
    sockShared.emit('close', 4429, Buffer.from('too_many_connections'));
    expect(closes[0]).toMatchObject({ code: 4429, action: 'rate_limited', retryAfterMs: 30_000 });

    // 5. Close 1001 dopo welcome -> action 'reconnect'.
    const sock1001 = new MockWsSocket();
    const c1001 = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      socketFactory: () => {
        queueMicrotask(() => {
          sock1001.emit('open');
          sock1001.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'R', scopes: [], version: '0.4.0' })), false);
        });
        return sock1001;
      },
    });
    const closes1001: WsCloseInfo[] = [];
    c1001.onClose((info) => closes1001.push(info));
    await c1001.connect();
    sock1001.emit('close', 1001, Buffer.from('shutdown'));
    expect(closes1001[0]).toMatchObject({ code: 1001, action: 'reconnect' });

    // 6. Risposta sincrona del mock durante send() -> request() e subscribe() risolti correttamente.
    class SyncMockSocket extends MockWsSocket {
      override send(data: string): void {
        super.send(data);
        const parsed = JSON.parse(data) as { type: string; id?: string; events?: string[] };
        if (parsed.type === 'subscribe') {
          this.emit('message', Buffer.from(JSON.stringify({ type: 'subscribed', events: parsed.events ?? [] })), false);
        } else if (parsed.type === 'request' && parsed.id) {
          this.emit('message', Buffer.from(JSON.stringify({ type: 'response', id: parsed.id, ok: true, data: { sync: true } })), false);
        }
      }
    }
    const syncSock = new SyncMockSocket();
    const cSync = new ExternalWsClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      socketFactory: () => {
        queueMicrotask(() => {
          syncSock.emit('open');
          syncSock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Sync', scopes: ['events:read', 'status:read'], version: '0.4.0' })), false);
        });
        return syncSock;
      },
    });
    await cSync.connect();
    expect(await cSync.subscribe(['custom:custom'])).toEqual(['custom:custom']);
    expect(await cSync.request('getStatus')).toEqual({ sync: true });

    cShared.dispose();
    c1001.dispose();
    cSync.dispose();
  });

  it('non emette falsi close o error dopo failConnect() per handshake 401/403/429 o chiusura asincrona nextTick', async () => {
    // 1. Server HTTP reale: 401, 403, 429 con ws@8.23.1 e attesa nextTick/setImmediate
    let statusCode = 401;
    const srv = http.createServer((_req, res) => {
      res.writeHead(statusCode, statusCode === 429 ? { 'retry-after': '35' } : {});
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;

    try {
      for (const [code, expectedErr] of [
        [401, 'unauthorized'],
        [403, 'forbidden'],
        [429, 'rate_limited'],
      ] as const) {
        statusCode = code;
        const client = new ExternalWsClient({
          baseUrl: `http://127.0.0.1:${port}`,
          secretProvider: async () => SYNTHETIC_KEY,
        });
        const closes: WsCloseInfo[] = [];
        const errors: ExternalWsError[] = [];
        client.onClose((info) => closes.push(info));
        client.onError((err) => errors.push(err));

        await expect(client.connect()).rejects.toMatchObject({ code: expectedErr, statusCode: code });
        await new Promise((r) => setImmediate(r));
        expect(closes).toEqual([]);
        expect(errors).toEqual([]);
        client.dispose();
      }

      // 2. Mock che emette error + close in process.nextTick su terminate() (come ws abortHandshake)
      class AsyncTerminateSocket extends MockWsSocket {
        override terminate(): void {
          if (this.terminated) return;
          this.terminated = true;
          this.readyState = 3;
          process.nextTick(() => {
            this.emit('error', new Error('aborted'));
            this.emit('close', 1006, Buffer.alloc(0));
          });
        }
      }
      const sock = new AsyncTerminateSocket();
      const asyncClient = new ExternalWsClient({
        baseUrl: 'http://127.0.0.1:3990',
        secretProvider: async () => SYNTHETIC_KEY,
        handshakeTimeoutMs: 25,
        socketFactory: () => sock,
      });
      const asyncCloses: WsCloseInfo[] = [];
      const asyncErrors: ExternalWsError[] = [];
      asyncClient.onClose((info) => asyncCloses.push(info));
      asyncClient.onError((err) => asyncErrors.push(err));

      await expect(asyncClient.connect()).rejects.toMatchObject({ code: 'timeout' });
      await new Promise((r) => setImmediate(r));
      expect(asyncCloses).toEqual([]);
      expect(asyncErrors).toEqual([]);
      asyncClient.dispose();

      // 3. Chiusura reale post-welcome continua invece a propagarsi su onClose
      const okSock = new MockWsSocket();
      const okClient = new ExternalWsClient({
        baseUrl: 'http://127.0.0.1:3990',
        secretProvider: async () => SYNTHETIC_KEY,
        socketFactory: () => {
          queueMicrotask(() => {
            okSock.emit('open');
            okSock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', name: 'Ok', scopes: [], version: '0.4.0' })), false);
          });
          return okSock;
        },
      });
      const okCloses: WsCloseInfo[] = [];
      okClient.onClose((info) => okCloses.push(info));
      await okClient.connect();
      okSock.emit('close', 1006, Buffer.alloc(0));
      expect(okCloses).toHaveLength(1);
      expect(okCloses[0]).toMatchObject({ code: 1006, action: 'reconnect' });
      okClient.dispose();
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('ExternalWsClient — integrazione contro server StreamForge reale', () => {
  let dir: string;
  let s: TestServer;
  let sess: Session;

  beforeAll(async () => {
    dir = tempDir();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);
  });

  afterAll(async () => {
    await s.close();
    cleanup(dir);
  });

  it('welcome, subscribe, request, scope error, revoca (4401), sessione duplicata (4409) e rate limit', async () => {
    const limited = await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'ws-limited-client',
      scopes: ['status:read'],
    });
    const full = await call<{ id: string; key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'ws-full-client',
      scopes: ['status:read', 'events:read', 'events:write', 'obs:read'],
    });

    // 1. Scope error su subscribe e request non permessi.
    const cLimited = new ExternalWsClient({ baseUrl: s.base, secretProvider: async () => limited.body.key });
    const w1 = await cLimited.connect();
    expect(w1.scopes).toEqual(['status:read']);
    await expect(cLimited.subscribe(['*'])).rejects.toMatchObject({ code: 'scope' });
    await expect(cLimited.request('obsGetScenes')).rejects.toMatchObject({ code: 'scope' });
    expect(await cLimited.request('getStatus')).toMatchObject({ version: expect.any(String) });
    cLimited.dispose();

    // 2. Sessione completa: subscribe + ricezione evento reale.
    const events: Record<string, unknown>[] = [];
    const closes1: WsCloseInfo[] = [];
    const c1 = new ExternalWsClient({
      baseUrl: s.base,
      sessionId: 'shared-deck-session',
      secretProvider: async () => full.body.key,
    });
    c1.onEvent((ev) => events.push(ev));
    c1.onClose((info) => closes1.push(info));

    await c1.connect();
    expect(await c1.subscribe(['custom:custom'])).toEqual(['custom:custom']);
    await c1.request('publish', { name: 'deck.ready', data: { ok: true } });
    await waitUntil(() => events.some((e) => (e.data as Record<string, unknown> | undefined)?.name === 'deck.ready'), 3000);

    // 3. Sessione duplicata con stesso sessionId → c1 chiuso con 4409 (stop_replaced).
    const closes2: WsCloseInfo[] = [];
    const c2 = new ExternalWsClient({
      baseUrl: s.base,
      sessionId: 'shared-deck-session',
      secretProvider: async () => full.body.key,
    });
    c2.onClose((info) => closes2.push(info));
    await c2.connect();
    await waitUntil(() => closes1.some((c) => c.code === 4409), 3000);
    expect(closes1.find((c) => c.code === 4409)?.action).toBe('stop_replaced');

    // 4. Revoca chiave live → c2 chiuso con 4401 (stop_unauthorized), nuova connessione 401.
    await call(s.base, sess, 'DELETE', `/api/v1/extapi/keys/${full.body.id}`);
    await waitUntil(() => closes2.some((c) => c.code === 4401), 3000);
    expect(closes2.find((c) => c.code === 4401)?.action).toBe('stop_unauthorized');
    await expect(c2.connect()).rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 });

    c1.dispose();
    c2.dispose();
  });

  it('rate limit handshake / auth fallite restituisce 429 rate_limited', async () => {
    const dir2 = tempDir();
    const s2 = await startServer({ dataDir: dir2 });
    try {
      const badKey = 'sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_syntheticinvalidsecretvalue0123456789012345';
      const c = new ExternalWsClient({ baseUrl: s2.base, secretProvider: async () => badKey });
      for (let i = 0; i < 10; i++) {
        await expect(c.connect()).rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 });
      }
      await expect(c.connect()).rejects.toMatchObject({ code: 'rate_limited', statusCode: 429, retryAfterMs: 30_000 });
      c.dispose();
    } finally {
      await s2.close();
      cleanup(dir2);
    }
  });
});
