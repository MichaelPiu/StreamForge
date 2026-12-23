import type { ActionDef, AutomationBundle, CommandDef, SubActionNode, TriggerDef } from './automation.ts';

/**
 * Compatibilità dei file di automazioni con la 0.2.0 (R1, D-59).
 *
 * La 0.2.0 importa un file `streamforge.automation` versione 1 così:
 * - un tipo di sub-action o di trigger che non conosce → rifiuta il file intero (nessuna scrittura);
 * - i campi delle azioni che non conosce (macro, priorità, cooldown, posizioni nell'editor) → li scarta
 *   in silenzio;
 * - `chat.timeout`, `chat.ban`, `chat.delete_message` → li esegue sempre su Twitch, qualunque
 *   piattaforma indichi il parametro;
 * - non ha le integrazioni YouTube e Kick: trigger e comandi legati a quelle piattaforme non scattano;
 * - non ha la protezione dai cicli della 0.3.0: i messaggi inviati da StreamForge attivano i trigger di
 *   chat. Un'azione che risponde in chat al proprio trigger di chat lì si riattiverebbe da sola.
 *
 * Questo modulo elenca, per ogni elemento, cosa la 0.2.0 rifiuterebbe o farebbe diversamente, e costruisce
 * il file "per 0.2.0" con le sole parti che lì si comportano in modo identico. Nulla viene convertito in
 * modo approssimato: se il comportamento non si può conservare, l'elemento resta fuori ed è elencato.
 */

/** Tipi di sub-action della 0.2.0 pubblicata (git show v0.2.0, fixture v020-automation-catalog.json). */
export const V020_SUBACTIONS: readonly string[] = [
  'logic.if', 'logic.while', 'logic.repeat', 'logic.group', 'logic.switch', 'logic.case', 'logic.break', 'logic.loop_break', 'logic.loop_continue',
  'core.delay', 'core.fail', 'core.set_argument', 'core.random_number', 'core.random_choice', 'core.global_set', 'core.global_get', 'core.global_delete',
  'core.user_var_set', 'core.user_var_get', 'core.clear_temp_globals', 'core.run_action', 'core.set_action_state', 'core.set_trigger_state',
  'core.set_command_state', 'core.set_timer_state', 'queue.pause', 'queue.blocking', 'queue.clear', 'queue.pending_count', 'core.trigger_custom_event',
  'chat.send', 'chat.announce', 'chat.shoutout', 'chat.timeout', 'chat.ban', 'chat.delete_message',
  'twitch.set_title', 'twitch.set_game', 'twitch.marker', 'twitch.clip', 'twitch.redemption_status', 'twitch.reward_state',
  'obs.set_scene', 'obs.source_visibility', 'obs.filter_state', 'obs.mute', 'obs.text', 'obs.browser_url', 'obs.media', 'obs.stream', 'obs.record',
  'obs.replay', 'obs.screenshot', 'obs.get_scene', 'obs.raw', 'overlay.alert', 'overlay.set_layer', 'overlay.set_text',
  'effects.play', 'effects.play_random', 'effects.search', 'effects.sound', 'effects.sound_pack', 'effects.random', 'effects.stop', 'effects.stop_all',
  'effects.clear_queue', 'effects.pause', 'effects.set_volume', 'effects.set_defaults', 'effects.queue_state',
  'counter.update', 'counter.get', 'quote.add', 'quote.get', 'quote.delete', 'quote.count', 'group.add_user', 'group.remove_user', 'group.clear',
  'points.add', 'points.get', 'points.transfer', 'points.leaderboard', 'points.award_active', 'net.fetch', 'net.discord', 'net.websocket_broadcast',
  'file.write', 'file.read_lines', 'file.exists', 'core.log', 'core.comment', 'bridge.notify', 'bridge.midi_out', 'bridge.speak',
];

/** Tipi di trigger della 0.2.0 pubblicata. */
export const V020_TRIGGERS: readonly string[] = [
  'event.follow', 'event.sub', 'event.resub', 'event.gift_sub', 'event.bits', 'event.donation', 'event.superchat', 'event.supersticker', 'event.membership',
  'event.raid', 'event.channel_points', 'event.chat_message', 'event.stream_online', 'event.stream_offline', 'event.ban', 'event.timeout', 'event.hype_train',
  'event.poll', 'event.prediction', 'event.shoutout', 'event.ad_break', 'event.custom', 'command', 'command_cooldown', 'timer', 'schedule', 'started',
  'global_changed', 'group_changed', 'quote_added', 'webhook', 'effect_played', 'obs.scene_changed', 'obs.streaming', 'obs.recording', 'obs.connection',
  'bridge.midi', 'bridge.voice', 'bridge.hotkey', 'bridge.gamepad', 'file_changed',
];

/**
 * Parametri aggiunti dalla 0.3.0 a trigger che la 0.2.0 conosce. La 0.2.0 li ignora; ognuno è
 * sorvegliato dal rapporto (qui: `own_message_loop`).
 */
export const V020_TRIGGER_PARAM_ADDITIONS: Readonly<Record<string, readonly string[]>> = { 'event.chat_message': ['includeOwnMessages'] };

/** Trigger della 0.2.0 che nascono solo da YouTube: lì non c'è l'integrazione, quindi non scattano mai. */
const V020_YOUTUBE_TRIGGERS = new Set(['event.superchat', 'event.supersticker', 'event.membership']);
/** Sub-action che nella 0.2.0 vanno sempre a Twitch, ignorando il parametro `platform`. */
export const TWITCH_ONLY_IN_V020 = new Set(['chat.timeout', 'chat.ban', 'chat.delete_message']);
/** Piattaforme che la 0.2.0 non ha. */
const NOT_IN_V020 = new Set(['youtube', 'kick']);
const DEFAULT_PRIORITY = 50;

const SUB_V020 = new Set(V020_SUBACTIONS);
const TRIGGER_V020 = new Set(V020_TRIGGERS);

export type AutomationCompatCode =
  | 'subaction_type'
  | 'trigger_type'
  | 'macro'
  | 'priority'
  | 'cooldown'
  | 'moderation_platform'
  | 'chat_platform'
  | 'platform_trigger'
  | 'platform_command'
  | 'missing_reference'
  | 'depends_on'
  | 'own_message_loop'
  | 'layout';

export interface AutomationCompatIssue {
  code: AutomationCompatCode;
  /** blocking: la 0.2.0 rifiuta il file intero; behaviour: lo importa ma si comporta diversamente; cosmetic: nessun effetto. */
  severity: 'blocking' | 'behaviour' | 'cosmetic';
  /** Spiegazione per l'utente, in italiano. */
  label: string;
}

export interface AutomationCompatEntry {
  kind: 'action' | 'command';
  id: string;
  name: string;
  issues: AutomationCompatIssue[];
}

export interface AutomationCompatReport {
  /** true: la 0.2.0 importa il file e si comporta in modo identico (al più voci "cosmetic"). */
  compatible: boolean;
  /** Elementi con almeno una voce, nell'ordine del file. */
  entries: AutomationCompatEntry[];
  /** Azioni che il file "per 0.2.0" conterrebbe, e quelle escluse. */
  includedActions: string[];
  excludedActions: string[];
  /** Comandi esclusi dal file "per 0.2.0". */
  excludedCommands: string[];
}

function walk(nodes: SubActionNode[] | undefined, fn: (n: SubActionNode) => void): void {
  for (const n of nodes ?? []) {
    fn(n);
    walk(n.children, fn);
    walk(n.elseChildren, fn);
  }
}

/** Riferimento statico a un'altra azione (Esegui azione, Chiama macro); i valori con %variabili% non sono risolvibili. */
function refsOf(a: ActionDef): string[] {
  const out: string[] = [];
  walk(a.subActions, (n) => {
    for (const k of ['actionId', 'macroId']) {
      const v = n.params?.[k];
      if (typeof v === 'string' && v && !v.includes('%')) out.push(v);
    }
  });
  return out;
}

const PLATFORM_NAME: Record<string, string> = { youtube: 'YouTube', kick: 'Kick', source: 'la piattaforma dell’evento' };
const SUB_LABEL: Record<string, string> = { 'chat.timeout': 'Timeout', 'chat.ban': 'Ban', 'chat.delete_message': 'Elimina messaggio', 'chat.send': 'Invia messaggio' };

function actionIssues(a: ActionDef, triggers: TriggerDef[], bundle: { actionIds: Set<string>; commandIds: Set<string>; timerIds: Set<string>; scheduleIds: Set<string> }): AutomationCompatIssue[] {
  const issues: AutomationCompatIssue[] = [];
  const add = (code: AutomationCompatCode, severity: AutomationCompatIssue['severity'], label: string) => {
    if (!issues.some((i) => i.label === label)) issues.push({ code, severity, label });
  };
  walk(a.subActions, (n) => {
    if (!SUB_V020.has(n.type)) add('subaction_type', 'blocking', `Usa «${n.type}»: la 0.2.0 non conosce questo tipo e rifiuterebbe il file intero`);
    const platform = typeof n.params?.platform === 'string' ? n.params.platform : '';
    if (TWITCH_ONLY_IN_V020.has(n.type) && platform !== 'twitch') {
      const where = PLATFORM_NAME[platform || 'source'] ?? platform;
      add('moderation_platform', 'behaviour', `${SUB_LABEL[n.type]} su ${where}: nella 0.2.0 verrebbe eseguito sempre su Twitch. Per esportarla per la 0.2.0, imposta la piattaforma Twitch`);
    }
    if (n.type === 'chat.send' && NOT_IN_V020.has(platform)) add('chat_platform', 'behaviour', `Invia messaggio su ${PLATFORM_NAME[platform]}: la 0.2.0 non ha questa integrazione e il messaggio non partirebbe`);
  });
  // Messaggi che l'azione invia in chat (testo con variabili: contenuto non noto in anticipo).
  const sent: string[] = [];
  walk(a.subActions, (n) => {
    if (n.type === 'chat.send' || n.type === 'chat.announce') sent.push(typeof n.params?.message === 'string' ? n.params.message : '');
  });
  const dynamic = (m: string) => /[%~$]/.test(m);
  for (const t of triggers) {
    // La 0.2.0 non riconosce i messaggi propri: se un messaggio dell'azione può soddisfare il suo stesso
    // trigger di chat, lì l'azione si riattiverebbe da sola (ciclo). Nella 0.3.0 è bloccato (SR-02).
    const contains = typeof t.criteria?.contains === 'string' ? t.criteria.contains.trim().toLowerCase() : '';
    if (t.type === 'event.chat_message' && sent.some((m) => !contains || dynamic(m) || m.toLowerCase().includes(contains)))
      add('own_message_loop', 'behaviour', 'Risponde in chat a un trigger «Messaggio in chat» che il suo stesso messaggio può attivare: la 0.2.0 non riconosce i messaggi inviati da StreamForge e l’azione si riattiverebbe da sola');
    if (!TRIGGER_V020.has(t.type)) add('trigger_type', 'blocking', `Trigger «${t.type}»: la 0.2.0 non conosce questo tipo e rifiuterebbe il file intero`);
    const p = typeof t.criteria?.platform === 'string' ? t.criteria.platform : '';
    if (V020_YOUTUBE_TRIGGERS.has(t.type) || NOT_IN_V020.has(p)) add('platform_trigger', 'behaviour', `Trigger «${t.type}»${p && p !== '*' ? ` su ${PLATFORM_NAME[p] ?? p}` : ''}: la 0.2.0 non ha l’integrazione YouTube o Kick e non scatterebbe mai`);
    for (const [k, set, what] of [['commandId', bundle.commandIds, 'comando'], ['timerId', bundle.timerIds, 'timer'], ['scheduleId', bundle.scheduleIds, 'pianificazione']] as const) {
      const v = t.criteria?.[k];
      if (typeof v === 'string' && v && !set.has(v)) add('missing_reference', 'behaviour', `Trigger «${t.type}» legato a un ${what} non presente nel file: non scatterebbe`);
    }
  }
  if (a.kind === 'macro') add('macro', 'behaviour', 'È una macro: la 0.2.0 non conosce le macro e la importerebbe come azione normale, senza ingressi e uscite');
  if (a.priority !== undefined && a.priority !== DEFAULT_PRIORITY) add('priority', 'behaviour', `Priorità ${a.priority}: la 0.2.0 la ignorerebbe (ordine di arrivo)`);
  const g = a.cooldownSec ?? 0;
  const u = a.userCooldownSec ?? 0;
  if (g > 0 || u > 0) add('cooldown', 'behaviour', `Cooldown ${[g > 0 ? `${g} s` : '', u > 0 ? `${u} s per utente` : ''].filter(Boolean).join(', ')}: la 0.2.0 lo ignorerebbe e l’azione potrebbe partire più spesso`);
  for (const r of refsOf(a)) if (!bundle.actionIds.has(r)) add('missing_reference', 'behaviour', 'Chiama un’azione o una macro che non è nel file: la chiamata fallirebbe');
  if (a.layout && Object.keys(a.layout).length) add('layout', 'cosmetic', 'Posizioni dei blocchi nell’editor visuale: non trasferite, nessun effetto sull’esecuzione');
  return issues;
}

/** Sub-action dell'inventario, nate nella 0.4.0 (Step 4.5.5): un file che le contiene richiede almeno la 0.4.0. */
export const V040_INVENTORY_SUBACTIONS: readonly string[] = ['community.give_item', 'community.use_item', 'community.transfer_item', 'community.get_inventory', 'community.has_item', 'community.chat_inv', 'community.chat_use'];
/** Consegna dei Channel Points (Step 4.6.2b): stessa versione minima. */
export const V040_CHANNEL_REWARD_SUBACTIONS: readonly string[] = ['community.channel_reward'];
const SUB_V040 = new Set([...V040_INVENTORY_SUBACTIONS, ...V040_CHANNEL_REWARD_SUBACTIONS]);
/** Trigger introdotti dalla 0.4.0: la 0.3.0 non li conosce e rifiuterebbe il file intero. */
export const V040_TRIGGERS: readonly string[] = ['community_item_used'];
const TRIG_V040 = new Set(V040_TRIGGERS);

type BundleLike = Pick<AutomationBundle, 'actions' | 'triggers' | 'commands'> & Partial<Pick<AutomationBundle, 'timers' | 'schedules'>>;

/** Cosa farebbe la 0.2.0 di questo file, elemento per elemento. */
export function automationV020Report(b: BundleLike): AutomationCompatReport {
  const ids = {
    actionIds: new Set(b.actions.map((a) => a.id)),
    commandIds: new Set(b.commands.map((c) => c.id)),
    timerIds: new Set((b.timers ?? []).map((t) => t.id)),
    scheduleIds: new Set((b.schedules ?? []).map((s) => s.id)),
  };
  const entries = new Map<string, AutomationCompatEntry>();
  const excludedCommands: string[] = [];
  for (const c of b.commands as CommandDef[]) {
    if (c.platforms.length && c.platforms.every((p) => NOT_IN_V020.has(p))) {
      excludedCommands.push(c.id);
      entries.set(`c:${c.id}`, { kind: 'command', id: c.id, name: c.name, issues: [{ code: 'platform_command', severity: 'behaviour', label: `Comando solo per ${c.platforms.map((p) => PLATFORM_NAME[p] ?? p).join(' e ')}: la 0.2.0 non ha l’integrazione e non risponderebbe mai` }] });
    }
  }
  const excluded = new Set<string>();
  for (const a of b.actions) {
    const issues = actionIssues(a, b.triggers.filter((t) => t.actionId === a.id), ids);
    for (const t of b.triggers.filter((x) => x.actionId === a.id)) {
      const cid = t.criteria?.commandId;
      if (typeof cid === 'string' && excludedCommands.includes(cid)) issues.push({ code: 'depends_on', severity: 'behaviour', label: 'Trigger legato a un comando escluso dal file per la 0.2.0' });
    }
    if (issues.length) entries.set(`a:${a.id}`, { kind: 'action', id: a.id, name: a.name, issues });
    if (issues.some((i) => i.severity !== 'cosmetic')) excluded.add(a.id);
  }
  // Esclusione a catena: chi chiama un'azione esclusa si comporterebbe diversamente (la chiamata fallirebbe).
  const byId = new Map(b.actions.map((a) => [a.id, a]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const a of b.actions) {
      if (excluded.has(a.id)) continue;
      const dep = refsOf(a).find((r) => excluded.has(r));
      if (!dep) continue;
      excluded.add(a.id);
      changed = true;
      const e = entries.get(`a:${a.id}`) ?? { kind: 'action' as const, id: a.id, name: a.name, issues: [] };
      e.issues.push({ code: 'depends_on', severity: 'behaviour', label: `Chiama «${byId.get(dep)?.name ?? dep}», che resta fuori dal file per la 0.2.0` });
      entries.set(`a:${a.id}`, e);
    }
  }
  const order = [...b.commands.map((c) => `c:${c.id}`), ...b.actions.map((a) => `a:${a.id}`)];
  const list = order.map((k) => entries.get(k)).filter((x): x is AutomationCompatEntry => !!x);
  return {
    compatible: !list.some((e) => e.issues.some((i) => i.severity !== 'cosmetic')),
    entries: list,
    includedActions: b.actions.filter((a) => !excluded.has(a.id)).map((a) => a.id),
    excludedActions: b.actions.filter((a) => excluded.has(a.id)).map((a) => a.id),
    excludedCommands,
  };
}

/**
 * File "per 0.2.0": solo le azioni che lì si comportano in modo identico, con i loro trigger; tolti i campi
 * che la 0.2.0 scarterebbe comunque (hanno qui il valore neutro: priorità 50, cooldown 0, posizioni
 * dell'editor). Versione 1, che la 0.2.0 accetta.
 */
export function toV020Bundle(b: AutomationBundle, report = automationV020Report(b)): AutomationBundle {
  const keep = new Set(report.includedActions);
  const actions = b.actions
    .filter((a) => keep.has(a.id))
    .map((a) => {
      const { priority: _p, cooldownSec: _c, userCooldownSec: _u, kind: _k, inputs: _i, outputs: _o, layout: _l, ...rest } = a;
      return rest as ActionDef;
    });
  const queueIds = new Set(actions.map((a) => a.queueId));
  const { requires: _r, ...head } = b;
  return {
    ...head,
    version: 1,
    actions,
    triggers: b.triggers.filter((t) => keep.has(t.actionId)),
    queues: b.queues.filter((q) => queueIds.has(q.id)),
    commands: b.commands.filter((c) => !report.excludedCommands.includes(c.id)),
  };
}

/**
 * Versione minima di StreamForge che importa il file senza perdite, oppure `null` se la 0.2.0 lo importa
 * senza differenze (file `version: 1`). Le sub-action dell'inventario e il trigger `community_item_used` richiedono la 0.4.0; il resto di
 * ciò che la 0.2.0 non conosce richiede la 0.3.0. Un file con inventario non è mai dichiarato per la 0.3.0.
 */
export function automationRequires(b: BundleLike): '0.3.0' | '0.4.0' | null {
  let inventory = false;
  for (const a of b.actions) walk(a.subActions, (n) => void (inventory ||= SUB_V040.has(n.type)));
  if (inventory || b.triggers.some((t) => TRIG_V040.has(t.type))) return '0.4.0';
  return automationV020Report(b).compatible ? null : '0.3.0';
}
