// Collegamenti dei Channel Points nella Dashboard: testi, moduli e lettura degli esiti. Logica pura, senza DOM né rete.
//
// Due fatti restano sempre distinti: che cosa ha fatto StreamForge (`status`) e che cosa si sa di Twitch (`remote`). Una consegna riuscita
// non dice nulla sul riscatto su Twitch, e un'azione avviata non è un'azione riuscita.

import {
  INVENTORY_LIMITS,
  type ChannelRewardCreateBody,
  type ChannelRewardFinding,
  type ChannelRewardFindingCode,
  type ChannelRewardIssue,
  type ChannelRewardKind,
  type ChannelRewardLink,
  type ChannelRewardPatchBody,
  type ChannelRewardRedemption,
  type ChannelRewardRedemptionStatus,
  type ChannelRewardState,
  type InventoryItem,
} from '@streamforge/shared';
import { ApiError } from './api-error.ts';
import { TTL_UNITS, parseWhole, ttlText, type TtlUnit } from './inventory.ts';

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'violet' | 'cyan';

export const LINKS_URL = '/api/v1/community/channel-rewards';
export const linkUrl = (id: string, action = '') => `${LINKS_URL}/${encodeURIComponent(id)}${action && `/${action}`}`;

// --- Errori -----------------------------------------------------------------------------------

export interface AdminFailure {
  code: string;
  message: string;
  /** La richiesta potrebbe essere stata eseguita. */
  uncertain: boolean;
}
/** Errori 5xx che il server dà solo prima di cambiare qualcosa: si può riprovare senza dubbi. */
const NOTHING_DONE: ReadonlySet<string> = new Set(['reward_unverifiable', 'remote_unread', 'database_busy', 'inventory_busy']);
const ERROR_TEXT: Record<string, string> = {
  unauthenticated: 'Sessione scaduta: accedi di nuovo.',
  forbidden: 'Il tuo ruolo non permette questa operazione.',
  rate_limited: 'Troppe richieste: attendi qualche secondo e riprova.',
  module_disabled: 'Il modulo Community è disattivato.',
};
/** I messaggi di dominio del server sono già scritti per chi legge: qui si aggiungono solo quelli generici e il dubbio sull'esito. */
export function adminFailure(e: unknown): AdminFailure {
  if (!(e instanceof ApiError)) return { code: 'network', message: 'Nessuna risposta valida dal server: l’esito è incerto.', uncertain: true };
  const known = Object.hasOwn(ERROR_TEXT, e.code) ? ERROR_TEXT[e.code] : undefined;
  if (known) return { code: e.code, message: known, uncertain: false };
  if (e.status >= 500 && !NOTHING_DONE.has(e.code)) return { code: e.code, message: 'Errore del server: l’esito è incerto.', uncertain: true };
  return { code: e.code, message: e.message, uncertain: false };
}

// --- Stato di un collegamento ------------------------------------------------------------------

export const ISSUE_TEXT: Record<ChannelRewardIssue, string> = {
  account_missing: 'Nessun account Twitch collegato.',
  account_mismatch: 'Il collegamento appartiene a un altro account Twitch.',
  reward_unavailable: 'La ricompensa non esiste più su Twitch.',
  item_unavailable: 'L’oggetto è disattivato, archiviato o assente.',
  quantity_invalid: 'La quantità supera il massimo per utente dell’oggetto.',
  action_unavailable: 'L’azione scelta è disattivata o non esiste più.',
  action_already_active: 'L’azione scelta risponde già da sola a questa ricompensa: verrebbe eseguita due volte.',
  wrapper_modified: 'L’automazione generata dal collegamento è stata modificata a mano: va riparata.',
  wrapper_missing: 'L’automazione generata dal collegamento è stata eliminata: va riparata.',
  remote_management_conflict: 'Un’altra automazione aggiorna o potrebbe aggiornare gli stessi riscatti: gli aggiornamenti automatici su Twitch non sono disponibili.',
  restore_hold: 'Sospeso dopo il ripristino di un backup: va esaminato e rilasciato dalla pagina «Recupero».',
};

const FINDING_TEXT: Record<ChannelRewardFindingCode, string> = {
  same_reward: 'risponde alla stessa ricompensa',
  manages_redemption: 'può completare o annullare il riscatto su Twitch',
  target_already_active: 'è l’azione scelta e risponde già alla stessa ricompensa',
  target_reachable: 'avvia l’azione scelta partendo dalla stessa ricompensa',
  manager_other_trigger: 'aggiorna dei riscatti, partendo da un altro evento',
  dynamic_reference: 'sceglie che cosa avviare con una variabile: non si può sapere che cosa raggiunge',
  indirect_effect: 'contiene script, richieste di rete o altri effetti non analizzabili',
  title_unverified: 'riconosce la ricompensa dal titolo, che ora non è verificabile',
  scan_limit: 'Le automazioni da esaminare sono troppe: l’analisi è incompleta.',
};
export function findingText(f: ChannelRewardFinding): string {
  const what = FINDING_TEXT[f.code] ?? 'segnalazione non riconosciuta da questa versione';
  if (f.code === 'scan_limit') return what;
  return `«${f.actionName ?? 'Automazione senza nome'}» ${what}`;
}
export const SEVERITY: Record<ChannelRewardFinding['severity'], { label: string; tone: Tone }> = { conflict: { label: 'conflitto', tone: 'bad' }, uncertain: { label: 'dubbio', tone: 'warn' }, info: { label: 'informazione', tone: 'neutral' } };
export const CONFLICT_STATUS: Record<ChannelRewardState['conflicts']['status'], { label: string; tone: Tone }> = {
  none_detected: { label: 'nessun conflitto rilevato', tone: 'neutral' },
  coexisting: { label: 'altre automazioni presenti', tone: 'cyan' },
  uncertain: { label: 'conflitti possibili', tone: 'warn' },
  conflict: { label: 'conflitti', tone: 'bad' },
};
export const WRAPPER_TEXT: Record<ChannelRewardState['wrapper'], { label: string; tone: Tone }> = { ok: { label: 'integra', tone: 'ok' }, modified: { label: 'modificata', tone: 'bad' }, missing: { label: 'mancante', tone: 'bad' } };

/** Riepilogo per l'elenco: ciò che impedisce il funzionamento prevale sull'acceso. */
export function linkBadge(s: ChannelRewardState): { label: string; tone: Tone } {
  if (s.configuration === 'archived') return { label: 'archiviato', tone: 'neutral' };
  if (s.issues.includes('restore_hold')) return { label: 'sospeso dopo ripristino', tone: 'warn' };
  if (s.configuration === 'invalid') return { label: s.link.enabled ? 'attivo, configurazione non valida' : 'configurazione non valida', tone: 'bad' };
  return s.link.enabled ? { label: 'attivo', tone: 'ok' } : { label: 'spento', tone: 'neutral' };
}

/** Su Twitch si può aggiornare solo una ricompensa creata da StreamForge; Twitch conferma soltanto il caso positivo. */
export const manageabilityText = (s: Pick<ChannelRewardState, 'manageability'>): string => (s.manageability === 'manageable' ? 'gestibile da StreamForge' : 'non gestibile o non confermata da Twitch');

export function durationText(l: Pick<ChannelRewardLink, 'expiresInSec'>, item: Pick<InventoryItem, 'ttlSec'> | undefined): string {
  if (l.expiresInSec !== null) return `${ttlText(l.expiresInSec)} (scelta per il collegamento)`;
  return item ? `${ttlText(item.ttlSec)} (dal catalogo)` : 'durata del catalogo';
}

/** L'attivazione vuole la conferma di ciò che `conflicts` segnala in quel momento. */
export const needsCoexistence = (s: Pick<ChannelRewardState, 'conflictsKey'>): boolean => s.conflictsKey !== null;

// --- Modulo -----------------------------------------------------------------------------------

export interface LinkDraft {
  rewardId: string;
  kind: ChannelRewardKind;
  itemId: string;
  quantity: string;
  customDuration: boolean;
  ttl: string;
  ttlUnit: TtlUnit;
  targetActionId: string;
  autoFulfill: boolean;
  autoCancel: boolean;
}
export type LinkField = 'rewardId' | 'itemId' | 'quantity' | 'ttl' | 'targetActionId';
/** Gli aggiornamenti automatici su Twitch si scelgono: spenti finché nessuno li accende. */
export const EMPTY_LINK: LinkDraft = { rewardId: '', kind: 'inventory', itemId: '', quantity: '1', customDuration: false, ttl: '7', ttlUnit: 'd', targetActionId: '', autoFulfill: false, autoCancel: false };

export function draftFromLink(l: ChannelRewardLink): LinkDraft {
  const u = TTL_UNITS.find((x) => (l.expiresInSec ?? 0) % x.sec === 0)!;
  return {
    ...EMPTY_LINK,
    rewardId: l.rewardId,
    kind: l.kind,
    itemId: l.itemId ?? '',
    quantity: String(l.quantity ?? 1),
    customDuration: l.expiresInSec !== null,
    ...(l.expiresInSec !== null ? { ttl: String(l.expiresInSec / u.sec), ttlUnit: u.id } : {}),
    targetActionId: l.targetActionId ?? '',
    autoFulfill: l.autoFulfill,
    autoCancel: l.autoCancel,
  };
}

/** Durata massima accettata dal campo: 100 anni. Il server applica il proprio limite. */
const MAX_TTL_SEC = 100 * 365 * 86_400;
type Config = Omit<ChannelRewardCreateBody, 'rewardId' | 'kind' | 'enabled' | 'confirmCoexistence'>;

function linkConfig(d: LinkDraft): { config: Config } | { errors: Partial<Record<LinkField, string>> } {
  const errors: Partial<Record<LinkField, string>> = {};
  if (d.kind === 'action') {
    if (!d.targetActionId) errors.targetActionId = 'Scegli un’azione';
    return Object.keys(errors).length ? { errors } : { config: { targetActionId: d.targetActionId } };
  }
  if (!d.itemId) errors.itemId = 'Scegli un oggetto';
  const quantity = parseWhole(d.quantity, 1, INVENTORY_LIMITS.maxGrant);
  if (quantity === null) errors.quantity = `Numero intero da 1 a ${INVENTORY_LIMITS.maxGrant}`;
  let expiresInSec: number | null = null;
  if (d.customDuration) {
    const unit = TTL_UNITS.find((u) => u.id === d.ttlUnit)!.sec;
    const n = parseWhole(d.ttl, 1, Math.floor(MAX_TTL_SEC / unit));
    if (n === null) errors.ttl = 'Numero intero positivo, al massimo 100 anni';
    else expiresInSec = n * unit;
  }
  if (Object.keys(errors).length || quantity === null) return { errors };
  return { config: { itemId: d.itemId, quantity, expiresInSec, autoFulfill: d.autoFulfill, autoCancel: d.autoCancel } };
}

/** Mai `enabled`: salvare non attiva. */
export function createRequest(d: LinkDraft, confirmCoexistence: boolean): { request: ChannelRewardCreateBody } | { errors: Partial<Record<LinkField, string>> } {
  const r = linkConfig(d);
  const reward = d.rewardId ? {} : { rewardId: 'Scegli una ricompensa' };
  if ('errors' in r || !d.rewardId) return { errors: { ...reward, ...('errors' in r ? r.errors : {}) } };
  return { request: { rewardId: d.rewardId, kind: d.kind, ...r.config, ...(confirmCoexistence ? { confirmCoexistence: true } : {}) } };
}

/** Solo i campi cambiati; `request: null` = nessuna modifica da inviare. */
export function patchRequest(d: LinkDraft, l: ChannelRewardLink, confirmCoexistence: boolean): { request: ChannelRewardPatchBody | null } | { errors: Partial<Record<LinkField, string>> } {
  const r = linkConfig(d);
  if ('errors' in r) return r;
  const changed = Object.fromEntries(Object.entries(r.config).filter(([k, v]) => l[k as keyof ChannelRewardLink] !== v)) as ChannelRewardPatchBody;
  if (!Object.keys(changed).length) return { request: null };
  return { request: { ...changed, ...(confirmCoexistence ? { confirmCoexistence: true } : {}) } };
}

// --- Registro dei riscatti ---------------------------------------------------------------------

export interface RedemptionFilters {
  linkId: string;
  status: '' | ChannelRewardRedemptionStatus;
}
export const EMPTY_REDEMPTION_FILTERS: RedemptionFilters = { linkId: '', status: '' };
export const STATUS_LABEL: Record<ChannelRewardRedemptionStatus, string> = { received: 'Non concluso', delivered: 'Consegnato', rejected: 'Rifiutato', started: 'Azione avviata' };

export function redemptionsUrl(f: RedemptionFilters, before?: string): string {
  const q = new URLSearchParams({ limit: '50', details: 'true' });
  if (f.linkId) q.set('linkId', f.linkId);
  if (f.status) q.set('status', f.status);
  if (before) q.set('before', before);
  return `${LINKS_URL}/redemptions?${q}`;
}

const REJECTED: Record<string, string> = {
  not_found: 'l’oggetto non esiste più',
  disabled: 'l’oggetto era disattivato o archiviato',
  limit: 'lo spettatore aveva già il massimo di questo oggetto',
  blocked: 'lo spettatore è bloccato dalla moderazione',
  action_unavailable: 'l’azione scelta era disattivata o assente',
};
const WAITING: Record<string, string> = {
  busy: 'L’inventario era occupato: la consegna si ripete da sola finché restano tentativi, poi va ripetuta a mano.',
  database_busy: 'Il database era occupato: la consegna si ripete da sola finché restano tentativi, poi va ripetuta a mano.',
  twitch_unavailable: 'Twitch non era raggiungibile: la consegna si ripete da sola finché restano tentativi, poi avviene comunque.',
};
export interface OutcomeView {
  label: string;
  tone: Tone;
  text: string | null;
}

/** Che cosa ha fatto StreamForge. Non nomina mai Twitch come concluso. */
export function localOutcome(r: Pick<ChannelRewardRedemption, 'status' | 'errorCode' | 'held'>): OutcomeView {
  if (r.held) {
    const was = r.status === 'received' ? 'Il riscatto non era concluso' : `Stato registrato: ${STATUS_LABEL[r.status].toLowerCase()}`;
    return { label: 'Sospeso dopo ripristino', tone: 'warn', text: `${was}. Il riscatto o il suo collegamento va prima esaminato e rilasciato.` };
  }
  const code = r.errorCode;
  if (r.status === 'delivered') return code !== null && !code.startsWith('remote_') ? { label: 'Consegnato', tone: 'warn', text: 'Il registro e l’inventario non coincidono: va verificato a mano.' } : { label: 'Consegnato', tone: 'ok', text: null };
  if (r.status === 'started') return { label: 'Azione avviata', tone: 'cyan', text: 'L’avvio è registrato: per sapere com’è finita apri la cronologia delle automazioni.' };
  if (r.status === 'rejected') return { label: 'Rifiutato', tone: 'bad', text: `Nessuna consegna: ${(code && REJECTED[code]) || 'richiesta non accettata'}.` };
  if (code === 'configuration_error') return { label: 'Configurazione non valida', tone: 'bad', text: 'L’inventario non accetta quantità o durata del collegamento: correggilo. Non è un rifiuto dello spettatore.' };
  if (code !== null && Object.hasOwn(WAITING, code)) return { label: 'Errore temporaneo', tone: 'warn', text: WAITING[code]! };
  if (code !== null) return { label: 'Da verificare', tone: 'bad', text: 'I dati del riscatto e dell’inventario non coincidono: nessuna consegna e nessuna correzione automatica.' };
  return { label: 'Non concluso', tone: 'warn', text: 'Riscatto registrato, senza un esito.' };
}

const INTENT_TEXT = { FULFILLED: 'completamento', CANCELED: 'annullamento' } as const;
/** Che cosa si sa di Twitch, separato dalla consegna. `null`: il server non lo indica. */
export function remoteOutcome(r: Pick<ChannelRewardRedemption, 'remote' | 'errorCode'>): OutcomeView | null {
  const m = r.remote;
  if (!m) return null;
  const code = r.errorCode?.startsWith('remote_') ? r.errorCode : null;
  if (m.pending) {
    const what = INTENT_TEXT[m.pending];
    if (code === 'remote_not_sent') return { label: 'Aggiornamento remoto pendente', tone: 'warn', text: `Il ${what} su Twitch non è stato inviato e non parte più da solo.` };
    if (code === 'remote_not_found' || code === 'remote_unauthorized' || code === 'remote_rate_limited') return { label: 'Aggiornamento remoto pendente', tone: 'warn', text: `Twitch non ha accettato il ${what}, che non si ripete da solo.` };
    if (code !== null) return { label: 'Esito remoto incerto', tone: 'warn', text: `Il ${what} può essere stato applicato oppure no: verificalo su Twitch.` };
    return { label: 'Aggiornamento remoto pendente', tone: 'warn', text: `Il ${what} su Twitch non ha ancora una conferma.` };
  }
  if (code === 'remote_contradiction' || code === 'remote_opposite') return { label: 'Stato remoto inatteso', tone: 'bad', text: `Su Twitch risulta ${m.status === 'canceled' ? 'annullato' : 'completato'}, diversamente da quanto previsto.` };
  if (m.status === 'fulfilled') return { label: 'Completato su Twitch', tone: 'ok', text: null };
  if (m.status === 'canceled') return { label: 'Annullato su Twitch', tone: 'neutral', text: null };
  if (code === 'remote_abandoned') return { label: 'Aggiornamento abbandonato', tone: 'neutral', text: 'Un operatore ha rinunciato: lo stato su Twitch va controllato lì.' };
  if (code !== null) return { label: 'Aggiornamento rifiutato da Twitch', tone: 'bad', text: 'Il riscatto va gestito a mano su Twitch.' };
  if (m.status === 'unfulfilled') return { label: 'In sospeso su Twitch', tone: 'neutral', text: null };
  return { label: 'Stato su Twitch non noto', tone: 'neutral', text: null };
}

/** `piattaforma:login` → login, per chi legge. */
export const viewerName = (user: string): string => user.slice(user.indexOf(':') + 1);
