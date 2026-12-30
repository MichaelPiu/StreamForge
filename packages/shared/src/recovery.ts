// Recupero amministrativo dopo un ripristino (Step 4.6.3, D-88, D-93).
import type { ChannelRewardLink, ChannelRewardRedemption } from './channel-rewards.ts';

export const RECOVERY_LIMITS = { page: 50, maxPage: 200, minReason: 3, maxReason: 500 } as const;

export type RestoreHoldKind = 'link' | 'redemption' | 'run' | 'delivery';

export interface RestoreSummary {
  restoreId: string;
  /** Protezioni applicate da quella finalizzazione. */
  protocol: number;
  backupCreatedAt: string;
  finalizedAt: string;
  active: number;
  released: number;
}

export interface RestoreHold {
  id: string;
  kind: RestoreHoldKind;
  /** Identità dell'elemento: collegamento, `piattaforma:canale:riscatto`, esecuzione, `evento:sottoscrittore`. */
  ref: string;
  restoreId: string;
  /** Codice del motivo; `explanation` lo spiega. */
  reason: string;
  explanation: string;
  /** Stato dell'elemento quando è stato sospeso. */
  previous: Record<string, unknown> | null;
  heldAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
}
export interface RestoreHoldsPage {
  holds: RestoreHold[];
  /** Da passare come `before`; null = fine. */
  nextBefore: string | null;
}

/** Perché un'esecuzione non si può ripetere, oltre alle proprie sospensioni attive. */
export interface RunRestriction {
  /** Contrassegno di ripristino della riga; `none` = assente. Solo `valid` si può rilasciare. */
  mark: 'none' | 'valid' | 'incomplete' | 'malformed' | 'unknown';
  /** Ripristini del contrassegno non ancora rilasciati per questa esecuzione. */
  pendingRestoreIds: string[];
  /** Esecuzione da cui dipende il blocco (questa o una precedente della stessa catena); null = si può ripetere. */
  blockedBy: string | null;
}

export interface RestoreHoldDetail {
  hold: RestoreHold;
  restore: Omit<RestoreSummary, 'active' | 'released'> | null;
  /** Stato attuale nel database locale; null = l'elemento non c'è più. */
  current: Record<string, unknown> | null;
  /** Altre sospensioni attive dello stesso elemento. */
  otherActive: RestoreHold[];
  /** Solo per le esecuzioni. */
  restriction: RunRestriction | null;
}

export interface RestoreReleaseResult {
  hold: RestoreHold;
  /** Sospensioni che restano attive sullo stesso elemento. */
  otherActive: RestoreHold[];
  restriction: RunRestriction | null;
  /** Il rilascio non avvia, non ripete e non invia nulla. */
  started: false;
}

/** Esecuzione protetta dal solo contrassegno, senza una sospensione attiva propria. */
export interface RestrictedRun {
  runId: string;
  actionId: string;
  actionName: string;
  finishedAt: number | null;
  error: string | null;
  restriction: RunRestriction;
}
export interface RestrictedRunsPage {
  runs: RestrictedRun[];
  nextBefore: string | null;
}

/** Conferme che l'operatore deve ripetere esattamente: ciò che StreamForge non può sapere o che è insolito. */
export type RecoveryAcknowledgement =
  /** Il riscatto può essere già stato consegnato dopo il backup, senza che resti una prova: recuperarlo può consegnarlo due volte. */
  | 'duplicate_delivery_possible'
  /** Su Twitch risulta già completato. */
  | 'remote_fulfilled'
  /** Era stato rifiutato. */
  | 'previously_rejected';

export interface RedemptionRecoveryInspection {
  linkId: string;
  broadcasterId: string;
  redemptionId: string;
  /** Riscatto nel registro locale; null = assente, che non prova una mancata consegna. */
  registered: ChannelRewardRedemption | null;
  /** Ultimo stato di Twitch salvato e intenzione ancora aperta. */
  saved: { remoteStatus: 'unknown' | 'unfulfilled' | 'fulfilled' | 'canceled'; remoteObservedAt: number | null; remotePending: 'FULFILLED' | 'CANCELED' | null } | null;
  /** Letto adesso da Twitch. `code`: perché non è stato possibile. */
  remote: { status: 'UNFULFILLED' | 'FULFILLED' | 'CANCELED'; user: string; displayName: string; redeemedAt: number } | { status: 'unread'; code: string };
  /** Che cosa verrebbe consegnato. */
  applied: Pick<ChannelRewardLink, 'kind' | 'itemId' | 'quantity' | 'expiresInSec' | 'targetActionId'>;
  result: 'recoverable' | 'already_delivered' | 'blocked';
  /** Solo con `blocked`. */
  blocker: { code: string; message: string } | null;
  /** Da mostrare per intero a chi conferma; `/recover` vuole gli stessi `code`. */
  acknowledge: { code: RecoveryAcknowledgement; message: string }[];
}

export interface RedemptionRecoveryResult {
  /** `already_delivered`: la consegna c'era già, nessun oggetto aggiunto. */
  status: 'recovered' | 'already_delivered';
  operationId: string;
  itemId: string;
  itemName: string;
  quantity: number;
  /** Stato letto da Twitch prima di consegnare. StreamForge non lo ha modificato. */
  remoteStatus: 'UNFULFILLED' | 'FULFILLED' | null;
}

export interface RemoteReconcileResult {
  status: string;
  code: string | null;
  intent: 'open' | 'closed';
  persisted: boolean;
}
