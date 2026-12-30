import type { ActionDef, StreamEvent } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import { ACTOR_ARG, AUTOMATION_SUBSCRIBER, eventActor, RUN_KEY_ARG } from '../automation/engine.ts';
import { EVENT_REF_ARG, readEventRef, resolveProvenance, type EventProvenance } from '../automation/provenance.ts';
import { addRestore, readRestoreMark, REPLAY_ARG, RESTORED_ARG, type AutomationStore, type ConflictViewLimits, type LiveRun } from '../automation/store.ts';
import { automationSnapshot, reach, SCAN_MAX_NODES, type AutomationSnapshot, type Reach } from './channel-rewards-conflicts.ts';
import { readActor } from './channel-rewards-exclusivity.ts';

/**
 * Sospensione di esecuzioni e consegne dopo un ripristino (D-93, dal protocollo 4, Step 4.6.2c.3.3b e .3.4e, F1–F6, G12).
 *
 * Il backup riporta lavoro che nel frattempo può essere già stato svolto. Motore e bus riprendono all'avvio solo ciò che trovano in coda
 * o in corso: qui, prima che partano, ciò che è pertinente diventa `interrupted` o `dead` e si registra in `restore_holds`.
 *
 * - Un'esecuzione è pertinente se nasce da un riscatto Twitch autentico e completo, o da un avvio diretto amministrativo, **e** la sua
 *   azione può raggiungere `EFFECTS`, o non si può escludere. Il resto riparte come prima: CP9 e la consegna rifiutano le altre origini.
 * - È sempre pertinente anche l'azione avviata da un collegamento (D-84), con i suoi nuovi tentativi, qualunque cosa faccia: era l'unico avvio
 *   automatico del riscatto e può essere già avvenuto dopo il backup.
 * - Una consegna è pertinente se porta un riscatto autentico e completo ad Automation, qualunque azione avvierebbe (A4).
 * - Sincrono, senza rete né timer. Argomenti, traccia, tentativi e date di avvio non cambiano: restano anche la prova di un annullamento,
 *   il riferimento all'evento e la modalità. Una sola sospensione attiva per elemento (N3).
 *
 * - **Derivate (G12).** Ciò che nasce da un'esecuzione sospesa ripetendola (Riesegui, nuovo tentativo, simulazione, Esegui davvero) è lo stesso
 *   lavoro: si sospende con una riga propria, anche se è concluso, così la protezione non dipende dagli anelli intermedi. Vedi `derived`.
 * - **Ciò che riparte (F4).** L'analisi legge le definizioni salvate, che possono cambiare prima che un'esecuzione parta: una pertinente che
 *   resta in coda riceve il contrassegno, e il motore la ferma se raggiunge un nodo vietato. Lo stesso vale per gli scatti di timer e
 *   pianificazioni già in attesa e per i timer a scatto singolo accesi, che possono essere già scattati dopo il backup.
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
  /** Esecuzioni in coda o in corso lasciate al motore, comprese quelle con il contrassegno. */
  runsUnchanged: number;
  /** Nuove sospensioni di derivate, tentativi precedenti compresi (non sono in `runsHeld`). */
  runsDerivedHeld: number;
  /** Tra queste, quelle il cui legame non si può né provare né escludere. */
  runsDerivedIndeterminate: number;
  /** Esecuzioni lasciate in coda con un contrassegno nuovo. */
  runsRestricted: number;
  /** Esecuzioni lasciate in coda che ne avevano già uno. */
  runsAlreadyRestricted: number;
  /** Timer a scatto singolo accesi, e consegne ad Automation di scatti già avvenuti, che ora portano la restrizione. */
  timersRestricted: number;
  timerEventsRestricted: number;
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
/** Derivate di cui si calcola la genealogia: oltre, si sospendono tutte come indeterminate. */
export const RESTORE_MAX_DERIVED = 500_000;
/** Qui un risultato parziale non serve: si legge tutto ciò che è vivo, nessun tetto. */
const ALL = 2 ** 40;
const NO_LIMITS: ConflictViewLimits = { actions: ALL, triggers: ALL, definitionBytes: ALL, queues: ALL, scannedRuns: ALL, runs: ALL };

const STOPPED = 'Sospesa dopo il ripristino di un backup: potrebbe ripetere effetti già avvenuti su un riscatto dei Punti Canale';
/** L'errore precedente si conserva per intero, dopo il motivo. */
const withPrevious = (column: string) => `? || CASE WHEN ${column} IS NULL THEN '' ELSE '. Errore precedente: ' || ${column} END`;
const HOLD = 'INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at) SELECT lower(hex(randomblob(16))), ?,';
const LIVE_RUNS = "SELECT COUNT(*) AS n FROM automation_runs WHERE status IN ('queued', 'running')";

/** `previous`: solo ciò che serve al recupero, mai gli argomenti. */
const HOLD_RUN = `${HOLD} 'run', id, ?, json_object('status', status, 'attempt', attempt, 'notBefore', not_before, 'startedAt', started_at, 'mode', ?,
           'cancelRequested', json(CASE WHEN json_type(args, '$.__cancelRequested') = 'true' THEN 'true' ELSE 'false' END)), ? FROM automation_runs WHERE id = ?`;
const STOP_RUN = `UPDATE automation_runs SET status = 'interrupted', finished_at = ?, error = ${withPrevious('error')} WHERE id = ? AND status IN ('queued', 'running')`;
/** Scatti di timer e pianificazioni: eventi del server, senza spettatore. */
const SCHEDULED = "e.platform = 'system' AND e.type IN ('timer', 'schedule')";

type Effects = 'yes' | 'no' | 'unknown';

/** Lo schema garantisce solo JSON valido. Una definizione malformata vale come mancante: chi la usa è indeterminato. */
const wellFormed = (a: ActionDef) => typeof a.id === 'string' && typeof a.name === 'string' && Array.isArray(a.subActions);
/** Riscatto autentico, non di prova e con il canale: l'unico che consegna e CP9 accettano. */
const isRedemption = (p: EventProvenance) => p.status === 'event' && !p.event.test && p.redemption !== null && p.redemption.broadcasterId !== null;

/** Va chiamata dentro la transazione della finalizzazione, dopo aver registrato `restoreId`. Se lancia, chi chiama annulla tutto. */
export function holdAutomation(
  db: Database,
  store: Pick<AutomationStore, 'conflictView' | 'simulationOrigin' | 'run' | 'restrictSingleTimers'>,
  getEvent: (id: string) => StreamEvent | null,
  restoreId: string,
  at: string,
  maxNodes = RESTORE_MAX_NODES,
  maxDerived = RESTORE_MAX_DERIVED,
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
    runsDerivedHeld: 0,
    runsDerivedIndeterminate: 0,
    runsRestricted: 0,
    runsAlreadyRestricted: 0,
    timersRestricted: 0,
    timerEventsRestricted: 0,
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
  const origin = (r: LiveRun): 'redemption' | 'direct' | 'scheduled' | null => {
    if (r.mode === 'simulated') return null;
    // Il debugger ignora le chiavi riservate presenti nella riga: vale sempre come avvio diretto.
    const debug = r.source.startsWith('debug:');
    const actor = debug ? null : readActor(r);
    const runKey = r.args[RUN_KEY_ARG];
    const prov = resolveProvenance(readEventRef(debug ? {} : r.args, r.source, typeof runKey === 'string' && runKey ? runKey : r.id), actor, getEvent, eventActor);
    if (isRedemption(prov)) return 'redemption';
    // Solo per il contrassegno: né CP9 né la consegna accettano uno scatto, quindi non c'è un riscatto da proteggere con una sospensione.
    if (prov.status === 'event' && prov.event.platform === 'system' && (prov.event.type === 'timer' || prov.event.type === 'schedule')) return 'scheduled';
    return prov.status === 'none' && actor === null ? 'direct' : null;
  };

  const view = store.conflictView(NO_LIMITS, [EVENT_REF_ARG, ACTOR_ARG, RUN_KEY_ARG, RESTORED_ARG], (defs, queued) => {
    snap = automationSnapshot({ actions: () => defs.actions.filter(wellFormed), triggers: () => defs.triggers });
    return queued;
  });
  if (!view.ok) throw new Error('Esecuzioni da sospendere non leggibili');
  const hold = (id: string, reason: string, mode: string) => {
    db.run(HOLD_RUN, [restoreId, reason, mode, at, id]);
    db.run(STOP_RUN, [ms, STOPPED, id]);
  };
  /** Esecuzioni avviate da un collegamento a un'azione, lette solo se può servire. */
  let started: Set<string> | null = null;
  const isStart = (r: LiveRun) => {
    if (!/^(action|retry):/.test(r.source)) return false;
    started ??= new Set(db.all<{ id: string }>("SELECT run_id AS id FROM community_reward_redemptions WHERE local_status = 'started' AND run_id IS NOT NULL").map((x) => x.id));
    const runKey = r.args[RUN_KEY_ARG];
    return started.has(r.source.startsWith('retry:') && typeof runKey === 'string' ? runKey : r.id);
  };
  const survivors: { run: LiveRun; from: ReturnType<typeof origin> }[] = [];
  for (const r of view.runs) {
    const already = holdsOf('run', r.id);
    if (already === 1) out.runAnomalies++;
    // Già sospesa ma di nuovo viva: si ferma ancora, qualunque cosa faccia oggi la sua azione (N3).
    if (already) {
      db.run(STOP_RUN, [ms, STOPPED, r.id]);
      continue;
    }
    if (isStart(r)) {
      hold(r.id, 'run_redemption', r.mode);
      out.runsHeld++;
      continue;
    }
    const from = origin(r);
    const reached = from === null || from === 'scheduled' ? 'no' : effects(r.actionId);
    // In corso: la definizione usata esisteva solo nella memoria del processo di prima, quella salvata non prova nulla (F2).
    if (from === null || from === 'scheduled' || (reached === 'no' && r.status === 'queued')) {
      survivors.push({ run: r, from });
      continue;
    }
    const unknown = reached !== 'yes';
    hold(r.id, `run_${from}${unknown ? '_unknown' : ''}`, r.status === 'queued' ? (store.simulationOrigin(r.id)?.mode ?? r.mode) : r.mode);
    out.runsHeld++;
    if (unknown) out.runsIndeterminate++;
  }

  const undecided = new Set<string>();
  const open = new Set(survivors.map((s) => s.run.id));
  for (const d of derived(db, maxDerived)) {
    // Simulazione aperta di cui non si sa che cosa ripete: la chiude il motore all'avvio, e con il contrassegno non si potrà ripetere.
    if (d.reason === 'run_derived_unknown' && open.has(d.id) && store.run(d.id, false)?.mode === 'simulated') {
      undecided.add(d.id);
      continue;
    }
    hold(d.id, d.reason, store.run(d.id, false)?.mode ?? 'unknown');
    out.runsDerivedHeld++;
    if (d.reason === 'run_derived_unknown') out.runsDerivedIndeterminate++;
  }

  for (const { run: r, from } of survivors) {
    const had = readRestoreMark(r.args);
    // Una già contrassegnata lo resta, qualunque sia la sua origine; una in corso senza origine pertinente non ha autorità e la decide il motore.
    if ((!from && !had && !undecided.has(r.id)) || holdsOf('run', r.id)) continue;
    const mark = JSON.stringify(addRestore(had, restoreId).stored);
    // `json_set` non fa nulla se gli argomenti non sono un oggetto: senza contrassegno non deve ripartire.
    const { changes } = db.run(`UPDATE automation_runs SET args = json_set(args, '$.${RESTORED_ARG}', json(?)) WHERE id = ? AND json_type(args) = 'object'`, [mark, r.id]);
    if (!changes) {
      hold(r.id, from ? `run_${from}_unknown` : 'run_derived_unknown', r.mode);
      out.runsHeld++;
      out.runsIndeterminate++;
    } else if (had) out.runsAlreadyRestricted++;
    else out.runsRestricted++;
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
  // Scatti già avvenuti e ancora da consegnare: possono essere stati elaborati dopo il backup. Partono, con la restrizione.
  const ticks = db.all<{ id: string; mark: string | null }>(`SELECT e.id, e.data -> '$.${RESTORED_ARG}' AS mark FROM event_deliveries d JOIN events e ON e.id = d.event_id WHERE ${LIVE} AND ${SCHEDULED}`, [AUTOMATION_SUBSCRIBER]);
  // Chi ha già una restrizione, di qualunque forma, la conserva: limita già.
  for (const e of ticks) {
    if (e.mark !== null) continue;
    const { changes } = db.run(`UPDATE events SET data = json_set(data, '$.${RESTORED_ARG}', json(?)) WHERE id = ? AND json_type(data) = 'object'`, [JSON.stringify(addRestore(null, restoreId).stored), e.id]);
    if (!changes) throw new Error('Scatto in attesa non contrassegnabile');
    out.timerEventsRestricted++;
  }
  out.timersRestricted = store.restrictSingleTimers(restoreId);
  out.deliveriesUnchanged = count(`SELECT COUNT(*) AS n FROM event_deliveries d WHERE ${LIVE}`, [AUTOMATION_SUBSCRIBER]);
  return out;
}

interface Derived {
  id: string;
  reason: 'run_derived' | 'run_attempt' | 'run_derived_unknown';
}
interface Link {
  id: string;
  action: string;
  source: string;
  /** Prima esecuzione della famiglia ed evento d'avvio, dal riferimento riservato. */
  family: string | null;
  event: string | null;
  /** Primo tentativo dello stesso lavoro. */
  work: string | null;
  /** L'esecuzione che la sessione ripete. Se manca decide l'audit: nessuna, o riga precedente a E4-12. */
  replay: string | null;
}
const DERIVED_SOURCE = "(r.source LIKE 'requeue:%' OR r.source LIKE 'retry:%' OR r.source LIKE 'run_real:%' OR r.source LIKE 'debug:%')";
const LINK = `r.id, r.action_id AS action, r.source, json_extract(r.args, '$.${EVENT_REF_ARG}.runId') AS family, json_extract(r.args, '$.${EVENT_REF_ARG}.eventId') AS event,
  json_extract(r.args, '$.${RUN_KEY_ARG}') AS work, json_extract(r.args, '$.${REPLAY_ARG}') AS replay`;
/** Righe che sono esse stesse la restrizione: fermate da F4 senza una sospensione registrabile. Stessa condizione del motore. */
const SEED = `(EXISTS (SELECT 1 FROM restore_holds h WHERE h.kind = 'run' AND h.ref = r.id AND h.released_at IS NULL)
  OR (r.status = 'interrupted' AND r.started_at IS NOT NULL AND json_type(r.args, '$.${RESTORED_ARG}') IS NOT NULL))`;
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isDebug = (r: Link) => r.source.startsWith('debug:');
const isRetry = (r: Link) => r.source.startsWith('retry:');
const parentOf = (r: Link) => /^(?:requeue|retry|run_real):(.+)$/.exec(r.source)?.[1];
const workOf = (r: Link) => (isRetry(r) ? (text(r.work) ? r.work : parentOf(r)!) : r.id);

/**
 * Esecuzioni da sospendere perché sono lo stesso lavoro di una già sospesa (G12, E4-4…E4-6). Contano solo legami scritti dal server:
 *
 * - `run_derived`: il legame arriva fino a una sospesa;
 * - `run_attempt`: altro tentativo dello stesso lavoro di una sospesa, anche precedente (E4-5);
 * - `run_derived_unknown`: il legame si interrompe (anello eliminato, sessione di cui non si sa se ripete qualcosa, prove in contrasto) e
 *   nulla prova che non arrivi a una sospesa. Vedi `possible` per ciò che lo prova.
 *
 * Restano fuori gli avvii indipendenti, gli originali di un Riesegui sospeso (G2) e le azioni accodate (`action:`), che sono lavoro distinto.
 */
function derived(db: Database, max: number): Derived[] {
  const seeds = db.all<Link>(`SELECT ${LINK} FROM automation_runs r WHERE ${SEED}`);
  /** Sospese la cui riga non c'è più: l'id vale ancora, la loro azione e la loro famiglia non si conoscono. */
  const gone = db.all<{ id: string }>("SELECT DISTINCT ref AS id FROM restore_holds WHERE kind = 'run' AND released_at IS NULL AND NOT EXISTS (SELECT 1 FROM automation_runs r WHERE r.id = ref)").map((r) => r.id);
  if (!seeds.length && !gone.length) return [];
  if (db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM automation_runs r WHERE ${DERIVED_SOURCE} LIMIT ?)`, [max + 1])!.n > max)
    return db.all<{ id: string }>(`SELECT r.id FROM automation_runs r WHERE ${DERIVED_SOURCE} AND NOT ${SEED}`).map(({ id }) => ({ id, reason: 'run_derived_unknown' }));

  const links = new Map(db.all<Link>(`SELECT ${LINK} FROM automation_runs r WHERE ${DERIVED_SOURCE}`).map((r) => [r.id, r]));
  const row = (id: string) => links.get(id) ?? db.get<Link>(`SELECT ${LINK} FROM automation_runs r WHERE r.id = ?`, [id]);
  // Prima di E4-12 il legame di una simulazione è solo nell'audit, che ricorda anche sessioni ed «Esegui davvero» già eliminati.
  const said = new Map<string, Set<string | null>>();
  for (const a of db.all<{ id: string; of: unknown }>(
    `SELECT target AS id, COALESCE(json_extract(details, '$.replayOf'), json_extract(details, '$.originalRunId')) AS of FROM audit_log
     WHERE action IN ('automation.debug_started', 'automation.debug_started_real_effects', 'automation.simulation_run_real') AND target IS NOT NULL`,
  ))
    said.set(a.id, (said.get(a.id) ?? new Set()).add(text(a.of) ? a.of : null));

  /** Che cosa ripete `id`. `null`: la riga non c'è e l'audit non ne parla. `unsure`: nessuna prova, o prove in contrasto. */
  const parents = (id: string): { ids: string[]; unsure: boolean } | null => {
    const r = row(id);
    const recorded = said.get(id);
    if (r && !isDebug(r)) return { ids: [parentOf(r)].filter((x) => x !== undefined), unsure: false };
    if (!r && !recorded) return null;
    const all = new Set(recorded);
    if (r && text(r.replay)) all.add(r.replay);
    return { ids: [...all].filter((x) => x !== null), unsure: all.size !== 1 };
  };

  const held = new Set([...gone, ...seeds.map((r) => r.id)]);
  const out: Derived[] = [];
  /** Azione → famiglie delle sospese: chi ripete un'esecuzione non ne cambia mai l'azione. */
  const families = new Map<string, Set<string>>();
  const note = (r: Link) => {
    const f = families.get(r.action) ?? new Set();
    f.add(r.id).add(workOf(r));
    if (text(r.family)) f.add(r.family);
    families.set(r.action, f);
  };
  for (const r of seeds) note(r);
  const attempt = (id: string) => {
    if (held.has(id)) return;
    held.add(id);
    const r = row(id);
    if (!r) return;
    note(r);
    out.push({ id, reason: 'run_attempt' });
  };
  // Tentativi dello stesso lavoro. La chiave basta anche se un anello manca; senza chiave si risale.
  const works = new Set(seeds.map(workOf));
  for (const s of seeds) for (let r: Link | undefined = s; r && isRetry(r); r = row(parentOf(r)!)) attempt(parentOf(r)!);
  for (const id of works) attempt(id);
  for (const r of links.values()) if (isRetry(r) && works.has(workOf(r))) attempt(r.id);

  type Verdict = 'held' | 'unknown' | 'free';
  const known = new Map<string, Verdict>();
  const of = (id: string): Verdict => (held.has(id) ? 'held' : (known.get(id) ?? 'unknown'));
  /**
   * Il legame di `r` si interrompe: può arrivare a una sospesa? No se nessuna ha la stessa azione. No nemmeno se la famiglia è un'altra, ma
   * solo se nasce da un evento: quella di «Esegui davvero» ricomincia dalla sessione del debugger, quindi conta che cosa ripeteva la sessione.
   */
  const possible = (r: Link): Verdict => {
    if (gone.length) return 'unknown';
    const same = families.get(r.action);
    if (!same) return 'free';
    if (isDebug(r) || !text(r.family) || same.has(r.family)) return 'unknown';
    return text(r.event) ? 'free' : r.family === r.id ? 'unknown' : of(r.family);
  };
  /** Iterativo: una catena può essere lunga quanto la cronologia. Un ciclo, impossibile tra legami veri, resta indeterminato. */
  const visit = (start: Link): Verdict => {
    const stack = [start.id];
    const open = new Set(stack);
    while (stack.length) {
      const id = stack[stack.length - 1]!;
      const p = held.has(id) || known.has(id) ? undefined : parents(id);
      const r = row(id);
      const needs = p === undefined || p === null ? [] : [...p.ids, ...(r && !isDebug(r) && p.ids.length && text(r.family) && !text(r.event) ? [r.family] : [])];
      const wait = needs.filter((x) => !held.has(x) && !known.has(x) && !open.has(x));
      if (wait.length) {
        for (const x of wait) {
          stack.push(x);
          open.add(x);
        }
        continue;
      }
      stack.pop();
      if (p === undefined) continue;
      if (p === null) {
        known.set(id, 'unknown');
        continue;
      }
      let v: Verdict = 'free';
      const seen = p.ids.map(of);
      if (seen.includes('held')) v = p.unsure ? 'unknown' : 'held';
      else if (seen.includes('unknown') || p.unsure) v = r ? possible(r) : 'unknown';
      known.set(id, v);
    }
    return of(start.id);
  };
  for (const r of links.values()) {
    if (held.has(r.id)) continue;
    const v = visit(r);
    if (v !== 'free') out.push({ id: r.id, reason: v === 'held' ? 'run_derived' : 'run_derived_unknown' });
  }
  return out;
}
