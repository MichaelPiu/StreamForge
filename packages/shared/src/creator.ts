// Creator Tools (M5, docs/M5_ARCHITECTURE.md): Goal Studio, top supporter, Now Playing, profilo.
// Solo tipi e costanti: il modulo `creator` è facoltativo e spento per impostazione predefinita.

export const GOAL_METRICS = ['follows', 'subs', 'donations', 'bits', 'points', 'custom'] as const;
export type GoalMetric = (typeof GOAL_METRICS)[number];

/**
 * Periodo di conteggio.
 * - stream: dall'ultimo `stream_online` (azzerato a ogni nuova live);
 * - since: da `startsAt`;
 * - range: da `startsAt` a `endsAt` (dopo la fine non conta più);
 * - all: da quando l'obiettivo esiste (o dall'inizio della cronologia con "Ricalcola").
 */
export type GoalPeriod = 'stream' | 'since' | 'range' | 'all';

export interface GoalDef {
  id: string;
  name: string;
  metric: GoalMetric;
  /** Solo per `donations`: valuta contata (ISO 4217). Le altre valute non si sommano. */
  currency: string | null;
  target: number;
  period: GoalPeriod;
  startsAt: string | null;
  endsAt: string | null;
  /** Traguardi intermedi (valori assoluti, crescenti, minori del target). */
  milestones: number[];
  showInOverlay: boolean;
  enabled: boolean;
}

export interface GoalDto extends GoalDef {
  value: number;
  /** Traguardi già superati nell'epoca corrente. */
  milestonesHit: number[];
  reachedAt: string | null;
  /** Aumenta a ogni azzeramento: i traguardi possono scattare di nuovo. */
  epoch: number;
  /** Il periodo è in corso (range non scaduto, since già iniziato). */
  active: boolean;
  updatedAt: string;
}

export interface GoalLogEntry {
  id: string;
  goalId: string;
  kind: 'milestone' | 'reached' | 'adjust' | 'reset' | 'recount';
  value: number;
  delta: number | null;
  by: string | null;
  at: string;
}

export interface SupporterWeights {
  /** Punteggio per 1 unità della valuta principale. */
  donationUnit: number;
  /** Punteggio per 100 bits. */
  bitsPer100: number;
  sub: number;
  /** Punteggio per ogni abbonamento regalato. */
  gift: number;
}

export interface CreatorSettings {
  supporters: {
    weights: SupporterWeights;
    /** Valuta che entra nel punteggio; le altre sono mostrate a parte. */
    currency: string;
    /** Giorni conservati (cancellazione automatica dei giorni più vecchi). */
    retentionDays: number;
    countTestEvents: boolean;
  };
  goals: { countTestEvents: boolean };
}

export const DEFAULT_CREATOR_SETTINGS: CreatorSettings = {
  supporters: { weights: { donationUnit: 1, bitsPer100: 1, sub: 5, gift: 5 }, currency: 'EUR', retentionDays: 90, countTestEvents: false },
  goals: { countTestEvents: false },
};

export const CREATOR_LIMITS = { maxGoals: 50, maxMilestones: 10, maxLinks: 20, maxTarget: 1_000_000_000, minRetentionDays: 1, maxRetentionDays: 3650 } as const;

export type SupporterPeriod = 'stream' | 'week' | 'month' | 'all';

export interface SupporterDto {
  user: string;
  displayName: string;
  score: number;
  /** Importi per valuta (non convertiti). */
  donations: Record<string, number>;
  bits: number;
  subs: number;
  gifts: number;
}

export interface NowPlaying {
  title: string;
  artist: string;
  /** asset:<id> oppure URL https consentito; vuoto = nessuna copertina. */
  cover: string;
  /** Durata in secondi (0 = sconosciuta): con la durata il widget mostra l'avanzamento. */
  durationSec: number;
  /** Istante d'inizio (ISO) per calcolare l'avanzamento nel browser. */
  startedAt: string;
  /** Da dove arriva: dashboard, azione, API. */
  source: string;
}

export interface CreatorLink {
  platform: string;
  label: string;
  url: string;
}

export interface ScheduleSlot {
  /** 0 = domenica. */
  day: number;
  start: string;
  end: string;
  title: string;
}

export interface CreatorProfile {
  displayName: string;
  /** asset:<id> oppure URL https; vuoto = nessuno. */
  avatar: string;
  bio: string;
  links: CreatorLink[];
  schedule: ScheduleSlot[];
}

export const EMPTY_PROFILE: CreatorProfile = { displayName: '', avatar: '', bio: '', links: [], schedule: [] };

/** Stato Creator inviato agli overlay (solo con il modulo attivo). */
export interface CreatorOverlayState {
  goals: Pick<GoalDto, 'id' | 'name' | 'metric' | 'currency' | 'target' | 'value' | 'milestones' | 'milestonesHit' | 'reachedAt'>[];
  supporters: { period: SupporterPeriod; list: Pick<SupporterDto, 'displayName' | 'score'>[] }[];
  nowPlaying: NowPlaying | null;
  profile: CreatorProfile;
}
