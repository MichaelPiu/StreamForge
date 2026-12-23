import {
  DEFAULT_ACTION_PRIORITY,
  DEFAULT_QUEUE_ID,
  SUBACTION_CATALOG,
  TRIGGER_CATALOG,
  type ActionDef,
  type CommandDef,
  type ScheduleDef,
  type SubActionNode,
  type TimerDef,
  type TriggerDef,
} from '@streamforge/shared';
import { HttpError } from '../../api/http.ts';
import { ulid } from '../../core/ids.ts';
import { safeRegex } from './vars.ts';
import { parseCron } from './scheduler.ts';
import { defaultCommand } from './commands.ts';

/** Validazione delle definizioni inviate dalla dashboard o importate da un bundle. */

const MAX_NODES = 2000;
const MAX_DEPTH = 20;
const KNOWN_SUB = new Set(SUBACTION_CATALOG.map((s) => s.type));
const KNOWN_TRIGGER = new Set(TRIGGER_CATALOG.map((t) => t.type));
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const bad = (msg: string): never => {
  throw new HttpError(400, 'invalid_input', msg);
};
const obj = (v: unknown, what: string): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} non valido`));
const str = (v: unknown, def: string, max: number): string => (typeof v === 'string' ? v.slice(0, max) : def);
const num = (v: unknown, def: number, min: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : def);
const bool = (v: unknown, def: boolean): boolean => (typeof v === 'boolean' ? v : def);
/** Tipi di sub-action usati in un'azione (per `keep`). */
export function typesIn(nodes: SubActionNode[] | undefined, out = new Set<string>()): Set<string> {
  for (const n of nodes ?? []) {
    out.add(n.type);
    typesIn(n.children, out);
    typesIn(n.elseChildren, out);
  }
  return out;
}
const id = (v: unknown): string => (typeof v === 'string' && ID_RE.test(v) ? v : ulid());

/** Parametri testuali più lunghi del limite comune: il codice degli script (64 KB, come la sandbox). */
const LONG_PARAMS: Readonly<Record<string, Readonly<Record<string, number>>>> = { 'core.script': { code: 64 * 1024 } };

function cleanParams(p: unknown, type = ''): Record<string, unknown> {
  const o = p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  const long = LONG_PARAMS[type];
  for (const [k, v] of Object.entries(o).slice(0, 40)) {
    if (!/^[A-Za-z_][\w]{0,40}$/.test(k)) continue;
    if (typeof v === 'string') {
      const max = long?.[k] ?? 10_000;
      if (long?.[k] && v.length > max) bad(`Codice dello script oltre ${max / 1024} KB`);
      out[k] = v.slice(0, max);
    } else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

/**
 * `twitch.redemption_status`: uno `status` scritto ma scartato dalla pulizia (oggetto, lista, numero non finito, oltre 40 parametri)
 * diventerebbe «omesso», cioè «completa il riscatto». Si rifiuta. I valori semplici restano: li controlla la sotto-azione quando parte.
 */
function checkRedemptionStatus(raw: unknown, clean: Record<string, unknown>): void {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'status') && !Object.hasOwn(clean, 'status')) {
    bad('Stato non valido in «Completa/rimborsa riscatto»: usa FULFILLED (completa) o CANCELED (annulla e restituisce i punti)');
  }
}

/** Tipi registrati dai moduli oltre ai cataloghi condivisi (impostati dal modulo Automation). */
let extraKnown: { sub: (t: string) => boolean; trigger: (t: string) => boolean } = { sub: () => false, trigger: () => false };
export function setKnownTypes(k: typeof extraKnown): void {
  extraKnown = k;
}
const NONE: ReadonlySet<string> = new Set();
const knownSub = (t: string) => KNOWN_SUB.has(t) || extraKnown.sub(t);
const knownTrigger = (t: string) => KNOWN_TRIGGER.has(t) || extraKnown.trigger(t);

export function cleanNodes(list: unknown, depth = 0, counter = { n: 0 }, keep: ReadonlySet<string> = NONE): SubActionNode[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) bad('Elenco di sub-action non valido');
  if (depth > MAX_DEPTH) bad('Sub-action annidate troppo in profondità');
  return (list as unknown[]).map((raw) => {
    if (++counter.n > MAX_NODES) bad(`Troppe sub-action (massimo ${MAX_NODES})`);
    const n = obj(raw, 'Sub-action');
    const type = str(n.type, '', 80);
    if (!knownSub(type) && !keep.has(type)) bad(`Tipo di sub-action sconosciuto: ${type}`);
    const node: SubActionNode = { id: id(n.id), type, enabled: bool(n.enabled, true), params: cleanParams(n.params, type) };
    if (type === 'twitch.redemption_status') checkRedemptionStatus(n.params, node.params);
    if (n.weight !== undefined) node.weight = num(n.weight, 1, 0, 1000);
    if (n.children !== undefined) node.children = cleanNodes(n.children, depth + 1, counter, keep);
    if (n.elseChildren !== undefined) node.elseChildren = cleanNodes(n.elseChildren, depth + 1, counter, keep);
    if (type === 'logic.if' || type === 'logic.while') {
      if (node.params.op === 'regex' && typeof node.params.right === 'string' && !node.params.right.includes('%') && !safeRegex(node.params.right, true)) bad('Espressione regolare non valida o potenzialmente lenta');
    }
    return node;
  });
}

/**
 * `keep`: tipi già presenti nell'azione salvata. Un tipo registrato da un modulo o plugin che
 * oggi non c'è più resta salvabile (in esecuzione fallisce con un messaggio chiaro): l'azione non
 * diventa immodificabile perché un modulo è stato rimosso.
 */
export function cleanAction(raw: unknown, queues: string[], keep: ReadonlySet<string> = NONE): ActionDef {
  const a = obj(raw, 'Azione');
  const name = str(a.name, '', 100).trim();
  if (!name) bad('Nome dell’azione obbligatorio');
  const queueId = typeof a.queueId === 'string' && queues.includes(a.queueId) ? a.queueId : DEFAULT_QUEUE_ID;
  return {
    id: id(a.id),
    name,
    group: str(a.group, '', 60),
    queueId,
    enabled: bool(a.enabled, true),
    random: bool(a.random, false),
    concurrent: bool(a.concurrent, false),
    alwaysRun: bool(a.alwaysRun, false),
    maxAttempts: Math.trunc(num(a.maxAttempts, 1, 1, 10)),
    retryDelayMs: Math.trunc(num(a.retryDelayMs, 2000, 100, 300_000)),
    onError: a.onError === 'continue' ? 'continue' : 'stop',
    timeoutMs: Math.trunc(num(a.timeoutMs, 60_000, 1000, 3_600_000)),
    priority: Math.round(num(a.priority, DEFAULT_ACTION_PRIORITY, 0, 100)),
    cooldownSec: Math.trunc(num(a.cooldownSec, 0, 0, 86_400)),
    userCooldownSec: Math.trunc(num(a.userCooldownSec, 0, 0, 86_400)),
    ...cleanMacro(a),
    ...(a.layout !== undefined ? { layout: cleanLayout(a.layout) } : {}),
    subActions: cleanNodes(a.subActions, 0, { n: 0 }, keep),
  };
}

const NAME_RE = /^[A-Za-z_][\w]{0,40}$/;
/** Ingressi e uscite di una macro: nomi di argomento validi, al massimo 20 per lato. */
function cleanMacro(a: Record<string, unknown>): Pick<ActionDef, 'kind' | 'inputs' | 'outputs'> {
  if (a.kind !== 'macro') return {};
  const inputs = Array.isArray(a.inputs)
    ? a.inputs
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string' && NAME_RE.test((x as { name: string }).name))
        .slice(0, 20)
        .map((x) => ({ name: x.name as string, ...(typeof x.default === 'string' ? { default: x.default.slice(0, 2000) } : {}), ...(x.required === true ? { required: true } : {}) }))
    : [];
  if (new Set(inputs.map((i) => i.name)).size !== inputs.length) bad('Ingressi della macro duplicati');
  const outputs = Array.isArray(a.outputs) ? [...new Set(a.outputs.filter((x): x is string => typeof x === 'string' && NAME_RE.test(x)))].slice(0, 20) : [];
  return { kind: 'macro', inputs, outputs };
}

/** Posizioni dell'editor: solo id validi e coordinate finite, al massimo una per nodo (+ start e trigger). */
function cleanLayout(v: unknown): Record<string, { x: number; y: number }> {
  const out: Record<string, { x: number; y: number }> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, p] of Object.entries(v as Record<string, unknown>).slice(0, MAX_NODES + 60)) {
    if (!/^[A-Za-z0-9_:-]{1,60}$/.test(k) || !p || typeof p !== 'object') continue;
    const { x, y } = p as { x?: unknown; y?: unknown };
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) out[k] = { x: Math.round(Math.min(Math.max(x, -1e6), 1e6)), y: Math.round(Math.min(Math.max(y, -1e6), 1e6)) };
  }
  return out;
}

export function cleanTrigger(raw: unknown, actionId: string, keep: ReadonlySet<string> = NONE): TriggerDef {
  const t = obj(raw, 'Trigger');
  const type = str(t.type, '', 80);
  if (!knownTrigger(type) && !keep.has(type)) bad(`Tipo di trigger sconosciuto: ${type}`);
  return { id: id(t.id), actionId, type, enabled: bool(t.enabled, true), criteria: cleanParams(t.criteria) };
}

const strList = (v: unknown, max = 50, len = 100): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, len)).filter(Boolean).slice(0, max) : []);

export function cleanCommand(raw: unknown): CommandDef {
  const c = obj(raw, 'Comando');
  const name = str(c.name, '', 60).trim();
  if (!name) bad('Nome del comando obbligatorio');
  const mode = (['start', 'exact', 'anywhere', 'regex'] as const).find((m) => m === c.mode) ?? 'start';
  const aliases = strList(c.aliases, 20, 200);
  if (!aliases.length) bad('Almeno un alias (es. !ciao)');
  if (mode === 'regex') for (const a of aliases) if (!safeRegex(a, true)) bad(`Regex non valida o potenzialmente lenta: ${a}`);
  return defaultCommand({
    id: id(c.id),
    name,
    enabled: bool(c.enabled, true),
    group: str(c.group, '', 60),
    aliases,
    mode,
    caseSensitive: bool(c.caseSensitive, false),
    platforms: strList(c.platforms, 5, 20).filter((p) => ['twitch', 'youtube', 'kick', 'system'].includes(p)),
    roles: strList(c.roles, 5, 20).filter((r) => ['broadcaster', 'moderator', 'vip', 'subscriber', 'viewer'].includes(r)),
    allowUsers: strList(c.allowUsers, 200, 60),
    denyUsers: strList(c.denyUsers, 200, 60),
    allowGroups: strList(c.allowGroups, 20, 60),
    globalCooldownSec: Math.trunc(num(c.globalCooldownSec, 0, 0, 86_400)),
    userCooldownSec: Math.trunc(num(c.userCooldownSec, 0, 0, 86_400)),
    cost: Math.trunc(num(c.cost, 0, 0, 1_000_000)),
    maxPerUser: Math.trunc(num(c.maxPerUser, 0, 0, 100_000)),
    maxTotal: Math.trunc(num(c.maxTotal, 0, 0, 1_000_000)),
    ignoreBot: bool(c.ignoreBot, true),
    reply: str(c.reply, '', 500),
    cooldownReply: str(c.cooldownReply, '', 500),
  });
}

export function cleanTimer(raw: unknown): TimerDef {
  const t = obj(raw, 'Timer');
  const name = str(t.name, '', 60).trim();
  if (!name) bad('Nome del timer obbligatorio');
  const intervalSec = Math.trunc(num(t.intervalSec, 300, 0, 86_400));
  const lines = Math.trunc(num(t.lines, 0, 0, 10_000));
  if (intervalSec < 5 && lines === 0) bad('Intervallo minimo 5 secondi (oppure un requisito di messaggi)');
  return { id: id(t.id), name, enabled: bool(t.enabled, true), repeat: bool(t.repeat, true), intervalSec, randomMaxSec: Math.trunc(num(t.randomMaxSec, 0, 0, 86_400)), lines };
}

export function cleanSchedule(raw: unknown): ScheduleDef {
  const s = obj(raw, 'Pianificazione');
  const name = str(s.name, '', 60).trim();
  const cron = str(s.cron, '', 100).trim();
  if (!name) bad('Nome obbligatorio');
  if (!parseCron(cron)) bad('Espressione cron non valida (5 campi: minuto ora giorno mese giorno-settimana)');
  return { id: id(s.id), name, enabled: bool(s.enabled, true), cron };
}
