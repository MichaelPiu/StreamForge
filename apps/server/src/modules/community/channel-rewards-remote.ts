/**
 * Aggiornamento su Twitch dei riscatti dei Channel Points e riconciliazione (Step 4.6.2c.2c, D-85, R1…R6, S1…S3).
 *
 * Servizio interno e **non collegato**: nessuna rotta, sotto-azione, ascoltatore o timer lo usa. Due operazioni distinte:
 * - `firstSend` consuma l'autorizzazione rilasciata dalla consegna e prova una sola volta l'aggiornamento;
 * - `reconcile` rilegge un riscatto con un'intenzione aperta. Legge soltanto: non può mai aggiornare Twitch.
 *
 * Un'intenzione trovata nel database non autorizza nulla. Dopo un arresto, un esito incerto o un invio trattenuto resta aperta e si
 * può solo rileggere. Non c'è garanzia di una sola applicazione su Twitch, e una lettura non dice chi ha cambiato lo stato.
 *
 * Un riscatto sospeso dopo un ripristino, o il cui collegamento lo è (D-93, Step 4.6.2c.3.4d), non si aggiorna e non si rilegge: intenzione e
 * stato restano com'erano. La risposta a una richiesta già partita si registra comunque, perché è un fatto avvenuto e non un nuovo invio.
 *
 * Nessuna transazione resta aperta durante un'attesa: dopo ogni risposta si riparte dallo stato salvato in quel momento.
 */
import { AuditLog } from '../../core/audit.ts';
import type { FinalStatus, RemoteRedemption, TwitchRedemptions } from '../../integrations/twitch/redemptions.ts';
import { redemptionRef, remoteConfigIssue, rewardHeld, type ChannelRewardDelivery, type FirstSend, type FirstSendGrant, type RemoteConfigIssue } from './channel-rewards-delivery.ts';
import { INTENT, type ChannelRewardsStore, type RemoteIntent, type RewardRedemptionKey, type RewardRedemptionRow } from './channel-rewards-store.ts';

/** Un'altra automazione può aggiornare lo stesso riscatto (D-86)? Solo `clear` permette l'invio. */
export type ExclusivityCheck = (row: RewardRedemptionRow) => 'clear' | 'conflict' | 'unknown';

export interface RemotePorts {
  now(): number;
  /** Operazioni legate alla sessione OAuth di questo momento; `null` se Twitch non è disponibile. */
  redemptions(broadcasterId: string): Pick<TwitchRedemptions, 'manageability' | 'read' | 'update'> | null;
  /** Controllo D-86, sincrono. Da indicare sempre: `null` significa «non ancora realizzato» e impedisce ogni invio. */
  exclusivity: ExclusivityCheck | null;
  /** Scrittura locale o voce di audit non riuscita: solo una segnalazione. */
  warn(what: 'persist' | 'audit', e: unknown, key: RewardRedemptionKey): void;
}

/** Perché l'aggiornamento non è partito, secondo i controlli locali. */
export type WithheldReason =
  | RemoteConfigIssue
  | 'intent_missing'
  /** Sospeso dopo un ripristino: nulla si annota sul riscatto. */
  | 'restore_hold'
  | 'remote_final'
  | 'local_mismatch'
  | 'exclusivity_unchecked'
  | 'exclusivity_unknown'
  | 'exclusivity_conflict'
  | 'check_failed'
  | 'connector_unavailable'
  | 'manageability_unknown'
  | 'not_manageable';

export interface RemoteResult {
  status:
    /** Autorizzazione assente, già usata o non rilasciata dalla consegna. */
    | 'no_authority'
    | 'no_intent'
    | 'withheld'
    | 'confirmed'
    /** Twitch ha rifiutato in modo riconoscibile. */
    | 'refused'
    | 'uncertain'
    /** Stato letto: come voluto, opposto, ancora in sospeso. */
    | 'matching'
    | 'opposite'
    | 'unfulfilled'
    /** «In sospeso» arrivato dopo uno stato finale: ignorato. */
    | 'stale'
    /** Due stati finali diversi: resta il primo, da verificare. */
    | 'contradiction'
    /** Lettura non utilizzabile. */
    | 'unread';
  code: string | null;
  intent: 'open' | 'closed';
  /** `false`: l'esito non è stato salvato. L'intenzione resta aperta e si può riconciliare. */
  persisted: boolean;
  audited: boolean;
}

type Handle = NonNullable<ReturnType<RemotePorts['redemptions']>>;
type Details = Record<string, string | number | boolean | null>;

export class ChannelRewardRemote {
  private readonly store: ChannelRewardsStore;
  private readonly delivery: Pick<ChannelRewardDelivery, 'consume' | 'coherent'>;
  private readonly p: RemotePorts;
  private readonly audit: AuditLog;

  constructor(store: ChannelRewardsStore, delivery: Pick<ChannelRewardDelivery, 'consume' | 'coherent'>, ports: RemotePorts) {
    this.store = store;
    this.delivery = delivery;
    this.p = ports;
    this.audit = new AuditLog(store.db);
  }

  /** L'unico invio automatico. L'autorizzazione si consuma subito, qualunque cosa accada dopo. */
  async firstSend(token: FirstSend): Promise<RemoteResult> {
    const g = this.delivery.consume(token);
    if (!g) return { status: 'no_authority', code: null, intent: 'closed', persisted: true, audited: true };
    const early = this.blockedBy(g);
    if (early) return this.withheld(g, early);

    let ops: Handle | null;
    try {
      ops = this.p.redemptions(g.key.broadcasterId);
      if (!ops) return this.withheld(g, 'connector_unavailable');
      const m = await ops.manageability(this.store.redemption(g.key)!.rewardId);
      if (m.state !== 'manageable') return this.withheld(g, m.state === 'not_manageable' ? 'not_manageable' : 'manageability_unknown', m.state === 'unknown' ? { cause: m.cause.outcome } : {});
    } catch {
      return this.withheld(g, 'check_failed');
    }

    let blocked: WithheldReason | null = this.blockedBy(g);
    if (blocked) return this.withheld(g, blocked);
    const { rewardId } = this.store.redemption(g.key)!;
    let out: Awaited<ReturnType<Handle['update']>>;
    try {
      // Subito prima di ogni invio, compreso il secondo dopo un 401: ciò che è cambiato durante le attese si vede qui.
      out = await ops.update(rewardId, g.key.redemptionId, g.wanted, () => (blocked = this.blockedBy(g)) === null);
    } catch {
      return this.keep(g, 'uncertain', 'unexpected');
    }
    if (out.outcome === 'confirmed') return this.observed(g, out.redemption, 'confirmed', { requests: out.requests, sessionChanged: out.sessionChanged });
    if (out.certainty === 'not_sent') return this.withheld(g, blocked ?? out.reason);
    const details: Details = { httpStatus: out.httpStatus, requests: out.requests, sessionChanged: out.sessionChanged };
    if (out.certainty === 'uncertain') return this.keep(g, 'uncertain', out.outcome, details);
    if (out.heldBack) details.heldBack = blocked ?? out.heldBack;
    if (out.outcome === 'invalid_request' || out.outcome === 'forbidden') return this.close(g, out.outcome, details);
    if (out.outcome !== 'not_found') return this.keep(g, 'refused', out.outcome, details);
    // 404: può voler dire «già concluso». Una sola lettura, mai un altro aggiornamento; nessuna se nel frattempo è sospeso o non si può sapere.
    if (this.heldNow(g.key) !== false) return this.keep(g, 'refused', out.outcome, details);
    return this.look(g, rewardId, ops, 'not_found', details);
  }

  /**
   * Rilegge un'intenzione aperta, anche dopo un riavvio. Non richiede né ottiene un'autorizzazione all'invio. Se è sospesa non legge e non
   * scrive nulla, neppure nell'audit (G6): la lettura voluta da un amministratore è un'operazione distinta (`ChannelRewardRecovery.inspect`).
   */
  async reconcile(key: RewardRedemptionKey): Promise<RemoteResult> {
    const row = this.store.redemption(key);
    if (!row?.remotePending) return { status: 'no_intent', code: null, intent: 'closed', persisted: true, audited: true };
    const g: FirstSendGrant = { key: { platform: row.platform, broadcasterId: row.broadcasterId, redemptionId: row.redemptionId }, wanted: row.remotePending };
    const held = this.heldNow(g.key);
    if (held) return { status: 'withheld', code: 'restore_hold', intent: 'open', persisted: true, audited: true };
    if (held === null) return this.keep(g, 'unread', 'check_failed', {}, false);
    let ops: Handle | null = null;
    try {
      ops = this.p.redemptions(g.key.broadcasterId);
    } catch {
      /* come se Twitch non fosse disponibile */
    }
    return ops ? this.look(g, row.rewardId, ops, null) : this.keep(g, 'unread', 'connector_unavailable', {}, false);
  }

  /** `null`: non si può sapere, e quindi nessuna nuova richiesta. */
  private heldNow(key: RewardRedemptionKey): boolean | null {
    try {
      return rewardHeld(this.store.db, key, this.store.redemption(key)?.linkId ?? null);
    } catch {
      return null;
    }
  }

  /** Tutti i controlli locali e sincroni; `null` se l'invio è ancora consentito. */
  private blockedBy(g: FirstSendGrant): WithheldReason | null {
    try {
      const row = this.store.redemption(g.key);
      if (!row) return 'intent_missing';
      if (rewardHeld(this.store.db, g.key, row.linkId)) return 'restore_hold';
      if (row.remoteStatus === 'fulfilled' || row.remoteStatus === 'canceled') return 'remote_final';
      if (row.remotePending !== g.wanted) return 'intent_missing';
      if ((row.localStatus !== 'delivered' && row.localStatus !== 'rejected') || INTENT[row.localStatus] !== g.wanted || !this.delivery.coherent(row)) return 'local_mismatch';
      const config = remoteConfigIssue(row, this.store.link(row.linkId), g.wanted);
      if (config) return config;
      if (!this.p.exclusivity) return 'exclusivity_unchecked';
      const alone = this.p.exclusivity(row);
      return alone === 'clear' ? null : alone === 'conflict' ? 'exclusivity_conflict' : 'exclusivity_unknown';
    } catch {
      return 'check_failed';
    }
  }

  /** Una lettura esatta. `after` è il rifiuto che l'ha resa necessaria: resta annotato se la lettura non è conclusiva. */
  private async look(g: FirstSendGrant, rewardId: string, ops: Handle, after: 'not_found' | null, details: Details = {}): Promise<RemoteResult> {
    let r: Awaited<ReturnType<Handle['read']>> | null = null;
    try {
      r = await ops.read(rewardId, g.key.redemptionId);
    } catch {
      /* lettura non utilizzabile */
    }
    const more: Details = after ? { ...details, after } : details;
    if (r?.outcome === 'observed') return this.observed(g, r.redemption, 'read', more, after);
    return this.keep(g, 'unread', after ?? r?.outcome ?? 'unexpected', { ...more, read: r?.outcome ?? 'unexpected' }, after !== null);
  }

  /** Stato confermato o letto. Contano lo stato già salvato e quello voluto, non l'ordine di arrivo. */
  private observed(g: FirstSendGrant, seen: RemoteRedemption, by: 'confirmed' | 'read', details: Details, after: string | null = null): RemoteResult {
    const status = seen.status.toLowerCase() as 'unfulfilled' | 'fulfilled' | 'canceled';
    const matches = seen.status === (g.wanted satisfies FinalStatus);
    const saved = this.persist(g, () => {
      const at = this.p.now();
      const how = this.store.observeRemote(g.key, status, at);
      if (how === 'contradiction') this.store.noteRemote(g.key, 'remote_contradiction', at);
      else if (how === 'recorded' && status !== 'unfulfilled') this.store.noteRemote(g.key, matches ? null : 'remote_opposite', at);
      else if (how === 'recorded' && after) this.store.noteRemote(g.key, `remote_${after}`, at);
      return how;
    });
    const result = saved === 'contradiction' || saved === 'stale' ? saved : status === 'unfulfilled' ? 'unfulfilled' : !matches ? 'opposite' : by === 'confirmed' ? 'confirmed' : 'matching';
    return this.finish(g, result, result === 'unfulfilled' ? after : null, saved !== undefined, { ...details, remote: status });
  }

  private withheld(g: FirstSendGrant, reason: string, details: Details = {}): RemoteResult {
    // Una sospensione non è un esito: non si scrive sul riscatto.
    return this.keep(g, 'withheld', 'not_sent', { ...details, reason }, reason !== 'restore_hold', reason);
  }

  /** L'intenzione resta com'è; su un riscatto consegnato, finché è aperta, si annota il motivo. */
  private keep(g: FirstSendGrant, status: RemoteResult['status'], code: string, details: Details = {}, note = true, shown = code): RemoteResult {
    const saved = note ? this.persist(g, () => (this.store.redemption(g.key)?.remotePending === g.wanted && this.store.noteRemote(g.key, `remote_${code}`, this.p.now()), true)) : true;
    return this.finish(g, status, shown, saved !== undefined, details);
  }

  /** Rifiuto definitivo: l'intenzione si chiude, lo stato remoto resta quello conosciuto. */
  private close(g: FirstSendGrant, code: 'invalid_request' | 'forbidden', details: Details): RemoteResult {
    const saved = this.persist(g, () => {
      const at = this.p.now();
      if (this.store.closeIntent(g.key, g.wanted, at)) this.store.noteRemote(g.key, `remote_${code}`, at);
      return true;
    });
    return this.finish(g, 'refused', code, saved !== undefined, details);
  }

  /** `undefined` se la scrittura fallisce: la richiesta a Twitch non si ripete per questo. */
  private persist<T>(g: FirstSendGrant, fn: () => T): T | undefined {
    try {
      return this.store.db.transaction(fn);
    } catch (e) {
      this.p.warn('persist', e, g.key);
      return undefined;
    }
  }

  /** Una voce di audit per operazione, dopo il salvataggio e separata da esso. Nessun testo ricevuto da Twitch. */
  private finish(g: FirstSendGrant, status: RemoteResult['status'], code: string | null, persisted: boolean, details: Details): RemoteResult {
    let intent: RemoteResult['intent'] = 'open';
    let audited = true;
    try {
      const wanted: RemoteIntent | null | undefined = this.store.redemption(g.key)?.remotePending;
      if (wanted !== g.wanted) intent = 'closed';
      this.audit.record({ actorType: 'system', action: `community.channel_reward_remote_${status}`, target: redemptionRef(g.key), details: { wanted: g.wanted, code, intent, persisted, ...details } });
    } catch (e) {
      audited = false;
      this.p.warn('audit', e, g.key);
    }
    return { status, code, intent, persisted, audited };
  }
}
