import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import WebSocket from 'ws';
import type { OverlayEventPayload, OverlayServerMessage } from '@streamforge/shared';
import { loadConfig, type Config } from '../src/core/config.ts';
import { LogRing, createLogger } from '../src/core/logger.ts';
import { buildApp, type StreamForge } from '../src/app.ts';

export const ADMIN_PASSWORD = 'password-di-test-1234';

/** Cattura tutto ciò che viene scritto nei log, per verificare che non contenga segreti. */
export class LogCapture extends Writable {
  text = '';
  override _write(chunk: Buffer, _enc: string, cb: () => void) {
    this.text += chunk.toString();
    cb();
  }
}

export function tempDir(prefix = 'sf-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export interface TestServer {
  sf: StreamForge;
  base: string;
  wsBase: string;
  dataDir: string;
  logs: LogCapture;
  config: Config;
  close(): Promise<void>;
}

export async function startServer(opts: { dataDir?: string; env?: Record<string, string>; port?: number } = {}): Promise<TestServer> {
  const dataDir = opts.dataDir ?? tempDir();
  const config = loadConfig({ DATA_DIR: dataDir, PORT: String(opts.port ?? 0), HOST: '127.0.0.1', ADMIN_PASSWORD, LOG_LEVEL: 'debug', ...opts.env });
  const logs = new LogCapture();
  const log = createLogger({ level: 'debug', destination: logs, ring: new LogRing() });
  const sf = await buildApp(config, { log });
  const addr = await sf.listen();
  const port = new URL(addr).port;
  return {
    sf,
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    dataDir,
    logs,
    config,
    close: () => sf.close(),
  };
}

export function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

export interface Session {
  cookie: string;
  csrf: string;
}

export async function login(base: string, username = 'admin', password = ADMIN_PASSWORD): Promise<Session> {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  if (res.status !== 200) throw new Error(`login fallito: ${res.status} ${await res.text()}`);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('sf_session='))!.split(';')[0]!;
  const { csrfToken } = (await res.json()) as { csrfToken: string };
  return { cookie, csrf: csrfToken };
}

export async function call<T = unknown>(base: string, s: Session | null, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (s) {
    headers.cookie = s.cookie;
    if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  }
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

let counter = 0;
export function testEvent(overrides: Record<string, unknown> = {}) {
  return { type: 'follow', displayName: 'Tester', idempotencyKey: `key-${Date.now()}-${counter++}`, ...overrides };
}

/** Client overlay minimale per i test, basato sul protocollo reale. */
export class RawOverlayClient {
  ws: WebSocket;
  messages: OverlayServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  private waiters: (() => void)[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('message', (d) => {
      this.messages.push(JSON.parse(String(d)) as OverlayServerMessage);
      this.waiters.splice(0).forEach((w) => w());
    });
    this.ws.on('close', (code, reason) => {
      this.closed = { code, reason: String(reason) };
      this.waiters.splice(0).forEach((w) => w());
    });
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  async waitFor(pred: (c: RawOverlayClient) => boolean, timeoutMs = 3000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!pred(this)) {
      if (Date.now() > end) throw new Error(`timeout; messaggi: ${JSON.stringify(this.messages)}; closed: ${JSON.stringify(this.closed)}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
  }

  /** Messaggi "event" con payload di evento (i comandi "sf.*" degli overlay sono esclusi). */
  events(): { type: 'event'; seq: number; payload: OverlayEventPayload }[] {
    return this.messages.filter((m) => m.type === 'event' && !m.payload.type.startsWith('sf.')) as { type: 'event'; seq: number; payload: OverlayEventPayload }[];
  }

  close() {
    this.ws.close();
  }
}

export async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 3000, stepMs = 25): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('waitUntil: timeout');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
