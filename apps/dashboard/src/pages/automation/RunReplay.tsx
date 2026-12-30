// Modalità di un'esecuzione e Riesegui protetto (Step 4.6.2c.1d.3d).
//
// La modalità è quella dichiarata dal server (`ActionRunDto.mode`): qui non si deduce da sorgente, argomenti o
// traccia, e ciò che non si riconosce vale «sconosciuta», mai «reale». Le decisioni restano del server.
//
// Lo stato delle richieste vive fuori dai componenti, per id dell'esecuzione: il blocco è sincrono (non aspetta il
// rendering del pulsante disabilitato) e resta valido se la cronologia si aggiorna o la finestra si chiude.
// Non è idempotenza: un'altra scheda, un altro client o una pagina ricaricata possono inviare la stessa richiesta.

import { useEffect, useId, useSyncExternalStore, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import type { ActionRunDto, ExecutionMode } from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import { ApiError } from '../../lib/api-error.ts';
import { Badge, Button, Modal, Notice, cx, useToast } from '../../components/ui.tsx';

// --- Modalità ------------------------------------------------------------------

/** Valore del server, oppure `unknown` se manca o non è riconosciuto. */
export const runMode = (r: { mode?: unknown }): ExecutionMode => (r.mode === 'simulated' || r.mode === 'real' ? r.mode : 'unknown');

const MODE: Record<ExecutionMode, { label: string; tone: 'cyan' | 'warn' | 'neutral'; hint: string }> = {
  simulated: { label: 'Simulata', tone: 'cyan', hint: 'Simulazione: i nodi con effetti non vengono eseguiti.' },
  real: { label: 'Reale', tone: 'neutral', hint: 'Esecuzione con effetti reali.' },
  unknown: { label: 'Modalità sconosciuta', tone: 'warn', hint: 'Il server non può stabilire se questa esecuzione fosse simulata o reale: potrebbe aver già prodotto effetti.' },
};

/** Nell'elenco (`compact`) «Reale» si scrive solo per le sessioni del debugger, dove la modalità può variare. */
export function ModeBadge({ run, compact = false }: { run: Pick<ActionRunDto, 'source' | 'mode'>; compact?: boolean }) {
  const mode = runMode(run);
  if (compact && mode === 'real' && !run.source.startsWith('debug:')) return null;
  return <Badge tone={MODE[mode].tone}>{MODE[mode].label}</Badge>;
}

// --- Azioni --------------------------------------------------------------------

/** `requeue`: Riesegui di una reale; `simulate`: nuova simulazione; `run-real`: passaggio esplicito agli effetti reali. */
export type ReplayOp = 'requeue' | 'simulate' | 'run-real';
type Run = Pick<ActionRunDto, 'id' | 'status' | 'mode'>;

const isOver = (r: Run) => r.status !== 'queued' && r.status !== 'running';

export function replayOps(r: Run): ReplayOp[] {
  if (runMode(r) === 'real') return ['requeue'];
  return isOver(r) ? ['simulate', 'run-real'] : ['simulate'];
}

/** La simulazione si chiede sempre in modo esplicito: se la riga fosse reale il server rifiuta, non la esegue. */
export function replayRequest(id: string, op: ReplayOp): { path: string; body?: Record<string, unknown> } {
  const base = `/api/v1/automation/runs/${encodeURIComponent(id)}`;
  if (op === 'run-real') return { path: `${base}/run-real`, body: { confirm: true } };
  return op === 'simulate' ? { path: `${base}/requeue`, body: { mode: 'simulated' } } : { path: `${base}/requeue` };
}

// --- Esito ---------------------------------------------------------------------

export interface ReplayOutcome {
  /** `refused`: il server ha rifiutato prima di avviare; `uncertain`: potrebbe essere partita. */
  kind: 'simulated' | 'real' | 'refused' | 'uncertain';
  title: string;
  text?: string;
}

const CHECK = 'L’esecuzione potrebbe essere partita comunque. Controlla la cronologia prima di inviare una nuova richiesta.';
const uncertain = (why: string): ReplayOutcome => ({ kind: 'uncertain', title: 'Esito incerto', text: `${why} ${CHECK}` });

/** Conta la modalità restituita dal server, non quella richiesta. */
export function outcomeOf(res: unknown): ReplayOutcome {
  const r = (res ?? {}) as { runId?: unknown; mode?: unknown };
  const mode = runMode(r);
  if (typeof r.runId !== 'string' || !r.runId || mode === 'unknown') return uncertain('Il server ha risposto senza indicare con chiarezza che cosa ha avviato.');
  return mode === 'simulated'
    ? { kind: 'simulated', title: 'Simulazione avviata' }
    : { kind: 'real', title: 'Esecuzione con effetti reali accodata' };
}

const ALL: readonly ReplayOp[] = ['requeue', 'simulate', 'run-real'];
/**
 * Rifiuti che il server dà solo prima di avviare qualcosa: codice, l'unico stato con cui lo invia e le operazioni da cui può
 * arrivare. Lo stato HTTP da solo non basta. Un codice nuovo va aggiunto solo dopo averlo verificato nel server.
 */
const REFUSED: Record<string, { status: number; ops: readonly ReplayOp[]; text: string }> = {
  invalid_input: { status: 400, ops: ALL, text: 'Il server non ha accettato la richiesta.' },
  unauthenticated: { status: 401, ops: ALL, text: 'La sessione è scaduta: accedi di nuovo.' },
  bad_origin: { status: 403, ops: ALL, text: 'L’indirizzo da cui è aperta la Dashboard non è ammesso dal server.' },
  csrf: { status: 403, ops: ALL, text: 'La sessione non è più valida: ricarica la pagina.' },
  forbidden: { status: 403, ops: ALL, text: 'Non hai i permessi necessari.' },
  not_found: { status: 404, ops: ALL, text: 'L’esecuzione o l’automazione non esiste più.' },
  module_disabled: { status: 404, ops: ALL, text: 'Il modulo è disattivato.' },
  action_missing: { status: 404, ops: ['run-real'], text: 'L’automazione non esiste più.' },
  real_run: { status: 409, ops: ['simulate'], text: 'Per il server l’esecuzione aveva effetti reali: non viene convertita in una simulazione. Chiudi e riapri il dettaglio.' },
  unknown_mode: { status: 409, ops: ['requeue'], text: 'La modalità è sconosciuta: scegli esplicitamente se avviare una simulazione o usare gli effetti reali.' },
  simulated_run: { status: 409, ops: ['requeue'], text: 'L’esecuzione è una simulazione: non può essere accodata come reale con Riesegui.' },
  too_many: { status: 409, ops: ['requeue', 'simulate'], text: 'Ci sono già troppe sessioni di debug o simulazioni aperte. Attendi che finiscano o fermane una dall’editor visuale.' },
  already_real: { status: 409, ops: ['run-real'], text: 'Per il server l’esecuzione aveva già effetti reali. Chiudi e riapri il dettaglio per usare Riesegui.' },
  run_not_finished: { status: 409, ops: ['run-real'], text: 'L’esecuzione non è ancora conclusa.' },
  restore_hold: { status: 409, ops: ALL, text: 'L’esecuzione è sospesa dopo il ripristino di un backup: può aver già prodotto i suoi effetti. Va prima esaminata e rilasciata da «Recupero dopo ripristino».' },
  rate_limited: { status: 429, ops: ALL, text: 'Troppe richieste: attendi qualche secondo.' },
};

/**
 * `refused` solo per un rifiuto riconosciuto per intero: codice, stato, operazione e messaggio presente (senza, il client
 * mette `Errore <stato>`). Tutto il resto è incerto. Non prova chi ha risposto: un intermediario potrebbe imitare la forma.
 */
export function failureOf(op: ReplayOp, e: unknown): ReplayOutcome {
  if (!(e instanceof ApiError)) return uncertain('La risposta del server non è arrivata o non è leggibile.');
  // Il codice arriva dalla rete: può non essere un testo, qualunque cosa dica il tipo.
  const code: unknown = e.code;
  const known = typeof code === 'string' && Object.hasOwn(REFUSED, code) ? REFUSED[code] : undefined;
  if (!known || known.status !== e.status || !known.ops.includes(op) || !e.message || e.message === `Errore ${e.status}`) return uncertain(`La richiesta ha ricevuto un errore (${e.status}) che non chiarisce l’esito.`);
  return { kind: 'refused', title: 'Richiesta rifiutata', text: `${known.text} Non è stato avviato nulla.` };
}

// --- Stato delle richieste -------------------------------------------------------

export interface ReplayState {
  /** Conferma degli effetti reali aperta. */
  confirming: boolean;
  busy: ReplayOp | null;
  /** Ultimo rifiuto o esito incerto, da mostrare finché non parte una nuova richiesta. */
  problem: ReplayOutcome | null;
}
const IDLE: ReplayState = { confirming: false, busy: null, problem: null };
const states = new Map<string, ReplayState>();
const listeners = new Set<() => void>();

export const replayState = (id: string): ReplayState => states.get(id) ?? IDLE;
export function onReplayChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
function set(id: string, patch: Partial<ReplayState>) {
  const s = { ...replayState(id), ...patch };
  if (s.confirming || s.busy || s.problem) states.set(id, s);
  else states.delete(id);
  listeners.forEach((l) => l());
}

type Post = (path: string, body?: unknown) => Promise<unknown>;

/** Una richiesta alla volta per esecuzione, nessun nuovo tentativo e nessuna richiesta alternativa. `null`: non inviata. */
async function send(run: Run, op: ReplayOp, post: Post): Promise<ReplayOutcome | null> {
  if (replayState(run.id).busy || !replayOps(run).includes(op)) return null;
  set(run.id, { busy: op, confirming: false, problem: null });
  let out: ReplayOutcome;
  try {
    const { path, body } = replayRequest(run.id, op);
    out = outcomeOf(await post(path, body));
  } catch (e) {
    out = failureOf(op, e);
  }
  set(run.id, { busy: null, problem: out.kind === 'refused' || out.kind === 'uncertain' ? out : null });
  return out;
}

/** Riesegui o nuova simulazione. Non accetta `run-real`, che passa solo dalla conferma. */
export const replay = (run: Run, op: Exclude<ReplayOp, 'run-real'>, post: Post) => (replayState(run.id).confirming ? Promise.resolve(null) : send(run, op, post));

/** Apre la conferma: non invia nulla. */
export function askReal(run: Run): void {
  if (!replayState(run.id).busy && replayOps(run).includes('run-real')) set(run.id, { confirming: true });
}
export const cancelReal = (id: string): void => set(id, { confirming: false });
/** Invia solo se la conferma è aperta. */
export const confirmReal = (run: Run, post: Post) => (replayState(run.id).confirming ? send(run, 'run-real', post) : Promise.resolve(null));

/** Dettaglio chiuso: via la conferma e i rifiuti. Restano la richiesta in corso e un esito incerto. */
export function leaveReplay(id: string): void {
  const p = replayState(id).problem;
  set(id, { confirming: false, problem: p?.kind === 'uncertain' ? p : null });
}

// --- Componenti ----------------------------------------------------------------

export const useReplay = (id: string): ReplayState => {
  const get = () => replayState(id);
  return useSyncExternalStore(onReplayChange, get, get);
};

/** Mostra l'esito e aggiorna la cronologia, anche se nel frattempo il dettaglio è stato chiuso. */
function useSettle() {
  const toast = useToast();
  const qc = useQueryClient();
  return (p: Promise<ReplayOutcome | null>) =>
    void p.then((o) => {
      if (!o) return;
      toast(o.kind === 'simulated' || o.kind === 'real' ? 'ok' : 'bad', o.kind === 'uncertain' ? `${o.title}: controlla la cronologia` : o.title);
      void qc.invalidateQueries({ queryKey: ['automation', 'runs'] });
    });
}

const LABEL: Record<ReplayOp, (m: ExecutionMode) => string> = {
  requeue: () => 'Riesegui',
  simulate: (m) => (m === 'simulated' ? 'Riesegui la simulazione' : 'Avvia una simulazione'),
  'run-real': () => 'Esegui con effetti reali…',
};

/** Comandi del dettaglio. La conferma (`RealEffectsDialog`) va messa accanto alla finestra, non al suo interno. */
export function RunReplay({ run, children }: { run: ActionRunDto; children?: ReactNode }) {
  const s = useReplay(run.id);
  const settle = useSettle();
  const mode = runMode(run);
  useEffect(() => () => leaveReplay(run.id), [run.id]);
  return (
    <>
      {mode !== 'real' && <p className="text-[13px] text-muted">{MODE[mode].hint}{!isOver(run) && ' Gli effetti reali si possono scegliere solo a esecuzione conclusa.'}</p>}
      <div role="status">
        {s.busy && <p className="text-[13px] text-muted">{s.busy === 'simulate' ? 'Invio della richiesta di simulazione…' : 'Invio della richiesta con effetti reali…'} Attendi la risposta del server.</p>}
        {s.problem && <Notice tone={s.problem.kind === 'uncertain' ? 'warn' : 'bad'} title={s.problem.title}>{s.problem.text}</Notice>}
      </div>
      <div className="flex flex-wrap gap-2">
        {replayOps(run).map((op) => (
          // aria-disabled e non disabled: durante l'invio il pulsante conserva il focus. Il blocco vero è in `send`.
          <Button
            key={op}
            variant={op === 'run-real' ? 'danger' : 'secondary'}
            className={cx(s.busy && 'cursor-not-allowed opacity-50')}
            aria-disabled={s.busy ? true : undefined}
            aria-haspopup={op === 'run-real' ? 'dialog' : undefined}
            onClick={() => (op === 'run-real' ? askReal(run) : settle(replay(run, op, api.post)))}
          >
            {s.busy === op && <Loader2 className="size-4 animate-spin" />}
            {LABEL[op](mode)}
          </Button>
        ))}
        {children}
      </div>
    </>
  );
}

export function RealEffectsDialog({ run }: { run: ActionRunDto }) {
  const s = useReplay(run.id);
  const settle = useSettle();
  const cancelId = useId();
  const open = s.confirming;
  // Dopo l'apertura della finestra: il focus va su Annulla, mai sull'azione con effetti reali.
  useEffect(() => {
    if (open) document.getElementById(cancelId)?.focus();
  }, [open, cancelId]);
  if (!open) return null;
  const mode = runMode(run);
  const cancel = () => cancelReal(run.id);
  return (
    <Modal title="Eseguire con effetti reali?" onClose={cancel} managed>
      <Notice tone="warn" title="Questa esecuzione può agire davvero">
        Chat, Twitch, OBS, overlay, rete, punti, oggetti e variabili possono essere modificati, e non sempre si può annullare.
      </Notice>
      <dl className="space-y-1 text-[13px]">
        {[
          ['Automazione', run.actionName],
          ['Esecuzione originale', run.id],
          ['Modalità originale', MODE[mode].label],
        ].map(([k, v]) => (
          <div key={k} className="flex flex-wrap gap-x-2">
            <dt className="text-muted">{k}:</dt>
            <dd className="min-w-0 font-medium break-all">{v}</dd>
          </div>
        ))}
      </dl>
      <ul className="list-disc space-y-1 pl-5 text-[13px] text-muted">
        {s.problem?.kind === 'uncertain' && <li className="text-warn">Una richiesta precedente ha avuto esito incerto: controlla la cronologia, o potresti ottenere due esecuzioni.</li>}
        {mode === 'unknown' && <li>{MODE.unknown.hint}</li>}
        <li>Usa gli argomenti finali dell’esecuzione originale.</li>
        <li>Usa la versione attuale dell’automazione, anche se nel frattempo è stata modificata.</li>
        <li>Il risultato può essere diverso dalla simulazione: le scelte casuali vengono rifatte e i nodi prima simulati producono risultati veri.</li>
      </ul>
      <div className="flex flex-wrap justify-end gap-2">
        <Button id={cancelId} onClick={cancel}>
          Annulla
        </Button>
        <Button variant="danger" onClick={() => settle(confirmReal(run, api.post))}>
          Esegui con effetti reali
        </Button>
      </div>
    </Modal>
  );
}
