import { describe, expect, it } from 'vitest';
import { SUBACTION_CATALOG, subActionEffect } from '../src/index.ts';

// Classificazione degli effetti usata da Prova e Debug in modalità simulata: un errore qui farebbe
// eseguire davvero un'azione esterna durante una prova.
describe('effetti delle sub-action', () => {
  const EXTERNAL = ['Chat', 'Moderazione', 'Twitch', 'OBS Studio', 'Overlay', 'Effetti interattivi', 'Rete', 'Desktop Bridge'];

  it('ogni nodo di chat, Twitch, OBS, overlay, effetti, rete e Desktop Bridge è esterno', () => {
    for (const d of SUBACTION_CATALOG.filter((x) => EXTERNAL.includes(x.category) && !x.type.startsWith('moderation.'))) expect(subActionEffect(d.type), d.type).toBe('external');
  });

  it('M3: le azioni di moderazione sulla piattaforma sono esterne; fiducia, permessi e infrazioni sono stato di StreamForge', () => {
    for (const t of ['chat.timeout', 'chat.ban', 'chat.unban', 'chat.warn', 'chat.delete_message']) expect(subActionEffect(t), t).toBe('external');
    const mod = SUBACTION_CATALOG.filter((d) => d.type.startsWith('moderation.')).map((d) => d.type);
    expect(mod.sort()).toEqual(['moderation.permit_link', 'moderation.reset_strikes', 'moderation.set_trust']);
    for (const t of mod) expect(subActionEffect(t), t).toBe('state');
  });

  it('solo logica, argomenti, letture locali, attese e commenti sono senza effetti', () => {
    const none = SUBACTION_CATALOG.filter((d) => subActionEffect(d.type) === 'none').map((d) => d.type);
    for (const t of none) expect(t, t).toMatch(/^(logic\.|core\.(delay|fail|script|set_argument|random_number|random_choice|global_get|user_var_get|call_macro|run_action|log|comment)$|queue\.pending_count$|counter\.get$|quote\.(get|count)$|points\.(get|leaderboard)$|community\.(get_profile|leaderboard|get_inventory|has_item|chat_inv)$|creator\.(goal_get|top_supporters)$|file\.(read_lines|exists)$)/);
    expect(none.some((t) => /set$|update|add|delete|clear|write|pause|send/.test(t) && !t.startsWith('logic.'))).toBe(false);
  });

  it('M5: le sotto-azioni Creator che cambiano obiettivi o Now Playing sono stato di StreamForge', () => {
    for (const t of ['creator.goal_adjust', 'creator.goal_reset', 'creator.now_playing_set', 'creator.now_playing_clear']) expect(subActionEffect(t), t).toBe('state');
    for (const t of ['creator.goal_get', 'creator.top_supporters']) expect(subActionEffect(t), t).toBe('none');
  });

  it('fase 1: lo script senza globali scrivibili è senza effetti; con globali scrivibili è stato', () => {
    expect(subActionEffect('core.script', { writeGlobals: '' })).toBe('none');
    expect(subActionEffect('core.script', { writeGlobals: 'contatore' })).toBe('state');
  });

  it('"Esegui azione" senza attesa accoda in una coda live: è un effetto di stato', () => {
    expect(subActionEffect('core.run_action', { wait: true })).toBe('none');
    expect(subActionEffect('core.run_action', { wait: false })).toBe('state');
  });

  it('tipi sconosciuti o senza dichiarazione: esterni; la dichiarazione dell’integrazione vale', () => {
    expect(subActionEffect('plugin.qualcosa')).toBe('external');
    expect(subActionEffect('plugin.puro', {}, { type: 'plugin.puro', category: 'X', label: 'X', params: [], effect: 'none' })).toBe('none');
  });
});
