import type { Capability } from '@streamforge/shared';

/**
 * Politica dei permessi delle API della dashboard: ogni rotta `/api/v1/*` protetta richiede una
 * capability, decisa qui in un solo posto (prefisso + metodo) invece che rotta per rotta.
 *
 * Regola di sicurezza: una rotta non descritta qui richiede `security:manage` (solo il
 * proprietario). Un test verifica che nessuna rotta registrata ricada in questo caso.
 */

type Rule = { prefix: string; read: Capability; write: Capability; match?: RegExp };

// Ordine: dal più specifico al più generico (vince la prima regola che corrisponde).
const RULES: Rule[] = [
  { prefix: '/api/v1/auth/users', read: 'users:manage', write: 'users:manage' },
  { prefix: '/api/v1/auth/', read: 'dashboard:read', write: 'dashboard:read' },
  { prefix: '/api/v1/automation/actions/', match: /\/(run|debug)$/, read: 'automation:run', write: 'automation:run' },
  { prefix: '/api/v1/automation/debug', read: 'automation:run', write: 'automation:run' },
  { prefix: '/api/v1/automation/runs', read: 'automation:read', write: 'automation:run' },
  { prefix: '/api/v1/automation/export', read: 'content:transfer', write: 'content:transfer' },
  { prefix: '/api/v1/automation/import', read: 'content:transfer', write: 'content:transfer' },
  { prefix: '/api/v1/automation/', read: 'automation:read', write: 'automation:write' },
  { prefix: '/api/v1/backup', read: 'security:manage', write: 'security:manage' },
  { prefix: '/api/v1/security', read: 'security:manage', write: 'security:manage' },
  { prefix: '/api/v1/bridge/', read: 'bridge:use', write: 'bridge:use' },
  // Recupero dopo un ripristino (Step 4.6.3, D-88): si legge con il permesso dell'elemento, si rilascia con community:adjust. Le rotte
  // di esecuzioni e consegne chiedono in più il permesso di scrittura dell'elemento (`guards.can`).
  { prefix: '/api/v1/recovery/runs', read: 'automation:read', write: 'community:adjust' },
  { prefix: '/api/v1/recovery/deliveries', read: 'events:read', write: 'community:adjust' },
  { prefix: '/api/v1/recovery', read: 'community:read', write: 'community:adjust' },
  { prefix: '/api/v1/chat/', read: 'chat:read', write: 'chat:moderate' },
  { prefix: '/api/v1/moderation/test', read: 'chat:read', write: 'chat:read' },
  { prefix: '/api/v1/moderation/settings', read: 'chat:read', write: 'moderation:write' },
  { prefix: '/api/v1/moderation/rules', read: 'chat:read', write: 'moderation:write' },
  { prefix: '/api/v1/moderation', read: 'chat:read', write: 'chat:moderate' },
  { prefix: '/api/v1/community/ledger', read: 'community:read', write: 'community:adjust' },
  { prefix: '/api/v1/community/profiles/', match: /\/(adjust|badges\/:id)$/, read: 'community:read', write: 'community:adjust' },
  { prefix: '/api/v1/community/redemptions', read: 'community:read', write: 'community:operate' },
  { prefix: '/api/v1/community/giveaways', read: 'community:read', write: 'community:operate' },
  { prefix: '/api/v1/community/polls', read: 'community:read', write: 'community:operate' },
  { prefix: '/api/v1/community', read: 'community:read', write: 'community:write' },
  { prefix: '/api/v1/creator/goals/', match: /\/(adjust|reset)$/, read: 'creator:read', write: 'creator:operate' },
  { prefix: '/api/v1/creator/now-playing', read: 'creator:read', write: 'creator:operate' },
  { prefix: '/api/v1/creator', read: 'creator:read', write: 'creator:write' },
  { prefix: '/api/v1/soundboard/remote', read: 'soundboard:remote', write: 'soundboard:remote' },
  { prefix: '/api/v1/soundboard/sounds/', match: /\/play$/, read: 'soundboard:control', write: 'soundboard:control' },
  { prefix: '/api/v1/soundboard/control/', read: 'soundboard:control', write: 'soundboard:control' },
  { prefix: '/api/v1/soundboard/users/', read: 'soundboard:read', write: 'soundboard:control' },
  { prefix: '/api/v1/soundboard', read: 'soundboard:read', write: 'soundboard:write' },
  { prefix: '/api/v1/effects/queue', read: 'effects:read', write: 'effects:control' },
  { prefix: '/api/v1/effects/', match: /\/test$/, read: 'effects:control', write: 'effects:control' },
  { prefix: '/api/v1/effects', read: 'effects:read', write: 'effects:write' },
  { prefix: '/api/v1/events', read: 'events:read', write: 'events:write' },
  { prefix: '/api/v1/extapi/', read: 'extapi:manage', write: 'extapi:manage' },
  { prefix: '/api/v1/integrations', read: 'integrations:read', write: 'integrations:write' },
  { prefix: '/api/v1/overlays', read: 'overlays:read', write: 'overlays:write' },
  { prefix: '/api/v1/studio/export', read: 'content:transfer', write: 'content:transfer' },
  { prefix: '/api/v1/studio/overlays/', match: /\/export-code\//, read: 'content:transfer', write: 'content:transfer' },
  { prefix: '/api/v1/studio/overlays/', match: /\/test$/, read: 'overlays:read', write: 'events:write' },
  { prefix: '/api/v1/studio/overlays/', match: /\/control$/, read: 'overlays:read', write: 'events:write' },
  { prefix: '/api/v1/studio/', read: 'overlays:read', write: 'overlays:write' },
  { prefix: '/api/v1/system/modules', read: 'dashboard:read', write: 'system:modules' },
  { prefix: '/api/v1/system/', read: 'system:read', write: 'system:modules' },
];

export const FALLBACK_CAPABILITY: Capability = 'security:manage';

const cache = new Map<string, Capability | null>();

/** Capability per metodo + URL della rotta (pattern di Fastify, per esempio `/api/v1/effects/items/:id`). */
export function capabilityFor(method: string, routeUrl: string): Capability | null {
  const key = `${method} ${routeUrl}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
  let cap: Capability | null = null;
  for (const r of RULES) {
    if (!routeUrl.startsWith(r.prefix)) continue;
    if (r.match && !r.match.test(routeUrl)) continue;
    cap = write ? r.write : r.read;
    break;
  }
  cache.set(key, cap);
  return cap;
}
