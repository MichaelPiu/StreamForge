/**
 * Processo sandbox degli script delle automazioni (lato figlio). Mai importato dal server.
 *
 * Avviato da `SandboxHost` con il permission model di Node: lettura solo della propria cartella,
 * nessuna scrittura, rete, processo figlio, worker o addon. Ambiente vuoto (nessun segreto ereditato).
 * Lo script dell'utente gira in QuickJS (WASM): nessun `require`, `process`, `fs`, rete o timer.
 * Ogni esecuzione usa un runtime nuovo con limite di memoria, di stack e una scadenza.
 *
 * Accesso ai dati solo attraverso ciò che il server passa (copia JSON): argomenti, variabili globali
 * dichiarate, dati dell'azione. Le scritture (argomenti, globali) tornano al server come richieste,
 * che il server applica solo se consentite.
 *
 * Solo sintassi TypeScript "erasable": il file gira anche direttamente con Node (test e sviluppo).
 */
import { readFileSync } from 'node:fs';

// Tipi minimi di WebAssembly (lib "dom" non inclusa nel progetto del server).
declare const WebAssembly: { Module: new (bytes: Uint8Array) => object; Memory: new (d: { initial: number; maximum: number }) => object };
import { DefaultIntrinsics, newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSHandle, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import releaseSync from '@jitl/quickjs-wasmfile-release-sync';

export interface SandboxRequest {
  id: number;
  op: 'run' | 'check';
  code: string;
  input?: { args: Record<string, unknown>; globals: Record<string, unknown>; action: { id: string; name: string } };
  limits: { timeoutMs: number; memoryBytes: number; maxOutputBytes: number; maxLogLines: number };
}

export interface SandboxResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  logs: { level: 'info' | 'warn' | 'error'; text: string }[];
  setArgs: [string, unknown][];
  setGlobals: [string, unknown][];
  error?: { kind: 'syntax' | 'runtime' | 'timeout' | 'memory' | 'output' | 'internal'; message: string; line?: number };
  stats: { ms: number; memoryBytes: number };
}

const NAME_RE = /^[A-Za-z_][\w.-]{0,63}$/;
const MAX_WRITES = 100;
/** Limite separato per l'inizializzazione fidata (contesto + prologo): mai illimitato, ma non eroso da timeoutMs brevi. */
const INIT_TIMEOUT_MS = 5000;

let modPromise: Promise<QuickJSWASMModule> | null = null;
function quickjs(): Promise<QuickJSWASMModule> {
  if (!modPromise) {
    const wasmPath = process.argv[2];
    // Tetto rigido della memoria lineare WASM dell'intero processo (pagine da 64 KiB). Il limite per
    // esecuzione di QuickJS non conta tutte le allocazioni: questo tetto vale per qualsiasi allocazione.
    const maxMb = Math.min(Math.max(Number(process.argv[3]) || 64, 24), 512);
    const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: maxMb * 16 });
    // Il binario WASM è passato esplicitamente: nessuna lettura fuori dalla cartella consentita.
    const variant = newVariant(releaseSync, wasmPath ? { wasmModule: new WebAssembly.Module(readFileSync(wasmPath)), wasmMemory } : { wasmMemory });
    modPromise = newQuickJSWASMModuleFromVariant(variant);
  }
  return modPromise;
}

/** Riga dello script dall'errore QuickJS ("at <anonymous> (script.js:3:...)"). */
function lineOf(stack: unknown): number | undefined {
  const m = typeof stack === 'string' ? /script\.js:(\d+)/.exec(stack) : null;
  return m ? Number(m[1]) : undefined;
}

function classify(message: string, interrupted: boolean): NonNullable<SandboxResponse['error']>['kind'] {
  if (interrupted || /interrupted/i.test(message)) return 'timeout';
  if (/out of memory|stack overflow/i.test(message)) return 'memory';
  return 'runtime';
}

/**
 * Prologo: definisce l'API pubblica dentro QuickJS sopra tre funzioni native. `args`, `globals` e
 * `action` sono copie congelate; `event` è un alias di `args` (gli argomenti dell'evento che ha
 * avviato l'azione). Lo script è il corpo di una funzione: `return` produce il risultato.
 */
const PRELUDE = `
const __deepFreeze = (o) => { if (o && typeof o === 'object') { Object.freeze(o); for (const k of Object.keys(o)) __deepFreeze(o[k]); } return o; };
const __fmt = (a) => a.map((x) => typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })()).join(' ');
globalThis.console = Object.freeze({
  log: (...a) => __sf_log('info', __fmt(a)), info: (...a) => __sf_log('info', __fmt(a)),
  warn: (...a) => __sf_log('warn', __fmt(a)), error: (...a) => __sf_log('error', __fmt(a)),
});
globalThis.sf = Object.freeze({
  log: (...a) => __sf_log('info', __fmt(a)),
  setArg: (name, value) => { __sf_set('arg', String(name), JSON.stringify(value === undefined ? null : value)); },
  setGlobal: (name, value) => { __sf_set('global', String(name), JSON.stringify(value === undefined ? null : value)); },
});
`;

async function handle(req: SandboxRequest): Promise<SandboxResponse> {
  const t0 = performance.now();
  const res: SandboxResponse = { id: req.id, ok: false, logs: [], setArgs: [], setGlobals: [], stats: { ms: 0, memoryBytes: 0 } };
  const QuickJS = await quickjs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(req.limits.memoryBytes);
  runtime.setMaxStackSize(256 * 1024);
  let interrupted = false;
  let shouldStop = shouldInterruptAfterDeadline(Date.now() + INIT_TIMEOUT_MS);
  runtime.setInterruptHandler((rt) => (interrupted = shouldStop(rt) === true));
  const armScriptTimeout = () => {
    interrupted = false;
    shouldStop = shouldInterruptAfterDeadline(Date.now() + req.limits.timeoutMs);
  };
  // Nessun TypedArray/ArrayBuffer: allocazioni binarie fuori dal conteggio di QuickJS. (Eval serve a evalCode.)
  const vm: QuickJSContext = runtime.newContext({ intrinsics: { ...DefaultIntrinsics, TypedArrays: false } });
  let outBytes = 0;
  const budget = (n: number) => {
    outBytes += n;
    if (outBytes > req.limits.maxOutputBytes) throw new Error(`Output dello script oltre ${req.limits.maxOutputBytes} byte`);
  };
  try {
    // Funzioni native: argomenti copiati come stringhe, nessun oggetto del processo esposto.
    const logFn = vm.newFunction('__sf_log', (lv: QuickJSHandle, tx: QuickJSHandle) => {
      if (res.logs.length >= req.limits.maxLogLines) return;
      const level = vm.getString(lv);
      const text = vm.getString(tx).slice(0, 2000);
      budget(text.length);
      res.logs.push({ level: level === 'warn' || level === 'error' ? level : 'info', text });
    });
    const setFn = vm.newFunction('__sf_set', (k: QuickJSHandle, n: QuickJSHandle, v: QuickJSHandle) => {
      const kind = vm.getString(k);
      const name = vm.getString(n);
      const json = vm.getString(v);
      if (!NAME_RE.test(name)) return { error: vm.newError(`Nome non valido: "${name.slice(0, 64)}"`) };
      const list = kind === 'global' ? res.setGlobals : res.setArgs;
      if (list.length >= MAX_WRITES) return { error: vm.newError(`Troppe scritture (massimo ${MAX_WRITES})`) };
      budget(json.length);
      list.push([name, JSON.parse(json)]);
      return undefined;
    });
    vm.setProp(vm.global, '__sf_log', logFn);
    vm.setProp(vm.global, '__sf_set', setFn);
    logFn.dispose();
    setFn.dispose();

    if (req.op === 'check') {
      armScriptTimeout();
      const r = vm.evalCode(`(function (args, event, globals, action) {"use strict";${req.code}\n})`, 'script.js', { compileOnly: true });
      if (r.error) {
        const e = vm.dump(r.error) as { message?: string; stack?: string };
        r.error.dispose();
        res.error = { kind: 'syntax', message: String(e?.message ?? e), line: lineOf(e?.stack) };
      } else {
        r.value.dispose();
        res.ok = true;
      }
      return res;
    }

    const pre = vm.evalCode(PRELUDE, 'prelude.js');
    if (pre.error) {
      const e = vm.dump(pre.error) as { message?: string } | undefined;
      pre.error.dispose();
      throw new Error(`Prologo della sandbox non valido: ${String(e?.message ?? e)}`);
    }
    pre.value.dispose();
    const input = JSON.stringify(req.input ?? { args: {}, globals: {}, action: { id: '', name: '' } });
    const inHandle = vm.newString(input);
    vm.setProp(vm.global, '__sf_input', inHandle);
    inHandle.dispose();
    // La prima riga dello script resta la riga 1 (numeri di riga corretti negli errori).
    // Il timeout dello script utente parte solo dopo l'inizializzazione fidata di contesto e prologo.
    armScriptTimeout();
    const src = `(function (args, event, globals, action) {"use strict";${req.code}\n})`;
    const fn = vm.evalCode(src, 'script.js');
    if (fn.error) {
      const e = vm.dump(fn.error) as { name?: string; message?: string; stack?: string };
      fn.error.dispose();
      const message = String(e?.message ?? e);
      res.error = {
        kind: e?.name === 'SyntaxError' ? 'syntax' : classify(message, interrupted),
        message: interrupted ? `Tempo massimo superato (${req.limits.timeoutMs} ms)` : message,
        line: interrupted ? undefined : lineOf(e?.stack),
      };
      return res;
    }
    fn.value.dispose();
    // Tutto il contorno sulla stessa riga dell'inizio dello script: i numeri di riga restano quelli dell'utente.
    const call = vm.evalCode(
      `((f) => { const i = JSON.parse(globalThis.__sf_input); delete globalThis.__sf_input; const a = __deepFreeze(i.args); const r = f(a, a, __deepFreeze(i.globals), __deepFreeze(i.action)); return r === undefined ? undefined : JSON.stringify(r); })${src}`,
      'script.js',
    );
    if (call.error) {
      const e = vm.dump(call.error) as { name?: string; message?: string; stack?: string };
      call.error.dispose();
      const message = String(e?.message ?? e);
      res.error = { kind: classify(message, interrupted), message: interrupted ? `Tempo massimo superato (${req.limits.timeoutMs} ms)` : message, line: interrupted ? undefined : lineOf(e?.stack) };
      return res;
    }
    const out = vm.dump(call.value);
    call.value.dispose();
    if (typeof out === 'string') {
      budget(out.length);
      res.result = JSON.parse(out);
    }
    res.ok = true;
    return res;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    res.ok = false;
    res.error = { kind: /Output dello script/.test(message) ? 'output' : /^Prologo della sandbox/.test(message) ? 'internal' : classify(message, interrupted), message };
    return res;
  } finally {
    try {
      const h = runtime.computeMemoryUsage();
      const mem = vm.dump(h) as { memory_used_size?: number } | undefined;
      h.dispose();
      res.stats.memoryBytes = mem?.memory_used_size ?? 0;
    } catch {
      /* runtime esaurito: nessuna misura */
    }
    res.stats.ms = Math.round((performance.now() - t0) * 10) / 10;
    try {
      vm.dispose();
      runtime.dispose();
    } catch {
      /* un runtime in errore di memoria può non liberarsi in modo pulito: il processo resta valido */
    }
  }
}

// Esecuzioni una alla volta: QuickJS è sincrono e il server limita la coda.
let chain = Promise.resolve();
process.on('message', (m: SandboxRequest) => {
  chain = chain.then(async () => {
    const r = await handle(m).catch((e: unknown): SandboxResponse => ({ id: m.id, ok: false, logs: [], setArgs: [], setGlobals: [], error: { kind: 'internal', message: e instanceof Error ? e.message : String(e) }, stats: { ms: 0, memoryBytes: 0 } }));
    process.send?.(r);
  });
});
process.on('disconnect', () => process.exit(0));
// Avviso di pronto: il server sa che il modulo WASM è caricato.
void quickjs().then(
  () => process.send?.({ ready: true }),
  (e: unknown) => {
    process.stderr.write(`sandbox: QuickJS non caricato: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(3);
  },
);
