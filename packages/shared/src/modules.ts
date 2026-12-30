/**
 * Moduli di StreamForge e permessi granulari (capability).
 *
 * Condiviso tra server e dashboard: la dashboard mostra solo le pagine dei moduli attivi e
 * delle capability del ruolo; il server applica le stesse regole a ogni richiesta.
 */

export type ModuleKind = 'core' | 'optional';

export interface ModuleInfo {
  id: string;
  title: string;
  description: string;
  kind: ModuleKind;
  /** Stato predefinito per i moduli opzionali (true = come nella 0.2.0, nessuna regressione all'aggiornamento). */
  defaultEnabled: boolean;
  dependsOn: string[];
}

export const MODULES: readonly ModuleInfo[] = [
  { id: 'automation', title: 'Automation Center', description: 'Azioni, trigger, comandi, timer, variabili e cronologia.', kind: 'core', defaultEnabled: true, dependsOn: [] },
  { id: 'studio', title: 'Overlay Studio e alert', description: 'Overlay, template, editor e Browser Source.', kind: 'core', defaultEnabled: true, dependsOn: [] },
  { id: 'chat', title: 'Chat ed eventi', description: 'Eventi in tempo reale, chat e cronologia.', kind: 'core', defaultEnabled: true, dependsOn: [] },
  { id: 'effects', title: 'Effetti interattivi', description: 'GIF e suoni attivati da chat, punti canale e automazioni (GIPHY, Tenor, libreria locale).', kind: 'optional', defaultEnabled: true, dependsOn: [] },
  { id: 'extapi', title: 'Plugin e API esterna', description: 'API con chiavi per Stream Deck, Touch Portal e programmi esterni; webhook in entrata.', kind: 'optional', defaultEnabled: true, dependsOn: [] },
  { id: 'moderation', title: 'Moderazione', description: 'Filtri della chat, livelli di fiducia, registro e azioni di moderazione. Parte in modalità osservazione.', kind: 'optional', defaultEnabled: true, dependsOn: [] },
  { id: 'community', title: 'Community', description: 'Punti virtuali, XP, livelli, badge, quest, shop, classifiche, giveaway, sondaggi e giochi (solo punti virtuali, nessun valore in denaro).', kind: 'optional', defaultEnabled: false, dependsOn: [] },
  { id: 'soundboard', title: 'Soundboard', description: 'Suoni da chat, pulsanti, punti canale e soundboard web (spenta per impostazione predefinita), con cooldown, code e kill switch.', kind: 'optional', defaultEnabled: false, dependsOn: ['effects'] },
  { id: 'creator', title: 'Creator Tools', description: 'Goal Studio, top supporter, Now Playing e profilo del creator. Nessun pagamento e nessuna pagina pubblica.', kind: 'optional', defaultEnabled: false, dependsOn: [] },
  { id: 'twitch', title: 'Twitch', description: 'Collegamento all’account Twitch (EventSub, chat, punti canale).', kind: 'optional', defaultEnabled: true, dependsOn: [] },
  { id: 'youtube', title: 'YouTube', description: 'Chat e moderazione delle live YouTube (progetto Google Cloud dell’utente, quota giornaliera).', kind: 'optional', defaultEnabled: false, dependsOn: [] },
  { id: 'obs', title: 'OBS Studio', description: 'Controllo di OBS tramite OBS WebSocket v5.', kind: 'optional', defaultEnabled: true, dependsOn: [] },
  { id: 'bridge', title: 'Desktop Bridge', description: 'Servizio locale sul PC di streaming (app da allowlist, audio, finestre, media, eventi OS) e Bridge nel browser (MIDI, voce, tasti, controller).', kind: 'optional', defaultEnabled: true, dependsOn: [] },
];

export interface ModuleStateDto extends ModuleInfo {
  enabled: boolean;
  /** Disattivato dalla variabile d'ambiente STREAMFORGE_DISABLED_MODULES: non modificabile dalla dashboard. */
  forcedOff: boolean;
  /** Moduli attivi che dipendono da questo. */
  dependents: string[];
}

/** Pagine della dashboard che appartengono a un modulo opzionale (path → modulo). */
export const MODULE_ROUTES: Record<string, string> = {
  '/effects': 'effects',
  '/plugins': 'extapi',
  '/bridge': 'bridge',
  '/moderation': 'moderation',
  '/community': 'community',
  '/soundboard': 'soundboard',
  '/creator': 'creator',
};

// --- Permessi -------------------------------------------------------------

export const CAPABILITIES = [
  'dashboard:read',
  'events:read',
  'events:write',
  'chat:read',
  'chat:moderate',
  'moderation:write',
  'automation:read',
  'automation:run',
  'automation:write',
  'overlays:read',
  'overlays:write',
  'community:read',
  'community:operate',
  'community:write',
  'community:adjust',
  'soundboard:read',
  'soundboard:control',
  'soundboard:write',
  'soundboard:remote',
  'creator:read',
  'creator:operate',
  'creator:write',
  'effects:read',
  'effects:control',
  'effects:write',
  'integrations:read',
  'integrations:write',
  'extapi:manage',
  'bridge:use',
  'content:transfer',
  'system:read',
  'system:modules',
  'security:manage',
  'users:manage',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export type Role = 'owner' | 'admin' | 'moderator';

export const ROLES: readonly { id: Role; title: string; description: string }[] = [
  { id: 'owner', title: 'Proprietario', description: 'Tutto, compresi utenti, moduli, chiavi di cifratura, backup e ripristino.' },
  { id: 'admin', title: 'Amministratore', description: 'Configura overlay, automazioni, effetti e integrazioni. Non gestisce utenti, moduli né sicurezza dei dati.' },
  { id: 'moderator', title: 'Moderatore', description: 'Segue la live: eventi, chat e moderazione, coda degli effetti, esecuzione di azioni. Non modifica la configurazione.' },
];

const ALL = new Set<Capability>(CAPABILITIES);
const ADMIN = new Set<Capability>(CAPABILITIES.filter((c) => !['system:modules', 'security:manage', 'users:manage'].includes(c)));
const MODERATOR = new Set<Capability>(['dashboard:read', 'events:read', 'events:write', 'chat:read', 'chat:moderate', 'automation:read', 'automation:run', 'overlays:read', 'effects:read', 'effects:control', 'integrations:read', 'system:read', 'community:read', 'community:operate', 'soundboard:read', 'soundboard:control', 'creator:read', 'creator:operate']);

export function roleCapabilities(role: string): ReadonlySet<Capability> {
  if (role === 'owner') return ALL;
  if (role === 'admin') return ADMIN;
  if (role === 'moderator') return MODERATOR;
  return new Set();
}

export function roleCan(role: string, cap: Capability): boolean {
  return roleCapabilities(role).has(cap);
}

/** Capability necessaria per vedere una pagina della dashboard. */
export const ROUTE_CAPABILITY: Record<string, Capability> = {
  '/': 'dashboard:read',
  '/studio': 'overlays:read',
  '/library': 'overlays:read',
  '/effects': 'effects:read',
  '/overlays': 'overlays:read',
  '/automations': 'automation:read',
  '/commands': 'automation:read',
  '/variables': 'automation:read',
  '/chat': 'chat:read',
  '/moderation': 'chat:read',
  '/community': 'community:read',
  '/recovery': 'community:read',
  '/soundboard': 'soundboard:read',
  '/creator': 'creator:read',
  '/events': 'events:read',
  '/integrations': 'integrations:read',
  '/plugins': 'extapi:manage',
  '/bridge': 'bridge:use',
  '/import': 'content:transfer',
  '/diagnostics': 'system:read',
  '/security': 'security:manage',
  '/settings': 'system:read',
  '/modules': 'system:read',
  '/users': 'users:manage',
};
