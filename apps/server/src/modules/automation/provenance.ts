import type { StreamEvent } from '@streamforge/shared';
import { readOrigin } from '../../core/origin.ts';

/**
 * Provenienza autentica dell'evento che ha avviato un'esecuzione (Step 4.6.2a).
 *
 * L'argomento `eventId` è riscrivibile (`core.set_argument`, script) e non prova nulla. Il motore conserva invece un riferimento
 * riservato (`EVENT_REF_ARG`) nella riga dell'esecuzione, come già fa per l'identità (`__actor`): lo scrive solo il server, non è
 * un argomento visibile e passa a tentativi, riprese, azioni accodate e requeue. Contiene solo id: i dati dell'evento si rileggono
 * sempre dall'Event Bus, dove la riga è immutabile e la piattaforma è assegnata dal server (non dal chiamante).
 *
 * Regola per chi consuma: agire su un riscatto di Punti Canale SOLO con `status: 'event'` e `redemption` non null (e decidere che
 * cosa fare se `event.test` è vero). L'identità canonica del riscatto (piattaforma, canale, riscatto) è completa solo se anche
 * `redemption.broadcasterId` non è null: senza, il riscatto è autentico ma non autorizza consegne (D-81, D-89). `derived`, `none` e `unverified` non autorizzano nulla, anche se la catena nasce da un riscatto.
 */

/** Argomento riservato con il riferimento all'evento di avvio. */
export const EVENT_REF_ARG = '__eventRef';

/** `eventId` null: avvio diretto, senza evento. `runId`: prima esecuzione avviata da quell'evento (o dall'avvio diretto). */
export interface EventRef {
  eventId: string | null;
  runId: string;
}

export interface ProvenanceEvent {
  id: string;
  platform: string;
  type: string;
  sourceId: string;
  occurredAt: string;
  test: boolean;
}

/** Riscatto di Punti Canale così come notificato da Twitch: id, mai il titolo della ricompensa. */
export interface RedemptionProvenance {
  rewardId: string;
  redemptionId: string;
  /** Spettatore che ha riscattato (id numerico e login della notifica). */
  viewer: { id: string; login: string; displayName: string };
  /**
   * Canale del riscatto dichiarato dalla notifica e salvato con l'evento (Step 4.6.2a.3). `null`: evento precedente o notifica senza un id
   * valido; non si completa con l'account collegato, che può essere cambiato, né con l'argomento `broadcasterId`, che è riscrivibile.
   */
  broadcasterId: string | null;
}

export type EventProvenance =
  /** Evento originale: non prodotto da StreamForge, riletto dal bus e coerente con l'identità dell'esecuzione. */
  | { status: 'event'; runId: string; event: ProvenanceEvent; redemption: RedemptionProvenance | null }
  /** Evento prodotto da StreamForge: `event` è quello corrente, `chain`/`root` descrivono la catena e sono solo informativi. */
  | { status: 'derived'; runId: string; event: ProvenanceEvent; chain: number; root: string }
  /** Avvio diretto senza evento: manuale, API, debugger, premio del negozio della community. */
  | { status: 'none'; runId: string }
  /** Nulla si può affermare: run storica o riferimento non valido, evento non trovato, identità non coerente. */
  | { status: 'unverified'; reason: 'no_reference' | 'event_missing' | 'actor_mismatch' };

/** Avvii senza evento, riconoscibili da `source` (scritto dal server) anche nelle run precedenti a questo riferimento. */
const DIRECT_SOURCE = /^(manual|api|debug|community):/;
/** Eventi di sistema che nascono da un'azione di StreamForge anche quando non portano (più) un'origine. */
const ALWAYS_DERIVED: ReadonlySet<string> = new Set(['effect_played', 'soundboard_played', 'community_item_used']);

const validId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 60;

/**
 * Riferimento persistito di un'esecuzione, o `null` se manca o non è valido. Per una run storica nata da un evento non si
 * ricostruisce nulla: né da `eventId` (riscrivibile) né dall'identità. `firstRunId`: chiave del primo tentativo.
 */
export function readEventRef(args: Record<string, unknown>, source: string, firstRunId: string): EventRef | null {
  const r = args[EVENT_REF_ARG];
  if (r === undefined) return DIRECT_SOURCE.test(source) ? { eventId: null, runId: firstRunId } : null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const { eventId, runId } = r as Record<string, unknown>;
  if (eventId !== null && !validId(eventId)) return null;
  if (runId !== undefined && !validId(runId)) return null;
  return { eventId, runId: runId ?? firstRunId };
}

/**
 * Risolve il riferimento in una provenienza verificata. `actor`: identità dell'esecuzione (`idem.actor`); `eventActor`: identità
 * dello spettatore dell'evento. Un evento originale con uno spettatore deve corrispondere all'identità dell'esecuzione.
 */
export function resolveProvenance(ref: EventRef | null, actor: string | null, getEvent: (id: string) => StreamEvent | null, eventActor: (e: StreamEvent) => string | null): EventProvenance {
  if (!ref) return { status: 'unverified', reason: 'no_reference' };
  if (ref.eventId === null) return { status: 'none', runId: ref.runId };
  const e = getEvent(ref.eventId);
  if (!e) return { status: 'unverified', reason: 'event_missing' };
  const event: ProvenanceEvent = { id: e.id, platform: e.platform, type: e.type, sourceId: e.sourceId, occurredAt: e.occurredAt, test: e.test };
  const origin = readOrigin(e.data);
  if (origin || (e.platform === 'system' && ALWAYS_DERIVED.has(e.type))) {
    return { status: 'derived', runId: ref.runId, event, chain: origin ? origin.chain + 1 : 0, root: origin?.root ?? `event:${e.id}` };
  }
  const viewer = eventActor(e);
  if (viewer !== null && viewer !== actor) return { status: 'unverified', reason: 'actor_mismatch' };
  return { status: 'event', runId: ref.runId, event, redemption: redemptionOf(e) };
}

/** Riscatto di un evento originale; `null` se l'evento non è un riscatto Twitch o se manca un identificativo. */
function redemptionOf(e: StreamEvent): RedemptionProvenance | null {
  if (e.platform !== 'twitch' || e.type !== 'channel_points') return null;
  const { rewardId, redemptionId, broadcasterId } = e.data;
  if (typeof rewardId !== 'string' || !rewardId || typeof redemptionId !== 'string' || !redemptionId || !e.user?.id || !e.user.login) return null;
  return { rewardId, redemptionId, viewer: { id: e.user.id, login: e.user.login, displayName: e.user.displayName }, broadcasterId: typeof broadcasterId === 'string' && /^[1-9]\d{0,19}$/.test(broadcasterId) ? broadcasterId : null };
}
