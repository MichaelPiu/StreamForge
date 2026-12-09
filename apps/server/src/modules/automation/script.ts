import { DEFAULT_SCRIPT_LIMITS, MAX_SCRIPT_TIMEOUT_MS, type SandboxHost } from '../../core/sandbox/host.ts';
import type { AutomationEngine, RunCtx } from './engine.ts';

/**
 * Sub-action "Esegui script JavaScript" (`core.script`), Platform Completion fase 1.
 *
 * Lo script gira nella sandbox (processo separato, QuickJS). Riceve solo copie: gli argomenti
 * dell'esecuzione (`args`, alias `event`), le variabili globali elencate in "Globali leggibili" e
 * nome e id dell'azione. Le scritture sono richieste che il server applica dopo la fine dello
 * script, e solo se ammesse:
 * - `sf.setArg(nome, valore)`: argomento dell'esecuzione (sempre ammesso);
 * - `sf.setGlobal(nome, valore)`: solo per i nomi in "Globali scrivibili". Uno script che prova a
 *   scriverne un altro fallisce senza applicare nessuna scrittura.
 * Le variabili interne (`__…`) non si leggono né si scrivono.
 */

const GLOBAL_RE = /^[A-Za-z_][\w.-]{0,63}$/;
const MAX_ARGS_BYTES = 256 * 1024;

/** Elenco di nomi separati da virgole o a capo. I nomi interni (`__…`) sono rifiutati. */
export function scriptNames(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  const out = new Set<string>();
  for (const raw of v.split(/[,\n]/)) {
    const n = raw.trim();
    if (!n) continue;
    if (!GLOBAL_RE.test(n) || n.startsWith('__')) throw new Error(`Script: nome di variabile globale non valido: "${n.slice(0, 64)}"`);
    out.add(n);
  }
  if (out.size > 50) throw new Error('Script: al massimo 50 variabili globali per elenco');
  return [...out];
}

/** Copia JSON degli argomenti; i valori non serializzabili sono omessi. */
function argsSnapshot(args: Map<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let size = 0;
  for (const [k, v] of args) {
    if (k.startsWith('__')) continue;
    let s: string | undefined;
    try {
      s = JSON.stringify(v);
    } catch {
      continue;
    }
    if (s === undefined) continue;
    size += k.length + s.length;
    if (size > MAX_ARGS_BYTES) break;
    out[k] = JSON.parse(s);
  }
  return out;
}

/** Converte una stringa già espansa di `timeoutMs` applicando default (1000 ms) e clamp [10, MAX_SCRIPT_TIMEOUT_MS]. */
export function resolveScriptTimeoutMs(expanded: string): number {
  const trimmed = expanded.trim();
  if (trimmed === '') return DEFAULT_SCRIPT_LIMITS.timeoutMs;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return DEFAULT_SCRIPT_LIMITS.timeoutMs;
  return Math.min(Math.max(Math.round(parsed), 10), MAX_SCRIPT_TIMEOUT_MS);
}

export function registerScriptSubAction(engine: AutomationEngine, sandbox: SandboxHost): void {
  engine.register('core.script', async (ctx: RunCtx, p: Record<string, unknown>) => {
    const code = typeof p.code === 'string' ? p.code : '';
    if (!code.trim()) throw new Error('Script vuoto');
    const reads = scriptNames(p.readGlobals);
    const writes = new Set(scriptNames(p.writeGlobals));
    const globals: Record<string, unknown> = {};
    for (const n of reads) {
      const v = engine.getGlobal(n);
      if (v !== undefined) globals[n] = v;
    }
    const timeoutMs = resolveScriptTimeoutMs(ctx.sub(p.timeoutMs));
    const r = await sandbox.run(code, { args: argsSnapshot(ctx.args), globals, action: { id: ctx.action.id, name: ctx.action.name } }, { timeoutMs });

    for (const l of r.logs) {
      ctx.log.push(`script${l.level === 'info' ? '' : ` (${l.level})`}: ${l.text}`);
      engine.log[l.level]({ action: ctx.action.name, script: true }, l.text);
    }
    if (!r.ok) {
      const e = r.error;
      throw new Error(`Script${e?.line ? `, riga ${e.line}` : ''}: ${e?.message ?? 'errore sconosciuto'}`);
    }
    // Tutte le scritture si controllano prima di applicarne una: o tutte o nessuna.
    const denied = r.setGlobals.find(([n]) => !writes.has(n));
    if (denied) throw new Error(`Script: la variabile globale "${denied[0]}" non è tra le "Globali scrivibili"`);
    for (const [n, v] of r.setArgs) if (!n.startsWith('__')) ctx.args.set(n, v);
    const persisted = p.persisted !== false;
    for (const [n, v] of r.setGlobals) engine.setGlobal(n, v, persisted);
    const into = ctx.sub(p.into ?? 'scriptResult').trim();
    if (into && r.result !== undefined) ctx.args.set(into, r.result);
    ctx.log.push(`script: completato in ${r.stats.ms} ms`);
  });
}
