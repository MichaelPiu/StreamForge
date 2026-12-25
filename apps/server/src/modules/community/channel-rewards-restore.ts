import type { Database } from '../../core/db/database.ts';

/**
 * Sospensione dei Channel Rewards dopo un ripristino (D-93, protocollo 2, Step 4.6.2c.3.2b).
 *
 * Il backup riporta collegamenti accesi e riscatti a metà che nel frattempo possono essere già stati conclusi. Qui i collegamenti si
 * spengono e ciò che è rimasto aperto si registra in `restore_holds`: nulla si consegna, si rilascia o si chiede a Twitch.
 *
 * - Solo SQL, sincrono, senza timer né rete: gira prima dei moduli, anche con Community spento o Twitch non configurato, su tutti i canali.
 * - Le righe dei riscatti non cambiano mai: la sospensione esiste solo in `restore_holds`.
 * - Una sola sospensione attiva per elemento (N3): quella già presente resta com'è, con ripristino, motivo e valori originali.
 *
 * Registrare non basta a far rispettare una sospensione: consegna, CP9, E7 ed E8 non la consultano ancora (.3.4). Fino ad allora i
 * riscatti sono fermi solo perché il loro collegamento è spento.
 */
export interface ChannelRewardHolds {
  /** Nuove sospensioni di collegamenti. */
  linksHeld: number;
  /** Collegamenti passati da acceso a spento, compresi quelli che avevano già una sospensione. */
  linksDisabled: number;
  /** Collegamenti già sospesi ma di nuovo accesi, o con `active_since` valorizzato: spenti senza una seconda sospensione. */
  linkAnomalies: number;
  /** Nuove sospensioni di riscatti. */
  redemptionsHeld: number;
  /** Tra le nuove, quelle con stati che non dovrebbero coesistere (motivo `incoherent`). */
  redemptionAnomalies: number;
  /** Collegamenti e riscatti che avevano già una sospensione attiva: non toccati e non contati come nuovi. */
  holdsAlreadyActive: number;
  /** Tra questi, quelli con più di una sospensione attiva: conservate tutte, le esaminerà il recupero amministrativo. */
  duplicateActiveHolds: number;
}

const held = (kind: 'link' | 'redemption', ref: string) => `EXISTS (SELECT 1 FROM restore_holds h WHERE h.kind = '${kind}' AND h.ref = ${ref} AND h.released_at IS NULL)`;

/** Da spegnere: non archiviato e acceso, o con un inizio di attività. Un collegamento mai attivato non si tocca (N4). */
const ACTIVE_LINK = 'l.archived_at IS NULL AND (l.enabled = 1 OR l.active_since IS NOT NULL)';

/** Come `redemptionRef` in channel-rewards-delivery.ts: la stessa identità usata da inventario e audit (D-81). */
const REDEMPTION_REF = "r.platform || ':' || r.broadcaster_id || ':' || r.redemption_id";
const OPEN_REDEMPTION = "(r.local_status IN ('received', 'started') OR r.remote_pending IS NOT NULL)";
/** Un'intenzione è coerente solo con il proprio esito locale e finché su Twitch non risulta uno stato finale. */
const COHERENT_INTENT = `(r.remote_status IN ('unknown', 'unfulfilled')
  AND ((r.local_status = 'delivered' AND r.remote_pending = 'FULFILLED') OR (r.local_status = 'rejected' AND r.remote_pending = 'CANCELED')))`;
/** Precedenza: `incoherent`, poi `remote_pending`, poi lo stato locale (`received` o `started`). */
const REASON = `CASE WHEN r.remote_pending IS NULL THEN r.local_status WHEN ${COHERENT_INTENT} THEN 'remote_pending' ELSE 'incoherent' END`;

const HOLD = 'INSERT INTO restore_holds (id, restore_id, kind, ref, reason, previous, held_at) SELECT lower(hex(randomblob(16))), ?,';

/**
 * Va chiamata dentro la transazione della finalizzazione, dopo aver registrato `restoreId` (chiave esterna). Se lancia, chi chiama annulla
 * tutto: un valore che non entra nei limiti di `restore_holds` è un errore, mai un troncamento.
 */
export function holdChannelRewards(db: Database, restoreId: string, at: string): ChannelRewardHolds {
  const count = (sql: string, params: string[] = []) => db.get<{ n: number }>(sql, params)!.n;

  const before = db.get<{ n: number; twice: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(c > 1), 0) AS twice
     FROM (SELECT COUNT(*) AS c FROM restore_holds WHERE kind IN ('link', 'redemption') AND released_at IS NULL GROUP BY kind, ref)`,
  )!;
  const linksDisabled = count('SELECT COUNT(*) AS n FROM community_reward_links WHERE enabled = 1');
  const linkAnomalies = count(`SELECT COUNT(*) AS n FROM community_reward_links l WHERE ${ACTIVE_LINK} AND ${held('link', 'l.id')}`);

  const linksHeld = db.run(
    `${HOLD} 'link', l.id, 'link_active', json_object('enabled', l.enabled, 'activeSince', l.active_since, 'updatedAt', l.updated_at), ?
     FROM community_reward_links l WHERE ${ACTIVE_LINK} AND NOT ${held('link', 'l.id')}`,
    [restoreId, at],
  ).changes;
  db.run(`UPDATE community_reward_links AS l SET enabled = 0, active_since = NULL, updated_at = ? WHERE ${ACTIVE_LINK}`, [Date.parse(at)]);

  const redemptionsHeld = db.run(
    `${HOLD} 'redemption', ${REDEMPTION_REF}, ${REASON},
       json_object('localStatus', r.local_status, 'remoteStatus', r.remote_status, 'remotePending', r.remote_pending,
                   'remoteObservedAt', r.remote_observed_at, 'errorCode', r.error_code, 'updatedAt', r.updated_at), ?
     FROM community_reward_redemptions r WHERE ${OPEN_REDEMPTION} AND NOT ${held('redemption', REDEMPTION_REF)}`,
    [restoreId, at],
  ).changes;
  const redemptionAnomalies = count("SELECT COUNT(*) AS n FROM restore_holds WHERE restore_id = ? AND kind = 'redemption' AND reason = 'incoherent'", [restoreId]);

  return { linksHeld, linksDisabled, linkAnomalies, redemptionsHeld, redemptionAnomalies, holdsAlreadyActive: before.n, duplicateActiveHolds: before.twice };
}
