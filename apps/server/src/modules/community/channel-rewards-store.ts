/**
 * Persistenza dei collegamenti dei Channel Points e del registro dei riscatti (Step 4.6.1, D-81, D-82).
 *
 * Nessun metodo elimina righe: un collegamento si archivia, un riscatto registrato resta. Un collegamento
 * si accende solo con `activateLink`, chiamato dall'attivazione esplicita. Il registro lo scrive solo
 * `ChannelRewardDelivery` (Step 4.6.2b), il recupero manuale (`ChannelRewardRecovery`, Step 4.6.3) e, per i soli campi remoti, `ChannelRewardRemote` (Step 4.6.2c.2c), per i collegamenti
 * attivi.
 */
import type { ChannelRewardKind, ChannelRewardLink } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { InventoryStore } from './inventory-store.ts';

/**
 * Solo aggiunte. Il testo è congelato una volta applicata (il migratore ne confronta il checksum): i
 * limiti sono scritti come letterali. Le modifiche vanno in una nuova migrazione.
 */
export const CHANNEL_REWARDS_MIGRATION: Migration = {
  id: 'community/0004_channel_rewards',
  sql: `
    -- Collegamento tra una ricompensa e un oggetto o un'azione. item_id, target_action_id e action_id non hanno
    -- chiave esterna: oggetti e azioni hanno un ciclo di vita proprio, e un riferimento perso si segnala.
    CREATE TABLE community_reward_links (
      id               TEXT NOT NULL PRIMARY KEY CHECK (id <> ''),
      platform         TEXT NOT NULL CHECK (platform = 'twitch'),
      broadcaster_id   TEXT NOT NULL CHECK (broadcaster_id <> ''),
      reward_id        TEXT NOT NULL CHECK (reward_id <> ''),
      reward_title     TEXT NOT NULL,
      kind             TEXT NOT NULL CHECK (kind IN ('inventory', 'action')),
      item_id          TEXT CHECK (item_id <> ''),
      quantity         INTEGER CHECK (typeof(quantity) IN ('null', 'integer') AND (quantity IS NULL OR quantity BETWEEN 1 AND 10000)),
      expires_in_sec   INTEGER CHECK (typeof(expires_in_sec) IN ('null', 'integer') AND (expires_in_sec IS NULL OR expires_in_sec BETWEEN 1 AND 8640000000000)),
      target_action_id TEXT CHECK (target_action_id <> ''),
      action_id        TEXT NOT NULL UNIQUE CHECK (action_id <> ''),
      auto_fulfill     INTEGER NOT NULL DEFAULT 0 CHECK (auto_fulfill IN (0, 1)),
      auto_cancel      INTEGER NOT NULL DEFAULT 0 CHECK (auto_cancel IN (0, 1)),
      enabled          INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      active_since     INTEGER CHECK (active_since IS NULL OR (typeof(active_since) = 'integer' AND active_since BETWEEN 0 AND 8640000000000000)),
      archived_at      INTEGER CHECK (archived_at IS NULL OR (typeof(archived_at) = 'integer' AND archived_at BETWEEN 0 AND 8640000000000000)),
      created_at       INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 8640000000000000),
      updated_at       INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 8640000000000000),
      CHECK (
        (kind = 'inventory' AND item_id IS NOT NULL AND quantity IS NOT NULL AND target_action_id IS NULL)
        OR (kind = 'action' AND target_action_id IS NOT NULL AND item_id IS NULL AND quantity IS NULL AND expires_in_sec IS NULL
            AND auto_fulfill = 0 AND auto_cancel = 0)
      ),
      CHECK (archived_at IS NULL OR enabled = 0),
      CHECK (target_action_id IS NULL OR target_action_id <> action_id)
    );
    -- Una ricompensa ha al massimo un collegamento non archiviato.
    CREATE UNIQUE INDEX community_reward_links_reward ON community_reward_links(platform, broadcaster_id, reward_id) WHERE archived_at IS NULL;
    -- Registro dei riscatti: stato locale (autorevole), ultimo stato visto su Twitch e intenzione non confermata sono distinti.
    CREATE TABLE community_reward_redemptions (
      platform           TEXT NOT NULL CHECK (platform = 'twitch'),
      broadcaster_id     TEXT NOT NULL CHECK (broadcaster_id <> ''),
      redemption_id      TEXT NOT NULL CHECK (redemption_id <> ''),
      reward_id          TEXT NOT NULL CHECK (reward_id <> ''),
      link_id            TEXT NOT NULL REFERENCES community_reward_links(id) ON DELETE RESTRICT,
      user               TEXT NOT NULL COLLATE NOCASE CHECK (user <> ''),
      redeemed_at        INTEGER NOT NULL CHECK (typeof(redeemed_at) = 'integer' AND redeemed_at BETWEEN 0 AND 8640000000000000),
      applied            TEXT NOT NULL CHECK (CASE WHEN json_valid(applied) THEN json_type(applied) = 'object' ELSE 0 END),
      local_status       TEXT NOT NULL DEFAULT 'received' CHECK (local_status IN ('received', 'delivered', 'rejected', 'started')),
      op_id              TEXT CHECK (op_id <> ''),
      run_id             TEXT CHECK (run_id <> ''),
      remote_status      TEXT NOT NULL DEFAULT 'unknown' CHECK (remote_status IN ('unknown', 'unfulfilled', 'fulfilled', 'canceled')),
      remote_observed_at INTEGER CHECK (remote_observed_at IS NULL OR (typeof(remote_observed_at) = 'integer' AND remote_observed_at BETWEEN 0 AND 8640000000000000)),
      remote_pending     TEXT CHECK (remote_pending IN ('FULFILLED', 'CANCELED')),
      error_code         TEXT CHECK (length(error_code) BETWEEN 1 AND 60),
      created_at         INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 8640000000000000),
      updated_at         INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 8640000000000000),
      PRIMARY KEY (platform, broadcaster_id, redemption_id),
      CHECK ((local_status = 'delivered') = (op_id IS NOT NULL)),
      CHECK (remote_status = 'unknown' OR remote_observed_at IS NOT NULL)
    );
    CREATE INDEX community_reward_redemptions_link ON community_reward_redemptions(link_id, created_at);
    -- Solo le righe da gestire: elaborazione non conclusa o aggiornamento remoto non confermato.
    CREATE INDEX community_reward_redemptions_open ON community_reward_redemptions(updated_at) WHERE local_status IN ('received', 'rejected') OR remote_pending IS NOT NULL;
  `,
};

interface LinkRow {
  id: string;
  platform: 'twitch';
  broadcaster_id: string;
  reward_id: string;
  reward_title: string;
  kind: ChannelRewardKind;
  item_id: string | null;
  quantity: number | null;
  expires_in_sec: number | null;
  target_action_id: string | null;
  action_id: string;
  auto_fulfill: number;
  auto_cancel: number;
  enabled: number;
  active_since: number | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
}

const toLink = (r: LinkRow): ChannelRewardLink => ({
  id: r.id,
  platform: r.platform,
  broadcasterId: r.broadcaster_id,
  rewardId: r.reward_id,
  rewardTitle: r.reward_title,
  kind: r.kind,
  itemId: r.item_id,
  quantity: r.quantity,
  expiresInSec: r.expires_in_sec,
  targetActionId: r.target_action_id,
  actionId: r.action_id,
  autoFulfill: r.auto_fulfill === 1,
  autoCancel: r.auto_cancel === 1,
  enabled: r.enabled === 1,
  activeSince: r.active_since,
  archivedAt: r.archived_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Parte modificabile di un collegamento: identità, tipo e wrapper non cambiano mai. */
export type LinkConfig = Pick<ChannelRewardLink, 'itemId' | 'quantity' | 'expiresInSec' | 'targetActionId' | 'autoFulfill' | 'autoCancel'>;
/** Dati di un nuovo collegamento. `enabled`, `activeSince` e `archivedAt` non si possono indicare. */
export type NewLink = LinkConfig & Pick<ChannelRewardLink, 'id' | 'broadcasterId' | 'rewardId' | 'rewardTitle' | 'kind' | 'actionId' | 'createdAt'>;

/**
 * Configurazione fissata all'acquisizione di un riscatto (D-82). Qui `expiresInSec` è la durata effettiva, già risolta con il
 * catalogo (D-92): `null` significa solo «senza scadenza», mentre nel collegamento significa «durata del catalogo».
 */
export type AppliedConfig = { kind: ChannelRewardKind } & LinkConfig;

/** Aggiornamento che StreamForge vuole chiedere a Twitch. Resta finché l'esito non è certo; non autorizza da sé alcun invio. */
export type RemoteIntent = 'FULFILLED' | 'CANCELED';
/** Una consegna si completa, un rifiuto si annulla: nessun'altra combinazione. */
export const INTENT = { delivered: 'FULFILLED', rejected: 'CANCELED' } as const satisfies Record<string, RemoteIntent>;

export interface RewardRedemptionKey {
  platform: 'twitch';
  broadcasterId: string;
  redemptionId: string;
}

export interface RewardRedemptionRow extends RewardRedemptionKey {
  rewardId: string;
  linkId: string;
  user: string;
  redeemedAt: number;
  applied: AppliedConfig;
  localStatus: 'received' | 'delivered' | 'rejected' | 'started';
  opId: string | null;
  runId: string | null;
  remoteStatus: 'unknown' | 'unfulfilled' | 'fulfilled' | 'canceled';
  remoteObservedAt: number | null;
  remotePending: RemoteIntent | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RedemptionRow {
  platform: 'twitch';
  broadcaster_id: string;
  redemption_id: string;
  reward_id: string;
  link_id: string;
  user: string;
  redeemed_at: number;
  applied: string;
  local_status: RewardRedemptionRow['localStatus'];
  op_id: string | null;
  run_id: string | null;
  remote_status: RewardRedemptionRow['remoteStatus'];
  remote_observed_at: number | null;
  remote_pending: RewardRedemptionRow['remotePending'];
  error_code: string | null;
  created_at: number;
  updated_at: number;
}

const toRedemption = (r: RedemptionRow): RewardRedemptionRow => ({
  platform: r.platform,
  broadcasterId: r.broadcaster_id,
  redemptionId: r.redemption_id,
  rewardId: r.reward_id,
  linkId: r.link_id,
  user: r.user,
  redeemedAt: r.redeemed_at,
  applied: JSON.parse(r.applied) as AppliedConfig,
  localStatus: r.local_status,
  opId: r.op_id,
  runId: r.run_id,
  remoteStatus: r.remote_status,
  remoteObservedAt: r.remote_observed_at,
  remotePending: r.remote_pending,
  errorCode: r.error_code,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Posizione nell'elenco dei riscatti: la terna è unica, quindi l'ordine è totale. */
export interface RedemptionCursor {
  createdAt: number;
  broadcasterId: string;
  redemptionId: string;
}

export class ChannelRewardsStore {
  readonly db: Database;
  /** Solo per leggere la durata del catalogo. */
  private readonly items: InventoryStore;
  constructor(db: Database) {
    this.db = db;
    this.items = new InventoryStore(db);
  }

  links(o: { includeArchived?: boolean } = {}): ChannelRewardLink[] {
    return this.db.all<LinkRow>(`SELECT * FROM community_reward_links ${o.includeArchived ? '' : 'WHERE archived_at IS NULL'} ORDER BY created_at, id`).map(toLink);
  }

  link(id: string): ChannelRewardLink | null {
    const r = this.db.get<LinkRow>('SELECT * FROM community_reward_links WHERE id = ?', [id]);
    return r ? toLink(r) : null;
  }

  /** Collegamento non archiviato di una ricompensa. */
  linkOf(broadcasterId: string, rewardId: string): ChannelRewardLink | null {
    const r = this.db.get<LinkRow>("SELECT * FROM community_reward_links WHERE platform = 'twitch' AND broadcaster_id = ? AND reward_id = ? AND archived_at IS NULL", [broadcasterId, rewardId]);
    return r ? toLink(r) : null;
  }

  /** Vero se l'azione è il wrapper di un collegamento, anche archiviato. */
  isWrapper(actionId: string): boolean {
    return this.db.get('SELECT 1 AS x FROM community_reward_links WHERE action_id = ?', [actionId]) !== undefined;
  }

  countActive(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_reward_links WHERE archived_at IS NULL')!.n;
  }

  /** Il collegamento nasce sempre disattivato. */
  insertLink(l: NewLink): ChannelRewardLink {
    this.db.run(
      `INSERT INTO community_reward_links (id, platform, broadcaster_id, reward_id, reward_title, kind, item_id, quantity, expires_in_sec, target_action_id, action_id, auto_fulfill, auto_cancel, enabled, created_at, updated_at)
       VALUES (?, 'twitch', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [l.id, l.broadcasterId, l.rewardId, l.rewardTitle, l.kind, l.itemId, l.quantity, l.expiresInSec, l.targetActionId, l.actionId, l.autoFulfill ? 1 : 0, l.autoCancel ? 1 : 0, l.createdAt, l.createdAt],
    );
    return this.link(l.id)!;
  }

  /** Falso se il collegamento non esiste o è archiviato. */
  updateLink(id: string, c: LinkConfig, at: number): boolean {
    return (
      this.db.run(
        `UPDATE community_reward_links SET item_id = ?, quantity = ?, expires_in_sec = ?, target_action_id = ?, auto_fulfill = ?, auto_cancel = ?, updated_at = ?
         WHERE id = ? AND archived_at IS NULL`,
        [c.itemId, c.quantity, c.expiresInSec, c.targetActionId, c.autoFulfill ? 1 : 0, c.autoCancel ? 1 : 0, at, id],
      ).changes > 0
    );
  }

  /** `active_since` è sempre l'istante di questa attivazione: i riscatti precedenti restano esclusi. */
  activateLink(id: string, at: number): boolean {
    return this.db.run('UPDATE community_reward_links SET enabled = 1, active_since = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL', [at, at, id]).changes > 0;
  }

  deactivateLink(id: string, at: number): boolean {
    return this.db.run('UPDATE community_reward_links SET enabled = 0, active_since = NULL, updated_at = ? WHERE id = ? AND (enabled = 1 OR active_since IS NOT NULL)', [at, id]).changes > 0;
  }

  archiveLink(id: string, at: number): boolean {
    return this.db.run('UPDATE community_reward_links SET archived_at = ?, enabled = 0, updated_at = ? WHERE id = ? AND archived_at IS NULL', [at, at, id]).changes > 0;
  }

  /**
   * Registra un riscatto con la configurazione attuale del collegamento. Se il riscatto è già registrato
   * restituisce la riga esistente senza toccarla: `applied` non cambia più (D-82). Identità e ricompensa si
   * ricavano dal collegamento; la durata è quella del collegamento o, se manca, quella attuale del catalogo. Non consegna nulla e non decide se il collegamento sia attivo.
   */
  acquire(r: { linkId: string; redemptionId: string; user: string; redeemedAt: number; at: number }): { created: boolean; row: RewardRedemptionRow } | null {
    return this.db.transaction(() => {
      const l = this.link(r.linkId);
      if (!l) return null;
      const key: RewardRedemptionKey = { platform: l.platform, broadcasterId: l.broadcasterId, redemptionId: r.redemptionId };
      const known = this.redemption(key);
      if (known) return { created: false, row: known };
      const applied = this.appliedNow(l);
      this.db.run(
        `INSERT INTO community_reward_redemptions (platform, broadcaster_id, redemption_id, reward_id, link_id, user, redeemed_at, applied, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [l.platform, l.broadcasterId, r.redemptionId, l.rewardId, l.id, r.user, r.redeemedAt, JSON.stringify(applied), r.at, r.at],
      );
      return { created: true, row: this.redemption(key)! };
    });
  }

  /** Configurazione che un'acquisizione fisserebbe adesso. */
  appliedNow(l: ChannelRewardLink): AppliedConfig {
    // Un oggetto inesistente non ha una durata da fissare: l'inventario rifiuta la consegna.
    const ttlSec = l.kind === 'inventory' ? (this.items.item(l.itemId!)?.ttlSec ?? null) : null;
    return { kind: l.kind, itemId: l.itemId, quantity: l.quantity, expiresInSec: l.expiresInSec ?? ttlSec, targetActionId: l.targetActionId, autoFulfill: l.autoFulfill, autoCancel: l.autoCancel };
  }

  redemption(k: RewardRedemptionKey): RewardRedemptionRow | null {
    const r = this.db.get<RedemptionRow>('SELECT * FROM community_reward_redemptions WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ?', [k.platform, k.broadcasterId, k.redemptionId]);
    return r ? toRedemption(r) : null;
  }

  /**
   * Conclude un riscatto ancora `received`: consegnato con la sua operazione, oppure rifiutato con il motivo. Uno stato
   * già concluso non cambia mai: l'errore annulla la transazione di chi chiama. `applied` non si tocca.
   *
   * `remoteIntent` scrive insieme l'intenzione di aggiornare Twitch, che segue sempre dall'esito. È l'**unico** punto che ne crea
   * una: poiché si esce da `received` una volta sola, un riscatto ne ha al massimo una in tutta la sua vita (S1).
   */
  settle(k: RewardRedemptionKey, to: { status: 'delivered'; opId: string } | { status: 'rejected'; errorCode: string }, at: number, remoteIntent = false): void {
    const { changes } = this.db.run(
      `UPDATE community_reward_redemptions SET local_status = ?, op_id = ?, error_code = ?, updated_at = MAX(updated_at, ?)${remoteIntent ? `, remote_pending = '${INTENT[to.status]}'` : ''}
       WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ? AND local_status = 'received'${remoteIntent ? " AND remote_pending IS NULL AND remote_status NOT IN ('fulfilled', 'canceled')" : ''}`,
      [to.status, to.status === 'delivered' ? to.opId : null, to.status === 'rejected' ? to.errorCode : null, at, k.platform, k.broadcasterId, k.redemptionId],
    );
    if (changes !== 1) throw new Error('Riscatto Channel Points non più in attesa');
  }

  /** Avvio di un'azione (D-84): si registra nella stessa transazione che accoda l'esecuzione, e una volta sola. */
  start(k: RewardRedemptionKey, runId: string, at: number): void {
    const { changes } = this.db.run(
      `UPDATE community_reward_redemptions SET local_status = 'started', run_id = ?, error_code = NULL, updated_at = MAX(updated_at, ?)
       WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ? AND local_status = 'received' AND run_id IS NULL AND json_extract(applied, '$.kind') = 'action'`,
      [runId, at, k.platform, k.broadcasterId, k.redemptionId],
    );
    if (changes !== 1) throw new Error('Riscatto Channel Points non più in attesa');
  }

  /**
   * Solo recupero manuale (D-88): un riscatto rifiutato risulta consegnato da un operatore. Mai se è annullato su Twitch o se un annullamento
   * è ancora in attesa. Non crea intenzioni: l'unica possibile è quella di `settle`.
   */
  recoverRejected(k: RewardRedemptionKey, opId: string, at: number): void {
    const { changes } = this.db.run(
      `UPDATE community_reward_redemptions SET local_status = 'delivered', op_id = ?, error_code = NULL, updated_at = MAX(updated_at, ?)
       WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ? AND local_status = 'rejected' AND remote_pending IS NULL AND remote_status <> 'canceled'`,
      [opId, at, k.platform, k.broadcasterId, k.redemptionId],
    );
    if (changes !== 1) throw new Error('Riscatto Channel Points non più recuperabile');
  }

  /** Annota un problema senza cambiare stato; ripeterlo non modifica la riga. */
  note(k: RewardRedemptionKey, errorCode: string, at: number): void {
    this.db.run('UPDATE community_reward_redemptions SET error_code = ?, updated_at = MAX(updated_at, ?) WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ? AND error_code IS NOT ?', [errorCode, at, k.platform, k.broadcasterId, k.redemptionId, errorCode]);
  }

  /**
   * Registra uno stato di Twitch letto o confermato. Uno stato finale già noto non cambia più, qualunque risposta arrivi dopo:
   * `stale` è un «in sospeso» in ritardo, `contradiction` un altro stato finale, che resta un'anomalia da verificare. L'ordine non
   * dipende dall'orologio. Uno stato finale chiude l'intenzione, anche se è l'opposto; «in sospeso» la conserva.
   */
  observeRemote(k: RewardRedemptionKey, seen: Exclude<RewardRedemptionRow['remoteStatus'], 'unknown'>, at: number): 'recorded' | 'known' | 'stale' | 'contradiction' {
    return this.db.transaction(() => {
      const cur = this.redemption(k);
      if (!cur) throw new Error('Riscatto Channel Points non registrato');
      if (cur.remoteStatus === 'fulfilled' || cur.remoteStatus === 'canceled') return seen === cur.remoteStatus ? 'known' : seen === 'unfulfilled' ? 'stale' : 'contradiction';
      this.db.run(
        `UPDATE community_reward_redemptions SET remote_status = ?, remote_observed_at = MAX(COALESCE(remote_observed_at, 0), ?), remote_pending = CASE WHEN ? = 'unfulfilled' THEN remote_pending END, updated_at = MAX(updated_at, ?)
         WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ?`,
        [seen, at, seen, at, k.platform, k.broadcasterId, k.redemptionId],
      );
      return 'recorded';
    });
  }

  /** Chiude un'intenzione che Twitch ha rifiutato. Non dice nulla sullo stato remoto, che non cambia. Falso se non era più aperta. */
  closeIntent(k: RewardRedemptionKey, wanted: RemoteIntent, at: number): boolean {
    return this.db.run('UPDATE community_reward_redemptions SET remote_pending = NULL, updated_at = MAX(updated_at, ?) WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ? AND remote_pending = ?', [at, k.platform, k.broadcasterId, k.redemptionId, wanted]).changes > 0;
  }

  /** Codice `remote_…` di un riscatto consegnato, o `null` per toglierlo. Non sostituisce mai il motivo di un rifiuto né un'incoerenza locale (R4). */
  noteRemote(k: RewardRedemptionKey, code: `remote_${string}` | null, at: number): void {
    this.db.run(
      `UPDATE community_reward_redemptions SET error_code = ?, updated_at = MAX(updated_at, ?)
       WHERE platform = ? AND broadcaster_id = ? AND redemption_id = ? AND local_status = 'delivered' AND (error_code IS NULL OR substr(error_code, 1, 7) = 'remote_') AND error_code IS NOT ?`,
      [code, at, k.platform, k.broadcasterId, k.redemptionId, code],
    );
  }

  /** Riscatti dal più recente. Senza filtro sul collegamento SQLite scorre l'intero registro. */
  redemptions(q: { linkId?: string; status?: RewardRedemptionRow['localStatus']; before?: RedemptionCursor; limit: number }): RewardRedemptionRow[] {
    const where: string[] = [];
    const p: (string | number)[] = [];
    if (q.linkId !== undefined) {
      where.push('link_id = ?');
      p.push(q.linkId);
    }
    if (q.status !== undefined) {
      where.push('local_status = ?');
      p.push(q.status);
    }
    if (q.before) {
      where.push('(created_at, broadcaster_id, redemption_id) < (?, ?, ?)');
      p.push(q.before.createdAt, q.before.broadcasterId, q.before.redemptionId);
    }
    return this.db.all<RedemptionRow>(`SELECT * FROM community_reward_redemptions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, broadcaster_id DESC, redemption_id DESC LIMIT ?`, [...p, q.limit]).map(toRedemption);
  }

  /** Movimenti di un'operazione dell'inventario, per verificarne la coerenza. Sola lettura. */
  movesOf(opId: string): { user: string; itemId: string; delta: number }[] {
    return this.db.all('SELECT user, item_id AS itemId, delta FROM community_inventory_moves WHERE op_id = ? ORDER BY seq', [opId]);
  }
}
