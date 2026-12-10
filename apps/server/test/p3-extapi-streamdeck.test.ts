import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Fase 3, Step 3.2 — External API (`extapi`) per integrazione Stream Deck:
// chiavi sfk_*, revoca persistente, scope granulari, allowlist OBS, hardening /ws/ext, audit e rate limit.

/**
 * Segreto di una chiave `sfk_<id>_<segreto>`: stesso formato verificato dal server. L'id (ULID) non
 * contiene `_`, il segreto base64url sì; per questo non si usa `split('_')`, che lo troncherebbe.
 */
function apiKeySecret(key: string): string {
  const m = /^sfk_([0-9A-Z]{26})_([A-Za-z0-9_-]{40,64})$/.exec(key);
  if (!m) throw new Error('formato della chiave non valido');
  return m[2]!;
}
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

interface MockObsServer {
  port: number;
  requests: { requestType: string; requestData: Record<string, unknown> }[];
  currentScene: string;
  streaming: boolean;
  recording: boolean;
  muted: Record<string, boolean>;
  close(): Promise<void>;
}

/** Server obs-websocket 5.x minimale in locale (nessun hardware o OBS reale). */
async function startMockObs(): Promise<MockObsServer> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const port = (wss.address() as AddressInfo).port;
  const state: MockObsServer = {
    port,
    requests: [],
    currentScene: 'Live',
    streaming: false,
    recording: false,
    muted: { Mic: false },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1 } }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { op: number; d: Record<string, unknown> };
      if (m.op === 1) {
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (m.op === 6) {
        const requestType = String(m.d.requestType ?? '');
        const requestId = String(m.d.requestId ?? '');
        const requestData = (m.d.requestData ?? {}) as Record<string, unknown>;
        state.requests.push({ requestType, requestData });
        let responseData: Record<string, unknown> = {};
        switch (requestType) {
          case 'GetCurrentProgramScene':
            responseData = { currentProgramSceneName: state.currentScene };
            break;
          case 'GetSceneList':
            responseData = {
              currentProgramSceneName: state.currentScene,
              scenes: [
                { sceneName: 'Live', sceneIndex: 0 },
                { sceneName: 'BRB', sceneIndex: 1 },
              ],
            };
            break;
          case 'GetStreamStatus':
            responseData = { outputActive: state.streaming };
            break;
          case 'GetRecordStatus':
            responseData = { outputActive: state.recording, outputPaused: false };
            break;
          case 'GetReplayBufferStatus':
            responseData = { outputActive: true };
            break;
          case 'SetCurrentProgramScene':
            state.currentScene = String(requestData.sceneName ?? state.currentScene);
            break;
          case 'SetInputMute':
            state.muted[String(requestData.inputName)] = requestData.inputMuted === true;
            break;
          case 'ToggleInputMute': {
            const name = String(requestData.inputName);
            state.muted[name] = !state.muted[name];
            responseData = { inputMuted: state.muted[name] };
            break;
          }
          case 'StartStream':
            state.streaming = true;
            break;
          case 'StopStream':
            state.streaming = false;
            break;
          case 'ToggleStream':
            state.streaming = !state.streaming;
            responseData = { outputActive: state.streaming };
            break;
          case 'StartRecord':
            state.recording = true;
            break;
          case 'StopRecord':
            state.recording = false;
            break;
          case 'ToggleRecord':
            state.recording = !state.recording;
            responseData = { outputActive: state.recording };
            break;
          case 'SaveReplayBuffer':
            break;
          default:
            ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result: false, code: 204, comment: 'Unknown request' } } }));
            return;
        }
        ws.send(JSON.stringify({ op: 7, d: { requestType, requestId, requestStatus: { result: true, code: 100 }, responseData } }));
      }
    });
  });

  return state;
}

async function extReq(base: string, method: string, path: string, key?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (key) headers.authorization = `Bearer ${key}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

function openWs(url: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; msgs: Record<string, unknown>[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const msgs: Record<string, unknown>[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d)) as Record<string, unknown>));
    ws.once('open', () => resolve({ ws, msgs }));
    ws.once('error', reject);
  });
}

function expectUpgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('unexpected-response', (_req, res) => {
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => {
      ws.terminate();
      reject(new Error('Expected upgrade rejection, but socket opened'));
    });
    ws.once('error', () => {
      /* unexpected-response gestisce il caso atteso */
    });
  });
}

describe('Fase 3 Step 3.2 — External API (extapi) per Stream Deck', () => {
  let dir: string;
  let s: TestServer;
  let sess: Session;
  let mockObs: MockObsServer;

  beforeAll(async () => {
    dir = tempDir();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);
  });

  afterAll(async () => {
    if (mockObs) await mockObs.close();
    await s.close();
    cleanup(dir);
  });

  it('API key: creazione protetta da auth+CSRF, formato sfk_, hash in DB, revoca permanente e zero segreti nei log', async () => {
    // Richiede auth amministrativa e CSRF.
    expect((await call(s.base, null, 'POST', '/api/v1/extapi/keys', { name: 'noauth', scopes: ['status:read'] })).status).toBe(401);
    expect((await call(s.base, { ...sess, csrf: 'wrong' }, 'POST', '/api/v1/extapi/keys', { name: 'nocsrf', scopes: ['status:read'] })).status).toBe(403);

    // Rifiuta scope vuoti, wildcard o sconosciuti.
    expect((await call(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'empty', scopes: [] })).status).toBe(400);
    expect((await call(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'wild', scopes: ['*'] })).status).toBe(400);
    expect((await call(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'esc', scopes: ['admin:all'] })).status).toBe(400);

    // Creazione valida: segreto mostrato solo alla creazione, salvato come hash SHA-256.
    const created = await call<{ id: string; key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'StreamDeck-Main',
      scopes: ['status:read'],
    });
    expect(created.status).toBe(201);
    const { id, key } = created.body;
    expect(key).toMatch(/^sfk_[0-9A-Z]{26}_[A-Za-z0-9_-]{40,64}$/);
    const rawSecret = apiKeySecret(key);
    // Il segreto estratto è quello intero: ricompone la chiave e corrisponde all'hash salvato.
    expect(`sfk_${id}_${rawSecret}`).toBe(key);
    expect(rawSecret).toHaveLength(43);

    const row = s.sf.ctx.db.get<{ id: string; hash: string; revoked_at: string | null }>('SELECT id, hash, revoked_at FROM api_keys WHERE id = ?', [id]);
    expect(row).toBeTruthy();
    expect(row!.hash).not.toContain(rawSecret);
    expect(row!.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(row!.hash).toBe(sha256(rawSecret));
    expect(row!.revoked_at).toBeNull();

    // Uso valido aggiorna lastUsed.
    const st = await extReq(s.base, 'GET', '/api/ext/v1/status', key);
    expect(st.status).toBe(200);
    expect(st.body).toMatchObject({ version: expect.any(String), obs: { connected: false } });

    const list1 = await call<{ id: string; status: string; lastUsed: string | null; revokedAt: string | null }[]>(s.base, sess, 'GET', '/api/v1/extapi/keys');
    const entry1 = list1.body.find((k) => k.id === id)!;
    expect(entry1.status).toBe('active');
    expect(entry1.lastUsed).toBeTruthy();
    expect(entry1.revokedAt).toBeNull();
    expect(JSON.stringify(list1.body)).not.toContain(rawSecret);

    // Revoca permanente: stato revoked, seconda revoca idempotente ok:false, chiave rifiutata.
    const rev = await call<{ ok: boolean }>(s.base, sess, 'DELETE', `/api/v1/extapi/keys/${id}`);
    expect(rev.status).toBe(200);
    expect(rev.body.ok).toBe(true);
    expect((await call<{ ok: boolean }>(s.base, sess, 'DELETE', `/api/v1/extapi/keys/${id}`)).body.ok).toBe(false);
    expect((await extReq(s.base, 'GET', '/api/ext/v1/status', key)).status).toBe(401);

    const list2 = await call<{ id: string; status: string; revokedAt: string | null }[]>(s.base, sess, 'GET', '/api/v1/extapi/keys');
    const entry2 = list2.body.find((k) => k.id === id)!;
    expect(entry2.status).toBe('revoked');
    expect(entry2.revokedAt).toBeTruthy();

    // Zero segreti nei log e nell'audit.
    const logsJson = JSON.stringify(s.sf.ctx.logRing.list(500));
    const auditsJson = JSON.stringify(s.sf.ctx.db.all('SELECT * FROM audit_log'));
    expect(logsJson).not.toContain(rawSecret);
    expect(auditsJson).not.toContain(rawSecret);
    expect(logsJson).not.toContain(key);
    expect(auditsJson).not.toContain(key);
  });

  it('API key con underscore nel segreto: estrazione completa, verifica e zero segreti nei log', async () => {
    // Caso deterministico: il segreto base64url generato contiene `_` solo per caso (≈ metà delle
    // chiavi), quindi la riga è inserita direttamente con l'hash, come la scrive il server.
    const id = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
    const secret = '_inizio_e__doppio-con-trattino_fine_________';
    const key = `sfk_${id}_${secret}`;
    expect(apiKeySecret(key)).toBe(secret);
    expect(key.split('_')[2]).toBe(''); // controprova: l'estrazione precedente dava un frammento vuoto
    expect(apiKeySecret(`sfk_${id}_abc_${'x'.repeat(40)}`)).toBe(`abc_${'x'.repeat(40)}`);
    expect(() => apiKeySecret(`sfk_${id}_corto_`)).toThrow();
    s.sf.ctx.db.run('INSERT INTO api_keys (id, name, hash, scopes, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)', [
      id,
      'underscore',
      sha256(secret),
      JSON.stringify(['status:read']),
      new Date().toISOString(),
    ]);
    expect((await extReq(s.base, 'GET', '/api/ext/v1/status', key)).status).toBe(200);
    // Un segreto incompleto (formato valido, hash diverso) non autentica.
    expect((await extReq(s.base, 'GET', '/api/ext/v1/status', `sfk_${id}_${secret.slice(0, 40)}`)).status).toBe(401);
    const logsJson = JSON.stringify(s.sf.ctx.logRing.list(500));
    const auditsJson = JSON.stringify(s.sf.ctx.db.all('SELECT * FROM audit_log'));
    for (const v of [secret, key]) {
      expect(logsJson).not.toContain(v);
      expect(auditsJson).not.toContain(v);
    }
  });

  it('OBS disconnesso, connessione mock OBS, allowlist rigorosa e controllo scope', async () => {
    const readKey = (await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'obs-read', scopes: ['obs:read', 'status:read'] })).body.key;
    const ctrlKey = (await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'obs-ctrl', scopes: ['obs:read', 'obs:control', 'status:read'] })).body.key;
    const actionOnlyKey = (await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'act-only', scopes: ['actions:read'] })).body.key;

    // Scope mancanti → 403.
    expect((await extReq(s.base, 'GET', '/api/ext/v1/status', actionOnlyKey)).status).toBe(403);
    expect((await extReq(s.base, 'GET', '/api/ext/v1/obs/status', actionOnlyKey)).status).toBe(403);
    expect((await extReq(s.base, 'GET', '/api/ext/v1/obs/scenes', actionOnlyKey)).status).toBe(403);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/scene', readKey, { sceneName: 'BRB' })).status).toBe(403);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/mute', readKey, { inputName: 'Mic', muted: true })).status).toBe(403);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/output', readKey, { target: 'stream', action: 'toggle' })).status).toBe(403);

    // OBS disconnesso: status ritorna connected:false, operazioni attive ritornano 503.
    const stOff = await extReq(s.base, 'GET', '/api/ext/v1/obs/status', readKey);
    expect(stOff.status).toBe(200);
    expect(stOff.body).toMatchObject({ connected: false });
    expect((await extReq(s.base, 'GET', '/api/ext/v1/obs/scenes', readKey)).status).toBe(503);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/scene', ctrlKey, { sceneName: 'BRB' })).status).toBe(503);

    // Connetti OBS mock.
    mockObs = await startMockObs();
    const cfgRes = await call(s.base, sess, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: mockObs.port, enabled: true });
    expect(cfgRes.status).toBe(200);
    await waitUntil(() => s.sf.ctx.integrations.status('obs') === 'connected', 5000);

    // Lettura stato e scene OBS.
    const obsSt = await extReq(s.base, 'GET', '/api/ext/v1/obs/status', readKey);
    expect(obsSt.status).toBe(200);
    expect(obsSt.body).toMatchObject({ connected: true, currentScene: 'Live', streaming: false, recording: false, replayBuffer: true });

    const scenes = await extReq(s.base, 'GET', '/api/ext/v1/obs/scenes', readKey);
    expect(scenes.status).toBe(200);
    expect(scenes.body).toEqual({
      currentScene: 'Live',
      scenes: [
        { name: 'Live', index: 0 },
        { name: 'BRB', index: 1 },
      ],
    });

    // Controlli consentiti (obs:control).
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/scene', ctrlKey, { sceneName: 'BRB' })).status).toBe(200);
    expect(mockObs.currentScene).toBe('BRB');

    const m1 = await extReq(s.base, 'POST', '/api/ext/v1/obs/mute', ctrlKey, { inputName: 'Mic', muted: true });
    expect(m1.status).toBe(200);
    expect(m1.body).toEqual({ ok: true, inputName: 'Mic', muted: true });
    const m2 = await extReq(s.base, 'POST', '/api/ext/v1/obs/mute', ctrlKey, { inputName: 'Mic' });
    expect(m2.status).toBe(200);
    expect(m2.body).toEqual({ ok: true, inputName: 'Mic', muted: false });

    const outStream = await extReq(s.base, 'POST', '/api/ext/v1/obs/output', ctrlKey, { target: 'stream', action: 'toggle' });
    expect(outStream.status).toBe(200);
    expect(outStream.body).toMatchObject({ ok: true, target: 'stream', action: 'toggle', active: true });
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/output', ctrlKey, { target: 'replay', action: 'save' })).status).toBe(200);

    // Parametri inattesi / proprietà sconosciute / combinazioni non ammesse → 400 (mai inoltrati a OBS).
    const reqCountBefore = mockObs.requests.length;
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/scene', ctrlKey, { sceneName: 'Live', requestType: 'OpenSourceProjector' })).status).toBe(400);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/scene', ctrlKey, { sceneName: 'bad\nname' })).status).toBe(400);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/output', ctrlKey, { target: 'replay', action: 'start' })).status).toBe(400);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/output', ctrlKey, { target: 'shell', action: 'start' })).status).toBe(400);
    expect((await extReq(s.base, 'POST', '/api/ext/v1/obs/request', ctrlKey, { requestType: 'GetVersion' })).status).toBe(404);
    expect(mockObs.requests.length).toBe(reqCountBefore);
  });

  it('WebSocket /ws/ext: Origin bloccato, handshake auth, scope, dimensione massima, sessione duplicata, cap connessioni, revoca e riconnessione', async () => {
    const created = await call<{ id: string; key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', {
      name: 'ws-deck',
      scopes: ['status:read', 'obs:read', 'obs:control', 'events:read'],
    });
    const { id: keyId, key } = created.body;

    // 1. Origin non autorizzato → 403 prima dell'upgrade.
    expect(await expectUpgradeStatus(`${s.wsBase}/ws/ext`, { origin: 'https://evil.example', authorization: `Bearer ${key}` })).toBe(403);
    expect(await expectUpgradeStatus(`${s.wsBase}/ws/ext`, { origin: 'http://localhost:5173' })).toBe(403);

    // 2. Chiave non valida in handshake → 401 prima dell'upgrade.
    expect(await expectUpgradeStatus(`${s.wsBase}/ws/ext`, { authorization: 'Bearer sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_invalidsecretvalue012345678901234567890123' })).toBe(401);

    // 3. Handshake valido (client nativo senza Origin) con Authorization header → welcome immediato.
    const c1 = await openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}`, 'x-session-id': 'deck-1' });
    await waitUntil(() => c1.msgs.some((m) => m.type === 'welcome'), 3000);
    expect(c1.msgs[0]).toMatchObject({ type: 'welcome', name: 'ws-deck' });

    // Richieste WS: getStatus, obsGetScenes, obsSelectScene, ping/pong, e rifiuto metodo sconosciuto (obs.request).
    c1.ws.send(JSON.stringify({ type: 'ping' }));
    c1.ws.send(JSON.stringify({ type: 'request', id: 'r1', method: 'getStatus' }));
    c1.ws.send(JSON.stringify({ type: 'request', id: 'r2', method: 'obsSelectScene', params: { sceneName: 'Live' } }));
    c1.ws.send(JSON.stringify({ type: 'request', id: 'r3', method: 'obs.request', params: { requestType: 'GetVersion' } }));
    await waitUntil(() => c1.msgs.filter((m) => m.type === 'response').length >= 3, 3000);
    expect(c1.msgs.some((m) => m.type === 'pong')).toBe(true);
    expect(c1.msgs.find((m) => m.id === 'r1')).toMatchObject({ ok: true, data: { obs: { connected: true } } });
    expect(c1.msgs.find((m) => m.id === 'r2')).toMatchObject({ ok: true, data: { ok: true, sceneName: 'Live' } });
    expect(c1.msgs.find((m) => m.id === 'r3')).toMatchObject({ ok: false, code: 'unknown_method' });

    // 4. Sessione duplicata con lo stesso sessionId → vecchia connessione chiusa con 4409.
    const c1Closed = new Promise<number>((r) => c1.ws.once('close', (code) => r(code)));
    const c2 = await openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}`, 'x-session-id': 'deck-1' });
    await waitUntil(() => c2.msgs.some((m) => m.type === 'welcome'), 3000);
    expect(await c1Closed).toBe(4409);

    // 5. Messaggio malformato (JSON invalido) → chiusura 4400.
    const bad = await openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` });
    await waitUntil(() => bad.msgs.some((m) => m.type === 'welcome'), 3000);
    const badClosed = new Promise<number>((r) => bad.ws.once('close', (code) => r(code)));
    bad.ws.send('{not-json');
    expect(await badClosed).toBe(4400);

    // 6. Messaggio oltre 16 KiB → chiusura 1009 message_too_big.
    const big = await openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` });
    await waitUntil(() => big.msgs.some((m) => m.type === 'welcome'), 3000);
    const bigClosed = new Promise<number>((r) => big.ws.once('close', (code) => r(code)));
    big.ws.send(JSON.stringify({ type: 'request', id: 'big', method: 'getStatus', pad: 'x'.repeat(20 * 1024) }));
    expect(await bigClosed).toBe(1009);

    // 7. Limite connessioni concorrenti per chiave (max 4): 5a connessione chiusa con 4429.
    const extras = await Promise.all([
      openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` }),
      openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` }),
      openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` }),
    ]);
    for (const e of extras) await waitUntil(() => e.msgs.some((m) => m.type === 'welcome'), 3000);
    const fifth = new WebSocket(`${s.wsBase}/ws/ext`, { headers: { authorization: `Bearer ${key}` } });
    const fifthClosed = new Promise<number>((r) => fifth.once('close', (code) => r(code)));
    expect(await fifthClosed).toBe(4429);
    for (const e of extras) e.ws.close();
    await waitUntil(() => extras.every((e) => e.ws.readyState === WebSocket.CLOSED), 3000);

    // 8. Chiusura pulita e riconnessione con la stessa chiave.
    c2.ws.close();
    await waitUntil(() => c2.ws.readyState === WebSocket.CLOSED, 3000);
    const c3 = await openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` });
    await waitUntil(() => c3.msgs.some((m) => m.type === 'welcome'), 3000);

    // 9. Revoca durante sessione attiva → chiusura immediata 4401.
    const c3Closed = new Promise<number>((r) => c3.ws.once('close', (code) => r(code)));
    await call(s.base, sess, 'DELETE', `/api/v1/extapi/keys/${keyId}`);
    expect(await c3Closed).toBe(4401);
    expect(await expectUpgradeStatus(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` })).toBe(401);
  });

  it('scope su WebSocket: subscribe senza events:read e obsSelectScene senza obs:control rifiutati', async () => {
    const key = (await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'ws-limited', scopes: ['status:read'] })).body.key;
    const c = await openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${key}` });
    await waitUntil(() => c.msgs.some((m) => m.type === 'welcome'), 3000);
    c.ws.send(JSON.stringify({ type: 'subscribe', events: ['*'] }));
    c.ws.send(JSON.stringify({ type: 'request', id: 'no-obs', method: 'obsSelectScene', params: { sceneName: 'Live' } }));
    await waitUntil(() => c.msgs.some((m) => m.code === 'scope') && c.msgs.some((m) => m.id === 'no-obs'), 3000);
    expect(c.msgs.find((m) => m.id === 'no-obs')).toMatchObject({ ok: false, code: 'scope' });
    c.ws.close();
  });

  it('persistenza e revoca sopravvivono al riavvio del server (SQLite WAL)', async () => {
    const active = (await call<{ id: string; key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'persist-ok', scopes: ['status:read'] })).body;
    const revoked = (await call<{ id: string; key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', { name: 'persist-rev', scopes: ['status:read'] })).body;
    await call(s.base, sess, 'DELETE', `/api/v1/extapi/keys/${revoked.id}`);

    // Riavvio del server sulla stessa cartella dati.
    await s.close();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);

    expect((await extReq(s.base, 'GET', '/api/ext/v1/status', active.key)).status).toBe(200);
    expect((await extReq(s.base, 'GET', '/api/ext/v1/status', revoked.key)).status).toBe(401);

    const keys = await call<{ id: string; status: string }[]>(s.base, sess, 'GET', '/api/v1/extapi/keys');
    expect(keys.body.find((k) => k.id === active.id)?.status).toBe('active');
    expect(keys.body.find((k) => k.id === revoked.id)?.status).toBe('revoked');
  });

  it('rate limit autenticazioni fallite e deduplicazione audit su istanza dedicata', async () => {
    const dir2 = tempDir();
    const s2 = await startServer({ dataDir: dir2 });
    try {
      const badKey = 'sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_syntheticinvalidsecretvalue0123456789012345';
      // 10 tentativi falliti → 401; l'11° viene bloccato dal rate limit auth fail (429).
      for (let i = 0; i < 10; i++) {
        expect((await extReq(s2.base, 'GET', '/api/ext/v1/status', badKey)).status).toBe(401);
      }
      expect((await extReq(s2.base, 'GET', '/api/ext/v1/status', badKey)).status).toBe(429);
      expect(await expectUpgradeStatus(`${s2.wsBase}/ws/ext`)).toBe(429);

      // Deduplicazione audit: 10 fallimenti dalla stessa IP producono 1 sola voce extapi.auth_failed.
      const authFails = s2.sf.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action = 'extapi.auth_failed'");
      expect(authFails.length).toBe(1);
      expect(JSON.stringify(s2.sf.ctx.db.all('SELECT * FROM audit_log'))).not.toContain(badKey);
    } finally {
      await s2.close();
      cleanup(dir2);
    }
  });

  it('rate limit dedicato controllo OBS (60/min) e handshake WebSocket (30/min) su istanza dedicata', async () => {
    const dir3 = tempDir();
    const s3 = await startServer({ dataDir: dir3 });
    const obs3 = await startMockObs();
    try {
      const sess3 = await login(s3.base);
      await call(s3.base, sess3, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: obs3.port, enabled: true });
      await waitUntil(() => s3.sf.ctx.integrations.status('obs') === 'connected', 5000);
      const ctrlKey = (await call<{ key: string }>(s3.base, sess3, 'POST', '/api/v1/extapi/keys', { name: 'obs-rl', scopes: ['obs:control', 'status:read'] })).body.key;

      // 60 controlli OBS ammessi, 61° bloccato con 429 (rate limit dedicato OBS control).
      for (let i = 0; i < 60; i++) {
        expect((await extReq(s3.base, 'POST', '/api/ext/v1/obs/scene', ctrlKey, { sceneName: i % 2 === 0 ? 'Live' : 'BRB' })).status).toBe(200);
      }
      expect((await extReq(s3.base, 'POST', '/api/ext/v1/obs/scene', ctrlKey, { sceneName: 'Live' })).status).toBe(429);

      // 30 handshake WebSocket validi ammessi, 31° bloccato con 429.
      for (let i = 0; i < 30; i++) {
        const c = await openWs(`${s3.wsBase}/ws/ext`, { authorization: `Bearer ${ctrlKey}` });
        c.ws.close();
        await waitUntil(() => c.ws.readyState === WebSocket.CLOSED, 2000);
      }
      expect(await expectUpgradeStatus(`${s3.wsBase}/ws/ext`, { authorization: `Bearer ${ctrlKey}` })).toBe(429);
    } finally {
      await obs3.close();
      await s3.close();
      cleanup(dir3);
    }
  });

  it('rate limit generale 120/min condiviso tra REST e più socket WS per chiave; chiavi diverse isolate; OBS control 60/min indipendente', async () => {
    const dir4 = tempDir();
    const s4 = await startServer({ dataDir: dir4 });
    const obs4 = await startMockObs();
    try {
      const sess4 = await login(s4.base);
      await call(s4.base, sess4, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port: obs4.port, enabled: true });
      await waitUntil(() => s4.sf.ctx.integrations.status('obs') === 'connected', 5000);

      const keyA = (await call<{ key: string }>(s4.base, sess4, 'POST', '/api/v1/extapi/keys', { name: 'shared-A', scopes: ['status:read'] })).body.key;
      const keyB = (await call<{ key: string }>(s4.base, sess4, 'POST', '/api/v1/extapi/keys', { name: 'shared-B', scopes: ['status:read', 'obs:control'] })).body.key;

      // Key A: 50 REST + 40 WS (socket 1) + 30 WS (socket 2) = 120 richieste esatte nello stesso bucket.
      for (let i = 0; i < 50; i++) {
        expect((await extReq(s4.base, 'GET', '/api/ext/v1/status', keyA)).status).toBe(200);
      }
      const wsA1 = await openWs(`${s4.wsBase}/ws/ext`, { authorization: `Bearer ${keyA}` });
      const wsA2 = await openWs(`${s4.wsBase}/ws/ext`, { authorization: `Bearer ${keyA}` });
      await waitUntil(() => wsA1.msgs.some((m) => m.type === 'welcome') && wsA2.msgs.some((m) => m.type === 'welcome'), 3000);

      for (let i = 0; i < 40; i++) wsA1.ws.send(JSON.stringify({ type: 'request', id: `a1-${i}`, method: 'getStatus' }));
      for (let i = 0; i < 30; i++) wsA2.ws.send(JSON.stringify({ type: 'request', id: `a2-${i}`, method: 'getStatus' }));
      await waitUntil(
        () => wsA1.msgs.filter((m) => m.type === 'response').length >= 40 && wsA2.msgs.filter((m) => m.type === 'response').length >= 30,
        5000,
      );
      expect(wsA1.msgs.filter((m) => m.type === 'response').every((m) => m.ok === true)).toBe(true);
      expect(wsA2.msgs.filter((m) => m.type === 'response').every((m) => m.ok === true)).toBe(true);

      // 121ª richiesta su Key A: bloccata sia via REST (429) sia via WS (rate_limited).
      expect((await extReq(s4.base, 'GET', '/api/ext/v1/status', keyA)).status).toBe(429);
      wsA1.ws.send(JSON.stringify({ type: 'request', id: 'a1-over', method: 'getStatus' }));
      await waitUntil(() => wsA1.msgs.some((m) => m.id === 'a1-over'), 3000);
      expect(wsA1.msgs.find((m) => m.id === 'a1-over')).toMatchObject({ ok: false, code: 'rate_limited' });

      // Key B (stesso IP) ha il proprio bucket indipendente: sia REST sia WS funzionano.
      expect((await extReq(s4.base, 'GET', '/api/ext/v1/status', keyB)).status).toBe(200);
      const wsB = await openWs(`${s4.wsBase}/ws/ext`, { authorization: `Bearer ${keyB}` });
      await waitUntil(() => wsB.msgs.some((m) => m.type === 'welcome'), 3000);

      // Key B: 30 OBS control via REST + 30 OBS control via WS = 60 OK; 61° bloccato (REST 429, WS rate_limited),
      // ma il limite generale (120/min) su Key B ha ancora capienza quindi status:read continua a funzionare!
      for (let i = 0; i < 30; i++) {
        expect((await extReq(s4.base, 'POST', '/api/ext/v1/obs/scene', keyB, { sceneName: i % 2 === 0 ? 'Live' : 'BRB' })).status).toBe(200);
      }
      for (let i = 0; i < 30; i++) {
        wsB.ws.send(JSON.stringify({ type: 'request', id: `b-obs-${i}`, method: 'obsSelectScene', params: { sceneName: i % 2 === 0 ? 'Live' : 'BRB' } }));
      }
      await waitUntil(() => wsB.msgs.filter((m) => m.type === 'response').length >= 30, 5000);
      expect(wsB.msgs.filter((m) => m.type === 'response').every((m) => m.ok === true)).toBe(true);

      expect((await extReq(s4.base, 'POST', '/api/ext/v1/obs/scene', keyB, { sceneName: 'Live' })).status).toBe(429);
      wsB.ws.send(JSON.stringify({ type: 'request', id: 'b-obs-over', method: 'obsSelectScene', params: { sceneName: 'Live' } }));
      await waitUntil(() => wsB.msgs.some((m) => m.id === 'b-obs-over'), 3000);
      expect(wsB.msgs.find((m) => m.id === 'b-obs-over')).toMatchObject({ ok: false, code: 'rate_limited' });

      // Richiesta non-OBS sulla stessa chiave B ancora consentita dal bucket generale (61/120 usate).
      expect((await extReq(s4.base, 'GET', '/api/ext/v1/status', keyB)).status).toBe(200);

      wsA1.ws.close();
      wsA2.ws.close();
      wsB.ws.close();
    } finally {
      await obs4.close();
      await s4.close();
      cleanup(dir4);
    }
  });

  it('WebSocket /ws/ext rifiuta proprietà sconosciute in params su tutti i metodi con code invalid_input', async () => {
    await waitUntil(() => s.sf.ctx.integrations.status('obs') === 'connected', 5000);
    const act = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', {
      name: 'ws-params-action',
      queueId: 'default',
      subActions: [{ id: 'c1', type: 'core.comment', enabled: true, params: {} }],
    });
    expect(act.status).toBe(201);
    const allKey = (
      await call<{ key: string }>(s.base, sess, 'POST', '/api/v1/extapi/keys', {
        name: 'ws-all-params',
        scopes: ['actions:read', 'actions:run', 'events:write', 'globals:read', 'status:read', 'obs:read', 'obs:control'],
      })
    ).body.key;

    const c = await openWs(`${s.wsBase}/ws/ext`, { authorization: `Bearer ${allKey}` });
    await waitUntil(() => c.msgs.some((m) => m.type === 'welcome'), 3000);

    const req = async (id: string, method: string, params?: unknown) => {
      c.ws.send(JSON.stringify({ type: 'request', id, method, ...(params !== undefined ? { params } : {}) }));
      await waitUntil(() => c.msgs.some((m) => m.id === id), 3000);
      return c.msgs.find((m) => m.id === id)!;
    };

    // Parametri validi accettati.
    expect(await req('ok-actions', 'getActions')).toMatchObject({ ok: true });
    expect(await req('ok-do', 'doAction', { action: act.body.id, args: { x: 1 } })).toMatchObject({ ok: true });
    expect(await req('ok-pub', 'publish', { name: 'deck.ping', data: { n: 1 } })).toMatchObject({ ok: true });
    expect(await req('ok-glob', 'getGlobal', { name: 'counter' })).toMatchObject({ ok: true });
    expect(await req('ok-status', 'getStatus')).toMatchObject({ ok: true });
    expect(await req('ok-obs-st', 'obsGetStatus')).toMatchObject({ ok: true });
    expect(await req('ok-obs-sc', 'obsGetScenes')).toMatchObject({ ok: true });
    expect(await req('ok-obs-sel', 'obsSelectScene', { sceneName: 'Live' })).toMatchObject({ ok: true });
    expect(await req('ok-obs-mute', 'obsSetMute', { inputName: 'Mic', muted: false })).toMatchObject({ ok: true });
    expect(await req('ok-obs-out', 'obsControlOutput', { target: 'replay', action: 'save' })).toMatchObject({ ok: true });

    // Proprietà sconosciute o params non-oggetto rifiutati con invalid_input e mai inoltrati a OBS.
    const obsCountBefore = mockObs.requests.length;
    expect(await req('bad-arr', 'getStatus', ['x'])).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-actions', 'getActions', { extra: 1 })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-do', 'doAction', { action: act.body.id, extra: true })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-pub', 'publish', { name: 'deck.ping', extra: 1 })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-glob', 'getGlobal', { name: 'counter', extra: 1 })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-status', 'getStatus', { extra: 1 })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-obs-st', 'obsGetStatus', { extra: 1 })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-obs-sc', 'obsGetScenes', { extra: 1 })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-obs-sel', 'obsSelectScene', { sceneName: 'Live', requestType: 'OpenSourceProjector' })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-obs-mute', 'obsSetMute', { inputName: 'Mic', muted: true, requestType: 'SetInputVolume' })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await req('bad-obs-out', 'obsControlOutput', { target: 'stream', action: 'toggle', extra: 'x' })).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(mockObs.requests.length).toBe(obsCountBefore);

    c.ws.close();
  });
});
