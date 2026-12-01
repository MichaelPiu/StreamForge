/** Community Soundboard (M4, docs/M4_ARCHITECTURE.md §3.5). */

export type OverlapPolicy = 'queue' | 'overlap' | 'interrupt';

export interface SoundboardSettings {
  /** Volume generale della soundboard (si somma al mixer degli effetti). */
  volume: number;
  overlap: OverlapPolicy;
  /** Suoni contemporanei con overlap = 'overlap'. */
  maxConcurrent: number;
  maxQueue: number;
  globalCooldownSec: number;
  /** Cooldown per utente (qualsiasi suono). */
  userCooldownSec: number;
  /** Suoni al minuto al massimo (0 = senza limite). */
  maxPerMinute: number;
  /** Kill switch globale: niente riproduzione finché non viene spento. */
  killed: boolean;
  maxDurationSec: number;
  maxFileKb: number;
  remote: {
    /** Soundboard web per gli spettatori: spenta per impostazione predefinita (D-42). */
    enabled: boolean;
    /** URL pubblico (tunnel o proxy) configurato esplicitamente dal proprietario. */
    publicUrl: string;
    /** Riproduzioni al minuto per token. */
    perTokenPerMinute: number;
  };
}

export const DEFAULT_SOUNDBOARD_SETTINGS: SoundboardSettings = {
  volume: 80,
  overlap: 'queue',
  maxConcurrent: 3,
  maxQueue: 20,
  globalCooldownSec: 2,
  userCooldownSec: 30,
  maxPerMinute: 20,
  killed: false,
  maxDurationSec: 10,
  maxFileKb: 2048,
  remote: { enabled: false, publicUrl: '', perTokenPerMinute: 6 },
};

export const SOUNDBOARD_LIMITS = { maxDurationSec: 60, maxFileKb: 10 * 1024, maxPackSounds: 100, maxTokens: 100, maxTokenDays: 30 } as const;

/** Regole per suono (il suono vive nella libreria degli effetti, `effect_sounds`). */
export interface SoundRule {
  soundId: string;
  enabled: boolean;
  /** Nome per `!sound <nome>` (minuscolo, senza spazi). */
  command: string;
  volume: number;
  cost: number;
  cooldownSec: number;
  userCooldownSec: number;
  roles: string[];
  priority: number;
  durationMs: number;
  /** Disponibile nella soundboard web. */
  remote: boolean;
}

export interface SoundboardSoundDto extends SoundRule {
  name: string;
  pack: string;
  src: string;
  tags: string[];
}

export type PlayStatus = 'queued' | 'playing' | 'done' | 'dropped' | 'stopped';

export interface SoundboardPlayDto {
  id: string;
  soundId: string;
  soundName: string;
  user: string | null;
  source: string;
  status: PlayStatus;
  reason: string | null;
  priority: number;
  cost: number;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface SoundboardTokenDto {
  id: string;
  label: string;
  userKey: string | null;
  sounds: string[];
  expiresAt: number;
  revokedAt: number | null;
  maxPlays: number;
  plays: number;
  createdAt: number;
  lastUsedAt: number | null;
}
