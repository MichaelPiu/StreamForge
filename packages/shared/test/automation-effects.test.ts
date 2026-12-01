import { describe, expect, it } from 'vitest';
import { SUBACTION_CATALOG, subActionEffect } from '../src/index.ts';

// Classificazione degli effetti usata da Prova e Debug in modalità simulata: un errore qui farebbe
// eseguire davvero un'azione esterna durante una prova.
describe('effetti delle sub-action', () => {
  const EXTERNAL = ['Chat', 'Moderazione', 'Twitch', 'OBS Studio', 'Overlay', 'Effetti interattivi', 'Rete', 'Desktop Bridge'];

  it('ogni nodo di chat, Twitch, OBS, overlay, effetti, rete e Desktop Bridge è esterno', () => {
    for (const d of SUBACTION_CATALOG.filter((x) => EXTERNAL.includes(x.category))) expect(subActionEffect(d.type), d.type).toBe('external');
  });

  it('solo logica, argomenti, letture locali, attese e commenti sono senza effetti', () => {
    const none = SUBACTION_CATALOG.filter((d) => subActionEffect(d.type) === 'none').map((d) => d.type);
    for (const t of none) expect(t, t).toMatch(/^(logic\.|core\.(delay|fail|set_argument|random_number|random_choice|global_get|user_var_get|call_macro|run_action|log|comment)$|queue\.pending_count$|counter\.get$|quote\.(get|count)$|points\.(get|leaderboard)$|file\.(read_lines|exists)$)/);
    expect(none.some((t) => /set$|update|add|delete|clear|write|pause|send/.test(t) && !t.startsWith('logic.'))).toBe(false);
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
