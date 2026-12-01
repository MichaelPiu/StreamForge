import { DEFAULT_QUEUE_ID, type SubActionNode } from '@streamforge/shared';
import { ulid } from '../../core/ids.ts';
import { defaultCommand } from './commands.ts';
import type { AutomationStore } from './store.ts';

/**
 * Installazione di comandi di chat predefiniti dei moduli (M4: Community, Soundboard).
 * Ogni comando è un normale comando M2 con la sua azione: il proprietario ne controlla ruoli,
 * cooldown e risposte. I comandi nascono DISATTIVATI; un alias già esistente non viene toccato.
 */

export interface CommandSpec {
  name: string;
  alias: string;
  description: string;
  userCooldownSec?: number;
  globalCooldownSec?: number;
  nodes: SubActionNode[];
}

export const node = (type: string, params: Record<string, unknown>, extra: Partial<SubActionNode> = {}): SubActionNode => ({ id: ulid(), type, enabled: true, params, ...extra });
export const reply = (message: string) => node('chat.send', { platform: 'source', message });
/** Se `flag` è vero esegue `ok`, altrimenti `fail` (argomenti booleani come «True»). */
export const ifFlag = (flag: string, ok: SubActionNode[], fail: SubActionNode[]) => node('logic.if', { left: `%${flag}%`, op: 'eq', right: 'True', ignoreCase: true }, { children: ok, elseChildren: fail });

export function installCommands(store: AutomationStore, group: string, specs: CommandSpec[]): { installed: string[]; skipped: string[] } {
  const taken = new Set(store.commands().flatMap((c) => c.aliases.map((a) => a.toLowerCase())));
  const installed: string[] = [];
  const skipped: string[] = [];
  for (const s of specs) {
    if (taken.has(s.alias.toLowerCase())) {
      skipped.push(s.alias);
      continue;
    }
    const actionId = ulid();
    const cmd = defaultCommand({ id: ulid(), name: s.name, group, aliases: [s.alias], enabled: false, userCooldownSec: s.userCooldownSec ?? 10, globalCooldownSec: s.globalCooldownSec ?? 0 });
    store.saveAction({ id: actionId, name: `${group} · ${s.name}`, group, queueId: DEFAULT_QUEUE_ID, enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 1000, onError: 'continue', timeoutMs: 30_000, subActions: s.nodes });
    store.saveCommand(cmd);
    store.saveTrigger({ id: ulid(), actionId, type: 'command', enabled: true, criteria: { commandId: cmd.id } });
    installed.push(s.alias);
  }
  return { installed, skipped };
}
