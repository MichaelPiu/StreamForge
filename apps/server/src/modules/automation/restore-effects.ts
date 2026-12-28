/**
 * Che cosa può fare un'esecuzione ripresa da un backup (contrassegno `__restored`, D-93, F4; decisioni E4-2 ed E4-11).
 *
 * Ogni tipo di sotto-azione ha qui una classe esplicita. Un tipo assente è `unknown` e si blocca come uno vietato: aggiungerne uno al
 * catalogo, o registrarlo da un modulo, non lo autorizza. La classe dice solo che cosa vale per D-93, non che ripetere il nodo sia innocuo.
 */
export type RestoreEffect = 'forbidden' | 'composition' | 'ordinary' | 'unknown';

const FORBIDDEN = [
  // Consegnano o aggiornano un riscatto dei Punti Canale.
  'community.channel_reward',
  'twitch.redemption_status',
  // Accende, spegne o mette in pausa una ricompensa dei Punti Canale.
  'twitch.reward_state',
  // Avviano altro lavoro, o lo determinano con codice scelto dall'utente.
  'core.script',
  'core.trigger_custom_event',
  'community.buy',
  // Richieste e programmi arbitrari: da qui non si può dire che cosa raggiungano (Twitch o la nostra API compresi).
  'net.fetch',
  'obs.browser_url',
  'obs.raw',
  'bridge.app_launch',
];

/** Decidono quali nodi eseguire: ognuno di quelli raggiunti si controlla a sua volta. */
const COMPOSITION = [
  'logic.if',
  'logic.while',
  'logic.repeat',
  'logic.group',
  'logic.switch',
  'logic.case',
  'logic.try',
  'logic.break',
  'logic.loop_break',
  'logic.loop_continue',
  'core.run_action',
  'core.call_macro',
];

const ORDINARY = `
  core.delay core.fail core.log core.comment core.set_argument core.random_number core.random_choice
  core.global_get core.global_set core.global_delete core.clear_temp_globals core.user_var_get core.user_var_set
  core.set_action_state core.set_trigger_state core.set_command_state core.set_timer_state
  queue.pending_count queue.pause queue.blocking queue.clear
  counter.get counter.update quote.get quote.count quote.add quote.delete group.add_user group.remove_user group.clear
  points.get points.leaderboard points.add points.transfer points.award_active
  file.read_lines file.exists file.write
  community.get_profile community.get_inventory community.has_item community.chat_inv community.leaderboard
  community.add_points community.add_xp community.give_item community.use_item community.transfer_item community.chat_use
  community.giveaway_enter community.poll_vote community.game
  creator.goal_get creator.top_supporters creator.goal_adjust creator.goal_reset creator.now_playing_set creator.now_playing_clear
  moderation.set_trust moderation.permit_link moderation.reset_strikes
  chat.send chat.announce chat.shoutout chat.timeout chat.ban chat.unban chat.warn chat.delete_message
  twitch.set_title twitch.set_game twitch.marker twitch.clip
  soundboard.play soundboard.play_pack soundboard.kill soundboard.mute_user
  overlay.alert overlay.set_layer overlay.set_text
  effects.play effects.play_random effects.search effects.sound effects.sound_pack effects.random effects.stop effects.stop_all
  effects.clear_queue effects.pause effects.set_volume effects.set_defaults effects.queue_state
  obs.set_scene obs.get_scene obs.source_visibility obs.filter_state obs.mute obs.text obs.media obs.stream obs.record obs.replay obs.screenshot
  net.discord net.websocket_broadcast
  bridge.notify bridge.midi_out bridge.speak bridge.app_close bridge.audio_get_volume bridge.audio_set_volume bridge.audio_mute
  bridge.audio_list_devices bridge.audio_set_device bridge.window_active bridge.window_list bridge.window_focus bridge.media_control
`;

const CLASSES: ReadonlyMap<string, RestoreEffect> = new Map<string, RestoreEffect>([
  ...FORBIDDEN.map((t) => [t, 'forbidden'] as const),
  ...COMPOSITION.map((t) => [t, 'composition'] as const),
  ...ORDINARY.trim().split(/\s+/).map((t) => [t, 'ordinary'] as const),
]);

export const restoreEffect = (type: string): RestoreEffect => CLASSES.get(type) ?? 'unknown';

/** Il nodo che sta per partire va fermato, se l'esecuzione è ripresa da un backup? */
export function blockedAfterRestore(type: string): boolean {
  const e = restoreEffect(type);
  return e !== 'ordinary' && e !== 'composition';
}

/**
 * Ferma l'intera esecuzione. Non è un errore del nodo: il motore interrompe anche il segnale dell'esecuzione, quindi né «continua in caso
 * di errore» né «Prova» lo intercettano, e l'esito è `interrupted`, senza nuovi tentativi.
 */
export class RestoreBlock extends Error {
  constructor(type: string) {
    super(`Fermata: un’esecuzione ripresa da un backup non può eseguire «${type.slice(0, 80)}»`);
    this.name = 'RestoreBlock';
  }
}

/** Trovata in corso all'avvio: che cosa avesse già fatto non si può sapere. */
export const INTERRUPTED_AFTER_RESTORE = 'Interrotta dal riavvio del server e non ripresa: era ripresa da un backup e non si può stabilire che cosa avesse già fatto';

/** Fermata dall'arresto ordinato del server prima di finire (E4-16): la traccia dice che cosa aveva già fatto. */
export const STOPPED_AFTER_RESTORE = 'Interrotta dall’arresto del server e non ripresa: era ripresa da un backup';
