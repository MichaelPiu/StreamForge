import type { AnimStep, Layer, LayerAnim, LayerKind, OverlayDoc, AnimPreset, LoopPreset, OverlayEventPayload, OverlayState } from '@streamforge/shared';

// Modello dei documenti dell'Overlay Studio: costruttori, valori predefiniti e segnaposti.
// Nessuna dipendenza dal DOM: usato anche dal server (creazione da template, validazione).

let seq = 0;
export function layerId(): string {
  seq = (seq + 1) % 1e6;
  return `l${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
}

export function step<P extends string>(preset: P, durationMs = 600, delayMs = 0, intensity = 1, easing?: string): AnimStep<P> {
  return easing ? { preset, durationMs, delayMs, intensity, easing } : { preset, durationMs, delayMs, intensity };
}

export function anim(enter: AnimPreset = 'none', loop: LoopPreset = 'none', exit: AnimPreset = 'fade', o: { enterMs?: number; delay?: number; loopMs?: number; exitMs?: number; intensity?: number } = {}): LayerAnim {
  return {
    enter: step(enter, o.enterMs ?? 700, o.delay ?? 0, o.intensity ?? 1),
    loop: step(loop, o.loopMs ?? 2400, 0, o.intensity ?? 1),
    exit: step(exit, o.exitMs ?? 450, 0, o.intensity ?? 1),
  };
}

export function layer(kind: LayerKind, p: Partial<Layer> & { name: string }): Layer {
  return {
    id: layerId(),
    kind,
    x: 0,
    y: 0,
    w: 400,
    h: 120,
    rotation: 0,
    opacity: 1,
    visible: true,
    locked: false,
    style: {},
    anim: anim(),
    bind: { show: 'always' },
    ...p,
  };
}

export function newDoc(p: Partial<OverlayDoc> = {}): OverlayDoc {
  return {
    format: 'streamforge.overlay',
    version: 1,
    width: 1920,
    height: 1080,
    background: 'transparent',
    alertDurationMs: 6000,
    settings: { reducedMotion: 'respect', effects: true, intensity: 1, speed: 1 },
    variables: [],
    layers: [],
    ...p,
  };
}

export const ASPECTS: Record<'16:9' | '9:16' | '1:1', { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};

export const DEFAULT_LABELS: Record<string, string> = {
  follow: 'Nuovo follower',
  sub: 'Nuovo abbonamento',
  resub: 'Rinnovo abbonamento',
  gift_sub: 'Abbonamenti regalati',
  raid: 'Raid in arrivo',
  host: 'Host',
  bits: 'Bits',
  donation: 'Donazione',
  channel_points: 'Punti canale',
  chat_message: 'Messaggio',
  superchat: 'Super Chat',
  supersticker: 'Super Sticker',
  membership: 'Nuovo membro',
  custom: 'Evento',
};

export function formatAmount(a: { value: number; currency: string } | null | undefined, locale = 'it-IT'): string {
  if (!a) return '';
  if (a.currency === 'BIT' || a.currency === 'BITS') return `${a.value} bits`;
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency: a.currency }).format(a.value);
  } catch {
    return `${a.value} ${a.currency}`;
  }
}

/** Sostituisce i segnaposti {{...}} di un testo. Il risultato è testo: va inserito con textContent. */
export function fillText(text: string, ctx: { event?: OverlayEventPayload | null; state?: OverlayState | null; doc?: OverlayDoc | null; vars?: Record<string, string> }): string {
  const e = ctx.event ?? null;
  const st = ctx.state ?? null;
  const labels = { ...DEFAULT_LABELS, ...(ctx.doc?.labels ?? {}) };
  const docVars = Object.fromEntries((ctx.doc?.variables ?? []).map((v) => [v.key, String(v.value)]));
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key: string) => {
    switch (key) {
      case 'user':
      case 'name':
        return e?.displayName ?? 'Qualcuno';
      case 'amount':
        return formatAmount(e?.amount);
      case 'amountValue':
        return e?.amount ? String(e.amount.value) : '';
      case 'message':
        return e?.message ?? '';
      case 'type':
        return e?.type ?? '';
      case 'label':
        return e ? (labels[e.type] ?? e.type) : '';
      case 'platform':
        return e?.platform ?? '';
      case 'months':
        return String(e?.extra?.months ?? '');
      case 'count':
        return String(e?.extra?.count ?? e?.amount?.value ?? '');
      case 'viewers':
        return String(e?.extra?.viewers ?? e?.amount?.value ?? '');
      case 'reward':
        return String(e?.extra?.rewardTitle ?? '');
      case 'tier':
        return String(e?.extra?.tier ?? '');
    }
    if (key.startsWith('var.')) {
      const k = key.slice(4);
      return ctx.vars?.[k] ?? st?.vars[k] ?? docVars[k] ?? '';
    }
    if (key.startsWith('session.') && st) return String((st.session as Record<string, number>)[key.slice(8)] ?? 0);
    if (key.startsWith('total.') && st) return String((st.counts as Record<string, number>)[key.slice(6)] ?? 0);
    if (key === 'topDonor') return st?.topDonor ? `${st.topDonor.displayName} · ${formatAmount({ value: st.topDonor.total, currency: st.topDonor.currency })}` : '—';
    if (key === 'latestFollower') return st?.recent.find((r) => r.type === 'follow')?.displayName ?? '—';
    if (key === 'latestSub') return st?.recent.find((r) => r.type === 'sub' || r.type === 'resub')?.displayName ?? '—';
    if (key === 'latestDonation') {
      const d = st?.recent.find((r) => r.type === 'donation' || r.type === 'superchat');
      return d ? `${d.displayName ?? ''} ${formatAmount(d.amount)}`.trim() : '—';
    }
    return docVars[key] ?? '';
  });
}

/** Tutti i livelli (anche dentro i gruppi), in ordine. */
export function walk(layers: Layer[], fn: (l: Layer, parent: Layer | null) => void, parent: Layer | null = null): void {
  for (const l of layers) {
    fn(l, parent);
    if (l.children) walk(l.children, fn, l);
  }
}

export function findLayer(doc: OverlayDoc, id: string): Layer | null {
  let found: Layer | null = null;
  walk(doc.layers, (l) => {
    if (l.id === id || l.name === id) found = found ?? l;
  });
  return found;
}

/** Livello attivato da un evento? */
export function layerMatches(l: Layer, e: OverlayEventPayload): boolean {
  if (l.bind.show !== 'event') return false;
  if (l.bind.events?.length && !l.bind.events.includes(e.type)) return false;
  if (l.bind.platform && l.bind.platform !== '*' && l.bind.platform !== e.platform) return false;
  if (l.bind.minAmount !== undefined && (e.amount?.value ?? 0) < l.bind.minAmount) return false;
  if (l.bind.rewardTitle && String(e.extra?.rewardTitle ?? '').toLowerCase() !== l.bind.rewardTitle.toLowerCase()) return false;
  return true;
}

/** L'overlay reagisce agli alert? (almeno un livello legato a eventi) */
export function hasAlerts(doc: OverlayDoc): boolean {
  let yes = false;
  walk(doc.layers, (l) => {
    if (l.bind.show === 'event') yes = true;
  });
  return yes;
}

export const SAMPLE_EVENTS: Record<string, OverlayEventPayload> = Object.fromEntries(
  (
    [
      ['follow', 'NovaRay', null, null, {}],
      ['sub', 'PixelMage', null, 'Grazie per la live!', { tier: '1000', months: 1 }],
      ['resub', 'LunaByte', null, '12 mesi insieme!', { months: 12, tier: '1000' }],
      ['gift_sub', 'GiftStorm', { value: 5, currency: 'SUB' }, null, { count: 5 }],
      ['donation', 'Kairo', { value: 25, currency: 'EUR' }, 'Per il prossimo boss!', {}],
      ['bits', 'ByteRider', { value: 500, currency: 'BIT' }, 'Cheer500 grande!', {}],
      ['superchat', 'SkyFox', { value: 10, currency: 'EUR' }, 'Saluti da Milano', {}],
      ['membership', 'EchoVale', null, null, { tier: 'Gold' }],
      ['raid', 'OrbitCrew', { value: 84, currency: 'VIEWERS' }, null, { viewers: 84 }],
      ['host', 'QuietHarbor', null, null, { viewers: 12 }],
      ['channel_points', 'MintLeaf', null, 'Idratati!', { rewardTitle: 'Bevi acqua' }],
      ['chat_message', 'ChatterBox', null, 'Questo overlay è stupendo 🔥', { color: '#7c5cff' }],
      ['custom', 'StreamForge', null, 'Evento personalizzato', {}],
    ] as [string, string, { value: number; currency: string } | null, string | null, Record<string, string | number>][]
  ).map(([type, name, amount, message, extra]) => [
    type,
    { eventId: `sample-${type}`, platform: 'system', type, displayName: name, amount: amount && ['SUB', 'VIEWERS'].includes(amount.currency) ? null : amount, message, test: true, occurredAt: new Date(0).toISOString(), extra },
  ]),
);

export const SAMPLE_STATE: OverlayState = {
  counts: { follows: 1287, subs: 214, donations: 1840, bits: 12400 },
  session: { follows: 37, subs: 9, donations: 145, bits: 2300 },
  recent: [
    { type: 'follow', displayName: 'NovaRay', amount: null, message: null, at: new Date(0).toISOString() },
    { type: 'donation', displayName: 'Kairo', amount: { value: 25, currency: 'EUR' }, message: 'Per il prossimo boss!', at: new Date(0).toISOString() },
    { type: 'sub', displayName: 'PixelMage', amount: null, message: null, at: new Date(0).toISOString() },
    { type: 'raid', displayName: 'OrbitCrew', amount: null, message: null, at: new Date(0).toISOString() },
    { type: 'bits', displayName: 'ByteRider', amount: { value: 500, currency: 'BIT' }, message: null, at: new Date(0).toISOString() },
    { type: 'follow', displayName: 'MintLeaf', amount: null, message: null, at: new Date(0).toISOString() },
  ],
  topDonor: { displayName: 'Kairo', total: 75, currency: 'EUR' },
  leaderboard: [
    { displayName: 'NovaRay', points: 4820 },
    { displayName: 'PixelMage', points: 3910 },
    { displayName: 'Kairo', points: 3305 },
    { displayName: 'LunaByte', points: 2780 },
    { displayName: 'MintLeaf', points: 1990 },
  ],
  vars: { nowPlaying: 'Neon Horizon — Synth Trail', song: 'Neon Horizon', artist: 'Synth Trail' },

};

/** Dati d'esempio del modulo Creator (M5): solo anteprime e miniature, mai nella Browser Source. */
const SAMPLE_SUPPORTERS = [
    { displayName: 'Kairo', score: 75 },
    { displayName: 'ByteRider', score: 41 },
    { displayName: 'PixelMage', score: 25 },
    { displayName: 'NovaRay', score: 12 },
  ];
export const SAMPLE_CREATOR: NonNullable<OverlayState['creator']> = {
  goals: [{ id: 'sample-goal', name: 'Obiettivo follower', metric: 'follows', currency: null, target: 100, value: 64, milestones: [25, 50, 75], milestonesHit: [25, 50], reachedAt: null }],
  supporters: [
    { period: 'stream', list: SAMPLE_SUPPORTERS },
    { period: 'week', list: SAMPLE_SUPPORTERS },
    { period: 'month', list: SAMPLE_SUPPORTERS },
    { period: 'all', list: SAMPLE_SUPPORTERS },
  ],
  nowPlaying: { title: 'Neon Horizon', artist: 'Synth Trail', cover: '', durationSec: 214, startedAt: new Date(0).toISOString(), source: 'esempio' },
  profile: {
    displayName: 'Il tuo nome',
    avatar: '',
    bio: '',
    links: [
      { platform: 'twitch', label: 'Twitch', url: 'https://twitch.tv/tuonome' },
      { platform: 'youtube', label: 'YouTube', url: 'https://youtube.com/@tuonome' },
      { platform: 'discord', label: 'Discord', url: 'https://discord.gg/tuoinvito' },
    ],
    schedule: [],
  },
};

/** Dati d'esempio della Community (0.4.0): inventati, solo per anteprime e miniature. */
export const SAMPLE_COMMUNITY: NonNullable<OverlayState['community']> = {
  currency: 'punti',
  redemptions: [
    { source: 'channel_points', displayName: 'NovaRay', title: 'Cassa a sorpresa', outcome: 'delivered', items: [{ name: 'Chiave dorata', icon: '🗝️', quantity: 1 }], at: new Date(0).toISOString() },
    { source: 'shop', displayName: 'PixelMage', title: 'Scegli la musica', outcome: 'started', items: [], at: new Date(0).toISOString() },
    { source: 'shop', displayName: 'Kairo', title: 'Kit avventura', outcome: 'delivered', items: [{ name: 'Pozione', icon: '🧪', quantity: 3 }, { name: 'Mappa', icon: '🗺️', quantity: 1 }], at: new Date(0).toISOString() },
    { source: 'channel_points', displayName: 'MintLeaf', title: 'Cassa a sorpresa', outcome: 'rejected', items: [], at: new Date(0).toISOString() },
    { source: 'shop', displayName: 'LunaByte', title: 'Saluto speciale', outcome: 'processing', items: [], at: new Date(0).toISOString() },
  ],
  balances: [{ user: '', displayName: 'NovaRay', points: 4820 }],
};

/** Stato delle anteprime (editor, libreria, test nel browser): l'esempio della 0.2.0 più i dati Creator. */
export const PREVIEW_STATE: OverlayState = { ...SAMPLE_STATE, vars: { ...SAMPLE_STATE.vars, 'creator.name': 'Il tuo nome' }, creator: SAMPLE_CREATOR, community: SAMPLE_COMMUNITY };

