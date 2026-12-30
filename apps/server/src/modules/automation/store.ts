import {
  DEFAULT_QUEUE_ID,
  type ActionDef,
  type ActionRunDto,
  type CommandDef,
  type ExecutionMode,
  type GlobalVarDto,
  type QueueDef,
  type RunStatus,
  type ScheduleDef,
  type TimerDef,
  type TraceEntry,
  type TriggerDef,
  DEFAULT_ACTION_PRIORITY,
} from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { ulid } from '../../core/ids.ts';
import { LEDGER_MIGRATIONS, PointsLedger, type LedgerKind } from './ledger.ts';

export const AUTOMATION_MIGRATIONS: Migration[] = [
  {
    id: 'automation/0001_engine',
    sql: `
      CREATE TABLE automation_queues (
        id       TEXT PRIMARY KEY,
        name     TEXT NOT NULL,
        blocking INTEGER NOT NULL DEFAULT 0,
        paused   INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO automation_queues (id, name, blocking, paused) VALUES ('default', 'Default', 0, 0);

      -- Definizione completa dell'azione (sub-action incluse) come JSON validato dall'API.
      CREATE TABLE automation_actions (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        enabled    INTEGER NOT NULL DEFAULT 1,
        def        TEXT NOT NULL CHECK (json_valid(def)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE automation_triggers (
        id        TEXT PRIMARY KEY,
        action_id TEXT NOT NULL REFERENCES automation_actions(id) ON DELETE CASCADE,
        type      TEXT NOT NULL,
        enabled   INTEGER NOT NULL DEFAULT 1,
        criteria  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(criteria))
      );
      CREATE INDEX automation_triggers_type ON automation_triggers(type);

      CREATE TABLE automation_commands (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE automation_timers (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE automation_schedules (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );

      -- Esecuzioni: coda persistente e cronologia. Le esecuzioni "queued" sopravvivono ai riavvii.
      CREATE TABLE automation_runs (
        id          TEXT PRIMARY KEY,
        action_id   TEXT NOT NULL,
        action_name TEXT NOT NULL,
        queue_id    TEXT NOT NULL,
        status      TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled','interrupted')),
        attempt     INTEGER NOT NULL DEFAULT 1,
        source      TEXT NOT NULL,
        args        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(args)),
        log         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(log)),
        error       TEXT,
        steps       INTEGER NOT NULL DEFAULT 0,
        queued_at   INTEGER NOT NULL,
        not_before  INTEGER NOT NULL DEFAULT 0,
        started_at  INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX automation_runs_queue ON automation_runs(queue_id, status, not_before, id);
      CREATE INDEX automation_runs_finished ON automation_runs(finished_at);
      -- Un evento riconsegnato dall'Event Bus (at-least-once) non crea una seconda esecuzione.
      CREATE UNIQUE INDEX automation_runs_event_source ON automation_runs(source) WHERE source LIKE 'event:%';

      CREATE TABLE automation_globals (
        name       TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE automation_user_vars (
        user       TEXT NOT NULL,
        name       TEXT NOT NULL,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user, name)
      );
      CREATE TABLE automation_counters (
        name       TEXT PRIMARY KEY,
        value      REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE automation_quotes (
        number     INTEGER PRIMARY KEY AUTOINCREMENT,
        text       TEXT NOT NULL,
        author     TEXT NOT NULL,
        added_by   TEXT,
        platform   TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE automation_groups (
        name TEXT PRIMARY KEY COLLATE NOCASE
      );
      CREATE TABLE automation_group_members (
        group_name TEXT NOT NULL REFERENCES automation_groups(name) ON DELETE CASCADE,
        user       TEXT NOT NULL COLLATE NOCASE,
        added_at   INTEGER NOT NULL,
        PRIMARY KEY (group_name, user)
      );
      -- Punti interni (non i punti canale di Twitch): per utente "piattaforma:login".
      CREATE TABLE automation_points (
        user         TEXT PRIMARY KEY COLLATE NOCASE,
        display_name TEXT NOT NULL,
        points       INTEGER NOT NULL DEFAULT 0,
        updated_at   INTEGER NOT NULL
      );
      -- Utenti visti in chat (per "punti agli attivi", primo messaggio, ruoli).
      CREATE TABLE automation_chatters (
        user         TEXT PRIMARY KEY COLLATE NOCASE,
        display_name TEXT NOT NULL,
        platform     TEXT NOT NULL,
        last_seen    INTEGER NOT NULL,
        messages     INTEGER NOT NULL DEFAULT 0
      );
      -- Stato dei comandi: cooldown e contatori per live.
      CREATE TABLE automation_command_usage (
        command_id TEXT NOT NULL,
        user       TEXT NOT NULL,
        last_at    INTEGER NOT NULL,
        count      INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (command_id, user)
      );
    `,
  },
  {
    // M2: priorità nelle code e traccia dei passi eseguiti (debugger).
    id: 'automation/0003_priority_trace',
    sql: `
      ALTER TABLE automation_runs ADD COLUMN priority INTEGER NOT NULL DEFAULT 50;
      ALTER TABLE automation_runs ADD COLUMN trace TEXT;
      DROP INDEX automation_runs_queue;
      CREATE INDEX automation_runs_queue ON automation_runs(queue_id, status, priority DESC, not_before, id);
    `,
  },
  {
    // M2: versioni delle azioni (con restore anche dopo l'eliminazione), bozze dell'editor, template utente.
    id: 'automation/0004_versions_drafts_templates',
    sql: `
      CREATE TABLE automation_action_versions (
        action_id  TEXT NOT NULL,
        n          INTEGER NOT NULL,
        name       TEXT NOT NULL,
        def        TEXT NOT NULL CHECK (json_valid(def)),
        triggers   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(triggers)),
        reason     TEXT NOT NULL,
        author     TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (action_id, n)
      );
      CREATE INDEX automation_action_versions_created ON automation_action_versions(created_at);
      -- Bozza dell'editor: non tocca l'azione attiva finché non viene salvata.
      CREATE TABLE automation_action_drafts (
        key        TEXT PRIMARY KEY,
        def        TEXT NOT NULL CHECK (json_valid(def)),
        author     TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE automation_templates (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category    TEXT NOT NULL DEFAULT '',
        bundle      TEXT NOT NULL CHECK (json_valid(bundle)),
        author      TEXT,
        created_at  INTEGER NOT NULL
      );
    `,
  },
  ...LEDGER_MIGRATIONS,
];

/** Versioni conservate per azione; quelle delle azioni eliminate restano 30 giorni. */
export const MAX_VERSIONS = 50;
export const DELETED_VERSIONS_MS = 30 * 86_400_000;

export interface ActionVersionRow {
  actionId: string;
  n: number;
  name: string;
  reason: string;
  author: string | null;
  createdAt: number;
}

const now = () => Date.now();
export const clampPriority = (p: unknown): number => (typeof p === 'number' && Number.isFinite(p) ? Math.min(Math.max(Math.round(p), 0), 100) : DEFAULT_ACTION_PRIORITY);
const iso = () => new Date().toISOString();

/**
 * Argomento riservato con la modalità di una sessione del debugger (`simulated` o `real`): lo scrive solo il motore, alla creazione
 * della riga e di nuovo alla conclusione. Vale solo con `source` `debug:`: ogni altra esecuzione avviata ha effetti reali.
 */
export const EXECUTION_MODE_ARG = '__executionMode';
/**
 * Argomento riservato: l'utente ha chiesto di annullare questa esecuzione mentre era in corso (P14). Lo scrive solo il motore e non dice
 * che sia finita: la riga resta `running` finché c'è lavoro locale. Dopo un riavvio impedisce il nuovo tentativo.
 */
export const CANCEL_ARG = '__cancelRequested';
/**
 * Argomento riservato: l'esecuzione era in coda in un backup ripristinato, o deriva da una di quelle (D-93, F4). Forma:
 * `{ v: 1, ids: [restoreId, …], incomplete?: true }`, id distinti dal più vecchio al più recente. Lo scrive solo il server e nessuna
 * copia lo toglie. Non è una sospensione (`restore_holds`): l'esecuzione può partire, ma il motore ferma i nodi vietati.
 */
export const RESTORED_ARG = '__restored';
export const MAX_RESTORE_IDS = 16;
/** Un valore che non si sa leggere si conserva identico fino a questa lunghezza (JSON). */
export const MAX_RESTORED_CHARS = 2048;
/**
 * Contrassegno letto da una riga: se c'è, l'esecuzione è soggetta a restrizioni qualunque sia `state`. `ids` è completo solo con
 * `valid`; `stored` è il valore da scrivere nelle righe che ne derivano.
 */
export interface RestoreMark {
  readonly state: 'valid' | 'incomplete' | 'malformed' | 'unknown';
  readonly ids: readonly string[];
  readonly stored: unknown;
}
const RESTORE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** `null` solo se l'argomento manca: ciò che non si sa leggere resta una restrizione, e ciò che non ci sta resta dichiarato incompleto. */
export function readRestoreMark(args: Record<string, unknown>): RestoreMark | null {
  if (!Object.hasOwn(args, RESTORED_ARG)) return null;
  const raw = args[RESTORED_ARG];
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const known = o.v === 1 && Object.keys(o).every((k) => k === 'v' || k === 'ids' || k === 'incomplete') && (o.incomplete === undefined || o.incomplete === true);
  if (known && Array.isArray(o.ids) && o.ids.every((x): x is string => typeof x === 'string' && RESTORE_ID.test(x)) && (o.ids.length > 0 || o.incomplete)) {
    const all = [...new Set(o.ids)];
    const over = all.length > MAX_RESTORE_IDS;
    const ids = over ? [all[0]!, ...all.slice(1 - MAX_RESTORE_IDS)] : all;
    const incomplete = over || o.incomplete === true;
    return { state: incomplete ? 'incomplete' : 'valid', ids, stored: { v: 1, ids, ...(incomplete ? { incomplete } : {}) } };
  }
  if ((JSON.stringify(raw) ?? '').length > MAX_RESTORED_CHARS) return { state: 'incomplete', ids: [], stored: { v: 1, ids: [], incomplete: true } };
  return { state: o.v !== undefined && o.v !== 1 ? 'unknown' : 'malformed', ids: [], stored: raw };
}
/**
 * Due restrizioni sullo stesso lavoro (E4-29): valgono entrambe. Gli id si uniscono (prima quelli di `a`) con il limite di sempre: il
 * primo e gli ultimi 15, dichiarando ciò che manca. Se una delle due è incompleta o illeggibile, lo è anche l'unione.
 */
export function mergeRestoreMarks(a: RestoreMark | null, b: RestoreMark | null): RestoreMark | null {
  if (!a || !b) return a ?? b;
  if (JSON.stringify(a.stored) === JSON.stringify(b.stored)) return a;
  const incomplete = a.state !== 'valid' || b.state !== 'valid';
  return readRestoreMark({ [RESTORED_ARG]: { v: 1, ids: [...a.ids, ...b.ids], ...(incomplete ? { incomplete } : {}) } });
}
/**
 * Aggiunge il ripristino `restoreId` a una restrizione, o ne crea una. Un contrassegno che non si sa leggere resta com'è: limita già, e
 * riscriverlo perderebbe ciò che un'altra versione vi ha scritto.
 */
export function addRestore(mark: RestoreMark | null, restoreId: string): RestoreMark {
  if (mark && (mark.state === 'unknown' || mark.state === 'malformed')) return mark;
  return mergeRestoreMarks(mark, readRestoreMark({ [RESTORED_ARG]: { v: 1, ids: [restoreId] } }))!;
}
/**
 * Argomento riservato di una sessione del debugger (E4-12): l'esecuzione che ripete. Lo scrive solo il server alla creazione e non dipende
 * dall'audit, che scade. Se manca non prova nulla: la riga può essere precedente. In ogni altra esecuzione non significa nulla.
 */
export const REPLAY_ARG = '__replayOf';
/** Audit dell'avvio di una sessione del debugger (dalla 0.3.0): il target è l'id dell'esecuzione. */
const DEBUG_AUDIT: Record<string, 'simulated' | 'real'> = { 'automation.debug_started': 'simulated', 'automation.debug_started_real_effects': 'real' };
/**
 * Intervallo di date in cui cercare l'audit di una sessione, scritto nella stessa richiesta che la crea. Serve solo a usare l'indice
 * su `at` senza scorrere l'intero registro: la prova è l'uguaglianza esatta dell'id, mai la vicinanza nel tempo.
 */
const AUDIT_WINDOW_MS = 10 * 60_000;
/** Data contenuta in un ULID, per un'esecuzione già eliminata dalla cronologia. */
function ulidTime(id: string): number {
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id)) return NaN;
  let t = 0;
  for (const c of id.slice(0, 10)) t = t * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(c);
  return t;
}

/** Argomenti di un'esecuzione per le API: decisioni casuali, identità, evento di avvio, modalità, richiesta di annullamento e contrassegno di ripristino restano interni. */
function publicArgs(a: Record<string, unknown>): Record<string, unknown> {
  if (!('__decisions' in a) && !('__actor' in a) && !('__eventRef' in a) && !(EXECUTION_MODE_ARG in a) && !(CANCEL_ARG in a) && !(RESTORED_ARG in a) && !(REPLAY_ARG in a)) return a;
  const out = { ...a };
  delete out.__decisions;
  delete out.__actor;
  delete out.__eventRef;
  delete out[EXECUTION_MODE_ARG];
  delete out[CANCEL_ARG];
  delete out[RESTORED_ARG];
  delete out[REPLAY_ARG];
  return out;
}

type RunRow = { id: string; action_id: string; action_name: string; queue_id: string; status: RunStatus; attempt: number; source: string; queued_at: number; started_at: number | null; finished_at: number | null; error: string | null; steps: number; args: string; log: string; priority: number; trace: string | null };
const RUN_COLS = 'id, action_id, action_name, queue_id, status, attempt, source, queued_at, started_at, finished_at, error, steps, args, log, priority';

/**
 * Traccia in forma compatta nel database: una tupla per passo invece di un oggetto con le chiavi
 * ripetute (circa metà dei byte: meno scritture per esecuzione). L'API restituisce sempre TraceEntry.
 */
type TraceTuple = [string, string, number, number, TraceEntry['outcome'], number, (string | null)?, number?];
function encodeTrace(trace: TraceEntry[]): string {
  return JSON.stringify(
    trace.map((t): TraceTuple => {
      if (t.n !== undefined) return [t.nodeId, t.type, t.at, t.ms, t.outcome, t.depth, t.error ?? null, t.n];
      return t.error ? [t.nodeId, t.type, t.at, t.ms, t.outcome, t.depth, t.error] : [t.nodeId, t.type, t.at, t.ms, t.outcome, t.depth];
    }),
  );
}
function decodeTrace(raw: string): TraceEntry[] {
  return (JSON.parse(raw) as (TraceTuple | TraceEntry)[]).map((t) => {
    if (!Array.isArray(t)) return t;
    const e: TraceEntry = { nodeId: t[0], type: t[1], at: t[2], ms: t[3], outcome: t[4], depth: t[5] };
    if (typeof t[6] === 'string') e.error = t[6];
    if (typeof t[7] === 'number') e.n = t[7];
    return e;
  });
}

/** Tetti di `conflictView`: oltre uno di questi non si legge altro e non si restituisce un risultato parziale. */
export interface ConflictViewLimits {
  actions: number;
  triggers: number;
  /** Byte complessivi delle definizioni e dei criteri, contati prima di interpretarli. */
  definitionBytes: number;
  /** Code diverse presenti nella cronologia. */
  queues: number;
  /** Righe in coda o in corso da scorrere. */
  scannedRuns: number;
  /** Righe pertinenti da restituire. */
  runs: number;
}
export interface LiveRun {
  id: string;
  actionId: string;
  status: 'queued' | 'running';
  source: string;
  /**
   * Vero solo se è provato che nessuna di queste azioni è stata scritta o eliminata da quando l'esecuzione è partita (E10): allora le
   * definizioni in uso sono quelle salvate. Senza una prova, e per un'esecuzione in coda, è falso.
   */
  stable: (actionIds: Iterable<string>) => boolean;
  /** Solo le chiavi richieste e presenti nella riga; quelle riservate sono scritte dal motore. */
  args: Record<string, unknown>;
  /** Modalità ricavata dalle prove del server; `real` per tutto ciò che non è una sessione del debugger. */
  mode: ExecutionMode;
}
export type ConflictView = { ok: true; actions: ActionDef[]; triggers: TriggerDef[]; runs: LiveRun[] } | { ok: false; limit: 'definitions' | 'live_runs' };

/** Esecuzioni in corso annotate: il doppio di quelle che un'analisi ammette. */
export const MAX_RUN_MARKS = 1_000;
/** Azioni diverse modificate mentre qualcosa è in corso. */
export const MAX_CHANGED_ACTIONS = 5_000;

/**
 * Ordine delle modifiche alle definizioni rispetto agli avvii (E10), per il solo controllo D-86: non autorizza nulla. Vive in memoria e
 * non usa orologi. Il motore legge ogni definizione, anche di macro e azioni figlie, dopo `markRunning`: se da allora un'azione non è
 * stata scritta, quella letta è quella salvata. Vale se tutte le scritture passano da questa istanza dell'archivio.
 *
 * Chi non è annotato non è provato. Le annotazioni finiscono con le esecuzioni; superato un tetto si perdono prove, mai modifiche.
 */
class DefinitionOrder {
  /** `bigint`: cresce sempre, senza un massimo oltre il quale due valori coincidano. */
  private revision = 0n;
  /** Esecuzione in corso → revisione al suo avvio. */
  private readonly started = new Map<string, bigint>();
  /** Azione → revisione dell'ultima modifica. Serve solo finché c'è un avvio precedente: nessuna memoria delle azioni eliminate. */
  private readonly changed = new Map<string, bigint>();

  /** Da chiamare prima di scrivere: una scrittura fallita o annullata toglie una prova, non la crea. */
  touch(actionId: string): void {
    this.revision++;
    if (!this.started.size) return;
    if (!this.changed.has(actionId) && this.changed.size >= MAX_CHANGED_ACTIONS) return this.reset();
    this.changed.set(actionId, this.revision);
  }
  /** Un secondo avvio della stessa riga non rinnova la prova. */
  start(runId: string): void {
    if (this.started.size < MAX_RUN_MARKS && !this.started.has(runId)) this.started.set(runId, this.revision);
  }
  end(runId: string): void {
    this.started.delete(runId);
    if (!this.started.size) this.changed.clear();
  }
  reset(): void {
    this.started.clear();
    this.changed.clear();
  }
  stable(runId: string, actionIds: Iterable<string>): boolean {
    const at = this.started.get(runId);
    if (at === undefined) return false;
    for (const id of actionIds) if ((this.changed.get(id) ?? 0n) > at) return false;
    return true;
  }
}

/** Azioni salvate prima della M2 (0.2.0): la priorità mancante vale quella predefinita anche nell'API. */
function withDefaults(a: ActionDef): ActionDef {
  return a.priority === undefined ? { ...a, priority: DEFAULT_ACTION_PRIORITY } : a;
}

/** `PRAGMA synchronous`: 0 OFF, 1 NORMAL, 2 FULL, 3 EXTRA. */
const SYNC_FULL = 2;
const CANCEL_WARNINGS = {
  SYNC_FULL: 'non registrato: impossibile impostare synchronous = FULL',
  WRITE: 'non registrato: scrittura non riuscita',
  RESTORE_AFTER_WRITE: 'scrittura completata, ma il livello di synchronous non è stato ripristinato: resta FULL',
  RESTORE_AFTER_FAILURE: 'dopo l’errore precedente, nemmeno il livello di synchronous è stato ripristinato',
};
/** Avviso nei log del processo: solo id dell'esecuzione, fase ed errore di SQLite, mai gli argomenti. Non cambia l'esito dell'annullamento. */
function warnCancel(id: string, step: keyof typeof CANCEL_WARNINGS, e: unknown): void {
  try {
    process.emitWarning(`Annullamento di ${id}: ${CANCEL_WARNINGS[step]} (${e instanceof Error ? e.message : String(e)})`, { type: 'StreamForgeWarning', code: `SF_CANCEL_${step}` });
  } catch {
    /* la diagnostica non decide nulla */
  }
}

export class AutomationStore {
  private readonly db: Database;
  /** Registro dei punti (M4): ogni variazione passa da qui. */
  readonly ledger: PointsLedger;
  private readonly order = new DefinitionOrder();
  /** Livello di `synchronous` che una scrittura durevole non è riuscita a ripristinare: il FULL attuale è un residuo, non una scelta. */
  private syncToRestore: number | null = null;
  constructor(db: Database, now: () => number = Date.now) {
    this.db = db;
    this.ledger = new PointsLedger(db, now);
  }

  // --- Code ---------------------------------------------------------------
  queues(): QueueDef[] {
    return this.db.all<{ id: string; name: string; blocking: number; paused: number }>('SELECT * FROM automation_queues ORDER BY id = ? DESC, name', [DEFAULT_QUEUE_ID]).map((r) => ({ id: r.id, name: r.name, blocking: r.blocking === 1, paused: r.paused === 1 }));
  }
  queue(id: string): QueueDef | null {
    return this.queues().find((q) => q.id === id) ?? null;
  }
  saveQueue(q: QueueDef): void {
    this.db.run('INSERT INTO automation_queues (id, name, blocking, paused) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, blocking = excluded.blocking, paused = excluded.paused', [q.id, q.name, q.blocking ? 1 : 0, q.paused ? 1 : 0]);
  }
  deleteQueue(id: string): boolean {
    if (id === DEFAULT_QUEUE_ID) return false;
    return this.db.transaction(() => {
      // Le azioni della coda eliminata passano alla coda predefinita.
      for (const a of this.actions().filter((x) => x.queueId === id)) this.saveAction({ ...a, queueId: DEFAULT_QUEUE_ID });
      this.db.run("UPDATE automation_runs SET queue_id = ? WHERE queue_id = ? AND status = 'queued'", [DEFAULT_QUEUE_ID, id]);
      return this.db.run('DELETE FROM automation_queues WHERE id = ?', [id]).changes > 0;
    });
  }

  // --- Azioni e trigger -----------------------------------------------------
  actions(): ActionDef[] {
    return this.db.all<{ def: string; enabled: number; created_at: string; updated_at: string }>('SELECT def, enabled, created_at, updated_at FROM automation_actions ORDER BY name').map((r) => ({ ...withDefaults(JSON.parse(r.def) as ActionDef), enabled: r.enabled === 1, createdAt: r.created_at, updatedAt: r.updated_at }));
  }
  action(id: string): ActionDef | null {
    const r = this.db.get<{ def: string; enabled: number; created_at: string; updated_at: string }>('SELECT def, enabled, created_at, updated_at FROM automation_actions WHERE id = ?', [id]);
    return r ? { ...withDefaults(JSON.parse(r.def) as ActionDef), enabled: r.enabled === 1, createdAt: r.created_at, updatedAt: r.updated_at } : null;
  }
  actionByName(name: string): ActionDef | null {
    const r = this.db.get<{ id: string }>('SELECT id FROM automation_actions WHERE name = ? COLLATE NOCASE', [name]);
    return r ? this.action(r.id) : null;
  }
  saveAction(a: ActionDef): void {
    this.order.touch(a.id);
    const { createdAt: _c, updatedAt: _u, ...def } = a;
    this.db.run(
      `INSERT INTO automation_actions (id, name, enabled, def, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, def = excluded.def, updated_at = excluded.updated_at`,
      [a.id, a.name, a.enabled ? 1 : 0, JSON.stringify(def), iso(), iso()],
    );
  }
  setActionEnabled(id: string, enabled: boolean): boolean {
    const a = this.action(id);
    if (!a) return false;
    this.saveAction({ ...a, enabled });
    return true;
  }
  deleteAction(id: string): boolean {
    this.order.touch(id);
    return this.db.run('DELETE FROM automation_actions WHERE id = ?', [id]).changes > 0;
  }

  triggers(actionId?: string): TriggerDef[] {
    const rows = actionId
      ? this.db.all<{ id: string; action_id: string; type: string; enabled: number; criteria: string }>('SELECT * FROM automation_triggers WHERE action_id = ?', [actionId])
      : this.db.all<{ id: string; action_id: string; type: string; enabled: number; criteria: string }>('SELECT * FROM automation_triggers');
    return rows.map((r) => ({ id: r.id, actionId: r.action_id, type: r.type, enabled: r.enabled === 1, criteria: JSON.parse(r.criteria) as Record<string, unknown> }));
  }
  triggersOfTypes(types: string[]): TriggerDef[] {
    if (!types.length) return [];
    return this.db
      .all<{ id: string; action_id: string; type: string; enabled: number; criteria: string }>(`SELECT * FROM automation_triggers WHERE enabled = 1 AND type IN (${types.map(() => '?').join(',')})`, types)
      .map((r) => ({ id: r.id, actionId: r.action_id, type: r.type, enabled: true, criteria: JSON.parse(r.criteria) as Record<string, unknown> }));
  }
  saveTrigger(t: TriggerDef): void {
    this.db.run(
      'INSERT INTO automation_triggers (id, action_id, type, enabled, criteria) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET action_id = excluded.action_id, type = excluded.type, enabled = excluded.enabled, criteria = excluded.criteria',
      [t.id, t.actionId, t.type, t.enabled ? 1 : 0, JSON.stringify(t.criteria)],
    );
  }
  replaceTriggers(actionId: string, list: TriggerDef[]): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM automation_triggers WHERE action_id = ?', [actionId]);
      for (const t of list) this.saveTrigger({ ...t, actionId });
    });
  }
  setTriggerEnabled(id: string, enabled: boolean): boolean {
    return this.db.run('UPDATE automation_triggers SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]).changes > 0;
  }

  // --- Comandi, timer, pianificazioni ---------------------------------------
  private defs<T>(table: string): T[] {
    return this.db.all<{ def: string }>(`SELECT def FROM ${table}`).map((r) => JSON.parse(r.def) as T);
  }
  private saveDef(table: string, id: string, def: unknown): void {
    this.db.run(`INSERT INTO ${table} (id, def) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def`, [id, JSON.stringify(def)]);
  }
  commands(): CommandDef[] {
    return this.defs<CommandDef>('automation_commands').sort((a, b) => a.name.localeCompare(b.name));
  }
  command(id: string): CommandDef | null {
    return this.commands().find((c) => c.id === id) ?? null;
  }
  saveCommand(c: CommandDef): void {
    this.saveDef('automation_commands', c.id, c);
  }
  deleteCommand(id: string): boolean {
    return this.db.run('DELETE FROM automation_commands WHERE id = ?', [id]).changes > 0;
  }
  timers(): TimerDef[] {
    return this.restrictedTimers().map((t) => t.def);
  }
  /** Come `timers`, con la restrizione del ciclo di attivazione in corso: solo per chi fa scattare i timer. */
  restrictedTimers(): { def: TimerDef; restored: RestoreMark | null }[] {
    return this.defs<TimerDef & Record<string, unknown>>('automation_timers')
      .map((raw) => {
        const { [RESTORED_ARG]: _internal, ...def } = raw;
        return { def: def as TimerDef, restored: raw.enabled ? readRestoreMark(raw) : null };
      })
      .sort((a, b) => a.def.name.localeCompare(b.def.name));
  }
  /**
   * Il contrassegno appartiene al ciclo di attivazione: nasce quando un timer spento si accende (`by`: la restrizione di chi lo accende),
   * resta finché è acceso, finisce quando si spegne, sempre nella stessa scrittura. Quello dentro `t` non conta mai.
   */
  saveTimer(t: TimerDef, by: RestoreMark | null = null): void {
    const { [RESTORED_ARG]: _ignored, ...def } = t as TimerDef & Record<string, unknown>;
    const row = this.db.get<{ def: string }>('SELECT def FROM automation_timers WHERE id = ?', [t.id]);
    const old = row ? (JSON.parse(row.def) as Record<string, unknown>) : null;
    const mark = !t.enabled ? null : old?.enabled ? readRestoreMark(old) : by;
    this.saveDef('automation_timers', t.id, mark ? { ...def, [RESTORED_ARG]: mark.stored } : def);
  }
  /**
   * Dopo un ripristino (D-93): un timer che scatta una volta sola e nel backup è acceso può essere già scattato, e scatterebbe di nuovo.
   * Resta acceso, ma il ciclo in corso prende la restrizione `restoreId`: ciò che avvia non può eseguire i nodi vietati. Un timer periodico no:
   * i suoi scatti successivi sono lavoro nuovo. Solo per la finalizzazione.
   */
  restrictSingleTimers(restoreId: string): number {
    const once = this.defs<TimerDef & Record<string, unknown>>('automation_timers').filter((t) => t.enabled && !t.repeat);
    for (const t of once) this.saveDef('automation_timers', t.id, { ...t, [RESTORED_ARG]: addRestore(readRestoreMark(t), restoreId).stored });
    return once.length;
  }
  deleteTimer(id: string): boolean {
    return this.db.run('DELETE FROM automation_timers WHERE id = ?', [id]).changes > 0;
  }
  schedules(): ScheduleDef[] {
    return this.defs<ScheduleDef>('automation_schedules').sort((a, b) => a.name.localeCompare(b.name));
  }
  saveSchedule(s: ScheduleDef): void {
    this.saveDef('automation_schedules', s.id, s);
  }
  deleteSchedule(id: string): boolean {
    return this.db.run('DELETE FROM automation_schedules WHERE id = ?', [id]).changes > 0;
  }

  // --- Esecuzioni -----------------------------------------------------------
  /** Ritorna null se un'esecuzione con la stessa origine "event:..." esiste già. */
  createRun(r: { actionId: string; actionName: string; queueId: string; source: string; args: Record<string, unknown>; attempt?: number; notBefore?: number; status?: RunStatus; priority?: number }): string | null {
    const id = ulid();
    const res = this.db.run('INSERT OR IGNORE INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at, not_before, priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      id,
      r.actionId,
      r.actionName,
      r.queueId,
      r.status ?? 'queued',
      r.attempt ?? 1,
      r.source.slice(0, 200),
      JSON.stringify(r.args),
      now(),
      r.notBefore ?? 0,
      clampPriority(r.priority),
    ]);
    return res.changes ? id : null;
  }
  /** Prossima esecuzione pronta per una coda. */
  nextQueued(queueId: string, at: number): { id: string; action_id: string; args: string; attempt: number; source: string } | undefined {
    return this.db.get("SELECT id, action_id, args, attempt, source FROM automation_runs WHERE queue_id = ? AND status = 'queued' AND not_before <= ? ORDER BY priority DESC, not_before, id LIMIT 1", [queueId, at]);
  }
  queuedAlwaysRun(queueId: string, at: number, alwaysRunIds: string[]): { id: string; action_id: string; args: string; attempt: number; source: string } | undefined {
    if (!alwaysRunIds.length) return undefined;
    return this.db.get(`SELECT id, action_id, args, attempt, source FROM automation_runs WHERE queue_id = ? AND status = 'queued' AND not_before <= ? AND action_id IN (${alwaysRunIds.map(() => '?').join(',')}) ORDER BY priority DESC, not_before, id LIMIT 1`, [queueId, at, ...alwaysRunIds]);
  }
  /** Prima scadenza dopo `after` (retry, not_before). Le esecuzioni già pronte allora non contano: partono con il pump. */
  nextDue(after = now()): number | null {
    return this.db.get<{ t: number | null }>("SELECT MIN(not_before) AS t FROM automation_runs WHERE status = 'queued' AND not_before > ?", [after])?.t ?? null;
  }
  markRunning(id: string): void {
    const { changes } = this.db.run("UPDATE automation_runs SET status = 'running', started_at = ? WHERE id = ?", [now(), id]);
    // In una transazione le definizioni possono ancora tornare indietro dopo che il motore le ha lette: nessuna prova.
    if (changes && this.db.health.depth === 0) this.order.start(id);
  }
  finishRun(id: string, status: RunStatus, info: { error?: string | null; steps: number; log: string[]; args?: Record<string, unknown>; trace?: TraceEntry[] }): void {
    this.order.end(id);
    this.db.run('UPDATE automation_runs SET status = ?, finished_at = ?, error = ?, steps = ?, log = ?, args = COALESCE(?, args), trace = COALESCE(?, trace) WHERE id = ?', [
      status,
      now(),
      info.error?.slice(0, 1000) ?? null,
      info.steps,
      JSON.stringify(info.log.slice(-200)),
      info.args ? JSON.stringify(info.args) : null,
      info.trace ? encodeTrace(info.trace) : null,
      id,
    ]);
  }
  /**
   * Scrive l'intero registro delle decisioni casuali nella riga di un'esecuzione in corso, senza
   * toccare gli altri argomenti (`json_set` su `$.__decisions`, una sola istruzione atomica).
   * true solo se la riga esiste ed è ancora "running": altrimenti nulla è stato scritto.
   */
  saveDecisions(id: string, json: string): boolean {
    return this.db.run("UPDATE automation_runs SET args = json_set(args, '$.__decisions', json(?)) WHERE id = ? AND status = 'running'", [json, id]).changes === 1;
  }
  /**
   * Registra la richiesta di annullamento nella riga di un'esecuzione in corso, senza toccare altro (`json_set`, come le decisioni).
   * Al ritorno la richiesta è su disco. `false` se la riga non è più "running"; se la scrittura non riesce lancia, e nulla è registrato.
   */
  requestCancel(id: string): boolean {
    return this.durably(id, () => this.db.run(`UPDATE automation_runs SET args = json_set(args, '$.${CANCEL_ARG}', json('true')) WHERE id = ? AND status = 'running'`, [id]).changes === 1);
  }
  /** Annulla un'esecuzione ancora in coda, con la stessa garanzia. */
  cancelQueued(id: string): void {
    this.durably(id, () => this.finishRun(id, 'cancelled', { steps: 0, log: [] }));
  }
  /**
   * Scrittura che può essere confermata a chi l'ha chiesta. In una transazione un rollback la toglierebbe: rifiutata. Con il normale
   * `synchronous = NORMAL` una mancanza di corrente può perdere le ultime scritture confermate: qui si attende il disco.
   *
   * L'esito è solo quello della scrittura (P15). Se poi non si riesce a ripristinare il livello di prima, la connessione resta a FULL,
   * più lenta ma non meno sicura, e ci riprova la scrittura durevole successiva. Un livello già pari o superiore a FULL non si tocca.
   */
  private durably<T>(id: string, write: () => T): T {
    if (this.db.health.depth > 0) throw new Error('Annullamento non registrabile dentro una transazione');
    let restore: number | null = null;
    let step: 'SYNC_FULL' | 'WRITE' = 'SYNC_FULL';
    let out: T;
    try {
      const level = this.db.get<{ synchronous: number }>('PRAGMA synchronous')!.synchronous;
      restore = level < SYNC_FULL ? level : level === SYNC_FULL ? this.syncToRestore : null;
      this.syncToRestore = restore;
      if (level < SYNC_FULL) this.db.exec('PRAGMA synchronous = FULL');
      step = 'WRITE';
      out = write();
    } catch (e) {
      warnCancel(id, step, e);
      this.restoreSync(id, restore, false);
      throw e;
    }
    this.restoreSync(id, restore, true);
    return out;
  }
  /** Non lancia mai: la scrittura è già riuscita, o ha già il proprio errore. */
  private restoreSync(id: string, level: number | null, written: boolean): void {
    if (level === null) return;
    try {
      this.db.exec(`PRAGMA synchronous = ${level}`);
      this.syncToRestore = null;
    } catch (e) {
      warnCancel(id, written ? 'RESTORE_AFTER_WRITE' : 'RESTORE_AFTER_FAILURE', e);
    }
  }
  pendingCount(queueId: string): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE queue_id = ? AND status = 'queued'", [queueId])?.n ?? 0;
  }
  clearQueue(queueId: string): number {
    return this.db.run("UPDATE automation_runs SET status = 'cancelled', finished_at = ? WHERE queue_id = ? AND status = 'queued'", [now(), queueId]).changes;
  }
  /** Dopo un riavvio: le esecuzioni rimaste "running" vengono segnate come interrotte. */
  recoverInterrupted(): { id: string; action_id: string; args: string; attempt: number; source: string; queue_id: string }[] {
    this.order.reset();
    const rows = this.db.all<{ id: string; action_id: string; args: string; attempt: number; source: string; queue_id: string }>("SELECT id, action_id, args, attempt, source, queue_id FROM automation_runs WHERE status = 'running'");
    this.db.run("UPDATE automation_runs SET status = 'interrupted', finished_at = ?, error = 'Interrotta dal riavvio del server' WHERE status = 'running'", [now()]);
    return rows;
  }
  runs(opts: { limit?: number; actionId?: string; status?: string } = {}): ActionRunDto[] {
    const where: string[] = [];
    const p: (string | number)[] = [];
    if (opts.actionId) {
      where.push('action_id = ?');
      p.push(opts.actionId);
    }
    if (opts.status) {
      where.push('status = ?');
      p.push(opts.status);
    }
    p.push(Math.min(Math.max(opts.limit ?? 100, 1), 500));
    return this.db
      .all<RunRow>(
        `SELECT ${RUN_COLS}, NULL AS trace FROM automation_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
        p,
      )
      // L'elenco non porta la traccia (fino a 500 passi per esecuzione): si legge con run(id).
      .map((r) => ({ ...this.runDto(r), trace: undefined }));
  }
  /** `withTrace: false`: senza leggere né decodificare la traccia (notifiche live dopo ogni esecuzione). */
  run(id: string, withTrace = true): ActionRunDto | null {
    const r = this.db.get<RunRow>(`SELECT ${RUN_COLS}, ${withTrace ? 'trace' : 'NULL AS trace'} FROM automation_runs WHERE id = ?`, [id]);
    if (!r) return null;
    const dto = this.runDto(r);
    return withTrace ? dto : { ...dto, trace: undefined };
  }
  /**
   * Definizioni ed esecuzioni vive (in coda, anche ritardate o in una coda in pausa, e in corso) per l'analisi dei conflitti. Sola
   * lettura, sincrona. `relevant` riceve le definizioni e le azioni con esecuzioni in coda, e sceglie quali di queste contano; le
   * esecuzioni in corso si restituiscono tutte. Le righe si cercano per coda e stato con l'indice delle code, mai nell'intera
   * cronologia; le code si leggono dalle esecuzioni, perché una in corso può appartenere a una coda già eliminata.
   */
  conflictView(max: ConflictViewLimits, argKeys: readonly string[], relevant: (defs: { actions: ActionDef[]; triggers: TriggerDef[] }, queuedActions: string[]) => string[]): ConflictView {
    const size = (table: string, column: string, limit: number) => this.db.get<{ n: number; bytes: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(b), 0) AS bytes FROM (SELECT octet_length(${column}) AS b FROM ${table} LIMIT ?)`, [limit + 1])!;
    const a = size('automation_actions', 'def', max.actions);
    const t = size('automation_triggers', 'criteria', max.triggers);
    if (a.n > max.actions || t.n > max.triggers || a.bytes + t.bytes > max.definitionBytes) return { ok: false, limit: 'definitions' };

    const queues = this.db.all<{ id: string }>(
      `WITH RECURSIVE q(id) AS (SELECT MIN(queue_id) FROM automation_runs UNION ALL SELECT (SELECT MIN(queue_id) FROM automation_runs WHERE queue_id > q.id) FROM q WHERE q.id IS NOT NULL LIMIT ?)
       SELECT id FROM q WHERE id IS NOT NULL`,
      [max.queues + 2],
    );
    if (queues.length > max.queues) return { ok: false, limit: 'live_runs' };
    const live = JSON.stringify(queues.map((q) => q.id));
    const from = 'FROM json_each(?) AS q CROSS JOIN automation_runs AS r ON r.queue_id = q.value';
    const scanned = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 ${from} AND r.status IN ('queued', 'running') LIMIT ?)`, [live, max.scannedRuns + 1])!.n;
    if (scanned > max.scannedRuns) return { ok: false, limit: 'live_runs' };

    const defs = { actions: this.actions(), triggers: this.triggers() };
    const waiting = this.db.all<{ id: string }>(`SELECT DISTINCT r.action_id AS id ${from} AND r.status = 'queued'`, [live]).map((r) => r.id);
    const keys = argKeys.map((k, i) => `r.args -> '$.${k}' AS k${i}`).join(', ');
    const rows = this.db.all<Record<string, string | null> & { id: string; action_id: string; status: 'queued' | 'running'; source: string; queued_at: number }>(
      `SELECT r.id, r.action_id, r.status, r.source, r.queued_at, ${keys} ${from} AND r.status IN ('queued', 'running')
       WHERE r.status = 'running' OR r.action_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
      [live, JSON.stringify(relevant(defs, waiting)), max.runs + 1],
    );
    if (rows.length > max.runs) return { ok: false, limit: 'live_runs' };
    const runs = rows.map((r): LiveRun => ({
      id: r.id,
      actionId: r.action_id,
      status: r.status,
      source: r.source,
      stable: (ids) => r.status === 'running' && this.order.stable(r.id, ids),
      args: Object.fromEntries(argKeys.flatMap((k, i) => (r[`k${i}`] == null ? [] : [[k, JSON.parse(r[`k${i}`]!) as unknown]]))),
      mode: r.source.startsWith('debug:') ? this.debugMode(r.id, r.queued_at) : 'real',
    }));
    return { ok: true, ...defs, runs };
  }
  /** Origine e argomenti grezzi (con le chiavi riservate) di un'esecuzione: solo per il motore, mai per le API. */
  runRaw(id: string): { source: string; args: Record<string, unknown> } | null {
    const r = this.db.get<{ source: string; args: string }>('SELECT source, args FROM automation_runs WHERE id = ?', [id]);
    return r ? { source: r.source, args: JSON.parse(r.args) as Record<string, unknown> } : null;
  }
  /** Più scritture insieme, tutte o nessuna (sincrona). */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  // --- Modalità di un'esecuzione ----------------------------------------------
  /** Modalità registrate dall'audit all'avvio della sessione `runId` (più di una: registro contraddittorio). */
  private auditModes(runId: string, at: number): Set<'simulated' | 'real'> {
    const out = new Set<'simulated' | 'real'>();
    if (!Number.isFinite(at)) return out;
    this.hasAudit ??= !!this.db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'");
    if (!this.hasAudit) return out;
    const day = (t: number) => new Date(t).toISOString();
    for (const r of this.db.all<{ action: string }>("SELECT action FROM audit_log WHERE at BETWEEN ? AND ? AND target = ? AND actor_type = 'user' AND action IN ('automation.debug_started', 'automation.debug_started_real_effects')", [day(Math.max(0, at - AUDIT_WINDOW_MS)), day(at + AUDIT_WINDOW_MS), runId])) out.add(DEBUG_AUDIT[r.action]!);
    return out;
  }
  private hasAudit: boolean | null = null;

  /**
   * Modalità di una sessione del debugger dalle prove scritte dal server: argomento riservato, audit dell'avvio, nodi simulati nella
   * traccia. Nessuna prova, o prove in contrasto → `unknown`. L'argomento da solo non basta a smentire le altre: in una riga di una
   * versione precedente può averlo scritto un'automazione. L'assenza di nodi simulati non prova nulla.
   */
  private debugMode(id: string, queuedAt: number): ExecutionMode {
    const found = this.auditModes(id, queuedAt);
    const r = this.db.get<{ mode: unknown; simulated: number }>(
      `SELECT json_extract(args, '$.${EXECUTION_MODE_ARG}') AS mode,
              EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(trace) THEN trace ELSE '[]' END) WHERE type IN ('array', 'object') AND COALESCE(json_extract(value, '$[4]'), json_extract(value, '$.outcome')) = 'simulated') AS simulated
       FROM automation_runs WHERE id = ?`,
      [id],
    );
    if (r?.mode === 'simulated' || r?.mode === 'real') found.add(r.mode);
    if (r?.simulated) found.add('simulated');
    return found.size === 1 ? [...found][0]! : 'unknown';
  }

  /**
   * Un'esecuzione avviata fuori dal debugger ha avuto effetti reali. Una mai avviata che deriva dal Riesegui di una simulazione
   * (possibile solo nelle versioni precedenti) prende la modalità di quella; se è stata sospesa per questo e l'origine non è più
   * nella cronologia resta `unknown`, mai reale: «interrotta» senza essere partita è lo stato che scrive solo `holdRun`.
   */
  private modeOf(r: { id: string; source: string; status: string; queued_at: number; started_at: number | null }): ExecutionMode {
    if (r.source.startsWith('debug:')) return this.debugMode(r.id, r.queued_at);
    if (r.started_at !== null) return 'real';
    return this.simulationOrigin(r.id)?.mode ?? (r.status === 'interrupted' ? 'unknown' : 'real');
  }

  /**
   * Sessione del debugger simulata, o di modalità sconosciuta, da cui questa esecuzione deriva tramite un vecchio Riesegui; `null` se
   * non ce n'è una riconoscibile. Segue solo legami scritti dal server: `requeue:`, `retry:`, `action:` e la radice della catena.
   * Rieseguire un'esecuzione già avviata è rieseguire un'esecuzione reale: lì la ricerca si ferma. Ciò che una sessione del debugger
   * ha prodotto direttamente (azioni accodate, eventi) prova che aveva effetti reali: in simulazione non nasce nulla.
   */
  simulationOrigin(id: string): { runId: string; mode: 'simulated' | 'unknown' } | null {
    type Link = { id: string; source: string; started_at: number | null; queued_at: number; root: unknown };
    const get = (x: string) => this.db.get<Link>("SELECT id, source, started_at, queued_at, json_extract(args, '$.__root') AS root FROM automation_runs WHERE id = ?", [x]);
    const seen = new Set<string>();
    let cur = get(id);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.source.startsWith('debug:')) return null;
      const link = /^(requeue|retry|action):(.+)$/.exec(cur.source);
      let next: Link | undefined = link ? get(link[2]!) : undefined;
      if (link?.[1] === 'requeue') {
        const from = link[2]!;
        if (!next) {
          // Originale già eliminata: resta solo l'audit. Senza audit non è riconoscibile.
          const modes = this.auditModes(from, ulidTime(from));
          return modes.has('simulated') ? { runId: from, mode: modes.size === 1 ? 'simulated' : 'unknown' } : null;
        }
        if (next.source.startsWith('debug:')) {
          const mode = this.debugMode(next.id, next.queued_at);
          return mode === 'real' ? null : { runId: next.id, mode };
        }
        if (next.started_at !== null) return null;
      } else if (!next && typeof cur.root === 'string' && cur.root.startsWith('run:')) next = get(cur.root.slice(4));
      cur = next;
    }
    return null;
  }

  /** Esecuzioni in coda che derivano da un'altra esecuzione (le sole che possono discendere da un vecchio Riesegui). */
  queuedDerived(): { id: string; action_id: string; args: string; attempt: number; source: string }[] {
    return this.db.all("SELECT id, action_id, args, attempt, source FROM automation_runs WHERE status = 'queued' AND (source LIKE 'requeue:%' OR source LIKE 'retry:%' OR source LIKE 'action:%' OR json_extract(args, '$.__root') LIKE 'run:%')");
  }

  /** Sospende un'esecuzione in coda (o appena interrotta dal riavvio): resta nella cronologia con argomenti e motivo, nulla la riprende. */
  holdRun(id: string, reason: string): void {
    this.db.run("UPDATE automation_runs SET status = 'interrupted', finished_at = ?, error = ? WHERE id = ? AND status IN ('queued', 'interrupted')", [now(), reason, id]);
  }

  private runDto(r: RunRow): ActionRunDto {
    return {
      id: r.id,
      actionId: r.action_id,
      actionName: r.action_name,
      queueId: r.queue_id,
      status: r.status,
      attempt: r.attempt,
      source: r.source,
      mode: this.modeOf(r),
      queuedAt: r.queued_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      error: r.error,
      steps: r.steps,
      priority: r.priority,
      args: publicArgs(JSON.parse(r.args) as Record<string, unknown>),
      log: JSON.parse(r.log) as string[],
      trace: r.trace ? decodeTrace(r.trace) : [],
    };
  }
  /**
   * Elimina le esecuzioni concluse da più di `olderThanMs` (D-63). Un'esecuzione nata da un evento
   * (`event:<eventId>:<triggerId>`) resta finché la consegna di quell'evento a `subscriber` non è «done»:
   * la sua riga è ciò che impedisce, con l'indice unico su `source`, una seconda esecuzione dello stesso
   * evento e trigger quando la consegna viene ripetuta (riavvio, nuovo tentativo, retry manuale di una «dead»).
   * Un'esecuzione con una sospensione attiva dopo un ripristino (D-93) resta finché non è rilasciata: è ciò che il recupero dovrà esaminare.
   * Resta anche una riga che è lei stessa la restrizione (E4-17): interrotta, già partita e con il contrassegno di ripristino, qualunque
   * ne sia il valore (`json_type` dà 'null' per un JSON null e NULL solo se la chiave manca). È la stessa condizione del motore
   * (`heldByRestore`). Argomenti che non sono JSON la tabella non li accetta.
   * L'id dell'evento è un ULID senza «:», quindi è il tratto tra «event:» e il primo «:» successivo.
   */
  pruneRuns(olderThanMs: number, subscriber: string): number {
    return this.db.run(
      `DELETE FROM automation_runs
       WHERE status IN ('done','failed','cancelled','interrupted') AND finished_at < ?
         AND NOT (source LIKE 'event:%' AND EXISTS (
           SELECT 1 FROM event_deliveries d
           WHERE d.event_id = substr(automation_runs.source, 7, instr(substr(automation_runs.source, 7), ':') - 1)
             AND d.subscriber = ? AND d.status <> 'done'))
         AND NOT EXISTS (SELECT 1 FROM restore_holds h WHERE h.kind = 'run' AND h.ref = automation_runs.id AND h.released_at IS NULL)
         AND NOT (status = 'interrupted' AND started_at IS NOT NULL AND json_type(args, '$.${RESTORED_ARG}') IS NOT NULL)`,
      [now() - olderThanMs, subscriber],
    ).changes;
  }

  /**
   * Prima di rilasciare la sospensione di un'esecuzione (4.6.3): la riga porta il contrassegno di quel ripristino, così chi la ripete resta
   * soggetto alle restrizioni di F4. `missing`: la riga non c'è più. `live`: è in coda o in corso. `unwritable`: argomenti non modificabili.
   */
  markReleased(id: string, restoreId: string): 'ok' | 'missing' | 'live' | 'unwritable' {
    const r = this.db.get<{ status: string; args: string }>('SELECT status, args FROM automation_runs WHERE id = ?', [id]);
    if (!r) return 'missing';
    if (r.status === 'queued' || r.status === 'running') return 'live';
    const args = JSON.parse(r.args) as unknown;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'unwritable';
    const mark = addRestore(readRestoreMark(args as Record<string, unknown>), restoreId);
    this.db.run(`UPDATE automation_runs SET args = json_set(args, '$.${RESTORED_ARG}', json(?)) WHERE id = ?`, [JSON.stringify(mark.stored), id]);
    return 'ok';
  }
  /** Esecuzioni interrotte protette dal solo contrassegno (nessuna sospensione attiva propria), dalla più recente. */
  markedWithoutHold(before: string | null, limit: number): { id: string; args: Record<string, unknown> }[] {
    return this.db
      .all<{ id: string; args: string }>(
        `SELECT id, args FROM automation_runs r WHERE status = 'interrupted' AND started_at IS NOT NULL AND json_type(args, '$.${RESTORED_ARG}') IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM restore_holds h WHERE h.kind = 'run' AND h.ref = r.id AND h.released_at IS NULL) AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`,
        [before, before, limit],
      )
      .map((r) => ({ id: r.id, args: JSON.parse(r.args) as Record<string, unknown> }));
  }

  // --- Versioni, bozze, template ----------------------------------------------
  /**
   * Fotografa l'azione salvata (definizione e trigger). Non crea una versione se nulla è
   * cambiato rispetto all'ultima; tiene le ultime MAX_VERSIONS. Ritorna il numero di versione.
   */
  saveVersion(actionId: string, reason: string, author: string | null): number | null {
    const a = this.action(actionId);
    if (!a) return null;
    const { createdAt: _c, updatedAt: _u, ...def } = a;
    const defJson = JSON.stringify(def);
    const trJson = JSON.stringify(this.triggers(actionId).map(({ actionId: _a, ...t }) => t));
    return this.db.transaction(() => {
      const last = this.db.get<{ n: number; def: string; triggers: string }>('SELECT n, def, triggers FROM automation_action_versions WHERE action_id = ? ORDER BY n DESC LIMIT 1', [actionId]);
      if (last && last.def === defJson && last.triggers === trJson) return last.n;
      const n = (last?.n ?? 0) + 1;
      this.db.run('INSERT INTO automation_action_versions (action_id, n, name, def, triggers, reason, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [actionId, n, a.name, defJson, trJson, reason.slice(0, 60), author, now()]);
      this.db.run('DELETE FROM automation_action_versions WHERE action_id = ? AND n <= ?', [actionId, n - MAX_VERSIONS]);
      return n;
    });
  }
  versions(actionId: string): ActionVersionRow[] {
    return this.db
      .all<{ action_id: string; n: number; name: string; reason: string; author: string | null; created_at: number }>('SELECT action_id, n, name, reason, author, created_at FROM automation_action_versions WHERE action_id = ? ORDER BY n DESC', [actionId])
      .map((r) => ({ actionId: r.action_id, n: r.n, name: r.name, reason: r.reason, author: r.author, createdAt: r.created_at }));
  }
  version(actionId: string, n: number): { def: ActionDef; triggers: Omit<TriggerDef, 'actionId'>[]; meta: ActionVersionRow } | null {
    const r = this.db.get<{ action_id: string; n: number; name: string; def: string; triggers: string; reason: string; author: string | null; created_at: number }>('SELECT * FROM automation_action_versions WHERE action_id = ? AND n = ?', [actionId, n]);
    if (!r) return null;
    return { def: JSON.parse(r.def) as ActionDef, triggers: JSON.parse(r.triggers) as Omit<TriggerDef, 'actionId'>[], meta: { actionId: r.action_id, n: r.n, name: r.name, reason: r.reason, author: r.author, createdAt: r.created_at } };
  }
  /** Azioni eliminate di cui resta almeno una versione (per il ripristino). */
  deletedWithVersions(): ActionVersionRow[] {
    return this.db
      .all<{ action_id: string; n: number; name: string; reason: string; author: string | null; created_at: number }>(
        `SELECT v.action_id, v.n, v.name, v.reason, v.author, v.created_at FROM automation_action_versions v
         WHERE v.action_id NOT IN (SELECT id FROM automation_actions)
           AND v.n = (SELECT MAX(n) FROM automation_action_versions WHERE action_id = v.action_id)
         ORDER BY v.created_at DESC LIMIT 200`,
      )
      .map((r) => ({ actionId: r.action_id, n: r.n, name: r.name, reason: r.reason, author: r.author, createdAt: r.created_at }));
  }
  /** Le versioni delle azioni eliminate da più di DELETED_VERSIONS_MS vengono cancellate. */
  pruneDeletedVersions(): number {
    return this.db.run(
      `DELETE FROM automation_action_versions WHERE action_id NOT IN (SELECT id FROM automation_actions)
       AND action_id IN (SELECT action_id FROM automation_action_versions GROUP BY action_id HAVING MAX(created_at) < ?)`,
      [now() - DELETED_VERSIONS_MS],
    ).changes;
  }

  draft(key: string): { def: unknown; author: string | null; updatedAt: number } | null {
    const r = this.db.get<{ def: string; author: string | null; updated_at: number }>('SELECT def, author, updated_at FROM automation_action_drafts WHERE key = ?', [key]);
    return r ? { def: JSON.parse(r.def) as unknown, author: r.author, updatedAt: r.updated_at } : null;
  }
  saveDraft(key: string, def: unknown, author: string | null): number {
    const t = now();
    this.db.run('INSERT INTO automation_action_drafts (key, def, author, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET def = excluded.def, author = excluded.author, updated_at = excluded.updated_at', [key, JSON.stringify(def), author, t]);
    return t;
  }
  deleteDraft(key: string): boolean {
    return this.db.run('DELETE FROM automation_action_drafts WHERE key = ?', [key]).changes > 0;
  }
  drafts(): { key: string; updatedAt: number; name: string }[] {
    return this.db.all<{ key: string; updated_at: number; name: string | null }>("SELECT key, updated_at, json_extract(def, '$.name') AS name FROM automation_action_drafts ORDER BY updated_at DESC LIMIT 200").map((r) => ({ key: r.key, updatedAt: r.updated_at, name: r.name ?? '' }));
  }

  userTemplates(): { id: string; name: string; description: string; category: string; bundle: unknown; author: string | null; createdAt: number }[] {
    return this.db.all<{ id: string; name: string; description: string; category: string; bundle: string; author: string | null; created_at: number }>('SELECT * FROM automation_templates ORDER BY name').map((r) => ({ id: r.id, name: r.name, description: r.description, category: r.category, bundle: JSON.parse(r.bundle) as unknown, author: r.author, createdAt: r.created_at }));
  }
  saveUserTemplate(t: { id: string; name: string; description: string; category: string; bundle: unknown; author: string | null }): void {
    this.db.run('INSERT INTO automation_templates (id, name, description, category, bundle, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, category = excluded.category, bundle = excluded.bundle', [t.id, t.name, t.description, t.category, JSON.stringify(t.bundle), t.author, now()]);
  }
  deleteUserTemplate(id: string): boolean {
    return this.db.run('DELETE FROM automation_templates WHERE id = ?', [id]).changes > 0;
  }

  // --- Variabili globali e utente -------------------------------------------
  globals(): GlobalVarDto[] {
    return this.db.all<{ name: string; value: string; updated_at: number }>('SELECT * FROM automation_globals ORDER BY name').map((r) => ({ name: r.name, value: JSON.parse(r.value) as unknown, persisted: true, updatedAt: r.updated_at }));
  }
  getGlobal(name: string): unknown {
    const r = this.db.get<{ value: string }>('SELECT value FROM automation_globals WHERE name = ?', [name]);
    return r ? (JSON.parse(r.value) as unknown) : undefined;
  }
  setGlobal(name: string, value: unknown): void {
    this.db.run('INSERT INTO automation_globals (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [name, JSON.stringify(value ?? null), now()]);
  }
  deleteGlobal(name: string): boolean {
    return this.db.run('DELETE FROM automation_globals WHERE name = ?', [name]).changes > 0;
  }
  getUserVar(user: string, name: string): unknown {
    const r = this.db.get<{ value: string }>('SELECT value FROM automation_user_vars WHERE user = ? AND name = ?', [user.toLowerCase(), name]);
    return r ? (JSON.parse(r.value) as unknown) : undefined;
  }
  setUserVar(user: string, name: string, value: unknown): void {
    this.db.run('INSERT INTO automation_user_vars (user, name, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [user.toLowerCase(), name, JSON.stringify(value ?? null), now()]);
  }
  userVars(name?: string): { user: string; name: string; value: unknown }[] {
    return (name ? this.db.all<{ user: string; name: string; value: string }>('SELECT user, name, value FROM automation_user_vars WHERE name = ? ORDER BY user LIMIT 1000', [name]) : this.db.all<{ user: string; name: string; value: string }>('SELECT user, name, value FROM automation_user_vars ORDER BY name, user LIMIT 1000')).map((r) => ({ ...r, value: JSON.parse(r.value) as unknown }));
  }

  // --- Contatori ------------------------------------------------------------
  counters(): { name: string; value: number }[] {
    return this.db.all<{ name: string; value: number }>('SELECT name, value FROM automation_counters ORDER BY name');
  }
  counter(name: string): number {
    return this.db.get<{ value: number }>('SELECT value FROM automation_counters WHERE name = ?', [name])?.value ?? 0;
  }
  updateCounter(name: string, op: 'add' | 'set' | 'reset', value: number): number {
    const v = op === 'reset' ? 0 : op === 'set' ? value : this.counter(name) + value;
    this.db.run('INSERT INTO automation_counters (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [name, v, now()]);
    return v;
  }
  deleteCounter(name: string): boolean {
    return this.db.run('DELETE FROM automation_counters WHERE name = ?', [name]).changes > 0;
  }

  // --- Citazioni ------------------------------------------------------------
  addQuote(text: string, author: string, addedBy: string | null, platform: string | null): number {
    return this.db.run('INSERT INTO automation_quotes (text, author, added_by, platform, created_at) VALUES (?, ?, ?, ?, ?)', [text.slice(0, 500), author.slice(0, 80), addedBy, platform, iso()]).lastInsertRowid;
  }
  quote(number: number | null): { number: number; text: string; author: string; createdAt: string } | null {
    const r = number
      ? this.db.get<{ number: number; text: string; author: string; created_at: string }>('SELECT * FROM automation_quotes WHERE number = ?', [number])
      : this.db.get<{ number: number; text: string; author: string; created_at: string }>('SELECT * FROM automation_quotes ORDER BY random() LIMIT 1');
    return r ? { number: r.number, text: r.text, author: r.author, createdAt: r.created_at } : null;
  }
  quotes(): { number: number; text: string; author: string; createdAt: string }[] {
    return this.db.all<{ number: number; text: string; author: string; created_at: string }>('SELECT * FROM automation_quotes ORDER BY number').map((r) => ({ number: r.number, text: r.text, author: r.author, createdAt: r.created_at }));
  }
  deleteQuote(number: number): boolean {
    return this.db.run('DELETE FROM automation_quotes WHERE number = ?', [number]).changes > 0;
  }
  quoteCount(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_quotes')?.n ?? 0;
  }

  // --- Gruppi ----------------------------------------------------------------
  groups(): { name: string; members: string[] }[] {
    const g = this.db.all<{ name: string }>('SELECT name FROM automation_groups ORDER BY name');
    return g.map((x) => ({ name: x.name, members: this.db.all<{ user: string }>('SELECT user FROM automation_group_members WHERE group_name = ? ORDER BY user', [x.name]).map((m) => m.user) }));
  }
  ensureGroup(name: string): void {
    this.db.run('INSERT INTO automation_groups (name) VALUES (?) ON CONFLICT DO NOTHING', [name]);
  }
  deleteGroup(name: string): boolean {
    return this.db.run('DELETE FROM automation_groups WHERE name = ?', [name]).changes > 0;
  }
  addToGroup(name: string, user: string): boolean {
    this.ensureGroup(name);
    return this.db.run('INSERT INTO automation_group_members (group_name, user, added_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [name, user.toLowerCase(), now()]).changes > 0;
  }
  removeFromGroup(name: string, user: string): boolean {
    return this.db.run('DELETE FROM automation_group_members WHERE group_name = ? AND user = ?', [name, user.toLowerCase()]).changes > 0;
  }
  clearGroup(name: string): number {
    return this.db.run('DELETE FROM automation_group_members WHERE group_name = ?', [name]).changes;
  }
  inGroup(name: string, user: string): boolean {
    return !!this.db.get('SELECT 1 FROM automation_group_members WHERE group_name = ? AND user = ?', [name, user.toLowerCase()]);
  }

  // --- Punti -----------------------------------------------------------------
  points(user: string): number {
    return this.db.get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
  }
  /**
   * Somma punti (anche negativi) passando dal registro. Con `requireBalance` fallisce se il saldo
   * andrebbe sotto zero; con `idemKey` una seconda chiamata con la stessa chiave non cambia nulla.
   */
  addPoints(user: string, displayName: string, delta: number, requireBalance = false, meta: { kind?: LedgerKind; idemKey?: string | null; ref?: string | null; actor?: string | null; reason?: string } = {}): { ok: boolean; balance: number; duplicate?: boolean } {
    const r = this.ledger.post({ user, displayName, delta, requireBalance, kind: meta.kind ?? (delta < 0 ? 'spend' : 'earn'), idemKey: meta.idemKey, ref: meta.ref, actor: meta.actor, reason: meta.reason });
    return { ok: r.ok, balance: r.balance, duplicate: r.duplicate };
  }
  leaderboard(limit: number): { user: string; displayName: string; points: number }[] {
    return this.db.all<{ user: string; display_name: string; points: number }>('SELECT user, display_name, points FROM automation_points ORDER BY points DESC, user LIMIT ?', [Math.min(Math.max(limit, 1), 100)]).map((r) => ({ user: r.user, displayName: r.display_name, points: r.points }));
  }
  /** Azzeramento tracciato nel registro (non cancella righe). */
  resetPoints(user?: string, actor = 'system'): number {
    return this.ledger.reset({ user, actor });
  }

  // --- Chatters --------------------------------------------------------------
  /** Registra un messaggio; ritorna true se è il primo messaggio dell'utente dopo `sessionStart`. */
  seenChatter(user: string, displayName: string, platform: string, sessionStart: number): boolean {
    const prev = this.db.get<{ last_seen: number }>('SELECT last_seen FROM automation_chatters WHERE user = ?', [user]);
    this.db.run('INSERT INTO automation_chatters (user, display_name, platform, last_seen, messages) VALUES (?, ?, ?, ?, 1) ON CONFLICT(user) DO UPDATE SET display_name = excluded.display_name, last_seen = excluded.last_seen, messages = messages + 1', [user, displayName, platform, now()]);
    return !prev || prev.last_seen < sessionStart;
  }
  activeChatters(sinceMs: number): { user: string; displayName: string }[] {
    return this.db.all<{ user: string; display_name: string }>('SELECT user, display_name FROM automation_chatters WHERE last_seen >= ? LIMIT 5000', [now() - sinceMs]).map((r) => ({ user: r.user, displayName: r.display_name }));
  }

  // --- Uso dei comandi -------------------------------------------------------
  commandUsage(commandId: string, user: string): { lastAt: number; count: number } | null {
    const r = this.db.get<{ last_at: number; count: number }>('SELECT last_at, count FROM automation_command_usage WHERE command_id = ? AND user = ?', [commandId, user]);
    return r ? { lastAt: r.last_at, count: r.count } : null;
  }
  recordCommandUse(commandId: string, user: string, at: number): void {
    this.db.transaction(() => {
      for (const u of [user, '*']) {
        this.db.run('INSERT INTO automation_command_usage (command_id, user, last_at, count) VALUES (?, ?, ?, 1) ON CONFLICT(command_id, user) DO UPDATE SET last_at = excluded.last_at, count = count + 1', [commandId, u, at]);
      }
    });
  }
  resetCommandUsage(commandId?: string): void {
    if (commandId) this.db.run('DELETE FROM automation_command_usage WHERE command_id = ?', [commandId]);
    else this.db.run('DELETE FROM automation_command_usage');
  }
}
