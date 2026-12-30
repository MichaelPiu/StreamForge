import { createHash, randomInt } from 'node:crypto';
import { Type } from 'typebox';
import {
  BADGE_METRICS,
  COMMUNITY_LIMITS,
  INVENTORY_LIMITS,
  roleCapabilities,
  type InventoryAdjustResponse,
  type InventoryAdjustResult,
  type InventoryHistoryEntry,
  type InventoryLotsResponse,
  DEFAULT_COMMUNITY_SETTINGS,
  MULTIPLIER_LIMITS,
  PRESENCE_LIMITS,
  MULTIPLIER_ROLES,
  MULTIPLIER_SOURCES,
  QUEST_METRICS,
  type BadgeDef,
  type CommunitySettings,
  type MultiplierSettings,
  type MultiplierWindow,
  type PresenceSettings,
  type QuestDef,
  type ShopGrant,
  type ShopItem,
  type ChannelRewardLink,
  type SubActionNode,
} from '@streamforge/shared';
import type { FastifyRequest } from 'fastify';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import { ulid } from '../../core/ids.ts';
import { isHeld } from '../../core/restore-holds.ts';
import type { TwitchConnector } from '../../integrations/twitch/connector.ts';
import type { TwitchRedemptions } from '../../integrations/twitch/redemptions.ts';
import type { AutomationModule } from '../automation/module.ts';
import { ACTOR_ADMIN, ACTOR_UNVERIFIED, subActionKey, type RunCtx } from '../automation/engine.ts';
import type { EventProvenance } from '../automation/provenance.ts';
import { CommunityError, CommunityService, type CommunityPorts, dayStart, weekStart } from './service.ts';
import { CommunityStore } from './store.ts';
import { registerChannelRewardRoutes } from './channel-rewards-api.ts';
import { ChannelRewardDelivery, redemptionRef, type DeliveryAuthority, type DeliveryOutcome, type FirstSend } from './channel-rewards-delivery.ts';
import { ChannelRewardRecovery } from './channel-rewards-recovery.ts';
import type { OverlaysModule } from '../overlays/module.ts';
import { communityOverlayState } from './overlay-state.ts';
import { registerRecoveryRoutes } from './channel-rewards-recovery-api.ts';
import { ChannelRewardExclusivity } from './channel-rewards-exclusivity.ts';
import { ChannelRewardRemote } from './channel-rewards-remote.ts';
import { ChannelRewardsStore, type RewardRedemptionKey } from './channel-rewards-store.ts';
import { ChannelRewardsService, wrapperKind, type TwitchReward } from './channel-rewards.ts';
import { InventoryExpirySweeper } from './inventory-expiry.ts';
import { InventoryService, adminContext, automationContext, viewerContext, normalizeUser, type GrantResult, type HeldItem, type RevokeResult, type UseProvenance, type UseResult } from './inventory-service.ts';
import { InventoryStore, InventoryStoreError } from './inventory-store.ts';
import { chatUseError, confirmRejectReply, errorReply, inventoryReply, itemUsedEvent, offerReply, parseUseInput, safeAlias, useReply, ITEM_USED_EVENT } from './inventory-chat.ts';
import { OP_KINDS, cleanAdjustBody, cleanItemBody, inventoryHttpError, storeHttpError } from './inventory-api.ts';
import { LEDGER_QUERY_SCHEMA, ledgerHistory, sameEffect, type LedgerQuery } from '../automation/ledger.ts';
import { ifFlag, installCommands, node, reply } from '../automation/install.ts';

/**
 * Modulo Community (M4, docs/M4_ARCHITECTURE.md §3.4). Opzionale e spento per impostazione
 * predefinita: quando è spento non viene importato (nessuna rotta, nessun sottoscrittore, nessun timer).
 */

export interface CommunityModule extends AppModule {
  store: CommunityStore;
  service: CommunityService;
  /** Servizio dell'inventario (Step 4.5.3). Lo usano le sotto-azioni (4.5.5) e le rotte della dashboard (4.5.6). */
  inventory: InventoryService;
  /** Consegna dei riscatti dei Channel Points (Step 4.6.2b): inerte finché nessun collegamento è attivo. */
  channelRewardDelivery: ChannelRewardDelivery;
  /** Pulizia iniziale delle scadenze (D-65): parte in `start()`, si ferma in `stop()`. */
  inventorySweeper: InventoryExpirySweeper;
}

export const COMMUNITY_SUBSCRIBER = 'community';

/** Prefisso degli argomenti di `community.get_inventory`: nessuna cifra finale (`inventory1` + `1` non si confonde con `inventory11`). */
const INVENTORY_PREFIX = /^[A-Za-z](?:[A-Za-z0-9_]{0,30}[A-Za-z_])?$/;
/** Nomi che il motore o altre sotto-azioni imposterebbero: un prefisso uguale a uno di essi li contaminerebbe. */
const INVENTORY_RESERVED = new Set(['user', 'userName', 'userLogin', 'userId', 'message', 'rawInput', 'amount', 'currency', 'data', 'roles', 'platform', 'event', 'eventId', 'eventType', 'eventSource', 'isTest', 'occurredAt', 'trigger', 'action', 'actionId', 'actionName', 'run', 'runId', 'attempt', 'macro', 'caller', 'target', 'targetUser', 'source', 'sourcePlatform', 'sourceEventId', 'messageId', 'role', 'points', 'xp', 'level', 'item', 'itemName', 'itemCost', 'redemptionId', 'hasItem']);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), min), max) : d);
const num = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : d);
const str = (v: unknown, max: number, d = '') => (typeof v === 'string' ? v.trim().slice(0, max) : d);
const ROLES = ['broadcaster', 'moderator', 'vip', 'subscriber'];
const roleList = (v: unknown) => (Array.isArray(v) ? v.map(String).filter((r) => ROLES.includes(r)) : []);
const MAXP = COMMUNITY_LIMITS.maxPoints;
/** Righe di cronologia esaminate al massimo per una richiesta con filtro sul tipo di operazione. */
const MOVES_SCAN_CAP = 2000;

/** Fattore valido (M-7): da 1,00 a 10,00, troncato a due decimali. Valori non numerici: `d`. */
const factor = (v: unknown, d: number) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return d;
  const f = Math.floor(v * 100 + 1e-9) / 100;
  return Math.min(Math.max(f, MULTIPLIER_LIMITS.minFactor), MULTIPLIER_LIMITS.maxFactor);
};
/** Nome di una finestra: niente caratteri di controllo o di direzione del testo, lunghezza limitata. */
const label = (v: unknown) =>
  typeof v === 'string'
    ? v
        .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MULTIPLIER_LIMITS.maxWindowName)
    : '';
const timeMs = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MULTIPLIER_LIMITS.maxTimeMs ? v : null);

/** Moltiplicatori (Step 4.3): fonti filtrate su MULTIPLIER_SOURCES, finestre coerenti, al massimo 20. */
export function cleanMultipliers(v: unknown, cur: MultiplierSettings): MultiplierSettings {
  if (!isObj(v)) return cur;
  const roles: MultiplierSettings['roles'] = {};
  const r = isObj(v.roles) ? v.roles : isObj(cur.roles) ? cur.roles : {};
  for (const role of MULTIPLIER_ROLES) {
    const f = factor(r[role], 1);
    if (f > 1) roles[role] = f;
  }
  let windows: MultiplierWindow[] = Array.isArray(cur.windows) ? cur.windows : [];
  if (v.windows !== undefined) {
    if (!Array.isArray(v.windows)) throw new HttpError(400, 'invalid_input', 'Finestre dei moltiplicatori non valide');
    if (v.windows.length > MULTIPLIER_LIMITS.maxWindows) throw new HttpError(400, 'invalid_input', `Al massimo ${MULTIPLIER_LIMITS.maxWindows} finestre`);
    const ids = new Set<string>();
    windows = v.windows.map((w) => {
      if (!isObj(w)) throw new HttpError(400, 'invalid_input', 'Finestra non valida');
      const name = label(w.name);
      if (!name) throw new HttpError(400, 'invalid_input', 'Ogni finestra deve avere un nome');
      const start = timeMs(w.start);
      const end = timeMs(w.end);
      if (start === null || end === null) throw new HttpError(400, 'invalid_input', `Inizio e fine della finestra «${name}» non validi`);
      if (start >= end) throw new HttpError(400, 'invalid_input', `La finestra «${name}» deve finire dopo l'inizio`);
      let id = typeof w.id === 'string' && /^[0-9A-Za-z_-]{1,40}$/.test(w.id) ? w.id : ulid();
      if (ids.has(id)) id = ulid();
      ids.add(id);
      const sources = Array.isArray(w.sources) ? [...new Set(w.sources.map(String))].filter((s): s is MultiplierWindow['sources'][number] => (MULTIPLIER_SOURCES as readonly string[]).includes(s)) : [];
      return { id, name, start, end, factor: factor(w.factor, 1), sources };
    });
  }
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : cur.enabled === true,
    maxMultiplier: factor(v.maxMultiplier, factor(cur.maxMultiplier, 3)),
    roles,
    windows,
  };
}

/**
 * Permanenza (Step 4.4.2): campi mancanti o non validi restano quelli correnti; i numeri vengono
 * ricondotti agli intervalli approvati. `blockMin` è fisso.
 */
export function cleanPresence(v: unknown, cur: PresenceSettings): PresenceSettings {
  const o = isObj(v) ? v : {};
  const L = PRESENCE_LIMITS;
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : cur.enabled,
    idleMin: int(o.idleMin, cur.idleMin, L.minIdleMin, L.maxIdleMin),
    blockMin: L.blockMin,
    pointsPerBlock: int(o.pointsPerBlock, cur.pointsPerBlock, L.minPointsPerBlock, L.maxPointsPerBlock),
    liveCap: int(o.liveCap, cur.liveCap, L.minCap, L.maxCap),
    dailyCap: int(o.dailyCap, cur.dailyCap, L.minCap, L.maxCap),
  };
}

export function cleanSettings(b: unknown, cur: CommunitySettings): CommunitySettings {
  const o = isObj(b) ? b : {};
  const e = isObj(o.earning) ? o.earning : {};
  const bo = isObj(e.bonuses) ? e.bonuses : {};
  const xb = isObj(e.xpBonuses) ? e.xpBonuses : {};
  const l = isObj(o.levels) ? o.levels : {};
  const g = isObj(o.games) ? o.games : {};
  const c = cur.earning;
  const games = {
    enabled: typeof g.enabled === 'boolean' ? g.enabled : cur.games.enabled,
    dice: typeof g.dice === 'boolean' ? g.dice : cur.games.dice,
    roulette: typeof g.roulette === 'boolean' ? g.roulette : cur.games.roulette,
    minBet: int(g.minBet, cur.games.minBet, 1, MAXP),
    maxBet: int(g.maxBet, cur.games.maxBet, 1, MAXP),
    cooldownSec: int(g.cooldownSec, cur.games.cooldownSec, 0, 86400),
    dailyLossCap: int(g.dailyLossCap, cur.games.dailyLossCap, 0, MAXP),
  };
  if (games.maxBet < games.minBet) throw new HttpError(400, 'invalid_input', 'La puntata massima deve essere almeno quella minima');
  return {
    currencyName: str(o.currencyName, 30, cur.currencyName) || cur.currencyName,
    earning: {
      enabled: typeof e.enabled === 'boolean' ? e.enabled : c.enabled,
      chatPoints: int(e.chatPoints, c.chatPoints, 0, 10_000),
      chatXp: int(e.chatXp, c.chatXp, 0, 10_000),
      minIntervalSec: int(e.minIntervalSec, c.minIntervalSec, 0, 86400),
      minLength: int(e.minLength, c.minLength, 0, 500),
      dailyCap: int(e.dailyCap, c.dailyCap, 0, MAXP),
      ignoreRepeats: typeof e.ignoreRepeats === 'boolean' ? e.ignoreRepeats : c.ignoreRepeats,
      ignoreCommands: typeof e.ignoreCommands === 'boolean' ? e.ignoreCommands : c.ignoreCommands,
      excludeUsers: Array.isArray(e.excludeUsers) ? e.excludeUsers.map((u) => String(u).trim().toLowerCase().replace(/^@/, '').slice(0, 60)).filter(Boolean).slice(0, 200) : c.excludeUsers,
      platforms: Array.isArray(e.platforms) ? e.platforms.map(String).filter((p) => ['twitch', 'youtube', 'kick'].includes(p)) : c.platforms,
      bonuses: Object.fromEntries(Object.entries(c.bonuses).map(([k, v]) => [k, int(bo[k], v, 0, 100_000)])) as CommunitySettings['earning']['bonuses'],
      xpBonuses: Object.fromEntries(Object.entries(c.xpBonuses).map(([k, v]) => [k, int(xb[k], v, 0, 100_000)])) as CommunitySettings['earning']['xpBonuses'],
      countTestEvents: typeof e.countTestEvents === 'boolean' ? e.countTestEvents : c.countTestEvents,
    },
    multipliers: cleanMultipliers(o.multipliers, cur.multipliers ?? DEFAULT_COMMUNITY_SETTINGS.multipliers),
    presence: cleanPresence(o.presence, cur.presence ?? DEFAULT_COMMUNITY_SETTINGS.presence),
    levels: { base: int(l.base, cur.levels.base, 1, 1_000_000), exponent: num(l.exponent, cur.levels.exponent, 1, 4), max: int(l.max, cur.levels.max, 2, 1000) },
    games,
  };
}

export function cleanBadge(b: unknown, id: string): BadgeDef {
  const o = isObj(b) ? b : {};
  const name = str(o.name, 60);
  if (!name) throw new HttpError(400, 'invalid_input', 'Nome obbligatorio');
  const metric = (BADGE_METRICS as readonly string[]).includes(String(o.metric)) ? (o.metric as BadgeDef['metric']) : null;
  if (!metric) throw new HttpError(400, 'invalid_input', 'Metrica non valida');
  return { id, name, description: str(o.description, 200), icon: str(o.icon, 8, '🏅') || '🏅', metric, threshold: int(o.threshold, 1, 1, 100_000_000), enabled: o.enabled !== false };
}

export function cleanQuest(b: unknown, id: string): QuestDef {
  const o = isObj(b) ? b : {};
  const name = str(o.name, 80);
  if (!name) throw new HttpError(400, 'invalid_input', 'Nome obbligatorio');
  const metric = (QUEST_METRICS as readonly string[]).includes(String(o.metric)) ? (o.metric as QuestDef['metric']) : null;
  if (!metric) throw new HttpError(400, 'invalid_input', 'Obiettivo non valido');
  const period = o.period === 'weekly' ? 'weekly' : o.period === 'custom' ? 'custom' : 'daily';
  const date = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
  const q: QuestDef = { id, name, description: str(o.description, 200), period, metric, goal: int(o.goal, 1, 1, 1_000_000), rewardPoints: int(o.rewardPoints, 0, 0, MAXP), rewardXp: int(o.rewardXp, 0, 0, MAXP), startsAt: period === 'custom' ? date(o.startsAt) : null, endsAt: period === 'custom' ? date(o.endsAt) : null, enabled: o.enabled !== false };
  if (q.period === 'custom' && q.startsAt && q.endsAt && q.endsAt < q.startsAt) throw new HttpError(400, 'invalid_input', 'La fine deve seguire l’inizio');
  return q;
}

export function cleanItem(b: unknown, id: string): ShopItem {
  const o = isObj(b) ? b : {};
  const name = str(o.name, 60);
  if (!name) throw new HttpError(400, 'invalid_input', 'Nome obbligatorio');
  const f = isObj(o.fulfil) ? o.fulfil : {};
  const kind = f.kind === 'action' ? 'action' : f.kind === 'sound' ? 'sound' : f.kind === 'items' ? 'items' : 'manual';
  // Premi `items` (D-67): da 1 a 5 oggetti diversi per id, quantità intere; `grants` solo con `items`, mai insieme ad azione o suono.
  if (kind !== 'items' && f.grants !== undefined) throw new HttpError(400, 'invalid_input', 'Gli oggetti sono ammessi solo nei premi di tipo oggetti');
  let grants: ShopGrant[] | null = null;
  if (kind === 'items') {
    if (str(f.actionId, 40) || str(f.soundId, 60)) throw new HttpError(400, 'invalid_input', 'Un premio di tipo oggetti non può avere azione o suono');
    const list: unknown = f.grants;
    const bad = () => new HttpError(400, 'invalid_input', `Oggetti del premio non validi: da 1 a ${INVENTORY_LIMITS.maxShopGrants} oggetti diversi, quantità intere da 1 a ${INVENTORY_LIMITS.maxGrant}`);
    if (!Array.isArray(list) || list.length < 1 || list.length > INVENTORY_LIMITS.maxShopGrants) throw bad();
    const seen = new Set<string>();
    grants = list.map((g: unknown) => {
      const o2 = isObj(g) ? g : {};
      const itemId = typeof o2.itemId === 'string' ? o2.itemId : '';
      const quantity = o2.quantity;
      if (!itemId || itemId.length > 200 || seen.has(itemId) || typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > INVENTORY_LIMITS.maxGrant) throw bad();
      seen.add(itemId);
      return { itemId, quantity };
    });
  }
  if (kind === 'action' && !str(f.actionId, 40)) throw new HttpError(400, 'invalid_input', 'Scegli l’azione da eseguire');
  if (kind === 'sound' && !str(f.soundId, 60)) throw new HttpError(400, 'invalid_input', 'Scegli il suono');
  return {
    id,
    name,
    description: str(o.description, 300),
    cost: int(o.cost, 100, 0, MAXP),
    stock: o.stock === null || o.stock === undefined || o.stock === '' ? null : int(o.stock, 0, 0, 1_000_000),
    perUserLimit: int(o.perUserLimit, 0, 0, 10_000),
    perUserWindow: o.perUserWindow === 'week' ? 'week' : o.perUserWindow === 'ever' ? 'ever' : 'day',
    cooldownSec: int(o.cooldownSec, 0, 0, 7 * 86400),
    minLevel: int(o.minLevel, 1, 1, 1000),
    roles: roleList(o.roles),
    fulfil: { kind, ...(kind === 'action' ? { actionId: str(f.actionId, 40) } : {}), ...(kind === 'sound' ? { soundId: str(f.soundId, 60) } : {}), ...(grants ? { grants } : {}) },
    enabled: o.enabled !== false,
  };
}

export function communityModule(ctx: AppContext, deps: { automation: AutomationModule; overlays: Pick<OverlaysModule, 'setCommunityHook' | 'refreshState'> }): CommunityModule {
  const store = new CommunityStore(ctx.db);
  const auto = deps.automation.engine;
  /** Spettatore che ha riscattato (`community:<id riscatto>`): l'azione del premio parte con la sua identità; se non si risolve, «non verificata». */
  const redeemer = (source: string): string => {
    const id = /^community:(.+)$/.exec(source)?.[1];
    return (id ? store.redemption(id)?.user : undefined) ?? ACTOR_UNVERIFIED;
  };
  const ports: CommunityPorts = {
    ledger: deps.automation.store.ledger,
    publish: (e) => auto.publish(e),
    blocked: (platform, login) => ctx.chatPolicy?.blocksCommands(platform, login) ?? false,
    // L'azione di un premio parte con l'identità dello spettatore che ha riscattato (letta dal riscatto, non dagli argomenti).
    runAction: (actionId, args, source) => auto.enqueue(actionId, args, source, undefined, redeemer(source)),
    notify: (topic, id) => {
      ctx.adminHub.broadcast({ type: 'community', topic, ...(id ? { id } : {}) });
      deps.overlays.refreshState();
    },
    audit: (action, target, details, actor) => ctx.audit.record({ actorType: actor && actor !== 'system' ? 'user' : 'system', actorId: null, action, target, details: { ...details, ...(actor ? { by: actor } : {}) } }),
    random: (max) => randomInt(Math.max(1, max)),
    now: () => Date.now(),
  };
  const inventory = new InventoryService(new InventoryStore(ctx.db), {
    now: ports.now,
    blocked: ports.blocked,
    knownUser: (user) => store.profile(user) !== undefined,
    ensureProfile: (user, displayName, now) => void store.touch(user, displayName, now),
    audit: ports.audit,
    redemption: (id) => {
      const r = store.redemption(id);
      return r ? { id: r.id, itemId: r.itemId, user: r.user, status: r.status, cost: r.cost, ledgerId: r.ledgerId, displayName: r.displayName } : null;
    },
  });
  // Lo Shop consegna i premi `items` tramite l'inventario (Step 4.5.4, D-67).
  ports.inventory = inventory;
  const service = new CommunityService(store, ports);
  const inventorySweeper = new InventoryExpirySweeper(inventory, { report: (r) => ctx.log.warn({ state: r.state, reason: r.reason, orphans: r.orphans, blocks: r.blocks }, 'Pulizia delle scadenze dell\'inventario interrotta: nessuna riparazione automatica') });
  // Collegamenti dei Channel Points (Step 4.6.1 e 4.6.2d): configurazione e attivazione esplicita.
  const channelRewardsStore = new ChannelRewardsStore(ctx.db);
  deps.automation.setManagedActions((id) => channelRewardsStore.isWrapper(id));
  const channelRewards = new ChannelRewardsService(channelRewardsStore, deps.automation.store, inventory, {
    now: ports.now,
    // Solo l'id dell'account, che non è un segreto: i token restano nel connettore.
    broadcasterId: () => (ctx.integrations.get('twitch') as TwitchConnector | null)?.config().userId || null,
    rewards: async () => (await ctx.integrations.invoke('twitch', 'twitch.rewards', {})) as TwitchReward[],
    warn: (e) => ctx.log.warn({ err: e }, 'Channel Points: ricompense di Twitch non leggibili'),
    held: (id) => isHeld(ctx.db, 'link', id),
  });
  // Consegna dei riscatti autentici (Step 4.6.2b). Unico chiamante operativo: la sotto-azione `community.channel_reward`.
  const channelRewardDelivery = new ChannelRewardDelivery(channelRewardsStore, inventory, {
    now: ports.now,
    event: (id) => ctx.bus.getEvent(id),
    blocked: ports.blocked,
    report: (reason, key) => ctx.log.warn({ reason, ...key }, reason === 'configuration_error' ? 'Channel Points: configurazione non valida per l’inventario, riscatto in attesa e nessuna consegna' : 'Channel Points: riscatto e inventario non coerenti, nessuna consegna e nessuna correzione automatica'),
  });
  // Aggiornamento su Twitch (Step 4.6.2c.2d.3). Il controllo D-86 non ha stato: ogni elaborazione ne usa uno legato al proprio evento.
  const channelRewardExclusivity = new ChannelRewardExclusivity(deps.automation.store, { event: (id) => ctx.bus.getEvent(id) });
  let stopped = false;

  /**
   * Il wrapper legittimo che **questa** esecuzione sta eseguendo, se lo è (E7). `c.action` è la definizione in uso: contano sia lei sia ciò che è
   * salvato adesso. L'accensione si guarda solo su quella salvata: un'azione già in coda parte anche da spenta.
   */
  const wrapperOf = (c: RunCtx, link: ChannelRewardLink): 'operational' | 'single' | 'foreign' | 'altered' => {
    // Un wrapper chiamato in linea da un'altra azione appartiene all'esecuzione di quella.
    if (c.simulate || c.depth !== 0 || c.action.id !== link.actionId) return 'foreign';
    const running = wrapperKind(link, { ...c.action, enabled: true });
    return running !== null && running === savedWrapper(link) ? running : 'altered';
  };
  const savedWrapper = (link: ChannelRewardLink) => {
    const saved = deps.automation.store.action(link.actionId);
    return saved && wrapperKind(link, saved, deps.automation.store.triggers(link.actionId));
  };

  /** Che cosa può fare questa esecuzione con un riscatto, oltre a consegnarlo. Si interroga dentro la transazione della consegna. */
  const channelRewardAuthority = (c: RunCtx): DeliveryAuthority => ({
    start(link) {
      if (c.signal.aborted || stopped || wrapperOf(c, link) !== 'operational') return null;
      return (actionId) => {
        const a = deps.automation.store.action(actionId);
        return a?.enabled && a.kind !== 'macro' && !channelRewardsStore.isWrapper(a.id) ? deps.automation.engine.enqueueChained(c, a.id) : null;
      };
    },
    postpone(link) {
      const saved = deps.automation.store.action(link.actionId);
      // Solo un wrapper che può ripetere e che nulla fa saltare: altrimenti il riscatto resterebbe senza consegna.
      if (savedWrapper(link) !== 'operational' || (saved?.cooldownSec ?? 0) > 0 || (saved?.userCooldownSec ?? 0) > 0) return null;
      if (wrapperOf(c, link) !== 'operational') return 'wrapper_reserved';
      // Le automazioni ripartono prima di Twitch. Si aspetta solo ciò che può risolversi da sé, non un accesso mancante; `degraded` è collegato.
      // All'ultimo tentativo si consegna comunque: allo spettatore spetta l'oggetto.
      const status = ctx.modules.isEnabled('twitch') ? ctx.integrations.status('twitch') : null;
      if (status !== 'disconnected' && status !== 'connecting' && status !== 'error') return null;
      return (deps.automation.store.run(c.runId, false)?.attempt ?? Infinity) < c.action.maxAttempts ? 'twitch_unavailable' : null;
    },
  });

  /**
   * Perché questa esecuzione non può (più) agire su Twitch per il riscatto; `null` se può. Sincrono e senza memoria: rilegge tutto, e si
   * ripete prima di ogni invio, perché durante un'attesa possono cambiare wrapper, collegamento, modulo ed esecuzione.
   */
  const remoteDenied = (c: RunCtx, key: RewardRedemptionKey, rewardId: string): string | null => {
    try {
      if (c.signal.aborted) return 'run_aborted';
      if (stopped || !ctx.modules.isEnabled('community') || !ctx.modules.isEnabled('twitch')) return 'module_disabled';
      const row = channelRewardsStore.redemption(key);
      const link = row && channelRewardsStore.link(row.linkId);
      if (!row || !link) return 'link_missing';
      const wrapper = wrapperOf(c, link);
      if (wrapper === 'foreign') return 'foreign_action';
      if (link.archivedAt !== null || !link.enabled || link.activeSince === null) return 'link_unavailable';
      if (link.kind !== 'inventory' || link.platform !== key.platform || link.broadcasterId !== key.broadcasterId || link.rewardId !== rewardId || row.rewardId !== rewardId) return 'link_mismatch';
      return wrapper === 'altered' ? 'wrapper_altered' : null;
    } catch {
      return 'check_failed';
    }
  };

  /**
   * Dopo la consegna locale, già conclusa: il primo e unico invio, se questa elaborazione ha creato l'intenzione (E7), oppure una sola
   * lettura di un'intenzione rimasta aperta (E8). L'esito resta nel registro e nell'audit: non cambia mai quello locale né il nodo.
   */
  const channelRewardRemote = async (c: RunCtx, prov: EventProvenance, outcome: DeliveryOutcome, firstSend: FirstSend | null): Promise<void> => {
    if (prov.status !== 'event' || !prov.redemption || prov.redemption.broadcasterId === null) return;
    const { rewardId, redemptionId, broadcasterId } = prov.redemption;
    const key: RewardRedemptionKey = { platform: 'twitch', broadcasterId, redemptionId };
    const eventId = prov.event.id;
    try {
      if (!firstSend && ((outcome.status !== 'already_delivered' && outcome.status !== 'rejected') || !channelRewardsStore.redemption(key)?.remotePending)) return;
      let denied = remoteDenied(c, key, rewardId);
      if (!denied) {
        const allowed = () => (denied = remoteDenied(c, key, rewardId)) === null;
        const remote = new ChannelRewardRemote(channelRewardsStore, channelRewardDelivery, {
          now: ports.now,
          exclusivity: channelRewardExclusivity.check(eventId),
          redemptions: (id) => {
            const ops = (ctx.integrations.get('twitch') as TwitchConnector | null)?.redemptions(id);
            if (!ops) return null;
            const update: TwitchRedemptions['update'] = async (reward, redemption, status, beforeSend) =>
              allowed() ? ops.update(reward, redemption, status, () => allowed() && beforeSend()) : { outcome: 'not_sent', certainty: 'not_sent', reason: 'withheld' };
            return { manageability: (reward) => ops.manageability(reward), read: (reward, redemption) => ops.read(reward, redemption), update };
          },
          warn: (what, e) => ctx.log.warn({ err: e, what, ...key }, 'Channel Points: esito dell’aggiornamento su Twitch non registrato'),
        });
        await (firstSend ? remote.firstSend(firstSend) : remote.reconcile(key));
      }
      // Senza invio l'intenzione resta aperta e l'autorizzazione è persa: non passa a un'altra esecuzione.
      if (denied) ctx.log.info({ reason: denied, runId: c.runId, actionId: c.action.id, target: redemptionRef(key) }, 'Channel Points: nessuna modifica su Twitch da questa esecuzione');
    } catch (e) {
      ctx.log.warn({ err: e, ...key }, 'Channel Points: aggiornamento su Twitch interrotto da un errore, consegna locale invariata');
    }
  };
  // Recupero manuale (Step 4.6.3): legge Twitch, non lo modifica mai. `reconcile` rilegge soltanto; senza controllo D-86 un invio non può partire.
  const twitchOps = (id: string) => (stopped || !ctx.modules.isEnabled('twitch') ? null : ((ctx.integrations.get('twitch') as TwitchConnector | null)?.redemptions(id) ?? null));
  const channelRewardRecovery = new ChannelRewardRecovery(
    channelRewardsStore,
    inventory,
    channelRewardDelivery,
    new ChannelRewardRemote(channelRewardsStore, channelRewardDelivery, {
      now: ports.now,
      exclusivity: null,
      redemptions: twitchOps,
      warn: (what, e, key) => ctx.log.warn({ err: e, what, ...key }, 'Channel Points: esito della verifica su Twitch non registrato'),
    }),
    { now: ports.now, redemptions: twitchOps },
  );
  const OWNER = 'community';

  const who = (req: FastifyRequest) => req.session!.user.username;
  const audit = (req: FastifyRequest, action: string, target: string | null, details: Record<string, unknown> = {}) => ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action, target, details, ip: req.ip });
  const wrap = async <T>(fn: () => T): Promise<T> => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof CommunityError) throw new HttpError(e.status, e.code, e.message);
      throw e;
    }
  };

  // Chiusura dei sondaggi e giveaway a tempo: un solo compito per elemento, solo finché è aperto.
  const scheduleClose = (kind: 'poll' | 'giveaway', id: string, at: number | null) => {
    if (!at) return;
    ctx.scheduler.after(OWNER, `${kind}:${id}`, Math.max(0, at - Date.now()), () => {
      try {
        if (kind === 'poll') service.closePoll(id, 'system');
        else service.closeGiveaway(id, 'system');
      } catch (err) {
        ctx.log.warn({ err, id }, 'Chiusura automatica non riuscita');
      }
    });
  };

  // --- Utente da una sotto-azione --------------------------------------------------------
  const userOf = (c: RunCtx, v: unknown) => {
    const raw = c.sub(v ?? '%userLogin%').replace(/^@/, '').trim().toLowerCase();
    if (!raw) throw new Error('Utente mancante');
    const platform = String(c.args.get('platform') ?? 'twitch');
    const key = raw.includes(':') ? raw : `${['twitch', 'youtube', 'kick'].includes(platform) ? platform : 'twitch'}:${raw}`;
    const same = key.split(':').pop() === String(c.args.get('userLogin') ?? '').toLowerCase();
    const name = same ? String(c.args.get('user') || raw) : raw;
    const roles = same && Array.isArray(c.args.get('roles')) ? (c.args.get('roles') as string[]).map(String) : [];
    return { key, name, roles };
  };
  /**
   * Letture dell'inventario (D-68): l'amministratore autorizzato legge qualunque inventario, uno spettatore verificato solo
   * il proprio, un'identità non verificata nessuno. Il confronto usa l'identità autorevole della run, mai gli argomenti.
   */
  const mayRead = (c: RunCtx, key: string): boolean => c.idem.actor === null || (c.idem.actor !== ACTOR_UNVERIFIED && c.idem.actor === key);
  /**
   * Chiave di idempotenza per nodo e occorrenza (K-1), come `points.*`: `<op>:sa:<runKey>:<azione>:<nodo>:<n>`.
   * Stabile tra i tentativi e dopo un riavvio (runKey), distinta per nodo e per occorrenza (cicli,
   * macro), indipendente da eventId. Il segmento fisso `sa` la separa dalle chiavi storiche
   * `<op>:<eventId>:<azione>` (eventId è un ULID): le righe già registrate non vengono toccate.
   * Ogni chiamata consuma un'occorrenza: una sola chiamata per esecuzione del nodo.
   */
  const nodeKey = (c: RunCtx, node: SubActionNode, op: string) => `${op}:${subActionKey(c, node)}`;

  return {
    name: 'community',
    dependsOn: ['auth', 'automation', 'overlays'],
    store,
    service,
    inventory,
    inventorySweeper,
    channelRewardDelivery,
    init() {
      const { app, guards, bus } = ctx;
      // Un suono è l'unico evento di un'esecuzione che la Community elabora: quest, badge, livelli e punti che ne derivano (e gli obiettivi
      // Creator, avvisati dal registro punti in una microtask) ne ereditano la restrizione. Per gli altri eventi nessuna lettura in più.
      bus.subscribe(COMMUNITY_SUBSCRIBER, (e) => (e.type === 'soundboard_played' ? auto.continueEvent(e, () => service.onEvent(e)) : service.onEvent(e)));

      // --- Sotto-azioni (M2) ----------------------------------------------------------------
      // Esiti (K-4): pointsOk = effetto eseguito o già eseguito da questo nodo; pointsDuplicate = nuovo
      // tentativo riconosciuto (nessun nuovo effetto); pointsError = insufficient | invalid | conflict | ''.
      auto.register('community.add_points', (c, p, node) => {
        const u = userOf(c, p.user);
        const amount = Math.trunc(c.num(p.amount, 0));
        const once = p.once !== false;
        const r = ports.ledger.post({ user: u.key, displayName: u.name, delta: amount, kind: amount >= 0 ? 'reward' : 'spend', requireBalance: amount < 0, idemKey: once ? nodeKey(c, node, 'auto') : null, ref: c.runId, reason: c.sub(p.reason) || `Azione ${c.action.name}` });
        const conflict = r.ok && r.duplicate && !sameEffect(r.entry, u.key, 'points', amount);
        if (conflict) ctx.log.warn({ actionId: c.action.id, nodeId: node.id }, 'community.add_points: chiave già registrata con dati diversi, nessun effetto');
        c.args.set('pointsOk', r.ok && !conflict);
        c.args.set('pointsDuplicate', r.ok && r.duplicate && !conflict);
        c.args.set('pointsError', !r.ok ? r.reason : conflict ? 'conflict' : '');
        c.args.set('points', r.balance);
        if (r.ok && !r.duplicate && amount > 0) {
          store.touch(u.key, u.name, Date.now());
          store.bump(u.key, 'earned', amount);
        }
      });
      auto.register('community.add_xp', (c, p, node) => {
        const u = userOf(c, p.user);
        const r = service.addXp(u.key, u.name, Math.trunc(c.num(p.amount, 0)), { idemKey: nodeKey(c, node, 'autoxp'), reason: `Azione ${c.action.name}` });
        if (r.error === 'conflict') ctx.log.warn({ actionId: c.action.id, nodeId: node.id }, 'community.add_xp: chiave già registrata con dati diversi, nessun effetto');
        c.args.set('xp', r.xp);
        c.args.set('level', r.level);
        c.args.set('leveledUp', r.leveledUp);
        c.args.set('xpOk', r.ok);
        c.args.set('xpDuplicate', r.duplicate);
        c.args.set('xpError', r.error ?? '');
      });
      auto.register('community.get_profile', (c, p) => {
        const u = userOf(c, p.user);
        const prefix = c.sub(p.into).trim() || 'profile';
        const pr = service.profile(u.key);
        c.args.set(`${prefix}Points`, pr?.points ?? 0);
        c.args.set(`${prefix}Xp`, pr?.xp ?? 0);
        c.args.set(`${prefix}Level`, pr?.level ?? 1);
        c.args.set(`${prefix}XpToNext`, pr?.xpToNext ?? 0);
        c.args.set(`${prefix}Messages`, pr?.messages ?? 0);
        c.args.set(`${prefix}Badges`, (pr?.badges ?? []).map((b) => `${b.icon} ${b.name}`).join(' '));
        c.args.set(`${prefix}Currency`, service.settings().currencyName);
      });
      auto.register('community.buy', (c, p, node) => {
        const u = userOf(c, p.user);
        // Premi `items` (D-67): solo da un comando di chat con l'identità autentica del mittente, con offerta e conferma
        // esplicita del codice. Ogni altra chiamata (altre azioni, altro utente, prove) li rifiuta senza addebito.
        const sender = chatSender(c);
        if (sender && sender.key === u.key) {
          try {
            const o = service.chatInventoryBuy({ user: u.key, displayName: u.name, item: c.sub(p.item), input: sender.rawInput, roles: u.roles, present: (offer, changed) => offerReply(sender.login, offer, changed, sender.alias) !== null });
            if (o) {
              c.args.set('buyDuplicate', o.kind === 'purchased' && o.result.duplicate);
              c.args.set('buyOk', o.kind === 'purchased');
              if (o.kind === 'purchased') {
                c.args.set('redemptionId', o.result.redemption.id);
                c.args.set('itemName', o.result.redemption.itemName);
                c.args.set('itemCost', o.result.redemption.cost);
              } else if (o.kind === 'offer') {
                c.args.set('buyError', (offerReply(sender.login, o.offer, o.changed, sender.alias) ?? '').slice(`@${sender.login} `.length));
              } else {
                c.args.set('buyError', confirmRejectReply(sender.login, o.reason, sender.alias).slice(`@${sender.login} `.length));
              }
              return;
            }
          } catch (e) {
            if (!(e instanceof CommunityError)) throw e;
            c.args.set('buyOk', false);
            c.args.set('buyDuplicate', false);
            c.args.set('buyError', e.message);
            return;
          }
        }
        try {
          const r = service.buy({ user: u.key, displayName: u.name, item: c.sub(p.item), roles: u.roles, input: String(c.args.get('rawInput') ?? ''), idemKey: nodeKey(c, node, 'buy') });
          c.args.set('buyOk', true);
          c.args.set('buyDuplicate', r.duplicate);
          c.args.set('redemptionId', r.redemption.id);
          c.args.set('itemName', r.redemption.itemName);
          c.args.set('itemCost', r.redemption.cost);
        } catch (e) {
          if (!(e instanceof CommunityError)) throw e;
          c.args.set('buyOk', false);
          c.args.set('buyDuplicate', false);
          c.args.set('buyError', e.message);
        }
      });
      // --- Inventario (Step 4.5.5, D-68, D-73) -----------------------------------------------------
      // Le tre sotto-azioni che modificano passano tutte da `InventoryService` (nessuna scrittura diretta,
      // nessun percorso dello Shop) con una chiave per nodo e occorrenza (`invgive|invuse|invxfer:sa:<runKey>:<azione>:<nodo>:<n>`)
      // sempre attiva: non esiste un parametro per disattivarla. Un nuovo tentativo o la ripresa dopo un riavvio
      // restituiscono l'esito storico (Duplicate = true); gli argomenti di esito si azzerano a ogni invocazione,
      // così un valore positivo di una chiamata precedente non sopravvive a un errore. Errori di dominio →
      // argomenti `...Error` con il codice del servizio; errori d'infrastruttura risalgono al motore.
      const invCtx = (c: RunCtx) => automationContext({ actionId: c.action.id, runId: c.runId, actingUser: c.idem.actor });
      /** Quantità da un parametro: vuoto = predefinita; testo non numerico o frazionario → NaN (il servizio risponde `invalid`). */
      const invNum = (c: RunCtx, v: unknown, def: number) => {
        const t = c.sub(v ?? '').trim();
        return t === '' ? def : /^[+-]?\d+(\.\d+)?$/.test(t) ? Number(t) : Number.NaN;
      };
      const invReason = (c: RunCtx, v: unknown) => {
        const t = c.sub(v ?? '').replace(/[\p{Cc}]/gu, ' ').trim();
        return (t || `Azione ${c.action.name}`).slice(0, 300);
      };
      /**
       * `community_item_used` (D-70): solo dopo un consumo effettivo, costruito dal risultato PERSISTITO (nome di allora,
       * quantità, saldo residuo di allora). Si chiama dopo che `inventory.use()` è tornata: la sua transazione è già
       * conclusa. Un nuovo tentativo ripubblica lo stesso evento (`sourceId = use:<opId>`) e il bus lo deduplica.
       * Un errore di pubblicazione non cambia l'esito del consumo: resta una traccia di audit (nessun outbox).
       */
      /** Provenienza Automation da salvare con un consumo (catena, radice, autorità della run): mai dagli argomenti. */
      const withProv = (c: RunCtx): { prov?: UseProvenance } => {
        const o = auto.activeOrigin();
        return o?.source === 'action' ? { prov: { chain: o.chain, root: o.root, actor: c.idem.actor ?? ACTOR_ADMIN } } : {};
      };
      const publishItemUsed = (r: UseResult): void => {
        try {
          const e = itemUsedEvent(r);
          const o = auto.activeOrigin();
          // Provenienza ORIGINALE salvata con l'operazione (anche in un replay: catena, radice e autorità di chi l'aveva avviata).
          // Un risultato storico senza provenienza, ripubblicato da una run, non acquisisce autorità: «non verificata».
          if (r.prov) auto.publishAs(e, r.prov);
          else if (o?.source === 'action') auto.publishAs(e, { chain: o.chain, root: o.root, actor: ACTOR_UNVERIFIED });
          else ports.publish(e);
        } catch (err) {
          try {
            ports.audit('community.event_publish_failed', `use:${r.opId}`, { type: ITEM_USED_EVENT, error: err instanceof Error ? err.message : 'errore' }, 'system');
          } catch {
            // La traccia è best effort: il consumo è già registrato.
          }
        }
      };
      /**
       * Mittente e testo AUTENTICI di un comando di chat (Step 4.5.7b). Gli argomenti `rawInput`, `sourceEventId`, `platform`,
       * `userLogin` ed `eventType` sono riscrivibili da `core.set_argument`: non si usano. Si parte dall'id dell'evento di avvio
       * fissato dal motore (`c.idem.eventId`, non riscrivibile) e si rilegge l'evento di comando dal bus: tipo `command`,
       * testo originale, piattaforma e id del messaggio di chat. L'identità autorevole (`c.idem.actor`) deve essere uno
       * spettatore `piattaforma:login` e coincidere con l'utente di quell'evento. Altrimenti `null` (run amministrative,
       * non verificate, prove, eventi che non sono comandi).
       */
      const chatSender = (c: RunCtx): { key: string; login: string; eventId: string; rawInput: string; alias: string } | null => {
        const actor = c.idem.actor;
        const startId = c.idem.eventId;
        if (typeof actor !== 'string' || actor === ACTOR_UNVERIFIED || startId === null) return null;
        const ev = ctx.bus.getEvent(startId);
        if (!ev || ev.platform !== 'system' || ev.type !== 'command') return null;
        const sender = normalizeUser(actor);
        if (!sender || !['twitch', 'youtube', 'kick'].includes(sender.platform)) return null;
        const d = ev.data;
        if (d.sourcePlatform !== sender.platform || (ev.user?.login ?? '').toLowerCase() !== sender.login) return null;
        const eventId = d.sourceEventId;
        if (typeof eventId !== 'string' || eventId === '') return null;
        return { key: sender.key, login: sender.login, eventId, rawInput: ev.message ?? '', alias: safeAlias(d.alias) };
      };
      /** Rappresentazione deterministica (documentata) della chiave di `!use`: `invchat:` + SHA-256 esadecimale di piattaforma, id dell'evento di chat, azione, nodo e occorrenza. Mai troncata (72 caratteri). */
      const chatUseKey = (c: RunCtx, node: SubActionNode, eventId: string, platform: string): string => {
        const id = `${c.action.id}:${node.id}`;
        const n = (c.idem.counts.get(id) ?? 0) + 1;
        c.idem.counts.set(id, n);
        return `invchat:${createHash('sha256').update(JSON.stringify([platform, eventId, c.action.id, node.id, n])).digest('hex')}`;
      };
      auto.register('community.chat_inv', (c) => {
        c.args.set('chatReply', '');
        const who = chatSender(c);
        if (!who) return void c.args.set('chatReply', errorReply(String(c.args.get('userLogin') ?? ''), chatUseError('forbidden')));
        const rows: { name: string; usable: number }[] = [];
        let after: string | undefined;
        for (let scanned = 0; scanned < 2000; ) {
          const page = inventory.inventoryOf(who.key, { limit: 50, ...(after ? { after } : {}) });
          if (!page) break;
          for (const it of page.items) {
            scanned++;
            if (it.usable > 0) rows.push({ name: it.name, usable: it.usable });
          }
          if (!page.nextAfter) break;
          after = page.nextAfter;
        }
        c.args.set('chatReply', inventoryReply(who.login, rows));
      });
      auto.register('community.chat_use', (c, _p, node) => {
        c.args.set('chatUseOk', false);
        c.args.set('chatUseDuplicate', false);
        c.args.set('chatReply', '');
        const who = chatSender(c);
        if (!who) return void c.args.set('chatReply', errorReply(String(c.args.get('userLogin') ?? ''), chatUseError('forbidden')));
        const parsed = parseUseInput(who.rawInput);
        if (!parsed.ok) return void c.args.set('chatReply', errorReply(who.login, chatUseError(parsed.error)));
        const platform = who.key.split(':')[0]!;
        const idemKey = chatUseKey(c, node, who.eventId, platform);
        const r = inventory.use(viewerContext(who.key), { idemKey, user: who.key, item: parsed.item, quantity: parsed.quantity, reason: 'Comando !use', ...withProv(c) });
        if (!r.ok) return void c.args.set('chatReply', errorReply(who.login, chatUseError(r.error)));
        c.args.set('chatUseOk', true);
        c.args.set('chatUseDuplicate', r.duplicate);
        c.args.set('chatReply', useReply(who.login, r.result.itemName, r.result.quantity, r.result.remaining));
        publishItemUsed(r.result);
      });
      auto.register('community.give_item', (c, p, node) => {
        c.args.set('itemOk', false);
        c.args.set('itemDuplicate', false);
        c.args.set('itemError', '');
        c.args.set('itemQuantity', 0);
        c.args.set('inventoryItemName', '');
        const key = nodeKey(c, node, 'invgive');
        const u = userOf(c, p.user);
        const ttl = c.sub(p.expiresInSec ?? '').trim();
        const r = inventory.grant(invCtx(c), { idemKey: key, user: u.key, displayName: u.name, item: c.sub(p.item), quantity: invNum(c, p.quantity, 1), ...(ttl !== '' ? { expiresInSec: invNum(c, ttl, Number.NaN) } : {}), reason: invReason(c, p.reason) });
        c.args.set('itemOk', r.ok);
        c.args.set('itemDuplicate', r.ok && r.duplicate);
        c.args.set('itemError', r.ok ? '' : r.error);
        if (r.ok) {
          c.args.set('itemQuantity', r.result.quantity);
          c.args.set('inventoryItemName', r.result.itemName);
        }
      });
      // Riscatto autentico → oggetto del collegamento (Step 4.6.2b). Nessun parametro e nessuna chiave di nodo: identità e idempotenza
      // sono quelle canoniche del riscatto. Come le altre sotto-azioni dell'inventario, un esito negativo si legge dagli argomenti e
      // non fa fallire il nodo; un errore imprevisto sì, e in quel caso nulla è stato scritto. Gli argomenti sono definitivi prima di ogni
      // attesa: ciò che accade su Twitch riguarda solo il wrapper del collegamento (E7, E8) e non li tocca.
      auto.register('community.channel_reward', async (c) => {
        c.args.set('channelRewardStatus', '');
        c.args.set('channelRewardError', '');
        c.args.set('channelRewardItem', '');
        c.args.set('channelRewardQuantity', 0);
        const prov = auto.provenance(c);
        const { outcome: r, firstSend } = channelRewardDelivery.deliver(prov, channelRewardAuthority(c));
        c.args.set('channelRewardStatus', r.status);
        if ('error' in r) c.args.set('channelRewardError', r.error);
        else if ('opId' in r) {
          c.args.set('channelRewardItem', r.itemName);
          c.args.set('channelRewardQuantity', r.quantity);
        }
        // Prima di Twitch: gli overlay mostrano solo l'esito locale.
        ports.notify('redemption');
        await channelRewardRemote(c, prov, r, firstSend);
      });
      auto.register('community.use_item', (c, p, node) => {
        c.args.set('useOk', false);
        c.args.set('useDuplicate', false);
        c.args.set('useError', '');
        c.args.set('itemQuantity', 0);
        const key = nodeKey(c, node, 'invuse');
        const u = userOf(c, p.user);
        const r = inventory.use(invCtx(c), { idemKey: key, user: u.key, item: c.sub(p.item), quantity: invNum(c, p.quantity, 1), reason: invReason(c, ''), ...withProv(c) });
        c.args.set('useOk', r.ok);
        c.args.set('useDuplicate', r.ok && r.duplicate);
        c.args.set('useError', r.ok ? '' : r.error);
        if (r.ok) {
          c.args.set('itemQuantity', r.result.quantity);
          publishItemUsed(r.result);
        }
      });
      auto.register('community.transfer_item', (c, p, node) => {
        c.args.set('itemTransferOk', false);
        c.args.set('itemTransferDuplicate', false);
        c.args.set('itemTransferError', '');
        const key = nodeKey(c, node, 'invxfer');
        const from = userOf(c, p.from);
        const to = userOf(c, p.to);
        const r = inventory.transfer(invCtx(c), { idemKey: key, from: from.key, to: to.key, item: c.sub(p.item), quantity: invNum(c, p.quantity, 1) });
        c.args.set('itemTransferOk', r.ok);
        c.args.set('itemTransferDuplicate', r.ok && r.duplicate);
        c.args.set('itemTransferError', r.ok ? '' : r.error);
      });
      // Lettura: nessuna scrittura, nessuna chiave. `<into>Count` = voci elencate (al massimo `limit`, 1–25), `<into>N` = nome
      // dell'N-esimo oggetto, `<into>NQuantity` = sua quantità disponibile; solo oggetti attivi e non scaduti, in ordine di id.
      auto.register('community.get_inventory', (c, p) => {
        const u = userOf(c, p.user);
        const prefix = c.sub(p.into ?? '').trim() || 'inventory';
        if (!INVENTORY_PREFIX.test(prefix) || INVENTORY_RESERVED.has(prefix) || /^input$/i.test(prefix)) throw new Error(`Prefisso argomenti non valido: «${prefix.slice(0, 40)}»`);
        const limit = Math.min(Math.max(Math.trunc(Number(c.sub(p.limit ?? 10)) || 10), 1), 25);
        // Solo gli argomenti numerati di questo prefisso: nessun altro argomento si tocca.
        const stale = new RegExp(`^${prefix}\\d+(Quantity)?$`);
        for (const k of [...c.args.keys()]) if (stale.test(k)) c.args.delete(k);
        // Lettura non autorizzata: nessuna lettura, risultato vuoto (uguale a un inventario vuoto: non rivela se l'utente esiste).
        if (!mayRead(c, u.key)) {
          c.args.set(`${prefix}Count`, 0);
          c.args.set(`${prefix}Text`, '');
          return;
        }
        const rows: HeldItem[] = [];
        let after: string | undefined;
        for (let scanned = 0; rows.length < limit && scanned < 500; ) {
          const page = inventory.inventoryOf(u.key, { limit: 50, ...(after ? { after } : {}) });
          if (!page) break;
          for (const it of page.items) {
            scanned++;
            if (it.usable > 0 && rows.length < limit) rows.push(it);
          }
          if (!page.nextAfter) break;
          after = page.nextAfter;
        }
        rows.forEach((it, i) => {
          c.args.set(`${prefix}${i + 1}`, it.name);
          c.args.set(`${prefix}${i + 1}Quantity`, it.usable);
        });
        c.args.set(`${prefix}Count`, rows.length);
        c.args.set(`${prefix}Text`, rows.map((it) => `${it.name} ×${it.usable}`).join(' · '));
      });
      auto.register('community.has_item', (c, p) => {
        c.args.set('hasItem', false);
        c.args.set('itemQuantity', 0);
        const u = userOf(c, p.user);
        if (!mayRead(c, u.key)) return;
        const h = inventory.hasItem(u.key, c.sub(p.item), invNum(c, p.quantity, 1));
        c.args.set('hasItem', h.has);
        c.args.set('itemQuantity', h.quantity);
      });
      auto.register('community.giveaway_enter', (c, p) => {
        const u = userOf(c, p.user);
        const r = service.enterGiveaway({ user: u.key, displayName: u.name, roles: u.roles });
        c.args.set('giveawayOk', r.ok);
        c.args.set('giveawayError', r.reason ?? '');
      });
      auto.register('community.poll_vote', (c, p) => {
        const u = userOf(c, p.user);
        const r = service.vote({ user: u.key, displayName: u.name, option: Number(c.sub(p.option)) });
        c.args.set('voteOk', r.ok);
        c.args.set('voteError', r.reason ?? '');
      });
      auto.register('community.game', (c, p, node) => {
        const u = userOf(c, p.user);
        const game = p.game === 'roulette' ? 'roulette' : 'dice';
        // Il servizio antepone `game:` e aggiunge `:bet` / `:win`: righe `game:sa:<runKey>:<azione>:<nodo>:<n>:bet|win`.
        const r = service.play({ user: u.key, displayName: u.name, game, bet: Number(c.sub(p.bet)), choice: c.sub(p.choice), idemKey: subActionKey(c, node) });
        c.args.set('gameOk', r.ok);
        c.args.set('gameDuplicate', r.duplicate === true);
        c.args.set('gameError', r.reason ?? '');
        c.args.set('gameOutcome', r.outcome);
        c.args.set('gameWin', r.win);
        c.args.set('gamePayout', r.payout);
        c.args.set('points', r.balance);
      });
      auto.register('community.leaderboard', (c, p) => {
        const prefix = c.sub(p.into).trim() || 'top';
        const limit = Math.min(Math.max(Number(p.limit ?? 5), 1), 25);
        const list = p.by === 'xp' ? store.topXp(limit).map((r) => ({ name: r.display_name, value: r.xp })) : deps.automation.store.leaderboard(limit).map((r) => ({ name: r.displayName, value: r.points }));
        list.forEach((e, i) => {
          c.args.set(`${prefix}${i + 1}`, e.name);
          c.args.set(`${prefix}${i + 1}Value`, e.value);
        });
        c.args.set(`${prefix}Text`, list.map((e, i) => `${i + 1}. ${e.name} (${e.value})`).join(' · '));
      });

      // --- API ---------------------------------------------------------------------------
      const Id = Type.Object({ id: Type.String({ pattern: '^[0-9A-Za-z_-]{1,40}$' }) });
      const UserP = Type.Object({ user: Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z0-9_-]+:[A-Za-z0-9_.@-]+$' }) });

      app.get('/api/v1/community', { preHandler: guards.auth }, async () => ({ settings: service.settings(), badges: store.badges(), quests: store.quests(), items: store.items(), profiles: store.countProfiles() }));
      app.put('/api/v1/community/settings', { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req) => {
        const s = cleanSettings(req.body, service.settings());
        store.saveSettings(s);
        audit(req, 'community.settings_changed', null, { games: s.games.enabled, earning: s.earning.enabled, multipliers: s.multipliers.enabled, presence: s.presence.enabled });
        ports.notify('settings');
        return s;
      });

      const crud = <T extends { id: string; name: string }>(path: string, list: () => T[], clean: (b: unknown, id: string) => T, save: (x: T) => void, del: (id: string) => boolean, max: number, label: string) => {
        app.put(`/api/v1/community/${path}/:id`, { preHandler: guards.mutate, schema: { params: Id, body: Type.Unknown() } }, async (req) => {
          const { id } = req.params as { id: string };
          const exists = list().some((x) => x.id === id);
          if (!exists && list().length >= max) throw new HttpError(400, 'invalid_input', `Massimo ${max} ${label}`);
          const x = clean(req.body, id === 'new' ? ulid() : id);
          save(x);
          audit(req, `community.${path}_saved`, x.id, { name: x.name });
          return x;
        });
        app.delete(`/api/v1/community/${path}/:id`, { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
          const { id } = req.params as { id: string };
          const ok = del(id);
          if (ok) audit(req, `community.${path}_deleted`, id);
          return { ok };
        });
      };
      crud('badges', () => store.badges(), cleanBadge, (b) => store.saveBadge(b), (id) => store.deleteBadge(id), COMMUNITY_LIMITS.maxBadges, 'badge');
      crud('quests', () => store.quests(), cleanQuest, (q) => store.saveQuest(q), (id) => store.deleteQuest(id), COMMUNITY_LIMITS.maxQuests, 'quest');
      crud('items', () => store.items(), cleanItem, (i) => {
        try {
          service.saveShopItem(i);
        } catch (e) {
          if (e instanceof CommunityError) throw new HttpError(e.status, e.code, e.message);
          throw e;
        }
      }, (id) => store.deleteItem(id), COMMUNITY_LIMITS.maxItems, 'premi');

      registerChannelRewardRoutes({ app, guards, service: channelRewards, audit });
      registerRecoveryRoutes({ app, guards, recovery: channelRewardRecovery, changed: () => ports.notify('redemption') });

      // --- Inventario (Step 4.5.6, D-66, D-69, D-73) -------------------------------------------------
      // Il permesso di ogni rotta lo decide core/permissions.ts (prefisso + metodo): lettura = community:read,
      // catalogo = community:write, rettifiche (`…/inventory/adjust`) = community:adjust. Non c'è rotta di trasferimento
      // né di acquisto (D-68, D-67), né scope dell'API esterna (L-6).

      /** Contesto amministrativo di UNA richiesta: l'operatore è l'account della sessione, mai un dato del corpo. */
      const adminCtx = (req: FastifyRequest) => {
        const permissions = [...roleCapabilities(req.session!.user.role)];
        if (!permissions.includes('community:adjust')) throw new HttpError(403, 'forbidden', 'Il tuo ruolo non ha il permesso community:adjust');
        return adminContext({ actor: who(req), permissions });
      };
      /** Errori di dominio e dello store → risposte HTTP (nessun dettaglio interno). */
      const inventoryCall = <T>(fn: () => T): T => {
        try {
          return fn();
        } catch (e) {
          if (e instanceof InventoryStoreError) throw storeHttpError(e);
          throw e;
        }
      };

      app.get('/api/v1/community/inventory-items', { preHandler: guards.auth, schema: { querystring: Type.Object({ includeArchived: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (req) => {
        const q = req.query as { includeArchived?: boolean };
        return { items: inventory.store.items({ includeArchived: q.includeArchived === true }), total: inventory.store.countItems(), max: INVENTORY_LIMITS.maxItems };
      });
      // `new` crea (l'id lo genera il server); un id esistente modifica. Un id sconosciuto non crea nulla: il client non sceglie gli id.
      app.put('/api/v1/community/inventory-items/:id', { preHandler: guards.mutate, schema: { params: Id, body: Type.Unknown() } }, async (req) => {
        const { id } = req.params as { id: string };
        const def = cleanItemBody(req.body);
        const item = inventoryCall(() => (id === 'new' ? inventory.store.createItem(def) : inventory.store.updateItem(id, def)));
        audit(req, 'community.inventory_item_saved', item.id, { name: item.name, created: id === 'new', enabled: item.enabled });
        return item;
      });
      // Archivia, non elimina: saldi, lotti, operazioni e movimenti restano; il nome e il posto nel catalogo restano occupati.
      app.delete('/api/v1/community/inventory-items/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
        const { id } = req.params as { id: string };
        const r = inventoryCall(() => inventory.archiveItem(adminCtx(req), id));
        if (!r.ok) throw inventoryHttpError(r.error);
        return { itemId: r.result.itemId, archivedAt: r.result.archivedAt, alreadyArchived: r.duplicate };
      });
      app.get(
        '/api/v1/community/profiles/:user/inventory',
        { preHandler: guards.auth, schema: { params: UserP, querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), after: Type.Optional(Type.String({ pattern: '^[0-9A-Za-z_-]{1,40}$' })) }, { additionalProperties: false }) } },
        async (req) => {
          const u = normalizeUser((req.params as { user: string }).user);
          if (!u) throw new HttpError(400, 'invalid_input', 'Utente non valido');
          const profile = store.profile(u.key);
          if (!profile) throw new HttpError(404, 'not_found', 'Utente non trovato');
          const q = req.query as { limit?: number; after?: string };
          const page = inventoryCall(() => inventory.inventoryOf(u.key, { limit: q.limit ?? 50, ...(q.after ? { after: q.after } : {}) }));
          return { user: u.key, displayName: profile.display_name, items: page?.items ?? [], nextAfter: page?.nextAfter ?? null };
        },
      );
      // Lotti attuali di un oggetto, dai saldi (mai dalla cronologia): sola lettura, a pagine (Step 4.5.8a).
      app.get(
        '/api/v1/community/profiles/:user/inventory/:itemId/lots',
        {
          preHandler: guards.auth,
          schema: {
            params: Type.Object({ user: UserP.properties.user, itemId: Id.properties.id }),
            querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), after: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIME_MS })) }, { additionalProperties: false }),
          },
        },
        async (req): Promise<InventoryLotsResponse> => {
          const p = req.params as { user: string; itemId: string };
          const u = normalizeUser(p.user);
          if (!u) throw new HttpError(400, 'invalid_input', 'Utente non valido');
          if (!store.profile(u.key)) throw new HttpError(404, 'not_found', 'Utente non trovato');
          const page = inventoryCall(() => inventory.lotsOf(u.key, p.itemId, req.query as { limit?: number; after?: number }));
          if (!page) throw new HttpError(404, 'not_found', 'Oggetto non trovato');
          return { ...page, lots: page.lots.map((l) => ({ quantity: l.quantity, expiresAt: l.expiresAt, permanent: l.expiresAt === 0 })) };
        },
      );
      // Rettifiche amministrative. L'operatore, il permesso e la chiave `invadm:<requestId>` si ricavano qui, non dal corpo.
      app.post('/api/v1/community/profiles/:user/inventory/adjust', { preHandler: guards.mutate, schema: { params: UserP, body: Type.Unknown() } }, async (req): Promise<InventoryAdjustResponse> => {
        const { user } = req.params as { user: string };
        const c = adminCtx(req);
        const b = cleanAdjustBody(req.body);
        const idemKey = `invadm:${b.requestId}`;
        const r = inventoryCall(() => {
          if (b.op === 'grant') return inventory.grant(c, { idemKey, user, item: b.item, quantity: b.quantity, reason: b.reason, ...(b.expiresAt !== undefined ? { expiresAt: b.expiresAt } : {}), ...(b.ref !== undefined ? { ref: b.ref } : {}) });
          if (b.op === 'consume') return inventory.use(c, { idemKey, user, item: b.item, quantity: b.quantity, reason: b.reason });
          return inventory.revoke(c, { idemKey, user, item: b.item, quantity: b.quantity, reason: b.reason, ...(b.ref !== undefined ? { ref: b.ref } : {}) });
        });
        if (!r.ok) {
          const it = r.error === 'disabled' ? inventory.store.findItem(b.item.trim()) : null;
          throw inventoryHttpError(r.error, it ? { archived: it.archivedAt !== null } : null);
        }
        const x: GrantResult | UseResult | RevokeResult = r.result;
        const result: InventoryAdjustResult = {
          opId: x.opId,
          op: b.op,
          user: x.user,
          itemId: x.itemId,
          itemName: x.itemName,
          quantity: x.quantity,
          lots: x.lots.map((l) => ({ expiresAt: l.expiresAt, quantity: l.quantity })),
          balance: x.kind === 'grant' ? x.balance : x.remaining,
          ...(x.kind === 'grant' ? { expiresAt: x.expiresAt } : {}),
          createdAt: x.createdAt,
        };
        if (!r.duplicate) ports.notify('profile', user);
        // Consumo per conto dell'utente (D-69/D-70): l'evento esce solo dopo il commit; un nuovo tentativo ripubblica lo stesso evento (dedup del bus).
        if (x.kind === 'use') publishItemUsed(x);
        return { ok: true, duplicate: r.duplicate, result };
      });
      // Cronologia dei movimenti, dal più recente, a cursore `seq` (stabile: le nuove righe non spostano le pagine).
      // Il filtro per tipo non è dello store: si applica pagina per pagina, con un tetto di righe esaminate per richiesta.
      app.get(
        '/api/v1/community/inventory/moves',
        {
          preHandler: guards.auth,
          schema: {
            querystring: Type.Object(
              {
                user: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
                itemId: Type.Optional(Type.String({ pattern: '^[0-9A-Za-z_-]{1,40}$' })),
                kind: Type.Optional(Type.Union(OP_KINDS.map((k) => Type.Literal(k)))),
                before: Type.Optional(Type.Integer({ minimum: 1 })),
                limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (req) => {
          const q = req.query as { user?: string; itemId?: string; kind?: string; before?: number; limit?: number };
          const limit = q.limit ?? 50;
          const base = { ...(q.user !== undefined ? { user: q.user } : {}), ...(q.itemId !== undefined ? { itemId: q.itemId } : {}) };
          return inventoryCall(() => {
            if (!q.kind) return inventory.history({ ...base, limit, ...(q.before !== undefined ? { before: q.before } : {}) });
            const entries: InventoryHistoryEntry[] = [];
            let cursor = q.before;
            let scanned = 0;
            for (;;) {
              const page = inventory.history({ ...base, limit: 200, ...(cursor !== undefined ? { before: cursor } : {}) });
              scanned += page.entries.length;
              for (let i = 0; i < page.entries.length; i++) {
                const e = page.entries[i]!;
                if (e.kind !== q.kind) continue;
                entries.push(e);
                // Pagina piena: il cursore è l'ultima riga restituita; non c'è altro solo se questa era l'ultima riga in assoluto.
                if (entries.length === limit) return { entries, nextBefore: i < page.entries.length - 1 || page.nextBefore !== null ? e.seq : null };
              }
              if (page.nextBefore === null) return { entries, nextBefore: null };
              // Tetto di righe esaminate: si restituisce quanto trovato e il cursore per proseguire.
              if (scanned >= MOVES_SCAN_CAP) return { entries, nextBefore: page.nextBefore };
              cursor = page.nextBefore;
            }
          });
        },
      );

      app.get(
        '/api/v1/community/profiles',
        { preHandler: guards.auth, schema: { querystring: Type.Object({ search: Type.Optional(Type.String({ maxLength: 60 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), offset: Type.Optional(Type.Integer({ minimum: 0 })) }) } },
        async (req) => store.profiles(req.query as { search?: string }).map((p) => service.profile(p.user)),
      );
      app.get('/api/v1/community/profiles/:user', { preHandler: guards.auth, schema: { params: UserP } }, async (req) => {
        const { user } = req.params as { user: string };
        const profile = service.profile(user);
        if (!profile) throw new HttpError(404, 'not_found', 'Utente non trovato');
        return { profile, ledger: ports.ledger.list({ user, limit: 50 }), quests: store.userQuests(user), redemptions: store.redemptions({ user, limit: 20 }) };
      });
      app.post(
        '/api/v1/community/profiles/:user/adjust',
        { preHandler: guards.mutate, schema: { params: UserP, body: Type.Object({ currency: Type.Union([Type.Literal('points'), Type.Literal('xp')]), delta: Type.Integer({ minimum: -MAXP, maximum: MAXP }), reason: Type.String({ minLength: 3, maxLength: 300 }) }, { additionalProperties: false }) } },
        async (req) => {
          const { user } = req.params as { user: string };
          const b = req.body as { currency: 'points' | 'xp'; delta: number; reason: string };
          const name = store.profile(user)?.display_name ?? user.split(':').pop()!;
          const r = b.currency === 'xp' ? (() => {
            const x = service.addXp(user, name, b.delta, { reason: b.reason, actor: who(req) });
            return { ok: true, balance: x.xp };
          })() : ports.ledger.post({ user, displayName: name, delta: b.delta, kind: 'admin', actor: who(req), reason: b.reason });
          audit(req, 'community.adjusted', user, { currency: b.currency, delta: b.delta, reason: b.reason, balance: r.balance });
          ports.notify('profile', user);
          return r;
        },
      );
      app.delete('/api/v1/community/profiles/:user/badges/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ user: UserP.properties.user, id: Id.properties.id }) } }, async (req) => {
        const { user, id } = req.params as { user: string; id: string };
        const ok = store.revokeBadge(user, id);
        if (ok) audit(req, 'community.badge_revoked', user, { badge: id });
        return { ok };
      });
      app.get(
        '/api/v1/community/ledger',
        { preHandler: guards.auth, schema: { querystring: LEDGER_QUERY_SCHEMA } },
        async (req) => ledgerHistory(ports.ledger, req.query as LedgerQuery),
      );
      app.post('/api/v1/community/ledger/:id/reverse', { preHandler: guards.mutate, schema: { params: Id, body: Type.Object({ reason: Type.String({ minLength: 3, maxLength: 300 }), allowNegative: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (req) => {
        const { id } = req.params as { id: string };
        const b = req.body as { reason: string; allowNegative?: boolean };
        const r = ports.ledger.reverse(id, { actor: who(req), reason: b.reason, allowNegative: b.allowNegative });
        if (!r.ok) {
          if (r.reason === 'not_found') throw new HttpError(404, 'not_found', 'Movimento non trovato');
          throw new HttpError(409, r.reason, r.reason === 'already_reversed' ? 'Movimento già stornato' : r.reason === 'insufficient' ? 'Saldo insufficiente per lo storno (punti già spesi)' : 'Movimento non stornabile');
        }
        audit(req, 'points.reversed', id, { reason: b.reason, entry: r.entry?.id ?? null });
        return r;
      });
      app.get(
        '/api/v1/community/leaderboard',
        { preHandler: guards.auth, schema: { querystring: Type.Object({ by: Type.Optional(Type.Union(['points', 'xp', 'messages', 'earned'].map((x) => Type.Literal(x)))), period: Type.Optional(Type.Union(['day', 'week', 'all'].map((x) => Type.Literal(x)))), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }) } },
        async (req) => {
          const q = req.query as { by?: string; period?: string; limit?: number };
          const limit = q.limit ?? 20;
          if (q.by === 'xp') return store.topXp(limit).map((r) => ({ user: r.user, displayName: r.display_name, value: r.xp, level: r.level }));
          if (q.by === 'messages') return store.topMessages(limit).map((r) => ({ user: r.user, displayName: r.display_name, value: r.messages }));
          if (q.by === 'earned') {
            const since = q.period === 'day' ? dayStart(Date.now()) : q.period === 'week' ? weekStart(Date.now()) : 0;
            return store.topEarnedSince(since, limit).map((r) => ({ user: r.user, displayName: store.profile(r.user)?.display_name ?? r.user, value: r.total }));
          }
          return deps.automation.store.leaderboard(limit).map((r) => ({ user: r.user, displayName: r.displayName, value: r.points }));
        },
      );
      app.get('/api/v1/community/stats', { preHandler: guards.auth, schema: { querystring: Type.Object({ hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 * 365 })) }) } }, async (req) => {
        const hours = (req.query as { hours?: number }).hours ?? 24;
        return { byKind: ports.ledger.stats(Date.now() - hours * 3600_000), profiles: store.countProfiles(), pending: store.redemptions({ status: 'pending', limit: 500 }).length, verify: ports.ledger.verify() };
      });

      // Riscatti
      app.get('/api/v1/community/redemptions', { preHandler: guards.auth, schema: { querystring: Type.Object({ status: Type.Optional(Type.Union(['pending', 'fulfilled', 'refunded'].map((x) => Type.Literal(x)))), user: Type.Optional(Type.String({ maxLength: 120 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }) } }, async (req) =>
        store.redemptions(req.query as { status?: 'pending' }),
      );
      app.post('/api/v1/community/redemptions/:id/:op', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Id.properties.id, op: Type.Union([Type.Literal('fulfil'), Type.Literal('refund')]) }), body: Type.Optional(Type.Object({ note: Type.Optional(Type.String({ maxLength: 300 })) }, { additionalProperties: false })) } }, async (req) => {
        const { id, op } = req.params as { id: string; op: 'fulfil' | 'refund' };
        const note = (req.body as { note?: string } | undefined)?.note ?? '';
        return wrap(() => (op === 'fulfil' ? service.fulfil(id, who(req), note) : service.refund(id, who(req), note)));
      });

      // Giveaway
      app.get('/api/v1/community/giveaways', { preHandler: guards.auth }, async () => store.giveaways().map((g) => service.giveawayDto(g)));
      app.post(
        '/api/v1/community/giveaways',
        { preHandler: guards.mutate, schema: { body: Type.Object({ title: Type.String({ minLength: 1, maxLength: 100 }), keyword: Type.Optional(Type.String({ maxLength: 30 })), cost: Type.Optional(Type.Integer({ minimum: 0, maximum: MAXP })), roles: Type.Optional(Type.Array(Type.String({ maxLength: 20 }), { maxItems: 4 })), minLevel: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })), subscriberTickets: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })), winners: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })), durationSec: Type.Optional(Type.Integer({ minimum: 10, maximum: 7 * 86400 })) }, { additionalProperties: false }) } },
        async (req) => {
          const b = req.body as { title: string; keyword?: string; cost?: number; roles?: string[]; minLevel?: number; subscriberTickets?: number; winners?: number; durationSec?: number };
          const g = await wrap(() => service.createGiveaway({ title: b.title.trim(), keyword: (b.keyword ?? '!join').trim(), cost: b.cost ?? 0, roles: roleList(b.roles), minLevel: b.minLevel ?? 1, subscriberTickets: b.subscriberTickets ?? 1, winners: b.winners ?? 1, closesAt: b.durationSec ? Date.now() + b.durationSec * 1000 : null }, who(req)));
          scheduleClose('giveaway', g.id, g.closesAt);
          return service.giveawayDto(g);
        },
      );
      app.post(
        '/api/v1/community/giveaways/:id/:op',
        { preHandler: guards.mutate, schema: { params: Type.Object({ id: Id.properties.id, op: Type.Union(['close', 'draw', 'cancel', 'reroll', 'enter'].map((x) => Type.Literal(x))) }), body: Type.Optional(Type.Object({ count: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })), user: Type.Optional(Type.String({ maxLength: 120 })), roles: Type.Optional(Type.Array(Type.String({ maxLength: 20 }), { maxItems: 5 })) }, { additionalProperties: false })) } },
        async (req) => {
          const { id, op } = req.params as { id: string; op: string };
          const b = (req.body ?? {}) as { count?: number; user?: string; roles?: string[] };
          return wrap(() => {
            if (op === 'close') return service.giveawayDto(service.closeGiveaway(id, who(req)));
            if (op === 'cancel') return service.giveawayDto(service.cancelGiveaway(id, who(req)));
            if (op === 'draw') return service.drawGiveaway(id, who(req), b.count);
            if (!b.user) throw new HttpError(400, 'invalid_input', 'Utente mancante');
            const user = b.user.includes(':') ? b.user.toLowerCase() : `twitch:${b.user.toLowerCase()}`;
            if (op === 'reroll') return service.rerollGiveaway(id, user, who(req));
            // Iscrizione manuale (da moderatore): stesse regole della chat.
            const r = service.enterGiveaway({ user, displayName: user.split(':').pop()!, roles: b.roles ?? [], giveawayId: id });
            if (!r.ok) throw new HttpError(409, 'conflict', r.reason ?? 'Iscrizione non riuscita');
            return service.giveawayDto(store.giveaway(id)!);
          });
        },
      );

      // Comandi di chat predefiniti: normali comandi M2, creati disattivati.
      app.post('/api/v1/community/commands/install', { preHandler: guards.mutate }, async (req) => {
        const prof = node('community.get_profile', { user: '%userLogin%', into: 'profile' });
        const r = installCommands(deps.automation.store, 'Community', [
          { name: 'points', alias: '!points', description: 'Saldo, livello e XP', nodes: [prof, reply('@%user% %profilePoints% %profileCurrency% · livello %profileLevel% (%profileXp% XP)')] },
          { name: 'level', alias: '!level', description: 'Livello e XP mancanti', nodes: [prof, reply('@%user% livello %profileLevel%: mancano %profileXpToNext% XP al prossimo %profileBadges%')] },
          { name: 'top', alias: '!top', description: 'Classifica dei punti', globalCooldownSec: 30, nodes: [node('community.leaderboard', { by: 'points', limit: 5, into: 'top' }), reply('🏆 %topText%')] },
          { name: 'buy', alias: '!buy', description: 'Riscatta un premio: !buy <nome>', nodes: [node('community.buy', { user: '%userLogin%', item: '%rawInput%' }), ifFlag('buyOk', [reply('@%user% ha riscattato «%itemName%» (%itemCost%)')], [reply('@%user% %buyError%')])] },
          { name: 'inv', alias: '!inv', description: 'Il tuo inventario', nodes: [node('community.chat_inv', {}), reply('%chatReply%')] },
          { name: 'use', alias: '!use', description: 'Usa un oggetto: !use <nome> [quantità]', userCooldownSec: 5, nodes: [node('community.chat_use', {}), reply('%chatReply%')] },
          { name: 'join', alias: '!join', description: 'Partecipa al giveaway aperto', userCooldownSec: 5, nodes: [node('community.giveaway_enter', { user: '%userLogin%' }), ifFlag('giveawayOk', [], [reply('@%user% %giveawayError%')])] },
          { name: 'vote', alias: '!vote', description: 'Vota nel sondaggio aperto: !vote <numero>', userCooldownSec: 2, nodes: [node('community.poll_vote', { user: '%userLogin%', option: '%input0%' }), ifFlag('voteOk', [], [reply('@%user% %voteError%')])] },
          { name: 'dice', alias: '!dice', description: 'Dadi con punti virtuali: !dice <puntata> <1-6>', nodes: [node('community.game', { user: '%userLogin%', game: 'dice', bet: '%input0%', choice: '%input1%' }), ifFlag('gameOk', [ifFlag('gameWin', [reply('🎲 @%user% esce %gameOutcome%: vinci %gamePayout% (saldo %points%)')], [reply('🎲 @%user% esce %gameOutcome%: niente da fare (saldo %points%)')])], [reply('@%user% %gameError%')])] },
          { name: 'roulette', alias: '!roulette', description: 'Roulette con punti virtuali: !roulette <puntata> <rosso|nero|pari|dispari|0-36>', nodes: [node('community.game', { user: '%userLogin%', game: 'roulette', bet: '%input0%', choice: '%input1%' }), ifFlag('gameOk', [ifFlag('gameWin', [reply('🎡 @%user% esce %gameOutcome%: vinci %gamePayout% (saldo %points%)')], [reply('🎡 @%user% esce %gameOutcome%: perso (saldo %points%)')])], [reply('@%user% %gameError%')])] },
        ]);
        audit(req, 'community.commands_installed', null, r);
        return r;
      });

      // Sondaggi
      app.get('/api/v1/community/polls', { preHandler: guards.auth }, async () => store.polls().map((p) => service.pollDto(p)));
      app.post(
        '/api/v1/community/polls',
        { preHandler: guards.mutate, schema: { body: Type.Object({ question: Type.String({ minLength: 1, maxLength: 200 }), options: Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { minItems: 2, maxItems: COMMUNITY_LIMITS.maxOptions }), durationSec: Type.Optional(Type.Integer({ minimum: 10, maximum: 86400 })) }, { additionalProperties: false }) } },
        async (req) => {
          const b = req.body as { question: string; options: string[]; durationSec?: number };
          const p = await wrap(() => service.createPoll(b.question, b.options, b.durationSec ?? null, who(req)));
          scheduleClose('poll', p.id, p.closesAt);
          return service.pollDto(p);
        },
      );
      app.post('/api/v1/community/polls/:id/close', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => wrap(() => service.closePoll((req.params as { id: string }).id, who(req))));
    },
    start() {
      deps.overlays.setCommunityHook((users) => communityOverlayState(ctx.db, { currency: service.settings().currencyName, users, profile: (user) => service.profile(user) }));
      // Dopo un riavvio: i sondaggi e giveaway a tempo ancora aperti riprendono il loro timer.
      for (const p of store.openPolls()) scheduleClose('poll', p.id, p.closesAt);
      for (const g of store.openGiveaways()) scheduleClose('giveaway', g.id, g.closesAt);
      // Pulizia iniziale delle scadenze: a blocchi, cedendo il controllo; l'esito è nel rapporto, mai un'eccezione.
      void inventorySweeper.start();
    },
    async stop() {
      // Prima di ogni attesa: da qui nessun nuovo invio a Twitch. Una risposta in arrivo si registra finché il database è aperto.
      stopped = true;
      deps.overlays.setCommunityHook(null);
      await inventorySweeper.stop();
      ctx.scheduler.cancelOwner(OWNER);
      if (ports.ledger.xp) ports.ledger.xp = null;
    },
  };
}
