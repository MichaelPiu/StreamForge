/**
 * Analisi statica delle automazioni che possono rispondere alla stessa ricompensa (Step 4.6.1, D-86).
 *
 * Legge solo le definizioni salvate: non esegue nulla, non interroga Twitch e non modifica le automazioni.
 * Effetti e Soundboard non hanno un caso a parte: i loro collegamenti sono azioni generate, che si possono
 * modificare in seguito, quindi fa fede la definizione attuale dell'azione. L'analisi è prudente: segue
 * tutti i rami, anche condizionali, e ciò che non può stabilire è `uncertain`. Termina sempre: ogni azione
 * si visita una volta e c'è un tetto di nodi esaminati.
 */
import { subActionDescriptor, type ActionDef, type ChannelRewardConflicts, type ChannelRewardFinding, type ChannelRewardFindingCode, type StreamEvent, type SubActionNode, type TriggerDef } from '@streamforge/shared';
import { triggerTypesFor } from '../automation/engine.ts';

export const SCAN_MAX_NODES = 50_000;
export const MAX_FINDINGS = 50;

const SEVERITY: Record<ChannelRewardFindingCode, ChannelRewardFinding['severity']> = {
  same_reward: 'info',
  manages_redemption: 'conflict',
  target_already_active: 'conflict',
  target_reachable: 'conflict',
  manager_other_trigger: 'uncertain',
  dynamic_reference: 'uncertain',
  indirect_effect: 'uncertain',
  title_unverified: 'uncertain',
  scan_limit: 'uncertain',
};
const RANK = { conflict: 0, uncertain: 1, info: 2 } as const;

/** Sotto-azioni i cui effetti non si leggono dai parametri: codice, rete, eventi e premi che avviano altre azioni. */
const OPAQUE = new Set(['core.script', 'core.trigger_custom_event', 'net.fetch', 'community.buy']);
/** Testo che il motore sostituisce al momento dell'esecuzione (automation/vars.ts). */
const DYNAMIC = /%[A-Za-z_][\w.]*%|~[A-Za-z_][\w.]*~|\$[A-Za-z]+\(/;

/** Istantanea delle automazioni, letta una volta per richiesta. */
export interface AutomationSnapshot {
  actions: Map<string, ActionDef>;
  byName: Map<string, ActionDef[]>;
  triggers: TriggerDef[];
}

export function automationSnapshot(store: { actions(): ActionDef[]; triggers(): TriggerDef[] }): AutomationSnapshot {
  const actions = new Map<string, ActionDef>();
  const byName = new Map<string, ActionDef[]>();
  for (const a of store.actions()) {
    actions.set(a.id, a);
    const k = a.name.toLowerCase();
    byName.set(k, [...(byName.get(k) ?? []), a]);
  }
  return { actions, byName, triggers: store.triggers() };
}

export interface RewardTarget {
  rewardId: string;
  rewardTitle: string;
  /** Il titolo è appena stato letto da Twitch: altrimenti un trigger per titolo diverso resta incerto. */
  titleVerified: boolean;
  /** Azione scelta dall'utente, se il collegamento è di tipo `action`. */
  targetActionId: string | null;
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** Il trigger può scattare per la ricompensa? Gli altri filtri (utente, testo, importo) si considerano soddisfatti. */
function mayMatch(t: TriggerDef, r: RewardTarget): 'yes' | 'no' | 'title' {
  const platform = typeof t.criteria.platform === 'string' ? t.criteria.platform.trim() : '';
  if (platform && platform !== '*' && platform !== 'twitch') return 'no';
  const id = text(t.criteria.rewardId);
  if (id && id !== r.rewardId.toLowerCase()) return 'no';
  const title = text(t.criteria.rewardTitle);
  if (title && title !== r.rewardTitle.toLowerCase()) return r.titleVerified ? 'no' : 'title';
  return 'yes';
}

interface Reach {
  /** Azioni che possono essere eseguite, radici comprese. */
  visited: Set<string>;
  managers: Set<string>;
  dynamic: Set<string>;
  opaque: Set<string>;
  truncated: boolean;
}

/** Visita le azioni abilitate raggiungibili dalle radici, seguendo i riferimenti fissi. */
function reach(s: AutomationSnapshot, roots: Iterable<string>, budget: { nodes: number }): Reach {
  const out: Reach = { visited: new Set(), managers: new Set(), dynamic: new Set(), opaque: new Set(), truncated: false };
  const todo = [...roots];
  const follow = (from: string, ref: unknown, macro: boolean) => {
    if (typeof ref !== 'string' || !ref) return;
    if (DYNAMIC.test(ref)) return void out.dynamic.add(from);
    // Come il motore: prima l'id, poi il nome senza distinzione tra maiuscole e minuscole (con omonimi, tutti).
    const byId = s.actions.get(ref);
    for (const a of byId ? [byId] : (s.byName.get(ref.toLowerCase()) ?? [])) if ((a.kind === 'macro') === macro && !out.visited.has(a.id)) todo.push(a.id);
  };
  while (todo.length) {
    const id = todo.pop()!;
    const a = s.actions.get(id);
    if (!a || !a.enabled || out.visited.has(id)) continue;
    out.visited.add(id);
    const nodes: SubActionNode[] = [...a.subActions];
    while (nodes.length) {
      if (budget.nodes-- <= 0) {
        out.truncated = true;
        return out;
      }
      const n = nodes.pop()!;
      if (!n.enabled) continue;
      if (n.type === 'twitch.redemption_status') out.managers.add(id);
      else if (n.type === 'core.run_action') follow(id, n.params.actionId, false);
      else if (n.type === 'core.call_macro') follow(id, n.params.macroId, true);
      else if (OPAQUE.has(n.type) || !subActionDescriptor(n.type)) out.opaque.add(id);
      nodes.push(...(n.children ?? []), ...(n.elseChildren ?? []));
    }
  }
  return out;
}

export function scanConflicts(s: AutomationSnapshot, r: RewardTarget, maxNodes = SCAN_MAX_NODES): ChannelRewardConflicts {
  const found = new Map<string, ChannelRewardFinding>();
  const add = (code: ChannelRewardFindingCode, actionId: string | null) =>
    void found.set(`${code}:${actionId ?? ''}`, { code, severity: SEVERITY[code], actionId, actionName: actionId ? (s.actions.get(actionId)?.name ?? null) : null });
  const budget = { nodes: maxNodes };

  // Trigger che possono ricevere l'evento `channel_points` di Twitch, compresi quelli per «qualsiasi evento».
  const types = new Set(triggerTypesFor({ platform: 'twitch', type: 'channel_points', test: false } as StreamEvent));
  const runnable = (id: string) => {
    const a = s.actions.get(id);
    return a !== undefined && a.enabled && a.kind !== 'macro';
  };
  const active = s.triggers.filter((t) => t.enabled && runnable(t.actionId));
  const entries = new Set<string>();
  for (const t of active) {
    if (!types.has(t.type)) continue;
    const m = mayMatch(t, r);
    if (m === 'yes') entries.add(t.actionId);
    else if (m === 'title') add('title_unverified', t.actionId);
  }

  for (const id of entries) add(id === r.targetActionId ? 'target_already_active' : 'same_reward', id);
  const from = reach(s, entries, budget);
  if (r.targetActionId && !entries.has(r.targetActionId) && from.visited.has(r.targetActionId)) add('target_reachable', r.targetActionId);
  // L'azione scelta si analizza anche da sola: può aggiornare il riscatto essa stessa.
  const own = reach(s, r.targetActionId ? [r.targetActionId] : [], budget);
  for (const x of [from, own]) {
    for (const id of x.managers) add('manages_redemption', id);
    for (const id of x.dynamic) add('dynamic_reference', id);
    for (const id of x.opaque) add('indirect_effect', id);
  }
  // Chi aggiorna riscatti a partire da un comando, un timer o un altro evento: non si sa di quale riscatto.
  const others = reach(s, new Set(active.filter((t) => !types.has(t.type)).map((t) => t.actionId)), budget);
  for (const id of others.managers) if (!from.managers.has(id) && !own.managers.has(id)) add('manager_other_trigger', id);
  if (from.truncated || own.truncated || others.truncated) add('scan_limit', null);

  // Prima i più gravi e, tra questi, quello che impedisce la creazione: il tetto non può nasconderlo.
  const rank = (f: ChannelRewardFinding) => (f.code === 'target_already_active' ? -1 : RANK[f.severity]);
  const findings = [...found.values()].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_FINDINGS);
  const top = findings[0]?.severity;
  return { status: top === 'conflict' ? 'conflict' : top === 'uncertain' ? 'uncertain' : top === 'info' ? 'coexisting' : 'none_detected', findings };
}
