// Chat & Moderation (M3): types shared by server and dashboard. See docs/M3_ARCHITECTURE.md.

export const MOD_FILTERS = ['words', 'links', 'caps', 'symbols', 'length', 'emotes', 'mentions', 'flood', 'repeat', 'regex'] as const;
export type ModFilter = (typeof MOD_FILTERS)[number];

/** Severity order: a later kind is more severe. */
export const MOD_STEP_KINDS = ['log', 'delete', 'warn', 'timeout', 'ban'] as const;
export type ModStepKind = (typeof MOD_STEP_KINDS)[number];

export interface ModStep {
  kind: ModStepKind;
  /** Only for `timeout`. */
  seconds?: number;
}

export type ModMode = 'observe' | 'enforce';

export interface ModRule {
  id: string;
  name: string;
  enabled: boolean;
  filter: ModFilter;
  /** Filter parameters (see MOD_FILTER_INFO). */
  params: Record<string, unknown>;
  /** A rule in `observe` never acts, even when the global mode is `enforce`. */
  mode: ModMode;
  /** Escalation ladder: step chosen by the user's strikes for this rule within `windowSec`. */
  steps: ModStep[];
  windowSec: number;
  /** Chat roles exempt from this rule (broadcaster and moderator are always exempt). */
  exemptRoles: string[];
  /** Platforms the rule applies to (empty = all). */
  platforms: string[];
  /** Higher first; only for ordering in the log and UI (the most severe step wins). */
  priority: number;
  /** Reason sent to the platform with warn/timeout/ban. */
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export const TRUST_LEVELS = ['blocked', 'normal', 'trusted', 'exempt'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

/** Filters a `trusted` user is exempt from. */
export const TRUSTED_SKIPS: readonly ModFilter[] = ['links', 'caps', 'symbols', 'emotes', 'mentions', 'length'];

export interface ModSettings {
  mode: ModMode;
  /** Enforced actions per minute that trip the breaker (engine back to observe). */
  breakerPerMinute: number;
  /** Cap on automatic timeouts (seconds). */
  maxAutoTimeoutSec: number;
  exemptVip: boolean;
  /** Action for every message of a `blocked` user. */
  blockedAction: ModStep;
  /** Set when the breaker tripped (ISO time), cleared when a person turns enforce back on. */
  trippedAt: string | null;
}

export const DEFAULT_MOD_SETTINGS: ModSettings = {
  mode: 'observe',
  breakerPerMinute: 20,
  maxAutoTimeoutSec: 600,
  exemptVip: true,
  blockedAction: { kind: 'delete' },
  trippedAt: null,
};

/** Hard limits (also enforced by the API). */
export const MOD_LIMITS = { maxTimeoutSec: 1_209_600, maxRules: 200, maxTerms: 500, maxSteps: 5, maxWindowSec: 86_400 } as const;

export interface ModUser {
  platform: string;
  login: string;
  displayName: string;
  trust: TrustLevel;
  note: string;
  updatedAt: string;
  updatedBy: string | null;
}

export type ModLogAction = ModStepKind | 'unban' | 'trust';
export type ModLogMode = ModMode | 'manual';
export type ModLogStatus = 'ok' | 'error' | 'unsupported' | 'skipped' | 'pending';

export interface ModLogEntry {
  id: string;
  at: string;
  platform: string;
  userLogin: string;
  userName: string;
  ruleId: string | null;
  ruleName: string | null;
  filter: string | null;
  action: ModLogAction;
  seconds: number | null;
  mode: ModLogMode;
  status: ModLogStatus;
  /** What matched, why it was skipped, the platform error, or the fallback used. */
  detail: string | null;
  excerpt: string | null;
  eventId: string | null;
  messageId: string | null;
  actor: string | null;
  /** Set when an enforced timeout/ban was undone (id of the unban entry). */
  undoneBy: string | null;
}

export interface ModMatch {
  ruleId: string;
  ruleName: string;
  filter: ModFilter | 'blocked';
  detail: string;
  step: ModStep;
  /** Mode this match would act in (rule mode combined with global mode and safety checks). */
  mode: ModMode;
  strikes: number;
}

export interface ModTestResult {
  exempt: string | null;
  matches: ModMatch[];
  /** The step that would be applied (most severe), or null. */
  decision: (ModMatch & { capped?: boolean }) | null;
  normalized: string;
}

export interface ModStats {
  since: string;
  messagesSeen: number;
  matched: number;
  byRule: { ruleId: string | null; ruleName: string; count: number }[];
  byAction: { action: string; mode: string; status: string; count: number }[];
  breakerTrips: number;
}

export interface ModOverviewDto {
  settings: ModSettings;
  rules: ModRule[];
  /** Per platform: chat actions the connected adapter declares. */
  capabilities: Record<string, string[]>;
}

/** Description of each filter for the editor: parameters with defaults. */
export const MOD_FILTER_INFO: Record<ModFilter, { label: string; description: string; params: { key: string; label: string; kind: 'number' | 'text' | 'list' | 'bool'; default: unknown; hint?: string }[] }> = {
  words: {
    label: 'Parole vietate',
    description: 'Termini cercati nel testo normalizzato (maiuscole, accenti, sostituzioni come 0→o e lettere ripetute).',
    params: [
      { key: 'terms', label: 'Termini', kind: 'list', default: [] },
      { key: 'wholeWord', label: 'Solo parola intera', kind: 'bool', default: true },
      { key: 'exceptions', label: 'Eccezioni (parole consentite)', kind: 'list', default: [] },
    ],
  },
  links: {
    label: 'Link',
    description: 'URL o domini nel messaggio. I domini consentiti e i permessi temporanei passano.',
    params: [{ key: 'allowDomains', label: 'Domini consentiti', kind: 'list', default: ['twitch.tv', 'clips.twitch.tv', 'youtube.com', 'youtu.be'], hint: 'Vale anche per i sottodomini' }],
  },
  caps: {
    label: 'Maiuscole',
    description: 'Troppe lettere maiuscole.',
    params: [
      { key: 'minLetters', label: 'Lettere minime', kind: 'number', default: 15 },
      { key: 'percent', label: 'Percentuale', kind: 'number', default: 70 },
    ],
  },
  symbols: {
    label: 'Simboli',
    description: 'Troppi caratteri non alfanumerici (spazi esclusi).',
    params: [
      { key: 'minChars', label: 'Caratteri minimi', kind: 'number', default: 15 },
      { key: 'percent', label: 'Percentuale', kind: 'number', default: 50 },
    ],
  },
  length: { label: 'Lunghezza', description: 'Messaggio troppo lungo.', params: [{ key: 'max', label: 'Caratteri massimi', kind: 'number', default: 400 }] },
  emotes: { label: 'Emote', description: 'Troppe emote (solo Twitch).', params: [{ key: 'max', label: 'Emote massime', kind: 'number', default: 15 }] },
  mentions: { label: 'Menzioni', description: 'Troppe @menzioni.', params: [{ key: 'max', label: 'Menzioni massime', kind: 'number', default: 5 }] },
  flood: {
    label: 'Flood',
    description: 'Troppi messaggi dello stesso utente in poco tempo.',
    params: [
      { key: 'messages', label: 'Messaggi', kind: 'number', default: 6 },
      { key: 'seconds', label: 'In secondi', kind: 'number', default: 10 },
    ],
  },
  repeat: {
    label: 'Ripetizioni',
    description: 'Lo stesso messaggio (normalizzato) ripetuto dallo stesso utente.',
    params: [
      { key: 'times', label: 'Volte', kind: 'number', default: 3 },
      { key: 'seconds', label: 'In secondi', kind: 'number', default: 60 },
    ],
  },
  regex: {
    label: 'Espressione regolare',
    description: 'Pattern sul testo originale (max 200 caratteri, niente quantificatori annidati).',
    params: [
      { key: 'pattern', label: 'Pattern', kind: 'text', default: '' },
      { key: 'ignoreCase', label: 'Ignora maiuscole', kind: 'bool', default: true },
    ],
  },
};

export function stepSeverity(s: ModStep): number {
  return MOD_STEP_KINDS.indexOf(s.kind) * 10_000_000 + (s.kind === 'timeout' ? Math.min(s.seconds ?? 0, 9_999_999) : 0);
}

export function describeStep(s: ModStep): string {
  if (s.kind === 'timeout') return `timeout ${s.seconds ?? 60} s`;
  return { log: 'solo registro', delete: 'elimina messaggio', warn: 'avviso', ban: 'ban', timeout: 'timeout' }[s.kind];
}
