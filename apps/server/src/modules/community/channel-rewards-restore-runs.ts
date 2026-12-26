import type { ActionDef, StreamEvent } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import { ACTOR_ARG, AUTOMATION_SUBSCRIBER, eventActor, RUN_KEY_ARG } from '../automation/engine.ts';
import { EVENT_REF_ARG, readEventRef, resolveProvenance, type EventProvenance } from '../automation/provenance.ts';
import type { AutomationStore, ConflictViewLimits, LiveRun } from '../automation/store.ts';
import { automationSnapshot, reach, SCAN_MAX_NODES, type AutomationSnapshot, type Reach } from './channel-rewards-conflicts.ts';
import { readActor } from './channel-rewards-exclusivity.ts';

/**
 * Sospensione di esecuzioni e consegne dopo un ripristino (D-93, protocollo 3, Step 4.6.2c.3.3b, F1–F6).
 *
 * Il backup riporta lavoro che nel frattempo può essere già stato svolto. Motore e bus riprendono all'avvio solo ciò che trovano in coda
 * o in corso: qui, prima che partano, ciò che è pertinente diventa `interrupted` o `dead` e si registra in `restore_holds`.
 *
 * - Un'esecuzione è pertinente se nasce da un riscatto Twitch autentico e completo, o da un avvio diretto amministrativo, **e** la sua
 *   azione può raggiungere `EFFECTS`, o non si può escludere. Il resto riparte come prima: CP9 e la consegna rifiutano le altre origini.
 * - Una consegna è pertinente se porta un riscatto autentico e completo ad Automation, qualunque azione avvierebbe (A4).
 * - Sincrono, senza rete né timer. Argomenti, traccia, tentativi e date di avvio non cambiano: restano anche la prova di un annullamento,
 *   il riferimento all'evento e la modalità. Una sola sospensione attiva per elemento (N3).
 *
 * L'analisi legge le definizioni salvate: non prova l'assenza di ogni effetto. Limite provvisorio (F4): un'esecuzione in coda non
 * pertinente riparte, e se la sua azione viene modificata prima che parta esegue la versione nuova. Prerequisito bloccante di .3.4.
 */
export interface AutomationHolds {
  /** Nuove sospensioni di esecuzioni. */
  runsHeld: number;
  /** Tra le nuove, quelle di cui non si può stabilire che cosa raggiungano. */
  runsIndeterminate: number;
  /** Esecuzioni che avevano già una sospensione attiva. */
  runHoldsAlreadyActive: number;
  /**
   * Tra queste, quelle di nuovo in coda o in corso (fermate ancora, senza una seconda sospensione) o con più sospensioni attive, anche se
   * già ferme o non più presenti. Ognuna conta una volta: le due cause si distinguono solo in `restore_holds`.
   */
  runAnomalies: number;
  /** Esecuzioni in coda o in corso lasciate al motore. */
  runsUnchanged: number;
  /** Come sopra, per le consegne ad Automation. */
  deliveriesHeld: number;
  deliveryHoldsAlreadyActive: number;
  deliveryAnomalies: number;
  deliveriesUnchanged: number;
}

/** Sotto-azioni che consegnano o aggiornano un riscatto. */
const EFFECTS: ReadonlySet<string> = new Set(['community.channel_reward', 'twitch.redemption_status']);
/** Nodi esaminabili in tutto, oltre al tetto per azione: finiti questi, ciò che resta è indeterminato. */
export const RESTORE_MAX_NODES = 2_000_000;
/** Qui un risultato parziale non serve: si legge tutto ciò che è vivo, nessun tetto. */
const ALL = 2 ** 40;
const NO_LIMITS: ConflictViewLimits = { actions: ALL, triggers: ALL, definitionBytes: ALL, queues: ALL, scannedRuns: ALL, runs: ALL };

const STOPPED = 'Sospesa dopo il ripristino di un backup: potrebbe ripetere effetti già avvenuti su un riscatto dei Punti Canale';
/** L'errore precedente si conserva per intero, dopo il motivo. */
const withPrevious = (column: string) => `? || CASE WHEN ${column} IS NULL THEN '' ELSE '. Errore precedente: ' || ${column} END`;
const HOLD = 'INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at) SELECT lower(hex(randomblob(16))), ?,';
const LIVE_RUNS = "SELECT COUNT(*) AS n FROM automation_runs WHERE status IN ('queued', 'running')";

type Effects = 'yes' | 'no' | 'unknown';

/** Lo schema garantisce solo JSON valido. Una definizione malformata vale come mancante: chi la usa è indeterminato. */
const wellFormed = (a: ActionDef) => typeof a.id === 'string' && typeof a.name === 'string' && Array.isArray(a.subActions);
/** Riscatto autentico, non di prova e con il canale: l'unico che consegna e CP9 accettano. */
const isRedemption = (p: EventProvenance) => p.status === 'event' && !p.event.test && p.redemption !== null && p.redemption.broadcasterId !== null;

/** Va chiamata dentro la transazione della finalizzazione, dopo aver registrato `restoreId`. Se lancia, chi chiama annulla tutto. */
export function holdAutomation(
  db: Database,
  store: Pick<AutomationStore, 'conflictView' | 'simulationOrigin'>,
  getEvent: (id: string) => StreamEvent | null,
  restoreId: string,
  at: string,
  maxNodes = RESTORE_MAX_NODES,
): AutomationHolds {
  const count = (sql: string, params: string[] = []) => db.get<{ n: number }>(sql, params)!.n;
  /** Elementi con almeno una sospensione attiva (`n`) e con più di una (`twice`): si conservano tutte. Una lettura per tipo, sull'indice. */
  const active = (kind: 'run' | 'delivery') =>
    db.get<{ n: number; twice: number }>(
      'SELECT COUNT(*) AS n, COALESCE(SUM(c > 1), 0) AS twice FROM (SELECT COUNT(*) AS c FROM restore_holds WHERE kind = ? AND released_at IS NULL GROUP BY ref)',
      [kind],
    )!;
  /** Sospensioni attive di un elemento. Con più di una è già tra le anomalie: qui si aggiunge solo chi ne ha una ed è di nuovo vivo. */
  const holdsOf = (kind: 'run' | 'delivery', ref: string) => count('SELECT COUNT(*) AS n FROM restore_holds WHERE kind = ? AND ref = ? AND released_at IS NULL', [kind, ref]);
  const runs = active('run');
  const deliveries = active('delivery');
  const ms = Date.parse(at);
  const out: AutomationHolds = {
    runsHeld: 0,
    runsIndeterminate: 0,
    runHoldsAlreadyActive: runs.n,
    runAnomalies: runs.twice,
    runsUnchanged: 0,
    deliveriesHeld: 0,
    deliveryHoldsAlreadyActive: deliveries.n,
    deliveryAnomalies: deliveries.twice,
    deliveriesUnchanged: 0,
  };

  let snap!: AutomationSnapshot;
  let nodes = maxNodes;
  const known = new Map<string, Effects>();
  /** Una visita per azione. Azione eliminata, riferimento per nome o mancante, codice, rete, tetto: non si può escludere (F3). */
  const effects = (actionId: string): Effects => {
    const before = known.get(actionId);
    if (before) return before;
    let e: Effects = 'unknown';
    if (snap.actions.has(actionId) && nodes > 0) {
      const max = Math.min(SCAN_MAX_NODES, nodes);
      const budget = { nodes: max };
      // Un'esecuzione già creata parte anche se la sua azione è spenta.
      let r: Reach | null = null;
      try {
        r = reach(snap, [actionId], budget, true, EFFECTS);
      } catch {
        /* solo memoria, nessuna lettura: una sotto-azione malformata non si analizza, e resta indeterminata */
      }
      nodes -= max - budget.nodes;
      if (r) e = r.managers.size ? 'yes' : r.loose || r.dynamic.size || r.opaque.size || r.truncated ? 'unknown' : 'no';
    }
    known.set(actionId, e);
    return e;
  };

  /** Provenienza pertinente, o `null`. La modalità `unknown` di una sessione del debugger non si tratta mai come una simulazione. */
  const origin = (r: LiveRun): 'redemption' | 'direct' | null => {
    if (r.mode === 'simulated') return null;
    // Il debugger ignora le chiavi riservate presenti nella riga: vale sempre come avvio diretto.
    const debug = r.source.startsWith('debug:');
    const actor = debug ? null : readActor(r);
    const runKey = r.args[RUN_KEY_ARG];
    const prov = resolveProvenance(readEventRef(debug ? {} : r.args, r.source, typeof runKey === 'string' && runKey ? runKey : r.id), actor, getEvent, eventActor);
    if (isRedemption(prov)) return 'redemption';
    return prov.status === 'none' && actor === null ? 'direct' : null;
  };

  // Già sospese ma di nuovo in coda: si fermano ancora, qualunque cosa faccia oggi la loro azione (N3).
  const again = new Set(db.all<{ id: string }>("SELECT r.action_id AS id FROM restore_holds h JOIN automation_runs r ON r.id = h.ref WHERE h.kind = 'run' AND h.released_at IS NULL AND r.status = 'queued'").map((r) => r.id));
  const view = store.conflictView(NO_LIMITS, [EVENT_REF_ARG, ACTOR_ARG, RUN_KEY_ARG], (defs, queued) => {
    snap = automationSnapshot({ actions: () => defs.actions.filter(wellFormed), triggers: () => defs.triggers });
    return queued.filter((id) => effects(id) !== 'no' || again.has(id));
  });
  if (!view.ok) throw new Error('Esecuzioni da sospendere non leggibili');
  for (const r of view.runs) {
    const already = holdsOf('run', r.id);
    if (already === 1) out.runAnomalies++;
    if (!already) {
      const from = origin(r);
      const reached = effects(r.actionId);
      // In corso: la definizione usata esisteva solo nella memoria del processo di prima, quella salvata non prova nulla (F2).
      if (!from || (reached === 'no' && r.status === 'queued')) continue;
      const unknown = reached !== 'yes';
      const mode = r.status === 'queued' ? (store.simulationOrigin(r.id)?.mode ?? r.mode) : r.mode;
      db.run(
        `${HOLD} 'run', id, ?, json_object('status', status, 'attempt', attempt, 'notBefore', not_before, 'startedAt', started_at, 'mode', ?,
           'cancelRequested', json(CASE WHEN json_type(args, '$.__cancelRequested') = 'true' THEN 'true' ELSE 'false' END)), ? FROM automation_runs WHERE id = ?`,
        [restoreId, `run_${from}${unknown ? '_unknown' : ''}`, mode, at, r.id],
      );
      out.runsHeld++;
      if (unknown) out.runsIndeterminate++;
    }
    db.run(`UPDATE automation_runs SET status = 'interrupted', finished_at = ?, error = ${withPrevious('error')} WHERE id = ? AND status IN ('queued', 'running')`, [ms, STOPPED, r.id]);
  }
  out.runsUnchanged = count(LIVE_RUNS);

  const LIVE = "d.subscriber = ? AND d.status IN ('pending', 'processing')";
  const relevant = (id: string) => {
    const e = getEvent(id);
    return e !== null && isRedemption(resolveProvenance({ eventId: id, runId: id }, eventActor(e), () => e, eventActor));
  };
  // Solo una prima scelta: l'autenticità la decide la provenienza, sull'evento salvato. Quelle già sospese si fermano comunque (N3).
  const candidates = db.all<{ id: string }>(
    `SELECT d.event_id AS id FROM event_deliveries d JOIN events e ON e.id = d.event_id WHERE ${LIVE} AND ((e.platform = 'twitch' AND e.type = 'channel_points')
     OR EXISTS (SELECT 1 FROM restore_holds h WHERE h.kind = 'delivery' AND h.ref = d.event_id || ':' || d.subscriber AND h.released_at IS NULL))`,
    [AUTOMATION_SUBSCRIBER],
  );
  for (const { id } of candidates) {
    const ref = `${id}:${AUTOMATION_SUBSCRIBER}`;
    const already = holdsOf('delivery', ref);
    if (already === 1) out.deliveryAnomalies++;
    if (!already) {
      if (!relevant(id)) continue;
      db.run(
        `${HOLD} 'delivery', ?, 'delivery_redemption', json_object('status', status, 'attempts', attempts, 'nextAttemptAt', next_attempt_at, 'updatedAt', updated_at), ?
         FROM event_deliveries WHERE event_id = ? AND subscriber = ?`,
        [restoreId, ref, at, id, AUTOMATION_SUBSCRIBER],
      );
      out.deliveriesHeld++;
    }
    // `dead`: il bus non la riprende e la pulizia non la elimina. I tentativi già fatti restano.
    db.run(`UPDATE event_deliveries SET status = 'dead', last_error = ${withPrevious('last_error')}, updated_at = ? WHERE event_id = ? AND subscriber = ?`, [STOPPED, ms, id, AUTOMATION_SUBSCRIBER]);
  }
  out.deliveriesUnchanged = count(`SELECT COUNT(*) AS n FROM event_deliveries d WHERE ${LIVE}`, [AUTOMATION_SUBSCRIBER]);
  return out;
}
