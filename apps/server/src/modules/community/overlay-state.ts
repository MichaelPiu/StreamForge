/**
 * Stato della Community mostrato dagli overlay: ultimi riscatti (Shop e Channel Points), oggetti consegnati e saldo dei
 * soli utenti configurati nei widget (L-5).
 *
 * Un overlay è pubblico e il suo stato arriva anche ai widget personalizzati, quindi qui passa solo ciò che si può mostrare in diretta: nome
 * visualizzato, titolo, esito locale, oggetto e quantità. Mai login, id, codici d'errore, motivazioni, sospensioni o stato di Twitch. I
 * riscatti sospesi dopo un ripristino e quelli rifiutati dalla moderazione non compaiono affatto.
 */
import type { CommunityOverlayState, CommunityOverlayRedemption } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import { rewardHeld } from './channel-rewards-delivery.ts';

export const COMMUNITY_OVERLAY_LIMIT = 30;
/** Esiti registrati dallo Shop quando ha solo avviato qualcosa: non è una consegna. */
const ONLY_STARTED: ReadonlySet<string> = new Set(['Azione avviata', 'Suono in coda']);
/** Chi non ha un profilo (o ha chiesto di cancellarlo) resta senza nome. */
const NOBODY = 'Spettatore';

type Found = CommunityOverlayRedemption & { opId: string | null; t: number };

export function communityOverlayState(db: Database, p: { currency: string; users: string[]; profile: (user: string) => { displayName: string; points: number } | null }): CommunityOverlayState {
  // `rowid` = ordine di registrazione: nessuna scansione dell'intera tabella a ogni aggiornamento dello stato.
  const shop = db
    .all<{ id: string; item_name: string; display_name: string; status: string; note: string; created_at: number }>(
      'SELECT id, item_name, display_name, status, note, created_at FROM community_redemptions ORDER BY rowid DESC LIMIT ?',
      [COMMUNITY_OVERLAY_LIMIT],
    )
    .map((r): Found => ({
      source: 'shop',
      displayName: r.display_name || NOBODY,
      title: r.item_name,
      outcome: r.status === 'refunded' ? 'refunded' : r.status !== 'fulfilled' ? 'processing' : ONLY_STARTED.has(r.note) ? 'started' : 'delivered',
      items: [],
      at: '',
      t: r.created_at,
      opId: r.status === 'fulfilled' ? (db.get<{ id: string }>("SELECT id FROM community_inventory_ops WHERE ref = ? AND kind = 'purchase'", [r.id])?.id ?? null) : null,
    }));
  const rewards = db
    .all<{ platform: 'twitch'; broadcaster_id: string; redemption_id: string; link_id: string; reward_title: string; display_name: string | null; local_status: string; op_id: string | null; created_at: number }>(
      `SELECT r.platform, r.broadcaster_id, r.redemption_id, r.link_id, l.reward_title, p.display_name, r.local_status, r.op_id, r.created_at
       FROM community_reward_redemptions r JOIN community_reward_links l ON l.id = r.link_id LEFT JOIN community_profiles p ON p.user = r.user
       WHERE r.error_code IS NOT 'blocked' ORDER BY r.rowid DESC LIMIT ?`,
      [COMMUNITY_OVERLAY_LIMIT],
    )
    .filter((r) => !rewardHeld(db, { platform: r.platform, broadcasterId: r.broadcaster_id, redemptionId: r.redemption_id }, r.link_id))
    .map((r): Found => ({
      source: 'channel_points',
      displayName: r.display_name || NOBODY,
      title: r.reward_title,
      outcome: r.local_status === 'delivered' ? 'delivered' : r.local_status === 'started' ? 'started' : r.local_status === 'rejected' ? 'rejected' : 'processing',
      items: [],
      at: '',
      t: r.created_at,
      opId: r.op_id,
    }));
  const all = [...shop, ...rewards].sort((a, b) => b.t - a.t).slice(0, COMMUNITY_OVERLAY_LIMIT);
  return {
    currency: p.currency.slice(0, 60),
    redemptions: all.map((r) => ({ source: r.source, displayName: r.displayName.slice(0, 100), title: r.title.slice(0, 100), outcome: r.outcome, items: r.outcome === 'delivered' && r.opId ? itemsOf(db, r.opId) : [], at: new Date(r.t).toISOString() })),
    balances: p.users.slice(0, COMMUNITY_OVERLAY_LIMIT).flatMap((user) => {
      const u = p.profile(user);
      return u ? [{ user, displayName: (u.displayName || NOBODY).slice(0, 100), points: u.points }] : [];
    }),
  };
}

const itemsOf = (db: Database, opId: string): CommunityOverlayRedemption['items'] =>
  db
    .all<{ name: string; icon: string | null; quantity: number }>(
      `SELECT m.item_name AS name, json_extract(i.def, '$.icon') AS icon, SUM(m.delta) AS quantity
       FROM community_inventory_moves m LEFT JOIN community_inventory_items i ON i.id = m.item_id
       WHERE m.op_id = ? AND m.delta > 0 GROUP BY m.item_id ORDER BY MIN(m.seq) LIMIT 5`,
      [opId],
    )
    .map((x) => ({ name: x.name.slice(0, 100), icon: typeof x.icon === 'string' ? x.icon.slice(0, 16) : '', quantity: x.quantity }));
