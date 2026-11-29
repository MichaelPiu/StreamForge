// Interactive GIF & Sound Engine: tipi condivisi.

export type GifProviderId = 'giphy' | 'tenor' | 'local';

/** Riferimento a un media. Per GIPHY si salva solo l'id: l'URL va richiesto ogni volta dal client (regole GIPHY). */
export type MediaRef =
  | { provider: 'local'; assetId: string; mime?: string }
  | { provider: 'giphy'; id: string }
  | { provider: 'tenor'; id: string }
  | { provider: 'builtin'; name: string };

export interface SoundRef {
  /** asset:<id> (file caricato) oppure synth:<preset> (suono sintetizzato nel browser, originale). */
  src: string;
  volume: number;
  delayMs: number;
  fadeInMs: number;
  fadeOutMs: number;
}

export type EnterExit = 'pop' | 'fade' | 'slide-up' | 'slide-down' | 'zoom' | 'spin' | 'glitch' | 'bounce' | 'shake' | 'none';
export type VisualFx = 'none' | 'shake' | 'rgb-split' | 'glow' | 'rainbow' | 'spin' | 'pulse' | 'flash';

export interface EffectDef {
  id: string;
  name: string;
  enabled: boolean;
  tags: string[];
  /** Media tra cui scegliere (a caso o in sequenza). Vuoto = solo audio. */
  media: MediaRef[];
  mediaPick: 'random' | 'sequential';
  sounds: SoundRef[];
  soundPick: 'random' | 'sequential' | 'all';
  /** Testo sovrapposto ({{user}}, {{target}}, {{command}}, {{message}}). */
  caption: string;
  /** Posizione in percentuale della tela. */
  position: { mode: 'fixed' | 'random' | 'fullscreen'; x: number; y: number; area: { x: number; y: number; w: number; h: number } };
  /** Larghezza in percentuale della tela. */
  size: number;
  rotation: number;
  opacity: number;
  durationMs: number;
  enter: EnterExit;
  exit: EnterExit;
  fx: VisualFx;
  loop: boolean;
  maxRepeats: number;
  priority: number;
  /** Esclusivo: svuota lo schermo e blocca gli altri finché non finisce. */
  exclusive: boolean;
  createdAt?: string;
}

export interface SoundDef {
  id: string;
  name: string;
  pack: string;
  src: string;
  volume: number;
  tags: string[];
}

export type QueueMode = 'sequential' | 'stack' | 'random-position' | 'fullscreen' | 'chaos';

export interface EffectsSettings {
  mode: QueueMode;
  maxQueue: number;
  maxConcurrent: number;
  maxDurationMs: number;
  defaultDurationMs: number;
  defaultPriority: number;
  globalCooldownMs: number;
  userCooldownMs: number;
  /** Stesso effetto per lo stesso utente entro questa finestra = scartato. */
  dedupWindowMs: number;
  /** Coda piena: scarta il nuovo oppure sostituisce il meno prioritario. */
  overflow: 'drop' | 'replace-lowest';
  paused: boolean;
  chaos: { maxConcurrent: number; maxPerMinute: number };
  mixer: { master: number; alerts: number; effects: number; max: number };
  /** Moderazione delle richieste di GIF degli spettatori. */
  requests: {
    enabled: boolean;
    source: 'free' | 'categories' | 'approved' | 'random' | 'local';
    categories: string[];
    blocklist: string[];
    allowlist: string[];
    rating: 'g' | 'pg' | 'pg-13';
    /** Le richieste aspettano l'approvazione di un moderatore nella dashboard. */
    approval: boolean;
    who: 'everyone' | 'subscribers' | 'moderators' | 'broadcaster';
    maxQueryLength: number;
    provider: GifProviderId;
  };
  providers: {
    giphy: { enabled: boolean; hasKey: boolean };
    tenor: { enabled: boolean; hasKey: boolean };
  };
}

export const DEFAULT_EFFECTS_SETTINGS: EffectsSettings = {
  mode: 'sequential',
  maxQueue: 50,
  maxConcurrent: 3,
  maxDurationMs: 15_000,
  defaultDurationMs: 5000,
  defaultPriority: 50,
  globalCooldownMs: 0,
  userCooldownMs: 10_000,
  dedupWindowMs: 5000,
  overflow: 'drop',
  paused: false,
  chaos: { maxConcurrent: 6, maxPerMinute: 30 },
  mixer: { master: 80, alerts: 100, effects: 100, max: 100 },
  requests: { enabled: false, source: 'approved', categories: [], blocklist: [], allowlist: [], rating: 'pg', approval: false, who: 'everyone', maxQueryLength: 40, provider: 'giphy' },
  providers: { giphy: { enabled: false, hasKey: false }, tenor: { enabled: false, hasKey: false } },
};

export type EffectJobStatus = 'pending_approval' | 'queued' | 'playing' | 'done' | 'skipped' | 'dropped' | 'rejected' | 'failed';

export interface EffectJob {
  id: string;
  effectId: string | null;
  effectName: string;
  /** Effetto risolto (copiato al momento dell'accodamento: modifiche successive non cambiano i job già in coda). */
  effect: EffectDef;
  /** Ricerca GIF da risolvere nel client (overlay), se richiesta dallo spettatore. */
  search: { provider: GifProviderId; query: string; rating: string } | null;
  user: string | null;
  platform: string | null;
  source: string;
  priority: number;
  status: EffectJobStatus;
  reason: string | null;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  vars: Record<string, string>;
}

/** Comando inviato agli overlay "Interactive GIF & Sound". */
export type EffectCommand =
  | { op: 'play'; job: Pick<EffectJob, 'id' | 'effect' | 'search' | 'vars' | 'priority'>; mode: QueueMode }
  | { op: 'stop'; jobId: string | null }
  | { op: 'stop_all' }
  | { op: 'config'; mixer: EffectsSettings['mixer']; providers: { giphy: string | null; tenor: string | null }; mode: QueueMode };

/** Suoni sintetizzati originali (Web Audio), nessun file con diritti di terzi. */
export const SYNTH_PRESETS = ['airhorn', 'bonk', 'boing', 'pop', 'ding', 'whoosh', 'explosion', 'laser', 'coin', 'drumroll', 'tada', 'buzzer', 'heartbeat', 'sparkle', 'riser', 'thud'] as const;
export type SynthPreset = (typeof SYNTH_PRESETS)[number];

/** Effetti visivi originali (CSS/SVG/canvas) utilizzabili senza GIF esterne. */
export const BUILTIN_VISUALS = ['confetti', 'hearts', 'explosion', 'bonk', 'stars', 'fire', 'rainbow', 'snow', 'lightning', 'emoji-rain', 'shockwave', 'party'] as const;
export type BuiltinVisual = (typeof BUILTIN_VISUALS)[number];

export interface GifResult {
  provider: GifProviderId;
  id: string;
  title: string;
  /** URL di anteprima (piccola) e di riproduzione (rendition ottimizzata). */
  preview: string;
  url: string;
  /** mp4/webm se disponibile: più leggero della GIF. */
  video: string | null;
  width: number;
  height: number;
  rating: string | null;
}

export function newEffect(partial: Partial<EffectDef> & { id: string; name: string }): EffectDef {
  return {
    enabled: true,
    tags: [],
    media: [],
    mediaPick: 'random',
    sounds: [],
    soundPick: 'random',
    caption: '',
    position: { mode: 'fixed', x: 50, y: 50, area: { x: 10, y: 10, w: 80, h: 80 } },
    size: 30,
    rotation: 0,
    opacity: 1,
    durationMs: 5000,
    enter: 'pop',
    exit: 'fade',
    fx: 'none',
    loop: true,
    maxRepeats: 0,
    priority: 50,
    exclusive: false,
    ...partial,
  };
}
