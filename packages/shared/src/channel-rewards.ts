// Collegamenti tra le ricompense dei Channel Points di Twitch e Community (Step 4.6.1, D-80…D-88).
// Vocabolario, per non confonderlo con quello dello Shop:
//  - ricompensa (reward): la ricompensa dei Channel Points configurata su Twitch;
//  - premio (ShopItem) e riscatto dello Shop (RedemptionDto): si pagano con i punti Loyalty;
//  - oggetto (InventoryItem): voce del catalogo dell'inventario;
//  - collegamento (ChannelRewardLink): la configurazione che lega una ricompensa a un oggetto o a un'azione.

export const CHANNEL_REWARD_LIMITS = {
  /** Collegamenti non archiviati. */
  maxLinks: 100,
} as const;

export type ChannelRewardKind = 'inventory' | 'action';

export interface ChannelRewardLink {
  id: string;
  platform: 'twitch';
  broadcasterId: string;
  rewardId: string;
  /** Titolo letto da Twitch alla creazione: solo per mostrarlo, l'identità è `rewardId`. */
  rewardTitle: string;
  kind: ChannelRewardKind;
  /** Solo `inventory`. */
  itemId: string | null;
  quantity: number | null;
  /** null = durata prevista dal catalogo. */
  expiresInSec: number | null;
  /** Solo `action`: azione scelta dall'utente, che non appartiene al collegamento. */
  targetActionId: string | null;
  /** Azione generata (wrapper), di proprietà del collegamento. */
  actionId: string;
  autoFulfill: boolean;
  autoCancel: boolean;
  enabled: boolean;
  activeSince: number | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type ChannelRewardIssue =
  | 'account_missing'
  | 'account_mismatch'
  | 'reward_unavailable'
  | 'item_unavailable'
  | 'quantity_invalid'
  | 'action_unavailable'
  | 'action_already_active'
  | 'wrapper_modified'
  | 'wrapper_missing'
  | 'remote_management_conflict';

export type ChannelRewardFindingCode =
  /** Un'altra automazione attiva risponde alla stessa ricompensa, senza aggiornare il riscatto. */
  | 'same_reward'
  /** Un'altra automazione può completare o annullare il riscatto su Twitch. */
  | 'manages_redemption'
  /** L'azione scelta ha già un trigger attivo sulla stessa ricompensa. */
  | 'target_already_active'
  /** L'azione scelta è chiamata da un'automazione attiva sulla stessa ricompensa. */
  | 'target_reachable'
  /** Aggiorna riscatti ma parte da un trigger diverso dai Channel Points. */
  | 'manager_other_trigger'
  /** Azione o macro scelta con una variabile: non si può sapere quale. */
  | 'dynamic_reference'
  /** Script, richieste di rete, eventi personalizzati o tipi sconosciuti: effetti non analizzabili. */
  | 'indirect_effect'
  /** Trigger per titolo, con il titolo attuale non verificato. */
  | 'title_unverified'
  | 'scan_limit';

export interface ChannelRewardFinding {
  code: ChannelRewardFindingCode;
  severity: 'info' | 'uncertain' | 'conflict';
  actionId: string | null;
  actionName: string | null;
}

export interface ChannelRewardConflicts {
  /** `none_detected` non è una garanzia di esclusiva: vale per ciò che l'analisi può vedere. */
  status: 'none_detected' | 'coexisting' | 'uncertain' | 'conflict';
  findings: ChannelRewardFinding[];
}

export interface ChannelRewardState {
  link: ChannelRewardLink;
  configuration: 'valid' | 'invalid' | 'archived';
  issues: ChannelRewardIssue[];
  /** `unknown`: Twitch non collegato, lettura non riuscita o account diverso. */
  reward: 'available' | 'unavailable' | 'unknown';
  /** Twitch conferma solo il caso positivo: ogni altro caso è `unknown`. */
  manageability: 'manageable' | 'unknown';
  wrapper: 'ok' | 'modified' | 'missing';
  conflicts: ChannelRewardConflicts;
  /** L'attivazione non esiste ancora in questa versione. */
  activation: 'not_available';
}

export interface ChannelRewardListResponse {
  links: ChannelRewardState[];
  max: number;
}

export interface ChannelRewardCreateBody {
  rewardId: string;
  kind: ChannelRewardKind;
  itemId?: string;
  quantity?: number;
  expiresInSec?: number | null;
  targetActionId?: string;
  autoFulfill?: boolean;
  autoCancel?: boolean;
  /** Solo `false`: l'attivazione non è disponibile. */
  enabled?: boolean;
  /** Accetta la convivenza con un'altra automazione che può aggiornare lo stesso riscatto. */
  confirmCoexistence?: boolean;
}

export type ChannelRewardPatchBody = Partial<Omit<ChannelRewardCreateBody, 'rewardId' | 'kind'>>;

export interface ChannelRewardArchiveResponse {
  id: string;
  archivedAt: number;
  alreadyArchived: boolean;
}
