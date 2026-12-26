/**
 * Analisi statica delle automazioni che possono rispondere alla stessa ricompensa (Step 4.6.1, D-86).
 *
 * Legge solo le definizioni salvate: non esegue nulla, non interroga Twitch e non modifica le automazioni.
 * Effetti e Soundboard non hanno un caso a parte: i loro collegamenti sono azioni generate, che si possono
 * modificare in seguito, quindi fa fede la definizione attuale dell'azione. L'analisi è prudente: segue
 * tutti i rami, anche condizionali, e ciò che non può stabilire è `uncertain`. Termina sempre: ogni azione
 * si visita una volta e c'è un tetto di nodi esaminati.
 *
 * Azioni disattivate (Step 4.6.2c.2d.2, E6): un trigger non le avvia, ma il motore esegue comunque quelle chiamate con «Esegui
 * azione» senza attesa, e una sotto-azione può riattivare quelle chiamate con attesa. Entrambi i casi si seguono.
 */
import { subActionDescriptor, triggerDescriptor, type ActionDef, type ChannelRewardConflicts, type ChannelRewardFinding, type ChannelRewardFindingCode, type StreamEvent, type SubActionNode, type TriggerDef } from '@streamforge/shared';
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
/** Sotto-azioni che aggiornano un riscatto su Twitch: ciò che D-86 cerca. */
const MANAGERS: ReadonlySet<string> = new Set(['twitch.redemption_status']);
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
  /**
   * Analisi per un riscatto preciso, subito prima di un invio (E2). Chi parte da un altro tipo di evento non può aggiornare questo
   * riscatto: il motore lo avvia solo da un evento salvato di quel tipo e CP9 decide su quell'evento. Non si segnala, salvo che il
   * tipo di trigger non sia nel catalogo: allora non si sa da che cosa parta. In configurazione resta falso.
   */
  atSend?: boolean;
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

/** Nodi ancora esaminabili, condivisi da tutte le visite di un'analisi. */
export interface ScanBudget {
  nodes: number;
  /** Chi riattiva azioni, cercato una sola volta e solo se serve. */
  enablers?: { actionId: string; target: unknown }[];
}

export interface Reach {
  /** Azioni che possono essere eseguite, radici comprese. */
  visited: Set<string>;
  /** Tutte le azioni nominate da riferimenti fissi, anche se ora sono spente. */
  referenced: Set<string>;
  /** Un riferimento fisso non è l'id di un'azione esistente: con un nome, il bersaglio di prima può essere stato un altro. */
  loose: boolean;
  managers: Set<string>;
  dynamic: Set<string>;
  opaque: Set<string>;
  truncated: boolean;
}

/** Nodi attivi di un'azione, rami compresi. `false`: tetto raggiunto. */
function eachNode(a: ActionDef, budget: ScanBudget, fn: (n: SubActionNode) => void): boolean {
  const nodes: SubActionNode[] = [...a.subActions];
  while (nodes.length) {
    if (budget.nodes-- <= 0) return false;
    const n = nodes.pop()!;
    if (!n.enabled) continue;
    fn(n);
    nodes.push(...(n.children ?? []), ...(n.elseChildren ?? []));
  }
  return true;
}

const enables = (n: SubActionNode) => n.type === 'core.set_action_state' && n.params.enabled !== false;

/** `force`: esegue anche le radici spente, o ogni azione spenta raggiunta. `dormant`: spente chiamate con attesa, che ora il motore salterebbe. */
function walk(s: AutomationSnapshot, roots: Iterable<string>, budget: ScanBudget, force: 'none' | 'roots' | 'all', managers: ReadonlySet<string>): Reach & { dormant: Set<string> } {
  const out = { visited: new Set<string>(), referenced: new Set<string>(), loose: false, managers: new Set<string>(), dynamic: new Set<string>(), opaque: new Set<string>(), truncated: false, dormant: new Set<string>() };
  const todo = [...roots].map((id) => ({ id, force: force !== 'none' }));
  /** Azioni che le stesse azioni visitate riattivano, per id come fa il motore. */
  const revived = new Set<string>();
  const follow = (from: string, ref: unknown, macro: boolean, runsDisabled: boolean) => {
    if (typeof ref !== 'string' || !ref) return;
    if (DYNAMIC.test(ref)) return void out.dynamic.add(from);
    // Come il motore: prima l'id, poi il nome senza distinzione tra maiuscole e minuscole (con omonimi, tutti).
    const byId = s.actions.get(ref);
    const targets = byId ? [byId] : (s.byName.get(ref.toLowerCase()) ?? []);
    if (!byId) out.loose = true;
    for (const a of targets) {
      out.referenced.add(a.id);
      if ((a.kind === 'macro') === macro) todo.push({ id: a.id, force: force === 'all' || runsDisabled });
    }
  };
  while (todo.length) {
    const next = todo.pop()!;
    const a = s.actions.get(next.id);
    if (!a || out.visited.has(a.id)) continue;
    if (!a.enabled && !next.force && !revived.has(a.id)) {
      out.dormant.add(a.id);
      continue;
    }
    out.dormant.delete(a.id);
    out.visited.add(a.id);
    const whole = eachNode(a, budget, (n) => {
      if (managers.has(n.type)) out.managers.add(a.id);
      // Senza attesa il motore accoda l'azione e poi la esegue senza guardare se è attiva.
      else if (n.type === 'core.run_action') follow(a.id, n.params.actionId, false, n.params.wait === false);
      else if (n.type === 'core.call_macro') follow(a.id, n.params.macroId, true, false);
      else if (enables(n) && typeof n.params.actionId === 'string' && !DYNAMIC.test(n.params.actionId)) {
        revived.add(n.params.actionId);
        if (out.dormant.has(n.params.actionId)) todo.push({ id: n.params.actionId, force: true });
      } else if (OPAQUE.has(n.type) || !subActionDescriptor(n.type)) out.opaque.add(a.id);
    });
    if (!whole) {
      out.truncated = true;
      return out;
    }
  }
  return out;
}

/**
 * Visita le azioni raggiungibili dalle radici, seguendo i riferimenti fissi. Le radici spente si saltano (nessun trigger le avvia),
 * salvo `force`: un'esecuzione già creata parte comunque. Un'azione spenta chiamata con attesa oggi non farebbe nulla: se potrebbe
 * aggiornare un riscatto e qualche automazione può riattivarla (anche con un riferimento dinamico), quell'automazione è un effetto
 * indiretto. `managers`: tipi di sotto-azione da cercare; quelli predefiniti sono quelli di D-86.
 */
export function reach(s: AutomationSnapshot, roots: Iterable<string>, budget: ScanBudget, force = false, managers: ReadonlySet<string> = MANAGERS): Reach {
  const out = walk(s, roots, budget, force ? 'roots' : 'none', managers);
  for (const id of out.truncated ? [] : out.dormant) {
    const asleep = walk(s, [id], budget, 'all', managers);
    if (asleep.truncated) out.truncated = true;
    if (!asleep.managers.size && !asleep.dynamic.size && !asleep.opaque.size) continue;
    if (!budget.enablers) {
      budget.enablers = [];
      for (const a of s.actions.values()) if (!eachNode(a, budget, (n) => void (enables(n) && budget.enablers!.push({ actionId: a.id, target: n.params.actionId })))) out.truncated = true;
    }
    for (const e of budget.enablers) if (typeof e.target === 'string' && (asleep.visited.has(e.target) || DYNAMIC.test(e.target))) out.opaque.add(e.actionId);
  }
  return out;
}

export function scanConflicts(s: AutomationSnapshot, r: RewardTarget, limit: number | ScanBudget = SCAN_MAX_NODES): ChannelRewardConflicts {
  const found = new Map<string, ChannelRewardFinding>();
  const add = (code: ChannelRewardFindingCode, actionId: string | null) =>
    void found.set(`${code}:${actionId ?? ''}`, { code, severity: SEVERITY[code], actionId, actionName: actionId ? (s.actions.get(actionId)?.name ?? null) : null });
  const budget = typeof limit === 'number' ? { nodes: limit } : limit;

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
  const others = reach(s, new Set(active.filter((t) => !types.has(t.type) && !(r.atSend && triggerDescriptor(t.type))).map((t) => t.actionId)), budget);
  for (const id of others.managers) if (!from.managers.has(id) && !own.managers.has(id)) add('manager_other_trigger', id);
  if (from.truncated || own.truncated || others.truncated) add('scan_limit', null);

  // Prima i più gravi e, tra questi, quello che impedisce la creazione: il tetto non può nasconderlo.
  const rank = (f: ChannelRewardFinding) => (f.code === 'target_already_active' ? -1 : RANK[f.severity]);
  const findings = [...found.values()].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_FINDINGS);
  const top = findings[0]?.severity;
  return { status: top === 'conflict' ? 'conflict' : top === 'uncertain' ? 'uncertain' : top === 'info' ? 'coexisting' : 'none_detected', findings };
}
