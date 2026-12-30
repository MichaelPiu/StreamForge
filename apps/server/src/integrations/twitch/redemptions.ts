/**
 * Operazioni remote tipizzate sui riscatti Channel Points (Step 4.6.2c.2b). Solo primitive: nessuna decide quando agire, ripete un
 * aggiornamento, rilegge da sola o salva qualcosa. Dalle API si raggiunge solo `inspect`, per il recupero manuale (4.6.3).
 *
 * La domanda a cui ogni esito risponde è «Twitch può avere applicato la richiesta?» (`certainty`):
 * - `not_sent`: la richiesta non è mai partita;
 * - `refused`: Twitch ha risposto con un rifiuto riconoscibile, quindi non l'ha applicata;
 * - `observed`: stato letto, senza sapere chi lo ha impostato;
 * - `confirmed`: aggiornamento confermato da una risposta che descrive proprio quel riscatto;
 * - `uncertain`: la richiesta è partita e non si sa che cosa sia successo.
 * Il solo codice HTTP non basta mai: un rifiuto senza il corpo d'errore di Twitch, o un 2xx che non torna, resta incerto.
 */

export type FinalStatus = 'FULFILLED' | 'CANCELED';
export type RemoteStatus = FinalStatus | 'UNFULFILLED';

export interface RemoteRedemption {
  broadcasterId: string;
  rewardId: string;
  redemptionId: string;
  status: RemoteStatus;
}

/** Lettura voluta da un operatore: anche chi ha riscattato e quando, come li riporta Twitch. */
export interface RedemptionDetails extends RemoteRedemption {
  login: string;
  displayName: string;
  redeemedAt: string;
}

/** Perché una richiesta è stata trattenuta prima dell'invio. */
export type HeldReason =
  | 'session_changed'
  | 'no_account'
  /** L'account collegato non è il canale richiesto. */
  | 'account_mismatch'
  /** Twitch attribuisce il token a un altro account. */
  | 'token_owner_mismatch'
  /** Twitch ha rifiutato la verifica del token, o il token non comprende la gestione dei riscatti. */
  | 'verification_refused'
  /** Token non valido e non rinnovato. */
  | 'token_invalid'
  | 'verification_timeout'
  | 'verification_failed'
  | 'renewal_failed'
  /** Il token è cambiato a ogni verifica. */
  | 'token_unstable'
  | 'local_rate_limit'
  /** Il controllo di chi chiama non ha dato il consenso, o ha generato un errore. */
  | 'withheld'
  | 'check_failed'
  | 'connector_stopped'
  | 'credentials_unreadable';

export interface HttpReply {
  status: number;
  body: string;
}

/** Che cosa è successo a una richiesta, prima di interpretarne il contenuto. `requests` conta quelle partite verso l'endpoint. */
export type Exchange =
  | { kind: 'held'; reason: HeldReason }
  /** `heldBack`: dopo un 401 riconosciuto il secondo invio è stato trattenuto, e questa è la risposta al primo. */
  | { kind: 'reply'; reply: HttpReply; heldBack: HeldReason | null; requests: number; sessionChanged: boolean }
  | { kind: 'lost'; why: 'timeout' | 'network' | 'unreadable'; requests: number; sessionChanged: boolean };

export type Send = (method: 'GET' | 'PATCH', path: string, body: unknown, beforeSend: () => boolean) => Promise<Exchange>;

interface Sent {
  requests: number;
  /** La sessione è cambiata dopo l'invio: l'esito riguarda sempre e solo quella di partenza. */
  sessionChanged: boolean;
}

export type Failure =
  | { outcome: 'not_sent' | 'session_changed' | 'unauthorized'; certainty: 'not_sent'; reason: HeldReason }
  | { outcome: 'invalid_request'; certainty: 'not_sent'; reason: 'invalid_input' }
  /**
   * `forbidden` è un 403 generico: può dipendere dall'app o dal canale e non dimostra che la ricompensa sia di un'altra app.
   * `not_found` non dimostra che il riscatto non esista: su un aggiornamento Twitch risponde così anche se è già concluso.
   */
  | ({ outcome: 'invalid_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited'; certainty: 'refused'; httpStatus: number; message: string; heldBack: HeldReason | null } & Sent)
  | ({ outcome: 'timeout' | 'network' | 'server_uncertain' | 'incoherent'; certainty: 'uncertain'; httpStatus: number | null } & Sent)
  /** Solo letture: la risposta è arrivata dopo un cambio di sessione e si scarta. */
  | ({ outcome: 'session_changed'; certainty: 'uncertain'; httpStatus: number | null } & Sent);

export type ReadOutcome = { outcome: 'observed'; certainty: 'observed'; redemption: RemoteRedemption } | Failure;
export type InspectOutcome = { outcome: 'observed'; certainty: 'observed'; redemption: RedemptionDetails } | Failure;
export type UpdateOutcome = ({ outcome: 'confirmed'; certainty: 'confirmed'; redemption: RemoteRedemption } & Sent) | Failure;

/**
 * `not_manageable` solo se l'elenco delle ricompense gestibili è arrivato, è valido e non contiene quella richiesta (di un'altra app,
 * o eliminata). In ogni altro caso `unknown`, che non autorizza nulla.
 */
export type Manageability = { state: 'manageable' | 'not_manageable' } | { state: 'unknown'; cause: Failure };

const ID = /^[0-9A-Za-z_-]{1,80}$/;
const REWARDS = '/channel_points/custom_rewards';
const REDEMPTIONS = `${REWARDS}/redemptions`;

const valid = (...ids: unknown[]) => ids.every((x) => typeof x === 'string' && ID.test(x));
const query = (o: Record<string, string>) => new URLSearchParams(o).toString();
const record = (x: unknown): Record<string, unknown> | null => (typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const parse = (body: string): Record<string, unknown> | null => {
  try {
    return record(JSON.parse(body));
  } catch {
    return null;
  }
};

const INVALID_INPUT: Failure = { outcome: 'invalid_request', certainty: 'not_sent', reason: 'invalid_input' };
const AUTHORIZATION: ReadonlySet<HeldReason> = new Set(['no_account', 'account_mismatch', 'token_owner_mismatch', 'verification_refused', 'token_invalid']);
const REFUSALS: Readonly<Record<number, 'invalid_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited'>> = { 400: 'invalid_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 429: 'rate_limited' };

/** Messaggio di un errore scritto da Twitch; `null` se il corpo non lo è (pagina di un intermediario, corpo vuoto, altro codice). */
export function twitchErrorMessage(r: HttpReply): string | null {
  const j = parse(r.body);
  return typeof j?.message === 'string' && (j.status === undefined || j.status === r.status) ? j.message.slice(0, 200) : null;
}

/** Il corpo di un 2xx, oppure perché la richiesta non ha prodotto una risposta utilizzabile. */
function interpret(x: Exchange): { body: string; httpStatus: number } & Sent | Failure {
  if (x.kind === 'held') {
    const outcome = x.reason === 'session_changed' ? 'session_changed' : AUTHORIZATION.has(x.reason) ? 'unauthorized' : 'not_sent';
    return { outcome, certainty: 'not_sent', reason: x.reason };
  }
  const sent: Sent = { requests: x.requests, sessionChanged: x.sessionChanged };
  if (x.kind === 'lost') return { outcome: x.why === 'unreadable' ? 'incoherent' : x.why, certainty: 'uncertain', httpStatus: null, ...sent };
  const { status, body } = x.reply;
  if (status >= 200 && status < 300) return { body, httpStatus: status, ...sent };
  if (status >= 500) return { outcome: 'server_uncertain', certainty: 'uncertain', httpStatus: status, ...sent };
  const outcome = REFUSALS[status];
  const message = twitchErrorMessage(x.reply);
  if (!outcome || message === null) return { outcome: 'incoherent', certainty: 'uncertain', httpStatus: status, ...sent };
  return { outcome, certainty: 'refused', httpStatus: status, message, heldBack: x.heldBack, ...sent };
}

/** L'unico elemento della risposta, solo se è esattamente il riscatto richiesto e in uno stato conosciuto. */
function onlyRedemption(body: string, broadcasterId: string, rewardId: string, redemptionId: string): (RemoteRedemption & { raw: Record<string, unknown> }) | null {
  const data = parse(body)?.data;
  if (!Array.isArray(data) || data.length !== 1) return null;
  const r = record(data[0]);
  if (!r || r.id !== redemptionId || r.broadcaster_id !== broadcasterId || record(r.reward)?.id !== rewardId) return null;
  const { status } = r;
  return status === 'UNFULFILLED' || status === 'FULFILLED' || status === 'CANCELED' ? { broadcasterId, rewardId, redemptionId, status, raw: r } : null;
}

const bare = ({ broadcasterId, rewardId, redemptionId, status }: RemoteRedemption): RemoteRedemption => ({ broadcasterId, rewardId, redemptionId, status });

/** Id delle ricompense elencate; `null` se l'elenco non è valido, è parziale o riguarda anche un altro canale. */
function rewardIds(body: string, broadcasterId: string): Set<string> | null {
  const j = parse(body);
  if (!Array.isArray(j?.data) || record(j.pagination)?.cursor) return null;
  const ids = new Set<string>();
  for (const x of j.data) {
    const r = record(x);
    if (!r || typeof r.id !== 'string' || !r.id || r.broadcaster_id !== broadcasterId || ids.has(r.id)) return null;
    ids.add(r.id);
  }
  return ids;
}

/** Stato osservato rispetto a quello voluto. `already_matching` dice com'è il riscatto, non che sia stato StreamForge. */
export function compareStatus(seen: RemoteRedemption, wanted: FinalStatus): 'already_matching' | 'opposite' | 'unfulfilled' {
  if (seen.status === 'UNFULFILLED') return 'unfulfilled';
  return seen.status === wanted ? 'already_matching' : 'opposite';
}

/** Operazioni su un canale legate alla sessione OAuth in cui sono nate: dopo un cambio di sessione non inviano più nulla. */
export class TwitchRedemptions {
  readonly broadcasterId: string;
  private readonly send: Send;

  constructor(broadcasterId: string, send: Send) {
    this.broadcasterId = broadcasterId;
    this.send = send;
  }

  async manageability(rewardId: string): Promise<Manageability> {
    const b = this.broadcasterId;
    if (!valid(b, rewardId)) return { state: 'unknown', cause: INVALID_INPUT };
    // Senza il filtro per id: la ricompensa assente darebbe un 404, che non distingue «non gestibile» da un errore.
    const r = this.current(interpret(await this.send('GET', `${REWARDS}?${query({ broadcaster_id: b, only_manageable_rewards: 'true' })}`, undefined, () => true)));
    if ('outcome' in r) return { state: 'unknown', cause: r };
    const ids = rewardIds(r.body, b);
    if (!ids) return { state: 'unknown', cause: this.incoherent(r) };
    return { state: ids.has(rewardId) ? 'manageable' : 'not_manageable' };
  }

  /** Lettura esatta: con l'id Twitch restituisce il riscatto in qualunque stato. */
  async read(rewardId: string, redemptionId: string): Promise<ReadOutcome> {
    const b = this.broadcasterId;
    if (!valid(b, rewardId, redemptionId)) return INVALID_INPUT;
    const r = this.current(interpret(await this.send('GET', this.path(rewardId, redemptionId), undefined, () => true)));
    if ('outcome' in r) return r;
    const x = onlyRedemption(r.body, b, rewardId, redemptionId);
    return x ? { outcome: 'observed', certainty: 'observed', redemption: bare(x) } : this.incoherent(r);
  }

  /** La stessa lettura con spettatore e data, per il recupero manuale (Step 4.6.3): se mancano, la risposta non è utilizzabile. */
  async inspect(rewardId: string, redemptionId: string): Promise<InspectOutcome> {
    const b = this.broadcasterId;
    if (!valid(b, rewardId, redemptionId)) return INVALID_INPUT;
    const r = this.current(interpret(await this.send('GET', this.path(rewardId, redemptionId), undefined, () => true)));
    if ('outcome' in r) return r;
    const x = onlyRedemption(r.body, b, rewardId, redemptionId);
    const { user_login: login, user_name: name, redeemed_at: redeemedAt } = x?.raw ?? {};
    if (!x || typeof login !== 'string' || !login || typeof redeemedAt !== 'string') return this.incoherent(r);
    return { outcome: 'observed', certainty: 'observed', redemption: { ...bare(x), login, displayName: typeof name === 'string' && name ? name.slice(0, 100) : login, redeemedAt } };
  }

  /**
   * Un solo aggiornamento. L'unico secondo invio possibile segue un 401 riconosciuto, cioè un rifiuto precedente all'applicazione,
   * e ripete tutte le verifiche. `beforeSend` è il consenso di chi chiama: sincrono, richiesto subito prima di **ogni** invio, e
   * solo `true` lo concede. Un esito `uncertain` non va ripetuto: si può soltanto rileggere il riscatto.
   */
  async update(rewardId: string, redemptionId: string, status: FinalStatus, beforeSend: () => boolean): Promise<UpdateOutcome> {
    const b = this.broadcasterId;
    if (!valid(b, rewardId, redemptionId) || (status !== 'FULFILLED' && status !== 'CANCELED')) return INVALID_INPUT;
    const r = interpret(await this.send('PATCH', this.path(rewardId, redemptionId), { status }, beforeSend));
    if ('outcome' in r) return r;
    const x = onlyRedemption(r.body, b, rewardId, redemptionId);
    if (x?.status !== status) return this.incoherent(r);
    return { outcome: 'confirmed', certainty: 'confirmed', redemption: bare(x), requests: r.requests, sessionChanged: r.sessionChanged };
  }

  private path(rewardId: string, redemptionId: string): string {
    return `${REDEMPTIONS}?${query({ broadcaster_id: this.broadcasterId, reward_id: rewardId, id: redemptionId })}`;
  }

  /** Una lettura vale solo se la sessione è ancora quella di partenza; un aggiornamento già partito conserva invece il suo esito. */
  private current(r: ReturnType<typeof interpret>): ReturnType<typeof interpret> {
    if (!('sessionChanged' in r) || !r.sessionChanged) return r;
    return { outcome: 'session_changed', certainty: 'uncertain', httpStatus: r.httpStatus, requests: r.requests, sessionChanged: true };
  }

  private incoherent(r: { httpStatus: number } & Sent): Failure {
    return { outcome: 'incoherent', certainty: 'uncertain', httpStatus: r.httpStatus, requests: r.requests, sessionChanged: r.sessionChanged };
  }
}
