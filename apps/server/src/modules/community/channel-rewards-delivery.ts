/**
 * Acquisizione autentica e consegna all'inventario dei riscatti dei Channel Points (Step 4.6.2b, D-81…D-83, D-89).
 *
 * Unico servizio per ogni percorso: la sotto-azione `community.channel_reward` (`engine.provenance`) e, se servirà,
 * un ascoltatore di Community (`fromEvent`). L'identità viene solo dall'evento originale salvato nell'Event Bus, mai
 * dagli argomenti dell'automazione né dall'account collegato. Nessuna chiamata a Twitch e nessun evento pubblicato.
 *
 * Collegamenti a un'azione (D-84). Solo il wrapper legittimo può avviarla (`DeliveryAuthority.start`). Registro ed esecuzione in coda nascono
 * nella stessa transazione: al massimo un avvio automatico per riscatto. Che cosa faccia poi l'azione non si garantisce, e su Twitch non si
 * aggiorna nulla. Un avvio già registrato (`already_started`) non ne autorizza un altro.
 *
 * Autorità remota da non sprecare. Con un aggiornamento automatico previsto, chi non è il wrapper lascia a lui la consegna
 * (`wrapper_reserved`) e il wrapper aspetta che Twitch sia collegato (`twitch_unavailable`), finché gli restano tentativi.
 *
 * Atomicità. Riga del registro, operazione, movimenti, saldo e passaggio di stato stanno in UNA transazione esterna;
 * `InventoryService.grant()` vi partecipa con un savepoint. Un rifiuto dell'inventario annulla solo il savepoint e si
 * registra; un errore imprevisto si rilancia e annulla tutto, compresa l'acquisizione. Tutto è sincrono.
 *
 * Durata degli oggetti (D-92). L'acquisizione fissa in `applied` la durata effettiva: quella del collegamento o quella del
 * catalogo in quel momento; `null` significa solo «senza scadenza» e si chiede all'inventario in modo esplicito. La scadenza
 * assoluta parte dalla consegna riuscita, si calcola una volta e resta nell'operazione (D-65, D-73).
 *
 * Intenzione remota (Step 4.6.2c.2c, D-85). Se il collegamento lo prevede, l'esito locale e l'intenzione di aggiornare Twitch si
 * scrivono insieme. L'intenzione salvata non autorizza un invio: l'autorizzazione al primo e unico invio automatico è un oggetto in
 * memoria (`FirstSend`), rilasciato solo a transazione esterna confermata. Dopo un riavvio, un nuovo tentativo o Riesegui non esiste più.
 *
 * Sospensioni dopo un ripristino (D-93, Step 4.6.2c.3.4d). Se il riscatto o il suo collegamento è sospeso non si acquisisce, non si consegna,
 * non si riconosce e non si annota nulla: si controlla nella transazione, prima di ogni scrittura. Non è un rifiuto: nessuna intenzione.
 */
import { INVENTORY_LIMITS, type ChannelRewardLink, type InventoryOperation, type StreamEvent } from '@streamforge/shared';
import { AuditLog } from '../../core/audit.ts';
import type { Database } from '../../core/db/database.ts';
import { isHeld } from '../../core/restore-holds.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import { eventActor } from '../automation/engine.ts';
import { resolveProvenance, type EventProvenance } from '../automation/provenance.ts';
import { INTENT, type AppliedConfig, type ChannelRewardsStore, type RemoteIntent, type RewardRedemptionKey, type RewardRedemptionRow } from './channel-rewards-store.ts';
import { itemNameKey } from './inventory-names.ts';
import { automationContext, fingerprintOf, normalizeUser, type InventoryErrorCode, type InventoryService } from './inventory-service.ts';

/** Perché la provenienza non basta: nulla è stato registrato. */
export type UnverifiedReason = 'no_event' | 'derived' | 'unverified' | 'not_redemption' | 'test_event' | 'missing_broadcaster' | 'missing_timestamp' | 'invalid_identity';
/** Perché il riscatto non riguarda un collegamento attivo: nulla è cambiato. */
export type NotApplicableReason = 'no_link' | 'action_link' | 'link_disabled' | 'link_archived' | 'before_activation' | 'blocked'
  /** Lo consegna il wrapper del collegamento, l'unico che può poi aggiornare Twitch. */
  | 'wrapper_reserved'
  /** Annullato su Twitch, o annullamento già voluto: nessuna nuova consegna (R3). */
  | 'remote_canceled'
  /** Riscatto o collegamento sospeso dopo un ripristino, qualunque sia lo stato registrato: non è un esito del riscatto (D-93). */
  | 'restore_hold';
/** Rifiuti certi dell'inventario: definitivi per il percorso automatico, li riprende solo un operatore (D-85, D-88). */
export type RejectionReason = Extract<InventoryErrorCode, 'not_found' | 'disabled' | 'limit' | 'blocked'>;
/** Dati incoerenti: nessuna consegna e nessuna correzione, serve una riconciliazione. */
export type ConflictReason = 'redemption_mismatch' | 'snapshot_invalid' | 'operation_mismatch' | 'operation_missing' | 'operation_unexpected' | 'unexpected_state';

export type DeliveryOutcome =
  | { status: 'delivered' | 'already_delivered'; opId: string; itemId: string; itemName: string; quantity: number }
  /** Collegamento a un'azione: esecuzione accodata ora, o già in passato. Non dice com'è finita. */
  | { status: 'started' | 'already_started'; runId: string }
  | { status: 'not_applicable'; error: NotApplicableReason }
  | { status: 'rejected'; error: string }
  /** `busy`, `twitch_unavailable`: riscatto registrato, consegna da ripetere. `database_busy`: nessuna scrittura. */
  | { status: 'temporary'; error: 'busy' | 'database_busy' | 'twitch_unavailable' }
  /** Richiesta che l'inventario non accetta (es. scadenza oltre il massimo): riscatto in attesa, non è un rifiuto dello spettatore. */
  | { status: 'configuration_error'; error: 'invalid' }
  | { status: 'conflict'; error: ConflictReason }
  | { status: 'unverified'; error: UnverifiedReason };

export interface DeliveryPorts {
  now(): number;
  /** Evento salvato nell'Event Bus. */
  event(id: string): StreamEvent | null;
  blocked(platform: string, login: string): boolean;
  /** Incoerenza o errore di configurazione da riconciliare a mano: solo una segnalazione. */
  report(reason: ConflictReason | 'configuration_error', key: RewardRedemptionKey): void;
  /** Voce di audit non scritta: l'esito resta valido. */
  auditFailed?(e: unknown): void;
}

/** Che cosa può fare chi chiede la consegna. Si interroga dentro la transazione: risposte sincrone, senza rete. */
export interface DeliveryAuthority {
  /** Accoda l'azione e ne restituisce l'esecuzione, `null` se non si può avviare. L'intera funzione è `null` per chi non è il wrapper del collegamento. */
  start(link: ChannelRewardLink): ((actionId: string) => string | null) | null;
  /** Perché conviene non consegnare adesso un riscatto da aggiornare poi su Twitch. */
  postpone(link: ChannelRewardLink): 'wrapper_reserved' | 'twitch_unavailable' | null;
}

/**
 * Autorizzazione al primo invio automatico di un'intenzione appena confermata. Non contiene nulla: vale solo l'oggetto stesso, per la
 * consegna che l'ha rilasciato e una volta sola. Copiarlo, serializzarlo o costruirne un altro non autorizza niente.
 */
export class FirstSend {
  readonly #opaque = true;
  /** Mai utile fuori da qui: esiste perché il tipo non sia un oggetto qualunque. */
  static is(x: unknown): x is FirstSend {
    return typeof x === 'object' && x !== null && #opaque in x;
  }
}
export interface FirstSendGrant {
  key: RewardRedemptionKey;
  wanted: RemoteIntent;
}

/** Motivo per cui un riscatto non si aggiorna su Twitch in automatico: servono insieme la configurazione fissata e quella attuale (R2). */
export type RemoteConfigIssue = 'snapshot_not_authorized' | 'link_mismatch' | 'link_unavailable' | 'option_disabled';
export function remoteConfigIssue(row: RewardRedemptionRow, link: ChannelRewardLink | null, wanted: RemoteIntent): RemoteConfigIssue | null {
  const option = wanted === 'FULFILLED' ? 'autoFulfill' : 'autoCancel';
  if (row.applied.kind !== 'inventory' || row.applied[option] !== true) return 'snapshot_not_authorized';
  if (!link || link.archivedAt !== null || !link.enabled || link.activeSince === null || row.redeemedAt < link.activeSince) return 'link_unavailable';
  if (link.kind !== 'inventory' || link.platform !== row.platform || link.broadcasterId !== row.broadcasterId || link.rewardId !== row.rewardId) return 'link_mismatch';
  return link[option] ? null : 'option_disabled';
}

/** Riscatto autentico: ogni campo viene dalla notifica originale. */
interface AuthenticRedemption extends RewardRedemptionKey {
  rewardId: string;
  user: string;
  displayName: string;
  redeemedAt: number;
  /** Stato finale già presente nella notifica (es. ricompensa che salta la coda di Twitch). */
  remote: 'fulfilled' | 'canceled' | null;
  runId: string;
}

const ID = /^[0-9A-Za-z_-]{1,80}$/;
const DEFINITIVE: ReadonlySet<InventoryErrorCode> = new Set(['not_found', 'disabled', 'limit', 'blocked']);
/** Identificativo stabile con cui l'inventario registra chi ha consegnato: non dipende da azione, nodo o collegamento. */
export const SOURCE_ID = 'channel-rewards';

/** Riferimento canonico `piattaforma:canale:riscatto`: al massimo 108 caratteri, mai troncato. */
export const redemptionRef = (k: RewardRedemptionKey): string => `${k.platform}:${k.broadcasterId}:${k.redemptionId}`;
/** Chiave dell'inventario (D-81): dipende solo dall'identità canonica. */
export const redemptionIdemKey = (k: RewardRedemptionKey): string => `cprw:${redemptionRef(k)}`;

/**
 * Il riscatto, o il collegamento da cui dipende, ha una sospensione attiva (D-93)? Un collegamento sospeso ferma ciò che usa la sua autorità,
 * non ogni riscatto della ricompensa (G4). Sincrona e senza memoria; un errore di lettura si propaga e non vale mai «libero».
 */
export const rewardHeld = (db: Database, k: RewardRedemptionKey, linkId: string | null): boolean => isHeld(db, 'redemption', redemptionRef(k)) || (linkId !== null && isHeld(db, 'link', linkId));

/** Istante UTC della notifica Twitch (RFC 3339, fino ai nanosecondi) in millisecondi; `null` se non è valido. */
export function parseRedeemedAt(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/.test(v)) return null;
  const ms = Date.parse(v);
  // Un giorno o un'ora inesistenti verrebbero spostati in avanti: il confronto li scopre.
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_TIME_MS && new Date(ms).toISOString().slice(0, 19) === v.slice(0, 19) ? ms : null;
}

/** SQLITE_BUSY o SQLITE_LOCKED, anche nelle varianti estese. */
export const isBusy = (e: unknown): boolean => {
  const code = e instanceof Error ? (e as Error & { errcode?: unknown }).errcode : undefined;
  return typeof code === 'number' && [5, 6].includes(code & 0xff);
};

export class ChannelRewardDelivery {
  private readonly store: ChannelRewardsStore;
  private readonly inventory: InventoryService;
  private readonly p: DeliveryPorts;
  private readonly audit: AuditLog;
  private readonly granted = new WeakMap<FirstSend, FirstSendGrant>();

  constructor(store: ChannelRewardsStore, inventory: InventoryService, ports: DeliveryPorts) {
    this.store = store;
    this.inventory = inventory;
    this.p = ports;
    this.audit = new AuditLog(store.db);
  }

  /** Percorso diretto da un evento del bus. L'evento passato indica solo quale rileggere. */
  fromEvent(e: Pick<StreamEvent, 'id'>): DeliveryOutcome {
    const saved = this.p.event(e.id);
    return this.fromProvenance(resolveProvenance({ eventId: e.id, runId: `event:${e.id}` }, saved ? eventActor(saved) : null, (id) => this.p.event(id), eventActor));
  }

  /** Percorso Automation: `prov` è il risultato di `engine.provenance(ctx)`. Un'eventuale intenzione resta salvata, senza autorizzazione all'invio. */
  fromProvenance(prov: EventProvenance): DeliveryOutcome {
    return this.run(prov).outcome;
  }

  /**
   * Come `fromProvenance`, e in più l'autorizzazione al primo invio se **questa** chiamata ha creato l'intenzione. Dentro una
   * transazione altrui il risultato può ancora essere annullato: in quel caso nessuna autorizzazione, né ora né dopo.
   */
  deliver(prov: EventProvenance, by: DeliveryAuthority | null = null): { outcome: DeliveryOutcome; firstSend: FirstSend | null } {
    const { outcome, intent } = this.run(prov, by);
    if (!intent || this.store.db.health.depth !== 0) return { outcome, firstSend: null };
    const firstSend = new FirstSend();
    this.granted.set(firstSend, intent);
    return { outcome, firstSend };
  }

  /** Consuma l'autorizzazione: la seconda volta, o con un oggetto non rilasciato da qui, `null`. */
  consume(token: FirstSend): FirstSendGrant | null {
    const g = FirstSend.is(token) ? this.granted.get(token) : undefined;
    if (!g) return null;
    this.granted.delete(token);
    return g;
  }

  /** L'inventario conferma l'esito locale? Consegna: la sua operazione. Rifiuto: nessuna operazione. Sola lettura. */
  coherent(row: RewardRedemptionRow): boolean {
    const op = this.inventory.store.operationByKey(redemptionIdemKey(row));
    if (row.localStatus === 'rejected') return op === null;
    const a = this.snapshot(row.applied);
    return row.localStatus === 'delivered' && a !== null && op !== null && op.id === row.opId && this.matches(op, row, a);
  }

  /** Che cosa prova l'inventario su questo riscatto: la sua operazione, se c'è, e se è proprio la sua consegna. Sola lettura. */
  proof(row: RewardRedemptionRow): { op: InventoryOperation | null; matches: boolean; snapshot: { itemId: string; quantity: number; expiresInSec: number | null } | null } {
    const op = this.inventory.store.operationByKey(redemptionIdemKey(row));
    const snapshot = this.snapshot(row.applied);
    return { op, matches: op !== null && snapshot !== null && this.matches(op, row, snapshot) && (row.opId === null || row.opId === op.id), snapshot };
  }

  private run(prov: EventProvenance, by: DeliveryAuthority | null = null): { outcome: DeliveryOutcome; intent: FirstSendGrant | null } {
    const r = this.authentic(prov);
    if (typeof r === 'string') return { outcome: { status: 'unverified', error: r }, intent: null };
    const key: RewardRedemptionKey = { platform: r.platform, broadcasterId: r.broadcasterId, redemptionId: r.redemptionId };
    const fresh: { wanted: RemoteIntent | null } = { wanted: null };
    let out: DeliveryOutcome;
    try {
      out = this.store.db.transaction(() => this.process(r, fresh, by));
    } catch (e) {
      if (isBusy(e)) return { outcome: { status: 'temporary', error: 'database_busy' }, intent: null };
      throw e;
    }
    if (fresh.wanted) {
      try {
        this.audit.record({ actorType: 'system', action: 'community.channel_reward_intent_created', target: redemptionRef(key), details: { wanted: fresh.wanted } });
      } catch (e) {
        this.p.auditFailed?.(e);
      }
    }
    if (out.status === 'started') {
      try {
        this.audit.record({ actorType: 'system', action: 'community.channel_reward_action_started', target: redemptionRef(key), details: { runId: out.runId } });
      } catch (e) {
        this.p.auditFailed?.(e);
      }
    }
    return { outcome: this.shown(out, r, key), intent: fresh.wanted ? { key, wanted: fresh.wanted } : null };
  }

  private shown(out: DeliveryOutcome, r: AuthenticRedemption, key: RewardRedemptionKey): DeliveryOutcome {
    if (out.status === 'conflict' || out.status === 'configuration_error') this.p.report(out.status === 'conflict' ? out.error : out.status, key);
    // D-73: a un utente bloccato non si restituisce l'esito salvato. Registro e inventario non cambiano.
    if (out.status === 'already_delivered' && this.isBlocked(r.user)) return { status: 'not_applicable', error: 'blocked' };
    return out;
  }

  private isBlocked(user: string): boolean {
    const u = normalizeUser(user)!;
    return this.p.blocked(u.platform, u.login);
  }

  private authentic(prov: EventProvenance): AuthenticRedemption | UnverifiedReason {
    if (prov.status !== 'event') return prov.status === 'none' ? 'no_event' : prov.status;
    if (prov.event.test) return 'test_event';
    const d = prov.redemption;
    if (!d) return 'not_redemption';
    if (d.broadcasterId === null) return 'missing_broadcaster';
    const data = this.p.event(prov.event.id)?.data;
    const redeemedAt = parseRedeemedAt(data?.redeemedAt);
    if (redeemedAt === null) return 'missing_timestamp';
    const user = normalizeUser(`twitch:${d.viewer.login}`);
    if (!user || !ID.test(d.redemptionId) || !ID.test(d.rewardId)) return 'invalid_identity';
    return { platform: 'twitch', broadcasterId: d.broadcasterId, redemptionId: d.redemptionId, rewardId: d.rewardId, user: user.key, displayName: d.viewer.displayName, redeemedAt, remote: data?.redemptionStatus === 'fulfilled' || data?.redemptionStatus === 'canceled' ? data.redemptionStatus : null, runId: prov.runId };
  }

  /** Dentro la transazione esterna: un'eccezione annulla ogni scrittura, acquisizione compresa. */
  private process(r: AuthenticRedemption, fresh: { wanted: RemoteIntent | null }, by: DeliveryAuthority | null): DeliveryOutcome {
    const known = this.store.redemption(r);
    if (known) {
      if (known.rewardId !== r.rewardId || known.user.toLowerCase() !== r.user || known.redeemedAt !== r.redeemedAt) return { status: 'conflict', error: 'redemption_mismatch' };
      if (this.held(known, known.linkId)) return { status: 'not_applicable', error: 'restore_hold' };
      return this.advance(known, r, fresh, by);
    }
    // Canale e ricompensa del riscatto coincidono con quelli del collegamento perché è così che lo si cerca.
    const link = this.store.linkOf(r.broadcasterId, r.rewardId);
    if (this.held(r, link?.id ?? null)) return { status: 'not_applicable', error: 'restore_hold' };
    if (!link) return { status: 'not_applicable', error: 'no_link' };
    if (link.kind !== 'inventory' && !by?.start(link)) return { status: 'not_applicable', error: 'action_link' };
    const closed = this.closed(link.id, r.redeemedAt);
    if (closed) return { status: 'not_applicable', error: closed };
    if (this.postponed(link, r.remote, by) === 'wrapper_reserved') return { status: 'not_applicable', error: 'wrapper_reserved' };
    const { row } = this.store.acquire({ linkId: link.id, redemptionId: r.redemptionId, user: r.user, redeemedAt: r.redeemedAt, at: this.p.now() })!;
    if (r.remote) this.store.observeRemote(row, r.remote, this.p.now());
    return this.advance(r.remote ? this.store.redemption(row)! : row, r, fresh, by);
  }

  /** Una lettura non riuscita annulla la transazione, con un errore diverso dalla sospensione; un database occupato resta temporaneo. */
  private held(k: RewardRedemptionKey, linkId: string | null): boolean {
    try {
      return rewardHeld(this.store.db, k, linkId);
    } catch (e) {
      if (isBusy(e)) throw e;
      throw new Error(`Consegna Channel Points: impossibile verificare le sospensioni dopo un ripristino (${e instanceof Error ? e.message : String(e)})`, { cause: e });
    }
  }

  /** Motivo per cui il collegamento non può consegnare ora; vale anche per un riscatto già registrato ma non concluso. */
  private closed(linkId: string, redeemedAt: number): NotApplicableReason | null {
    const l = this.store.link(linkId);
    if (!l) return 'no_link';
    if (l.archivedAt !== null) return 'link_archived';
    if (!l.enabled || l.activeSince === null) return 'link_disabled';
    return redeemedAt < l.activeSince ? 'before_activation' : null;
  }

  /** Solo se un aggiornamento automatico è previsto e ancora possibile: altrimenti non c'è nessuna autorità da conservare. */
  private postponed(link: ChannelRewardLink | null, remote: string | null, by: DeliveryAuthority | null): ReturnType<DeliveryAuthority['postpone']> {
    if (!by || link?.kind !== 'inventory' || !(link.autoFulfill || link.autoCancel) || remote === 'fulfilled' || remote === 'canceled') return null;
    return by.postpone(link);
  }

  /** Collegamento a un'azione (D-84). Lo stato registrato decide da solo: un duplicato non avvia nulla. */
  private startAction(row: RewardRedemptionRow, start: (actionId: string) => string | null): DeliveryOutcome {
    if (row.localStatus === 'started' && row.runId) return { status: 'already_started', runId: row.runId };
    if (row.localStatus === 'rejected') return { status: 'rejected', error: row.errorCode ?? 'unknown' };
    if (row.localStatus !== 'received') return this.conflict(row, 'unexpected_state');
    if (row.remoteStatus === 'canceled') return { status: 'not_applicable', error: 'remote_canceled' };
    const closed = this.closed(row.linkId, row.redeemedAt);
    if (closed) return { status: 'not_applicable', error: closed };
    const reject = (errorCode: string): DeliveryOutcome => {
      this.store.settle(row, { status: 'rejected', errorCode }, this.p.now());
      return { status: 'rejected', error: errorCode };
    };
    if (this.isBlocked(row.user)) return reject('blocked');
    const runId = row.applied.targetActionId ? start(row.applied.targetActionId) : null;
    if (!runId) return reject('action_unavailable');
    this.store.start(row, runId, this.p.now());
    return { status: 'started', runId };
  }

  private advance(row: RewardRedemptionRow, r: AuthenticRedemption, fresh: { wanted: RemoteIntent | null }, by: DeliveryAuthority | null): DeliveryOutcome {
    const link = this.store.link(row.linkId);
    if (row.applied.kind === 'action') {
      const start = (link && by?.start(link)) ?? null;
      return start ? this.startAction(row, start) : { status: 'not_applicable', error: 'action_link' };
    }
    const a = this.snapshot(row.applied);
    if (!a) return this.conflict(row, 'snapshot_invalid');
    const op = this.inventory.store.operationByKey(redemptionIdemKey(row));
    switch (row.localStatus) {
      case 'delivered':
        if (!op) return this.conflict(row, 'operation_missing');
        return op.id === row.opId && this.matches(op, row, a) ? this.already(op) : this.conflict(row, 'operation_mismatch');
      case 'rejected':
        // Il motivo del rifiuto resta nel registro anche se l'inventario lo contraddice.
        return op ? { status: 'conflict', error: 'operation_unexpected' } : { status: 'rejected', error: row.errorCode ?? 'unknown' };
      case 'started':
        return this.conflict(row, 'unexpected_state');
      case 'received':
        break;
    }
    if (op) {
      if (!this.matches(op, row, a)) return this.conflict(row, 'operation_mismatch');
      // Consegna di un momento precedente, riconosciuta: Twitch può già aver ricevuto un aggiornamento, quindi nessuna intenzione (S1).
      this.store.settle(row, { status: 'delivered', opId: op.id }, this.p.now());
      return this.already(op);
    }
    if (row.remoteStatus === 'canceled' || row.remotePending === 'CANCELED') return { status: 'not_applicable', error: 'remote_canceled' };
    const closed = this.closed(row.linkId, row.redeemedAt);
    if (closed) return { status: 'not_applicable', error: closed };

    const later = this.postponed(link, row.remoteStatus, by);
    if (later === 'wrapper_reserved') return { status: 'not_applicable', error: later };
    if (later) {
      this.store.note(row, later, this.p.now());
      return { status: 'temporary', error: later };
    }

    const g = this.inventory.grant(automationContext({ actionId: SOURCE_ID, runId: r.runId, actingUser: row.user }), {
      idemKey: redemptionIdemKey(row),
      user: row.user,
      displayName: r.displayName,
      item: a.itemId,
      quantity: a.quantity,
      expiresInSec: a.expiresInSec,
      reason: 'Riscatto Channel Points',
      ref: redemptionRef(row),
    });
    if (g.ok) {
      // La chiave è appena stata cercata in questa transazione: un duplicato qui sarebbe un errore.
      if (g.duplicate) throw new Error('Consegna Channel Points: operazione già presente');
      this.conclude(row, { status: 'delivered', opId: g.result.opId }, fresh);
      return { status: 'delivered', opId: g.result.opId, itemId: g.result.itemId, itemName: g.result.itemName, quantity: g.result.quantity };
    }
    if (g.error === 'busy') {
      this.store.note(row, 'busy', this.p.now());
      return { status: 'temporary', error: 'busy' };
    }
    if (g.error === 'invalid') {
      this.store.note(row, 'configuration_error', this.p.now());
      return { status: 'configuration_error', error: 'invalid' };
    }
    if (!DEFINITIVE.has(g.error)) throw new Error(`Consegna Channel Points: esito inatteso dell'inventario (${g.error})`);
    this.conclude(row, { status: 'rejected', errorCode: g.error }, fresh);
    return { status: 'rejected', error: g.error };
  }

  /** Esito locale e, se autorizzata, intenzione remota: una sola scrittura. */
  private conclude(row: RewardRedemptionRow, to: Parameters<ChannelRewardsStore['settle']>[1], fresh: { wanted: RemoteIntent | null }): void {
    const wanted = INTENT[to.status];
    const open = row.remotePending === null && row.remoteStatus !== 'fulfilled' && row.remoteStatus !== 'canceled';
    const intent = open && remoteConfigIssue(row, this.store.link(row.linkId), wanted) === null;
    this.store.settle(row, to, this.p.now(), intent);
    if (intent) fresh.wanted = wanted;
  }

  private snapshot(a: AppliedConfig): { itemId: string; quantity: number; expiresInSec: number | null } | null {
    const { kind, itemId, quantity, expiresInSec } = a;
    if (kind !== 'inventory' || typeof itemId !== 'string' || !itemId) return null;
    if (!Number.isSafeInteger(quantity) || quantity! < 1 || quantity! > INVENTORY_LIMITS.maxGrant) return null;
    if (expiresInSec !== null && (!Number.isSafeInteger(expiresInSec) || expiresInSec < 1)) return null;
    return { itemId, quantity: quantity!, expiresInSec };
  }

  /**
   * L'operazione è proprio la consegna di questo riscatto? La sola chiave non basta (D-81): si confrontano tipo, autore,
   * riferimento, richiesta (utente, oggetto, quantità, durata: è il fingerprint di `grant`), risultato e movimenti.
   */
  private matches(op: InventoryOperation, row: RewardRedemptionRow, a: { itemId: string; quantity: number; expiresInSec: number | null }): boolean {
    const user = row.user.toLowerCase();
    const fingerprint = fingerprintOf({ op: 'grant', ctx: 'automation', user, item: itemNameKey(a.itemId), quantity: a.quantity, expiresInSec: a.expiresInSec, expiresAt: null, permanent: a.expiresInSec === null || undefined });
    if (op.kind !== 'grant' || op.actor !== `automation:${SOURCE_ID}` || op.ref !== redemptionRef(row) || op.fingerprint !== fingerprint) return false;
    if (op.result.itemId !== a.itemId || op.result.user !== user || op.result.quantity !== a.quantity) return false;
    const m = this.store.movesOf(op.id);
    return m.length === 1 && m[0]!.user.toLowerCase() === user && m[0]!.itemId === a.itemId && m[0]!.delta === a.quantity;
  }

  private already(op: InventoryOperation): DeliveryOutcome {
    return { status: 'already_delivered', opId: op.id, itemId: String(op.result.itemId), itemName: String(op.result.itemName), quantity: Number(op.result.quantity) };
  }

  /** Annota l'incoerenza senza cambiare stato, configurazione o inventario. */
  private conflict(row: RewardRedemptionRow, error: ConflictReason): DeliveryOutcome {
    this.store.note(row, error, this.p.now());
    return { status: 'conflict', error };
  }
}
