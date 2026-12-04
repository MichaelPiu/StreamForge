import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from '../logger.ts';
import type { SandboxRequest, SandboxResponse } from './runner.ts';

export type { SandboxResponse };

/**
 * Sandbox degli script delle automazioni (lato server). ADR-024, Platform Completion D-1.
 *
 * Difesa a strati:
 * 1. **Processo separato.** Il codice dell'utente non gira mai nel processo del server. Un crash, un
 *    ciclo o un esaurimento di memoria colpiscono solo il processo sandbox, che viene ricreato.
 * 2. **Permission model di Node** (`--permission`): lettura solo della cartella della sandbox; nessuna
 *    scrittura, rete, processo figlio, worker, addon, WASI o inspector. Ambiente vuoto: nessuna
 *    variabile del server (password, chiavi) arriva al figlio.
 * 3. **QuickJS (WASM).** Lo script non vede né Node né il processo: solo l'API `sf`, `console` e
 *    copie JSON congelate dei dati che il server sceglie di passare.
 * 4. **Limiti.** Scadenza per esecuzione (interruzione dentro QuickJS) e watchdog nel server che
 *    termina il processo se non risponde; tetto rigido della memoria WASM del processo; limiti di
 *    output, righe di log e scritture.
 *
 * Il processo parte solo al primo script e si ferma dopo un periodo senza esecuzioni: chi non usa
 * gli script non paga RAM né CPU.
 */

export interface SandboxLimits {
  /** Durata massima di un'esecuzione (ms). */
  timeoutMs: number;
  /** Byte massimi di risultato, log e scritture insieme. */
  maxOutputBytes: number;
  maxLogLines: number;
}

export interface SandboxOptions {
  log?: Logger;
  /** Tetto della memoria WASM del processo sandbox, in MB (24–512). */
  memoryMb?: number;
  /** Esecuzioni in attesa oltre quella in corso. Oltre: rifiuto immediato. */
  maxQueue?: number;
  /** Arresto del processo dopo questo periodo senza esecuzioni (ms). */
  idleMs?: number;
  /** Margine del watchdog oltre la scadenza dell'esecuzione (ms). */
  graceMs?: number;
}

export interface SandboxStatus {
  running: boolean;
  pid: number | null;
  starts: number;
  kills: number;
  runs: number;
  queued: number;
  memoryMb: number;
}

export const DEFAULT_SCRIPT_LIMITS: SandboxLimits = { timeoutMs: 1000, maxOutputBytes: 256 * 1024, maxLogLines: 200 };
export const MAX_SCRIPT_TIMEOUT_MS = 10_000;
/** Byte UTF-8 del codice (il validatore delle azioni limita a 64 K caratteri). */
export const MAX_SCRIPT_CODE_BYTES = 256 * 1024;

interface Pending {
  req: SandboxRequest;
  resolve: (r: SandboxResponse) => void;
  timer: NodeJS.Timeout | null;
  /** Processo a cui è stata inviata (un processo che termina fa fallire solo le proprie richieste). */
  sentTo?: ChildProcess;
}

interface Layout {
  runner: string;
  wasm: string | null;
  readPaths: string[];
}

/** Trova il runner: compilato (`dist/sandbox/`) oppure sorgente (sviluppo e test). */
export function sandboxLayout(): Layout {
  const here = dirname(fileURLToPath(import.meta.url));
  // Bundle: questo codice sta in dist/main.js o in dist/chunks/*.js; il runner in dist/sandbox/.
  for (const dir of [join(here, 'sandbox'), join(here, '..', 'sandbox')]) {
    const runner = join(dir, 'runner.mjs');
    if (existsSync(runner)) return { runner, wasm: join(dir, 'quickjs.wasm'), readPaths: [dir + '/'] };
  }
  // Sorgente: runner.ts accanto a questo file, pacchetti QuickJS in node_modules.
  const runner = join(here, 'runner.ts');
  let dir = here;
  for (let i = 0; i < 8; i++) {
    const nm = join(dir, 'node_modules');
    if (existsSync(join(nm, 'quickjs-emscripten-core'))) {
      const pk = ['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync', '@jitl/quickjs-ffi-types'].map((p) => join(nm, p) + '/');
      return { runner, wasm: join(nm, '@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm'), readPaths: [here + '/', ...pk] };
    }
    dir = dirname(dir);
  }
  throw new Error('Sandbox degli script: pacchetti QuickJS non trovati');
}

export class SandboxHost {
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private readonly queue: Pending[] = [];
  private current: Pending | null = null;
  private seq = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly memoryMb: number;
  private readonly maxQueue: number;
  private readonly idleMs: number;
  private readonly graceMs: number;
  private readonly stats = { starts: 0, kills: 0, runs: 0 };

  private readonly o: SandboxOptions;

  constructor(o: SandboxOptions = {}) {
    this.o = o;
    this.memoryMb = Math.min(Math.max(Math.round(o.memoryMb ?? 64), 24), 512);
    this.maxQueue = o.maxQueue ?? 50;
    this.idleMs = o.idleMs ?? 5 * 60_000;
    this.graceMs = o.graceMs ?? 2000;
  }

  status(): SandboxStatus {
    return { running: !!this.child, pid: this.child?.pid ?? null, starts: this.stats.starts, kills: this.stats.kills, runs: this.stats.runs, queued: this.queue.length, memoryMb: this.memoryMb };
  }

  /** Esegue uno script. Non lancia mai: gli errori tornano in `error`. */
  run(code: string, input: NonNullable<SandboxRequest['input']>, limits: Partial<SandboxLimits> = {}): Promise<SandboxResponse> {
    return this.submit('run', code, input, limits);
  }

  /** Controllo della sintassi senza esecuzione. */
  check(code: string): Promise<SandboxResponse> {
    return this.submit('check', code, undefined, {});
  }

  /** Ferma il processo (spegnimento del server o del modulo). Le richieste in attesa falliscono. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const p of this.queue.splice(0)) p.resolve(this.fail(p.req.id, 'internal', 'Sandbox fermata'));
    this.kill('stop');
  }

  private submit(op: SandboxRequest['op'], code: string, input: SandboxRequest['input'], l: Partial<SandboxLimits>): Promise<SandboxResponse> {
    const id = ++this.seq;
    if (this.stopped) return Promise.resolve(this.fail(id, 'internal', 'Sandbox fermata'));
    if (typeof code !== 'string' || Buffer.byteLength(code) > MAX_SCRIPT_CODE_BYTES) return Promise.resolve(this.fail(id, 'syntax', `Script vuoto o oltre ${MAX_SCRIPT_CODE_BYTES / 1024} KB`));
    if (this.queue.length >= this.maxQueue) return Promise.resolve(this.fail(id, 'internal', 'Troppi script in attesa: riprova tra poco'));
    const limits = {
      timeoutMs: Math.min(Math.max(Math.round(l.timeoutMs ?? DEFAULT_SCRIPT_LIMITS.timeoutMs), 10), MAX_SCRIPT_TIMEOUT_MS),
      maxOutputBytes: Math.min(Math.max(l.maxOutputBytes ?? DEFAULT_SCRIPT_LIMITS.maxOutputBytes, 1024), 1024 * 1024),
      maxLogLines: Math.min(Math.max(l.maxLogLines ?? DEFAULT_SCRIPT_LIMITS.maxLogLines, 0), 1000),
      // Il limite per runtime di QuickJS è solo indicativo; il tetto rigido è la memoria WASM del processo.
      memoryBytes: this.memoryMb * 1024 * 1024,
    };
    return new Promise((resolve) => {
      this.queue.push({ req: { id, op, code, input, limits }, resolve, timer: null });
      this.pump();
    });
  }

  private fail(id: number, kind: NonNullable<SandboxResponse['error']>['kind'], message: string): SandboxResponse {
    return { id, ok: false, logs: [], setArgs: [], setGlobals: [], error: { kind, message }, stats: { ms: 0, memoryBytes: 0 } };
  }

  private pump(): void {
    if (this.current || !this.queue.length) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const p = this.queue.shift()!;
    this.current = p;
    this.ensure().then(
      () => {
        if (this.current !== p) return;
        // Watchdog: la scadenza interna interrompe QuickJS; se il processo non risponde comunque
        // (avvio lento, blocco nel WASM), viene terminato.
        p.timer = setTimeout(() => {
          if (this.current !== p) return;
          this.o.log?.warn({ op: p.req.op }, 'Sandbox degli script: nessuna risposta entro il limite, processo terminato');
          this.kill('watchdog');
          this.finish(p, this.fail(p.req.id, 'timeout', `Tempo massimo superato (${p.req.limits.timeoutMs} ms)`));
        }, p.req.limits.timeoutMs + this.graceMs);
        p.sentTo = this.child!;
        this.child!.send(p.req);
      },
      (e: unknown) => {
        this.finish(p, this.fail(p.req.id, 'internal', `Sandbox non disponibile: ${e instanceof Error ? e.message : String(e)}`));
      },
    );
  }

  private finish(p: Pending, r: SandboxResponse): void {
    if (p.timer) clearTimeout(p.timer);
    if (this.current === p) this.current = null;
    this.stats.runs++;
    p.resolve(r);
    // Dopo un esaurimento di memoria o un errore interno il processo può essere in uno stato non pulito: si ricrea.
    if (r.error?.kind === 'memory' || r.error?.kind === 'internal') this.kill(r.error.kind);
    if (this.queue.length) this.pump();
    else this.armIdle();
  }

  private armIdle(): void {
    if (this.idleTimer || !this.child) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.current && !this.queue.length) this.kill('idle');
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private ensure(): Promise<void> {
    if (this.child && this.ready) return this.ready;
    const layout = sandboxLayout();
    const execArgv = [
      '--permission',
      ...layout.readPaths.map((p) => `--allow-fs-read=${p}`),
      // Heap JS del processo ospite (piccolo: il lavoro avviene nella memoria WASM).
      '--max-old-space-size=48',
      '--disable-warning=ExperimentalWarning',
    ];
    const child = fork(layout.runner, layout.wasm ? [layout.wasm, String(this.memoryMb)] : ['', String(this.memoryMb)], {
      execArgv,
      // Ambiente vuoto: nessuna variabile del server (ADMIN_PASSWORD, chiavi, percorsi) nel figlio.
      env: {},
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json',
    });
    this.child = child;
    this.stats.starts++;
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString('utf8');
    });
    this.ready = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('avvio oltre 10 s')), 10_000);
      child.on('message', (m: SandboxResponse | { ready: true }) => {
        if ('ready' in m) {
          clearTimeout(t);
          resolve();
          return;
        }
        const p = this.current;
        if (p && p.sentTo === child && p.req.id === m.id) this.finish(p, m);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(t);
        if (this.child === child) {
          this.child = null;
          this.ready = null;
        }
        reject(new Error(`processo terminato (${signal ?? code})`));
        const p = this.current;
        if (p && p.sentTo === child) this.finish(p, this.fail(p.req.id, 'internal', `Il processo sandbox si è chiuso (${signal ?? code})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`));
      });
    });
    this.ready.catch(() => undefined);
    return this.ready;
  }

  private kill(reason: string): void {
    const c = this.child;
    if (!c) return;
    this.child = null;
    this.ready = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (reason !== 'idle' && reason !== 'stop') this.stats.kills++;
    c.kill('SIGKILL');
  }
}
