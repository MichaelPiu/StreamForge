/**
 * Verifica dell'integrità dell'inventario (D-64, D-65). Sola lettura: segnala, non ripara. Lavora
 * su tutte le righe, quindi anche sui lotti scaduti non ancora registrati come tali.
 */
import { INVENTORY_LIMITS, type InventoryIssue, type InventoryIssueCode, type InventoryVerifyResult } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';

/** Violazioni elencate al massimo per ciascun controllo. */
const PER_CHECK = 50;

// Ogni query restituisce le sole righe che violano l'invariante; le colonne sono i campi della segnalazione.
const CHECKS: [InventoryIssueCode, string][] = [
  // Saldo del lotto = somma dei movimenti (nei due versi: saldo senza movimenti, movimenti senza saldo).
  [
    'balance_mismatch',
    `SELECT user, item_id AS itemId, expires_at AS expiresAt FROM (
       SELECT user, item_id, expires_at, quantity AS q FROM community_inventory
       UNION ALL SELECT user, item_id, expires_at, -delta FROM community_inventory_moves
     ) GROUP BY user, item_id, expires_at HAVING SUM(q) <> 0`,
  ],
  [
    'negative_running_balance',
    `SELECT seq, opId, user, itemId, expiresAt FROM (
       SELECT seq, op_id AS opId, user, item_id AS itemId, expires_at AS expiresAt,
              SUM(delta) OVER (PARTITION BY user, item_id, expires_at ORDER BY seq) AS running
       FROM community_inventory_moves
     ) WHERE running < 0`,
  ],
  [
    'lot_after_mismatch',
    `SELECT seq, opId, user, itemId, expiresAt FROM (
       SELECT seq, op_id AS opId, user, item_id AS itemId, expires_at AS expiresAt, lot_after,
              SUM(delta) OVER (PARTITION BY user, item_id, expires_at ORDER BY seq) AS running
       FROM community_inventory_moves
     ) WHERE lot_after <> running`,
  ],
  ['total_over_limit', `SELECT user, item_id AS itemId FROM community_inventory GROUP BY user, item_id HAVING SUM(quantity) > ${INVENTORY_LIMITS.maxBalance}`],
  ['operation_without_moves', 'SELECT id AS opId FROM community_inventory_ops o WHERE NOT EXISTS (SELECT 1 FROM community_inventory_moves m WHERE m.op_id = o.id)'],
  ['move_without_operation', 'SELECT seq, op_id AS opId FROM community_inventory_moves m WHERE NOT EXISTS (SELECT 1 FROM community_inventory_ops o WHERE o.id = m.op_id)'],
  [
    'unknown_item',
    `SELECT DISTINCT itemId FROM (
       SELECT item_id AS itemId FROM community_inventory UNION ALL SELECT item_id FROM community_inventory_moves
     ) WHERE NOT EXISTS (SELECT 1 FROM community_inventory_items i WHERE i.id = itemId)`,
  ],
  // Entrate positive, uscite negative; il trasferimento ha entrambe (controllato sotto).
  [
    'invalid_sign',
    `SELECT m.seq, m.op_id AS opId FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id
     WHERE (o.kind IN ('grant','purchase') AND m.delta < 0) OR (o.kind IN ('use','revoke','expire') AND m.delta > 0)`,
  ],
  [
    'transfer_item_mismatch',
    `SELECT m.op_id AS opId FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id
     WHERE o.kind = 'transfer' GROUP BY m.op_id HAVING COUNT(DISTINCT m.item_id) > 1`,
  ],
  [
    'transfer_unbalanced',
    `SELECT m.op_id AS opId FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id
     WHERE o.kind = 'transfer' GROUP BY m.op_id HAVING SUM(m.delta) <> 0`,
  ],
  // Totale in pari ma scadenze diverse tra uscita ed entrata.
  [
    'transfer_expiry_mismatch',
    `SELECT DISTINCT opId FROM (
       SELECT m.op_id AS opId FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id
       WHERE o.kind = 'transfer' GROUP BY m.op_id, m.expires_at HAVING SUM(m.delta) <> 0
     ) WHERE (SELECT SUM(delta) FROM community_inventory_moves WHERE op_id = opId) = 0`,
  ],
  // Esattamente un mittente (solo uscite) e un destinatario diverso (solo entrate).
  [
    'transfer_parties',
    `SELECT m.op_id AS opId FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id
     WHERE o.kind = 'transfer' GROUP BY m.op_id
     HAVING COUNT(DISTINCT m.user COLLATE NOCASE) <> 2
         OR COUNT(DISTINCT CASE WHEN m.delta < 0 THEN m.user COLLATE NOCASE END) <> 1
         OR COUNT(DISTINCT CASE WHEN m.delta > 0 THEN m.user COLLATE NOCASE END) <> 1`,
  ],
  // Un movimento ordinario (non di scadenza) non può toccare un lotto già scaduto al momento dell'operazione.
  [
    'expired_lot_move',
    `SELECT m.seq, m.op_id AS opId, m.user, m.item_id AS itemId, m.expires_at AS expiresAt
     FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id
     WHERE o.kind <> 'expire' AND m.expires_at > 0 AND m.expires_at <= m.created_at`,
  ],
  // Una scadenza svuota un lotto che scade, e solo dopo il suo istante.
  [
    'invalid_expiry_move',
    `SELECT m.seq, m.op_id AS opId, m.user, m.item_id AS itemId, m.expires_at AS expiresAt
     FROM community_inventory_moves m JOIN community_inventory_ops o ON o.id = m.op_id
     WHERE o.kind = 'expire' AND (m.delta > 0 OR m.expires_at = 0 OR m.created_at < m.expires_at OR m.lot_after <> 0)`,
  ],
];

export function inventoryVerify(db: Database): InventoryVerifyResult {
  const issues: InventoryIssue[] = [];
  let truncated = false;
  for (const [code, sql] of CHECKS) {
    const rows = db.all<Omit<InventoryIssue, 'code'>>(`${sql} LIMIT ${PER_CHECK + 1}`);
    if (rows.length > PER_CHECK) truncated = true;
    for (const r of rows.slice(0, PER_CHECK)) issues.push({ code, ...r });
  }
  return { ok: issues.length === 0, issues, truncated };
}
