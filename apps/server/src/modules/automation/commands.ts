import type { CommandDef, StreamEvent } from '@streamforge/shared';
import type { AutomationStore } from './store.ts';
import { safeRegex } from './vars.ts';

/**
 * Comandi di chat indipendenti dalla piattaforma (Twitch, YouTube, Kick: quelli i cui eventi di
 * chat arrivano sul bus). Ruoli, utenti/gruppi ammessi o esclusi, cooldown globale e per utente,
 * limiti per live, costo in punti interni. Il broadcaster è sempre ammesso e senza cooldown.
 */

export interface CommandMatch {
  command: CommandDef;
  alias: string;
  rawInput: string;
  inputs: string[];
  groups: Record<string, string>;
}

export function matchCommand(c: CommandDef, text: string): CommandMatch | null {
  const t = text.trim();
  if (!t) return null;
  for (const alias of c.aliases) {
    const a = alias.trim();
    if (!a) continue;
    if (c.mode === 'regex') {
      const re = safeRegex(a, !c.caseSensitive);
      const m = re?.exec(t);
      if (m) {
        const groups: Record<string, string> = {};
        m.forEach((g, i) => {
          if (i > 0 && g !== undefined) groups[`match${i}`] = g;
        });
        for (const [k, v] of Object.entries(m.groups ?? {})) if (v !== undefined) groups[k] = v;
        const rest = t.slice(m.index + m[0].length).trim();
        return { command: c, alias: a, rawInput: rest, inputs: rest ? rest.split(/\s+/) : [], groups };
      }
      continue;
    }
    const hay = c.caseSensitive ? t : t.toLowerCase();
    const needle = c.caseSensitive ? a : a.toLowerCase();
    let rest: string | null = null;
    if (c.mode === 'exact') rest = hay === needle ? '' : null;
    else if (c.mode === 'start') rest = hay === needle || hay.startsWith(`${needle} `) ? t.slice(a.length).trim() : null;
    else {
      const idx = hay.indexOf(needle);
      const before = idx > 0 ? hay[idx - 1]! : ' ';
      const after = hay[idx + needle.length] ?? ' ';
      if (idx >= 0 && /\s/.test(before) && /\s/.test(after)) rest = t.slice(idx + a.length).trim();
    }
    if (rest !== null) return { command: c, alias: a, rawInput: rest, inputs: rest ? rest.split(/\s+/) : [], groups: {} };
  }
  return null;
}

export type CommandDecision =
  | { ok: true; match: CommandMatch; role: string }
  | { ok: false; match: CommandMatch; reason: 'permission' | 'global_cooldown' | 'user_cooldown' | 'limit_user' | 'limit_total' | 'points'; remainingSec?: number };

export function userRoles(e: StreamEvent): string[] {
  const raw = e.data.roles;
  const roles = Array.isArray(raw) ? raw.map((r) => String(r).toLowerCase()) : [];
  if (!roles.includes('viewer')) roles.push('viewer');
  return roles;
}

export function topRole(roles: string[]): string {
  for (const r of ['broadcaster', 'moderator', 'vip', 'subscriber']) if (roles.includes(r)) return r;
  return 'viewer';
}

export function decide(store: AutomationStore, c: CommandDef, m: CommandMatch, e: StreamEvent, sessionStart: number, now = Date.now()): CommandDecision {
  const login = (e.user?.login ?? '').toLowerCase();
  const roles = userRoles(e);
  const role = topRole(roles);
  const broadcaster = role === 'broadcaster';
  if (!broadcaster) {
    if (c.denyUsers.map((u) => u.toLowerCase()).includes(login)) return { ok: false, match: m, reason: 'permission' };
    const allowedByUser = c.allowUsers.map((u) => u.toLowerCase()).includes(login);
    const allowedByGroup = c.allowGroups.some((g) => store.inGroup(g, login));
    const roleOk = c.roles.length === 0 || c.roles.some((r) => roles.includes(r));
    const restricted = c.roles.length > 0 || c.allowUsers.length > 0 || c.allowGroups.length > 0;
    if (restricted && !(roleOk && c.roles.length > 0) && !allowedByUser && !allowedByGroup) return { ok: false, match: m, reason: 'permission' };
    const global = store.commandUsage(c.id, '*');
    if (c.globalCooldownSec > 0 && global && now - global.lastAt < c.globalCooldownSec * 1000) return { ok: false, match: m, reason: 'global_cooldown', remainingSec: Math.ceil((c.globalCooldownSec * 1000 - (now - global.lastAt)) / 1000) };
    const mine = store.commandUsage(c.id, login);
    if (c.userCooldownSec > 0 && mine && now - mine.lastAt < c.userCooldownSec * 1000) return { ok: false, match: m, reason: 'user_cooldown', remainingSec: Math.ceil((c.userCooldownSec * 1000 - (now - mine.lastAt)) / 1000) };
    if (c.maxPerUser > 0 && mine && mine.lastAt >= sessionStart && mine.count >= c.maxPerUser) return { ok: false, match: m, reason: 'limit_user' };
    if (c.maxTotal > 0 && global && global.lastAt >= sessionStart && global.count >= c.maxTotal) return { ok: false, match: m, reason: 'limit_total' };
    if (c.cost > 0) {
      const key = `${e.platform === 'system' ? 'twitch' : e.platform}:${login}`;
      const res = store.addPoints(key, e.user?.displayName ?? login, -c.cost, true, { kind: 'command', idemKey: `cmd:${e.id}:${c.id}`, ref: c.id, reason: `Comando ${m.alias}` });
      if (!res.ok) return { ok: false, match: m, reason: 'points' };
    }
  }
  store.recordCommandUse(c.id, login, now);
  return { ok: true, match: m, role };
}

export function defaultCommand(partial: Partial<CommandDef> & { id: string; name: string }): CommandDef {
  return {
    enabled: true,
    group: '',
    aliases: [`!${partial.name.toLowerCase().replace(/[^a-z0-9]/g, '')}`],
    mode: 'start',
    caseSensitive: false,
    platforms: [],
    roles: [],
    allowUsers: [],
    denyUsers: [],
    allowGroups: [],
    globalCooldownSec: 0,
    userCooldownSec: 0,
    cost: 0,
    maxPerUser: 0,
    maxTotal: 0,
    ignoreBot: true,
    reply: '',
    cooldownReply: '',
    ...partial,
  };
}
