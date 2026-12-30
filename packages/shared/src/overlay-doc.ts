import type { CreatorOverlayState } from './creator.ts';

// Documento di un overlay dell'Overlay Studio: la stessa struttura è usata dall'editor,
// dalle anteprime della libreria, dal runtime della Browser Source e dal formato .sf-overlay.

export type LayerKind = 'text' | 'image' | 'video' | 'audio' | 'shape' | 'svg' | 'group' | 'widget' | 'custom' | 'particles';

export type AnimPreset =
  | 'none'
  | 'fade'
  | 'slide-up'
  | 'slide-down'
  | 'slide-left'
  | 'slide-right'
  | 'zoom'
  | 'spring-pop'
  | 'elastic'
  | 'flip-3d'
  | 'tilt-3d'
  | 'glitch'
  | 'rgb-split'
  | 'chromatic'
  | 'blur-in'
  | 'liquid'
  | 'reveal-cinematic'
  | 'reveal-wipe'
  | 'typewriter'
  | 'morph'
  | 'light-sweep'
  | 'drop-bounce';

export type LoopPreset =
  | 'none'
  | 'float'
  | 'pulse'
  | 'neon-pulse'
  | 'glitch'
  | 'scanline'
  | 'shimmer'
  | 'holo'
  | 'light-sweep'
  | 'rgb-cycle'
  | 'breathe'
  | 'wobble'
  | 'spin'
  | 'liquid'
  | 'chromatic'
  | 'glass-reflection';

export interface AnimStep<P extends string = string> {
  preset: P;
  durationMs: number;
  delayMs: number;
  /** 0–2: ampiezza dell'effetto (spostamenti, intensità glitch, blur). */
  intensity: number;
  easing?: string;
}

export interface LayerAnim {
  enter: AnimStep<AnimPreset>;
  loop: AnimStep<LoopPreset>;
  exit: AnimStep<AnimPreset>;
}

export interface Gradient {
  type: 'linear' | 'radial' | 'conic';
  angle: number;
  stops: { color: string; at: number }[];
}

export interface Shadow {
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: string;
  inset?: boolean;
}

export interface LayerStyle {
  fill?: string;
  gradient?: Gradient | null;
  borderColor?: string;
  borderWidth?: number;
  radius?: number;
  shadows?: Shadow[];
  /** Blur del contenuto (px). */
  blur?: number;
  /** Blur dello sfondo dietro il livello (effetto vetro, px). */
  backdropBlur?: number;
  backdropSaturate?: number;
  blend?: string;
  // Testo
  color?: string;
  textGradient?: Gradient | null;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  letterSpacing?: number;
  lineHeight?: number;
  align?: 'left' | 'center' | 'right';
  valign?: 'top' | 'middle' | 'bottom';
  uppercase?: boolean;
  italic?: boolean;
  textStroke?: string;
  textShadow?: string;
  padding?: number;
  /** Forma: rettangolo, ellisse, poligono (clip-path). */
  shape?: 'rect' | 'ellipse' | 'hexagon' | 'diamond' | 'parallelogram' | 'chevron' | 'blob';
  /** Maschera: livello ritagliato secondo una forma o un'immagine. */
  mask?: 'none' | 'ellipse' | 'hexagon' | 'diamond' | 'fade-x' | 'fade-y' | 'rounded';
  objectFit?: 'cover' | 'contain' | 'fill';
}

/** Quando un livello è visibile. */
export interface LayerBinding {
  /** always = sempre; event = durante un alert; state = finché una variabile è vera. */
  show: 'always' | 'event';
  /** Tipi di evento che lo attivano (vuoto = tutti). */
  events?: string[];
  /** Filtri sugli eventi: importo minimo, ricompensa, piattaforma. */
  minAmount?: number;
  platform?: string;
  rewardTitle?: string;
}

export type WidgetType =
  | 'goal'
  | 'recent-events'
  | 'event-feed'
  | 'top-donor'
  | 'leaderboard'
  | 'chat'
  | 'countdown'
  | 'now-playing'
  | 'counter'
  | 'clock'
  | 'ticker'
  | 'social-rotator'
  /** M5, modulo Creator: classifica dei supporter. */
  | 'top-supporters'
  /** M5, modulo Creator: link del profilo del creator. */
  | 'social-links'
  /** 0.4.0, modulo Community: ultimi riscatti dello Shop e dei Channel Points, con l'esito locale. */
  | 'redemptions'
  /** 0.4.0, modulo Community: saldo dell'utente configurato (`user`), mai di chi ha interagito per ultimo (L-5). */
  | 'points-balance'
  /** 0.4.0, modulo Community: oggetti dell'inventario consegnati da un riscatto. */
  | 'inventory-drops';

export const COMMUNITY_WIDGETS: readonly WidgetType[] = ['redemptions', 'points-balance', 'inventory-drops'];

export interface WidgetConfig {
  type: WidgetType;
  /** goal: metrica e obiettivo */
  metric?: 'follows' | 'subs' | 'donations' | 'bits' | 'points' | 'custom';
  target?: number;
  goalVar?: string;
  /** recent/feed/chat/leaderboard: elementi visibili */
  max?: number;
  events?: string[];
  /** countdown: fine (ISO) o durata in secondi */
  endsAt?: string;
  durationSec?: number;
  /** now-playing / counter: variabile globale letta */
  variable?: string;
  /** ticker / social-rotator: testi */
  items?: string[];
  intervalMs?: number;
  /** Etichette */
  label?: string;
  /** M5: obiettivo del Goal Studio (modulo Creator). Senza, il widget conta dalla live come nella 0.2.0. */
  goalId?: string;
  /** 0.4.0, points-balance: utente mostrato, come `twitch:login`. Senza, il widget mostra «—». */
  user?: string;
  /** M5: animazione del numero (goal, counter, top-supporters). Assente = count-up (comportamento 0.2.0 del goal). */
  animate?: 'count-up' | 'none';
  /** M5: periodo della classifica dei supporter. */
  period?: 'stream' | 'week' | 'month' | 'all';
}

/**
 * M5: fotogramma chiave di un livello. `at` è in millisecondi dalla comparsa del livello. I valori sono
 * relativi alla posizione e alla rotazione del livello (x/y in pixel, rotazione in gradi, scala e
 * opacità come moltiplicatori). Un valore assente si ricava dai fotogrammi vicini.
 */
export interface Keyframe {
  at: number;
  x?: number;
  y?: number;
  scale?: number;
  rotation?: number;
  opacity?: number;
  /** Andamento verso il fotogramma successivo (linear, ease*, cubic-bezier(…), steps(n)). */
  easing?: string;
}

export const KEYFRAME_PROPS = ['x', 'y', 'scale', 'rotation', 'opacity'] as const;
export const MAX_KEYFRAMES = 32;

export interface CustomCode {
  html: string;
  css: string;
  js: string;
  /** Campi configurabili (stile StreamElements FIELDS): valori sostituiti in {{campo}}. */
  fields?: Record<string, { type: string; label?: string; value?: unknown; options?: Record<string, string>; min?: number; max?: number; step?: number; group?: string }>;
  /** Compatibilità: 'streamelements' attiva lo shim onWidgetLoad/onEventReceived/SE_API. */
  compat?: 'none' | 'streamelements';
  /** Domini a cui il codice può collegarsi (vuoto = nessuna rete). Concessi esplicitamente dall'utente. */
  allowNetwork?: string[];
  /** Pacchetto importato da cui servire i file relativi (img/src). */
  packageId?: string;
  entry?: string;
}

export interface Layer {
  id: string;
  name: string;
  kind: LayerKind;
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  opacity: number;
  visible: boolean;
  locked: boolean;
  style: LayerStyle;
  anim: LayerAnim;
  bind: LayerBinding;
  /** Testo con segnaposti {{user}}, {{amount}}, {{message}}, {{type}}, {{label}}, {{var.nome}}. */
  text?: string;
  /** Sorgente media: "asset:<id>", "builtin:<nome>" oppure URL https consentito. */
  src?: string;
  /** SVG in linea (sanificato). */
  svg?: string;
  /** Audio/video */
  volume?: number;
  loop?: boolean;
  muted?: boolean;
  children?: Layer[];
  widget?: WidgetConfig;
  /** M5: animazione a fotogrammi chiave (timeline dell'editor). */
  keyframes?: Keyframe[];
  /** M5: ripete i fotogrammi chiave finché il livello è visibile. */
  keyframesLoop?: boolean;
  custom?: CustomCode;
  particles?: { count: number; color: string; shape: 'dot' | 'spark' | 'square' | 'heart' | 'star'; speed: number; direction: 'up' | 'down' | 'burst' | 'drift'; size: number };
}

export interface OverlayVariable {
  key: string;
  label: string;
  type: 'color' | 'text' | 'number' | 'image' | 'bool';
  value: string | number | boolean;
}

export interface OverlayDoc {
  format: 'streamforge.overlay';
  version: 1;
  width: number;
  height: number;
  background: string;
  /** Alert in coda: durata di visualizzazione per evento. */
  alertDurationMs: number;
  /** Suono riprodotto all'arrivo di un alert (asset:<id> o synth:<preset>). */
  alertSound?: string;
  alertVolume?: number;
  /** Etichette per tipo di evento ({{label}}). */
  labels?: Record<string, string>;
  settings: {
    /** respect = con prefers-reduced-motion niente animazioni; ignore = sempre animato. */
    reducedMotion: 'respect' | 'ignore';
    effects: boolean;
    intensity: number;
    speed: number;
  };
  variables: OverlayVariable[];
  layers: Layer[];
}

export type TemplateStyle =
  | 'liquid-glass'
  | 'glassmorphism'
  | 'cyberpunk'
  | 'glitch'
  | 'neon'
  | 'minimal-premium'
  | 'futuristic'
  | 'scifi-hud'
  | 'holographic'
  | 'retro-arcade'
  | 'synthwave'
  | 'esports'
  | 'dark-luxury'
  | 'monochrome'
  | 'organic'
  | 'rgb-gaming'
  | 'anime'
  | 'cinematic'
  | 'abstract-motion'
  | 'clean-modern';

export type TemplateCategory =
  | 'follower-alert'
  | 'subscriber-alert'
  | 'gift-alert'
  | 'donation-alert'
  | 'superchat-alert'
  | 'membership-alert'
  | 'raid-alert'
  | 'host-alert'
  | 'channel-points-alert'
  | 'multi-alert'
  | 'chat'
  | 'chat-highlight'
  | 'goal'
  | 'countdown'
  | 'scene'
  | 'recent-events'
  | 'top-donor'
  | 'leaderboard'
  | 'event-feed'
  | 'now-playing'
  | 'webcam-frame'
  | 'banner'
  | 'custom-widget'
  | 'top-supporters'
  | 'social-links';

export interface TemplateMeta {
  id: string;
  name: string;
  description: string;
  style: TemplateStyle;
  category: TemplateCategory;
  /** Tipi di evento gestiti (per le anteprime e i test). */
  events: string[];
  tags: string[];
  aspect: '16:9' | '9:16' | '1:1';
}

export const STYLE_LABELS: Record<TemplateStyle, string> = {
  'liquid-glass': 'Liquid Glass',
  glassmorphism: 'Glassmorphism',
  cyberpunk: 'Cyberpunk',
  glitch: 'Glitch / Digital Distortion',
  neon: 'Neon',
  'minimal-premium': 'Minimal Premium',
  futuristic: 'Futuristico',
  'scifi-hud': 'Sci-fi HUD',
  holographic: 'Holographic',
  'retro-arcade': 'Retro Arcade',
  synthwave: 'Synthwave',
  esports: 'Esports',
  'dark-luxury': 'Dark Luxury',
  monochrome: 'Minimal Monochrome',
  organic: 'Organic / Fluid',
  'rgb-gaming': 'RGB Gaming',
  anime: 'Anime-inspired',
  cinematic: 'Cinematic',
  'abstract-motion': 'Abstract Motion',
  'clean-modern': 'Clean Modern',
};

export const CATEGORY_LABELS: Record<TemplateCategory, string> = {
  'follower-alert': 'Follower Alert',
  'subscriber-alert': 'Subscriber Alert',
  'gift-alert': 'Gifted Subscription',
  'donation-alert': 'Donation Alert',
  'superchat-alert': 'Super Chat',
  'membership-alert': 'Membership',
  'raid-alert': 'Raid',
  'host-alert': 'Host',
  'channel-points-alert': 'Channel Points',
  'multi-alert': 'Alert multi-evento',
  chat: 'Chat Message',
  'chat-highlight': 'Chat Highlight',
  goal: 'Goal Bar',
  countdown: 'Countdown',
  scene: 'Scena (Starting Soon, BRB, Ending, Just Chatting)',
  'recent-events': 'Recent Events',
  'top-donor': 'Top Donor',
  leaderboard: 'Leaderboard',
  'event-feed': 'Event Feed',
  'now-playing': 'Music Player / Now Playing',
  'webcam-frame': 'Webcam Frame',
  banner: 'Social / Sponsor Banner',
  'custom-widget': 'Custom Widget',
  'top-supporters': 'Top Supporters',
  'social-links': 'Social Links',
};

export const ENTER_PRESETS: AnimPreset[] = ['none', 'fade', 'slide-up', 'slide-down', 'slide-left', 'slide-right', 'zoom', 'spring-pop', 'elastic', 'flip-3d', 'tilt-3d', 'glitch', 'rgb-split', 'chromatic', 'blur-in', 'liquid', 'reveal-cinematic', 'reveal-wipe', 'typewriter', 'morph', 'light-sweep', 'drop-bounce'];
export const LOOP_PRESETS: LoopPreset[] = ['none', 'float', 'pulse', 'neon-pulse', 'glitch', 'scanline', 'shimmer', 'holo', 'light-sweep', 'rgb-cycle', 'breathe', 'wobble', 'spin', 'liquid', 'chromatic', 'glass-reflection'];

/** Riscatto come si può mostrare in pubblico: l'esito è quello di StreamForge e non dice nulla su Twitch. */
export interface CommunityOverlayRedemption {
  source: 'shop' | 'channel_points';
  displayName: string;
  title: string;
  /** `started`: avviato, senza sapere com'è finito. `processing`: non concluso. */
  outcome: 'delivered' | 'started' | 'rejected' | 'refunded' | 'processing';
  /** Oggetti consegnati all'inventario. */
  items: { name: string; icon: string; quantity: number }[];
  at: string;
}
export interface CommunityOverlayState {
  currency: string;
  /** Dal più recente. */
  redemptions: CommunityOverlayRedemption[];
  /** Punti attuali dei soli utenti configurati nei widget degli overlay collegati (L-5). `user` vuoto: solo nei dati d'esempio. */
  balances: { user: string; displayName: string; points: number }[];
}

/** Stato calcolato dal server e inviato agli overlay (obiettivi, ultimi eventi, classifiche, variabili). */
export interface OverlayState {
  counts: { follows: number; subs: number; donations: number; bits: number };
  /** Totali dall'inizio dell'obiettivo (sessione: ultime 24 h o dalla live). */
  session: { follows: number; subs: number; donations: number; bits: number };
  recent: { type: string; displayName: string | null; amount: { value: number; currency: string } | null; message: string | null; at: string }[];
  topDonor: { displayName: string; total: number; currency: string } | null;
  leaderboard: { displayName: string; points: number }[];
  vars: Record<string, string>;
  /** Creator Tools (M5): presente solo con il modulo attivo. */
  creator?: CreatorOverlayState;
  /** Community (0.4.0): presente solo con il modulo attivo e almeno un widget che lo usa negli overlay collegati. */
  community?: CommunityOverlayState;
  /** Mixer audio degli effetti */
  mixer?: { master: number; alerts: number; effects: number; max: number };
}
