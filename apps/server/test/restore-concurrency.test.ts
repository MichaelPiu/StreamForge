// ADR-030 (riavvio nello stesso processo dopo un ripristino): test aggiuntivi richiesti in revisione.
//
//  1. crash a ogni passo di applyPendingRestore → l'avvio successivo completa il ripristino
//  2. processo reale (src/main.ts): conferma del ripristino con richieste HTTP, overlay e
//     dashboard collegati, due conferme simultanee
//  3. SIGTERM subito dopo la conferma, e SIGKILL in momenti diversi del riavvio
import { describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import type { OverlayDto } from '@streamforge/shared';
import { applyPendingRestore, type RestoreStep } from '../src/core/backup.ts';
import { createLogger } from '../src/core/logger.ts';
import { ADMIN_PASSWORD, LogCapture, RawOverlayClient, type Session, call, cleanup, login, startServer, tempDir, testEvent } from './helpers.ts';

const serverDir = fileURLToPath(new URL('../', import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function downloadBackup(base: string, sess: Session): Promise<Buffer> {
  const res = await fetch(`${base}/api/v1/backup`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) }); // SR-10: password richiesta
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

async function upload(base: string, sess: Session, data: Buffer): Promise<number> {
  const res = await fetch(`${base}/api/v1/backup/restore/upload`, {
    method: 'POST',
    headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream' },
    body: data,
  });
  await res.arrayBuffer();
  return res.status;
}

/** Nomi degli utenti degli eventi nel database (lettura diretta, anche a server acceso: WAL). */
function eventNames(dataDir: string): string[] {
  const db = new DatabaseSync(join(dataDir, 'streamforge.db'), { readOnly: true });
  try {
    // Esclusi gli eventi interni del motore di automazione (avvio, timer, comandi): non hanno utente.
    return (db.prepare("SELECT user_display_name AS n FROM events WHERE NOT (platform = 'system' AND is_test = 0) ORDER BY id").all() as { n: string }[]).map((r) => r.n);
  } finally {
    db.close();
  }
}

function integrity(dataDir: string): string {
  const db = new DatabaseSync(join(dataDir, 'streamforge.db'), { readOnly: true });
  try {
    return (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
  } finally {
    db.close();
  }
}

/**
 * Installazione con 5 eventi "Prima*" salvati nel backup e 3 eventi "Dopo*" creati dopo:
 * dopo il ripristino devono esserci solo i primi. Ritorna la cartella dati con il ripristino
 * GIÀ preparato (pending.json) e il server spento, come subito prima del riavvio.
 */
async function stagedInstallation(): Promise<{ dataDir: string; backup: Buffer }> {
  const s = await startServer();
  const sess = await login(s.base);
  await call(s.base, sess, 'POST', '/api/v1/overlays', { name: 'Avvisi' });
  for (let i = 0; i < 5; i++) await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `Prima${i}` }));
  const backup = await downloadBackup(s.base, sess);
  for (let i = 0; i < 3; i++) await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `Dopo${i}` }));
  expect(await upload(s.base, sess, backup)).toBe(200);
  const r = await call(s.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
  expect(r.status).toBe(200);
  await s.sf.restartRequested;
  await s.close();
  expect(existsSync(join(s.dataDir, 'restore', 'pending.json'))).toBe(true);
  return { dataDir: s.dataDir, backup };
}

describe('ripristino interrotto a metà (crash simulato dopo ogni passo)', () => {
  const steps: RestoreStep[] = ['old_moved', 'db_installed', 'master_key', 'recovery', 'done'];
  for (const crashAt of steps) {
    it(`crash dopo "${crashAt}": l'avvio successivo completa il ripristino`, async () => {
      const { dataDir } = await stagedInstallation();
      try {
        const log = createLogger({ level: 'debug', destination: new LogCapture() });
        expect(() =>
          applyPendingRestore(dataDir, log, {
            onStep: (st) => {
              if (st === crashAt) throw new Error('crash simulato');
            },
          }),
        ).toThrow('crash simulato');

        // Avvio normale sulla stessa cartella: riprende da dove si era fermato.
        const s = await startServer({ dataDir });
        try {
          const sess = await login(s.base);
          const st = await call<{ state: string }>(s.base, sess, 'GET', '/api/v1/security/status');
          expect(st.body.state).toBe('ready');
          const names = eventNames(dataDir);
          expect(names.filter((n) => n.startsWith('Prima'))).toHaveLength(5);
          expect(names.some((n) => n.startsWith('Dopo'))).toBe(false);
          expect(existsSync(join(dataDir, 'restore', 'pending.json'))).toBe(false);
          expect(readdirSync(join(dataDir, 'restore'))).toEqual([]); // nessun file residuo (es. -wal/-shm della verifica)
          const ov = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
          expect(ov.body[0]!.url).toMatch(/\/overlay\/events\//); // il token si decifra: chiave giusta
          // Il database sostituito è conservato per tornare indietro a mano.
          const pre = readdirSync(join(dataDir, 'backups')).find((d) => d.startsWith('pre-restore-'))!;
          expect(existsSync(join(dataDir, 'backups', pre, 'streamforge.db'))).toBe(true);
          expect(integrity(dataDir)).toBe('ok');
        } finally {
          await s.close();
        }
      } finally {
        cleanup(dataDir);
      }
    });
  }
});

// --- Processo reale ---

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

interface Proc {
  child: ChildProcess;
  base: string;
  wsBase: string;
  lines: { t: number; msg: string; level: number }[];
  exited: Promise<number | null>;
}

function spawnServer(dataDir: string, port: number): Proc {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.ts'], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD, LOG_LEVEL: 'info', API_RATE_LIMIT_PER_MINUTE: '1000000', TEST_EVENTS_PER_MINUTE: '1000000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: Proc['lines'] = [];
  let buf = '';
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const j = JSON.parse(line) as { msg: string; level: number };
        lines.push({ t: performance.now(), msg: j.msg, level: j.level });
      } catch {
        lines.push({ t: performance.now(), msg: line, level: 0 });
      }
    }
  });
  child.stderr!.on('data', () => {});
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  return { child, base: `http://127.0.0.1:${port}`, wsBase: `ws://127.0.0.1:${port}`, lines, exited };
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 15_000, what = 'condizione'): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(20);
  }
}

const healthy = async (base: string) => {
  try {
    return (await fetch(`${base}/healthz`)).ok;
  } catch {
    return false;
  }
};
const listening = (p: Proc) => p.lines.filter((l) => l.msg === 'StreamForge in ascolto').length;

interface WriterResult {
  name: string;
  start: number;
  end: number;
  status: number | 'network';
}

/** Scrittori concorrenti: inviano eventi senza sosta; su 401 rifanno il login (sessioni revocate). */
function writers(base: string, n: number) {
  const results: WriterResult[] = [];
  let stop = false;
  let seq = 0;
  const loops = Array.from({ length: n }, async (_, w) => {
    let sess: Session | null = null;
    while (!stop) {
      try {
        sess ??= await login(base);
      } catch {
        await sleep(20);
        continue;
      }
      const name = `W${w}-${seq++}`;
      const start = performance.now();
      try {
        const r = await call(base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: name }));
        results.push({ name, start, end: performance.now(), status: r.status });
        if (r.status === 401) sess = null;
      } catch {
        results.push({ name, start, end: performance.now(), status: 'network' });
        await sleep(10);
      }
    }
  });
  return {
    results,
    stop: async () => {
      stop = true;
      await Promise.all(loops);
    },
  };
}

describe('processo reale: ripristino con richieste e connessioni concorrenti', () => {
  it('scrittori, overlay e dashboard collegati, due conferme simultanee: un solo riavvio, nessun errore 500, dati coerenti', async () => {
    const dataDir = tempDir();
    const p = spawnServer(dataDir, await freePort());
    try {
      await waitFor(() => healthy(p.base), 15_000, 'avvio');
      const pid = p.child.pid;
      const sess = await login(p.base);
      const ov = await call<OverlayDto>(p.base, sess, 'POST', '/api/v1/overlays', { name: 'Avvisi' });
      const token = ov.body.url!.split('/').pop()!;
      for (let i = 0; i < 20; i++) await call(p.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `Prima${i}` }));
      const backup = await downloadBackup(p.base, sess);
      for (let i = 0; i < 10; i++) await call(p.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `Dopo${i}` }));
      expect(await upload(p.base, sess, backup)).toBe(200);

      // Overlay (OBS) e dashboard collegati durante il ripristino.
      const overlay = new RawOverlayClient(`${p.wsBase}/ws/overlay`);
      await overlay.opened();
      overlay.send({ type: 'hello', protocol: 1, token, lastSeq: null });
      await overlay.waitFor((c) => c.messages.some((m) => m.type === 'welcome'));
      const admin = new WebSocket(`${p.wsBase}/ws/admin`, { headers: { cookie: sess.cookie, origin: p.base } });
      const adminClosed = new Promise<number>((r) => admin.once('close', (code) => r(code)));
      await new Promise((r, j) => {
        admin.once('open', r);
        admin.once('error', j);
      });

      const w = writers(p.base, 4);
      await sleep(300);
      const applies = await Promise.all(
        [0, 1].map(() =>
          call(p.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD }).then(
            (r) => r.status,
            () => 'network' as const,
          ),
        ),
      );
      await waitFor(() => listening(p) >= 2, 15_000, 'riavvio');
      const readyAt = p.lines.filter((l) => l.msg === 'StreamForge in ascolto')[1]!.t;
      await sleep(700); // gli scrittori continuano sul server ripristinato
      await w.stop();

      // Una sola conferma accettata; l'altra trova il file già consumato o il server in chiusura.
      expect(applies.filter((s) => s === 200)).toHaveLength(1);
      for (const s of applies) expect([200, 404, 503, 'network']).toContain(s);
      expect(p.lines.filter((l) => l.msg === 'Riavvio del server')).toHaveLength(1);
      expect(p.child.exitCode).toBeNull();
      expect(p.child.pid).toBe(pid);

      // Nessun errore interno; solo esiti attesi durante la finestra di riavvio.
      const statuses = new Set(w.results.map((r) => r.status));
      for (const s of statuses) expect([201, 401, 503, 'network']).toContain(s);
      expect(p.lines.filter((l) => l.level >= 50)).toEqual([]);

      // Database: integro, contenuto = backup + soli eventi accettati dal server ripristinato.
      expect(integrity(dataDir)).toBe('ok');
      const names = new Set(eventNames(dataDir));
      expect([...names].filter((n) => n.startsWith('Prima'))).toHaveLength(20);
      expect([...names].some((n) => n.startsWith('Dopo'))).toBe(false);
      const acked = w.results.filter((r) => r.status === 201);
      const afterRestart = acked.filter((r) => r.start > readyAt);
      expect(afterRestart.length).toBeGreaterThan(0);
      for (const r of afterRestart) expect(names.has(r.name), r.name).toBe(true);
      // Un evento accettato e poi assente può esserlo solo se accettato prima del ripristino (stato del backup).
      for (const r of acked.filter((x) => !names.has(x.name))) expect(r.end).toBeLessThan(readyAt);
      // Nessun evento "a metà": ognuno nel DB è del backup o è stato confermato da uno scrittore.
      const ackedNames = new Set(acked.map((r) => r.name));
      for (const n of names) expect(n.startsWith('Prima') || ackedNames.has(n), n).toBe(true);

      if (process.env.SF_TEST_VERBOSE) {
        const count = (st: WriterResult['status']) => w.results.filter((r) => r.status === st).length;
        const restartLine = p.lines.find((l) => l.msg === 'Riavvio richiesto')!;
        console.info(
          JSON.stringify({ applies, requests: w.results.length, s201: count(201), s401: count(401), s503: count(503), network: count('network'), ackedAfterRestart: afterRestart.length, ackedThenLost: acked.filter((x) => !names.has(x.name)).length, restartWindowMs: Math.round(readyAt - restartLine.t) }),
        );
      }

      // Connessioni: chiuse in modo ordinato; la vecchia sessione non vale più; l'overlay si ricollega.
      await overlay.waitFor((c) => c.closed !== null, 5000);
      expect(overlay.closed!.code).toBe(1001);
      expect(await adminClosed).toBe(1001);
      expect((await call(p.base, sess, 'GET', '/api/v1/events')).status).toBe(401);
      const again = new RawOverlayClient(`${p.wsBase}/ws/overlay`);
      await again.opened();
      again.send({ type: 'hello', protocol: 1, token, lastSeq: 0 });
      await again.waitFor((c) => c.messages.some((m) => m.type === 'welcome'));
      again.close();

      // Arresto pulito dopo il riavvio interno.
      p.child.kill('SIGTERM');
      expect(await p.exited).toBe(0);
      expect(p.lines.at(-1)!.msg).toBe('Arresto completato');
    } finally {
      p.child.kill('SIGKILL');
      cleanup(dataDir);
    }
  }, 60_000);

  it('SIGTERM subito dopo la conferma e SIGKILL durante il riavvio: al riavvio successivo il ripristino è completo', async () => {
    // Un'installazione di partenza con un backup già caricato, copiata per ogni prova.
    const template = tempDir();
    const p0 = spawnServer(template, await freePort());
    let backup: Buffer;
    try {
      await waitFor(() => healthy(p0.base));
      const sess = await login(p0.base);
      await call(p0.base, sess, 'POST', '/api/v1/overlays', { name: 'Avvisi' });
      for (let i = 0; i < 5; i++) await call(p0.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `Prima${i}` }));
      backup = await downloadBackup(p0.base, sess);
      for (let i = 0; i < 3; i++) await call(p0.base, sess, 'POST', '/api/v1/events/test', testEvent({ displayName: `Dopo${i}` }));
      p0.child.kill('SIGTERM');
      expect(await p0.exited).toBe(0);
    } finally {
      p0.child.kill('SIGKILL');
    }

    const cases: { signal: NodeJS.Signals; delayMs: number }[] = [
      { signal: 'SIGTERM', delayMs: 0 },
      { signal: 'SIGKILL', delayMs: 0 },
      { signal: 'SIGKILL', delayMs: 15 },
      { signal: 'SIGKILL', delayMs: 60 },
      { signal: 'SIGKILL', delayMs: 200 },
    ];
    try {
      for (const c of cases) {
        const dataDir = tempDir();
        cpSync(template, dataDir, { recursive: true });
        const p = spawnServer(dataDir, await freePort());
        try {
          await waitFor(() => healthy(p.base));
          const sess = await login(p.base);
          expect(await upload(p.base, sess, backup!)).toBe(200);
          const w = writers(p.base, 2);
          await sleep(100);
          const r = await call(p.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
          expect(r.status).toBe(200);
          if (c.delayMs) await sleep(c.delayMs);
          p.child.kill(c.signal);
          const code = await p.exited;
          await w.stop();
          if (c.signal === 'SIGTERM') expect(code, JSON.stringify(c)).toBe(0);

          const q = spawnServer(dataDir, await freePort());
          try {
            await waitFor(() => healthy(q.base));
            const names = eventNames(dataDir);
            const label = `${c.signal} dopo ${c.delayMs} ms`;
            expect(names.filter((n) => n.startsWith('Prima')), label).toHaveLength(5);
            expect(names.some((n) => n.startsWith('Dopo')), label).toBe(false);
            // Eventi degli scrittori presenti solo se scritti dal server già ripristinato prima del segnale:
            // confermati (201) oppure salvati con la risposta persa per l'uccisione del processo ('network',
            // il client riprova con la stessa chiave di idempotenza). Mai un evento rifiutato con un errore HTTP.
            const possible = new Set(w.results.filter((x) => x.status === 201 || x.status === 'network').map((x) => x.name));
            for (const n of names.filter((x) => x.startsWith('W'))) expect(possible.has(n), `${label}: ${n}`).toBe(true);
            expect(existsSync(join(dataDir, 'restore', 'pending.json')), label).toBe(false);
            expect(integrity(dataDir), label).toBe('ok');
            const s2 = await login(q.base);
            expect((await call<{ state: string }>(q.base, s2, 'GET', '/api/v1/security/status')).body.state, label).toBe('ready');
            expect(q.lines.filter((l) => l.level >= 50), label).toEqual([]);
            q.child.kill('SIGTERM');
            expect(await q.exited).toBe(0);
          } finally {
            q.child.kill('SIGKILL');
          }
        } finally {
          p.child.kill('SIGKILL');
          cleanup(dataDir);
        }
      }
    } finally {
      cleanup(template);
    }
  }, 120_000);
});
