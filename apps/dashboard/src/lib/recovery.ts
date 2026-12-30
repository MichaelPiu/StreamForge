// Recupero dopo un ripristino nella Dashboard: testi e indirizzi. Logica pura, senza DOM né rete.
//
// Rilasciare una sospensione non avvia, non ripete e non invia nulla. Una sospensione non è un esito incerto: è una scelta di StreamForge,
// che aspetta una persona.

import type { RedemptionRecoveryInspection, RemoteReconcileResult, RestoreHoldKind, RunRestriction } from '@streamforge/shared';
import type { Tone } from './channel-rewards.ts';

export const RECOVERY_URL = '/api/v1/recovery';
export type HoldState = 'active' | 'released' | 'all';
export const HOLD_PATH: Record<RestoreHoldKind, string> = { link: 'links', redemption: 'redemptions', run: 'runs', delivery: 'deliveries' };
export const holdUrl = (kind: RestoreHoldKind, id: string, action = ''): string => `${RECOVERY_URL}/${HOLD_PATH[kind]}/${encodeURIComponent(id)}${action && `/${action}`}`;
export function holdsUrl(kind: RestoreHoldKind, f: { state: HoldState; restoreId: string }, before?: string): string {
  const q = new URLSearchParams({ state: f.state, limit: '50' });
  if (f.restoreId) q.set('restoreId', f.restoreId);
  if (before) q.set('before', before);
  return `${RECOVERY_URL}/${HOLD_PATH[kind]}?${q}`;
}

export const HOLD_KIND: Record<RestoreHoldKind, { plural: string; one: string; released: string }> = {
  link: { plural: 'Collegamenti', one: 'Collegamento', released: 'Il collegamento resta spento: per usarlo va attivato di nuovo da Community → Channel Points.' },
  redemption: { plural: 'Riscatti', one: 'Riscatto', released: 'Il riscatto resta com’è: nessuna consegna e nessun aggiornamento su Twitch. Se serve, esaminalo e recuperalo a parte.' },
  run: { plural: 'Esecuzioni', one: 'Esecuzione', released: 'L’esecuzione resta ferma. Si potrà rieseguire a mano dalla cronologia delle automazioni; gli effetti sul riscatto restano vietati.' },
  delivery: { plural: 'Consegne eventi', one: 'Consegna evento', released: 'La consegna resta in errore. Si potrà riprovare a mano dalla pagina Eventi; gli effetti sul riscatto restano vietati.' },
};

/** Permesso in più, oltre a community:adjust, per rilasciare quel tipo. */
export const RELEASE_ALSO: Record<RestoreHoldKind, 'automation:run' | 'events:write' | null> = { link: null, redemption: null, run: 'automation:run', delivery: 'events:write' };
export const canRelease = (caps: ReadonlySet<string>, kind: RestoreHoldKind): boolean => caps.has('community:adjust') && (RELEASE_ALSO[kind] === null || caps.has(RELEASE_ALSO[kind]));
/** Permesso di lettura chiesto dal server per ogni elenco. */
export const HOLD_READ: Record<RestoreHoldKind, string> = { link: 'community:read', redemption: 'community:read', run: 'automation:read', delivery: 'events:read' };

/** `null`: rilasciabile. Altrimenti perché la restrizione resta. */
export function unreleasable(r: Pick<RunRestriction, 'mark'>): string | null {
  if (r.mark === 'valid') return null;
  if (r.mark === 'none') return 'Dipende da un’esecuzione precedente della stessa catena: rilascia prima quella.';
  return 'Non rilasciabile: il contrassegno di ripristino non è leggibile per intero. Se serve, avvia l’azione da capo.';
}

const CURRENT: Record<string, string> = {
  status: 'Stato', enabled: 'Acceso', rewardTitle: 'Ricompensa', actionName: 'Azione', attempt: 'Tentativo', attempts: 'Tentativi', error: 'Errore', lastError: 'Ultimo errore', type: 'Evento', platform: 'Piattaforma',
  queuedAt: 'In coda', startedAt: 'Avvio', finishedAt: 'Fine', updatedAt: 'Aggiornato', occurredAt: 'Avvenuto', redeemedAt: 'Riscattato', archivedAt: 'Archiviato', user: 'Spettatore',
};
const STATUS: Record<string, string> = { received: 'non concluso', delivered: 'consegnato', rejected: 'rifiutato', started: 'azione avviata', failed: 'fallita', done: 'riuscita', dead: 'in errore', pending: 'in attesa', processing: 'in corso', queued: 'in coda', running: 'in corso', cancelled: 'annullata', error: 'in errore' };
/** Solo i campi con un significato per chi legge: id e codici interni non compaiono. */
export function currentFacts(current: Record<string, unknown>): { label: string; value: string }[] {
  return Object.entries(CURRENT).flatMap(([k, label]) => {
    const v = current[k];
    if (v === null || v === undefined || v === '') return [];
    if (typeof v === 'boolean') return [{ label, value: v ? 'sì' : 'no' }];
    if (k.endsWith('At')) {
      const at = new Date(v as string | number);
      return Number.isNaN(at.getTime()) ? [] : [{ label, value: at.toLocaleString() }];
    }
    if (typeof v !== 'string' && typeof v !== 'number') return [];
    const s = String(v);
    return [{ label, value: k === 'status' ? (STATUS[s] ?? s) : k === 'user' ? s.slice(s.indexOf(':') + 1) : s }];
  });
}

// --- Riscatti ----------------------------------------------------------------------------------

export const REMOTE_READ: Record<'UNFULFILLED' | 'FULFILLED' | 'CANCELED', string> = { UNFULFILLED: 'in sospeso', FULFILLED: 'completato', CANCELED: 'annullato' };
export const RECOVERY_RESULT: Record<RedemptionRecoveryInspection['result'], { label: string; tone: Tone }> = {
  recoverable: { label: 'recuperabile', tone: 'warn' },
  already_delivered: { label: 'già consegnato', tone: 'ok' },
  blocked: { label: 'non recuperabile ora', tone: 'bad' },
};

/** Riassunto di una verifica richiesta su Twitch: solo una lettura, non invia nulla. */
export function reconcileText(r: RemoteReconcileResult): { tone: 'ok' | 'bad'; text: string } {
  if (r.status === 'matching') return { tone: 'ok', text: 'Verificato: su Twitch il riscatto è nello stato previsto.' };
  if (r.status === 'opposite' || r.status === 'contradiction') return { tone: 'bad', text: 'Su Twitch il riscatto è in uno stato diverso da quello previsto: controllalo lì.' };
  if (r.status === 'unfulfilled') return { tone: 'bad', text: 'Su Twitch è ancora in sospeso: l’aggiornamento non risulta applicato e StreamForge non lo ripete.' };
  if (r.status === 'withheld') return { tone: 'bad', text: 'Riscatto sospeso dopo un ripristino: va prima rilasciato.' };
  if (r.status === 'no_intent') return { tone: 'ok', text: 'Nessun aggiornamento in attesa.' };
  if (!r.persisted) return { tone: 'bad', text: 'Twitch non è stato letto o il risultato non è stato salvato: l’esito resta incerto.' };
  return r.intent === 'closed' ? { tone: 'bad', text: 'L’aggiornamento è chiuso senza una conferma: controlla il riscatto su Twitch.' } : { tone: 'bad', text: 'Lo stato su Twitch non è stato verificato: l’esito resta incerto.' };
}
