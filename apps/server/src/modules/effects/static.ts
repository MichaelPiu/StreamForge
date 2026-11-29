import type { AppContext } from '../../app-context.ts';

/**
 * Parte del modulo Effetti che resta attiva anche quando il modulo è disattivato:
 * il campo cifrato delle chiavi GIPHY/Tenor deve partecipare a rotazione e reset delle chiavi
 * di cifratura, altrimenti riattivando il modulo le chiavi salvate diventerebbero illeggibili.
 */
export const effectsKeyAad = (id: string) => `effect_provider_keys:value:${id}`;

export function registerEffectsStatic(ctx: AppContext): void {
  ctx.keys.registerField({
    name: 'chiave API GIF',
    table: 'effect_provider_keys',
    idColumn: 'id',
    column: 'value_enc',
    aad: effectsKeyAad,
    onReset: () => ctx.db.run('DELETE FROM effect_provider_keys').changes,
  });
}
