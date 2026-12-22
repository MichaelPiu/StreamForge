import {
  DEFAULT_COMMUNITY_SETTINGS,
  type BadgeDef,
  type CommunitySettings,
  type GiveawayDef,
  type PollDef,
  type QuestDef,
  type RedemptionDto,
  type RedemptionStatus,
  type ShopItem,
} from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { CHANNEL_REWARDS_MIGRATION } from './channel-rewards-store.ts';
import { INVENTORY_MIGRATION } from './inventory-store.ts';

/** Schema del modulo Community (M4). Solo aggiunte: nessuna tabella esistente cambia. */
export const COMMUNITY_MIGRATIONS: Migration[] = [
  {
    id: 'community/0001_init',
    sql: `
      CREATE TABLE community_settings (
        id  INTEGER PRIMARY KEY CHECK (id = 1),
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      -- Profilo per utente "piattaforma:login". Il saldo dei punti resta in automation_points.
      CREATE TABLE community_profiles (
        user          TEXT PRIMARY KEY COLLATE NOCASE,
        display_name  TEXT NOT NULL,
        xp            INTEGER NOT NULL DEFAULT 0,
        level         INTEGER NOT NULL DEFAULT 1,
        messages      INTEGER NOT NULL DEFAULT 0,
        earned        INTEGER NOT NULL DEFAULT 0,
        quests        INTEGER NOT NULL DEFAULT 0,
        purchases     INTEGER NOT NULL DEFAULT 0,
        giveaways_won INTEGER NOT NULL DEFAULT 0,
        sounds        INTEGER NOT NULL DEFAULT 0,
        votes         INTEGER NOT NULL DEFAULT 0,
        streak_days   INTEGER NOT NULL DEFAULT 0,
        last_day      TEXT,
        last_earn_at  INTEGER NOT NULL DEFAULT 0,
        last_msg_hash TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL
      );
      CREATE INDEX community_profiles_xp ON community_profiles(xp DESC);
      CREATE TABLE community_badges (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE community_user_badges (
        user       TEXT NOT NULL COLLATE NOCASE,
        badge_id   TEXT NOT NULL,
        awarded_at INTEGER NOT NULL,
        PRIMARY KEY (user, badge_id)
      );
      CREATE TABLE community_quests (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE community_quest_progress (
        quest_id     TEXT NOT NULL,
        user         TEXT NOT NULL COLLATE NOCASE,
        period       TEXT NOT NULL,
        progress     INTEGER NOT NULL DEFAULT 0,
        completed_at INTEGER,
        PRIMARY KEY (quest_id, user, period)
      );
      CREATE TABLE community_shop_items (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE community_redemptions (
        id           TEXT PRIMARY KEY,
        item_id      TEXT NOT NULL,
        item_name    TEXT NOT NULL,
        user         TEXT NOT NULL COLLATE NOCASE,
        display_name TEXT NOT NULL,
        cost         INTEGER NOT NULL,
        status       TEXT NOT NULL CHECK (status IN ('pending','fulfilled','refunded')),
        input        TEXT NOT NULL DEFAULT '',
        note         TEXT NOT NULL DEFAULT '',
        ledger_id    TEXT,
        idem_key     TEXT UNIQUE,
        actor        TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE INDEX community_redemptions_item ON community_redemptions(item_id, user, created_at);
      CREATE INDEX community_redemptions_status ON community_redemptions(status, created_at);
      CREATE TABLE community_giveaways (
        id         TEXT PRIMARY KEY,
        def        TEXT NOT NULL CHECK (json_valid(def)),
        status     TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE community_giveaway_entries (
        giveaway_id  TEXT NOT NULL,
        user         TEXT NOT NULL COLLATE NOCASE,
        display_name TEXT NOT NULL,
        tickets      INTEGER NOT NULL,
        paid         INTEGER NOT NULL DEFAULT 0,
        entered_at   INTEGER NOT NULL,
        PRIMARY KEY (giveaway_id, user)
      );
      CREATE TABLE community_giveaway_winners (
        giveaway_id TEXT NOT NULL,
        user        TEXT NOT NULL COLLATE NOCASE,
        display_name TEXT NOT NULL,
        drawn_at    INTEGER NOT NULL,
        rerolled    INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (giveaway_id, user)
      );
      CREATE TABLE community_polls (
        id         TEXT PRIMARY KEY,
        def        TEXT NOT NULL CHECK (json_valid(def)),
        status     TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      -- Eventi già elaborati dal sottoscrittore durevole (consegna at-least-once): ogni evento conta una volta.
      CREATE TABLE community_seen (
        event_id TEXT PRIMARY KEY,
        at       INTEGER NOT NULL
      );
      CREATE TABLE community_poll_votes (
        poll_id  TEXT NOT NULL,
        user     TEXT NOT NULL COLLATE NOCASE,
        option   INTEGER NOT NULL,
        voted_at INTEGER NOT NULL,
        PRIMARY KEY (poll_id, user)
      );
    `,
  },
  {
    // Step 4.4.2: punti per permanenza. Solo tabelle nuove: profili e registro dei punti non cambiano.
    id: 'community/0002_presence',
    sql: `
      -- Live in corso per le piattaforme con eventi di inizio e fine (Twitch).
      CREATE TABLE community_live (
        platform   TEXT PRIMARY KEY,
        session    TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at   INTEGER,
        updated_at INTEGER NOT NULL
      );
      -- Presenza per utente "piattaforma:login": ultima attività valida, tempo non ancora
      -- accreditato e punti di permanenza nella live e nel giorno (tetti senza query sul registro).
      CREATE TABLE community_presence (
        user           TEXT PRIMARY KEY COLLATE NOCASE,
        session        TEXT NOT NULL,
        first_at       INTEGER NOT NULL,
        anchor_at      INTEGER NOT NULL,
        carry_ms       INTEGER NOT NULL DEFAULT 0 CHECK (carry_ms >= 0),
        session_points INTEGER NOT NULL DEFAULT 0,
        day            TEXT NOT NULL,
        day_points     INTEGER NOT NULL DEFAULT 0,
        updated_at     INTEGER NOT NULL
      );
      CREATE INDEX community_presence_updated ON community_presence(updated_at);
    `,
  },
  // Step 4.5.2: inventario (D-64). Solo tabelle nuove, lette e scritte da inventory-store.ts.
  INVENTORY_MIGRATION,
  // Step 4.6.1: Channel Points (D-82). Solo tabelle nuove, lette e scritte da channel-rewards-store.ts.
  CHANNEL_REWARDS_MIGRATION,
];

export interface LiveRow {
  platform: string;
  session: string;
  started_at: number;
  ended_at: number | null;
  updated_at: number;
}

export interface PresenceRow {
  user: string;
  session: string;
  first_at: number;
  anchor_at: number;
  carry_ms: number;
  session_points: number;
  day: string;
  day_points: number;
  updated_at: number;
}

export interface ProfileRow {
  user: string;
  display_name: string;
  xp: number;
  level: number;
  messages: number;
  earned: number;
  quests: number;
  purchases: number;
  giveaways_won: number;
  sounds: number;
  votes: number;
  streak_days: number;
  last_day: string | null;
  last_earn_at: number;
  last_msg_hash: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

export type Counter = 'messages' | 'earned' | 'quests' | 'purchases' | 'giveaways_won' | 'sounds' | 'votes';

const json = <T>(s: string): T => JSON.parse(s) as T;

interface RedRow {
  id: string;
  item_id: string;
  item_name: string;
  user: string;
  display_name: string;
  cost: number;
  status: RedemptionStatus;
  input: string;
  note: string;
  ledger_id: string | null;
  actor: string | null;
  created_at: number;
  updated_at: number;
}
const toRed = (r: RedRow): RedemptionDto => ({ id: r.id, itemId: r.item_id, itemName: r.item_name, user: r.user, displayName: r.display_name, cost: r.cost, status: r.status, input: r.input, note: r.note, ledgerId: r.ledger_id, actor: r.actor, createdAt: r.created_at, updatedAt: r.updated_at });

export class CommunityStore {
  readonly db: Database;
  // Configurazione letta a ogni messaggio di chat: in memoria, invalidata a ogni salvataggio.
  private cache: { settings?: CommunitySettings; badges?: BadgeDef[]; quests?: QuestDef[] } = {};
  constructor(db: Database) {
    this.db = db;
  }

  settings(): CommunitySettings {
    return (this.cache.settings ??= this.readSettings());
  }
  private readSettings(): CommunitySettings {
    const r = this.db.get<{ def: string }>('SELECT def FROM community_settings WHERE id = 1');
    const s = r ? json<Partial<CommunitySettings>>(r.def) : {};
    const d = DEFAULT_COMMUNITY_SETTINGS;
    return {
      ...d,
      ...s,
      earning: { ...d.earning, ...(s.earning ?? {}), bonuses: { ...d.earning.bonuses, ...(s.earning?.bonuses ?? {}) }, xpBonuses: { ...d.earning.xpBonuses, ...(s.earning?.xpBonuses ?? {}) } },
      levels: { ...d.levels, ...(s.levels ?? {}) },
      games: { ...d.games, ...(s.games ?? {}) },
      presence: { ...d.presence, ...(s.presence ?? {}), blockMin: d.presence.blockMin },
    };
  }
  saveSettings(s: CommunitySettings): void {
    this.cache.settings = undefined;
    this.db.run('INSERT INTO community_settings (id, def) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [JSON.stringify(s)]);
  }

  // --- Profili --------------------------------------------------------------------
  profile(user: string): ProfileRow | undefined {
    return this.db.get<ProfileRow>('SELECT * FROM community_profiles WHERE user = ?', [user]);
  }
  /** Crea il profilo se manca; aggiorna nome e ultimo accesso. */
  touch(user: string, displayName: string, now: number): ProfileRow {
    this.db.run(
      'INSERT INTO community_profiles (user, display_name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET display_name = excluded.display_name, last_seen_at = excluded.last_seen_at',
      [user, displayName.slice(0, 80) || user, now, now],
    );
    return this.profile(user)!;
  }
  bump(user: string, counter: Counter, by = 1): void {
    this.db.run(`UPDATE community_profiles SET ${counter} = ${counter} + ? WHERE user = ?`, [by, user]);
  }
  setXp(user: string, displayName: string, xp: number, level: number, now: number): void {
    this.db.run(
      'INSERT INTO community_profiles (user, display_name, xp, level, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET xp = excluded.xp, level = excluded.level',
      [user, displayName.slice(0, 80) || user, xp, level, now, now],
    );
  }
  setEarnState(user: string, at: number, hash: string | null): void {
    this.db.run('UPDATE community_profiles SET last_earn_at = ?, last_msg_hash = ? WHERE user = ?', [at, hash, user]);
  }
  setMsgHash(user: string, hash: string): void {
    this.db.run('UPDATE community_profiles SET last_msg_hash = ? WHERE user = ?', [hash, user]);
  }
  setStreak(user: string, day: string, streak: number): void {
    this.db.run('UPDATE community_profiles SET last_day = ?, streak_days = ? WHERE user = ?', [day, streak, user]);
  }
  profiles(q: { search?: string; limit?: number; offset?: number }): ProfileRow[] {
    const like = q.search ? `%${q.search.replace(/[%_]/g, '')}%` : null;
    return this.db.all<ProfileRow>(`SELECT * FROM community_profiles ${like ? 'WHERE user LIKE ? OR display_name LIKE ?' : ''} ORDER BY last_seen_at DESC LIMIT ? OFFSET ?`, [
      ...(like ? [like, like] : []),
      Math.min(Math.max(q.limit ?? 50, 1), 200),
      Math.max(q.offset ?? 0, 0),
    ]);
  }
  countProfiles(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_profiles')?.n ?? 0;
  }

  /** true la prima volta che l'evento viene visto (nella stessa transazione dell'elaborazione). */
  markSeen(eventId: string, now: number): boolean {
    return this.db.run('INSERT INTO community_seen (event_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING', [eventId, now]).changes > 0;
  }
  pruneSeen(before: number): number {
    return this.db.run('DELETE FROM community_seen WHERE at < ?', [before]).changes;
  }

  // --- Permanenza (Step 4.4.2) -----------------------------------------------------
  live(platform: string): LiveRow | undefined {
    return this.db.get<LiveRow>('SELECT * FROM community_live WHERE platform = ?', [platform]);
  }
  /** Nuova live: sostituisce (e così chiude) la precedente. */
  startLive(platform: string, session: string, startedAt: number, now: number): void {
    this.db.run('INSERT INTO community_live (platform, session, started_at, ended_at, updated_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(platform) DO UPDATE SET session = excluded.session, started_at = excluded.started_at, ended_at = NULL, updated_at = excluded.updated_at', [platform, session, startedAt, now]);
  }
  endLive(platform: string, endedAt: number, now: number): void {
    this.db.run('UPDATE community_live SET ended_at = ?, updated_at = ? WHERE platform = ? AND ended_at IS NULL AND started_at <= ?', [endedAt, now, platform, endedAt]);
  }
  presence(user: string): PresenceRow | undefined {
    return this.db.get<PresenceRow>('SELECT * FROM community_presence WHERE user = ?', [user]);
  }
  savePresence(r: PresenceRow): void {
    this.db.run(
      'INSERT INTO community_presence (user, session, first_at, anchor_at, carry_ms, session_points, day, day_points, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET session = excluded.session, first_at = excluded.first_at, anchor_at = excluded.anchor_at, carry_ms = excluded.carry_ms, session_points = excluded.session_points, day = excluded.day, day_points = excluded.day_points, updated_at = excluded.updated_at',
      [r.user, r.session, r.first_at, r.anchor_at, r.carry_ms, r.session_points, r.day, r.day_points, r.updated_at],
    );
  }
  prunePresence(before: number): number {
    return this.db.run('DELETE FROM community_presence WHERE updated_at < ?', [before]).changes;
  }

  // --- Badge -------------------------------------------------------------------
  badges(): BadgeDef[] {
    return (this.cache.badges ??= this.db.all<{ def: string }>('SELECT def FROM community_badges').map((r) => json<BadgeDef>(r.def)).sort((a, b) => a.metric.localeCompare(b.metric) || a.threshold - b.threshold));
  }
  saveBadge(b: BadgeDef): void {
    this.cache.badges = undefined;
    this.db.run('INSERT INTO community_badges (id, def) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [b.id, JSON.stringify(b)]);
  }
  deleteBadge(id: string): boolean {
    this.cache.badges = undefined;
    return this.db.run('DELETE FROM community_badges WHERE id = ?', [id]).changes > 0;
  }
  /** true se il badge è nuovo per l'utente (assegnazione idempotente). */
  award(user: string, badgeId: string, now: number): boolean {
    return this.db.run('INSERT INTO community_user_badges (user, badge_id, awarded_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [user, badgeId, now]).changes > 0;
  }
  userBadges(user: string): { badge_id: string; awarded_at: number }[] {
    return this.db.all('SELECT badge_id, awarded_at FROM community_user_badges WHERE user = ? ORDER BY awarded_at', [user]);
  }
  revokeBadge(user: string, badgeId: string): boolean {
    return this.db.run('DELETE FROM community_user_badges WHERE user = ? AND badge_id = ?', [user, badgeId]).changes > 0;
  }

  // --- Quest -------------------------------------------------------------------
  quests(): QuestDef[] {
    return (this.cache.quests ??= this.db.all<{ def: string }>('SELECT def FROM community_quests').map((r) => json<QuestDef>(r.def)).sort((a, b) => a.period.localeCompare(b.period) || a.name.localeCompare(b.name)));
  }
  saveQuest(q: QuestDef): void {
    this.cache.quests = undefined;
    this.db.run('INSERT INTO community_quests (id, def) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [q.id, JSON.stringify(q)]);
  }
  deleteQuest(id: string): boolean {
    this.cache.quests = undefined;
    return this.db.transaction(() => {
      this.db.run('DELETE FROM community_quest_progress WHERE quest_id = ?', [id]);
      return this.db.run('DELETE FROM community_quests WHERE id = ?', [id]).changes > 0;
    });
  }
  /** Aggiunge progresso; ritorna il nuovo valore e se la quest era già completata. */
  progress(questId: string, user: string, period: string, by: number): { progress: number; completedAt: number | null } {
    this.db.run('INSERT INTO community_quest_progress (quest_id, user, period, progress) VALUES (?, ?, ?, ?) ON CONFLICT(quest_id, user, period) DO UPDATE SET progress = progress + excluded.progress WHERE completed_at IS NULL', [questId, user, period, by]);
    const r = this.db.get<{ progress: number; completed_at: number | null }>('SELECT progress, completed_at FROM community_quest_progress WHERE quest_id = ? AND user = ? AND period = ?', [questId, user, period])!;
    return { progress: r.progress, completedAt: r.completed_at };
  }
  /** true solo per la prima chiamata (completamento idempotente). */
  completeQuest(questId: string, user: string, period: string, now: number): boolean {
    return this.db.run('UPDATE community_quest_progress SET completed_at = ? WHERE quest_id = ? AND user = ? AND period = ? AND completed_at IS NULL', [now, questId, user, period]).changes > 0;
  }
  userQuests(user: string): { quest_id: string; period: string; progress: number; completed_at: number | null }[] {
    return this.db.all('SELECT quest_id, period, progress, completed_at FROM community_quest_progress WHERE user = ? ORDER BY period DESC LIMIT 100', [user]);
  }

  // --- Shop --------------------------------------------------------------------
  items(): ShopItem[] {
    return this.db.all<{ def: string }>('SELECT def FROM community_shop_items').map((r) => json<ShopItem>(r.def)).sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name));
  }
  item(id: string): ShopItem | null {
    const r = this.db.get<{ def: string }>('SELECT def FROM community_shop_items WHERE id = ?', [id]);
    return r ? json<ShopItem>(r.def) : null;
  }
  saveItem(i: ShopItem): void {
    this.db.run('INSERT INTO community_shop_items (id, def) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [i.id, JSON.stringify(i)]);
  }
  deleteItem(id: string): boolean {
    return this.db.run('DELETE FROM community_shop_items WHERE id = ?', [id]).changes > 0;
  }
  /** Riscatti attivi (non rimborsati): per scorte e limiti. */
  activeRedemptions(itemId: string, user?: string, since = 0): number {
    return this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM community_redemptions WHERE item_id = ? AND status <> 'refunded' AND created_at >= ? ${user ? 'AND user = ?' : ''}`, [itemId, since, ...(user ? [user] : [])])?.n ?? 0;
  }
  lastRedemption(itemId: string, user: string): number | null {
    return this.db.get<{ t: number | null }>("SELECT MAX(created_at) AS t FROM community_redemptions WHERE item_id = ? AND user = ? AND status <> 'refunded'", [itemId, user])?.t ?? null;
  }
  redemptionByKey(key: string): RedemptionDto | null {
    const r = this.db.get<RedRow>('SELECT * FROM community_redemptions WHERE idem_key = ?', [key]);
    return r ? toRed(r) : null;
  }
  insertRedemption(r: RedemptionDto, idemKey: string | null): void {
    this.db.run(
      'INSERT INTO community_redemptions (id, item_id, item_name, user, display_name, cost, status, input, note, ledger_id, idem_key, actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [r.id, r.itemId, r.itemName, r.user, r.displayName, r.cost, r.status, r.input, r.note, r.ledgerId, idemKey, r.actor, r.createdAt, r.updatedAt],
    );
  }
  redemption(id: string): RedemptionDto | null {
    const r = this.db.get<RedRow>('SELECT * FROM community_redemptions WHERE id = ?', [id]);
    return r ? toRed(r) : null;
  }
  setRedemption(id: string, status: RedemptionStatus, note: string, actor: string | null, now: number): void {
    this.db.run('UPDATE community_redemptions SET status = ?, note = ?, actor = ?, updated_at = ? WHERE id = ?', [status, note.slice(0, 300), actor, now, id]);
  }
  redemptions(q: { status?: RedemptionStatus; user?: string; limit?: number }): RedemptionDto[] {
    const where: string[] = [];
    const p: (string | number)[] = [];
    if (q.status) {
      where.push('status = ?');
      p.push(q.status);
    }
    if (q.user) {
      where.push('user = ?');
      p.push(q.user);
    }
    p.push(Math.min(Math.max(q.limit ?? 100, 1), 500));
    return this.db.all<RedRow>(`SELECT * FROM community_redemptions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`, p).map(toRed);
  }

  // --- Giveaway ----------------------------------------------------------------
  giveaways(limit = 50): GiveawayDef[] {
    return this.db.all<{ def: string; status: string }>('SELECT def, status FROM community_giveaways ORDER BY created_at DESC LIMIT ?', [limit]).map((r) => ({ ...json<GiveawayDef>(r.def), status: r.status as GiveawayDef['status'] }));
  }
  giveaway(id: string): GiveawayDef | null {
    const r = this.db.get<{ def: string; status: string }>('SELECT def, status FROM community_giveaways WHERE id = ?', [id]);
    return r ? { ...json<GiveawayDef>(r.def), status: r.status as GiveawayDef['status'] } : null;
  }
  saveGiveaway(g: GiveawayDef): void {
    this.db.run('INSERT INTO community_giveaways (id, def, status, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def, status = excluded.status', [g.id, JSON.stringify(g), g.status, g.createdAt]);
  }
  openGiveaways(): GiveawayDef[] {
    return this.db.all<{ def: string; status: string }>("SELECT def, status FROM community_giveaways WHERE status = 'open' ORDER BY created_at").map((r) => ({ ...json<GiveawayDef>(r.def), status: 'open' as const }));
  }
  /** true se è una nuova partecipazione. */
  addEntry(gid: string, user: string, displayName: string, tickets: number, paid: number, now: number): boolean {
    return this.db.run('INSERT INTO community_giveaway_entries (giveaway_id, user, display_name, tickets, paid, entered_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING', [gid, user, displayName.slice(0, 80), tickets, paid, now]).changes > 0;
  }
  entries(gid: string): { user: string; display_name: string; tickets: number; paid: number; entered_at: number }[] {
    return this.db.all('SELECT user, display_name, tickets, paid, entered_at FROM community_giveaway_entries WHERE giveaway_id = ? ORDER BY entered_at', [gid]);
  }
  winners(gid: string): { user: string; display_name: string; drawn_at: number; rerolled: number }[] {
    return this.db.all('SELECT user, display_name, drawn_at, rerolled FROM community_giveaway_winners WHERE giveaway_id = ? ORDER BY drawn_at', [gid]);
  }
  addWinner(gid: string, user: string, displayName: string, now: number): void {
    this.db.run('INSERT INTO community_giveaway_winners (giveaway_id, user, display_name, drawn_at) VALUES (?, ?, ?, ?)', [gid, user, displayName, now]);
  }
  markRerolled(gid: string, user: string): boolean {
    return this.db.run('UPDATE community_giveaway_winners SET rerolled = 1 WHERE giveaway_id = ? AND user = ? AND rerolled = 0', [gid, user]).changes > 0;
  }

  // --- Sondaggi ----------------------------------------------------------------
  polls(limit = 50): PollDef[] {
    return this.db.all<{ def: string; status: string }>('SELECT def, status FROM community_polls ORDER BY created_at DESC LIMIT ?', [limit]).map((r) => ({ ...json<PollDef>(r.def), status: r.status as PollDef['status'] }));
  }
  poll(id: string): PollDef | null {
    const r = this.db.get<{ def: string; status: string }>('SELECT def, status FROM community_polls WHERE id = ?', [id]);
    return r ? { ...json<PollDef>(r.def), status: r.status as PollDef['status'] } : null;
  }
  savePoll(p: PollDef): void {
    this.db.run('INSERT INTO community_polls (id, def, status, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def, status = excluded.status', [p.id, JSON.stringify(p), p.status, p.createdAt]);
  }
  openPolls(): PollDef[] {
    return this.db.all<{ def: string }>("SELECT def FROM community_polls WHERE status = 'open' ORDER BY created_at").map((r) => ({ ...json<PollDef>(r.def), status: 'open' as const }));
  }
  /** true se è il primo voto dell'utente in questo sondaggio. */
  vote(pollId: string, user: string, option: number, now: number): boolean {
    return this.db.run('INSERT INTO community_poll_votes (poll_id, user, option, voted_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [pollId, user, option, now]).changes > 0;
  }
  tally(pollId: string, options: number): number[] {
    const out = Array.from({ length: options }, () => 0);
    for (const r of this.db.all<{ option: number; n: number }>('SELECT option, COUNT(*) AS n FROM community_poll_votes WHERE poll_id = ? GROUP BY option', [pollId])) if (r.option >= 0 && r.option < options) out[r.option] = r.n;
    return out;
  }

  // --- Classifiche ---------------------------------------------------------------
  topXp(limit: number): { user: string; display_name: string; xp: number; level: number }[] {
    return this.db.all('SELECT user, display_name, xp, level FROM community_profiles ORDER BY xp DESC, user LIMIT ?', [Math.min(Math.max(limit, 1), 100)]);
  }
  topMessages(limit: number): { user: string; display_name: string; messages: number }[] {
    return this.db.all('SELECT user, display_name, messages FROM community_profiles ORDER BY messages DESC, user LIMIT ?', [Math.min(Math.max(limit, 1), 100)]);
  }
  topEarnedSince(since: number, limit: number): { user: string; total: number }[] {
    return this.db.all("SELECT user, SUM(delta) AS total FROM points_ledger WHERE currency = 'points' AND kind IN ('earn','reward') AND created_at >= ? GROUP BY user ORDER BY total DESC LIMIT ?", [since, Math.min(Math.max(limit, 1), 100)]);
  }
}
