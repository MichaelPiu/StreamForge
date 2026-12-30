/**
 * Configurazione dei collegamenti dei Channel Points (Step 4.6.1 e 4.6.2d, D-80…D-88): crea, modifica, attiva,
 * disattiva, ripara, archivia e descrive. Qui non si consegna, non si avvia l'azione scelta e non si aggiorna Twitch.
 *
 * Un collegamento nasce spento, con un wrapper provvisorio che fallisce soltanto. Lo accende solo `activate`, che rifà ogni verifica e
 * mette al suo posto quello operativo. Un wrapper che non si riconosce non si sovrascrive mai: serve `repair`, che non attiva.
 */
import { createHash } from 'node:crypto';
import {
  CHANNEL_REWARD_LIMITS,
  DEFAULT_QUEUE_ID,
  type ActionDef,
  type ChannelRewardActivateBody,
  type ChannelRewardArchiveResponse,
  type ChannelRewardConflicts,
  type ChannelRewardCreateBody,
  type ChannelRewardIssue,
  type ChannelRewardKind,
  type ChannelRewardLink,
  type ChannelRewardPatchBody,
  type ChannelRewardRepairBody,
  type ChannelRewardState,
  type SubActionNode,
  type TriggerDef,
} from '@streamforge/shared';
import { ulid } from '../../core/ids.ts';
import { isHeld } from '../../core/restore-holds.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import type { AutomationStore } from '../automation/store.ts';
import { automationSnapshot, scanConflicts, type AutomationSnapshot } from './channel-rewards-conflicts.ts';
import type { ChannelRewardsStore, LinkConfig } from './channel-rewards-store.ts';
import type { InventoryService } from './inventory-service.ts';
import { CommunityError } from './service.ts';

/** Ricompensa letta da Twitch. `manageable` è vero solo se Twitch lo conferma: il falso non è una prova. */
export interface TwitchReward {
  id: string;
  title: string;
  manageable: boolean;
}

export interface ChannelRewardPorts {
  now(): number;
  /** Id dell'account Twitch collegato, o null. */
  broadcasterId(): string | null;
  /** Ricompense dell'account collegato; rifiuta se Twitch non è raggiungibile o collegato. */
  rewards(): Promise<TwitchReward[]>;
  /** Avviso senza dettagli esterni: la causa resta nei log. */
  warn(e: unknown): void;
  /** Sospensione da mostrare nello stato. L'attivazione non si fida di questa: la legge sempre da sé. */
  held?(linkId: string): boolean;
}

const fail = (status: number, code: string, message: string) => new CommunityError(status, code, message);

export const WRAPPER_GROUP = 'Community · Channel Points';

/**
 * Azione e trigger generati per un collegamento, entrambi disattivati. L'unico nodo fallisce con un
 * messaggio chiaro: anche se qualcuno accendesse il wrapper a mano, l'esecuzione non consegna, non avvia
 * l'azione scelta e non risulta riuscita. L'attivazione lo sostituisce con `buildOperationalWrapper`.
 */
export function buildWrapper(l: Pick<ChannelRewardLink, 'actionId' | 'rewardId' | 'rewardTitle'>): { action: ActionDef; trigger: Omit<TriggerDef, 'id'> } {
  return {
    action: {
      id: l.actionId,
      name: `Channel Points · ${Array.from(l.rewardTitle).slice(0, 60).join('')}`,
      group: WRAPPER_GROUP,
      queueId: DEFAULT_QUEUE_ID,
      enabled: false,
      random: false,
      concurrent: false,
      alwaysRun: false,
      maxAttempts: 1,
      retryDelayMs: 2000,
      onError: 'stop',
      timeoutMs: 60_000,
      subActions: [{ id: 'channel-reward', type: 'core.fail', enabled: true, params: { message: 'Collegamento Channel Points non attivo: la consegna non è ancora disponibile, attiva prima il collegamento' } }],
    },
    trigger: { actionId: l.actionId, type: 'event.channel_points', enabled: false, criteria: { platform: 'twitch', rewardId: l.rewardId } },
  };
}

const DELIVER: SubActionNode = { id: 'channel-reward', type: 'community.channel_reward', enabled: true, params: {} };
/** Cinque tentativi in tutto, con attese di 5, 10, 20 e 40 secondi. */
export const WRAPPER_ATTEMPTS = 5;

/**
 * Wrapper operativo: il riscatto si elabora una volta e solo un impedimento temporaneo fa fallire l'esecuzione, che così usa i tentativi
 * ordinari delle automazioni. Dopo la consegna non c'è nient'altro: un duplicato, un rifiuto o una sospensione finiscono qui, senza effetti.
 */
export function buildOperationalWrapper(l: Parameters<typeof buildWrapper>[0]): ReturnType<typeof buildWrapper> {
  const { action, trigger } = buildWrapper(l);
  const failed: SubActionNode = { id: 'channel-reward-failed', type: 'core.fail', enabled: true, params: { message: 'Riscatto Channel Points da elaborare di nuovo: %channelRewardError%' } };
  const retry: SubActionNode = { id: 'channel-reward-retry', type: 'logic.if', enabled: true, params: { left: '%channelRewardStatus%', op: 'eq', right: 'temporary', ignoreCase: false }, children: [failed] };
  return { action: { ...action, maxAttempts: WRAPPER_ATTEMPTS, retryDelayMs: 5000, subActions: [structuredClone(DELIVER), retry] }, trigger };
}

const sorted = (o: Record<string, unknown>) => Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1));
const nodeForm = (n: SubActionNode): unknown => [n.type, n.enabled, sorted(n.params), (n.children ?? []).map(nodeForm), (n.elseChildren ?? []).map(nodeForm)];
/** Ciò che determina che cosa fa un wrapper. Nome, gruppo, coda, priorità, cooldown, disposizione, durata e attesa tra i tentativi si possono cambiare. */
const actionForm = (a: ActionDef) => JSON.stringify([a.id, a.enabled, a.kind === 'macro', a.random, a.concurrent, a.alwaysRun, a.maxAttempts, a.onError, a.subActions.map(nodeForm)]);
const triggerForm = (l: Omit<TriggerDef, 'id'>[]) => JSON.stringify(l.map((t) => [t.actionId, t.type, t.enabled, sorted(t.criteria)]));

/**
 * Il wrapper acceso e legittimo di un collegamento (E7), se `a` lo è; conta che cosa fa, non come si chiama. `operational` è quello generato
 * dall'attivazione; `single` la sola consegna senza nuovi tentativi, che non può quindi aspettare né farsi riservare un riscatto.
 */
export function wrapperKind(l: ChannelRewardLink, a: ActionDef, triggers?: TriggerDef[]): 'operational' | 'single' | null {
  const w = buildOperationalWrapper(l);
  if (triggers && triggerForm(triggers) !== triggerForm([{ ...w.trigger, enabled: true }])) return null;
  const form = actionForm(a);
  if (form === actionForm({ ...w.action, enabled: true })) return 'operational';
  return form === actionForm({ ...w.action, enabled: true, maxAttempts: 1, subActions: [DELIVER] }) ? 'single' : null;
}

const pickBehaviour = ({ id, enabled, random, concurrent, alwaysRun, maxAttempts, retryDelayMs, onError, subActions }: ActionDef) => ({ id, enabled, random, concurrent, alwaysRun, maxAttempts, retryDelayMs, onError, subActions });

/** Impronta dei conflitti e dei dubbi segnalati: cambia se ne compare o ne scompare uno. */
function conflictsKey(c: ChannelRewardConflicts): string | null {
  const l = c.findings.filter((f) => f.severity !== 'info').map((f) => `${f.code}:${f.actionId ?? ''}`).sort();
  return l.length ? createHash('sha256').update(JSON.stringify(l)).digest('hex').slice(0, 16) : null;
}

type RewardLookup = { ok: true; broadcasterId: string; rewards: Map<string, TwitchReward> } | { ok: false };

export class ChannelRewardsService {
  readonly store: ChannelRewardsStore;
  private readonly automation: AutomationStore;
  private readonly inventory: InventoryService;
  private readonly p: ChannelRewardPorts;

  constructor(store: ChannelRewardsStore, automation: AutomationStore, inventory: InventoryService, ports: ChannelRewardPorts) {
    this.store = store;
    this.automation = automation;
    this.inventory = inventory;
    this.p = ports;
  }

  async list(o: { includeArchived?: boolean } = {}): Promise<ChannelRewardState[]> {
    const needed = this.store.links().length > 0;
    const seen: RewardLookup = needed ? await this.lookup() : { ok: false };
    const snap = automationSnapshot(this.automation);
    return this.store.links(o).map((l) => this.state(l, seen, snap));
  }

  async create(b: ChannelRewardCreateBody): Promise<ChannelRewardState> {
    if (b.enabled === true) throw this.notActivable();
    if (!this.p.broadcasterId()) throw fail(409, 'account_missing', 'Collega prima l’account Twitch');
    const seen = await this.lookup();
    if (!seen.ok) throw fail(503, 'reward_unverifiable', 'Non è possibile verificare la ricompensa su Twitch: riprova quando l’integrazione è collegata');
    const reward = seen.rewards.get(b.rewardId);
    if (!reward) throw fail(404, 'reward_unavailable', 'Ricompensa non trovata nel canale collegato');

    // Da qui in poi tutto è sincrono e in una sola transazione: collegamento e wrapper nascono insieme o non nascono.
    return this.store.db.transaction(() => {
      this.sameAccount(seen.broadcasterId);
      if (this.store.linkOf(seen.broadcasterId, reward.id)) throw fail(409, 'duplicate', 'Questa ricompensa ha già un collegamento');
      if (this.store.countActive() >= CHANNEL_REWARD_LIMITS.maxLinks) throw fail(409, 'limit', `Massimo ${CHANNEL_REWARD_LIMITS.maxLinks} collegamenti`);
      const config: LinkConfig = {
        itemId: b.itemId ?? null,
        quantity: b.quantity ?? null,
        expiresInSec: b.expiresInSec ?? null,
        targetActionId: b.targetActionId ?? null,
        autoFulfill: b.autoFulfill === true,
        autoCancel: b.autoCancel === true,
      };
      this.checkConfig(b.kind, config);
      const snap = automationSnapshot(this.automation);
      const conflicts = scanConflicts(snap, { rewardId: reward.id, rewardTitle: reward.title, titleVerified: true, targetActionId: config.targetActionId });
      this.checkTarget(conflicts);
      this.checkCoexistence(conflicts, b.confirmCoexistence === true);
      if (config.autoFulfill || config.autoCancel) this.checkRemote(conflicts, reward);

      const link = this.store.insertLink({ id: ulid(), actionId: ulid(), broadcasterId: seen.broadcasterId, rewardId: reward.id, rewardTitle: reward.title, kind: b.kind, ...config, createdAt: this.p.now() });
      const w = buildWrapper(link);
      this.automation.saveAction(w.action);
      this.automation.saveTrigger({ ...w.trigger, id: ulid() });
      return this.state(link, seen, automationSnapshot(this.automation));
    });
  }

  async patch(id: string, b: ChannelRewardPatchBody): Promise<ChannelRewardState> {
    if (b.enabled === true) throw this.notActivable();
    if (this.open(id).enabled && b.enabled === false) throw fail(409, 'use_deactivate', 'Per spegnere il collegamento usa la richiesta di disattivazione');
    const seen = await this.lookup();
    return this.store.db.transaction(() => {
      // Riletto dopo l'attesa: nel frattempo può essere stato modificato o archiviato.
      const cur = this.open(id);
      const next: LinkConfig = {
        itemId: b.itemId ?? cur.itemId,
        quantity: b.quantity ?? cur.quantity,
        expiresInSec: b.expiresInSec === undefined ? cur.expiresInSec : b.expiresInSec,
        targetActionId: b.targetActionId ?? cur.targetActionId,
        autoFulfill: b.autoFulfill ?? cur.autoFulfill,
        autoCancel: b.autoCancel ?? cur.autoCancel,
      };
      this.checkConfig(cur.kind, next);
      const own = seen.ok && seen.broadcasterId === cur.broadcasterId ? seen : null;
      const reward = own?.rewards.get(cur.rewardId);
      const snap = automationSnapshot(this.automation);
      const conflicts = this.conflicts({ ...cur, targetActionId: next.targetActionId }, snap, reward);
      if (next.targetActionId !== cur.targetActionId) {
        this.checkTarget(conflicts);
        this.checkCoexistence(conflicts, b.confirmCoexistence === true);
      }
      if ((next.autoFulfill && !cur.autoFulfill) || (next.autoCancel && !cur.autoCancel)) {
        if (!own) throw fail(503, 'reward_unverifiable', 'Non è possibile verificare la ricompensa su Twitch: riprova quando l’integrazione è collegata');
        this.checkRemote(conflicts, reward);
      }
      this.store.updateLink(id, next, this.p.now());
      // Il wrapper non dipende dai campi modificabili: non si riscrive e non si ripara.
      return this.state(this.store.link(id)!, seen, snap);
    });
  }

  /**
   * Accende il collegamento, solo su richiesta esplicita. Ogni verifica si ripete adesso: sospensioni, account, ricompensa, configurazione,
   * conflitti e wrapper. `activeSince` è questo istante: i riscatti precedenti non si acquisiscono.
   */
  async activate(id: string, b: ChannelRewardActivateBody = {}): Promise<{ state: ChannelRewardState; changed: boolean; details?: Record<string, unknown> }> {
    this.open(id);
    const seen = await this.lookup();
    return this.store.db.transaction(() => {
      const l = this.open(id);
      if (isHeld(this.store.db, 'link', id)) throw fail(409, 'restore_hold', 'Collegamento sospeso dopo il ripristino di un backup: va prima esaminato e rilasciato');
      const account = this.p.broadcasterId();
      if (!account) throw fail(409, 'account_missing', 'Collega prima l’account Twitch');
      if (account !== l.broadcasterId) throw fail(409, 'account_mismatch', 'Il collegamento appartiene a un altro account Twitch');
      if (!seen.ok) throw fail(503, 'reward_unverifiable', 'Non è possibile verificare la ricompensa su Twitch: riprova quando l’integrazione è collegata');
      this.sameAccount(seen.broadcasterId);
      const reward = seen.rewards.get(l.rewardId);
      if (!reward) throw fail(404, 'reward_unavailable', 'Ricompensa non trovata nel canale collegato');
      this.checkConfig(l.kind, l);

      const wrapper = this.wrapperState(l);
      if (wrapper === 'missing') throw fail(409, 'wrapper_missing', 'L’azione del collegamento è stata eliminata: ripara il collegamento prima di attivarlo');
      const a = this.automation.action(l.actionId)!;
      const triggers = this.automation.triggers(l.actionId);
      const on = wrapperKind(l, { ...a, enabled: true }, triggers.map((t) => ({ ...t, enabled: true }))) === 'operational';
      // Acceso ma con il wrapper spento a mano: si riaccende, ed è una nuova attivazione.
      if (wrapper === 'modified' && !(l.enabled && on)) throw fail(409, 'wrapper_modified', 'L’azione del collegamento è stata modificata: non viene sovrascritta. Ripara il collegamento prima di attivarlo');
      const conflicts = this.conflicts(l, automationSnapshot(this.automation), reward);
      if (l.enabled && l.activeSince !== null && wrapper === 'ok') return { state: this.state(l, seen, automationSnapshot(this.automation)), changed: false };
      this.checkTarget(conflicts);
      const key = conflictsKey(conflicts);
      if (conflicts.status === 'conflict' && b.confirmConflicts !== key) {
        this.checkCoexistence(conflicts, false);
      }
      if (l.autoFulfill || l.autoCancel) this.checkRemote(conflicts, reward);

      const w = buildOperationalWrapper(l).action;
      // Nome, gruppo, coda e le altre scelte ammesse restano quelle dell'utente.
      this.automation.saveAction({ ...a, enabled: true, ...(on ? {} : { maxAttempts: w.maxAttempts, retryDelayMs: w.retryDelayMs, subActions: w.subActions }) });
      for (const t of triggers) if (!t.enabled) this.automation.setTriggerEnabled(t.id, true);
      const at = this.p.now();
      this.store.activateLink(id, at);
      return { state: this.state(this.store.link(id)!, seen, automationSnapshot(this.automation)), changed: true, details: { activeSince: at, conflicts: conflicts.status, coexistenceConfirmed: conflicts.status === 'conflict', autoFulfill: l.autoFulfill, autoCancel: l.autoCancel } };
    });
  }

  /** Spegne collegamento e wrapper. Sempre possibile, anche senza Twitch; ciò che è registrato resta com'è. */
  async deactivate(id: string): Promise<{ state: ChannelRewardState; changed: boolean }> {
    const changed = this.store.db.transaction(() => {
      const l = this.open(id);
      this.switchOff(l);
      return this.store.deactivateLink(id, this.p.now());
    });
    return { state: await this.current(id), changed };
  }

  /**
   * Rimette il wrapper operativo, spento, al posto di uno eliminato o alterato. È l'unico modo di sovrascriverlo, va confermato e non attiva
   * nulla: un collegamento acceso si spegne, e per riaccenderlo si ripetono le verifiche. Il contenuto precedente resta tra le versioni dell'azione.
   */
  async repair(id: string, b: ChannelRewardRepairBody = {}): Promise<{ state: ChannelRewardState; changed: boolean; details?: Record<string, unknown> }> {
    const r = this.store.db.transaction(() => {
      const l = this.open(id);
      const was = this.wrapperState(l);
      if (was === 'ok') return { changed: false };
      if (was === 'modified' && b.replaceModified !== true) throw fail(409, 'repair_confirmation_required', 'L’azione del collegamento è stata modificata: la riparazione sostituisce le modifiche. Conferma per continuare');
      const a = this.automation.action(l.actionId);
      if (a) this.automation.saveVersion(l.actionId, 'precedente', null);
      const w = buildOperationalWrapper(l);
      const { id: _i, enabled: _e, kind: _k, inputs: _in, outputs: _o, random: _r, concurrent: _c, alwaysRun: _w, maxAttempts: _m, retryDelayMs: _d, onError: _x, subActions: _s, ...cosmetic } = a ?? w.action;
      this.automation.saveAction({ ...cosmetic, ...pickBehaviour(w.action) });
      this.automation.replaceTriggers(l.actionId, [{ ...w.trigger, id: ulid() }]);
      this.automation.saveVersion(l.actionId, 'salvataggio', null);
      return { changed: true, details: { was, deactivated: this.store.deactivateLink(id, this.p.now()) } };
    });
    return { ...r, state: await this.current(id) };
  }

  private async current(id: string): Promise<ChannelRewardState> {
    const seen = await this.lookup();
    return this.state(this.store.link(id)!, seen, automationSnapshot(this.automation));
  }

  private switchOff(l: ChannelRewardLink): void {
    if (this.automation.action(l.actionId)?.enabled) this.automation.setActionEnabled(l.actionId, false);
    for (const t of this.automation.triggers(l.actionId)) if (t.enabled) this.automation.setTriggerEnabled(t.id, false);
  }

  /** Archivia e spegne il wrapper. Wrapper, riferimenti storici e azione scelta dall'utente restano. */
  archive(id: string): ChannelRewardArchiveResponse {
    return this.store.db.transaction(() => {
      const l = this.store.link(id);
      if (!l) throw fail(404, 'not_found', 'Collegamento non trovato');
      if (l.archivedAt !== null) return { id, archivedAt: l.archivedAt, alreadyArchived: true };
      const at = this.p.now();
      this.store.archiveLink(id, at);
      this.switchOff(l);
      return { id, archivedAt: at, alreadyArchived: false };
    });
  }

  // --- Verifiche ---------------------------------------------------------------------------------

  private notActivable() {
    return fail(409, 'activation_unavailable', 'Un collegamento non si attiva salvandone la configurazione: usa la richiesta di attivazione');
  }

  private open(id: string): ChannelRewardLink {
    const l = this.store.link(id);
    if (!l) throw fail(404, 'not_found', 'Collegamento non trovato');
    if (l.archivedAt !== null) throw fail(409, 'archived', 'Collegamento archiviato: non si può modificare');
    return l;
  }

  /** L'account può cambiare mentre si attende Twitch. */
  private sameAccount(broadcasterId: string): void {
    if (this.p.broadcasterId() !== broadcasterId) throw fail(409, 'account_changed', 'L’account Twitch collegato è cambiato: riprova');
  }

  /** Una sola lettura per richiesta. Un errore di Twitch non arriva al client. */
  private async lookup(): Promise<RewardLookup> {
    const broadcasterId = this.p.broadcasterId();
    if (!broadcasterId) return { ok: false };
    try {
      const rewards = await this.p.rewards();
      if (this.p.broadcasterId() !== broadcasterId) return { ok: false };
      return { ok: true, broadcasterId, rewards: new Map(rewards.map((r) => [r.id, r])) };
    } catch (e) {
      this.p.warn(e);
      return { ok: false };
    }
  }

  private itemIssue(itemId: string, quantity: number): 'not_found' | 'disabled' | 'quantity' | null {
    // Stesse regole dei premi dello Shop: oggetto attivo, quantità intera entro maxGrant e il massimo per utente.
    const r = this.inventory.checkShopGrants([{ itemId, quantity }], { requireActive: true });
    if (r.ok) return null;
    return r.error === 'not_found' || r.error === 'disabled' ? r.error : 'quantity';
  }

  private actionIssue(actionId: string): 'not_found' | 'disabled' | 'invalid' | null {
    const a = this.automation.action(actionId);
    if (!a) return 'not_found';
    // Una macro non si avvia da sola e il wrapper di un collegamento non è un'azione dell'utente.
    if (a.kind === 'macro' || this.store.isWrapper(actionId)) return 'invalid';
    return a.enabled ? null : 'disabled';
  }

  private checkConfig(kind: ChannelRewardKind, c: LinkConfig): void {
    if (kind === 'inventory') {
      if (c.targetActionId !== null) throw fail(400, 'invalid_input', 'targetActionId non è ammesso per un collegamento all’inventario');
      if (c.itemId === null || c.quantity === null) throw fail(400, 'invalid_input', 'Servono itemId e quantity');
      const issue = this.itemIssue(c.itemId, c.quantity);
      if (issue === 'not_found') throw fail(404, 'item_not_found', 'Oggetto non trovato');
      if (issue === 'disabled') throw fail(409, 'item_disabled', 'Oggetto disattivato o archiviato');
      if (issue === 'quantity') throw fail(400, 'invalid_input', 'Quantità non valida o oltre il massimo per utente dell’oggetto');
      if (c.expiresInSec !== null && this.p.now() + c.expiresInSec * 1000 > MAX_TIME_MS) throw fail(400, 'invalid_input', 'expiresInSec: scadenza oltre il massimo');
      return;
    }
    if (c.itemId !== null || c.quantity !== null || c.expiresInSec !== null) throw fail(400, 'invalid_input', 'itemId, quantity ed expiresInSec non sono ammessi per un collegamento a un’azione');
    if (c.autoFulfill || c.autoCancel) throw fail(400, 'invalid_input', 'Gli aggiornamenti automatici del riscatto non sono ammessi per un collegamento a un’azione');
    if (c.targetActionId === null) throw fail(400, 'invalid_input', 'Serve targetActionId');
    const issue = this.actionIssue(c.targetActionId);
    if (issue === 'not_found') throw fail(404, 'action_not_found', 'Azione non trovata');
    if (issue === 'invalid') throw fail(400, 'invalid_input', 'Scegli un’azione normale: non una macro né l’azione di un collegamento');
    if (issue === 'disabled') throw fail(409, 'action_disabled', 'Azione disattivata');
  }

  private checkTarget(c: ChannelRewardConflicts): void {
    if (c.findings.some((f) => f.code === 'target_already_active')) throw fail(409, 'action_already_active', 'L’azione scelta ha già un trigger attivo per questa ricompensa: verrebbe eseguita due volte');
  }

  private checkCoexistence(c: ChannelRewardConflicts, confirmed: boolean): void {
    const names = [...new Set(c.findings.filter((f) => f.severity === 'conflict').map((f) => f.actionName ?? f.actionId ?? ''))];
    if (!names.length || confirmed) return;
    throw fail(409, 'coexistence_confirmation_required', `Altre automazioni agiscono già su questa ricompensa (${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}): conferma la convivenza per continuare`);
  }

  /** Aggiornamenti automatici solo se Twitch conferma la gestibilità e nessun altro gestore è rilevato o possibile (D-85, D-86). */
  private checkRemote(c: ChannelRewardConflicts, reward: TwitchReward | undefined): void {
    if (!reward) throw fail(404, 'reward_unavailable', 'Ricompensa non trovata nel canale collegato');
    if (!reward.manageable) throw fail(409, 'manageability_unknown', 'Twitch non conferma che StreamForge possa aggiornare i riscatti di questa ricompensa');
    if (c.status === 'conflict' || c.status === 'uncertain') throw fail(409, 'remote_management_unavailable', 'Un’altra automazione aggiorna o potrebbe aggiornare gli stessi riscatti: l’aggiornamento automatico non è disponibile');
  }

  // --- Stato ---------------------------------------------------------------------------------------

  /** Con il collegamento spento va bene il provvisorio intatto, o l'operativo comunque acceso: un ripristino spegne il primo ma non il secondo. */
  private wrapperState(l: ChannelRewardLink): ChannelRewardState['wrapper'] {
    const a = this.automation.action(l.actionId);
    if (!a) return 'missing';
    const triggers = this.automation.triggers(l.actionId);
    if (l.enabled) return wrapperKind(l, a, triggers) === 'operational' ? 'ok' : 'modified';
    const w = buildWrapper(l);
    if (actionForm(a) === actionForm(w.action) && triggerForm(triggers) === triggerForm([w.trigger])) return 'ok';
    return wrapperKind(l, { ...a, enabled: true }, triggers.map((t) => ({ ...t, enabled: true }))) === 'operational' ? 'ok' : 'modified';
  }

  /** Conflitti con le altre automazioni: il trigger del proprio wrapper non è uno di essi. */
  private conflicts(l: Pick<ChannelRewardLink, 'actionId' | 'rewardId' | 'rewardTitle' | 'targetActionId'>, snap: AutomationSnapshot, reward: TwitchReward | undefined): ChannelRewardConflicts {
    return scanConflicts({ ...snap, triggers: snap.triggers.filter((t) => t.actionId !== l.actionId) }, { rewardId: l.rewardId, rewardTitle: reward?.title ?? l.rewardTitle, titleVerified: reward !== undefined, targetActionId: l.targetActionId });
  }

  private state(l: ChannelRewardLink, seen: RewardLookup, snap: AutomationSnapshot): ChannelRewardState {
    const account = this.p.broadcasterId();
    const own = seen.ok && seen.broadcasterId === l.broadcasterId ? seen : null;
    const reward = own?.rewards.get(l.rewardId);
    const wrapper = this.wrapperState(l);
    const base = {
      link: l,
      reward: own ? (reward ? 'available' : 'unavailable') : 'unknown',
      manageability: reward?.manageable ? 'manageable' : 'unknown',
      wrapper,
      activation: 'not_available',
    } as const;
    // Un collegamento archiviato è storia: oggetti, azioni e conflitti attuali non lo riguardano più.
    if (l.archivedAt !== null) return { ...base, configuration: 'archived', issues: [], conflicts: { status: 'none_detected', findings: [] }, conflictsKey: null };

    const conflicts = this.conflicts(l, snap, reward);
    const issues: ChannelRewardIssue[] = [];
    if (!account) issues.push('account_missing');
    else if (account !== l.broadcasterId) issues.push('account_mismatch');
    if (base.reward === 'unavailable') issues.push('reward_unavailable');
    if (l.kind === 'inventory') {
      const i = this.itemIssue(l.itemId!, l.quantity!);
      if (i) issues.push(i === 'quantity' ? 'quantity_invalid' : 'item_unavailable');
    } else if (this.actionIssue(l.targetActionId!)) issues.push('action_unavailable');
    if (conflicts.findings.some((f) => f.code === 'target_already_active')) issues.push('action_already_active');
    if ((l.autoFulfill || l.autoCancel) && (conflicts.status === 'conflict' || conflicts.status === 'uncertain')) issues.push('remote_management_conflict');
    if (wrapper !== 'ok') issues.push(wrapper === 'missing' ? 'wrapper_missing' : 'wrapper_modified');
    if (this.p.held?.(l.id)) issues.push('restore_hold');
    return { ...base, configuration: issues.length ? 'invalid' : 'valid', issues, conflicts, conflictsKey: conflictsKey(conflicts) };
  }
}
