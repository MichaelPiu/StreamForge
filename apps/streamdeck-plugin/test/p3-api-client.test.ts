import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  ExternalApiClient,
  ExternalApiError,
  parseRetryAfterMs,
  type HttpTransport,
  type HttpTransportRequest,
  type HttpTransportResponse,
} from '../src/api-client.ts';
import {
  createPinnedLookup,
  isResolvedAddressAllowed,
  resolveVerifiedAddresses,
  type DnsResolver,
} from '../src/transport.ts';

const SYNTHETIC_KEY = 'sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_syntheticSecretTokenValue0123456789abcdef';

function mockTransport(handler: (req: HttpTransportRequest) => Promise<HttpTransportResponse> | HttpTransportResponse) {
  const calls: HttpTransportRequest[] = [];
  const transport: HttpTransport = async (req) => {
    calls.push(req);
    return handler(req);
  };
  return { transport, calls };
}

describe('ExternalApiClient — endpoint, header, errori e no-retry', () => {
  it('costruisce URL normalizzato, invia Authorization Bearer e non conserva o espone il segreto', async () => {
    const mock = mockTransport((_req) => ({
      status: 200,
      headers: {},
      body: JSON.stringify({
        version: '0.4.0',
        uptimeSec: 12,
        modules: { enabled: ['automation'] },
        integrations: [{ id: 'obs', status: 'connected' }],
        obs: { connected: true, status: 'connected', currentScene: 'Live', streaming: false, recording: false, recordingPaused: false, replayBuffer: false },
      }),
    }));

    const client = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990///',
      secretProvider: async () => SYNTHETIC_KEY,
      httpTransport: mock.transport,
    });

    const st = await client.getStatus();
    expect(st.obs.currentScene).toBe('Live');
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.url).toBe('http://127.0.0.1:3990/api/ext/v1/status');
    expect(mock.calls[0]!.method).toBe('GET');
    expect(mock.calls[0]!.headers.authorization).toBe(`Bearer ${SYNTHETIC_KEY}`);
    // Il segreto non deve essere memorizzato sull'istanza client.
    expect(JSON.stringify(client)).not.toContain(SYNTHETIC_KEY);
  });

  it('copre tutti gli endpoint REST previsti dal contratto server', async () => {
    const mock = mockTransport((req) => {
      if (req.url.endsWith('/obs/status')) return { status: 200, headers: {}, body: JSON.stringify({ connected: true, status: 'connected', currentScene: 'Live', streaming: false, recording: false, recordingPaused: false, replayBuffer: false }) };
      if (req.url.endsWith('/obs/scenes')) return { status: 200, headers: {}, body: JSON.stringify({ currentScene: 'Live', scenes: [{ name: 'Live', index: 0 }] }) };
      if (req.url.endsWith('/obs/scene')) return { status: 200, headers: {}, body: JSON.stringify({ ok: true, sceneName: 'BRB' }) };
      if (req.url.endsWith('/obs/mute')) return { status: 200, headers: {}, body: JSON.stringify({ ok: true, inputName: 'Mic', muted: true }) };
      if (req.url.endsWith('/obs/output')) return { status: 200, headers: {}, body: JSON.stringify({ ok: true, target: 'stream', action: 'toggle', active: true }) };
      if (req.url.endsWith('/actions')) return { status: 200, headers: {}, body: JSON.stringify([{ id: 'a1', name: 'Test', group: '', enabled: true }]) };
      if (req.url.endsWith('/actions/a1/run')) return { status: 202, headers: {}, body: JSON.stringify({ runId: 'r1' }) };
      if (req.url.endsWith('/events')) return { status: 201, headers: {}, body: JSON.stringify({ eventId: 'e1' }) };
      if (req.url.endsWith('/globals/counter')) return { status: 200, headers: {}, body: JSON.stringify({ name: 'counter', value: 42 }) };
      return { status: 404, headers: {}, body: '{}' };
    });

    const client = new ExternalApiClient({
      baseUrl: 'https://streamforge.example.com',
      secretProvider: async () => SYNTHETIC_KEY,
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      httpTransport: mock.transport,
    });

    expect((await client.getObsStatus()).currentScene).toBe('Live');
    expect((await client.getObsScenes()).scenes).toHaveLength(1);
    expect(await client.selectObsScene('BRB')).toEqual({ ok: true, sceneName: 'BRB' });
    expect(await client.setObsMute('Mic')).toEqual({ ok: true, inputName: 'Mic', muted: true });
    expect(await client.controlObsOutput('stream', 'toggle')).toEqual({ ok: true, target: 'stream', action: 'toggle', active: true });
    expect(await client.listActions()).toHaveLength(1);
    expect(await client.runAction('a1', { x: 1 })).toEqual({ runId: 'r1' });
    expect(await client.publishEvent('deck.press', { button: 1 })).toEqual({ eventId: 'e1' });
    expect(await client.getGlobal('counter')).toEqual({ name: 'counter', value: 42 });
    expect(mock.calls).toHaveLength(9);
  });

  it('valida input lato client prima di inviare richieste e rifiuta secretProvider mancante o in errore', async () => {
    const mock = mockTransport(() => ({ status: 200, headers: {}, body: '{}' }));
    const client = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => null,
      httpTransport: mock.transport,
    });

    await expect(client.getStatus()).rejects.toMatchObject({ code: 'missing_credentials' });
    await expect(client.selectObsScene('bad\nscene')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.controlObsOutput('replay', 'start')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.getGlobal('__master')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.publishEvent('bad event!')).rejects.toMatchObject({ code: 'invalid_input' });
    expect(mock.calls).toHaveLength(0);

    const failingVaultClient = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => {
        throw new Error(`vault_locked:${SYNTHETIC_KEY}`);
      },
      httpTransport: mock.transport,
    });
    try {
      await failingVaultClient.getStatus();
      expect.unreachable('expected error');
    } catch (e) {
      expect(e).toBeInstanceOf(ExternalApiError);
      expect((e as ExternalApiError).code).toBe('missing_credentials');
      expect((e as ExternalApiError).message).not.toContain(SYNTHETIC_KEY);
    }
  });

  it('gestisce 401, 403, 429 (con e senza Retry-After / HTTP-date), 503, 5xx, JSON malformato, rete e nessun segreto negli errori', async () => {
    const responses: HttpTransportResponse[] = [
      { status: 401, headers: {}, body: JSON.stringify({ error: 'invalid_key', message: `bad:${SYNTHETIC_KEY}` }) },
      { status: 403, headers: {}, body: JSON.stringify({ error: 'scope' }) },
      { status: 429, headers: {}, body: JSON.stringify({ error: 'rate_limited' }) },
      { status: 429, headers: { 'retry-after': '45' }, body: JSON.stringify({ error: 'rate_limited' }) },
      { status: 429, headers: { 'retry-after': new Date(Date.now() + 50_000).toUTCString() }, body: JSON.stringify({ error: 'rate_limited' }) },
      { status: 503, headers: {}, body: JSON.stringify({ error: 'obs_unavailable' }) },
      { status: 502, headers: {}, body: JSON.stringify({ error: 'obs_error' }) },
      { status: 200, headers: {}, body: '{not-valid-json' },
    ];
    let idx = 0;
    const mock = mockTransport(() => responses[idx++]!);

    const client = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      httpTransport: mock.transport,
    });

    try {
      await client.getStatus();
      expect.unreachable();
    } catch (e) {
      expect((e as ExternalApiError).code).toBe('unauthorized');
      expect((e as ExternalApiError).message).not.toContain(SYNTHETIC_KEY);
    }

    await expect(client.getStatus()).rejects.toMatchObject({ code: 'forbidden', statusCode: 403 });
    await expect(client.getStatus()).rejects.toMatchObject({ code: 'rate_limited', statusCode: 429, retryAfterMs: 30_000 });
    await expect(client.getStatus()).rejects.toMatchObject({ code: 'rate_limited', statusCode: 429, retryAfterMs: 45_000 });

    try {
      await client.getStatus();
      expect.unreachable();
    } catch (e) {
      const err = e as ExternalApiError;
      expect(err.code).toBe('rate_limited');
      expect(err.retryAfterMs).toBeGreaterThanOrEqual(45_000);
      expect(err.retryAfterMs).toBeLessThanOrEqual(52_000);
    }

    await expect(client.getObsScenes()).rejects.toMatchObject({ code: 'obs_unavailable', statusCode: 503 });
    await expect(client.getStatus()).rejects.toMatchObject({ code: 'server_error', statusCode: 502 });
    await expect(client.getStatus()).rejects.toMatchObject({ code: 'invalid_response', statusCode: 200 });

    // Verifica helper Retry-After HTTP-date e secondi bassi (clamp a >= 30 s).
    expect(parseRetryAfterMs('5')).toBe(30_000);
    expect(parseRetryAfterMs(new Date(1_000_000 + 60_000).toUTCString(), 1_000_000)).toBe(60_000);
  });

  it('non effettua alcun retry automatico su POST non idempotenti (toggle, runAction, publishEvent) né su errori di rete', async () => {
    const mock = mockTransport(() => {
      throw new Error(`ECONNRESET:${SYNTHETIC_KEY}`);
    });

    const client = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      httpTransport: mock.transport,
    });

    for (const fn of [
      () => client.setObsMute('Mic'),
      () => client.controlObsOutput('stream', 'toggle'),
      () => client.runAction('a1'),
      () => client.publishEvent('deck.press'),
    ]) {
      try {
        await fn();
        expect.unreachable();
      } catch (e) {
        expect((e as ExternalApiError).code).toBe('network_error');
        expect((e as ExternalApiError).message).not.toContain(SYNTHETIC_KEY);
      }
    }
    // Esattamente 1 tentativo per ciascuna delle 4 chiamate (0 retry).
    expect(mock.calls).toHaveLength(4);
  });

  it('applica timeout e cancella le richieste in corso su stop()/dispose()', async () => {
    const hangingTransport: HttpTransport = (req) =>
      new Promise((_, reject) => {
        req.signal.addEventListener('abort', () => reject(req.signal.reason ?? new Error('aborted')));
      });

    const timeoutClient = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      timeoutMs: 60,
      httpTransport: hangingTransport,
    });
    await expect(timeoutClient.getStatus()).rejects.toMatchObject({ code: 'timeout' });

    const stopClient = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: async () => SYNTHETIC_KEY,
      timeoutMs: 5000,
      httpTransport: hangingTransport,
    });
    const pending = stopClient.getStatus();
    stopClient.stop();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    await expect(stopClient.getStatus()).rejects.toMatchObject({ code: 'aborted' });
  });
});

describe('Transport DNS anti-rebinding & anti-TOCTOU', () => {
  it('accetta record A/AAAA coerenti (IPv4, IPv6, IPv4-mapped) e rifiuta risposte miste o incoerenti', async () => {
    expect(isResolvedAddressAllowed('loopback', '127.0.0.1', false)).toBe(true);
    expect(isResolvedAddressAllowed('loopback', '::1', false)).toBe(true);
    expect(isResolvedAddressAllowed('loopback', '::ffff:127.0.0.1', false)).toBe(true);
    expect(isResolvedAddressAllowed('loopback', '::ffff:7f00:1', false)).toBe(true);
    expect(isResolvedAddressAllowed('private_lan', '::ffff:192.168.1.10', false, { allowInsecureLan: true })).toBe(true);
    expect(isResolvedAddressAllowed('private_lan', '93.184.216.34', false, { allowInsecureLan: true })).toBe(false);

    // Risposta coerente LAN (A + AAAA ULA).
    const okLan = await resolveVerifiedAddresses('http://umbrel.local:3990', { allowInsecureLan: true }, async () => [
      { address: '192.168.1.50', family: 4 },
      { address: 'fd00::10', family: 6 },
    ]);
    expect(okLan.addresses).toHaveLength(2);

    // Risposta DNS mista (1 LAN + 1 IP pubblico): rifiuta l'intero set!
    await expect(
      resolveVerifiedAddresses('http://umbrel.local:3990', { allowInsecureLan: true }, async () => [
        { address: '192.168.1.50', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ]),
    ).rejects.toMatchObject({ code: 'dns_rebinding' });

    // Rebinding su HTTPS: FQDN pubblico che risolve a loopback/privato viene rifiutato.
    await expect(
      resolveVerifiedAddresses('https://streamforge.example.com', {}, async () => [{ address: '127.0.0.1', family: 4 }]),
    ).rejects.toMatchObject({ code: 'dns_rebinding' });
  });

  it('previene TOCTOU eseguendo lookup+verifica al connect TCP reale e rifiutando il rebinding al secondo connect', async () => {
    // 1. Server HTTP locale reale su 127.0.0.1 (nessuna rete esterna).
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.4.0', uptimeSec: 1, modules: { enabled: [] }, integrations: [], obs: { connected: false, status: 'disabled', currentScene: null, streaming: false, recording: false, recordingPaused: false, replayBuffer: false }, hostSeen: req.headers.host }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;

    try {
      // Simula DNS rebinding TOCTOU: 1ª risoluzione = 127.0.0.1 (valida per localhost), 2ª risoluzione = 93.184.216.34 (rebinding!).
      let resolveCount = 0;
      const flippantDns: DnsResolver = async () => {
        resolveCount++;
        return resolveCount === 1
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '93.184.216.34', family: 4 }];
      };

      const client = new ExternalApiClient({
        baseUrl: `http://localhost:${port}`,
        secretProvider: async () => SYNTHETIC_KEY,
        dnsResolver: flippantDns,
      });

      const first = await client.getStatus();
      expect(first.version).toBe('0.4.0');
      expect(resolveCount).toBe(1);

      // Al secondo connect TCP, createPinnedLookup rileva il rebinding prima che il socket si connetta.
      await expect(client.getStatus()).rejects.toMatchObject({ code: 'transport_error' });
      expect(resolveCount).toBe(2);

      // Verifica diretta di createPinnedLookup con options.all = true (Happy Eyeballs Node 24).
      const pinned = createPinnedLookup(`http://localhost:${port}`, {}, async () => [{ address: '::ffff:127.0.0.1', family: 6 }]);
      const resAll = await new Promise<unknown>((resolve, reject) => {
        pinned('localhost', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
      });
      expect(resAll).toEqual([{ address: '::ffff:127.0.0.1', family: 6 }]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('gestisce errori DNS (rigetto e lista vuota) senza fallback al resolver OS e senza leak', async () => {
    const sentinel = 'sentinel-dns-error-secret';
    await expect(
      resolveVerifiedAddresses('http://umbrel.local:3990', { allowInsecureLan: true }, async () => {
        throw new Error(`ENOTFOUND:${sentinel}`);
      }),
    ).rejects.toMatchObject({ code: 'dns_resolution_failed' });

    await expect(
      resolveVerifiedAddresses('http://umbrel.local:3990', { allowInsecureLan: true }, async () => []),
    ).rejects.toMatchObject({ code: 'dns_resolution_failed' });

    // Verifica tramite ExternalApiClient reale su localhost: nessun fallback a 127.0.0.1 se il resolver fallisce.
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      let received = 0;
      srv.on('request', () => {
        received++;
      });
      const client = new ExternalApiClient({
        baseUrl: `http://localhost:${port}`,
        secretProvider: async () => SYNTHETIC_KEY,
        dnsResolver: async () => [],
      });
      try {
        await client.getStatus();
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ExternalApiError);
        expect((e as ExternalApiError).code).toBe('transport_error');
        expect((e as ExternalApiError).message).not.toContain(sentinel);
        expect((e as ExternalApiError).message).not.toContain(SYNTHETIC_KEY);
      }
      expect(received).toBe(0);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('timeout durante lookup DNS lento chiude la richiesta senza stabilire connessioni non verificate', async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    let connections = 0;
    srv.on('connection', () => {
      connections++;
    });

    try {
      const client = new ExternalApiClient({
        baseUrl: `http://localhost:${port}`,
        secretProvider: async () => SYNTHETIC_KEY,
        timeoutMs: 80,
        // Simula lookup DNS che non completa (nota: in Node dns.lookup OS sottostante non è cancellabile via AbortSignal).
        dnsResolver: () => new Promise(() => undefined),
      });

      const t0 = performance.now();
      await expect(client.getStatus()).rejects.toMatchObject({ code: 'timeout' });
      expect(performance.now() - t0).toBeLessThan(1500);
      expect(connections).toBe(0);
      expect(JSON.stringify(client)).not.toContain(SYNTHETIC_KEY);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('dispose concorrente durante attesa di secretProvider lento interrompe tutte le richieste senza avviarne nessuna', async () => {
    let releaseSecret!: (value: string | null) => void;
    const slowSecretPromise = new Promise<string | null>((resolve) => {
      releaseSecret = resolve;
    });
    const mock = mockTransport(() => ({ status: 200, headers: {}, body: '{}' }));

    const client = new ExternalApiClient({
      baseUrl: 'http://127.0.0.1:3990',
      secretProvider: () => slowSecretPromise,
      httpTransport: mock.transport,
    });

    const p1 = client.getStatus();
    const p2 = client.listActions();
    const p3 = client.getObsStatus();

    // Dispose chiamato prima che secretProvider risolva.
    client.dispose();
    releaseSecret(SYNTHETIC_KEY);

    for (const p of [p1, p2, p3]) {
      try {
        await p;
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ExternalApiError);
        expect((e as ExternalApiError).code).toBe('aborted');
        expect((e as ExternalApiError).message).not.toContain(SYNTHETIC_KEY);
      }
    }

    // Nessuna richiesta HTTP partita, né durante né dopo dispose.
    await expect(client.getStatus()).rejects.toMatchObject({ code: 'aborted' });
    expect(mock.calls).toHaveLength(0);
    expect(JSON.stringify(client)).not.toContain(SYNTHETIC_KEY);
  });

  it('rifiuta risposte HTTP superiori a MAX_RESPONSE_BYTES (1 MiB) interrompendo la lettura', async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      // Invia ~1.25 MiB in chunk per superare MAX_RESPONSE_BYTES (1 MiB).
      const chunk = Buffer.alloc(256 * 1024, 'a');
      for (let i = 0; i < 5; i++) {
        if (res.destroyed) break;
        res.write(chunk);
      }
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;

    try {
      const client = new ExternalApiClient({
        baseUrl: `http://127.0.0.1:${port}`,
        secretProvider: async () => SYNTHETIC_KEY,
      });
      await expect(client.getStatus()).rejects.toMatchObject({ code: 'invalid_response' });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
