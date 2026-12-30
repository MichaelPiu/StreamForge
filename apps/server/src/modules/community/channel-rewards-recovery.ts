/**
 * Recupero manuale di un riscatto dei Channel Points (Step 4.6.3, D-88, A7).
 *
 * Un riscatto alla volta, scelto da un amministratore e verificato su Twitch in quel momento. Serve quando il percorso automatico non può
 * concludere: riscatto assente dal backup ripristinato, rimasto a metà, o rifiutato. Non ripubblica l'evento originale, non ricostruisce la
 * sua provenienza, non avvia azioni e non modifica Twitch: consegna soltanto l'oggetto previsto, con la stessa chiave della consegna
 * automatica (D-81), quindi al massimo una volta **in questo database**.
 *
 * Che cosa non si può sapere. Un ripristino cancella la storia successiva al backup: un riscatto assente, o ancora aperto, può essere già
 * stato consegnato. L'assenza dal registro non prova nulla, e per questo l'operatore deve confermarlo (`duplicate_delivery_possible`).
 *
 * Autorità. Per un riscatto assente serve un collegamento che risultasse attivo prima di un ripristino (lo dice la sua sospensione), e il
 * riscatto dev'essere successivo a quell'attivazione. Quelli successivi a una nuova attivazione sono riscatti nuovi: percorso ordinario.
 */
import type { ChannelRewardLink, RecoveryAcknowledgement } from '@streamforge/shared';
import { AuditLog } from '../../core/audit.ts';
import { ulid } from '../../core/ids.ts';
import { holdsOf } from '../../core/restore-recovery.ts';
import type { RedemptionDetails, TwitchRedemptions } from '../../integrations/twitch/redemptions.ts';
import { isBusy, parseRedeemedAt, redemptionIdemKey, redemptionRef, rewardHeld, SOURCE_ID, type ChannelRewardDelivery } from './channel-rewards-delivery.ts';
import type { ChannelRewardRemote, RemoteResult } from './channel-rewards-remote.ts';
import type { AppliedConfig, ChannelRewardsStore, RewardRedemptionKey, RewardRedemptionRow } from './channel-rewards-store.ts';
import { automationContext, normalizeUser, type InventoryService } from './inventory-service.ts';
import { CommunityError } from './service.ts';

export interface RecoveryPorts {
  now(): number;
  /** Operazioni legate alla sessione OAuth di questo momento; `null` se Twitch non è disponibile. */
  redemptions(broadcasterId: string): Pick<TwitchRedemptions, 'inspect'> | null;
}
export interface Operator {
  userId: string;
  ip: string;
}
/** Riscatto letto adesso da Twitch. */
export interface Seen {
  status: RedemptionDetails['status'];
  user: string;
  displayName: string;
  redeemedAt: number;
}

const MESSAGES = {
  restore_hold: 'Il riscatto o il suo collegamento è ancora sospeso dopo un ripristino: rilascia prima la sospensione',
  action_link: 'Il collegamento avvia un’azione: il recupero consegna solo oggetti dell’inventario',
  other_link: 'Il riscatto è registrato con un altro collegamento',
  unexpected_state: 'Stato del riscatto non gestito',
  snapshot_invalid: 'La configurazione registrata per il riscatto non è valida',
  operation_mismatch: 'L’inventario contiene un’operazione con la chiave di questo riscatto ma con dati diversi: va verificata a mano',
  operation_missing: 'Il riscatto risulta consegnato ma l’operazione dell’inventario manca: va verificato a mano',
  operation_unexpected: 'L’inventario contiene già un’operazione per questo riscatto: nessuna seconda consegna',
  remote_canceled: 'Su Twitch il riscatto è annullato: i punti sono stati restituiti, nessuna consegna',
  remote_intent_open: 'C’è un aggiornamento su Twitch dall’esito incerto: prima verificalo o chiudilo',
  redemption_mismatch: 'Spettatore o data su Twitch non corrispondono al riscatto registrato',
  link_never_active: 'Il collegamento non risulta attivo prima di un ripristino: nulla prova che il riscatto fosse di sua competenza',
  before_activation: 'Il riscatto precede l’attivazione del collegamento',
  not_historical: 'Il riscatto è successivo all’attivazione attuale del collegamento: è nuovo, lo gestisce il percorso ordinario',
  remote_unread: 'Lo stato attuale su Twitch non è leggibile: senza una verifica aggiornata non si recupera nulla',
} as const;
export type Blocker = keyof typeof MESSAGES;
/** Che cosa accetta chi conferma. Lo si mostra per intero: una conferma generica non basta. */
const ACKNOWLEDGE: Record<RecoveryAcknowledgement, string> = {
  duplicate_delivery_possible:
    'POSSIBILE CONSEGNA DUPLICATA. Dopo il backup questo riscatto può essere già stato consegnato, e il ripristino ha cancellato ogni prova. Se è così, recuperandolo lo spettatore riceverà l’oggetto una seconda volta',
  remote_fulfilled: 'Su Twitch il riscatto risulta già completato: qualcuno può averlo già gestito, anche consegnando l’oggetto',
  previously_rejected: 'StreamForge aveva rifiutato questo riscatto: recuperandolo lo spettatore riceverà comunque l’oggetto',
};

export interface Assessment {
  link: ChannelRewardLink;
  key: RewardRedemptionKey;
  row: RewardRedemptionRow | null;
  applied: AppliedConfig;
  result: 'recoverable' | 'already_delivered' | 'blocked';
  blocker: Blocker | null;
  acknowledge: RecoveryAcknowledgement[];
}
export interface Recovered {
  status: 'recovered' | 'already_delivered';
  opId: string;
  itemId: string;
  itemName: string;
  quantity: number;
  remote: 'UNFULFILLED' | 'FULFILLED' | null;
}

/** Twitch può riportare la data con una precisione diversa tra notifica e lettura: si confronta il secondo. */
const second = (ms: number) => Math.floor(ms / 1000);

export class ChannelRewardRecovery {
  private readonly store: ChannelRewardsStore;
  private readonly inventory: InventoryService;
  private readonly delivery: Pick<ChannelRewardDelivery, 'proof'>;
  private readonly remote: Pick<ChannelRewardRemote, 'reconcile'>;
  private readonly p: RecoveryPorts;
  private readonly audit: AuditLog;

  constructor(store: ChannelRewardsStore, inventory: InventoryService, delivery: Pick<ChannelRewardDelivery, 'proof'>, remote: Pick<ChannelRewardRemote, 'reconcile'>, ports: RecoveryPorts) {
    this.store = store;
    this.inventory = inventory;
    this.delivery = delivery;
    this.remote = remote;
    this.p = ports;
    this.audit = new AuditLog(store.db);
  }

  /** Consulta senza cambiare nulla. Legge Twitch anche se il riscatto è sospeso (G6): lo ha chiesto un operatore, e il registro resta com'è. */
  async inspect(linkId: string, redemptionId: string, by: Operator): Promise<{ assessment: Assessment; seen: Seen | { code: string } }> {
    const { key, link } = this.assess(linkId, redemptionId, null);
    const seen = await this.look(link, redemptionId);
    const assessment = this.assess(linkId, redemptionId, 'code' in seen ? null : seen);
    if ('code' in seen && assessment.result === 'recoverable') Object.assign(assessment, { result: 'blocked', blocker: 'remote_unread' });
    this.record(by, 'community.channel_reward_recovery_inspected', key, { linkId, result: assessment.result, blocker: assessment.blocker, remote: 'code' in seen ? seen.code : seen.status });
    return { assessment, seen };
  }

  /**
   * Recupera un riscatto. `acknowledge` deve essere esattamente ciò che risulta da confermare adesso: se nel frattempo è cambiato, si
   * rifiuta. Verifica remota, poi una sola transazione con tutti i controlli ripetuti: riscatto, consegna, esito e audit insieme o niente.
   */
  async recover(o: { linkId: string; redemptionId: string; reason: string; acknowledge: readonly string[] }, by: Operator): Promise<Recovered> {
    const before = this.assess(o.linkId, o.redemptionId, null);
    if (before.result === 'blocked') throw this.refuse(before.blocker!);
    // Già consegnato qui: non serve chiedere a Twitch.
    const seen = before.result === 'already_delivered' && before.row?.localStatus === 'delivered' ? null : await this.look(before.link, o.redemptionId);
    if (seen && 'code' in seen) throw new CommunityError(503, 'remote_unread', `${MESSAGES.remote_unread} (${seen.code})`);
    try {
      return this.store.db.transaction(() => this.apply(o, seen, by));
    } catch (e) {
      if (isBusy(e)) throw new CommunityError(503, 'database_busy', 'Database occupato: nulla è stato registrato, riprova');
      throw e;
    }
  }

  private apply(o: { linkId: string; redemptionId: string; reason: string; acknowledge: readonly string[] }, seen: Seen | null, by: Operator): Recovered {
    const a = this.assess(o.linkId, o.redemptionId, seen);
    if (a.result === 'blocked') throw this.refuse(a.blocker!);
    const remote = seen && seen.status !== 'CANCELED' ? seen.status : null;
    if (a.result === 'already_delivered') {
      const row = a.row!;
      const { op } = this.delivery.proof(row);
      if (row.localStatus === 'received') {
        // Consegna già avvenuta e riconosciuta nell'inventario: si aggiorna solo il registro.
        this.store.settle(row, { status: 'delivered', opId: op!.id }, this.p.now());
        if (seen) this.store.observeRemote(row, seen.status.toLowerCase() as 'unfulfilled', this.p.now());
        this.record(by, 'community.channel_reward_recovered', a.key, { linkId: o.linkId, opId: op!.id, recognized: true, remote, reason: o.reason });
      }
      return { status: 'already_delivered', opId: op!.id, itemId: String(op!.result.itemId), itemName: String(op!.result.itemName), quantity: Number(op!.result.quantity), remote };
    }
    // Senza una lettura si arriva qui solo se la consegna trovata prima dell'attesa non c'è più.
    if (!seen) throw this.refuse('remote_unread');
    const missing = a.acknowledge.filter((x) => !o.acknowledge.includes(x));
    if (missing.length || new Set(o.acknowledge).size !== a.acknowledge.length || o.acknowledge.length !== a.acknowledge.length)
      throw new CommunityError(409, 'confirmation_required', `Le conferme non corrispondono alla situazione attuale. Richieste: ${a.acknowledge.map((x) => `${x} (${ACKNOWLEDGE[x]})`).join('; ') || 'nessuna'}`);

    const row = a.row ?? this.store.acquire({ linkId: o.linkId, redemptionId: o.redemptionId, user: seen.user, redeemedAt: seen.redeemedAt, at: this.p.now() })!.row;
    const s = this.delivery.proof(row).snapshot;
    if (!s) throw this.refuse('snapshot_invalid');
    // Stesso contesto, chiave e riferimento della consegna automatica: sono ciò che fa riconoscere l'operazione da ogni altro percorso.
    const g = this.inventory.grant(automationContext({ actionId: SOURCE_ID, runId: `recovery:${ulid()}`, actingUser: row.user }), {
      idemKey: redemptionIdemKey(row),
      user: row.user,
      displayName: seen.displayName,
      item: s.itemId,
      quantity: s.quantity,
      expiresInSec: s.expiresInSec,
      reason: 'Riscatto Channel Points (recupero)',
      ref: redemptionRef(row),
    });
    // L'eccezione annulla anche l'acquisizione: un recupero non riuscito non lascia un riscatto a metà.
    if (!g.ok) throw new CommunityError(g.error === 'busy' ? 503 : 409, `inventory_${g.error}`, `L’inventario non accetta la consegna (${g.error}): nulla è stato registrato`);
    if (g.duplicate) throw new Error('Recupero Channel Points: operazione già presente');
    if (row.localStatus === 'rejected') this.store.recoverRejected(row, g.result.opId, this.p.now());
    else this.store.settle(row, { status: 'delivered', opId: g.result.opId }, this.p.now());
    this.store.observeRemote(row, seen.status.toLowerCase() as 'unfulfilled', this.p.now());
    this.record(by, 'community.channel_reward_recovered', a.key, {
      linkId: o.linkId,
      opId: g.result.opId,
      wasRegistered: a.row !== null,
      previousStatus: a.row?.localStatus ?? null,
      previousError: a.row?.errorCode ?? null,
      remote,
      acknowledged: a.acknowledge,
      reason: o.reason,
    });
    return { status: 'recovered', opId: g.result.opId, itemId: g.result.itemId, itemName: g.result.itemName, quantity: g.result.quantity, remote };
  }

  /** Verifica con una sola lettura un aggiornamento dall'esito incerto. Non invia nulla; se è sospeso si rifiuta. */
  async reconcile(key: RewardRedemptionKey, by: Operator): Promise<RemoteResult> {
    this.openIntent(key);
    this.record(by, 'community.channel_reward_reconcile_requested', key, {});
    return this.remote.reconcile(key);
  }

  /** Rinuncia a un aggiornamento dall'esito incerto. Non dice nulla su Twitch, dove può essere stato applicato, e non cambia l'esito locale. */
  closeIntent(key: RewardRedemptionKey, reason: string, by: Operator): void {
    this.store.db.transaction(() => {
      const row = this.openIntent(key);
      if (!this.store.closeIntent(key, row.remotePending!, this.p.now())) throw new CommunityError(409, 'no_intent', 'Nessun aggiornamento in attesa');
      this.store.noteRemote(key, 'remote_abandoned', this.p.now());
      this.record(by, 'community.channel_reward_intent_closed', key, { wanted: row.remotePending, remoteStatus: row.remoteStatus, reason });
    });
  }

  private openIntent(key: RewardRedemptionKey): RewardRedemptionRow {
    const row = this.store.redemption(key);
    if (!row) throw new CommunityError(404, 'not_found', 'Riscatto non registrato');
    if (rewardHeld(this.store.db, key, row.linkId)) throw this.refuse('restore_hold');
    if (!row.remotePending) throw new CommunityError(409, 'no_intent', 'Nessun aggiornamento in attesa');
    return row;
  }

  /** Tutti i controlli locali, sincroni; con `seen` anche quelli sul riscatto letto. Non scrive nulla. */
  private assess(linkId: string, redemptionId: string, seen: Seen | null): Assessment {
    const link = this.store.link(linkId);
    if (!link) throw new CommunityError(404, 'not_found', 'Collegamento non trovato');
    const key: RewardRedemptionKey = { platform: link.platform, broadcasterId: link.broadcasterId, redemptionId };
    const row = this.store.redemption(key);
    const a: Assessment = { link, key, row, applied: row?.applied ?? this.store.appliedNow(link), result: 'blocked', blocker: null, acknowledge: [] };
    const held = rewardHeld(this.store.db, key, link.id);
    const proof = row ? this.delivery.proof(row) : null;
    if (row && row.linkId !== link.id) return { ...a, blocker: 'other_link' };
    if (row?.localStatus === 'delivered' && !held) return proof!.op ? (proof!.matches ? { ...a, result: 'already_delivered' } : { ...a, blocker: 'operation_mismatch' }) : { ...a, blocker: 'operation_missing' };
    a.blocker = held
      ? 'restore_hold'
      : link.kind !== 'inventory' || a.applied.kind !== 'inventory'
        ? 'action_link'
        : row
          ? this.blockedRow(row, proof!, seen)
          : this.blockedAbsent(link, key, seen);
    if (a.blocker) return a;
    if (row && proof!.op) return { ...a, result: 'already_delivered' };
    if (seen?.status === 'CANCELED') return { ...a, blocker: 'remote_canceled' };
    if (!row || this.restoredSince(row.createdAt)) a.acknowledge.push('duplicate_delivery_possible');
    if (seen?.status === 'FULFILLED') a.acknowledge.push('remote_fulfilled');
    if (row?.localStatus === 'rejected') a.acknowledge.push('previously_rejected');
    return { ...a, result: 'recoverable' };
  }

  private blockedRow(row: RewardRedemptionRow, proof: ReturnType<ChannelRewardDelivery['proof']>, seen: Seen | null): Blocker | null {
    if (row.localStatus === 'started') return 'unexpected_state';
    if (!proof.snapshot) return 'snapshot_invalid';
    if (proof.op) return row.localStatus === 'rejected' ? 'operation_unexpected' : proof.matches ? null : 'operation_mismatch';
    if (row.remoteStatus === 'canceled') return 'remote_canceled';
    if (row.remotePending) return 'remote_intent_open';
    return seen && (seen.user !== row.user.toLowerCase() || second(seen.redeemedAt) !== second(row.redeemedAt)) ? 'redemption_mismatch' : null;
  }

  private blockedAbsent(link: ChannelRewardLink, key: RewardRedemptionKey, seen: Seen | null): Blocker | null {
    // L'operazione è la prova di una consegna, anche se il registro non ne parla.
    if (this.inventory.store.operationByKey(redemptionIdemKey(key))) return 'operation_unexpected';
    const since = holdsOf(this.store.db, 'link', link.id).map((h) => h.previous?.activeSince).filter((x): x is number => Number.isSafeInteger(x));
    if (!since.length) return 'link_never_active';
    if (!seen) return null;
    if (seen.redeemedAt < Math.min(...since)) return 'before_activation';
    return link.enabled && link.activeSince !== null && seen.redeemedAt >= link.activeSince ? 'not_historical' : null;
  }

  /** Un ripristino finalizzato dopo la registrazione: ciò che è accaduto tra il backup e il ripristino non si conosce. */
  private restoredSince(createdAt: number): boolean {
    return this.store.db.get('SELECT 1 AS x FROM restore_finalizations WHERE finalized_at >= ? LIMIT 1', [new Date(createdAt).toISOString()]) !== undefined;
  }

  private async look(link: ChannelRewardLink, redemptionId: string): Promise<Seen | { code: string }> {
    let r: Awaited<ReturnType<TwitchRedemptions['inspect']>>;
    try {
      const ops = this.p.redemptions(link.broadcasterId);
      if (!ops) return { code: 'connector_unavailable' };
      r = await ops.inspect(link.rewardId, redemptionId);
    } catch {
      return { code: 'unexpected' };
    }
    if (r.outcome !== 'observed') return { code: r.outcome };
    const user = normalizeUser(`twitch:${r.redemption.login}`);
    const redeemedAt = parseRedeemedAt(r.redemption.redeemedAt);
    return user && redeemedAt !== null ? { status: r.redemption.status, user: user.key, displayName: r.redemption.displayName, redeemedAt } : { code: 'incoherent' };
  }

  private refuse(code: Blocker): CommunityError {
    return new CommunityError(409, code, MESSAGES[code]);
  }
  private record(by: Operator, action: string, key: RewardRedemptionKey, details: Record<string, unknown>): void {
    this.audit.record({ actorType: 'user', actorId: by.userId, action, target: redemptionRef(key), details, ip: by.ip });
  }
}
export const blockerMessage = (b: Blocker): string => MESSAGES[b];
export const acknowledgeMessage = (a: RecoveryAcknowledgement): string => ACKNOWLEDGE[a];
