import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestServer, cleanup, startServer, tempDir } from './helpers.ts';

describe('interfaccia web servita dal server', () => {
  let s: TestServer;
  let pub: string;
  beforeAll(async () => {
    pub = tempDir('sf-public-');
    mkdirSync(join(pub, 'dashboard', 'assets'), { recursive: true });
    mkdirSync(join(pub, 'overlay', 'assets'), { recursive: true });
    writeFileSync(join(pub, 'dashboard', 'index.html'), '<!doctype html><title>DASHBOARD</title>');
    writeFileSync(join(pub, 'dashboard', 'assets', 'app-abc.js'), 'console.log(1)');
    writeFileSync(join(pub, 'overlay', 'index.html'), '<!doctype html><title>OVERLAY</title>');
    writeFileSync(join(pub, 'overlay', 'assets', 'ov-abc.js'), 'console.log(2)');
    s = await startServer({ env: { PUBLIC_DIR: pub } });
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
    cleanup(pub);
  });

  it('le rotte della SPA (anche /overlays, /events) restituiscono la dashboard senza cache', async () => {
    for (const path of ['/', '/overlays', '/events', '/settings']) {
      const r = await fetch(`${s.base}${path}`);
      expect(r.status, path).toBe(200);
      expect(await r.text(), path).toContain('DASHBOARD');
      expect(r.headers.get('cache-control'), path).toBe('no-store');
    }
  });

  it('la pagina overlay è servita senza login, senza cache e senza referrer', async () => {
    const r = await fetch(`${s.base}/overlay/events/qualsiasi-token-di-prova-123456`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('OVERLAY');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('asset con hash in cache a lungo termine', async () => {
    const a = await fetch(`${s.base}/assets/app-abc.js`);
    expect(a.status).toBe(200);
    expect(a.headers.get('cache-control')).toContain('immutable');
    const b = await fetch(`${s.base}/overlay-assets/assets/ov-abc.js`);
    expect(b.status).toBe(200);
  });

  it('API e risorse riservate inesistenti → 404 JSON, non la dashboard', async () => {
    for (const path of ['/api/v1/nulla', '/overlay-assets/manca.js', '/ws/nulla']) {
      const r = await fetch(`${s.base}${path}`);
      expect(r.status, path).toBe(404);
      expect(await r.text(), path).not.toContain('DASHBOARD');
    }
  });
});
