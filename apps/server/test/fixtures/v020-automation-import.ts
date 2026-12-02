// Copia fedele dell'import di automazioni della release 0.2.0 (R1):
//   git show v0.2.0:apps/server/src/modules/automation/validate.ts       (cleanNodes, cleanAction, cleanTrigger, cleanCommand, cleanTimer, cleanSchedule)
//   git show v0.2.0:apps/server/src/modules/automation/module.ts:320     (route POST /api/v1/automation/import, controlli e ordine)
//   git show v0.2.0:apps/server/src/modules/automation/commands.ts:99    (defaultCommand)
// Uniche modifiche: i tipi conosciuti vengono da v020-automation-catalog.json (generato dal tag con
// scripts/v020-automation-fixture.mjs) invece che dal catalogo attuale; al posto del database, un archivio
// in memoria che restituisce ciò che la 0.2.0 salverebbe; la transazione è simulata scrivendo solo a fine
// import (un errore a metà non lascia nulla, come il rollback di SQLite).
// safeRegex, parseCron e ulid sono importati dal codice attuale: invariati rispetto alla 0.2.0 (vars.ts e
// ids.ts identici; in scheduler.ts è cambiata solo la classe Scheduler, non parseCron).
import { readFileSync } from 'node:fs';
import type { ActionDef, CommandDef, ScheduleDef, SubActionNode, TimerDef, TriggerDef } from '@streamforge/shared';
import { ulid } from '../../src/core/ids.ts';
import { safeRegex } from '../../src/modules/automation/vars.ts';
import { parseCron } from '../../src/modules/automation/scheduler.ts';

const CATALOG = JSON.parse(readFileSync(new URL('./v020-automation-catalog.json', import.meta.url), 'utf8')) as { subactions: { type: string }[]; triggers: { type: string }[] };

export class V020ImportError extends Error {
  readonly status = 400;
}

const DEFAULT_QUEUE_ID = 'default';
const MAX_NODES = 2000;
const MAX_DEPTH = 20;
const KNOWN_SUB = new Set(CATALOG.subactions.map((s) => s.type));
const KNOWN_TRIGGER = new Set(CATALOG.triggers.map((t) => t.type));
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const bad = (msg: string): never => {
  throw new V020ImportError(msg);
};
const obj = (v: unknown, what: string): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} non valido`));
const str = (v: unknown, def: string, max: number): string => (typeof v === 'string' ? v.slice(0, max) : def);
const num = (v: unknown, def: number, min: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : def);
const bool = (v: unknown, def: boolean): boolean => (typeof v === 'boolean' ? v : def);
const id = (v: unknown): string => (typeof v === 'string' && ID_RE.test(v) ? v : ulid());

function cleanParams(p: unknown): Record<string, unknown> {
  const o = p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o).slice(0, 40)) {
    if (!/^[A-Za-z_][\w]{0,40}$/.test(k)) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 10_000);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

function cleanNodes(list: unknown, depth = 0, counter = { n: 0 }): SubActionNode[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) bad('Elenco di sub-action non valido');
  if (depth > MAX_DEPTH) bad('Sub-action annidate troppo in profondità');
  return (list as unknown[]).map((raw) => {
    if (++counter.n > MAX_NODES) bad(`Troppe sub-action (massimo ${MAX_NODES})`);
    const n = obj(raw, 'Sub-action');
    const type = str(n.type, '', 80);
    if (!KNOWN_SUB.has(type)) bad(`Tipo di sub-action sconosciuto: ${type}`);
    const node: SubActionNode = { id: id(n.id), type, enabled: bool(n.enabled, true), params: cleanParams(n.params) };
    if (n.weight !== undefined) node.weight = num(n.weight, 1, 0, 1000);
    if (n.children !== undefined) node.children = cleanNodes(n.children, depth + 1, counter);
    if (n.elseChildren !== undefined) node.elseChildren = cleanNodes(n.elseChildren, depth + 1, counter);
    if (type === 'logic.if' || type === 'logic.while') {
      if (node.params.op === 'regex' && typeof node.params.right === 'string' && !node.params.right.includes('%') && !safeRegex(node.params.right, true)) bad('Espressione regolare non valida o potenzialmente lenta');
    }
    return node;
  });
}

function cleanAction(raw: unknown, queues: string[]): ActionDef {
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
    subActions: cleanNodes(a.subActions),
  };
}

function cleanTrigger(raw: unknown, actionId: string): TriggerDef {
  const t = obj(raw, 'Trigger');
  const type = str(t.type, '', 80);
  if (!KNOWN_TRIGGER.has(type)) bad(`Tipo di trigger sconosciuto: ${type}`);
  return { id: id(t.id), actionId, type, enabled: bool(t.enabled, true), criteria: cleanParams(t.criteria) };
}

const strList = (v: unknown, max = 50, len = 100): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, len)).filter(Boolean).slice(0, max) : []);

function defaultCommand(partial: Partial<CommandDef> & { id: string; name: string }): CommandDef {
  return { enabled: true, group: '', aliases: [`!${partial.name.toLowerCase().replace(/[^a-z0-9]/g, '')}`], mode: 'start', caseSensitive: false, platforms: [], roles: [], allowUsers: [], denyUsers: [], allowGroups: [], globalCooldownSec: 0, userCooldownSec: 0, cost: 0, maxPerUser: 0, maxTotal: 0, ignoreBot: true, reply: '', cooldownReply: '', ...partial } as CommandDef;
}

function cleanCommand(raw: unknown): CommandDef {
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
    platforms: strList(c.platforms, 5, 20).filter((p) => ['twitch', 'youtube', 'kick', 'system'].includes(p)) as CommandDef['platforms'],
    roles: strList(c.roles, 5, 20).filter((r) => ['broadcaster', 'moderator', 'vip', 'subscriber', 'viewer'].includes(r)) as CommandDef['roles'],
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

function cleanTimer(raw: unknown): TimerDef {
  const t = obj(raw, 'Timer');
  const name = str(t.name, '', 60).trim();
  if (!name) bad('Nome del timer obbligatorio');
  const intervalSec = Math.trunc(num(t.intervalSec, 300, 0, 86_400));
  const lines = Math.trunc(num(t.lines, 0, 0, 10_000));
  if (intervalSec < 5 && lines === 0) bad('Intervallo minimo 5 secondi (oppure un requisito di messaggi)');
  return { id: id(t.id), name, enabled: bool(t.enabled, true), repeat: bool(t.repeat, true), intervalSec, randomMaxSec: Math.trunc(num(t.randomMaxSec, 0, 0, 86_400)), lines };
}

function cleanSchedule(raw: unknown): ScheduleDef {
  const s = obj(raw, 'Pianificazione');
  const name = str(s.name, '', 60).trim();
  const cron = str(s.cron, '', 100).trim();
  if (!name) bad('Nome obbligatorio');
  if (!parseCron(cron)) bad('Espressione cron non valida (5 campi: minuto ora giorno mese giorno-settimana)');
  return { id: id(s.id), name, enabled: bool(s.enabled, true), cron };
}

export interface V020Saved {
  actions: ActionDef[];
  triggers: TriggerDef[];
  commands: CommandDef[];
  timers: TimerDef[];
  schedules: ScheduleDef[];
  queues: string[];
}

/** Cosa salverebbe la 0.2.0 importando il file in modalità "unisci" su un'installazione vuota; lancia V020ImportError se lo rifiuta. */
export function v020Import(raw: unknown): V020Saved {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b = raw as any;
  if (!b || b.format !== 'streamforge.automation' || b.version !== 1) throw new V020ImportError('Non è un file di automazioni StreamForge (formato o versione non riconosciuti)');
  const lists = ['actions', 'triggers', 'queues', 'commands', 'timers', 'schedules'] as const;
  for (const k of lists) if (b[k] !== undefined && !Array.isArray(b[k])) throw new V020ImportError(`Sezione ${k} non valida`);
  if ((b.actions?.length ?? 0) > 1000 || (b.triggers?.length ?? 0) > 5000) throw new V020ImportError('Bundle troppo grande');
  const out: V020Saved = { actions: [], triggers: [], commands: [], timers: [], schedules: [], queues: [DEFAULT_QUEUE_ID] };
  for (const q of b.queues ?? []) {
    const qid = typeof q.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(q.id) ? q.id : 'imported';
    if (!out.queues.includes(qid)) out.queues.push(qid);
  }
  for (const a of b.actions ?? []) out.actions.push(cleanAction({ ...a, id: String(a.id) }, out.queues));
  for (const t of b.triggers ?? []) {
    const actionId = String(t.actionId);
    if (!out.actions.some((a) => a.id === actionId)) continue;
    out.triggers.push(cleanTrigger({ ...t, id: t.id }, actionId));
  }
  for (const c of b.commands ?? []) out.commands.push(cleanCommand({ ...c, id: String(c.id) }));
  for (const t of b.timers ?? []) out.timers.push(cleanTimer({ ...t, id: String(t.id) }));
  for (const s of b.schedules ?? []) out.schedules.push(cleanSchedule({ ...s, id: String(s.id) }));
  return out;
}

/** Nodi del ramo, in profondità (per confrontare tipi e parametri). */
export function v020Nodes(nodes: SubActionNode[] | undefined): SubActionNode[] {
  return (nodes ?? []).flatMap((n) => [n, ...v020Nodes(n.children), ...v020Nodes(n.elseChildren)]);
}
