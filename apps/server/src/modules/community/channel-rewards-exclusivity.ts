/**
 * Controllo D-86 prima di un aggiornamento su Twitch (Step 4.6.2c.2d.2, E1…E6, E9, E10).
 *
 * Risponde a una domanda sola: tra ciò che si può analizzare adesso, qualcun altro può aggiornare questo riscatto? Unisce le
 * definizioni salvate (`scanConflicts`) e le esecuzioni vive. `clear` significa solo «nessun conflitto rilevato»: non è un'esclusiva
 * e non vale oltre l'istante del controllo. Tutto ciò che non si può stabilire, un errore o un limite superato è `unknown`.
 *
 * Sola lettura, sincrono, senza cache: ogni chiamata rilegge tutto e si può ripetere prima di ogni invio. Quale riscatto possa
 * aggiornare un'esecuzione lo decide CP9 (`redemptionTarget`), usato così com'è. Il wrapper del collegamento non ha eccezioni.
 *
 * **Non collegato**: nessun percorso operativo lo usa ancora (Step 4.6.2c.2d.3).
 */
import type { ChannelRewardFindingCode, StreamEvent } from '@streamforge/shared';
import { ACTOR_ADMIN, ACTOR_ARG, ACTOR_UNVERIFIED, eventActor, RUN_KEY_ARG } from '../automation/engine.ts';
import { EVENT_REF_ARG, readEventRef, resolveProvenance } from '../automation/provenance.ts';
import type { AutomationStore, ConflictViewLimits, LiveRun } from '../automation/store.ts';
import { redemptionTarget } from '../integrations/module.ts';
import { automationSnapshot, reach, scanConflicts, SCAN_MAX_NODES, type AutomationSnapshot, type Reach, type ScanBudget } from './channel-rewards-conflicts.ts';
import type { ExclusivityCheck } from './channel-rewards-remote.ts';
import type { RewardRedemptionRow } from './channel-rewards-store.ts';

/**
 * 16 MiB sono circa il doppio di 50.000 nodi di dimensione ordinaria (150 byte): il tetto dei nodi resta quello che conta, questo
 * evita di interpretare testo che non potrebbe comunque essere analizzato. `scannedRuns` è il doppio del massimo di una coda.
 */
export const EXCLUSIVITY_LIMITS: Readonly<ConflictViewLimits & { nodes: number }> = { nodes: SCAN_MAX_NODES, actions: 5_000, triggers: 10_000, definitionBytes: 16 * 1024 * 1024, queues: 1_000, scannedRuns: 20_000, runs: 500 };
export const MAX_REASONS = 20;

export type ExclusivityCode =
  | Exclude<ChannelRewardFindingCode, 'same_reward'>
  /** Un'esecuzione viva dello stesso riscatto può aggiornarlo. */
  | 'live_same_redemption'
  /** Avvio diretto di un amministratore che indica questo riscatto. */
  | 'live_direct_same'
  /** Avvio diretto che può aggiornare un riscatto: gli argomenti possono ancora cambiare. */
  | 'live_direct_any'
  /** Esecuzione viva di origine non verificabile. */
  | 'live_unverified'
  /** Esecuzione viva con riferimenti dinamici o effetti che non si possono analizzare. */
  | 'live_indirect'
  /** Esecuzione in corso: la definizione in uso potrebbe non essere quella salvata. */
  | 'live_definition'
  | 'live_limit'
  | 'definition_limit'
  | 'event_unverifiable'
  | 'title_missing'
  | 'read_failed';

export interface ExclusivityReason {
  code: ExclusivityCode;
  status: 'conflict' | 'unknown';
  actionId: string | null;
  runId: string | null;
}
export interface ExclusivityReport {
  status: 'clear' | 'conflict' | 'unknown';
  /** Prima i conflitti; al massimo MAX_REASONS. */
  reasons: ExclusivityReason[];
  /** Motivi non elencati. */
  omitted: number;
}

export interface ExclusivityPorts {
  /** Evento salvato nell'Event Bus. */
  event(id: string): StreamEvent | null;
}

const ARG_KEYS = [EVENT_REF_ARG, ACTOR_ARG, RUN_KEY_ARG, 'rewardId', 'redemptionId'] as const;
const CONFLICT: ReadonlySet<ExclusivityCode> = new Set(['manages_redemption', 'target_already_active', 'target_reachable', 'live_same_redemption', 'live_direct_same']);

function report(found: Omit<ExclusivityReason, 'status'>[]): ExclusivityReport {
  const all = found.map((r): ExclusivityReason => ({ ...r, status: CONFLICT.has(r.code) ? 'conflict' : 'unknown' }));
  const reasons = [...all.filter((r) => r.status === 'conflict'), ...all.filter((r) => r.status === 'unknown')];
  return { status: reasons[0]?.status ?? 'clear', reasons: reasons.slice(0, MAX_REASONS), omitted: Math.max(0, reasons.length - MAX_REASONS) };
}
const unknown = (code: ExclusivityCode) => report([{ code, actionId: null, runId: null }]);

export class ChannelRewardExclusivity {
  private readonly automation: Pick<AutomationStore, 'conflictView'>;
  private readonly p: ExclusivityPorts;
  private readonly max: ConflictViewLimits & { nodes: number };

  constructor(automation: Pick<AutomationStore, 'conflictView'>, ports: ExclusivityPorts, max: Partial<ConflictViewLimits & { nodes: number }> = {}) {
    this.automation = automation;
    this.p = ports;
    this.max = { ...EXCLUSIVITY_LIMITS, ...max };
  }

  /** Il controllo nella forma attesa da `ChannelRewardRemote`. `eventId`: riferimento riservato dell'esecuzione, mai un argomento. */
  check(eventId: string): ExclusivityCheck {
    return (row) => this.inspect(row, eventId).status;
  }

  inspect(row: RewardRedemptionRow, eventId: string): ExclusivityReport {
    try {
      return this.analyse(row, eventId);
    } catch {
      return unknown('read_failed');
    }
  }

  private analyse(row: RewardRedemptionRow, eventId: string): ExclusivityReport {
    const seen = new Map<string, StreamEvent | null>();
    const event = (id: string) => {
      if (!seen.has(id)) seen.set(id, this.p.event(id));
      return seen.get(id)!;
    };

    // Il titolo è quello con cui il motore ha confrontato i trigger: né l'argomento né il titolo attuale della ricompensa.
    const saved = event(eventId);
    if (!saved || !isRow(row, resolveProvenance({ eventId, runId: eventId }, eventActor(saved), event, eventActor))) return unknown('event_unverifiable');
    const rewardTitle = saved.data.rewardTitle;
    if (typeof rewardTitle !== 'string' || !rewardTitle.trim()) return unknown('title_missing');

    const budget: ScanBudget = { nodes: this.max.nodes };
    let snap!: AutomationSnapshot;
    const known = new Map<string, Reach>();
    // Un'esecuzione già creata parte anche se la sua azione è stata spenta nel frattempo.
    const from = (id: string) => {
      const r = known.get(id) ?? reach(snap, [id], budget, true);
      known.set(id, r);
      return r;
    };
    const view = this.automation.conflictView(this.max, ARG_KEYS, (defs, queued) => {
      snap = automationSnapshot({ actions: () => defs.actions, triggers: () => defs.triggers });
      // Un'esecuzione in coda di un'azione eliminata fallisce prima del primo nodo.
      return queued.filter((id) => snap.actions.has(id) && (from(id).managers.size > 0 || unclear(from(id))));
    });
    if (!view.ok) return unknown(view.limit === 'definitions' ? 'definition_limit' : 'live_limit');

    const found: Omit<ExclusivityReason, 'status'>[] = [];
    for (const f of scanConflicts(snap, { rewardId: row.rewardId, rewardTitle, titleVerified: true, targetActionId: row.applied.targetActionId, atSend: true }, budget).findings)
      if (f.code !== 'same_reward') found.push({ code: f.code, actionId: f.actionId, runId: null });
    for (const run of view.runs) for (const code of this.live(run, row, from(run.actionId), snap, event)) found.push({ code, actionId: run.actionId, runId: run.id });
    return report(found);
  }

  /** Che cosa può fare a questo riscatto un'esecuzione in coda o in corso. */
  private live(run: LiveRun, row: RewardRedemptionRow, r: Reach, snap: AutomationSnapshot, event: (id: string) => StreamEvent | null): ExclusivityCode[] {
    // La modalità viene dalle prove del server: `unknown` conta come reale.
    if (run.mode === 'simulated') return [];
    const out: ExclusivityCode[] = [];
    if (run.status === 'running' && !sameDefinition(run, r, snap)) out.push('live_definition');
    // Anche per un altro riscatto o un altro evento: CP9 limita la sotto-azione, non uno script o una richiesta di rete.
    if (unclear(r)) out.push('live_indirect');
    if (!r.managers.size) return out;

    // Il debugger ignora le chiavi riservate presenti nella riga: vale sempre come avvio diretto.
    const debug = run.source.startsWith('debug:');
    const args = debug ? { ...run.args, [EVENT_REF_ARG]: undefined } : run.args;
    const actor = debug ? null : readActor(run);
    const runKey = args[RUN_KEY_ARG];
    const prov = resolveProvenance(readEventRef(args, run.source, typeof runKey === 'string' && runKey ? runKey : run.id), actor, event, eventActor);
    if (prov.status === 'unverified') return [...out, 'live_unverified'];
    let target: ReturnType<typeof redemptionTarget>;
    try {
      target = redemptionTarget(prov, actor, new Map(Object.entries(args)));
    } catch {
      return out; // Origine verificata e aggiornamento rifiutato da CP9, qualunque siano gli argomenti.
    }
    const same = String(target.redemptionId) === row.redemptionId;
    if (prov.status === 'none') out.push(same ? 'live_direct_same' : 'live_direct_any');
    else if (same && target.broadcasterId === row.broadcasterId) out.push('live_same_redemption');
    return out;
  }
}

/**
 * La definizione in uso esiste solo nella memoria del motore (E5). È quella salvata se l'archivio prova che, dall'avvio, l'azione e
 * tutte quelle che nomina non sono state scritte né eliminate (E10); date e orologi non contano. Un riferimento che non è l'id di
 * un'azione esistente non si può seguire: può aver indicato altro.
 */
const sameDefinition = (run: LiveRun, r: Reach, snap: AutomationSnapshot) => !r.loose && snap.actions.has(run.actionId) && run.stable([run.actionId, ...r.visited, ...r.referenced]);

const unclear = (r: Reach) => r.dynamic.size > 0 || r.opaque.size > 0 || r.truncated;

/** Come il motore: senza `__actor` è amministrativo solo un avvio diretto. */
export function readActor(run: LiveRun): string | null {
  const v = run.args[ACTOR_ARG];
  if (v === undefined) return /^(manual|api):/.test(run.source) ? null : ACTOR_UNVERIFIED;
  return v === ACTOR_ADMIN ? null : typeof v === 'string' && v ? v : ACTOR_UNVERIFIED;
}

function isRow(row: RewardRedemptionRow, prov: ReturnType<typeof resolveProvenance>): boolean {
  if (prov.status !== 'event' || prov.event.test || !prov.redemption) return false;
  const r = prov.redemption;
  return row.platform === 'twitch' && r.broadcasterId === row.broadcasterId && r.redemptionId === row.redemptionId && r.rewardId === row.rewardId;
}
