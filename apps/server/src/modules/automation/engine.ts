import { SUBACTION_CATALOG, TRIGGER_CATALOG, subActionEffect, type ActionDef, type ActionRunDto, type StreamEvent, type SubActionDescriptor, type SubActionNode, type TraceEntry, type TriggerDef, type TriggerDescriptor } from '@streamforge/shared';
import type { Logger } from '../../core/logger.ts';
import type { EventBus, EventInput } from '../../core/events/bus.ts';
import { addRestore, CANCEL_ARG, EXECUTION_MODE_ARG, REPLAY_ARG, RESTORED_ARG, mergeRestoreMarks, readRestoreMark, type AutomationStore, type RestoreMark } from './store.ts';
import { QueueManager, type Backlog, type Lane } from '../../core/queue.ts';
import type { Scheduler as TaskScheduler, TaskHandle } from '../../core/scheduler.ts';
import { compare, getPath, stringify, substitute, type Args } from './vars.ts';
import { currentOrigin, currentRestriction, publicEvent, readOrigin, stripReserved, withOrigin, withRestriction, type StreamForgeOrigin } from '../../core/origin.ts';
import { EVENT_REF_ARG, readEventRef, resolveProvenance, type EventProvenance, type EventRef } from './provenance.ts';
import { heldReason, type RunHold } from '../../core/restore-holds.ts';
import { blockedAfterRestore, INTERRUPTED_AFTER_RESTORE, RestoreBlock, STOPPED_AFTER_RESTORE } from './restore-effects.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

/**
 * Motore di automazione (Trigger Registry → Queue Manager → Action Executor).
 *
 * - Ogni evento dell'Event Bus arriva qui tramite un sottoscrittore durevole: i trigger che
 *   corrispondono creano un'esecuzione persistente (deduplicata per evento+trigger).
 * - Le code eseguono le azioni: bloccanti (una alla volta) o parallele (fino a 16), con pausa;
 *   le azioni "Always Run" passano anche con la coda in pausa.
 * - Le sub-action sono risolte dal Sub-Action Registry: i moduli (overlay, effetti, integrazioni)
 *   registrano le proprie, il core registra logica, variabili, contatori, file, rete.
 * - Protezioni: profondità di "Esegui azione" (8), catena di esecuzioni accodate (16),
 *   10 000 passi per esecuzione, 1000 iterazioni per ciclo, timeout per azione.
 * - Errori: retry con backoff (maxAttempts), onError=continue per proseguire, cronologia completa.
 * - Provenienza (SR-02): gli eventi prodotti da un'esecuzione portano `__origin`. Un evento con
 *   origine non riattiva l'azione che l'ha prodotto, i messaggi propri sono esclusi dai trigger di
 *   chat salvo opt-in, la catena è limitata (16, chat 3), il budget per radice limita le
 *   ramificazioni e un'azione che ricompare a più livelli della stessa catena viene sospesa.
 *   Ogni blocco è contato, registrato nel log e nell'audit (deduplicato).
 */

export type Flow = 'break' | 'loop_break' | 'loop_continue' | void;

export interface RunCtx {
  runId: string;
  action: ActionDef;
  args: Args;
  depth: number;
  /**
   * Passi eseguiti nell'esecuzione: il valore è condiviso con macro, azioni in linea e rami paralleli
   * (stesso contatore, non una copia), quindi `MAX_STEPS` vale per l'intera esecuzione.
   */
  steps: number;
  /** Contatore sottostante a `steps`, uno per esecuzione e condiviso da tutti i contesti derivati. */
  stepCounter: { n: number };
  log: string[];
  signal: AbortSignal;
  /** Sostituisce %variabili%, ~globali~ e $funzioni$. */
  sub(v: unknown): string;
  num(v: unknown, def?: number): number;
  bool(v: unknown): boolean;
  exec(nodes: SubActionNode[] | undefined): Promise<Flow>;
  engine: AutomationEngine;
  /** Nodi eseguiti (condivisa con "Esegui azione" in linea e con le macro). */
  trace: TraceEntry[];
  /** Voce della traccia per profondità e nodo: le ripetizioni si sommano invece di aggiungere voci. */
  traceIndex: Map<string, TraceEntry>;
  /** Inizio dell'esecuzione principale (per i tempi relativi della traccia). */
  t0: number;
  /** Debug: chiamata prima di ogni nodo (punti di interruzione, passo-passo). */
  beforeNode?: (ctx: RunCtx, node: SubActionNode) => Promise<void>;
  /** Tempo trascorso in pausa nel debugger (condiviso): non conta nei tempi della traccia. */
  clock: PauseClock;
  /** Blocchi "Prova" aperti: dentro un blocco gli errori risalgono al blocco anche con onError=continue. */
  tryDepth: number;
  /**
   * Prova o debug in modalità simulata: i nodi con effetti (stato di StreamForge o servizi esterni)
   * non vengono eseguiti e restano nella traccia come "simulated". Ereditata da macro e azioni in linea.
   */
  simulate: boolean;
  /**
   * Idempotenza delle sotto-azioni con effetti sul registro dei punti (condivisa con macro e azioni in linea).
   * `runKey` è l'id del primo tentativo e resta uguale nei nuovi tentativi e nella ripresa dopo un riavvio;
   * `counts` numera le esecuzioni di ciascun nodo, così cicli e macro ripetute restano operazioni distinte.
   *
   * Decisioni casuali ripetibili (vedi `decide`): attive solo se l'azione principale prevede nuovi
   * tentativi (`maxAttempts > 1`) o è già un nuovo tentativo (`attempt > 1`), e fuori dal debugger,
   * cioè quando `persist` non è null.
   * - `decisions`: registro dell'esecuzione (chiave del punto decisionale → valore), mai negli argomenti;
   * - `root`: frame radice dell'esecuzione (uno per esecuzione), da cui discendono i frame dei nodi; le
   *   occorrenze e le occorrenze in corso stanno nei frame genitori, non in mappe globali;
   * - `persist`: scrive l'intero registro nella riga dell'esecuzione in corso, true se la riga è stata aggiornata.
   */
  idem: {
    runKey: string;
    counts: Map<string, number>;
    decisions: Map<string, DecisionValue>;
    root: Frame;
    persist: ((json: string) => boolean) | null;
    /**
     * Identità `piattaforma:login` dello spettatore che ha avviato l'esecuzione (evento con utente), oppure
     * `null` (avvio manuale, API, timer, pianificazione, debug, evento senza utente). La imposta solo il
     * server dal trigger (argomento riservato `ACTOR_ARG`), non è un argomento visibile e le sotto-azioni
     * non possono modificarla: l'inventario la usa come `actingUser` (D-68).
     */
    actor: string | null;
    /**
     * Id AUTOREVOLE dell'evento che ha avviato l'esecuzione: solo da `eventRef`, fissato prima del primo nodo. `null` per gli avvii
     * diretti e per le esecuzioni senza un riferimento valido (storiche): non si deduce mai dall'argomento `eventId`, che è
     * informativo e riscrivibile. Le sotto-azioni che devono fidarsi del testo originale di un comando rileggono l'evento dal
     * bus (Step 4.5.7b).
     */
    eventId: string | null;
    /** Riferimento riservato all'evento di avvio (`null`: non verificabile). Si legge con `engine.provenance(ctx)`. */
    eventRef: EventRef | null;
    /**
     * Posizione nella catena causale (passaggi già compiuti e radice), fissata prima del primo nodo e condivisa con azioni in linea,
     * macro e rami. È la sola fonte dei limiti anti-ciclo: gli argomenti `__chain`/`__root` ne sono una copia in sola lettura.
     */
    chain: number;
    chainRoot: string;
    /**
     * Contrassegno di ripristino (D-93, F4) letto dalla riga prima del primo nodo; `null` se non c'è. Non è mai tra gli argomenti: le
     * sotto-azioni non possono leggerlo, crearlo né toglierlo.
     */
    restored: RestoreMark | null;
  };
}

/** Argomento riservato che porta l'id del primo tentativo nei nuovi tentativi della stessa esecuzione. */
export const RUN_KEY_ARG = '__runKey';
/** Argomento riservato con l'identità dello spettatore che ha avviato l'esecuzione (solo dal trigger, vedi `RunCtx.idem.actor`). */
export const ACTOR_ARG = '__actor';
/** Valore di `__actor` per un'esecuzione amministrativa esplicita (avvio manuale/API, evento di sistema senza spettatore). */
export const ACTOR_ADMIN = '@admin';
/**
 * Identità che non corrisponde a nessuno spettatore: l'esecuzione deriva da un'altra di cui non si conosce l'avvio
 * (evento senza attore trasportato, run storica). `use_item`/`transfer_item` la rifiutano (`forbidden`); le
 * sotto-azioni di sola assegnazione e lettura non la distinguono. Mai amministrativa per assenza di dati (D-68).
 */
export const ACTOR_UNVERIFIED = 'system:unverified';
const validActor = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && (v === ACTOR_ADMIN || /^[a-z0-9_-]+:\S+$/.test(v));
/** Piattaforme degli eventi senza spettatore prodotti dal server o da canali autenticati: non attribuibili a uno spettatore. */
const TRUSTED_PLATFORMS: ReadonlySet<string> = new Set(['system', 'custom', 'bridge', 'obs', 'meld']);
/** Eventi di sistema che derivano sempre da un'esecuzione: senza origine non si può dire di chi siano. */
const DERIVED_TYPES: ReadonlySet<string> = new Set(['effect_played', 'soundboard_played']);
/** Identità interna → valore persistito (`null` = amministrativa). */
const encodeActor = (a: string | null): string => a ?? ACTOR_ADMIN;
/** Valore persistito → identità interna; ogni forma non valida vale «non verificata». */
const decodeActor = (v: unknown): string | null => (v === ACTOR_ADMIN ? null : validActor(v) ? v : ACTOR_UNVERIFIED);
/**
 * Eventi interni che il server ricava da un messaggio di chat: portano in `sourcePlatform` la piattaforma dell'evento originale,
 * scritta dal server. In ogni altro evento (API, webhook, Bridge, connettori) `sourcePlatform` è un campo qualunque del payload.
 */
const CHAT_SOURCED_TYPES: ReadonlySet<string> = new Set(['command', 'command_cooldown', 'moderation_match']);
/**
 * Identità dello spettatore di un evento, nella stessa forma della chiave utente (`piattaforma:login`), o `null` senza utente.
 * La piattaforma è quella assegnata dal server all'evento; solo per `CHAT_SOURCED_TYPES` è quella del messaggio di origine.
 */
export function eventActor(e: StreamEvent): string | null {
  const login = (e.user?.login ?? '').trim().toLowerCase();
  if (!login) return null;
  const derived = e.platform === 'system' && CHAT_SOURCED_TYPES.has(e.type);
  const platform = (derived && typeof e.data?.sourcePlatform === 'string' ? e.data.sourcePlatform : e.platform).trim().toLowerCase();
  return platform ? `${platform}:${login}` : null;
}
/** Argomento riservato con le decisioni casuali già prese, passato solo ai nuovi tentativi e alla ripresa. */
export const DECISIONS_ARG = '__decisions';
/** Decisioni casuali registrabili in una sola esecuzione: oltre, il nodo fallisce prima di partire. */
export const MAX_DECISIONS = 500;
/** Numero estratto, oppure [indice, numero di opzioni] o [indice, id del nodo scelto]. */
export type DecisionValue = number | [number, number] | [number, string];

/** Argomenti riservati con la posizione nella catena causale (vedi `RunCtx.idem.chain`). */
const CHAIN_ARG = '__chain';
const ROOT_ARG = '__root';

/**
 * Argomenti di un'esecuzione. `__chain` e `__root` si leggono (anche i limiti di altri moduli leggono `__chain`) ma li scrive solo il
 * motore: da una sotto-azione, uno script o un'uscita di macro la scrittura è ignorata, come per l'identità (Step 4.6.2a.1).
 * Il contrassegno di ripristino non vi entra mai, nemmeno dai valori iniziali: sta solo in `RunCtx.idem.restored`.
 */
class RunArgs extends Map<string, unknown> {
  override set(k: string, v: unknown): this {
    return k === CHAIN_ARG || k === ROOT_ARG || k === RESTORED_ARG ? this : super.set(k, v);
  }
  override delete(k: string): boolean {
    return k === CHAIN_ARG || k === ROOT_ARG ? false : super.delete(k);
  }
}
function runArgs(values: Record<string, unknown>, chain: number, root: string): Args {
  const args = new RunArgs(Object.entries(values));
  Map.prototype.set.call(args, CHAIN_ARG, chain);
  Map.prototype.set.call(args, ROOT_ARG, root);
  return args;
}

/** Toglie lo stato di un'esecuzione (chiave, decisioni, richiesta di annullamento, contrassegno di ripristino) dagli argomenti di un'esecuzione nuova. */
function withoutRunState(args: Record<string, unknown>): Record<string, unknown> {
  if (!(RUN_KEY_ARG in args) && !(DECISIONS_ARG in args) && !(CANCEL_ARG in args) && !(RESTORED_ARG in args) && !(REPLAY_ARG in args)) return args;
  const out = { ...args };
  delete out[RUN_KEY_ARG];
  delete out[DECISIONS_ARG];
  delete out[CANCEL_ARG];
  delete out[RESTORED_ARG];
  delete out[REPLAY_ARG];
  return out;
}

/**
 * Percorso del nodo in esecuzione, per identificare i punti decisionali in modo stabile tra i tentativi.
 * Ogni passo è `<azione>:<nodo>#<occorrenza>`, dove l'occorrenza conta le esecuzioni dello stesso nodo
 * sotto lo stesso genitore: distingue iterazioni dei cicli, chiamate della stessa macro da nodi diversi
 * e rami paralleli (nodi diversi, quindi percorsi diversi). Vive in AsyncLocalStorage perché i rami
 * paralleli condividono lo stesso contesto. `ambiguous`: lo stesso nodo era già in corso sotto lo
 * stesso genitore (id duplicati tra rami paralleli), l'ordine delle occorrenze non è garantito.
 *
 * Ogni frame conserva solo il proprio passo (`key`, `n`), il riferimento al genitore e i contatori dei
 * propri figli (`kids`): il percorso completo non è memorizzato e viene ricomposto da `framePath` solo
 * quando serve una decisione, con lo stesso formato di sempre. La memoria dei contatori dura quanto il
 * frame (cioè quanto il nodo in esecuzione) e cresce con i nodi distinti, non con i passi eseguiti.
 */
export interface Frame {
  parent: Frame | null;
  /** `<azione>:<nodo>` o `<azione>@top`; vuota nel frame radice. */
  key: string;
  n: number;
  ambiguous: boolean;
  node: SubActionNode | null;
  /** Occorrenze e occorrenze in corso dei figli di questo frame, per chiave del figlio. */
  kids: Map<string, { n: number; busy: number }>;
}
/** Frame radice di una nuova esecuzione: mai condiviso tra esecuzioni. */
export function newRootFrame(): Frame {
  return { parent: null, key: '', n: 0, ambiguous: false, node: null, kids: new Map() };
}
/** Percorso completo del frame (`/<azione>:<nodo>#n/...`), vuoto per la radice. */
function framePath(f: Frame): string {
  const parts: string[] = [];
  for (let c: Frame | null = f; c && c.parent; c = c.parent) parts.push(`/${c.key}#${c.n}`);
  return parts.reverse().join('');
}
/** Assegna in modo sincrono la prossima occorrenza di `key` sotto `parent`; `busy` conta quelle in corso. */
function nextOccurrence(parent: Frame, key: string): { n: number; slot: { n: number; busy: number }; busyBefore: number } {
  let slot = parent.kids.get(key);
  if (!slot) parent.kids.set(key, (slot = { n: 0, busy: 0 }));
  const busyBefore = slot.busy;
  slot.n++;
  return { n: slot.n, slot, busyBefore };
}
const frames = new AsyncLocalStorage<Frame>();

const DECISION_KEY_RE = /^[A-Za-z0-9_-]{22}$/;
const decisionKey = (path: string): string => createHash('sha256').update(path).digest('base64url').slice(0, 22);

/**
 * Valore ammesso nel registro. Un numero estratto è un intero finito di qualsiasi grandezza, anche oltre
 * `Number.MAX_SAFE_INTEGER` (`core.random_number` non limita gli estremi): JSON e SQLite lo conservano
 * identico. Mai NaN o ±Infinity. Indici e numero di opzioni restano interi sicuri non negativi.
 */
export function isDecisionValue(v: unknown): v is DecisionValue {
  if (typeof v === 'number') return Number.isInteger(v);
  return Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && (v[0] as number) >= 0 && (Number.isSafeInteger(v[1]) || (typeof v[1] === 'string' && v[1].length <= 40));
}

/** Registro `__decisions` di un nuovo tentativo; null se non è valido (mai scartato in silenzio). */
export function parseDecisions(raw: unknown): Map<string, DecisionValue> | null {
  const out = new Map<string, DecisionValue>();
  if (raw === undefined) return out;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > MAX_DECISIONS) return null;
  for (const [k, v] of entries) {
    if (!DECISION_KEY_RE.test(k) || !isDecisionValue(v)) return null;
    out.set(k, v);
  }
  return out;
}

/**
 * Decisione non deterministica ripetibile tra i tentativi della stessa esecuzione.
 * `at`: il nodo che decide (la chiamata deve avvenire nel suo gestore), null per la scelta casuale
 * al livello principale dell'azione. Senza persistenza (esecuzione con `maxAttempts` 1, debugger) calcola e basta.
 * Con persistenza: una decisione già registrata viene riusata se `valid` la accetta, altrimenti errore
 * senza nuova estrazione; una nuova decisione viene scritta nella riga dell'esecuzione **prima** di
 * restituirla, e se la scrittura non riesce il nodo fallisce senza eseguire nulla che ne dipenda.
 * `record` false: esito già determinato (una sola opzione), si controlla un'eventuale decisione
 * registrata ma non si scrive nulla.
 */
export function decide<T extends DecisionValue>(ctx: RunCtx, at: SubActionNode | null, compute: () => T, valid: (v: DecisionValue) => boolean, record = true): T {
  const idem = ctx.idem;
  if (!idem.persist) return compute();
  const frame = frames.getStore() ?? idem.root;
  let path: string;
  if (at) {
    if (frame.node !== at) throw new Error('Decisione casuale fuori dal proprio nodo');
    path = framePath(frame);
  } else {
    const k = `${ctx.action.id}@top`;
    path = `${framePath(frame)}/${k}#${nextOccurrence(frame, k).n}`;
  }
  if (frame.ambiguous) throw new Error('Scelta casuale in rami paralleli con lo stesso nodo: ordine non ripetibile nei nuovi tentativi, nodo non eseguito');
  const key = decisionKey(path);
  const prev = idem.decisions.get(key);
  if (prev !== undefined) {
    if (!valid(prev)) throw new Error('Decisione casuale registrata non più valida (azione modificata dopo il primo tentativo): nessuna nuova estrazione');
    return prev as T;
  }
  if (!record) return compute();
  if (idem.decisions.size >= MAX_DECISIONS) throw new Error(`Limite di ${MAX_DECISIONS} decisioni casuali per esecuzione raggiunto: nodo non eseguito`);
  const value = compute();
  // Un valore che il registro non può conservare (NaN, ±Infinity) non viene usato: nodo non eseguito.
  if (!isDecisionValue(value)) throw new Error('Decisione casuale non registrabile (valore non finito): nodo non eseguito');
  const next: Record<string, DecisionValue> = Object.fromEntries(idem.decisions);
  next[key] = value;
  let saved: boolean;
  try {
    saved = idem.persist(JSON.stringify(next));
  } catch (e) {
    throw new Error(`Decisione casuale non salvata (${e instanceof Error ? e.message : String(e)}): nodo non eseguito`, { cause: e });
  }
  if (!saved) throw new Error('Decisione casuale non salvata (esecuzione non più attiva): nodo non eseguito');
  idem.decisions.set(key, value);
  return value;
}

/**
 * Figlio registrato `[indice, id]` tra quelli attivi: se l'id compare una sola volta si usa quel figlio,
 * qualunque sia la sua posizione (altri figli riordinati, disattivati, rimossi o aggiunti); se compare
 * più volte (la validazione non vieta id duplicati tra fratelli) servono posizione e id insieme;
 * se non compare più, undefined. Non sceglie mai un figlio con un id diverso da quello registrato.
 */
function registeredPick(list: SubActionNode[], v: DecisionValue): SubActionNode | undefined {
  if (!Array.isArray(v) || typeof v[1] !== 'string') return undefined;
  const id = v[1];
  let found: SubActionNode | undefined;
  let count = 0;
  for (const n of list) {
    if (n.id !== id) continue;
    count++;
    found = n;
  }
  if (count === 1) return found;
  if (count > 1) {
    const at = list[v[0]];
    return at?.id === id ? at : undefined;
  }
  return undefined;
}

/** Scelta pesata di un nodo tra `list`, ripetibile tra i tentativi (azione casuale o gruppo casuale). */
export function decidePick(ctx: RunCtx, at: SubActionNode | null, list: SubActionNode[]): SubActionNode | undefined {
  if (!list.length) return undefined;
  const v = decide(ctx, at, (): [number, string] => {
    const p = list.length === 1 ? list[0]! : (weightedPick(list) ?? list[0]!);
    return [list.indexOf(p), p.id];
  }, (rec) => registeredPick(list, rec) !== undefined, list.length > 1);
  return registeredPick(list, v);
}

/**
 * Chiave di idempotenza deterministica per l'n-esima esecuzione di un nodo in un'esecuzione:
 * identica tra un tentativo e il successivo, diversa per nodi, azioni e ripetizioni diverse.
 */
export function subActionKey(ctx: RunCtx, node: SubActionNode): string {
  const id = `${ctx.action.id}:${node.id}`;
  const n = (ctx.idem.counts.get(id) ?? 0) + 1;
  ctx.idem.counts.set(id, n);
  return `sa:${ctx.idem.runKey}:${id}:${n}`;
}

export type SubActionHandler = (ctx: RunCtx, params: Record<string, unknown>, node: SubActionNode) => Promise<Flow> | Flow;

export class BreakSignal extends Error {}

/** Motivo con cui l'arresto ordinato interrompe ciò che è in corso. */
class ServerStopped extends Error {
  constructor() {
    super('Arresto del server');
    this.name = 'ServerStopped';
  }
}

/** Arresto cooperativo di un ramo perché un altro ramo dello stesso blocco parallelo è terminato: non è un annullamento dell'utente né un timeout. */
export class BranchStopped extends Error {
  constructor() {
    super('Ramo interrotto: un altro ramo parallelo è terminato');
  }
}

/** Tempo passato in pausa nel debugger. Le pause di rami paralleli si sovrappongono: conta la loro unione, non la somma. */
interface PauseClock {
  paused: number;
  active: number;
  since: number;
}
const pausedMs = (c: PauseClock, now: number): number => c.paused + (c.active > 0 ? now - c.since : 0);

/** Richiesta di rieseguire rifiutata dal motore: nulla è stato avviato. */
export class RunReplayError extends Error {
  readonly code: 'simulated_run' | 'unknown_mode' | 'already_real' | 'run_not_finished' | 'action_missing' | 'restore_hold';
  constructor(code: RunReplayError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** Tipo del nodo in cui è nato un errore (il più interno), per %lastErrorType% di "Prova / In caso di errore". */
export const failedNodeType = new WeakMap<Error, string>();

const OUTCOME_RANK: Record<TraceEntry['outcome'], number> = { ok: 0, flow: 1, simulated: 2, caught: 3, error: 4 };
function setOutcome(e: TraceEntry, o: TraceEntry['outcome']): void {
  if (OUTCOME_RANK[o] > OUTCOME_RANK[e.outcome]) e.outcome = o;
}

const MAX_STEPS = 10_000;
const MAX_DEPTH = 8;
const MAX_CHAIN = 16;
/** Catena massima per i messaggi propri inclusi con opt-in (eco di chat e comandi derivati). */
export const MAX_CHAT_CHAIN = 3;
/** Livelli distinti della stessa catena a cui un'azione può comparire prima di essere considerata un ciclo. */
export const LOOP_DEPTHS = 4;
/** Esecuzioni massime nate da una stessa radice (ramificazioni). */
export const ROOT_BUDGET = 256;
const ROOT_TTL_MS = 10 * 60_000;
const ROOT_PRUNE_AT = 2000;
/** Audit dei blocchi: una voce per azione e motivo ogni 10 minuti, con il numero di blocchi nel frattempo. */
const BLOCK_AUDIT_MS = 10 * 60_000;
/** Eventi che sono messaggi di chat (o derivano da uno): soggetti a esclusione dei propri e catena breve. */
const CHAT_EVENTS = new Set(['chat_message']);
const CHAT_DERIVED = new Set(['chat_message', 'command', 'command_cooldown']);

/**
 * Rete di sicurezza senza provenienza: se l'eco di un messaggio proprio non viene riconosciuta
 * (id mancante, testo alterato dalla piattaforma), ogni eco sembra un messaggio nuovo. Più di
 * OWN_BURST_MAX esecuzioni della stessa azione in OWN_BURST_MS da messaggi dell'account collegato
 * (ruolo broadcaster) sono un ciclo: l'azione viene sospesa. Uno streamer che scrive a mano non ci arriva.
 */
export const OWN_BURST_MAX = 10;
const OWN_BURST_MS = 30_000;

export type LoopBlockReason = 'self_trigger' | 'own_message' | 'chain_limit' | 'chat_chain_limit' | 'root_budget' | 'loop_detected' | 'own_account_burst';
export const LOOP_BLOCK_REASONS: readonly LoopBlockReason[] = ['self_trigger', 'own_message', 'chain_limit', 'chat_chain_limit', 'root_budget', 'loop_detected', 'own_account_burst'];

/** Voce di audit prodotta dalle protezioni del motore (il modulo la scrive nell'audit log). */
export interface LoopAuditEntry {
  action: 'automation.loop_blocked' | 'automation.loop_suspended' | 'automation.simulation_held';
  target: string;
  details: Record<string, unknown>;
}
const PARALLEL_LIMIT = 16;
const HISTORY_MS = 7 * 86_400_000;
/** Nome del sottoscrittore durevole del motore sull'Event Bus (registrato dal modulo, usato dalla pulizia: D-63). */
export const AUTOMATION_SUBSCRIBER = 'automation.engine';
/** Passi conservati nella traccia di un'esecuzione (i successivi sono contati, non registrati). */
export const MAX_TRACE = 500;
/** Voci massime nella mappa dei cooldown prima di una pulizia. */
const COOLDOWN_PRUNE_AT = 10_000;
/** Backpressure: oltre questo numero di esecuzioni in attesa in una coda, le nuove vengono registrate come fallite (mai perse in silenzio). */
export const MAX_QUEUED_PER_QUEUE = 10_000;
/** Pseudo-coda delle sessioni di debug: nessuna lane la serve, le esecuzioni partono subito. */
export const DEBUG_QUEUE_ID = '__debug';

/**
 * Eventi interni che portano la restrizione dell'evento da cui derivano. Il tipo da solo non prova nulla: il contrassegno è attendibile
 * perché nessun ingresso esterno può pubblicare con la piattaforma `system` dati scelti da altri, e `publish` toglie quello dei payload.
 */
const DERIVED_FROM_EVENT: ReadonlySet<string> = new Set([
  'community_quest_completed',
  'community_badge',
  'community_level_up',
  'creator_goal_reached',
  'creator_goal_milestone',
  'creator_goal_progress',
]);
const carriesRestriction = (e: { platform: string; type: string }): boolean => e.platform === 'system' && DERIVED_FROM_EVENT.has(e.type);
/** Il timer porta la restrizione del suo ciclo, non quella del contesto: la scrivono solo `publishScheduled` e la finalizzazione. */
const mayBeRestricted = (e: { platform: string; type: string }): boolean => carriesRestriction(e) || (e.platform === 'system' && e.type === 'timer');

export function eventArgs(e: StreamEvent): Record<string, unknown> {
  const a: Record<string, unknown> = {
    eventId: e.id,
    eventType: e.type,
    eventSource: e.platform,
    platform: e.platform,
    isTest: e.test,
    occurredAt: e.occurredAt,
    user: e.user?.displayName ?? '',
    userName: e.user?.displayName ?? '',
    userLogin: e.user?.login ?? '',
    userId: e.user?.id ?? '',
    message: e.message ?? '',
    rawInput: e.message ?? '',
    amount: e.amount?.value ?? 0,
    currency: e.amount?.currency ?? '',
    data: publicEvent(e).data,
  };
  for (const [k, v] of Object.entries(e.data)) {
    if (a[k] === undefined && (v === null || ['string', 'number', 'boolean'].includes(typeof v))) a[k] = v;
  }
  // Eventi derivati (comandi): la piattaforma utile per rispondere è quella del messaggio originale.
  if (typeof e.data.sourcePlatform === 'string') a.platform = e.data.sourcePlatform;
  if (Array.isArray(e.data.roles)) a.roles = e.data.roles;
  return a;
}

function triggerMatches(t: TriggerDef, e: StreamEvent): boolean {
  const c = t.criteria;
  const str = (k: string) => (typeof c[k] === 'string' ? (c[k] as string).trim() : '');
  const num = (k: string) => (typeof c[k] === 'number' && Number.isFinite(c[k]) ? (c[k] as number) : null);
  const platform = str('platform');
  if (platform && platform !== '*' && platform !== e.platform) return false;
  const user = str('user').toLowerCase();
  if (user && e.user?.login.toLowerCase() !== user) return false;
  const amount = e.amount?.value ?? Number(e.data.amount ?? 0);
  const min = num('minAmount');
  const max = num('maxAmount');
  if (min !== null && amount < min) return false;
  if (max !== null && amount > max) return false;
  const contains = str('contains').toLowerCase();
  if (contains && !(e.message ?? '').toLowerCase().includes(contains)) return false;
  if (c.firstWords === true && e.data.firstWords !== true) return false;
  const eq = (k: string, field: string) => {
    const v = str(k);
    return !v || String(e.data[field] ?? '').toLowerCase() === v.toLowerCase();
  };
  if (!eq('rewardId', 'rewardId') || !eq('rewardTitle', 'rewardTitle') || !eq('tier', 'tier') || !eq('commandId', 'commandId') || !eq('timerId', 'timerId') || !eq('scheduleId', 'scheduleId')) return false;
  if (!eq('scene', 'scene') || !eq('state', 'state') || !eq('effectId', 'effectId') || !eq('hookId', 'hookId') || !eq('group', 'group') || !eq('path', 'path')) return false;
  if (t.type === 'global_changed' && !eq('name', 'name')) return false;
  if (t.type === 'moderation_match' && (!eq('ruleId', 'ruleId') || !eq('modAction', 'modAction') || !eq('mode', 'mode'))) return false;
  if (t.type === 'event.custom' && !eq('name', 'name')) return false;
  if (!eq('badgeId', 'badgeId') || !eq('questId', 'questId') || !eq('itemId', 'itemId') || !eq('soundId', 'soundId')) return false;
  if (!eq('goalId', 'goalId')) return false;
  const milestone = num('milestone');
  if (milestone !== null && Number(e.data.milestone) !== milestone) return false;
  const minLevel = num('minLevel');
  if (minLevel !== null && Number(e.data.level ?? 0) < minLevel) return false;
  const minMonths = num('minMonths');
  if (minMonths !== null && Number(e.data.months ?? 0) < minMonths) return false;
  const minCount = num('minCount');
  if (minCount !== null && Number(e.data.count ?? 1) < minCount) return false;
  const minViewers = num('minViewers');
  if (minViewers !== null && Number(e.data.viewers ?? 0) < minViewers) return false;
  if (t.type === 'bridge.midi') {
    const cmd = num('command');
    const d1 = num('data1');
    if (cmd !== null && Number(e.data.command) !== cmd) return false;
    if (d1 !== null && Number(e.data.data1) !== d1) return false;
  }
  if (t.type === 'bridge.voice') {
    const phrase = str('phrase').toLowerCase();
    const said = String(e.data.phrase ?? '').toLowerCase().trim();
    const loc = str('location') || 'exact';
    if (!phrase || !(loc === 'exact' ? said === phrase : loc === 'start' ? said.startsWith(phrase) : said.includes(phrase))) return false;
  }
  if (t.type === 'bridge.hotkey' && str('key').toLowerCase() !== String(e.data.key ?? '').toLowerCase()) return false;
  if (t.type === 'bridge.gamepad' && num('button') !== null && Number(e.data.button) !== num('button')) return false;
  if (t.type.startsWith('bridge.os_')) {
    const dev = str('device').toLowerCase();
    if (dev && String(e.data.deviceId ?? '').toLowerCase() !== dev && String(e.data.deviceName ?? '').toLowerCase() !== dev) return false;
    const appFilter = str('app').toLowerCase();
    if (appFilter && !String(e.data.app ?? '').toLowerCase().includes(appFilter)) return false;
    const titleFilter = str('title').toLowerCase();
    if (titleFilter && !String(e.data.title ?? '').toLowerCase().includes(titleFilter)) return false;
  }
  return true;
}

/** Tipi di trigger che possono corrispondere a un evento (prima dei criteri). */
export function triggerTypesFor(e: StreamEvent): string[] {
  return TRIGGER_CATALOG.filter((d) => d.match && (d.match.platform === '*' ? !['system', 'obs', 'bridge', 'webhook'].includes(e.platform) || (e.platform === 'system' && e.test) : d.match.platform === e.platform) && (d.match.type === '*' || d.match.type === e.type)).map((d) => d.type);
}

export interface EngineOptions {
  store: AutomationStore;
  bus: EventBus;
  log: Logger;
  onRun?: (run: ActionRunDto) => void;
  /** Queue Manager comune: ogni coda delle azioni è una sua lane. */
  queues?: QueueManager;
  /** Backpressure per coda (predefinito MAX_QUEUED_PER_QUEUE). */
  maxQueued?: number;
  /** Scheduler unico del server: la ripresa delle esecuzioni ritardate passa da qui. */
  tasks?: TaskScheduler;
  /** Audit log della protezione dai cicli (blocchi e sospensioni). */
  audit?: (e: LoopAuditEntry) => void;
  /** L'esecuzione è sospesa dopo un ripristino? Se non si può leggere deve lanciare: mai «no» nel dubbio. */
  runHeld: (runId: string) => boolean;
  /**
   * Registra la sospensione di un'esecuzione ripresa da un backup (`durable`: al ritorno è su disco). `false`: nessun ripristino a cui
   * attribuirla. Se non riesce deve lanciare. Senza, resta la protezione che il motore ricava dalla riga (vedi `heldByRestore`).
   */
  holdRun?: (h: RunHold, durable: boolean) => boolean;
  /**
   * Ripristini la cui sospensione di questa esecuzione è stata rilasciata, e ripristini che hanno sospeso la consegna di un evento ad
   * Automation (anche se rilasciata). Se non si possono leggere devono lanciare. Senza, nessun rilascio: ogni restrizione resta.
   */
  releasedRestores?: (runId: string) => readonly string[];
  deliveryRestores?: (eventId: string) => readonly string[];
  /** Chiamata quando la protezione sospende (disattiva) un'azione. */
  onSuspend?: (actionId: string) => void;
}

type RunRow = { id: string; action_id: string; args: string; attempt: number; source: string };

/** Sub-action o trigger registrato da un modulo (oltre ai cataloghi condivisi). */
export interface RegisteredDescriptors {
  subActions: SubActionDescriptor[];
  triggers: TriggerDescriptor[];
}

export class AutomationEngine {
  readonly store: AutomationStore;
  readonly bus: EventBus;
  readonly log: Logger;
  private readonly handlers = new Map<string, SubActionHandler>();
  private readonly lanes = new Map<string, Lane<RunRow>>();
  private readonly queueDefs = new Map<string, { blocking: boolean; paused: boolean }>();
  readonly queueManager: QueueManager;
  /** Modificabile (test, o un'impostazione futura). */
  maxQueued: number;
  private readonly rejectLog = new Map<string, { at: number; since: number }>();
  private readonly tempGlobals = new Map<string, unknown>();
  private readonly controllers = new Map<string, AbortController>();
  /** Esecuzioni in corso di cui l'utente ha chiesto l'annullamento, qualunque sia poi l'esito: nessun nuovo tentativo automatico. */
  private readonly cancelRequested = new Set<string>();
  /** Sessioni del debugger in corso: non si ripetono mai, quindi l'annullamento non va registrato nella riga. */
  private readonly debugRuns = new Set<string>();
  /** Identità (valore persistito) delle esecuzioni in corso: gli eventi che producono la portano ai trigger derivati. */
  private readonly actors = new Map<string, string>();
  /**
   * Identità catturata al momento della creazione dell'origine: chi conserva l'oggetto origine (effetti e soundboard lo
   * tengono fino alla riproduzione) la ritrova anche dopo la fine dell'esecuzione. Debole: non trattiene nulla, né cresce.
   */
  private readonly originActors = new WeakMap<StreamForgeOrigin, string>();
  private dueTask: TaskHandle | null = null;
  private readonly tasks: TaskScheduler | null;
  private running = false;
  /** Cooldown delle azioni: ultimo avvio da trigger (globale "id" e per utente "id\u0000utente"). */
  private readonly cooldowns = new Map<string, number>();
  /** Descrittori aggiunti dai moduli (integrazioni, plugin) oltre ai cataloghi condivisi. */
  private readonly extraSub = new Map<string, SubActionDescriptor>();
  private readonly extraTriggers = new Map<string, TriggerDescriptor>();
  private pumping = false;
  private inflight = new Set<Promise<void>>();
  onRun: ((run: ActionRunDto) => void) | null;
  /** Chiamata quando una sub-action modifica i timer (lo scheduler li riprogramma). */
  onTimersChanged: (() => void) | null = null;
  private readonly runHeld: (runId: string) => boolean;
  private readonly holdRun: (h: RunHold, durable: boolean) => boolean;
  private readonly releasedRestores: (runId: string) => readonly string[];
  private readonly deliveryRestores: (eventId: string) => readonly string[];
  /**
   * Esecuzioni riprese da un backup e fermate su un nodo vietato (F4) o dall'arresto del server, dal riconoscimento alla chiusura della
   * riga; se la riga non si riesce a chiudere, fino al riavvio. `unsaved`: la sospensione non è stata scritta.
   */
  private readonly restoreBlocks = new Map<string, { error: Error; reason: RunHold['reason']; unsaved: boolean }>();
  /** Esecuzioni in corso con il contrassegno di ripristino. */
  private readonly restoredRuns = new Set<string>();
  private readonly audit: ((e: LoopAuditEntry) => void) | null;
  private readonly onSuspend: ((actionId: string) => void) | null;
  /** Catene attive: esecuzioni create e livelli a cui ogni azione è comparsa. */
  private readonly roots = new Map<string, { at: number; runs: number; depths: Map<string, Set<number>> }>();
  /** Blocchi per motivo (diagnostica) e stato della deduplicazione dell'audit. */
  private readonly blocked: Record<LoopBlockReason, number> = { self_trigger: 0, own_message: 0, chain_limit: 0, chat_chain_limit: 0, root_budget: 0, loop_detected: 0, own_account_burst: 0 };
  /** Esecuzioni recenti per azione nate da messaggi dell'account collegato senza provenienza riconosciuta. */
  private readonly ownBursts = new Map<string, number[]>();
  private suspendedCount = 0;
  private readonly blockAudit = new Map<string, { at: number; suppressed: number }>();

  constructor(o: EngineOptions) {
    this.store = o.store;
    this.bus = o.bus;
    this.log = o.log.child({ module: 'automation' });
    this.onRun = o.onRun ?? null;
    this.queueManager = o.queues ?? new QueueManager();
    this.maxQueued = o.maxQueued ?? MAX_QUEUED_PER_QUEUE;
    this.tasks = o.tasks ?? null;
    this.runHeld = o.runHeld;
    this.holdRun = o.holdRun ?? (() => false);
    this.releasedRestores = o.releasedRestores ?? (() => []);
    this.deliveryRestores = o.deliveryRestores ?? (() => []);
    this.audit = o.audit ?? null;
    this.onSuspend = o.onSuspend ?? null;
  }

  // --- Registro sub-action ------------------------------------------------
  /**
   * Registra il gestore di una sub-action. I tipi dei cataloghi condivisi hanno già il loro
   * descrittore; un modulo che espone un tipo nuovo passa anche `descriptor` (etichetta,
   * categoria, parametri), così compare nel catalogo, nell'editor e nella validazione.
   */
  register(type: string, h: SubActionHandler, descriptor?: Omit<SubActionDescriptor, 'type'>): void {
    if (this.handlers.has(type)) throw new Error(`Sub-action già registrata: ${type}`);
    if (!descriptor && !SUBACTION_CATALOG.some((d) => d.type === type)) throw new Error(`Sub-action ${type} senza descrittore`);
    this.handlers.set(type, h);
    if (descriptor) this.extraSub.set(type, { ...descriptor, type });
  }
  /** Trigger nuovo esposto da un modulo: corrisponde agli eventi `match` del bus (criteri generici). */
  registerTrigger(d: TriggerDescriptor): void {
    if (TRIGGER_CATALOG.some((t) => t.type === d.type) || this.extraTriggers.has(d.type)) throw new Error(`Trigger già registrato: ${d.type}`);
    this.extraTriggers.set(d.type, d);
  }
  /** Catalogo effettivo: cataloghi condivisi più i descrittori registrati dai moduli attivi. */
  catalog(): { subActions: SubActionDescriptor[]; triggers: TriggerDescriptor[]; available: string[]; unavailable: { prefix: string; reason: string }[] } {
    return { subActions: [...SUBACTION_CATALOG, ...this.extraSub.values()], triggers: [...TRIGGER_CATALOG, ...this.extraTriggers.values()], available: this.registeredTypes(), unavailable: [...this.unavailable] };
  }
  isKnownSubAction(type: string): boolean {
    return this.extraSub.has(type) || SUBACTION_CATALOG.some((d) => d.type === type);
  }
  isKnownTrigger(type: string): boolean {
    return this.extraTriggers.has(type) || TRIGGER_CATALOG.some((d) => d.type === type);
  }
  has(type: string): boolean {
    return this.handlers.has(type);
  }
  registeredTypes(): string[] {
    return [...this.handlers.keys()].sort();
  }
  private readonly unavailable: { prefix: string; reason: string }[] = [];
  /** Sub-action di un modulo disattivato: restano nelle azioni salvate e falliscono con un messaggio chiaro. */
  markUnavailable(prefix: string, reason: string): void {
    this.unavailable.push({ prefix, reason });
  }

  // --- Globali (persistenti nel DB, temporanee in memoria) -----------------
  getGlobal(name: string): unknown {
    return this.tempGlobals.has(name) ? this.tempGlobals.get(name) : this.store.getGlobal(name);
  }
  setGlobal(name: string, value: unknown, persisted: boolean): void {
    const before = this.tempGlobals.has(name) || this.store.getGlobal(name) !== undefined ? stringify(this.getGlobal(name)) : undefined;
    if (persisted) {
      this.tempGlobals.delete(name);
      this.store.setGlobal(name, value);
    } else this.tempGlobals.set(name, value);
    // «Variabile modificata»: solo se il valore cambia. Riscrivere lo stesso valore non è una modifica
    // e non deve riattivare i trigger (era una fonte di cicli, SR-11).
    if (before === stringify(value)) return;
    this.publish({ platform: 'system', type: 'global_changed', data: { name, value: stringify(value), persisted } });
  }
  deleteGlobal(name: string): boolean {
    const a = this.tempGlobals.delete(name);
    const b = this.store.deleteGlobal(name);
    return a || b;
  }
  tempGlobalList(): { name: string; value: unknown }[] {
    return [...this.tempGlobals].map(([name, value]) => ({ name, value }));
  }
  clearTempGlobals(): void {
    this.tempGlobals.clear();
  }

  /**
   * Pubblica un evento interno. Se è in corso un'esecuzione (o un'altra origine di StreamForge),
   * l'evento ne porta la provenienza in `data.__origin`; `origin` la imposta esplicitamente
   * (`null`: nessuna origine).
   */
  publish(e: EventInput, origin?: StreamForgeOrigin | null): void {
    const o = origin === undefined ? this.activeOrigin() : origin;
    // `__actor` lo imposta solo il server: un payload (es. `core.trigger_custom_event`) non può né portarlo né cancellarlo.
    const data: Record<string, unknown> = { ...(e.data ?? {}) };
    // Lo stesso vale per `__origin`: senza un'origine attiva il payload non può dichiararne una.
    delete data.__actor;
    delete data.__origin;
    if (o?.source === 'action' && o.runId) data.__actor = this.originActors.get(o) ?? this.actors.get(o.runId) ?? ACTOR_UNVERIFIED;
    if (o) data.__origin = o;
    // Il contrassegno viene solo dall'elaborazione in corso, mai dal payload. Un'origine non lo sostituisce: se ci sono entrambi, restano
    // entrambi. `null` dichiara un evento indipendente.
    delete data[RESTORED_ARG];
    const r = origin === null ? undefined : currentRestriction();
    if (r && carriesRestriction(e)) data[RESTORED_ARG] = r.stored;
    this.emit(e, data);
  }
  /** Scatto di un timer o di una pianificazione: nessuna origine (E4-29 non si pone), solo la restrizione salvata con il timer. */
  publishScheduled(e: EventInput, restored: RestoreMark | null): void {
    this.emit(e, restored ? { ...e.data, [RESTORED_ARG]: restored.stored } : { ...e.data });
  }
  private emit(e: EventInput, data: Record<string, unknown>): void {
    try {
      this.bus.publish({ ...e, data });
    } catch (err) {
      this.log.warn({ err }, 'Evento interno rifiutato');
    }
  }

  /**
   * Ripubblica un evento con la provenienza ORIGINALE salvata da un'operazione (Step 4.5.7b): catena, radice e autorità
   * di chi l'aveva avviata, non quelle della run di replay (che con un requeue amministrativo ha la catena azzerata).
   * Restano della run corrente solo `runId` e `actionId`. Fuori da un'esecuzione attiva è una `publish` normale.
   * `actor` non valido → «non verificata»: una provenienza non verificabile non acquisisce mai più autorità.
   */
  publishAs(e: EventInput, prov: { chain: number; root: string; actor: string }): void {
    const base = this.activeOrigin();
    if (base?.source !== 'action' || !base.runId) return this.publish(e);
    const origin: StreamForgeOrigin = { ...base, chain: Math.min(Math.max(0, Math.trunc(prov.chain)), MAX_CHAIN + 1), root: prov.root };
    this.originActors.set(origin, validActor(prov.actor) ? prov.actor : ACTOR_UNVERIFIED);
    this.publish(e, origin);
  }

  /** Origine corrente, se appartiene a un'esecuzione ancora attiva (o non è di un'esecuzione). */
  activeOrigin(): StreamForgeOrigin | undefined {
    const o = currentOrigin();
    if (o?.source === 'action' && o.runId && !this.controllers.has(o.runId)) return undefined;
    return o;
  }

  // --- Protezione dai cicli (SR-02) -----------------------------------------
  /** Motivo per cui un evento con origine non deve avviare l'azione `a` dal trigger `t`, o null. */
  private loopGuard(o: StreamForgeOrigin, a: ActionDef, t: TriggerDef, e: StreamEvent): LoopBlockReason | null {
    const chain = o.chain + 1;
    if (o.actionId && o.actionId === a.id) return 'self_trigger';
    if (CHAT_EVENTS.has(e.type) && t.criteria.includeOwnMessages !== true) return 'own_message';
    if (chain > MAX_CHAIN) return 'chain_limit';
    if (CHAT_DERIVED.has(e.type) && chain > MAX_CHAT_CHAIN) return 'chat_chain_limit';
    const r = this.roots.get(o.root);
    if (r) {
      if (r.runs >= ROOT_BUDGET) return 'root_budget';
      const d = r.depths.get(a.id);
      if (d && !d.has(chain) && d.size + 1 >= LOOP_DEPTHS) return 'loop_detected';
    }
    return null;
  }

  private noteRun(root: string, actionId: string, chain: number, count: boolean): void {
    const t = Date.now();
    let r = this.roots.get(root);
    if (!r) {
      if (this.roots.size >= ROOT_PRUNE_AT) for (const [k, v] of this.roots) if (t - v.at > ROOT_TTL_MS) this.roots.delete(k);
      if (this.roots.size >= ROOT_PRUNE_AT) this.roots.delete(this.roots.keys().next().value!);
      r = { at: t, runs: 0, depths: new Map() };
      this.roots.set(root, r);
    }
    r.at = t;
    if (count) r.runs++;
    let d = r.depths.get(actionId);
    if (!d) r.depths.set(actionId, (d = new Set()));
    d.add(chain);
  }

  /** Rete di sicurezza: troppe esecuzioni da messaggi dell'account collegato non riconosciuti come propri. */
  private ownBurst(a: ActionDef, e: StreamEvent): boolean {
    if (!CHAT_DERIVED.has(e.type) || e.test || !Array.isArray(e.data.roles) || !e.data.roles.includes('broadcaster')) return false;
    const now = Date.now();
    const list = (this.ownBursts.get(a.id) ?? []).filter((t) => now - t < OWN_BURST_MS);
    if (list.length >= OWN_BURST_MAX) {
      this.ownBursts.set(a.id, list);
      return true;
    }
    list.push(now);
    this.ownBursts.set(a.id, list);
    if (this.ownBursts.size > 1000) for (const [k, v] of this.ownBursts) if (!v.length || now - v[v.length - 1]! >= OWN_BURST_MS) this.ownBursts.delete(k);
    return false;
  }

  private onBlocked(reason: LoopBlockReason, a: ActionDef, t: TriggerDef, e: StreamEvent, o: StreamForgeOrigin | null): void {
    this.blocked[reason]++;
    const details = { reason, actionName: a.name, triggerType: t.type, eventType: e.type, platform: e.platform, chain: o ? o.chain + 1 : null, originAction: o?.actionId ?? null, originSource: o?.source ?? null };
    // Ciclo riconosciuto: l'azione responsabile viene sospesa (disattivata), non cancellata.
    if ((reason === 'loop_detected' || reason === 'own_account_burst') && a.enabled && this.store.setActionEnabled(a.id, false)) {
      this.suspendedCount++;
      this.log.warn({ action: a.name, actionId: a.id, ...details }, 'Ciclo di automazione rilevato: azione sospesa');
      this.audit?.({ action: 'automation.loop_suspended', target: a.id, details });
      this.onSuspend?.(a.id);
    }
    const key = `${a.id}\u0000${reason}`;
    const now = Date.now();
    const w = this.blockAudit.get(key);
    if (w && now - w.at < BLOCK_AUDIT_MS) {
      w.suppressed++;
      return;
    }
    if (this.blockAudit.size >= COOLDOWN_PRUNE_AT) for (const [k, v] of this.blockAudit) if (now - v.at >= BLOCK_AUDIT_MS) this.blockAudit.delete(k);
    this.blockAudit.set(key, { at: now, suppressed: 0 });
    this.log.warn({ action: a.name, actionId: a.id, ...details, suppressedSinceLast: w?.suppressed ?? 0 }, 'Esecuzione bloccata dalla protezione dai cicli');
    this.audit?.({ action: 'automation.loop_blocked', target: a.id, details: { ...details, suppressedSinceLast: w?.suppressed ?? 0 } });
  }

  /** Diagnostica della protezione dai cicli. */
  loopGuardStats(): { blocked: Record<LoopBlockReason, number>; suspended: number; activeChains: number } {
    return { blocked: { ...this.blocked }, suspended: this.suspendedCount, activeChains: this.roots.size };
  }

  // --- Trigger ------------------------------------------------------------
  /**
   * Gestore del sottoscrittore durevole: idempotente (esecuzioni deduplicate per evento+trigger).
   * `restored`: la restrizione di questo evento, se chi chiama l'ha già letta (`restrictionOf`); altrimenti si legge qui, se serve.
   */
  handleEvent(ev: StreamEvent, extra: Record<string, unknown> = {}, restored?: RestoreMark | null): number {
    const e = Object.keys(extra).length ? { ...ev, data: { ...ev.data, ...extra } } : ev;
    const types = [...triggerTypesFor(e), ...this.extraTriggerTypesFor(e)];
    if (!types.length) return 0;
    let created = 0;
    const origin = readOrigin(e.data);
    if (origin?.actionId) this.noteRun(origin.root, origin.actionId, origin.chain, false);
    for (const t of this.store.triggersOfTypes(types)) {
      if (!triggerMatches(t, e)) continue;
      const a = this.store.action(t.actionId);
      if (!a || !a.enabled || a.kind === 'macro') continue;
      if (origin) {
        const reason = this.loopGuard(origin, a, t, e);
        if (reason) {
          this.onBlocked(reason, a, t, e, origin);
          continue;
        }
      } else if (this.ownBurst(a, e)) {
        this.onBlocked('own_account_burst', a, t, e, null);
        continue;
      }
      // Una sola lettura per evento, prima di qualunque effetto: se fallisce non parte nessuna azione e il bus riprova la consegna.
      if (restored === undefined) restored = mergeRestoreMarks(this.restrictionOf(e, origin), this.redelivered(e));
      if (!this.passCooldown(a, e.user?.login ?? '')) continue;
      // La catena prosegue da quella dell'origine; un evento esterno ne inizia una nuova.
      const chain = origin ? origin.chain + 1 : 0;
      const root = origin?.root ?? `event:${e.id}`;
      const id = this.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source: `event:${e.id}:${t.id}`, args: { ...eventArgs(e), triggerId: t.id, triggerType: t.type, [CHAIN_ARG]: chain, [ROOT_ARG]: root, [ACTOR_ARG]: this.identityOf(e, origin), [EVENT_REF_ARG]: { eventId: e.id } }, priority: a.priority }, restored);
      if (id) {
        created++;
        if (origin) this.noteRun(root, a.id, chain, true);
      }
    }
    if (created) this.pump();
    return created;
  }

  /**
   * Restrizione di un evento: quella dell'esecuzione che l'ha prodotto o, per gli eventi che Community e Creator derivano da un altro
   * evento, quella salvata alla pubblicazione (E4-18). Se ci sono entrambe si uniscono (E4-29): nessuna delle due si perde.
   */
  restrictionOf(e: StreamEvent, origin: StreamForgeOrigin | null = readOrigin(e.data)): RestoreMark | null {
    return mergeRestoreMarks(this.restoredFrom(origin), mayBeRestricted(e) ? readRestoreMark(e.data) : this.restoredTick(e));
  }
  /**
   * Riscatto la cui consegna ad Automation è stata sospesa da un ripristino e poi rilasciata e ripetuta da un operatore (4.6.3): le azioni
   * partono, ma non rifanno gli effetti sul riscatto, che ha un recupero proprio. Rilasciare una sospensione non dà quell'autorità.
   */
  private redelivered(e: StreamEvent): RestoreMark | null {
    if (e.platform !== 'twitch' || e.type !== 'channel_points') return null;
    return this.deliveryRestores(e.id).reduce<RestoreMark | null>(addRestore, null);
  }
  /** Scatto di una pianificazione rimasto in attesa nel backup: vale solo il contrassegno nella riga salvata, che scrive solo la finalizzazione. */
  private restoredTick(e: StreamEvent): RestoreMark | null {
    if (e.platform !== 'system' || e.type !== 'schedule' || !(RESTORED_ARG in e.data)) return null;
    const saved = this.bus.getEvent(e.id);
    return saved?.platform === 'system' && saved.type === 'schedule' ? readRestoreMark(saved.data) : null;
  }

  /**
   * Elabora un evento in un altro modulo: ciò che `fn` pubblica ne eredita la restrizione. Si legge prima di chiamare `fn`: se la lettura
   * fallisce non è stato scritto né consumato nulla e il bus riprova la consegna. Vale per questo solo evento, non per lo stato che lascia.
   */
  continueEvent(e: StreamEvent, fn: () => void): void {
    withRestriction(this.restrictionOf(e), fn);
  }

  /**
   * Contrassegno di ripristino da trasferire a ciò che un evento avvia (E4-15): quello dell'esecuzione che l'ha prodotto, letto dalla
   * sua riga. L'origine la scrive solo il server; gli argomenti e il resto dell'evento non contano. Limita e basta: identità, evento
   * di avvio e catena non cambiano. Se la riga non c'è più non si può sapere, e il contrassegno è incompleto. Un errore di lettura si
   * propaga: non significa né «assente» né «libera». Senza un'esecuzione d'origine l'evento è indipendente.
   */
  private restoredFrom(origin: StreamForgeOrigin | null): RestoreMark | null {
    if (!origin || (origin.source !== 'action' && !origin.runId)) return null;
    const from = origin.runId ? this.store.runRaw(origin.runId) : null;
    return readRestoreMark(from ? from.args : { [RESTORED_ARG]: { v: 1, ids: [], incomplete: true } });
  }

  /**
   * Identità con cui parte l'esecuzione creata da un evento (valore di `__actor`):
   * - evento prodotto da un'esecuzione (`__origin` di un'azione): quella dell'esecuzione che l'ha prodotto, trasportata dal
   *   server in `data.__actor`; se manca (evento di una versione precedente) resta «non verificata», mai amministrativa;
   * - altrimenti lo spettatore dell'evento (piattaforma + login), oppure, senza spettatore (timer, pianificazione, evento
   *   di sistema o dell'API autenticata), amministrativa: non c'è nessuno da cui limitarsi.
   * Non si usa mai l'utente del payload di un evento derivato.
   */
  private identityOf(e: StreamEvent, origin: StreamForgeOrigin | null): string {
    if (origin?.source === 'action') return validActor(e.data?.__actor) ? (e.data!.__actor as string) : ACTOR_UNVERIFIED;
    // `community_item_used` senza origine di un'esecuzione = consumo per conto dell'utente da parte di un operatore (API):
    // né lo spettatore proprietario né l'operatore sono provati dall'evento. Conservativo: «non verificata», mai amministrativa (D-68).
    if (e.platform === 'system' && e.type === 'community_item_used') return ACTOR_UNVERIFIED;
    const viewer = eventActor(e);
    if (viewer) return viewer;
    // Senza spettatore e senza origine: amministrativa solo se la provenienza è interna o autenticata (sistema, timer,
    // pianificazioni, API autenticata, dispositivi abbinati, software locale). Piattaforme esterne, webhook e plugin possono
    // portare testo scelto da uno spettatore (donazione anonima, payload di terzi): non provano l'amministratore.
    // Gli eventi che nascono sempre da un'esecuzione (`effect_played`, `soundboard_played`) senza origine l'hanno persa.
    if (e.platform === 'system' && DERIVED_TYPES.has(e.type)) return ACTOR_UNVERIFIED;
    return TRUSTED_PLATFORMS.has(e.platform) ? ACTOR_ADMIN : ACTOR_UNVERIFIED;
  }

  /**
   * L'esecuzione è sospesa dopo un ripristino (D-93), o è la riesecuzione o il nuovo tentativo di una sospesa: lo stesso lavoro con un
   * altro id. Il legame è `source`, scritto dal server. Un'azione accodata (`action:`) è un altro lavoro: conta solo la sua sospensione.
   * Un errore di lettura si propaga.
   *
   * Vale come sospesa anche un'esecuzione con il contrassegno di ripristino, partita e finita `interrupted`: ci arriva solo chi è stato
   * fermato su un nodo vietato o dall'arresto del server, o trovato in corso all'avvio. Così resta protetta anche quando la sospensione non è attribuibile a un
   * ripristino, o la sua scrittura non è riuscita. Vale anche se una riga già partita torna in coda: il motore non lo fa mai (un nuovo
   * tentativo è un'altra riga), quindi non deve ripartire.
   *
   * Solo questa protezione ricavata dalla riga cade quando un operatore ha rilasciato **ogni** ripristino del contrassegno per questa
   * esecuzione (4.6.3): mai se il contrassegno non è leggibile per intero. Il contrassegno resta: chi la ripete non raggiunge i nodi vietati.
   */
  private heldByRestore(runId: string): boolean {
    return this.restoreBlockOf(runId) !== null;
  }
  /** Esecuzione che impedisce di ripetere `runId`: lei stessa o una precedente della stessa catena. */
  restoreBlockOf(runId: string): string | null {
    const seen = new Set<string>();
    let id: string | undefined = runId;
    while (id !== undefined && !seen.has(id)) {
      if (this.runHeld(id) || this.restoreBlocks.has(id)) return id;
      const raw = this.store.runRaw(id);
      const mark = raw && readRestoreMark(raw.args);
      if (mark) {
        const r = this.store.run(id, false);
        if (r?.startedAt != null && (r.status === 'queued' || (r.status === 'interrupted' && this.unreleased(id, mark).length > 0))) return id;
      }
      seen.add(id);
      const replay = raw?.source.startsWith('debug:') ? raw.args[REPLAY_ARG] : undefined;
      id = typeof replay === 'string' ? replay : /^(?:requeue|retry|run_real):(.+)$/.exec(raw?.source ?? '')?.[1];
    }
    return null;
  }
  /** Ripristini del contrassegno non ancora rilasciati; se non è leggibile per intero non se ne può rilasciare nessuno. */
  private unreleased(runId: string, mark: RestoreMark): readonly string[] {
    if (mark.state !== 'valid') return mark.ids.length ? mark.ids : ['?'];
    const released = new Set(this.releasedRestores(runId));
    return mark.ids.filter((id) => !released.has(id));
  }

  /** Per chi parte da solo (code, nuovi tentativi): se non si può sapere non parte nulla, e resta nel log. */
  private holdState(runId: string): 'free' | 'held' | 'unknown' {
    try {
      return this.heldByRestore(runId) ? 'held' : 'free';
    } catch (err) {
      this.log.error({ err, runId }, 'Sospensione non verificabile: esecuzione non avviata');
      return 'unknown';
    }
  }

  /**
   * Rifiuta (`restore_hold`) di far nascere un'altra esecuzione, anche simulata, da una sospesa. Va chiamata prima di creare qualunque
   * cosa, senza attese in mezzo.
   */
  refuseHeld(runId: string): void {
    if (this.heldByRestore(runId)) throw new RunReplayError('restore_hold', 'Esecuzione sospesa dopo il ripristino di un backup: non può essere ripetuta né simulata');
  }

  /**
   * Requeue amministrativo di un'esecuzione esistente: la nuova esecuzione conserva l'identità di quella originaria
   * (spettatore, amministrativa o non verificata); richiederlo non la rende amministrativa. Una run senza `__actor`
   * (storica) segue la regola dell'avvio: manuale/API → amministrativa, altrimenti non verificata.
   * Solo esecuzioni con effetti reali: una simulazione o una modalità sconosciuta non entra mai nelle code da qui (`runReal` è
   * la richiesta esplicita), qualunque sia il chiamante.
   */
  requeue(runId: string): string | null {
    const r = this.store.run(runId, false);
    const raw = this.store.runRaw(runId);
    if (!r || !raw) return null;
    this.refuseHeld(r.id);
    if (r.mode !== 'real') throw r.mode === 'simulated' ? new RunReplayError('simulated_run', 'Esecuzione simulata: non può essere accodata con effetti reali') : new RunReplayError('unknown_mode', 'Modalità dell’esecuzione sconosciuta: scegli esplicitamente come rieseguirla');
    const { actor, ref } = this.carriedIdentity(r.id, raw);
    return this.enqueue(r.actionId, r.args ?? {}, `requeue:${r.id}`, undefined, actor, ref, readRestoreMark(raw.args));
  }

  /**
   * Passaggio esplicito agli effetti reali di un'esecuzione simulata o di modalità sconosciuta, già conclusa: nuova esecuzione
   * indipendente nella coda dell'azione (versione attuale), con chiave, catena e decisioni proprie. `record` riceve l'id della nuova
   * esecuzione nella stessa transazione che la crea: se fallisce non resta nulla e nulla parte.
   */
  runReal(runId: string, record: (newRunId: string) => void): string | null {
    const r = this.store.run(runId, false);
    const raw = this.store.runRaw(runId);
    if (!r || !raw) return null;
    this.refuseHeld(r.id);
    if (r.mode === 'real') throw new RunReplayError('already_real', 'L’esecuzione aveva già effetti reali: usa Riesegui');
    if (r.status === 'queued' || r.status === 'running') throw new RunReplayError('run_not_finished', 'Esecuzione non ancora conclusa');
    const { actor, ref } = this.carriedIdentity(r.id, raw);
    const id = this.store.transaction(() => {
      const created = this.createDirect(r.actionId, r.args ?? {}, `run_real:${r.id}`, undefined, actor, ref, readRestoreMark(raw.args));
      if (!created) throw new RunReplayError('action_missing', 'Azione non più disponibile');
      record(created);
      return created;
    });
    this.pump();
    return id;
  }

  /** Identità ed evento di avvio che una nuova esecuzione riprende da quella originaria. */
  private carriedIdentity(id: string, raw: { source: string; args: Record<string, unknown> }): { actor: string; ref: EventRef | null } {
    const actor = ACTOR_ARG in raw.args ? encodeActor(decodeActor(raw.args[ACTOR_ARG])) : /^(manual|api|debug):/.test(raw.source) ? ACTOR_ADMIN : ACTOR_UNVERIFIED;
    // Anche l'evento di avvio resta quello della run originaria; se non è verificabile non lo diventa (e non diventa un avvio diretto).
    // Una run conclusa ha già la prima esecuzione nel riferimento; in una non conclusa gli argomenti sono ancora quelli del server.
    const key = EVENT_REF_ARG in raw.args ? raw.args[RUN_KEY_ARG] : undefined;
    // Una sessione del debugger non ha mai un evento: un riferimento in una riga di una versione precedente non è del motore.
    const ref = raw.source.startsWith('debug:') ? { eventId: null, runId: id } : readEventRef(raw.args, raw.source, typeof key === 'string' && key ? key : id);
    return { actor, ref };
  }

  /**
   * Esecuzione manuale o da API (Do Action). `actor`: identità trasportata da una run esistente (requeue, riscatto); senza, amministrativa.
   * `ref`: evento di avvio trasportato da un requeue. Senza, non si scrive nulla e decide `source`: avvio diretto se è uno di quelli
   * noti, altrimenti non verificabile. Mai preso dagli argomenti. `restored`: contrassegno di ripristino della run ripresa.
   */
  enqueue(actionId: string, args: Record<string, unknown>, source: string, priority?: number, actor?: string, ref?: EventRef | null, restored?: RestoreMark | null): string | null {
    const id = this.createDirect(actionId, args, source, priority, actor, ref, restored);
    this.pump();
    return id;
  }

  /** Riga di un avvio diretto, senza avviare le code. */
  private createDirect(actionId: string, args: Record<string, unknown>, source: string, priority?: number, actor?: string, ref?: EventRef | null, restored?: RestoreMark | null): string | null {
    const a = this.store.action(actionId);
    if (!a) return null;
    // Avvio manuale o da API: catena nuova. Le chiavi riservate (`__chain`, `__root`, `__origin`) non arrivano dall'esterno.
    return this.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source, args: { ...stripReserved(args), [ACTOR_ARG]: validActor(actor) ? actor : ACTOR_ADMIN, ...(ref ? { [EVENT_REF_ARG]: ref } : {}) }, priority: priority ?? a.priority }, restored);
  }

  /** Tipi di trigger registrati dai moduli che corrispondono all'evento. */
  private extraTriggerTypesFor(e: StreamEvent): string[] {
    if (!this.extraTriggers.size) return [];
    return [...this.extraTriggers.values()].filter((d) => d.match && (d.match.platform === '*' || d.match.platform === e.platform) && (d.match.type === '*' || d.match.type === e.type)).map((d) => d.type);
  }

  /**
   * Cooldown dell'azione (solo esecuzioni da trigger; i test manuali passano sempre).
   * Un'esecuzione saltata non è una perdita: è il comportamento configurato. Si conta nella lane
   * della coda (`skipped`, diagnostica) e non si scrive nella cronologia, che altrimenti un cooldown riempirebbe.
   */
  private passCooldown(a: ActionDef, user: string): boolean {
    const g = a.cooldownSec ?? 0;
    const u = a.userCooldownSec ?? 0;
    if (g <= 0 && (u <= 0 || !user)) return true;
    const t = Date.now();
    const uk = `${a.id}\u0000${user.toLowerCase()}`;
    if ((g > 0 && t - (this.cooldowns.get(a.id) ?? -Infinity) < g * 1000) || (u > 0 && user && t - (this.cooldowns.get(uk) ?? -Infinity) < u * 1000)) {
      this.laneFor(a.queueId).counters.skipped++;
      return false;
    }
    if (this.cooldowns.size >= COOLDOWN_PRUNE_AT) {
      // Pulizia: restano solo le voci che possono ancora bloccare (cooldown massimo 24 h).
      for (const [k, at] of this.cooldowns) if (t - at > 86_400_000) this.cooldowns.delete(k);
    }
    if (g > 0) this.cooldowns.set(a.id, t);
    if (u > 0 && user) this.cooldowns.set(uk, t);
    return true;
  }

  /** Crea un'esecuzione in coda con backpressure: coda piena → esecuzione registrata come fallita. */
  private createRun(r: { actionId: string; actionName: string; queueId: string; source: string; args: Record<string, unknown>; priority?: number }, restored?: RestoreMark | null): string | null {
    // Una nuova esecuzione (evento, avvio manuale o API) ha sempre una chiave propria. Il contrassegno arriva solo da `restored`.
    r = { ...r, args: { ...withoutRunState(r.args), ...(restored ? { [RESTORED_ARG]: restored.stored } : {}) } };
    if (this.store.pendingCount(r.queueId) >= this.maxQueued) {
      const id = this.store.createRun({ ...r, status: 'failed' });
      if (id) {
        this.store.finishRun(id, 'failed', { error: `Coda piena (${this.maxQueued} esecuzioni in attesa): esecuzione non accodata`, steps: 0, log: [] });
        // Contatore sempre presente (la lane si crea se serve) e log limitato: una riga subito,
        // poi al massimo una al minuto per coda con il numero di rifiuti nel frattempo.
        this.laneFor(r.queueId).counters.rejected++;
        const now = Date.now();
        const w = this.rejectLog.get(r.queueId) ?? { at: 0, since: 0 };
        w.since++;
        if (now - w.at >= 60_000) {
          this.log.warn({ queue: r.queueId, action: r.actionName, limit: this.maxQueued, rejected: w.since }, 'Coda delle azioni piena: esecuzioni rifiutate e registrate come fallite');
          w.at = now;
          w.since = 0;
        }
        this.rejectLog.set(r.queueId, w);
      }
      return id;
    }
    return this.store.createRun(r);
  }

  /**
   * Esecuzione del debugger: nella cronologia come le altre, ma fuori dalle code (non le blocca). La modalità è nella riga da subito,
   * così resta nota anche se il server si ferma prima della fine; senza `mode` la riga risulta di modalità sconosciuta.
   * `replayOf`: esecuzione che la sessione ripete; il contrassegno di ripristino si copia dalla sua riga, mai dagli argomenti. Il legame
   * resta nella riga (E4-12): non dipende dall'audit, che scade.
   */
  createDebugRun(a: ActionDef, args: Record<string, unknown>, user: string, mode?: 'simulated' | 'real', replayOf?: string): string {
    const from = replayOf === undefined ? undefined : this.store.runRaw(replayOf);
    if (from === null) throw new Error('Esecuzione da ripetere non trovata');
    const restored = from && readRestoreMark(from.args);
    const id = this.store.createRun({ actionId: a.id, actionName: a.name, queueId: DEBUG_QUEUE_ID, source: `debug:${user}`, args: { ...stripReserved(args), ...(mode ? { [EXECUTION_MODE_ARG]: mode } : {}), ...(restored ? { [RESTORED_ARG]: restored.stored } : {}), ...(from ? { [REPLAY_ARG]: replayOf } : {}) }, status: 'running', priority: a.priority });
    if (!id) throw new Error('Esecuzione di debug non creata');
    this.store.markRunning(id);
    return id;
  }

  // --- Queue manager ------------------------------------------------------
  start(): void {
    this.running = true;
    for (const r of this.recoverRunning()) {
      // Sospesa dopo un ripristino ma di nuovo in corso, o non verificabile: resta interrotta, nessun nuovo tentativo.
      const hold = this.holdState(r.id);
      if (hold === 'held') this.stopHeld(r.id);
      if (hold !== 'free') continue;
      if (this.holdIfSimulated(r, true)) continue;
      // Annullata dall'utente prima che il server si fermasse: nessun nuovo tentativo (P14). La prova resta nella riga.
      if (r.args.includes(CANCEL_ARG) && (JSON.parse(r.args) as Record<string, unknown>)[CANCEL_ARG] === true) {
        this.store.holdRun(r.id, 'Interrotta dal riavvio del server e non ripresa: annullamento già richiesto dall’utente');
        continue;
      }
      const a = this.store.action(r.action_id);
      // Un'azione interrotta a metà viene ripetuta solo se prevede nuovi tentativi (azioni idempotenti).
      // Le sessioni del debugger non si ripetono mai da sole.
      if (a && r.attempt < a.maxAttempts && !r.source.startsWith('debug:')) {
        const args = JSON.parse(r.args) as Record<string, unknown>;
        // Stessa chiave del primo tentativo: un'esecuzione interrotta non ripete accrediti già registrati.
        if (typeof args[RUN_KEY_ARG] !== 'string') args[RUN_KEY_ARG] = r.id;
        // `source` diventa `retry:`: il riferimento va scritto prima che si perda quello di un avvio diretto.
        const ref = readEventRef(args, r.source, args[RUN_KEY_ARG] as string);
        if (ref) args[EVENT_REF_ARG] = ref;
        this.store.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source: `retry:${r.id}`, args, attempt: r.attempt + 1, priority: a.priority });
      }
    }
    // Prima della pulizia, che può eliminare l'esecuzione originale; vale anche per le code in pausa.
    for (const r of this.store.queuedDerived()) {
      if (this.holdState(r.id) === 'held') this.stopHeld(r.id);
      else this.holdIfSimulated(r);
    }
    this.store.pruneRuns(HISTORY_MS, AUTOMATION_SUBSCRIBER);
    this.store.pruneDeletedVersions();
    this.pump();
  }

  /**
   * Fino alla 0.3.0 Riesegui accodava una simulazione con effetti reali. Se una di quelle esecuzioni (o ciò che ne deriva) è ancora in
   * coda, o è stata interrotta, dopo l'aggiornamento non parte e non riprende: resta nella cronologia come «interrotta», e solo una
   * richiesta esplicita può avviarla. Il controllo è all'avvio e prima di ogni partenza, perché un evento già in viaggio può creare
   * una riga dopo l'avvio. Vero se l'esecuzione è stata sospesa.
   */
  private holdIfSimulated(r: RunRow, started = false): boolean {
    if (!/^(requeue|retry|action):/.test(r.source) && !r.args.includes('"__root":"run:')) return false;
    const from = this.store.simulationOrigin(r.id);
    if (!from) return false;
    const why = from.mode === 'simulated' ? 'deriva dal Riesegui di una simulazione' : 'deriva dal Riesegui di una sessione del debugger di modalità sconosciuta';
    this.store.holdRun(r.id, started ? `Interrotta dal riavvio del server e non ripresa: ${why}` : `Sospesa, mai avviata: ${why}. Per avviarla serve una richiesta esplicita`);
    this.log.warn({ runId: r.id, actionId: r.action_id, originalRunId: from.runId, originalMode: from.mode }, 'Esecuzione derivata da una simulazione: sospesa');
    try {
      this.audit?.({ action: 'automation.simulation_held', target: r.id, details: { actionId: r.action_id, originalRunId: from.runId, originalMode: from.mode, started } });
    } catch (err) {
      // La sospensione vale comunque: senza audit resta nella cronologia e nel log.
      this.log.error({ err, runId: r.id }, 'Audit della sospensione non scritto');
    }
    const dto = this.onRun ? this.store.run(r.id, false) : null;
    if (dto) this.onRun?.(dto);
    return true;
  }

  /**
   * Esecuzioni trovate in corso all'avvio, ora `interrupted`; restituisce solo quelle che il chiamante può valutare per un nuovo tentativo.
   * Una ripresa da un backup non riparte mai da sola (E4-9): si sospende nella stessa transazione che la interrompe. Se la sospensione non
   * si può scrivere resta comunque ferma, con il suo contrassegno, e `heldByRestore` la protegge.
   */
  private recoverRunning(): RunRow[] {
    let marked: string[] = [];
    const recover = (hold: boolean): RunRow[] => {
      marked = [];
      return this.store.recoverInterrupted().filter((r) => {
        const mark = readRestoreMark(JSON.parse(r.args) as Record<string, unknown>);
        if (!mark) return true;
        marked.push(r.id);
        try {
          // Già sospesa: il motivo resta quello (un blocco F4 accertato non diventa un'interruzione indeterminata).
          if (this.runHeld(r.id)) this.store.holdRun(r.id, heldReason(this.store.run(r.id, false)?.error ?? null));
          else {
            this.store.holdRun(r.id, INTERRUPTED_AFTER_RESTORE);
            if (hold && !this.holdRun(this.runHoldOf(r.id, mark, 'run_interrupted'), false)) this.log.warn({ runId: r.id }, 'Sospensione non attribuibile a un ripristino: l’esecuzione resta ferma per il suo contrassegno');
          }
        } catch (err) {
          this.log.error({ err, runId: r.id }, 'Sospensione di un’esecuzione ripresa da un backup non registrata: resta ferma');
        }
        return false;
      });
    };
    let rows: RunRow[];
    try {
      rows = this.store.transaction(() => recover(true));
    } catch (err) {
      this.log.error({ err }, 'Recupero all’avvio annullato: si ripete senza registrare sospensioni');
      rows = recover(false);
    }
    for (const id of marked) {
      this.log.warn({ runId: id }, 'Esecuzione ripresa da un backup trovata in corso: non riparte');
      const dto = this.onRun ? this.store.run(id, false) : null;
      if (dto) this.onRun?.(dto);
    }
    return rows;
  }

  /** Sospensione di un'esecuzione ripresa da un backup che era in corso. */
  private runHoldOf(runId: string, mark: RestoreMark, reason: RunHold['reason']): RunHold {
    const r = this.store.run(runId, false);
    const cancelRequested = this.store.runRaw(runId)?.args[CANCEL_ARG] === true;
    return { runId, restoreIds: mark.ids, reason, previous: { status: 'running', attempt: r?.attempt ?? null, startedAt: r?.startedAt ?? null, mode: r?.mode ?? null, cancelRequested } };
  }

  /**
   * Un'esecuzione ripresa da un backup sta per eseguire un nodo vietato (F4): prima si registra la sospensione su disco, poi si ferma tutto
   * il lavoro. Vale anche se la scrittura non riesce. La riga resta in corso finché i nodi già avviati non sono finiti.
   */
  private blockRestored(ctx: RunCtx, mark: RestoreMark, node: SubActionNode): RestoreBlock {
    const block = { error: new RestoreBlock(node.type), reason: 'run_blocked' as const, unsaved: false };
    this.restoreBlocks.set(ctx.runId, block);
    try {
      if (!this.holdRun(this.runHoldOf(ctx.runId, mark, block.reason), true)) this.log.warn({ runId: ctx.runId }, 'Sospensione non attribuibile a un ripristino: l’esecuzione resta ferma per il suo contrassegno');
    } catch (err) {
      block.unsaved = true;
      this.log.error({ err, runId: ctx.runId }, 'Sospensione di un’esecuzione ripresa da un backup non registrata: si ferma comunque');
    }
    this.controllers.get(ctx.runId)?.abort(block.error);
    return block.error;
  }

  /**
   * Chiude la riga di un'esecuzione ripresa da un backup e fermata, da `blockRestored` o dall'arresto del server. Se la sospensione manca
   * (nel secondo caso sempre: prima di qui l'esecuzione poteva ancora finire) si registra su disco, poi insieme alla chiusura
   * ma senza quella garanzia; se non si può, la riga si chiude comunque. Se nemmeno questo riesce resta in corso: qui è protetta in
   * memoria, e il prossimo avvio la sospende. Una chiusura persa per mancanza di corrente riporta allo stesso caso.
   */
  private closeBlocked(ctx: RunCtx, { reason, unsaved }: { reason: RunHold['reason']; unsaved: boolean }, finish: () => void): void {
    const { runId } = ctx;
    const mark = ctx.idem.restored;
    try {
      let closed = false;
      if (unsaved && mark) {
        const hold = () => this.runHoldOf(runId, mark, reason);
        try {
          if (!this.holdRun(hold(), true)) this.log.warn({ runId }, 'Sospensione non attribuibile a un ripristino: l’esecuzione resta ferma per il suo contrassegno');
        } catch {
          try {
            this.store.transaction(() => {
              this.holdRun(hold(), false);
              finish();
            });
            closed = true;
            this.log.warn({ runId }, 'Sospensione registrata con la chiusura, senza la conferma del disco');
          } catch (err) {
            this.log.error({ err, runId }, 'Sospensione di un’esecuzione ripresa da un backup non registrata nemmeno alla chiusura');
          }
        }
      }
      if (!closed) finish();
      this.restoreBlocks.delete(runId);
    } catch (err) {
      this.log.error({ err, runId }, 'Esecuzione fermata dopo un ripristino, ma la riga non è stata chiusa: resta sospesa e non riparte');
    }
  }

  /** Riporta ferma un'esecuzione sospesa trovata in coda o in corso. Argomenti, tentativi e sospensione non cambiano. */
  private stopHeld(id: string): void {
    this.store.holdRun(id, heldReason(this.store.run(id, false)?.error ?? null));
    this.log.warn({ runId: id }, 'Esecuzione sospesa dopo un ripristino: non avviata');
    const dto = this.onRun ? this.store.run(id, false) : null;
    if (dto) this.onRun?.(dto);
  }

  /**
   * Primo passo dell'arresto ordinato: ferma le esecuzioni riprese da un backup, sessioni del debugger comprese. Vale il primo motivo:
   * un annullamento o un timeout già scattati restano tali.
   */
  stopRestored(): void {
    for (const id of this.restoredRuns) this.controllers.get(id)?.abort(new ServerStopped());
  }

  async stop(graceMs = 5000): Promise<void> {
    this.running = false;
    this.stopRestored();
    this.dueTask?.cancel();
    this.dueTask = null;
    for (const id of this.lanes.keys()) this.queueManager.remove(`automation:${id}`);
    this.lanes.clear();
    for (const c of this.controllers.values()) c.abort(new ServerStopped());
    if (this.inflight.size) await Promise.race([Promise.allSettled([...this.inflight]), new Promise((r) => setTimeout(r, graceMs).unref())]);
  }

  /** Lane del Queue Manager per una coda: le esecuzioni in attesa restano in SQLite (backlog persistente). */
  private laneFor(queueId: string): Lane<RunRow> {
    let l = this.lanes.get(queueId);
    if (l) return l;
    let cached: RunRow | undefined;
    const ready = (next: () => RunRow | undefined): RunRow | undefined => {
      let row = next();
      while (row) {
        const hold = this.holdState(row.id);
        // Non verificabile: la riga resta in coda e questa coda aspetta la prossima occasione ordinaria, senza timer.
        if (hold === 'unknown') return undefined;
        if (hold === 'held') this.stopHeld(row.id);
        else if (!this.holdIfSimulated(row)) break;
        row = next();
      }
      return row;
    };
    const compute = (): RunRow | undefined => {
      const q = this.queueDefs.get(queueId);
      const t = Date.now();
      if (!q) return undefined;
      if (!q.paused) return ready(() => this.store.nextQueued(queueId, t));
      // In pausa partono solo le azioni "Always Run".
      const always = this.store.actions().filter((a) => a.alwaysRun && a.queueId === queueId).map((a) => a.id);
      return ready(() => this.store.queuedAlwaysRun(queueId, t, always));
    };
    const backlog: Backlog<RunRow> = {
      size: () => this.store.pendingCount(queueId),
      peek: () => (cached ??= compute()),
      take: () => {
        const row = cached ?? compute();
        cached = undefined;
        if (row) this.store.markRunning(row.id);
        return row;
      },
    };
    l = this.queueManager.lane<RunRow>(`automation:${queueId}`, {
      backlog,
      trackDepth: false,
      capacity: () => (this.queueDefs.get(queueId)?.blocking ? 1 : PARALLEL_LIMIT),
      start: (row, done) => {
        const p = this.execute(row.id, row.action_id, JSON.parse(row.args) as Record<string, unknown>, row.attempt).finally(() => {
          this.inflight.delete(p);
          done();
          // Anche le esecuzioni ritardate (retry, not_before) vanno ripianificate.
          setImmediate(() => this.pump());
        });
        this.inflight.add(p);
      },
    });
    this.lanes.set(queueId, l);
    return l;
  }

  pump(): void {
    if (!this.running || this.pumping) return;
    this.pumping = true;
    // Prima di guardare le code: ciò che matura mentre si guardano non è partito e va ancora programmato.
    const looked = Date.now();
    try {
      const defs = this.store.queues();
      this.queueDefs.clear();
      for (const q of defs) this.queueDefs.set(q.id, { blocking: q.blocking, paused: q.paused });
      for (const [id] of this.lanes) if (!this.queueDefs.has(id)) {
        this.queueManager.remove(`automation:${id}`);
        this.lanes.delete(id);
      }
      for (const q of defs) {
        if (!this.running) break;
        this.laneFor(q.id).pump();
      }
      this.schedule(looked);
    } catch (e) {
      this.log.error({ err: e }, 'Queue manager: errore');
    } finally {
      this.pumping = false;
    }
  }

  /** Ripresa delle esecuzioni ritardate (retry, not_before): un compito singolo dello Scheduler, solo se serve. */
  private schedule(looked: number): void {
    this.dueTask?.cancel();
    this.dueTask = null;
    // Solo scadenze future: le esecuzioni già pronte ma ferme (coda occupata o in pausa) le
    // riprende la fine di un'esecuzione o la ripresa della coda. Nella 0.2.0 qui si riarmava
    // un timer da 50 ms finché la coda restava in pausa con esecuzioni in attesa.
    // «Future» rispetto a `looked`: una scaduta nel frattempo si riguarda una volta, e al giro dopo non conta più.
    const next = this.store.nextDue(looked);
    if (next === null || !this.running) return;
    const delay = Math.max(50, Math.min(next - Date.now(), 60_000));
    if (this.tasks) this.dueTask = this.tasks.after('automation', 'due-runs', delay, () => this.pump());
    else {
      const t = setTimeout(() => this.pump(), delay);
      t.unref();
      this.dueTask = { id: -1, cancel: () => clearTimeout(t) };
    }
  }

  /**
   * Annullamento chiesto dall'utente. Prima si registra nella riga, poi si ferma il lavoro, infine si conferma: `true` vale anche dopo un
   * riavvio (P14). Se la registrazione non riesce lancia e l'esecuzione prosegue come prima. La riga si chiude solo a lavoro finito.
   */
  cancel(runId: string): boolean {
    const c = this.controllers.get(runId);
    if (c) {
      // Le sessioni del debugger si annullano così anche all'arresto del server: non è una richiesta dell'utente da ricordare.
      if (!this.debugRuns.has(runId) && !this.store.requestCancel(runId)) return false;
      this.cancelRequested.add(runId);
      c.abort(new Error('Annullata dall’utente'));
      return true;
    }
    const r = this.store.run(runId, false);
    if (r?.status === 'queued') {
      this.store.cancelQueued(runId);
      return true;
    }
    return false;
  }

  // --- Executor -------------------------------------------------------------
  /**
   * Esegue un'esecuzione già creata. `debug`: sessione del debugger (pausa prima dei nodi tramite
   * `beforeNode`); niente timeout dell'azione, perché il tempo in pausa non deve contare (il
   * debugger ha un suo limite), e niente nuovi tentativi.
   */
  async execute(runId: string, actionId: string, initialArgs: Record<string, unknown>, attempt: number, debug?: { beforeNode: NonNullable<RunCtx['beforeNode']>; onCtx?: (ctx: RunCtx) => void; simulate?: boolean }): Promise<void> {
    const action = this.store.action(actionId);
    if (!action) {
      this.store.finishRun(runId, 'failed', { error: 'Azione eliminata', steps: 0, log: [] });
      return;
    }
    // Gli argomenti del debugger vengono dal client: come per gli altri avvii diretti le chiavi riservate non entrano, così identità,
    // evento, catena, idempotenza e decisioni sono solo del motore. Negli altri casi è la riga scritta dal motore: resta intera.
    const rawArgs = debug ? stripReserved(initialArgs) : initialArgs;
    const ctl = new AbortController();
    this.controllers.set(runId, ctl);
    if (debug) this.debugRuns.add(runId);
    const timeout = debug ? undefined : setTimeout(() => ctl.abort(new Error(`Timeout dopo ${action.timeoutMs} ms`)), Math.max(1000, action.timeoutMs));
    // Catena e radice dalla riga scritta dal motore; un valore non valido vale «inizio catena».
    const rawChain = Number(rawArgs[CHAIN_ARG]);
    const chain = Number.isInteger(rawChain) && rawChain > 0 ? Math.min(rawChain, MAX_CHAIN + 1) : 0;
    const root = typeof rawArgs[ROOT_ARG] === 'string' && rawArgs[ROOT_ARG] ? rawArgs[ROOT_ARG] : `run:${runId}`;
    const args = runArgs(rawArgs, chain, root);
    // Il registro delle decisioni non è un argomento: né le sotto-azioni né le catene lo vedono.
    args.delete(DECISIONS_ARG);
    // L'identità dell'avvio non è un argomento: nessuna sotto-azione (core.set_argument, script) può riscriverla.
    args.delete(ACTOR_ARG);
    args.delete(EVENT_REF_ARG);
    args.set('actionId', action.id);
    args.set('actionName', action.name);
    args.set('runId', runId);
    args.set('attempt', attempt);
    const ctx = this.makeCtx(runId, action, args, 0, ctl.signal);
    ctx.idem.chain = chain;
    ctx.idem.chainRoot = root;
    // Per una sessione del debugger gli argomenti vengono dal client: vale la riga scritta alla creazione.
    const rowArgs = debug ? (this.store.runRaw(runId)?.args ?? {}) : rawArgs;
    ctx.idem.restored = readRestoreMark(rowArgs);
    if (ctx.idem.restored) this.restoredRuns.add(runId);
    const runKey = rawArgs[RUN_KEY_ARG];
    if (typeof runKey === 'string' && runKey.length > 0 && runKey.length <= 60) ctx.idem.runKey = runKey;
    // Senza `__actor` (run storica) l'identità non si deduce dagli argomenti: solo l'avvio manuale, API o debugger è amministrativo.
    const src = debug ? 'debug:' : (this.store.run(runId, false)?.source ?? '');
    ctx.idem.eventRef = readEventRef(rawArgs, src, ctx.idem.runKey);
    ctx.idem.eventId = ctx.idem.eventRef?.eventId ?? null;
    // Solo informativo (argomento visibile nella riga conclusa): non entra nel contesto e non autorizza nulla.
    const shownEventId = ctx.idem.eventId ?? (typeof rawArgs.eventId === 'string' && rawArgs.eventId !== '' ? rawArgs.eventId : null);
    ctx.idem.actor = ACTOR_ARG in rawArgs ? decodeActor(rawArgs[ACTOR_ARG]) : /^(manual|api|debug):/.test(src) ? null : ACTOR_UNVERIFIED;
    this.actors.set(runId, encodeActor(ctx.idem.actor));
    // Decisioni casuali ripetibili solo se un nuovo tentativo è possibile; mai nel debugger. Un nuovo
    // tentativo già creato (attempt > 1) usa sempre il registro, anche se intanto maxAttempts è sceso a 1.
    if (!debug && (action.maxAttempts > 1 || attempt > 1)) ctx.idem.persist = (json) => this.store.saveDecisions(runId, json);
    let brokenDecisions = false;
    if (debug) {
      ctx.beforeNode = debug.beforeNode;
      ctx.simulate = debug.simulate === true;
      debug.onCtx?.(ctx);
    }
    let status: 'done' | 'failed' | 'cancelled' | 'interrupted' = 'done';
    let error: string | null = null;
    let cancelRequested: boolean;
    const origin: StreamForgeOrigin = {
      kind: 'streamforge',
      source: 'action',
      runId,
      actionId: action.id,
      chain,
      root,
    };
    this.originActors.set(origin, encodeActor(ctx.idem.actor));
    try {
      if (ctx.idem.persist && attempt > 1) {
        const prev = parseDecisions(rawArgs[DECISIONS_ARG]);
        // Registro illeggibile: nessuna nuova estrazione al suo posto, il tentativo fallisce.
        if (!prev) {
          brokenDecisions = true;
          throw new Error('Registro delle decisioni casuali non valido: esecuzione non ripresa');
        }
        ctx.idem.decisions = prev;
      }
      // Tutto ciò che l'esecuzione produce (eventi, messaggi in chat) porta questa origine.
      // Con le decisioni attive il percorso dei nodi parte dalla radice (non da un contesto ereditato).
      // La restrizione è quella della sua riga: non eredita quella di un'elaborazione durante la quale fosse stata avviata.
      await withRestriction(null, () => withOrigin(origin, () => (ctx.idem.persist ? frames.run(ctx.idem.root, () => this.runTopLevel(ctx)) : this.runTopLevel(ctx))));
    } catch (e) {
      if (!(e instanceof BreakSignal)) {
        error = e instanceof Error ? e.message : String(e);
        status = ctl.signal.aborted && /Annullata/.test(error) ? 'cancelled' : 'failed';
      }
    } finally {
      clearTimeout(timeout);
      this.controllers.delete(runId);
      this.actors.delete(runId);
      this.debugRuns.delete(runId);
      this.restoredRuns.delete(runId);
      cancelRequested = this.cancelRequested.delete(runId);
    }
    // Fermata dall'arresto prima di finire (E4-16): non si riprende da sola, qualunque errore sia arrivato dopo. Se ha finito tutto è conclusa.
    if (ctx.idem.restored && status !== 'done' && ctl.signal.reason instanceof ServerStopped && !this.restoreBlocks.has(runId)) {
      this.restoreBlocks.set(runId, { error: new Error(STOPPED_AFTER_RESTORE), reason: 'run_interrupted', unsaved: true });
    }
    // Un blocco dopo un ripristino decide l'esito qualunque cosa sia successa dopo (errori, annullamento, timeout, arresto).
    const block = this.restoreBlocks.get(runId);
    if (block) {
      status = 'interrupted';
      error = block.error.message;
    }
    const plainArgs: Record<string, unknown> = {};
    for (const [k, v] of args) if (k !== 'data' || typeof v !== 'object') plainArgs[k] = v;
    // La catena resta nella riga solo se c'era all'avvio (un avvio diretto non ne ha una).
    for (const k of [CHAIN_ARG, ROOT_ARG]) if (debug || !(k in rawArgs)) delete plainArgs[k];
    // L'identità dell'avvio resta nella riga (mai tra gli argomenti visibili): un requeue successivo la ritrova invece di scendere a «non verificata».
    plainArgs[ACTOR_ARG] = encodeActor(ctx.idem.actor);
    // Anche l'argomento informativo `eventId` resta quello dell'avvio, non un valore riscritto da `core.set_argument`.
    if (shownEventId !== null) plainArgs.eventId = shownEventId;
    // La chiave resta solo se c'era all'avvio: una sotto-azione non può crearla, e senza chiave decide `source`.
    delete plainArgs[EVENT_REF_ARG];
    if (ctx.idem.eventRef && EVENT_REF_ARG in rawArgs) plainArgs[EVENT_REF_ARG] = ctx.idem.eventRef;
    // La modalità è quella con cui il motore ha eseguito, qualunque cosa abbia scritto un'automazione negli argomenti.
    delete plainArgs[EXECUTION_MODE_ARG];
    if (debug) plainArgs[EXECUTION_MODE_ARG] = ctx.simulate ? 'simulated' : 'real';
    // Anche il legame con l'esecuzione ripetuta: solo quello scritto alla creazione, solo per il debugger.
    delete plainArgs[REPLAY_ARG];
    if (debug && REPLAY_ARG in rowArgs) plainArgs[REPLAY_ARG] = rowArgs[REPLAY_ARG];
    // La richiesta di annullamento già registrata resta nella riga conclusa; quella scritta da un'automazione no.
    delete plainArgs[CANCEL_ARG];
    if (cancelRequested && !debug) plainArgs[CANCEL_ARG] = true;
    if (ctx.idem.restored) plainArgs[RESTORED_ARG] = ctx.idem.restored.stored;
    const finish = () => this.store.finishRun(runId, status, { error, steps: ctx.steps, log: ctx.log, args: plainArgs, trace: ctx.trace });
    if (block) {
      this.log.warn({ action: action.name, runId, attempt, error }, 'Esecuzione ripresa da un backup fermata');
      this.closeBlocked(ctx, block, finish);
    } else finish();
    if (status === 'failed') {
      this.log.warn({ action: action.name, runId, attempt, error }, 'Azione fallita');
      // Un annullamento accettato prima di qui vale anche se l'esito è un altro (un errore proprio del nodo, o un timeout già scattato).
      if (attempt < action.maxAttempts && !debug && !cancelRequested && this.holdState(runId) === 'free') {
        const delay = Math.min(action.retryDelayMs * 2 ** (attempt - 1), 300_000);
        const next: Record<string, unknown> = { ...rawArgs, [RUN_KEY_ARG]: ctx.idem.runKey, ...(ctx.idem.eventRef ? { [EVENT_REF_ARG]: ctx.idem.eventRef } : {}) };
        delete next[CANCEL_ARG];
        // Le decisioni già prese passano al nuovo tentativo; un registro non valido resta com'è.
        if (!brokenDecisions) {
          delete next[DECISIONS_ARG];
          if (ctx.idem.persist && ctx.idem.decisions.size) next[DECISIONS_ARG] = Object.fromEntries(ctx.idem.decisions);
        }
        this.store.createRun({ actionId: action.id, actionName: action.name, queueId: action.queueId, source: `retry:${runId}`, args: next, attempt: attempt + 1, notBefore: Date.now() + delay, priority: action.priority });
      }
    }
    if (this.onRun) {
      const dto = this.store.run(runId, false);
      if (dto) this.onRun(dto);
    }
  }

  /**
   * Provenienza verificata dell'evento che ha avviato l'esecuzione, uguale in azioni in linea, macro, rami e azioni accodate.
   * È l'unica fonte per chi deve agire su un riscatto: gli argomenti (`eventId`, `rewardId`, `redemptionId`…) sono riscrivibili.
   */
  provenance(ctx: RunCtx): EventProvenance {
    return resolveProvenance(ctx.idem.eventRef, ctx.idem.actor, (id) => this.bus.getEvent(id), eventActor);
  }

  /** Esegue un'azione "in linea" (Esegui azione con attesa): stessi argomenti, stessa esecuzione. */
  async runInline(parent: RunCtx, actionId: string): Promise<void> {
    if (parent.depth + 1 > MAX_DEPTH) throw new Error(`Esegui azione: profondità massima (${MAX_DEPTH}) superata, possibile ricorsione`);
    const a = this.store.action(actionId) ?? this.store.actionByName(actionId);
    if (!a) throw new Error(`Azione non trovata: ${actionId}`);
    if (a.kind === 'macro') throw new Error(`«${a.name}» è una macro: usa "Chiama macro"`);
    if (!a.enabled) return;
    const ctx = this.makeCtx(parent.runId, a, parent.args, parent.depth + 1, parent.signal, parent);
    ctx.tryDepth = parent.tryDepth;
    try {
      await this.runTopLevel(ctx);
    } catch (e) {
      if (!(e instanceof BreakSignal)) throw e;
    }
  }

  /**
   * Chiama una macro con argomenti isolati: la macro vede solo i propri ingressi (più le globali)
   * e restituisce al chiamante solo le uscite dichiarate, con un prefisso facoltativo.
   */
  async runMacro(parent: RunCtx, macroId: string, inputs: Record<string, unknown>, prefix: string): Promise<void> {
    if (parent.depth + 1 > MAX_DEPTH) throw new Error(`Chiama macro: profondità massima (${MAX_DEPTH}) superata, possibile ricorsione`);
    const m = this.store.action(macroId) ?? this.store.actionByName(macroId);
    if (!m || m.kind !== 'macro') throw new Error(`Macro non trovata: ${macroId}`);
    if (!m.enabled) throw new Error(`Macro disattivata: ${m.name}`);
    // Argomenti isolati, ma stessa posizione nella catena: chiamare una macro non la fa ripartire da zero.
    const args = runArgs({}, parent.idem.chain, parent.idem.chainRoot);
    for (const i of m.inputs ?? []) {
      if (inputs[i.name] !== undefined) args.set(i.name, inputs[i.name]);
      else if (i.default !== undefined) args.set(i.name, parent.sub(i.default));
      else if (i.required) throw new Error(`Macro ${m.name}: ingresso obbligatorio mancante «${i.name}»`);
    }
    args.set('runId', parent.runId);
    args.set('macroName', m.name);
    args.set('callerActionId', parent.action.id);
    const ctx = this.makeCtx(parent.runId, m, args, parent.depth + 1, parent.signal, parent);
    ctx.tryDepth = parent.tryDepth;
    try {
      await this.runTopLevel(ctx);
    } catch (e) {
      if (!(e instanceof BreakSignal)) throw e;
    }
    for (const o of m.outputs ?? []) if (args.has(o)) parent.args.set(`${prefix}${o}`, args.get(o));
  }

  /** Accoda un'altra azione (Esegui azione senza attesa), con protezione dalle catene infinite. Restituisce l'id dell'esecuzione. */
  enqueueChained(parent: RunCtx, actionId: string): string | null {
    const chain = parent.idem.chain + 1;
    if (chain > MAX_CHAIN) throw new Error(`Catena di azioni troppo lunga (${MAX_CHAIN}): possibile ricorsione`);
    const a = this.store.action(actionId) ?? this.store.actionByName(actionId);
    if (!a) throw new Error(`Azione non trovata: ${actionId}`);
    if (a.kind === 'macro') throw new Error(`«${a.name}» è una macro: usa "Chiama macro"`);
    const args: Record<string, unknown> = {};
    for (const [k, v] of parent.args) args[k] = v;
    args[CHAIN_ARG] = chain;
    args[ROOT_ARG] = parent.idem.chainRoot;
    delete args[RUN_KEY_ARG];
    delete args[DECISIONS_ARG];
    delete args[EXECUTION_MODE_ARG];
    delete args[CANCEL_ARG];
    delete args[REPLAY_ARG];
    // Un'azione accodata da un'esecuzione di uno spettatore resta sua (nessun passaggio a «amministrativa»).
    args[ACTOR_ARG] = encodeActor(parent.idem.actor);
    // L'evento di avvio è quello fissato dal motore, non `eventId` (che il chiamante può aver riscritto); se non è verificabile, nemmeno qui.
    delete args[EVENT_REF_ARG];
    if (parent.idem.eventRef) args[EVENT_REF_ARG] = parent.idem.eventRef;
    if (parent.idem.restored) args[RESTORED_ARG] = parent.idem.restored.stored;
    const id = this.store.createRun({ actionId: a.id, actionName: a.name, queueId: a.queueId, source: `action:${parent.runId}`, args, priority: a.priority });
    setImmediate(() => this.pump());
    return id;
  }

  private makeCtx(runId: string, action: ActionDef, args: Args, depth: number, signal: AbortSignal, parent?: RunCtx): RunCtx {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- le funzioni del contesto restano legate al motore
    const engine = this;
    // Contatore dei passi condiviso con macro, azioni in linea e rami paralleli della stessa esecuzione.
    const counter = parent ? parent.stepCounter : { n: 0 };
    const ctx: RunCtx = {
      runId,
      action,
      args,
      depth,
      stepCounter: counter,
      get steps() {
        return counter.n;
      },
      set steps(v: number) {
        counter.n = v;
      },
      log: parent?.log ?? [],
      trace: parent?.trace ?? [],
      traceIndex: parent?.traceIndex ?? new Map(),
      t0: parent?.t0 ?? Date.now(),
      beforeNode: parent?.beforeNode,
      clock: parent?.clock ?? { paused: 0, active: 0, since: 0 },
      tryDepth: 0,
      simulate: parent?.simulate ?? false,
      idem: parent?.idem ?? { runKey: runId, counts: new Map(), decisions: new Map(), root: newRootFrame(), persist: null, actor: null, eventId: null, eventRef: null, chain: 0, chainRoot: `run:${runId}`, restored: null },
      signal,
      engine,
      sub: (v) => substitute(typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v), args, (n) => engine.getGlobal(n)),
      num: (v, def = 0) => {
        const n = Number(ctx.sub(v));
        return Number.isFinite(n) ? n : def;
      },
      bool: (v) => (typeof v === 'boolean' ? v : ['true', '1', 'yes', 'sì', 'si'].includes(ctx.sub(v).trim().toLowerCase())),
      exec: (nodes) => engine.execList(ctx, nodes ?? []),
    };
    return ctx;
  }

  private async runTopLevel(ctx: RunCtx): Promise<void> {
    const list = ctx.action.subActions.filter((n) => n.enabled);
    if (ctx.action.random) {
      const pick = decidePick(ctx, null, list);
      if (pick) await this.execNode(ctx, pick);
      return;
    }
    if (ctx.action.concurrent) {
      await this.runParallel(ctx, list);
      return;
    }
    await this.execList(ctx, list);
  }

  /**
   * Esegue i nodi insieme, un ramo per nodo, e termina solo quando **tutti** i rami avviati sono finiti: finché un ramo può
   * ancora fare qualcosa l'esecuzione resta in corso (riga, corsia della coda, identità, catena, nuovi tentativi).
   *
   * Il primo errore o `logic.break` decide l'esito e ferma gli altri rami in modo cooperativo: nessun nodo nuovo parte, quelli già
   * avviati si attendono. Il segnale è del solo blocco: chi lo contiene (una macro, «Prova») prosegue secondo le proprie regole.
   * Se intanto l'intera esecuzione è stata annullata o è scaduta, vale quel motivo; l'errore originale resta nel log e nella traccia.
   */
  async runParallel(ctx: RunCtx, nodes: SubActionNode[]): Promise<void> {
    const block = new AbortController();
    const fromParent = () => block.abort(ctx.signal.reason);
    if (ctx.signal.aborted) fromParent();
    else ctx.signal.addEventListener('abort', fromParent, { once: true });
    const ends: unknown[] = [];
    try {
      await Promise.all(
        nodes.map(async (n) => {
          // Un contesto per ramo: segnale del blocco e profondità di «Prova» propri, tutto il resto condiviso.
          const branch = this.makeCtx(ctx.runId, ctx.action, ctx.args, ctx.depth, block.signal, ctx);
          branch.tryDepth = ctx.tryDepth;
          try {
            await this.execNode(branch, n);
          } catch (e) {
            ends.push(e);
            // Senza effetto se il blocco è già fermo: il primo motivo resta quello.
            block.abort(new BranchStopped());
          }
        }),
      );
    } finally {
      ctx.signal.removeEventListener('abort', fromParent);
    }
    if (!ends.length) return;
    const outer: unknown = ctx.signal.aborted ? ctx.signal.reason : null;
    throw outer instanceof Error && !(outer instanceof BranchStopped) ? outer : ends[0];
  }

  async execList(ctx: RunCtx, nodes: SubActionNode[]): Promise<Flow> {
    for (const n of nodes) {
      if (!n.enabled) continue;
      const flow = await this.execNode(ctx, n);
      if (flow === 'loop_break' || flow === 'loop_continue') return flow;
      if (flow === 'break') throw new BreakSignal();
    }
  }

  execNode(ctx: RunCtx, node: SubActionNode): Promise<Flow> {
    const idem = ctx.idem;
    if (!idem.persist) return this.runNode(ctx, node);
    // Passo del percorso per le decisioni casuali, assegnato in modo sincrono prima di ogni attesa:
    // anche i figli di un gruppo parallelo ricevono le occorrenze nell'ordine dell'elenco.
    const parent = frames.getStore() ?? idem.root;
    const key = `${ctx.action.id}:${node.id}`;
    const { n, slot, busyBefore } = nextOccurrence(parent, key);
    slot.busy++;
    const frame: Frame = { parent, key, n, ambiguous: parent.ambiguous || busyBefore > 0, node, kids: new Map() };
    return frames.run(frame, () => this.runNode(ctx, node)).finally(() => {
      slot.busy--;
    });
  }

  private async runNode(ctx: RunCtx, node: SubActionNode): Promise<Flow> {
    if (ctx.signal.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('Esecuzione annullata');
    // Il contatore è condiviso dall'intera esecuzione e si controlla e incrementa in modo sincrono: oltre il
    // limite nessun nodo parte (anche negli altri rami) e il valore non supera mai MAX_STEPS.
    if (ctx.steps >= MAX_STEPS) throw new Error(`Limite di ${MAX_STEPS} passi superato`);
    ctx.steps++;
    if (ctx.beforeNode) {
      const clock = ctx.clock;
      if (clock.active++ === 0) clock.since = Date.now();
      try {
        await ctx.beforeNode(ctx, node);
      } finally {
        if (--clock.active === 0) clock.paused += Date.now() - clock.since;
      }
      // "Ferma" durante una pausa del debugger: il nodo non deve partire.
      if (ctx.signal.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('Esecuzione annullata');
    }
    const h = this.handlers.get(node.type);
    const start = Date.now();
    const pausedAtStart = pausedMs(ctx.clock, start);
    // Traccia: una voce per nodo (e profondità), completata all'uscita; le ripetizioni nei cicli si
    // sommano nella stessa voce. I contenitori durano quanto i figli; tempi al netto delle pause del debugger.
    const key = `${ctx.depth}:${node.id}`;
    let entry = ctx.traceIndex.get(key) ?? null;
    if (entry) entry.n = (entry.n ?? 1) + 1;
    else if (ctx.trace.length < MAX_TRACE) {
      entry = { nodeId: node.id, type: node.type, at: start - ctx.t0 - pausedAtStart, ms: 0, outcome: 'ok', depth: ctx.depth };
      ctx.trace.push(entry);
      ctx.traceIndex.set(key, entry);
    }
    if (ctx.simulate && subActionEffect(node.type, node.params ?? {}, this.extraSub.get(node.type)) !== 'none') {
      if (entry) setOutcome(entry, 'simulated');
      ctx.log.push(`≈ ${node.type}: simulata, nessun effetto`);
      return;
    }
    try {
      // Qui, e non sulla definizione: il nodo è quello che sta per partire, e fino al gestore non c'è alcuna attesa. In simulazione i nodi
      // con effetti si sono già fermati sopra.
      if (ctx.idem.restored && blockedAfterRestore(node.type)) throw this.blockRestored(ctx, ctx.idem.restored, node);
      if (!h) {
        const off = this.unavailable.find((u) => node.type.startsWith(u.prefix));
        throw new Error(off ? `${off.reason} (sub-action ${node.type})` : `Sub-action sconosciuta o integrazione non disponibile: ${node.type}`);
      }
      const flow = await h(ctx, node.params ?? {}, node);
      if (entry && flow) setOutcome(entry, 'flow');
      return flow;
    } catch (e) {
      if (e instanceof BreakSignal) {
        if (entry) setOutcome(entry, 'flow');
        throw e;
      }
      if (e instanceof BranchStopped) {
        // Fermato, non fallito: l'errore che conta è quello dell'altro ramo.
        if (entry) {
          setOutcome(entry, 'flow');
          entry.error ??= e.message;
        }
        ctx.log.push(`■ ${node.type}: ${e.message}`);
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof Error && !failedNodeType.has(e)) failedNodeType.set(e, node.type);
      if (entry) {
        // Dentro un blocco "Prova" l'errore (non un annullamento o un timeout) sarà intercettato.
        setOutcome(entry, ctx.tryDepth > 0 && !ctx.signal.aborted ? 'caught' : 'error');
        entry.error = msg.slice(0, 300);
      }
      ctx.log.push(`✗ ${node.type}: ${msg}`);
      if (ctx.action.onError === 'continue' && ctx.tryDepth === 0 && !ctx.signal.aborted) return;
      throw e instanceof Error ? e : new Error(msg);
    } finally {
      const end = Date.now();
      if (entry) entry.ms += end - start - (pausedMs(ctx.clock, end) - pausedAtStart);
    }
  }

  // --- Condizioni --------------------------------------------------------
  evalCondition(ctx: RunCtx, p: Record<string, unknown>): boolean {
    const leftRaw = typeof p.left === 'string' ? p.left : '';
    const left = ctx.sub(leftRaw);
    const right = ctx.sub(p.right);
    const roles = (getPath(ctx.args, 'roles') as string[] | undefined) ?? [];
    return compare(left, String(p.op ?? 'eq'), right, p.ignoreCase !== false, {
      inGroup: (g, u) => this.store.inGroup(g, u),
      hasRole: (r) => Array.isArray(roles) && roles.map(String).includes(r.toLowerCase()),
    }, leftRaw);
  }
}

export function weightedPick<T extends { weight?: number }>(list: T[]): T | undefined {
  const total = list.reduce((s, n) => s + Math.max(0, n.weight ?? 1), 0);
  if (total <= 0) return list[0];
  let r = Math.random() * total;
  for (const n of list) {
    r -= Math.max(0, n.weight ?? 1);
    if (r < 0) return n;
  }
  return list[list.length - 1];
}
