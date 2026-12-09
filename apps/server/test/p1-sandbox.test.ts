import { fork } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SandboxHost, sandboxLayout } from '../src/core/sandbox/host.ts';
import { cleanup, tempDir } from './helpers.ts';

// Platform Completion, fase 1: sandbox degli script. Test di isolamento e di limiti contro il
// processo sandbox reale (permission model di Node + QuickJS), non contro una simulazione.

const input = (args: Record<string, unknown> = {}, globals: Record<string, unknown> = {}) => ({ args, globals, action: { id: 'a1', name: 'Azione' } });
const host = new SandboxHost({ idleMs: 60_000 });
afterAll(() => host.stop());

describe('sandbox degli script: esecuzione', () => {
  it('risultato, log, argomenti e globali richiesti tornano al server come dati', async () => {
    const r = await host.run('console.log("ciao", args.user); sf.setArg("x", 41 + 1); sf.setGlobal("g", { a: [1, 2] }); return { doppio: args.n * 2, ev: event.user, az: action.name };', input({ user: 'mario', n: 21 }));
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result).toEqual({ doppio: 42, ev: 'mario', az: 'Azione' });
    expect(r.logs).toEqual([{ level: 'info', text: 'ciao mario' }]);
    expect(r.setArgs).toEqual([['x', 42]]);
    expect(r.setGlobals).toEqual([['g', { a: [1, 2] }]]);
  });

  it('i dati in ingresso sono copie congelate', async () => {
    const r = await host.run('args.n = 5; return args.n;', input({ n: 1 }));
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe('runtime');
    expect(r.error?.message).toMatch(/read-only/);
  });

  it('errori con il numero di riga dello script', async () => {
    const r = await host.run('const a = 1;\nconst b = 2;\nthrow new Error("rotto");', input());
    expect(r.error).toMatchObject({ kind: 'runtime', message: 'rotto', line: 3 });
    const s = await host.check('const x = 1;\nreturn (;');
    expect(s.ok).toBe(false);
    expect(s.error).toMatchObject({ kind: 'syntax', line: 2 });
    expect((await host.check('return 1;')).ok).toBe(true);
  });
});

describe('sandbox degli script: isolamento', () => {
  it('nessuna API di Node, rete, timer o moduli dentro QuickJS', async () => {
    const r = await host.run(
      `return ['require','process','fetch','XMLHttpRequest','WebSocket','setTimeout','setInterval','Buffer','module','std','os','importScripts','ArrayBuffer','Uint8Array','SharedArrayBuffer','WebAssembly','Atomics']
        .filter((k) => typeof globalThis[k] !== 'undefined');`,
      input(),
    );
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result).toEqual([]);
  });

  it('il costruttore di Function e eval restano dentro QuickJS', async () => {
    const r = await host.run('const f = (function(){}).constructor("return typeof process + typeof require"); return [f(), eval("typeof globalThis.process")];', input());
    expect(r.result).toEqual(['undefinedundefined', 'undefined']);
  });

  it('import dinamico rifiutato', async () => {
    const r = await host.run('return import("node:fs").then(() => "caricato", (e) => "rifiutato");', input());
    // Nessun caricatore di moduli: la promessa non produce un modulo; il risultato non è "caricato".
    expect(JSON.stringify(r.result ?? r.error)).not.toContain('caricato');
  });

  it('il processo sandbox non legge la cartella dati e non apre connessioni (permission model)', async () => {
    // Percorso reale: il permission model confronta i percorsi risolti (/var → /private/var su macOS).
    const dir = realpathSync(tempDir());
    try {
      const secret = join(dir, 'master.key');
      writeFileSync(secret, 'segreto');
      const probe = join(dir, 'probe.mjs');
      writeFileSync(
        probe,
        `import { readFileSync } from 'node:fs'; import net from 'node:net'; import { spawnSync } from 'node:child_process';
         const out = {};
         try { readFileSync(${JSON.stringify(secret)}); out.read = 'ok'; } catch (e) { out.read = e.code; }
         try { spawnSync('ls'); out.spawn = 'ok'; } catch (e) { out.spawn = e.code; }
         out.net = await new Promise((res) => { try { const s = net.connect(1, '127.0.0.1'); s.on('error', (e) => res(e.code)); s.on('connect', () => res('ok')); } catch (e) { res(e.code); } });
         out.env = Object.keys(process.env).filter((k) => k !== 'NODE_OPTIONS' && k !== '__CF_USER_TEXT_ENCODING');
         process.send(out);`,
      );
      // __CF_USER_TEXT_ENCODING è aggiunta da macOS a ogni processo (codifica del testo, nessun segreto).
      // Stessi flag del processo sandbox: lettura solo dei percorsi della sandbox (più lo script di prova).
      const l = sandboxLayout();
      const child = fork(probe, [], { execArgv: ['--permission', ...l.readPaths.map((p) => `--allow-fs-read=${p}`), `--allow-fs-read=${probe}`], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const out = await new Promise<Record<string, unknown>>((res, rej) => {
        child.once('message', (m) => res(m as Record<string, unknown>));
        child.once('exit', (code) => rej(new Error(`processo di prova terminato (${code})`)));
      });
      child.kill();
      expect(out.read).toBe('ERR_ACCESS_DENIED');
      expect(out.spawn).toBe('ERR_ACCESS_DENIED');
      expect(out.net).toBe('ERR_ACCESS_DENIED');
      expect(out.env).toEqual([]);
      expect(l.readPaths.some((p) => p.startsWith(dir))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });
});

describe('sandbox degli script: limiti', () => {
  it('un ciclo infinito si interrompe alla scadenza e il server resta reattivo', async () => {
    let ticks = 0;
    const t = setInterval(() => ticks++, 20);
    const r = await host.run('while (true) {}', input(), { timeoutMs: 400 });
    clearInterval(t);
    expect(r.error?.kind).toBe('timeout');
    // Il ciclo gira in un altro processo: il server ha continuato a lavorare.
    expect(ticks).toBeGreaterThanOrEqual(10);
    expect((await host.run('return 1 + 1;', input())).result).toBe(2);
  });

  it('prologo fidato non interrotto con timeoutMs minimo (10 ms) né sotto contesa CPU; ciclo infinito comunque interrotto', async () => {
    // 1. Esecuzioni ripetute con timeoutMs minimo: il prologo completa sempre e lo script valido ritorna ok.
    for (let i = 0; i < 8; i++) {
      const r = await host.run(`return ${i} + 1;`, input(), { timeoutMs: 10 });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      expect(r.result).toBe(i + 1);
    }
    // 2. Contesa CPU: più processi sandbox avviati e invocati in parallelo con timeoutMs minimo (10 ms).
    const hosts = Array.from({ length: 4 }, () => new SandboxHost({ idleMs: 10_000 }));
    try {
      const results = await Promise.all(
        hosts.flatMap((h, idx) => [
          h.run(`return { idx: ${idx}, ok: true };`, input(), { timeoutMs: 10 }),
          h.run(`console.log("c", ${idx}); return args.v * 2;`, input({ v: idx + 1 }), { timeoutMs: 10 }),
        ]),
      );
      for (const r of results) {
        expect(r.ok, JSON.stringify(r.error)).toBe(true);
        expect(r.error?.message ?? '').not.toMatch(/Prologo della sandbox non valido/);
      }
    } finally {
      await Promise.all(hosts.map((h) => h.stop()));
    }
    // 3. Un ciclo infinito con timeoutMs minimo viene comunque interrotto entro il limite, senza errore di prologo.
    const t0 = performance.now();
    const inf = await host.run('while (true) {}', input(), { timeoutMs: 25 });
    const elapsed = performance.now() - t0;
    expect(inf.ok).toBe(false);
    expect(inf.error?.kind).toBe('timeout');
    expect(inf.error?.message).toBe('Tempo massimo superato (25 ms)');
    expect(elapsed).toBeLessThan(1500);
  });

  it('esaurimento della memoria: errore, processo ricreato, esecuzioni successive regolari', async () => {
    const before = host.status().starts;
    const r = await host.run('const a = []; while (true) a.push({ s: String(a.length).padEnd(4096, "y") });', input(), { timeoutMs: 8000 });
    expect(r.error?.kind).toBe('memory');
    const after = await host.run('return "vivo";', input());
    expect(after.result).toBe('vivo');
    expect(host.status().starts).toBe(before + 1);
  });

  it('stack overflow', async () => {
    const r = await host.run('const f = () => f(); f();', input());
    expect(r.error?.kind).toBe('memory');
    expect(r.error?.message).toMatch(/stack/);
  });

  it('output, log e scritture limitati', async () => {
    const big = await host.run('return "x".repeat(2 * 1024 * 1024);', input(), { maxOutputBytes: 64 * 1024 });
    expect(big.ok).toBe(false);
    expect(big.error?.kind).toBe('output');
    const logs = await host.run('for (let i = 0; i < 5000; i++) console.log(i); return 1;', input(), { maxLogLines: 50 });
    expect(logs.ok).toBe(true);
    expect(logs.logs.length).toBe(50);
    const writes = await host.run('for (let i = 0; i < 500; i++) sf.setArg("a" + i, i);', input());
    expect(writes.ok).toBe(false);
    expect(writes.error?.message).toMatch(/Troppe scritture/);
    const name = await host.run('sf.setGlobal("../x", 1);', input());
    expect(name.error?.message).toMatch(/Nome non valido/);
  });

  it('esecuzioni concorrenti in fila, coda limitata', async () => {
    const h = new SandboxHost({ maxQueue: 3 });
    try {
      const all = await Promise.all(Array.from({ length: 6 }, (_, i) => h.run(`return ${i} * 10;`, input())));
      // Una in corso più tre in attesa; le altre due rifiutate subito.
      expect(all.filter((r) => r.ok).map((r) => r.result)).toEqual([0, 10, 20, 30]);
      expect(all.filter((r) => !r.ok).every((r) => /Troppi script/.test(r.error?.message ?? ''))).toBe(true);
    } finally {
      await h.stop();
    }
  });

  it('il processo parte al primo script e si ferma quando resta inattivo', async () => {
    const h = new SandboxHost({ idleMs: 100 });
    try {
      expect(h.status().running).toBe(false);
      await h.run('return 1;', input());
      expect(h.status().running).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      expect(h.status().running).toBe(false);
    } finally {
      await h.stop();
    }
  });
});
