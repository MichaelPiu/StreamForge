import type { Connector } from '../core/integrations.ts';
import type { AppContext } from '../app-context.ts';

/**
 * Punto unico in cui le integrazioni vengono collegate all'applicazione.
 * Aggiungere una piattaforma = creare `src/integrations/<id>/` che esporta un
 * `Connector` e aggiungerlo a questo elenco. Il Core non cambia.
 *
 * Sprint 1: elenco volutamente vuoto. Twitch, OBS, YouTube, ecc. arrivano dallo
 * Sprint 2 in poi, e saranno dichiarate funzionanti solo dopo test reali.
 */
export function createConnectors(_ctx: AppContext): Connector[] {
  return [];
}
