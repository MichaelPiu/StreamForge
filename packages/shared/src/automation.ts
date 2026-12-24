// Motore di automazione: tipi e cataloghi condivisi tra server e dashboard.
// I cataloghi descrivono trigger e sub-action (etichette, parametri): la dashboard
// genera i moduli di modifica da qui, il server li usa per validare e per eseguire.

export type ParamKind = 'text' | 'textarea' | 'number' | 'bool' | 'select' | 'action' | 'macro' | 'queue' | 'overlay' | 'effect' | 'sound' | 'counter' | 'group' | 'timer' | 'command' | 'json' | 'code';

export interface ParamDef {
  key: string;
  label: string;
  kind: ParamKind;
  options?: { value: string; label: string }[];
  default?: unknown;
  required?: boolean;
  hint?: string;
  min?: number;
  max?: number;
}

/** Nodo di sub-action. `children`/`elseChildren` per If/Else, While, Group, Random Group. */
export interface SubActionNode {
  id: string;
  type: string;
  enabled: boolean;
  params: Record<string, unknown>;
  weight?: number;
  children?: SubActionNode[];
  elseChildren?: SubActionNode[];
}

export interface ActionDef {
  id: string;
  name: string;
  group: string;
  queueId: string;
  enabled: boolean;
  /** Esegue una sola sub-action di primo livello scelta a caso (pesata). */
  random: boolean;
  /** Esegue le sub-action di primo livello in parallelo. */
  concurrent: boolean;
  /** Esegue anche se la coda è in pausa. */
  alwaysRun: boolean;
  /** Tentativi in caso di errore (1 = nessun nuovo tentativo). */
  maxAttempts: number;
  retryDelayMs: number;
  onError: 'stop' | 'continue';
  /** Timeout complessivo di un'esecuzione. */
  timeoutMs: number;
  /** Priorità nella coda (0–100, predefinita 50): a parità, ordine di arrivo. */
  priority?: number;
  /** Cooldown globale e per utente (secondi) per le esecuzioni avviate dai trigger. */
  cooldownSec?: number;
  userCooldownSec?: number;
  /** "macro": azione riutilizzabile con ingressi e uscite, senza trigger, chiamata da core.call_macro. */
  kind?: 'action' | 'macro';
  inputs?: MacroInput[];
  outputs?: string[];
  /** Posizioni dei nodi nell'editor visuale (solo presentazione, ignorate dal motore). */
  layout?: Record<string, { x: number; y: number }>;
  subActions: SubActionNode[];
  createdAt?: string;
  updatedAt?: string;
}

export interface MacroInput {
  name: string;
  /** Valore predefinito se il chiamante non lo passa (supporta %variabili% del chiamante). */
  default?: string;
  required?: boolean;
}

export const DEFAULT_ACTION_PRIORITY = 50;

export interface TriggerDef {
  id: string;
  actionId: string;
  type: string;
  enabled: boolean;
  criteria: Record<string, unknown>;
}

export interface QueueDef {
  id: string;
  name: string;
  blocking: boolean;
  paused: boolean;
}

export interface CommandDef {
  id: string;
  name: string;
  enabled: boolean;
  group: string;
  aliases: string[];
  mode: 'start' | 'exact' | 'anywhere' | 'regex';
  caseSensitive: boolean;
  platforms: string[];
  /** Ruoli ammessi (vuoto = tutti): broadcaster, moderator, vip, subscriber, viewer. */
  roles: string[];
  allowUsers: string[];
  denyUsers: string[];
  /** Gruppi utenti ammessi (vuoto = nessun vincolo). */
  allowGroups: string[];
  globalCooldownSec: number;
  userCooldownSec: number;
  /** Costo in punti interni (0 = gratis). */
  cost: number;
  /** Massimo di esecuzioni per utente per live (0 = illimitato). */
  maxPerUser: number;
  /** Massimo di esecuzioni totali per live (0 = illimitato). */
  maxTotal: number;
  ignoreBot: boolean;
  reply: string;
  cooldownReply: string;
}

export interface TimerDef {
  id: string;
  name: string;
  enabled: boolean;
  repeat: boolean;
  intervalSec: number;
  /** Se > 0 l'intervallo è casuale tra intervalSec e randomMaxSec. */
  randomMaxSec: number;
  /** Messaggi di chat minimi dall'ultima esecuzione (0 = nessun vincolo). */
  lines: number;
}

export interface ScheduleDef {
  id: string;
  name: string;
  enabled: boolean;
  /** Espressione cron a 5 campi (minuto ora giorno mese giorno-della-settimana), ora locale del server. */
  cron: string;
}

export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/**
 * Modalità di un'esecuzione, decisa dal motore: `simulated` nessun effetto, `real` effetti reali, `unknown` non determinabile
 * (sessioni del debugger salvate da versioni precedenti senza prove sufficienti). `unknown` non va mai trattata come reale.
 */
export type ExecutionMode = 'simulated' | 'real' | 'unknown';

export interface ActionRunDto {
  id: string;
  actionId: string;
  actionName: string;
  queueId: string;
  status: RunStatus;
  attempt: number;
  source: string;
  mode: ExecutionMode;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  steps: number;
  priority?: number;
  args?: Record<string, unknown>;
  log?: string[];
  trace?: TraceEntry[];
}

/**
 * Un nodo eseguito: esito e tempi. Le esecuzioni ripetute dello stesso nodo (cicli, macro chiamate
 * più volte) sono raccolte in una sola voce: `n` esecuzioni, `ms` totale, l'esito peggiore
 * (errore > intercettato > simulato > flusso > ok) e l'ultimo messaggio d'errore.
 */
export interface TraceEntry {
  nodeId: string;
  type: string;
  /** Millisecondi dall'inizio dell'esecuzione alla prima esecuzione del nodo. */
  at: number;
  /** Durata totale delle esecuzioni del nodo. */
  ms: number;
  /** Esecuzioni raccolte in questa voce, se più di una. */
  n?: number;
  /** simulated: nodo con effetti non eseguito (prova o debug in modalità simulata). */
  outcome: 'ok' | 'error' | 'caught' | 'flow' | 'simulated';
  error?: string;
  /** Profondità di "Esegui azione"/macro (0 = azione principale). */
  depth: number;
}

export interface GlobalVarDto {
  name: string;
  value: unknown;
  persisted: boolean;
  updatedAt: number;
}

export interface AutomationBundle {
  format: 'streamforge.automation';
  /**
   * 1: importabile dalla 0.2.0 senza differenze di comportamento. 2: contiene parti della 0.3.0 che la
   * 0.2.0 rifiuterebbe o eseguirebbe diversamente (R1): la 0.2.0 rifiuta il file intero prima di scrivere.
   */
  version: 1 | 2;
  /** Versione minima di StreamForge che lo importa senza perdite (solo con `version: 2`). */
  requires?: string;
  exportedAt: string;
  name: string;
  author: string;
  description: string;
  actions: ActionDef[];
  triggers: TriggerDef[];
  queues: QueueDef[];
  commands: CommandDef[];
  timers: TimerDef[];
  schedules: ScheduleDef[];
}

// ---------------------------------------------------------------------------
// Catalogo dei trigger
// ---------------------------------------------------------------------------

export interface TriggerDescriptor {
  type: string;
  category: string;
  label: string;
  /** Tipo di evento sul bus (platform:type, * = qualsiasi piattaforma). */
  match?: { platform: string; type: string };
  params: ParamDef[];
  /** Dove nasce l'evento: verificato solo se l'integrazione corrispondente è collegata. */
  source: 'core' | 'twitch' | 'youtube' | 'kick' | 'obs' | 'webhook' | 'api' | 'bridge';
}

const AMOUNT: ParamDef[] = [
  { key: 'minAmount', label: 'Importo minimo', kind: 'number' },
  { key: 'maxAmount', label: 'Importo massimo', kind: 'number' },
];
const TEXT_FILTER: ParamDef = { key: 'contains', label: 'Il messaggio contiene', kind: 'text', hint: 'Vuoto = qualsiasi' };
const USER_FILTER: ParamDef = { key: 'user', label: 'Solo questo utente (login)', kind: 'text' };
const PLATFORMS = [
  { value: '*', label: 'Qualsiasi' },
  { value: 'twitch', label: 'Twitch' },
  { value: 'youtube', label: 'YouTube' },
  { value: 'kick', label: 'Kick' },
  { value: 'system', label: 'StreamForge (test)' },
];
const PLATFORM_PARAM: ParamDef = { key: 'platform', label: 'Piattaforma', kind: 'select', options: PLATFORMS, default: '*' };

function ev(type: string, label: string, category: string, extra: ParamDef[] = [], source: TriggerDescriptor['source'] = 'core'): TriggerDescriptor {
  return { type: `event.${type}`, category, label, match: { platform: '*', type }, params: [PLATFORM_PARAM, USER_FILTER, ...extra], source };
}

export const TRIGGER_CATALOG: TriggerDescriptor[] = [
  ev('follow', 'Nuovo follower', 'Canale'),
  ev('sub', 'Abbonamento', 'Abbonamenti', [{ key: 'tier', label: 'Livello (1000/2000/3000)', kind: 'text' }]),
  ev('resub', 'Rinnovo abbonamento', 'Abbonamenti', [{ key: 'minMonths', label: 'Mesi minimi', kind: 'number' }]),
  ev('gift_sub', 'Abbonamenti regalati', 'Abbonamenti', [{ key: 'minCount', label: 'Quantità minima', kind: 'number' }]),
  ev('bits', 'Bits / Cheer', 'Supporto', AMOUNT),
  ev('donation', 'Donazione', 'Supporto', AMOUNT),
  ev('superchat', 'Super Chat (YouTube)', 'Supporto', AMOUNT, 'youtube'),
  ev('supersticker', 'Super Sticker (YouTube)', 'Supporto', [], 'youtube'),
  ev('membership', 'Membership (YouTube)', 'Abbonamenti', [], 'youtube'),
  ev('raid', 'Raid', 'Canale', [{ key: 'minViewers', label: 'Spettatori minimi', kind: 'number' }]),
  ev('channel_points', 'Riscatto punti canale', 'Punti canale', [
    { key: 'rewardId', label: 'Id ricompensa', kind: 'text', hint: 'Vuoto = qualsiasi ricompensa' },
    { key: 'rewardTitle', label: 'Titolo ricompensa', kind: 'text' },
  ], 'twitch'),
  ev('chat_message', 'Messaggio in chat', 'Chat', [
    TEXT_FILTER,
    { key: 'firstWords', label: 'Solo primo messaggio dell’utente nella live', kind: 'bool' },
    { key: 'includeOwnMessages', label: 'Includi i messaggi inviati da StreamForge', kind: 'bool', default: false, hint: 'Disattivato: i messaggi inviati da azioni, comandi e dashboard non attivano il trigger. Anche se attivo, l’azione che ha inviato il messaggio non si riattiva e la catena si ferma dopo 3 passaggi.' },
  ]),
  ev('stream_online', 'Live iniziata', 'Canale'),
  ev('stream_offline', 'Live terminata', 'Canale'),
  ev('ban', 'Utente bannato', 'Moderazione'),
  ev('timeout', 'Utente in timeout', 'Moderazione'),
  ev('hype_train', 'Hype Train', 'Canale'),
  ev('poll', 'Sondaggio', 'Canale'),
  ev('prediction', 'Pronostico', 'Canale'),
  ev('shoutout', 'Shoutout', 'Canale'),
  ev('ad_break', 'Pubblicità', 'Canale'),
  ev('custom', 'Evento personalizzato', 'Personalizzati', [{ key: 'name', label: 'Nome evento', kind: 'text' }], 'api'),
  { type: 'command', category: 'Core', label: 'Comando attivato', match: { platform: 'system', type: 'command' }, params: [{ key: 'commandId', label: 'Comando', kind: 'command', required: true }], source: 'core' },
  { type: 'command_cooldown', category: 'Core', label: 'Comando in cooldown', match: { platform: 'system', type: 'command_cooldown' }, params: [{ key: 'commandId', label: 'Comando', kind: 'command' }], source: 'core' },
  { type: 'timer', category: 'Core', label: 'Timer', match: { platform: 'system', type: 'timer' }, params: [{ key: 'timerId', label: 'Timer', kind: 'timer', required: true }], source: 'core' },
  { type: 'schedule', category: 'Core', label: 'Pianificazione (cron)', match: { platform: 'system', type: 'schedule' }, params: [{ key: 'scheduleId', label: 'Pianificazione', kind: 'text', required: true }], source: 'core' },
  { type: 'started', category: 'Core', label: 'Avvio di StreamForge', match: { platform: 'system', type: 'started' }, params: [], source: 'core' },
  { type: 'global_changed', category: 'Core', label: 'Variabile globale modificata', match: { platform: 'system', type: 'global_changed' }, params: [{ key: 'name', label: 'Nome variabile', kind: 'text' }], source: 'core' },
  { type: 'group_changed', category: 'Core', label: 'Gruppo utenti modificato', match: { platform: 'system', type: 'group_changed' }, params: [{ key: 'group', label: 'Gruppo', kind: 'group' }], source: 'core' },
  { type: 'quote_added', category: 'Core', label: 'Citazione aggiunta', match: { platform: 'system', type: 'quote_added' }, params: [], source: 'core' },
  { type: 'webhook', category: 'Rete', label: 'Webhook in entrata', match: { platform: 'webhook', type: '*' }, params: [{ key: 'hookId', label: 'Id webhook', kind: 'text' }], source: 'webhook' },
  { type: 'moderation_match', category: 'Moderazione', label: 'Regola di moderazione scattata', match: { platform: 'system', type: 'moderation_match' }, params: [{ key: 'ruleId', label: 'Id regola (vuoto = qualsiasi)', kind: 'text' }, { key: 'modAction', label: 'Azione', kind: 'select', options: [{ value: '', label: 'Qualsiasi' }, ...['log', 'delete', 'warn', 'timeout', 'ban'].map((v) => ({ value: v, label: v }))] }, { key: 'mode', label: 'Modalità', kind: 'select', options: [{ value: '', label: 'Qualsiasi' }, { value: 'observe', label: 'Osservazione' }, { value: 'enforce', label: 'Applicata' }] }], source: 'core' },
  { type: 'community_level_up', category: 'Community', label: 'Livello raggiunto', match: { platform: 'system', type: 'community_level_up' }, params: [{ key: 'minLevel', label: 'Livello minimo', kind: 'number' }], source: 'core' },
  { type: 'community_badge', category: 'Community', label: 'Badge ottenuto', match: { platform: 'system', type: 'community_badge' }, params: [{ key: 'badgeId', label: 'Id badge (vuoto = qualsiasi)', kind: 'text' }], source: 'core' },
  { type: 'community_quest_completed', category: 'Community', label: 'Quest completata', match: { platform: 'system', type: 'community_quest_completed' }, params: [{ key: 'questId', label: 'Id quest (vuoto = qualsiasi)', kind: 'text' }], source: 'core' },
  { type: 'community_redemption', category: 'Community', label: 'Premio dello shop riscattato', match: { platform: 'system', type: 'community_redemption' }, params: [{ key: 'itemId', label: 'Id premio (vuoto = qualsiasi)', kind: 'text' }], source: 'core' },
  { type: 'community_item_used', category: 'Community', label: 'Oggetto dell’inventario usato', match: { platform: 'system', type: 'community_item_used' }, params: [{ key: 'itemId', label: 'Id oggetto (vuoto = qualsiasi)', kind: 'text' }], source: 'core' },
  { type: 'community_giveaway_winner', category: 'Community', label: 'Vincitore del giveaway estratto', match: { platform: 'system', type: 'community_giveaway_winner' }, params: [], source: 'core' },
  { type: 'community_poll_closed', category: 'Community', label: 'Sondaggio chiuso', match: { platform: 'system', type: 'community_poll_closed' }, params: [], source: 'core' },
  { type: 'soundboard_played', category: 'Soundboard', label: 'Suono della soundboard riprodotto', match: { platform: 'system', type: 'soundboard_played' }, params: [{ key: 'soundId', label: 'Suono', kind: 'sound' }], source: 'core' },
  { type: 'creator_goal_progress', category: 'Creator', label: 'Obiettivo: avanzamento', match: { platform: 'system', type: 'creator_goal_progress' }, params: [{ key: 'goalId', label: 'Id obiettivo (vuoto = qualsiasi)', kind: 'text' }], source: 'core' },
  { type: 'creator_goal_milestone', category: 'Creator', label: 'Obiettivo: traguardo superato', match: { platform: 'system', type: 'creator_goal_milestone' }, params: [{ key: 'goalId', label: 'Id obiettivo (vuoto = qualsiasi)', kind: 'text' }, { key: 'milestone', label: 'Traguardo (vuoto = qualsiasi)', kind: 'number' }], source: 'core' },
  { type: 'creator_goal_reached', category: 'Creator', label: 'Obiettivo raggiunto', match: { platform: 'system', type: 'creator_goal_reached' }, params: [{ key: 'goalId', label: 'Id obiettivo (vuoto = qualsiasi)', kind: 'text' }], source: 'core' },
  { type: 'effect_played', category: 'Effetti interattivi', label: 'Effetto riprodotto', match: { platform: 'system', type: 'effect_played' }, params: [{ key: 'effectId', label: 'Effetto', kind: 'effect' }], source: 'core' },
  { type: 'obs.scene_changed', category: 'OBS Studio', label: 'Scena cambiata', match: { platform: 'obs', type: 'scene_changed' }, params: [{ key: 'scene', label: 'Scena', kind: 'text' }], source: 'obs' },
  { type: 'obs.streaming', category: 'OBS Studio', label: 'Streaming avviato/fermato', match: { platform: 'obs', type: 'streaming' }, params: [{ key: 'state', label: 'Stato', kind: 'select', options: [{ value: '', label: 'Qualsiasi' }, { value: 'started', label: 'Avviato' }, { value: 'stopped', label: 'Fermato' }] }], source: 'obs' },
  { type: 'obs.recording', category: 'OBS Studio', label: 'Registrazione avviata/fermata', match: { platform: 'obs', type: 'recording' }, params: [{ key: 'state', label: 'Stato', kind: 'select', options: [{ value: '', label: 'Qualsiasi' }, { value: 'started', label: 'Avviata' }, { value: 'stopped', label: 'Fermata' }] }], source: 'obs' },
  { type: 'obs.connection', category: 'OBS Studio', label: 'OBS connesso/disconnesso', match: { platform: 'obs', type: 'connection' }, params: [], source: 'obs' },
  { type: 'bridge.midi', category: 'Desktop Bridge', label: 'Messaggio MIDI', match: { platform: 'bridge', type: 'midi' }, params: [{ key: 'command', label: 'Comando (es. 144 = note on)', kind: 'number' }, { key: 'data1', label: 'Nota / controllo', kind: 'number' }], source: 'bridge' },
  { type: 'bridge.voice', category: 'Desktop Bridge', label: 'Comando vocale', match: { platform: 'bridge', type: 'voice' }, params: [{ key: 'phrase', label: 'Frase', kind: 'text', required: true }, { key: 'location', label: 'Posizione', kind: 'select', options: [{ value: 'exact', label: 'Esatta' }, { value: 'start', label: 'Inizio' }, { value: 'anywhere', label: 'Ovunque' }] }], source: 'bridge' },
  { type: 'bridge.hotkey', category: 'Desktop Bridge', label: 'Tasto (pagina Bridge in primo piano)', match: { platform: 'bridge', type: 'hotkey' }, params: [{ key: 'key', label: 'Combinazione (es. ctrl+shift+F1)', kind: 'text', required: true }], source: 'bridge' },
  { type: 'bridge.gamepad', category: 'Desktop Bridge', label: 'Pulsante controller', match: { platform: 'bridge', type: 'gamepad' }, params: [{ key: 'button', label: 'Pulsante', kind: 'number' }], source: 'bridge' },
  { type: 'bridge.os_window_changed', category: 'Desktop Bridge', label: 'Finestra attiva cambiata (OS)', match: { platform: 'bridge', type: 'os.window_changed' }, params: [{ key: 'device', label: 'Dispositivo (vuoto = qualsiasi)', kind: 'text' }, { key: 'app', label: 'Applicazione contiene', kind: 'text' }, { key: 'title', label: 'Titolo contiene', kind: 'text' }], source: 'bridge' },
  { type: 'bridge.os_app_started', category: 'Desktop Bridge', label: 'Applicazione avviata (OS)', match: { platform: 'bridge', type: 'os.app_started' }, params: [{ key: 'device', label: 'Dispositivo (vuoto = qualsiasi)', kind: 'text' }, { key: 'app', label: 'Applicazione', kind: 'text' }], source: 'bridge' },
  { type: 'bridge.os_app_stopped', category: 'Desktop Bridge', label: 'Applicazione chiusa (OS)', match: { platform: 'bridge', type: 'os.app_stopped' }, params: [{ key: 'device', label: 'Dispositivo (vuoto = qualsiasi)', kind: 'text' }, { key: 'app', label: 'Applicazione', kind: 'text' }], source: 'bridge' },
  { type: 'bridge.os_idle', category: 'Desktop Bridge', label: 'Stato inattività PC (OS)', match: { platform: 'bridge', type: 'os.idle' }, params: [{ key: 'device', label: 'Dispositivo (vuoto = qualsiasi)', kind: 'text' }, { key: 'state', label: 'Stato', kind: 'select', options: [{ value: '', label: 'Qualsiasi' }, { value: 'idle', label: 'Inattivo' }, { value: 'active', label: 'Attivo' }] }], source: 'bridge' },
  { type: 'bridge.os_audio_changed', category: 'Desktop Bridge', label: 'Volume o muto cambiato (OS)', match: { platform: 'bridge', type: 'os.audio_changed' }, params: [{ key: 'device', label: 'Dispositivo (vuoto = qualsiasi)', kind: 'text' }], source: 'bridge' },
  { type: 'file_changed', category: 'File', label: 'File modificato (cartella file di StreamForge)', match: { platform: 'system', type: 'file_changed' }, params: [{ key: 'path', label: 'Percorso (relativo)', kind: 'text' }], source: 'core' },
];

// ---------------------------------------------------------------------------
// Catalogo delle sub-action
// ---------------------------------------------------------------------------

export interface SubActionDescriptor {
  type: string;
  category: string;
  label: string;
  params: ParamDef[];
  /** Contenitore: ha figli (e per If/Else un ramo "altrimenti"). */
  container?: 'children' | 'if';
  /** Richiede un'integrazione collegata per funzionare. */
  requires?: string;
  /**
   * Effetti fuori dall'esecuzione (vedi `subActionEffect`). Le integrazioni che registrano sub-action
   * proprie lo dichiarano; se manca, il nodo è trattato come "external".
   */
  effect?: SubActionEffect;
}

/**
 * Effetti di una sub-action, per prove e debug in modalità simulata:
 * - none: solo argomenti dell'esecuzione, logica, letture locali, attese;
 * - state: cambia dati di StreamForge (globali, contatori, punti, file, code, stato di azioni e trigger,
 *   esecuzioni accodate, eventi personalizzati);
 * - external: agisce o legge fuori (chat, Twitch, OBS, overlay, effetti, rete, Desktop Bridge).
 */
export type SubActionEffect = 'none' | 'state' | 'external';

const OPERATORS = [
  { value: 'eq', label: '=' },
  { value: 'ne', label: '≠' },
  { value: 'lt', label: '<' },
  { value: 'le', label: '≤' },
  { value: 'gt', label: '>' },
  { value: 'ge', label: '≥' },
  { value: 'contains', label: 'contiene' },
  { value: 'not_contains', label: 'non contiene' },
  { value: 'starts', label: 'inizia con' },
  { value: 'ends', label: 'finisce con' },
  { value: 'regex', label: 'regex' },
  { value: 'empty', label: 'è vuoto' },
  { value: 'not_empty', label: 'non è vuoto' },
  { value: 'exists', label: 'esiste' },
  { value: 'not_exists', label: 'non esiste' },
  { value: 'in_group', label: 'utente nel gruppo' },
  { value: 'has_role', label: 'utente ha il ruolo' },
];
export const CONDITION_OPERATORS = OPERATORS;

const CHAT_PLATFORM: ParamDef = { key: 'platform', label: 'Piattaforma', kind: 'select', options: [{ value: 'source', label: 'Quella dell’evento' }, { value: 'twitch', label: 'Twitch' }, { value: 'youtube', label: 'YouTube' }, { value: 'kick', label: 'Kick' }], default: 'source' };

export const SUBACTION_CATALOG: SubActionDescriptor[] = [
  // Logica
  { type: 'logic.if', category: 'Logica', label: 'Se / Altrimenti', container: 'if', params: [
    { key: 'left', label: 'Valore', kind: 'text', required: true, hint: 'Es. %user% o %amount%' },
    { key: 'op', label: 'Operatore', kind: 'select', options: OPERATORS, default: 'eq' },
    { key: 'right', label: 'Confronto', kind: 'text' },
    { key: 'ignoreCase', label: 'Ignora maiuscole', kind: 'bool', default: true },
  ] },
  { type: 'logic.while', category: 'Logica', label: 'Ripeti finché', container: 'children', params: [
    { key: 'left', label: 'Valore', kind: 'text', required: true },
    { key: 'op', label: 'Operatore', kind: 'select', options: OPERATORS.slice(0, 6), default: 'lt' },
    { key: 'right', label: 'Confronto', kind: 'text' },
    { key: 'maxIterations', label: 'Iterazioni massime', kind: 'number', default: 100, min: 1, max: 1000 },
  ] },
  { type: 'logic.repeat', category: 'Logica', label: 'Ripeti N volte', container: 'children', params: [{ key: 'count', label: 'Volte', kind: 'text', default: '3', hint: 'Numero o variabile; massimo 1000. %loopIndex% = iterazione' }] },
  { type: 'logic.group', category: 'Logica', label: 'Gruppo', container: 'children', params: [{ key: 'random', label: 'Esegui un solo figlio a caso (pesato)', kind: 'bool', default: false }, { key: 'concurrent', label: 'Esegui i figli in parallelo', kind: 'bool', default: false }] },
  { type: 'logic.switch', category: 'Logica', label: 'Scegli per valore', container: 'children', params: [{ key: 'value', label: 'Valore', kind: 'text', required: true, hint: 'Ogni figlio deve essere un "Caso"' }] },
  { type: 'logic.case', category: 'Logica', label: 'Caso', container: 'children', params: [{ key: 'match', label: 'Uguale a (vuoto = predefinito)', kind: 'text' }] },
  { type: 'logic.try', category: 'Logica', label: 'Prova / In caso di errore', container: 'if', params: [] },
  { type: 'logic.break', category: 'Logica', label: 'Interrompi azione', params: [] },
  { type: 'logic.loop_break', category: 'Logica', label: 'Esci dal ciclo', params: [] },
  { type: 'logic.loop_continue', category: 'Logica', label: 'Prossima iterazione', params: [] },
  { type: 'core.delay', category: 'Logica', label: 'Attendi', params: [{ key: 'ms', label: 'Millisecondi', kind: 'text', default: '1000' }, { key: 'maxMs', label: 'Fino a (casuale)', kind: 'text' }] },
  { type: 'core.fail', category: 'Logica', label: 'Genera errore', params: [{ key: 'message', label: 'Messaggio', kind: 'text', default: 'Errore' }] },
  // Argomenti e variabili
  { type: 'core.set_argument', category: 'Variabili', label: 'Imposta argomento', params: [{ key: 'name', label: 'Nome', kind: 'text', required: true }, { key: 'value', label: 'Valore', kind: 'text', hint: 'Supporta %variabili% e $math(...)$' }] },
  { type: 'core.random_number', category: 'Variabili', label: 'Numero casuale', params: [{ key: 'name', label: 'Variabile', kind: 'text', default: 'randomNumber' }, { key: 'min', label: 'Minimo', kind: 'text', default: '1' }, { key: 'max', label: 'Massimo', kind: 'text', default: '100' }] },
  { type: 'core.random_choice', category: 'Variabili', label: 'Scelta casuale da elenco', params: [{ key: 'name', label: 'Variabile', kind: 'text', default: 'choice' }, { key: 'options', label: 'Opzioni (una per riga)', kind: 'textarea' }] },
  { type: 'core.global_set', category: 'Variabili', label: 'Imposta variabile globale', params: [{ key: 'name', label: 'Nome', kind: 'text', required: true }, { key: 'value', label: 'Valore', kind: 'text' }, { key: 'persisted', label: 'Persistente (sopravvive ai riavvii)', kind: 'bool', default: true }, { key: 'operation', label: 'Operazione', kind: 'select', options: [{ value: 'set', label: 'Imposta' }, { value: 'add', label: 'Somma' }, { value: 'append', label: 'Accoda testo' }], default: 'set' }] },
  { type: 'core.global_get', category: 'Variabili', label: 'Leggi variabile globale', params: [{ key: 'name', label: 'Nome', kind: 'text', required: true }, { key: 'into', label: 'Nell’argomento', kind: 'text' }, { key: 'default', label: 'Valore predefinito', kind: 'text' }] },
  { type: 'core.global_delete', category: 'Variabili', label: 'Elimina variabile globale', params: [{ key: 'name', label: 'Nome', kind: 'text', required: true }] },
  { type: 'core.user_var_set', category: 'Variabili', label: 'Imposta variabile utente', params: [{ key: 'user', label: 'Utente', kind: 'text', default: '%userLogin%' }, { key: 'name', label: 'Nome', kind: 'text', required: true }, { key: 'value', label: 'Valore', kind: 'text' }, { key: 'operation', label: 'Operazione', kind: 'select', options: [{ value: 'set', label: 'Imposta' }, { value: 'add', label: 'Somma' }], default: 'set' }] },
  { type: 'core.user_var_get', category: 'Variabili', label: 'Leggi variabile utente', params: [{ key: 'user', label: 'Utente', kind: 'text', default: '%userLogin%' }, { key: 'name', label: 'Nome', kind: 'text', required: true }, { key: 'into', label: 'Nell’argomento', kind: 'text' }, { key: 'default', label: 'Predefinito', kind: 'text' }] },
  { type: 'core.clear_temp_globals', category: 'Variabili', label: 'Cancella globali non persistenti', params: [] },
  // Azioni e code
  { type: 'core.run_action', category: 'Azioni', label: 'Esegui azione', params: [{ key: 'actionId', label: 'Azione', kind: 'action', required: true }, { key: 'wait', label: 'Attendi la fine (subito, con gli stessi argomenti)', kind: 'bool', default: true }] },
  { type: 'core.call_macro', category: 'Azioni', label: 'Chiama macro', params: [{ key: 'macroId', label: 'Macro', kind: 'macro', required: true }, { key: 'inputs', label: 'Ingressi (JSON, con %variabili%)', kind: 'textarea', hint: 'Es. {"testo": "%user%"}' }, { key: 'prefix', label: 'Prefisso delle uscite', kind: 'text', default: '', hint: 'Le uscite della macro diventano argomenti con questo prefisso' }] },
  { type: 'core.set_action_state', category: 'Azioni', label: 'Abilita/disabilita azione', params: [{ key: 'actionId', label: 'Azione', kind: 'action', required: true }, { key: 'enabled', label: 'Abilitata', kind: 'bool', default: true }] },
  { type: 'core.set_trigger_state', category: 'Azioni', label: 'Abilita/disabilita trigger', params: [{ key: 'triggerId', label: 'Id trigger', kind: 'text', required: true }, { key: 'enabled', label: 'Abilitato', kind: 'bool', default: true }] },
  { type: 'core.set_command_state', category: 'Azioni', label: 'Abilita/disabilita comando', params: [{ key: 'commandId', label: 'Comando', kind: 'command', required: true }, { key: 'enabled', label: 'Abilitato', kind: 'bool', default: true }] },
  { type: 'core.set_timer_state', category: 'Azioni', label: 'Abilita/disabilita timer', params: [{ key: 'timerId', label: 'Timer', kind: 'timer', required: true }, { key: 'enabled', label: 'Abilitato', kind: 'bool', default: true }] },
  { type: 'queue.pause', category: 'Code', label: 'Metti in pausa / riprendi coda', params: [{ key: 'queueId', label: 'Coda', kind: 'queue', required: true }, { key: 'paused', label: 'In pausa', kind: 'bool', default: true }] },
  { type: 'queue.blocking', category: 'Code', label: 'Coda bloccante sì/no', params: [{ key: 'queueId', label: 'Coda', kind: 'queue', required: true }, { key: 'blocking', label: 'Bloccante', kind: 'bool', default: true }] },
  { type: 'queue.clear', category: 'Code', label: 'Svuota coda', params: [{ key: 'queueId', label: 'Coda', kind: 'queue', required: true }] },
  { type: 'queue.pending_count', category: 'Code', label: 'Azioni in attesa nella coda', params: [{ key: 'queueId', label: 'Coda', kind: 'queue', required: true }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'queuePending' }] },
  { type: 'core.trigger_custom_event', category: 'Azioni', label: 'Genera evento personalizzato', params: [{ key: 'name', label: 'Nome evento', kind: 'text', required: true }, { key: 'data', label: 'Dati (JSON, con %variabili%)', kind: 'textarea' }] },
  // Chat
  { type: 'chat.send', category: 'Chat', label: 'Invia messaggio in chat', requires: 'chat', params: [CHAT_PLATFORM, { key: 'message', label: 'Messaggio', kind: 'textarea', required: true }, { key: 'reply', label: 'Rispondi al messaggio originale', kind: 'bool', default: false }] },
  { type: 'chat.announce', category: 'Chat', label: 'Annuncio (Twitch)', requires: 'twitch', params: [{ key: 'message', label: 'Messaggio', kind: 'textarea', required: true }, { key: 'color', label: 'Colore', kind: 'select', options: ['primary', 'blue', 'green', 'orange', 'purple'].map((c) => ({ value: c, label: c })), default: 'primary' }] },
  { type: 'chat.shoutout', category: 'Chat', label: 'Shoutout (Twitch)', requires: 'twitch', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%targetUser%' }] },
  { type: 'chat.timeout', category: 'Moderazione', label: 'Timeout utente', requires: 'chat', params: [CHAT_PLATFORM, { key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'seconds', label: 'Secondi', kind: 'text', default: '60' }, { key: 'reason', label: 'Motivo', kind: 'text' }] },
  { type: 'chat.ban', category: 'Moderazione', label: 'Ban utente', requires: 'chat', params: [CHAT_PLATFORM, { key: 'user', label: 'Utente (login)', kind: 'text', required: true }, { key: 'reason', label: 'Motivo', kind: 'text' }] },
  { type: 'chat.unban', category: 'Moderazione', label: 'Revoca ban o timeout', requires: 'chat', params: [CHAT_PLATFORM, { key: 'user', label: 'Utente (login)', kind: 'text', required: true }] },
  { type: 'chat.warn', category: 'Moderazione', label: 'Avviso formale (Twitch)', requires: 'twitch', params: [CHAT_PLATFORM, { key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'reason', label: 'Motivo', kind: 'text', required: true }] },
  { type: 'chat.delete_message', category: 'Moderazione', label: 'Elimina messaggio', requires: 'chat', params: [CHAT_PLATFORM, { key: 'messageId', label: 'Id messaggio', kind: 'text', default: '%messageId%' }] },
  { type: 'community.add_points', category: 'Community', label: 'Assegna/togli punti (con registro)', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'amount', label: 'Punti (negativo = togli)', kind: 'text', default: '10' }, { key: 'reason', label: 'Motivo', kind: 'text' }, { key: 'once', label: 'Una sola volta per evento', kind: 'bool', default: true }] },
  { type: 'community.add_xp', category: 'Community', label: 'Assegna XP', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'amount', label: 'XP', kind: 'text', default: '10' }] },
  { type: 'community.get_profile', category: 'Community', label: 'Leggi profilo (punti, XP, livello)', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'into', label: 'Prefisso argomenti', kind: 'text', default: 'profile' }] },
  { type: 'community.buy', category: 'Community', label: 'Riscatta premio dello shop', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'item', label: 'Premio (nome o id)', kind: 'text', default: '%rawInput%' }] },
  // Inventario (Step 4.5.5, 0.4.0, D-68). Argomenti: give → itemOk/itemDuplicate/itemError/itemQuantity/inventoryItemName; use → useOk/useDuplicate/useError/itemQuantity;
  // transfer → itemTransferOk/itemTransferDuplicate/itemTransferError; get_inventory → <into>Text/Count/N/NQuantity; has_item → hasItem/itemQuantity.
  { type: 'community.give_item', category: 'Community', label: 'Assegna oggetto (inventario)', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'item', label: 'Oggetto (nome o id)', kind: 'text', required: true }, { key: 'quantity', label: 'Quantità (1–10000)', kind: 'text', default: '1' }, { key: 'expiresInSec', label: 'Scade dopo (secondi, vuoto = scadenza del catalogo)', kind: 'text' }, { key: 'reason', label: 'Motivo', kind: 'text' }] },
  { type: 'community.use_item', category: 'Community', label: 'Consuma oggetto (inventario)', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'item', label: 'Oggetto (nome o id)', kind: 'text', required: true }, { key: 'quantity', label: 'Quantità', kind: 'text', default: '1' }] },
  { type: 'community.transfer_item', category: 'Community', label: 'Trasferisci oggetto tra utenti', requires: 'community', params: [{ key: 'from', label: 'Da (login)', kind: 'text', default: '%userLogin%' }, { key: 'to', label: 'A (login)', kind: 'text', required: true }, { key: 'item', label: 'Oggetto (nome o id)', kind: 'text', required: true }, { key: 'quantity', label: 'Quantità (1–100)', kind: 'text', default: '1' }] },
  { type: 'community.get_inventory', category: 'Community', label: 'Leggi inventario', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'into', label: 'Prefisso argomenti', kind: 'text', default: 'inventory' }, { key: 'limit', label: 'Quanti (1–25)', kind: 'number', default: 10 }] },
  { type: 'community.has_item', category: 'Community', label: 'Controlla possesso di un oggetto', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'item', label: 'Oggetto (nome o id)', kind: 'text', required: true }, { key: 'quantity', label: 'Quantità', kind: 'text', default: '1' }] },
  // Comandi di chat dell'inventario (Step 4.5.7): usano l'identità autentica del mittente, mai un parametro. Argomenti: chatReply (testo ≤200 caratteri); chat_use → chatUseOk/chatUseDuplicate.
  { type: 'community.chat_inv', category: 'Community', label: 'Comando !inv: inventario del mittente', requires: 'community', params: [] },
  { type: 'community.chat_use', category: 'Community', label: 'Comando !use: consuma un oggetto del mittente', requires: 'community', params: [] },
  // Channel Points (Step 4.6.2b): nessun parametro, il riscatto è quello autentico che ha avviato l'esecuzione. Argomenti: channelRewardStatus
  // (delivered, already_delivered, not_applicable, rejected, temporary, configuration_error, conflict, unverified), channelRewardError, channelRewardItem, channelRewardQuantity.
  { type: 'community.channel_reward', category: 'Community', label: 'Consegna l’oggetto collegato alla ricompensa Channel Points (collegamenti non ancora attivabili)', requires: 'community', params: [] },
  { type: 'community.giveaway_enter', category: 'Community', label: 'Partecipa al giveaway aperto', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }] },
  { type: 'community.poll_vote', category: 'Community', label: 'Vota nel sondaggio aperto', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'option', label: 'Opzione (numero)', kind: 'text', default: '%input0%' }] },
  { type: 'community.game', category: 'Community', label: 'Gioco con punti virtuali (dadi, roulette)', requires: 'community', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'game', label: 'Gioco', kind: 'select', options: [{ value: 'dice', label: 'Dadi' }, { value: 'roulette', label: 'Roulette' }], default: 'dice' }, { key: 'bet', label: 'Puntata', kind: 'text', default: '%input0%' }, { key: 'choice', label: 'Scelta', kind: 'text', default: '%input1%' }] },
  { type: 'community.leaderboard', category: 'Community', label: 'Classifica (punti, XP)', requires: 'community', params: [{ key: 'by', label: 'Ordina per', kind: 'select', options: [{ value: 'points', label: 'Punti' }, { value: 'xp', label: 'XP' }], default: 'points' }, { key: 'limit', label: 'Quanti', kind: 'number', default: 5 }, { key: 'into', label: 'Prefisso argomenti', kind: 'text', default: 'top' }] },
  { type: 'soundboard.play', category: 'Soundboard', label: 'Riproduci suono della soundboard', requires: 'soundboard', params: [{ key: 'sound', label: 'Suono (nome o id)', kind: 'text', default: '%rawInput%' }, { key: 'checks', label: 'Applica cooldown, costo e permessi', kind: 'bool', default: true }, { key: 'charge', label: 'Addebita il costo in punti virtuali', kind: 'bool', default: true }] },
  { type: 'soundboard.play_pack', category: 'Soundboard', label: 'Suono casuale da un pacchetto', requires: 'soundboard', params: [{ key: 'pack', label: 'Pacchetto', kind: 'text', default: '%rawInput%' }, { key: 'checks', label: 'Applica cooldown, costo e permessi', kind: 'bool', default: true }] },
  { type: 'soundboard.kill', category: 'Soundboard', label: 'Kill switch della soundboard', requires: 'soundboard', params: [{ key: 'on', label: 'Attivo (blocca tutto)', kind: 'bool', default: true }] },
  { type: 'soundboard.mute_user', category: 'Soundboard', label: 'Silenzia un utente nella soundboard', requires: 'soundboard', params: [{ key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'muted', label: 'Silenziato', kind: 'bool', default: true }] },
  { type: 'creator.goal_get', category: 'Creator', label: 'Leggi obiettivo', requires: 'creator', params: [{ key: 'goal', label: 'Obiettivo (id o nome)', kind: 'text', required: true }, { key: 'into', label: 'Prefisso argomenti', kind: 'text', default: 'goal' }] },
  { type: 'creator.goal_adjust', category: 'Creator', label: 'Correggi obiettivo (+/−)', requires: 'creator', params: [{ key: 'goal', label: 'Obiettivo (id o nome)', kind: 'text', required: true }, { key: 'amount', label: 'Quantità (negativa = togli)', kind: 'text', default: '1' }] },
  { type: 'creator.goal_reset', category: 'Creator', label: 'Azzera obiettivo', requires: 'creator', params: [{ key: 'goal', label: 'Obiettivo (id o nome)', kind: 'text', required: true }] },
  { type: 'creator.now_playing_set', category: 'Creator', label: 'Imposta Now Playing', requires: 'creator', params: [{ key: 'title', label: 'Titolo', kind: 'text', required: true, default: '%title%' }, { key: 'artist', label: 'Artista', kind: 'text', default: '%artist%' }, { key: 'durationSec', label: 'Durata (s, 0 = sconosciuta)', kind: 'text', default: '0' }, { key: 'cover', label: 'Copertina (asset:<id> o URL https)', kind: 'text' }] },
  { type: 'creator.now_playing_clear', category: 'Creator', label: 'Cancella Now Playing', requires: 'creator', params: [] },
  { type: 'creator.top_supporters', category: 'Creator', label: 'Top supporter', requires: 'creator', params: [{ key: 'period', label: 'Periodo', kind: 'select', options: [{ value: 'stream', label: 'Live corrente' }, { value: 'week', label: '7 giorni' }, { value: 'month', label: '30 giorni' }, { value: 'all', label: 'Tutto (entro la conservazione)' }], default: 'stream' }, { key: 'limit', label: 'Quanti', kind: 'number', default: 3 }, { key: 'into', label: 'Prefisso argomenti', kind: 'text', default: 'supporter' }] },
  { type: 'moderation.set_trust', category: 'Moderazione', label: 'Imposta livello di fiducia', requires: 'moderation', params: [CHAT_PLATFORM, { key: 'user', label: 'Utente (login)', kind: 'text', default: '%userLogin%' }, { key: 'trust', label: 'Livello', kind: 'select', options: [{ value: 'normal', label: 'Normale' }, { value: 'trusted', label: 'Fidato' }, { value: 'exempt', label: 'Esente (whitelist)' }, { value: 'blocked', label: 'Bloccato (blacklist)' }], default: 'trusted' }] },
  { type: 'moderation.permit_link', category: 'Moderazione', label: 'Permetti un link per un po’', requires: 'moderation', params: [CHAT_PLATFORM, { key: 'user', label: 'Utente (login)', kind: 'text', default: '%targetUser%' }, { key: 'seconds', label: 'Secondi', kind: 'text', default: '60' }] },
  { type: 'moderation.reset_strikes', category: 'Moderazione', label: 'Azzera le infrazioni di un utente', requires: 'moderation', params: [CHAT_PLATFORM, { key: 'user', label: 'Utente (login)', kind: 'text', default: '%targetUser%' }] },
  // Twitch
  { type: 'twitch.set_title', category: 'Twitch', label: 'Imposta titolo live', requires: 'twitch', params: [{ key: 'title', label: 'Titolo', kind: 'text', required: true }] },
  { type: 'twitch.set_game', category: 'Twitch', label: 'Imposta categoria', requires: 'twitch', params: [{ key: 'game', label: 'Nome categoria', kind: 'text', required: true }] },
  { type: 'twitch.marker', category: 'Twitch', label: 'Crea marker', requires: 'twitch', params: [{ key: 'description', label: 'Descrizione', kind: 'text' }] },
  { type: 'twitch.clip', category: 'Twitch', label: 'Crea clip', requires: 'twitch', params: [] },
  { type: 'twitch.redemption_status', category: 'Twitch', label: 'Completa/rimborsa riscatto', requires: 'twitch', params: [{ key: 'status', label: 'Stato', kind: 'select', options: [{ value: 'FULFILLED', label: 'Completato' }, { value: 'CANCELED', label: 'Annullato (punti restituiti)' }], default: 'FULFILLED' }] },
  { type: 'twitch.reward_state', category: 'Twitch', label: 'Abilita/pausa ricompensa', requires: 'twitch', params: [{ key: 'rewardId', label: 'Id ricompensa', kind: 'text', required: true }, { key: 'enabled', label: 'Abilitata', kind: 'bool', default: true }, { key: 'paused', label: 'In pausa', kind: 'bool', default: false }] },
  // OBS
  { type: 'obs.set_scene', category: 'OBS Studio', label: 'Cambia scena', requires: 'obs', params: [{ key: 'scene', label: 'Scena', kind: 'text', required: true }] },
  { type: 'obs.source_visibility', category: 'OBS Studio', label: 'Mostra/nascondi sorgente', requires: 'obs', params: [{ key: 'scene', label: 'Scena', kind: 'text', required: true }, { key: 'source', label: 'Sorgente', kind: 'text', required: true }, { key: 'visible', label: 'Visibile', kind: 'select', options: [{ value: 'true', label: 'Mostra' }, { value: 'false', label: 'Nascondi' }, { value: 'toggle', label: 'Inverti' }], default: 'true' }] },
  { type: 'obs.filter_state', category: 'OBS Studio', label: 'Abilita/disabilita filtro', requires: 'obs', params: [{ key: 'source', label: 'Sorgente', kind: 'text', required: true }, { key: 'filter', label: 'Filtro', kind: 'text', required: true }, { key: 'enabled', label: 'Abilitato', kind: 'bool', default: true }] },
  { type: 'obs.mute', category: 'OBS Studio', label: 'Muto ingresso audio', requires: 'obs', params: [{ key: 'input', label: 'Ingresso', kind: 'text', required: true }, { key: 'muted', label: 'Stato', kind: 'select', options: [{ value: 'true', label: 'Muto' }, { value: 'false', label: 'Attivo' }, { value: 'toggle', label: 'Inverti' }], default: 'toggle' }] },
  { type: 'obs.text', category: 'OBS Studio', label: 'Imposta testo sorgente', requires: 'obs', params: [{ key: 'input', label: 'Sorgente testo', kind: 'text', required: true }, { key: 'text', label: 'Testo', kind: 'textarea' }] },
  { type: 'obs.browser_url', category: 'OBS Studio', label: 'Imposta URL Browser Source', requires: 'obs', params: [{ key: 'input', label: 'Browser Source', kind: 'text', required: true }, { key: 'url', label: 'URL', kind: 'text', required: true }] },
  { type: 'obs.media', category: 'OBS Studio', label: 'Controllo media', requires: 'obs', params: [{ key: 'input', label: 'Sorgente media', kind: 'text', required: true }, { key: 'action', label: 'Azione', kind: 'select', options: ['PLAY', 'PAUSE', 'STOP', 'RESTART', 'NEXT', 'PREVIOUS'].map((a) => ({ value: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${a}`, label: a })) }] },
  { type: 'obs.stream', category: 'OBS Studio', label: 'Avvia/ferma streaming', requires: 'obs', params: [{ key: 'state', label: 'Azione', kind: 'select', options: [{ value: 'start', label: 'Avvia' }, { value: 'stop', label: 'Ferma' }, { value: 'toggle', label: 'Inverti' }] }] },
  { type: 'obs.record', category: 'OBS Studio', label: 'Avvia/ferma registrazione', requires: 'obs', params: [{ key: 'state', label: 'Azione', kind: 'select', options: [{ value: 'start', label: 'Avvia' }, { value: 'stop', label: 'Ferma' }, { value: 'toggle', label: 'Inverti' }] }] },
  { type: 'obs.replay', category: 'OBS Studio', label: 'Salva replay buffer', requires: 'obs', params: [] },
  { type: 'obs.screenshot', category: 'OBS Studio', label: 'Screenshot sorgente (su disco del PC)', requires: 'obs', params: [{ key: 'source', label: 'Sorgente', kind: 'text', required: true }, { key: 'path', label: 'Percorso file sul PC', kind: 'text', required: true }] },
  { type: 'obs.get_scene', category: 'OBS Studio', label: 'Leggi scena attuale', requires: 'obs', params: [{ key: 'into', label: 'Nell’argomento', kind: 'text', default: 'obsScene' }] },
  { type: 'obs.raw', category: 'OBS Studio', label: 'Richiesta OBS WebSocket', requires: 'obs', params: [{ key: 'requestType', label: 'requestType', kind: 'text', required: true }, { key: 'requestData', label: 'requestData (JSON)', kind: 'textarea' }, { key: 'into', label: 'Risposta nell’argomento', kind: 'text' }] },
  // Overlay ed effetti
  { type: 'overlay.alert', category: 'Overlay', label: 'Mostra alert negli overlay', params: [{ key: 'overlayId', label: 'Overlay (vuoto = tutti)', kind: 'overlay' }, { key: 'title', label: 'Titolo', kind: 'text', default: '%user%' }, { key: 'message', label: 'Messaggio', kind: 'text' }, { key: 'alertType', label: 'Tipo', kind: 'text', default: 'custom' }] },
  { type: 'overlay.set_layer', category: 'Overlay', label: 'Mostra/nascondi livello overlay', params: [{ key: 'overlayId', label: 'Overlay', kind: 'overlay', required: true }, { key: 'layer', label: 'Nome livello', kind: 'text', required: true }, { key: 'visible', label: 'Visibile', kind: 'bool', default: true }] },
  { type: 'overlay.set_text', category: 'Overlay', label: 'Imposta testo livello overlay', params: [{ key: 'overlayId', label: 'Overlay', kind: 'overlay', required: true }, { key: 'layer', label: 'Nome livello', kind: 'text', required: true }, { key: 'text', label: 'Testo', kind: 'text' }] },
  { type: 'effects.play', category: 'Effetti interattivi', label: 'Riproduci effetto (GIF/suono)', params: [{ key: 'effectId', label: 'Effetto', kind: 'effect', required: true }, { key: 'priority', label: 'Priorità (0–100)', kind: 'number', default: 50 }] },
  { type: 'effects.play_random', category: 'Effetti interattivi', label: 'Riproduci GIF casuale da collezione', params: [{ key: 'collection', label: 'Collezione', kind: 'text', required: true }, { key: 'priority', label: 'Priorità', kind: 'number', default: 50 }] },
  { type: 'effects.search', category: 'Effetti interattivi', label: 'Cerca e riproduci GIF', params: [{ key: 'query', label: 'Ricerca', kind: 'text', default: '%rawInput%' }, { key: 'provider', label: 'Provider', kind: 'select', options: [{ value: 'giphy', label: 'GIPHY' }, { value: 'tenor', label: 'Tenor' }, { value: 'local', label: 'Libreria locale' }], default: 'giphy' }, { key: 'soundId', label: 'Suono (facoltativo)', kind: 'sound' }] },
  { type: 'effects.sound', category: 'Effetti interattivi', label: 'Riproduci suono', params: [{ key: 'soundId', label: 'Suono', kind: 'sound', required: true }, { key: 'volume', label: 'Volume (0–100)', kind: 'number', default: 80 }] },
  { type: 'effects.sound_pack', category: 'Effetti interattivi', label: 'Suono casuale da pacchetto', params: [{ key: 'pack', label: 'Pacchetto', kind: 'text', required: true }, { key: 'volume', label: 'Volume', kind: 'number', default: 80 }] },
  { type: 'effects.random', category: 'Effetti interattivi', label: 'Effetto casuale', params: [{ key: 'tag', label: 'Solo effetti con tag', kind: 'text' }] },
  { type: 'effects.stop', category: 'Effetti interattivi', label: 'Ferma effetto in corso', params: [] },
  { type: 'effects.stop_all', category: 'Effetti interattivi', label: 'Ferma tutti gli effetti', params: [] },
  { type: 'effects.clear_queue', category: 'Effetti interattivi', label: 'Svuota coda effetti', params: [] },
  { type: 'effects.pause', category: 'Effetti interattivi', label: 'Pausa/ripresa coda effetti', params: [{ key: 'paused', label: 'In pausa', kind: 'bool', default: true }] },
  { type: 'effects.set_volume', category: 'Effetti interattivi', label: 'Volume generale effetti', params: [{ key: 'volume', label: 'Volume (0–100)', kind: 'text', default: '80' }] },
  { type: 'effects.set_defaults', category: 'Effetti interattivi', label: 'Durata/priorità predefinite', params: [{ key: 'durationMs', label: 'Durata (ms)', kind: 'text' }, { key: 'priority', label: 'Priorità', kind: 'text' }] },
  { type: 'effects.queue_state', category: 'Effetti interattivi', label: 'Leggi stato coda effetti', params: [{ key: 'into', label: 'Prefisso argomenti', kind: 'text', default: 'effects' }] },
  // Contatori, citazioni, gruppi, punti
  { type: 'counter.update', category: 'Contatori', label: 'Aggiorna contatore', params: [{ key: 'name', label: 'Contatore', kind: 'counter', required: true }, { key: 'operation', label: 'Operazione', kind: 'select', options: [{ value: 'add', label: 'Somma' }, { value: 'set', label: 'Imposta' }, { value: 'reset', label: 'Azzera' }], default: 'add' }, { key: 'value', label: 'Valore', kind: 'text', default: '1' }] },
  { type: 'counter.get', category: 'Contatori', label: 'Leggi contatore', params: [{ key: 'name', label: 'Contatore', kind: 'counter', required: true }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'counter' }] },
  { type: 'quote.add', category: 'Citazioni', label: 'Aggiungi citazione', params: [{ key: 'text', label: 'Testo', kind: 'text', default: '%rawInput%' }, { key: 'author', label: 'Autore', kind: 'text', default: '%user%' }] },
  { type: 'quote.get', category: 'Citazioni', label: 'Leggi citazione', params: [{ key: 'number', label: 'Numero (vuoto = casuale)', kind: 'text', default: '%input0%' }] },
  { type: 'quote.delete', category: 'Citazioni', label: 'Elimina citazione', params: [{ key: 'number', label: 'Numero', kind: 'text', required: true }] },
  { type: 'quote.count', category: 'Citazioni', label: 'Numero di citazioni', params: [{ key: 'into', label: 'Nell’argomento', kind: 'text', default: 'quoteCount' }] },
  { type: 'group.add_user', category: 'Utenti e gruppi', label: 'Aggiungi utente al gruppo', params: [{ key: 'group', label: 'Gruppo', kind: 'group', required: true }, { key: 'user', label: 'Utente', kind: 'text', default: '%userLogin%' }] },
  { type: 'group.remove_user', category: 'Utenti e gruppi', label: 'Rimuovi utente dal gruppo', params: [{ key: 'group', label: 'Gruppo', kind: 'group', required: true }, { key: 'user', label: 'Utente', kind: 'text', default: '%userLogin%' }] },
  { type: 'group.clear', category: 'Utenti e gruppi', label: 'Svuota gruppo', params: [{ key: 'group', label: 'Gruppo', kind: 'group', required: true }] },
  { type: 'points.add', category: 'Punti', label: 'Assegna/togli punti', params: [{ key: 'user', label: 'Utente', kind: 'text', default: '%userLogin%' }, { key: 'amount', label: 'Punti (negativo = togli)', kind: 'text', default: '10' }] },
  { type: 'points.get', category: 'Punti', label: 'Leggi punti', params: [{ key: 'user', label: 'Utente', kind: 'text', default: '%userLogin%' }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'points' }] },
  { type: 'points.transfer', category: 'Punti', label: 'Trasferisci punti', params: [{ key: 'from', label: 'Da', kind: 'text', default: '%userLogin%' }, { key: 'to', label: 'A', kind: 'text', default: '%targetUser%' }, { key: 'amount', label: 'Punti', kind: 'text', default: '%input1%' }] },
  { type: 'points.leaderboard', category: 'Punti', label: 'Classifica punti', params: [{ key: 'limit', label: 'Posizioni', kind: 'number', default: 5 }, { key: 'into', label: 'Prefisso argomenti', kind: 'text', default: 'top' }] },
  { type: 'points.award_active', category: 'Punti', label: 'Punti a chi ha scritto di recente', params: [{ key: 'amount', label: 'Punti', kind: 'text', default: '5' }, { key: 'minutes', label: 'Attivi negli ultimi minuti', kind: 'number', default: 10 }] },
  // Rete e file
  { type: 'net.fetch', category: 'Rete', label: 'Richiesta HTTP', params: [{ key: 'url', label: 'URL', kind: 'text', required: true, hint: 'Solo http/https; gli indirizzi della rete locale sono bloccati salvo autorizzazione nelle impostazioni' }, { key: 'method', label: 'Metodo', kind: 'select', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ value: m, label: m })), default: 'GET' }, { key: 'body', label: 'Corpo', kind: 'textarea' }, { key: 'headers', label: 'Header (JSON)', kind: 'textarea' }, { key: 'into', label: 'Risposta nell’argomento', kind: 'text', default: 'response' }, { key: 'parseJson', label: 'Interpreta JSON (campi come %response.campo%)', kind: 'bool', default: true }] },
  { type: 'net.discord', category: 'Rete', label: 'Webhook Discord', params: [{ key: 'webhookUrl', label: 'URL webhook Discord', kind: 'text', required: true }, { key: 'content', label: 'Messaggio', kind: 'textarea', required: true }, { key: 'username', label: 'Nome mittente', kind: 'text' }] },
  { type: 'net.websocket_broadcast', category: 'Rete', label: 'Invia ai client WebSocket API', params: [{ key: 'name', label: 'Nome evento', kind: 'text', required: true }, { key: 'data', label: 'Dati (JSON)', kind: 'textarea' }] },
  { type: 'file.write', category: 'File', label: 'Scrivi su file', params: [{ key: 'path', label: 'File (nella cartella file di StreamForge)', kind: 'text', required: true }, { key: 'text', label: 'Testo', kind: 'textarea' }, { key: 'append', label: 'Accoda', kind: 'bool', default: true }] },
  { type: 'file.read_lines', category: 'File', label: 'Leggi righe da file', params: [{ key: 'path', label: 'File', kind: 'text', required: true }, { key: 'mode', label: 'Modalità', kind: 'select', options: [{ value: 'all', label: 'Tutte' }, { value: 'random', label: 'Riga casuale' }, { value: 'line', label: 'Riga specifica' }], default: 'random' }, { key: 'line', label: 'Numero riga', kind: 'text' }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'line' }] },
  { type: 'file.exists', category: 'File', label: 'Il file esiste?', params: [{ key: 'path', label: 'File', kind: 'text', required: true }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'fileExists' }] },
  // Varie
  { type: 'core.script', category: 'Script', label: 'Esegui script JavaScript', params: [
    { key: 'code', label: 'Codice', kind: 'code', required: true, default: '// args (o event): argomenti dell’esecuzione; globals: le globali leggibili; action: { id, name }\n// sf.setArg(nome, valore) · sf.setGlobal(nome, valore) · console.log(...)\nreturn null;', hint: 'JavaScript in sandbox: niente rete, file o processi. "return" salva il risultato.' },
    { key: 'into', label: 'Salva il risultato in', kind: 'text', default: 'scriptResult' },
    { key: 'readGlobals', label: 'Globali leggibili', kind: 'text', hint: 'Nomi separati da virgole. Solo queste sono visibili in "globals".' },
    { key: 'writeGlobals', label: 'Globali scrivibili', kind: 'text', hint: 'Nomi separati da virgole. sf.setGlobal su altri nomi fa fallire lo script.' },
    { key: 'persisted', label: 'Globali persistenti', kind: 'bool', default: true },
    { key: 'timeoutMs', label: 'Tempo massimo (ms)', kind: 'number', default: 1000, min: 10, max: 10000 },
  ] },
  { type: 'core.log', category: 'Varie', label: 'Scrivi nel log', params: [{ key: 'message', label: 'Messaggio', kind: 'text', required: true }, { key: 'level', label: 'Livello', kind: 'select', options: ['info', 'warn', 'error'].map((l) => ({ value: l, label: l })), default: 'info' }] },
  { type: 'core.comment', category: 'Varie', label: 'Commento', params: [{ key: 'text', label: 'Testo', kind: 'textarea' }] },
  { type: 'bridge.notify', category: 'Desktop Bridge', label: 'Notifica sul PC (Bridge)', requires: 'bridge', params: [{ key: 'title', label: 'Titolo', kind: 'text', required: true }, { key: 'body', label: 'Testo', kind: 'text' }] },
  { type: 'bridge.midi_out', category: 'Desktop Bridge', label: 'Invia MIDI (Bridge)', requires: 'bridge', params: [{ key: 'command', label: 'Status byte (es. 144)', kind: 'number', required: true }, { key: 'data1', label: 'Data 1', kind: 'number' }, { key: 'data2', label: 'Data 2', kind: 'number' }] },
  { type: 'bridge.speak', category: 'Desktop Bridge', label: 'Sintesi vocale (Bridge)', requires: 'bridge', params: [{ key: 'text', label: 'Testo', kind: 'textarea', required: true }, { key: 'lang', label: 'Lingua', kind: 'text', default: 'it-IT' }] },
  { type: 'bridge.app_launch', category: 'Desktop Bridge', label: 'Avvia app da allowlist (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (id o nome, vuoto = automatico)', kind: 'text' }, { key: 'appId', label: 'Id app nella allowlist', kind: 'text', required: true }] },
  { type: 'bridge.app_close', category: 'Desktop Bridge', label: 'Chiudi app da allowlist (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (id o nome, vuoto = automatico)', kind: 'text' }, { key: 'appId', label: 'Id app nella allowlist', kind: 'text', required: true }] },
  { type: 'bridge.audio_get_volume', category: 'Desktop Bridge', label: 'Leggi volume PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'audioDevice', label: 'Dispositivo audio (opzionale)', kind: 'text' }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'bridgeAudio' }] },
  { type: 'bridge.audio_set_volume', category: 'Desktop Bridge', label: 'Imposta volume PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'volume', label: 'Volume (0–100)', kind: 'text', default: '50', required: true }, { key: 'audioDevice', label: 'Dispositivo audio (opzionale)', kind: 'text' }] },
  { type: 'bridge.audio_mute', category: 'Desktop Bridge', label: 'Muto audio PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'muted', label: 'Stato', kind: 'select', options: [{ value: 'toggle', label: 'Inverti' }, { value: 'true', label: 'Muto' }, { value: 'false', label: 'Attivo' }], default: 'toggle' }, { key: 'audioDevice', label: 'Dispositivo audio (opzionale)', kind: 'text' }] },
  { type: 'bridge.audio_list_devices', category: 'Desktop Bridge', label: 'Elenca dispositivi audio PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'bridgeAudioDevices' }] },
  { type: 'bridge.audio_set_device', category: 'Desktop Bridge', label: 'Imposta dispositivo audio PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'audioDevice', label: 'Id o nome dispositivo audio', kind: 'text', required: true }] },
  { type: 'bridge.window_active', category: 'Desktop Bridge', label: 'Leggi finestra attiva PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'bridgeWindow' }] },
  { type: 'bridge.window_list', category: 'Desktop Bridge', label: 'Elenca finestre aperte PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'into', label: 'Nell’argomento', kind: 'text', default: 'bridgeWindows' }] },
  { type: 'bridge.window_focus', category: 'Desktop Bridge', label: 'Porta finestra in primo piano (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'windowId', label: 'Id finestra (opzionale)', kind: 'text' }, { key: 'app', label: 'Applicazione (opzionale)', kind: 'text' }, { key: 'title', label: 'Titolo (opzionale)', kind: 'text' }] },
  { type: 'bridge.media_control', category: 'Desktop Bridge', label: 'Controllo media PC (Bridge)', requires: 'bridge', params: [{ key: 'device', label: 'Dispositivo (vuoto = automatico)', kind: 'text' }, { key: 'action', label: 'Azione', kind: 'select', options: [{ value: 'play_pause', label: 'Play / Pausa' }, { value: 'next', label: 'Traccia successiva' }, { value: 'previous', label: 'Traccia precedente' }, { value: 'stop', label: 'Stop' }], default: 'play_pause' }] },
];

export function triggerDescriptor(type: string): TriggerDescriptor | undefined {
  return TRIGGER_CATALOG.find((t) => t.type === type);
}

export function subActionDescriptor(type: string): SubActionDescriptor | undefined {
  return SUBACTION_CATALOG.find((s) => s.type === type);
}

const EFFECT_NONE = new Set([
  'logic.if', 'logic.while', 'logic.repeat', 'logic.group', 'logic.switch', 'logic.case', 'logic.try', 'logic.break', 'logic.loop_break', 'logic.loop_continue',
  'core.delay', 'core.fail', 'core.set_argument', 'core.random_number', 'core.random_choice', 'core.global_get', 'core.user_var_get', 'core.call_macro',
  'queue.pending_count', 'counter.get', 'quote.get', 'quote.count', 'points.get', 'points.leaderboard', 'community.get_profile', 'community.leaderboard', 'community.get_inventory', 'community.has_item', 'community.chat_inv', 'creator.goal_get', 'creator.top_supporters', 'file.read_lines', 'file.exists', 'core.log', 'core.comment',
]);
const EFFECT_STATE = new Set([
  'core.global_set', 'core.global_delete', 'core.user_var_set', 'core.clear_temp_globals',
  'core.set_action_state', 'core.set_trigger_state', 'core.set_command_state', 'core.set_timer_state', 'core.trigger_custom_event',
  'queue.pause', 'queue.blocking', 'queue.clear', 'counter.update', 'quote.add', 'quote.delete', 'group.add_user', 'group.remove_user', 'group.clear',
  'points.add', 'points.transfer', 'points.award_active', 'file.write',
  'moderation.set_trust', 'moderation.permit_link', 'moderation.reset_strikes',
  'community.add_points', 'community.add_xp', 'community.buy', 'community.give_item', 'community.use_item', 'community.chat_use', 'community.transfer_item', 'community.channel_reward', 'community.giveaway_enter', 'community.poll_vote', 'community.game',
  'soundboard.kill', 'soundboard.mute_user',
  'creator.goal_adjust', 'creator.goal_reset', 'creator.now_playing_set', 'creator.now_playing_clear',
]);

/**
 * Effetto di un nodo. "Esegui azione" in linea non ha effetti propri (i suoi nodi sono valutati uno
 * per uno); senza attesa accoda un'esecuzione in una coda live, quindi cambia lo stato.
 * Tipi sconosciuti (integrazioni senza dichiarazione): "external", per prudenza.
 */
export function subActionEffect(type: string, params: Record<string, unknown> = {}, descriptor?: SubActionDescriptor): SubActionEffect {
  if (type === 'core.run_action') return params.wait === false ? 'state' : 'none';
  // Uno script cambia lo stato solo se può scrivere variabili globali; gli argomenti restano nell'esecuzione.
  if (type === 'core.script') return typeof params.writeGlobals === 'string' && params.writeGlobals.trim() ? 'state' : 'none';
  if (EFFECT_NONE.has(type)) return 'none';
  if (EFFECT_STATE.has(type)) return 'state';
  return (descriptor ?? subActionDescriptor(type))?.effect ?? 'external';
}

export const DEFAULT_QUEUE_ID = 'default';

export const USER_ROLES = ['broadcaster', 'moderator', 'vip', 'subscriber', 'viewer'] as const;
