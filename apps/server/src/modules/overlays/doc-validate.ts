import { COMMUNITY_WIDGETS, ENTER_PRESETS, LOOP_PRESETS, MAX_KEYFRAMES, type Keyframe, type Layer, type OverlayDoc } from '@streamforge/shared';
import { sanitizeSvg } from '../../core/content.ts';

/**
 * Validazione e normalizzazione di un documento dell'Overlay Studio (dall'editor, da un template
 * o da un pacchetto importato). Ogni campo è ricostruito: proprietà sconosciute scartate,
 * numeri limitati, SVG sanificati, sorgenti media limitate a risorse locali.
 */

export class DocError extends Error {}

const MAX_LAYERS = 400;
const KINDS = new Set(['text', 'image', 'video', 'audio', 'shape', 'svg', 'group', 'widget', 'custom', 'particles']);
const WIDGETS = new Set(['goal', 'recent-events', 'event-feed', 'top-donor', 'leaderboard', 'chat', 'countdown', 'now-playing', 'counter', 'clock', 'ticker', 'social-rotator', 'top-supporters', 'social-links', ...COMMUNITY_WIDGETS]);
const SHAPES = new Set(['rect', 'ellipse', 'hexagon', 'diamond', 'parallelogram', 'chevron', 'blob']);
const MASKS = new Set(['none', 'ellipse', 'hexagon', 'diamond', 'fade-x', 'fade-y', 'rounded']);
const ENTER = new Set<string>(ENTER_PRESETS);
const LOOP = new Set<string>(LOOP_PRESETS);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const n = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : d);
const s = (v: unknown, d: string, max: number) => (typeof v === 'string' ? v.slice(0, max) : d);
const b = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
// Valori CSS: colori, font, ombre. Niente url(), expression(), punti e virgola o parentesi graffe.
const css = (v: unknown, max = 200): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.slice(0, max);
  if (/url\s*\(|expression|javascript:|[;{}<>\\]|@import/i.test(t)) return undefined;
  return t;
};

function gradient(v: unknown) {
  if (!isObj(v)) return null;
  const type = v.type === 'radial' || v.type === 'conic' ? v.type : 'linear';
  const stops = Array.isArray(v.stops)
    ? v.stops.slice(0, 12).flatMap((x) => {
        const c = isObj(x) ? css(x.color, 40) : undefined;
        return c ? [{ color: c, at: n(isObj(x) ? x.at : 0, 0, 0, 1) }] : [];
      })
    : [];
  if (stops.length < 1) return null;
  return { type, angle: n(v.angle, 90, -360, 360), stops } as const;
}

export function cleanSrc(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  if (/^asset:[0-9A-Z]{26}$/.test(v)) return v;
  if (/^builtin:[a-z0-9-]{1,40}$/.test(v)) return v;
  if (/^synth:[a-z0-9-]{1,40}$/.test(v)) return v;
  if (/^pkg:[A-Za-z0-9._/-]{1,240}$/.test(v) && !v.includes('..')) return v;
  return undefined;
}

function step(v: unknown, allowed: Set<string>, def: string) {
  const o = isObj(v) ? v : {};
  const preset = typeof o.preset === 'string' && allowed.has(o.preset) ? o.preset : def;
  const out: Record<string, unknown> = { preset, durationMs: n(o.durationMs, 600, 0, 20_000), delayMs: n(o.delayMs, 0, 0, 20_000), intensity: n(o.intensity, 1, 0, 2) };
  const e = css(o.easing, 80);
  if (e) out.easing = e;
  return out;
}

function style(v: unknown): Layer['style'] {
  const o = isObj(v) ? v : {};
  const out: Record<string, unknown> = {};
  for (const k of ['fill', 'borderColor', 'color', 'fontFamily', 'blend', 'textStroke', 'textShadow']) {
    const c = css(o[k], k === 'textShadow' || k === 'fontFamily' ? 300 : 80);
    if (c) out[k] = c;
  }
  const g = gradient(o.gradient);
  if (g) out.gradient = g;
  const tg = gradient(o.textGradient);
  if (tg) out.textGradient = tg;
  const nums: [string, number, number][] = [
    ['borderWidth', 0, 60],
    ['radius', 0, 2000],
    ['blur', 0, 100],
    ['backdropBlur', 0, 100],
    ['backdropSaturate', 0, 400],
    ['fontSize', 4, 600],
    ['fontWeight', 100, 1000],
    ['letterSpacing', -20, 100],
    ['lineHeight', 0.5, 4],
    ['padding', 0, 200],
  ];
  for (const [k, min, max] of nums) if (typeof o[k] === 'number') out[k] = n(o[k], min, min, max);
  if (o.align === 'left' || o.align === 'center' || o.align === 'right') out.align = o.align;
  if (o.valign === 'top' || o.valign === 'middle' || o.valign === 'bottom') out.valign = o.valign;
  if (o.objectFit === 'cover' || o.objectFit === 'contain' || o.objectFit === 'fill') out.objectFit = o.objectFit;
  if (typeof o.shape === 'string' && SHAPES.has(o.shape)) out.shape = o.shape;
  if (typeof o.mask === 'string' && MASKS.has(o.mask)) out.mask = o.mask;
  for (const k of ['uppercase', 'italic']) if (typeof o[k] === 'boolean') out[k] = o[k];
  if (Array.isArray(o.shadows)) {
    out.shadows = o.shadows.slice(0, 6).flatMap((x) => {
      if (!isObj(x)) return [];
      const c = css(x.color, 40);
      return c ? [{ x: n(x.x, 0, -500, 500), y: n(x.y, 0, -500, 500), blur: n(x.blur, 0, 0, 500), spread: n(x.spread, 0, -200, 200), color: c, inset: x.inset === true }] : [];
    });
  }
  return out as Layer['style'];
}

function strList(v: unknown, max: number, len: number): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max).map((x) => x.slice(0, len)) : [];
}

/** Andamenti ammessi per i fotogrammi chiave: elenco chiuso, nessun testo CSS libero. */
const EASING_RE = /^(linear|ease|ease-in|ease-out|ease-in-out|step-start|step-end|cubic-bezier\((\s*-?\d*\.?\d+\s*,){3}\s*-?\d*\.?\d+\s*\)|steps\(\s*\d{1,3}\s*(,\s*(start|end|jump-none|jump-both|jump-start|jump-end))?\s*\))$/;

/** Fotogrammi chiave (M5): numeri limitati, ordinati per tempo, al massimo MAX_KEYFRAMES. */
export function keyframes(v: unknown[]): Keyframe[] {
  const out: Keyframe[] = [];
  for (const k of v.slice(0, MAX_KEYFRAMES)) {
    if (!isObj(k) || typeof k.at !== 'number' || !Number.isFinite(k.at)) continue;
    const f: Keyframe = { at: Math.round(n(k.at, 0, 0, 60_000)) };
    if (typeof k.x === 'number') f.x = n(k.x, 0, -10_000, 10_000);
    if (typeof k.y === 'number') f.y = n(k.y, 0, -10_000, 10_000);
    if (typeof k.scale === 'number') f.scale = n(k.scale, 1, 0, 20);
    if (typeof k.rotation === 'number') f.rotation = n(k.rotation, 0, -3600, 3600);
    if (typeof k.opacity === 'number') f.opacity = n(k.opacity, 1, 0, 1);
    if (typeof k.easing === 'string' && EASING_RE.test(k.easing.trim())) f.easing = k.easing.trim();
    out.push(f);
  }
  out.sort((a, b) => a.at - b.at);
  // Un solo fotogramma per istante.
  return out.filter((f, i) => i === 0 || f.at !== out[i - 1]!.at);
}

function layer(v: unknown, count: { n: number }, depth: number): Layer | null {
  if (!isObj(v)) return null;
  if (++count.n > MAX_LAYERS) throw new DocError(`Troppi livelli (massimo ${MAX_LAYERS})`);
  if (depth > 8) throw new DocError('Gruppi annidati troppo in profondità');
  const kind = typeof v.kind === 'string' && KINDS.has(v.kind) ? (v.kind as Layer['kind']) : null;
  if (!kind) return null;
  const a = isObj(v.anim) ? v.anim : {};
  const bind = isObj(v.bind) ? v.bind : {};
  const l: Layer = {
    id: /^[A-Za-z0-9_-]{1,40}$/.test(String(v.id)) ? String(v.id) : `l${count.n}${Math.random().toString(36).slice(2, 8)}`,
    name: s(v.name, kind, 80) || kind,
    kind,
    x: n(v.x, 0, -10_000, 10_000),
    y: n(v.y, 0, -10_000, 10_000),
    w: n(v.w, 100, 1, 10_000),
    h: n(v.h, 100, 1, 10_000),
    rotation: n(v.rotation, 0, -360, 360),
    opacity: n(v.opacity, 1, 0, 1),
    visible: b(v.visible, true),
    locked: b(v.locked, false),
    style: style(v.style),
    anim: { enter: step(a.enter, ENTER, 'none'), loop: step(a.loop, LOOP, 'none'), exit: step(a.exit, ENTER, 'fade') } as unknown as Layer["anim"],
    bind: { show: bind.show === 'event' ? 'event' : 'always', events: strList(bind.events, 20, 40), ...(typeof bind.minAmount === 'number' ? { minAmount: n(bind.minAmount, 0, 0, 1e9) } : {}), ...(typeof bind.platform === 'string' ? { platform: bind.platform.slice(0, 20) } : {}), ...(typeof bind.rewardTitle === 'string' && bind.rewardTitle ? { rewardTitle: bind.rewardTitle.slice(0, 80) } : {}) },
  };
  if (typeof v.text === 'string') l.text = v.text.slice(0, 2000);
  const src = cleanSrc(v.src);
  if (src) l.src = src;
  if (kind === 'svg' && typeof v.svg === 'string') {
    if (v.svg.length > 200_000) throw new DocError('SVG troppo grande');
    l.svg = sanitizeSvg(v.svg).svg;
  }
  if (typeof v.volume === 'number') l.volume = n(v.volume, 100, 0, 100);
  if (typeof v.loop === 'boolean') l.loop = v.loop;
  if (typeof v.muted === 'boolean') l.muted = v.muted;
  if (kind === 'group') l.children = (Array.isArray(v.children) ? v.children : []).map((c) => layer(c, count, depth + 1)).filter((x): x is Layer => !!x);
  if (kind === 'widget' && isObj(v.widget) && typeof v.widget.type === 'string' && WIDGETS.has(v.widget.type)) {
    const w = v.widget;
    l.widget = {
      type: w.type as NonNullable<Layer['widget']>['type'],
      ...(typeof w.metric === 'string' && ['follows', 'subs', 'donations', 'bits', 'points', 'custom'].includes(w.metric) ? { metric: w.metric as 'follows' } : {}),
      ...(typeof w.target === 'number' ? { target: n(w.target, 100, 1, 1e9) } : {}),
      ...(typeof w.goalVar === 'string' ? { goalVar: w.goalVar.slice(0, 60) } : {}),
      ...(typeof w.max === 'number' ? { max: n(w.max, 6, 1, 30) } : {}),
      ...(Array.isArray(w.events) ? { events: strList(w.events, 20, 40) } : {}),
      ...(typeof w.endsAt === 'string' && !Number.isNaN(Date.parse(w.endsAt)) ? { endsAt: w.endsAt } : {}),
      ...(typeof w.durationSec === 'number' ? { durationSec: n(w.durationSec, 300, 1, 86_400) } : {}),
      ...(typeof w.variable === 'string' ? { variable: w.variable.slice(0, 60) } : {}),
      ...(Array.isArray(w.items) ? { items: strList(w.items, 20, 200) } : {}),
      ...(typeof w.intervalMs === 'number' ? { intervalMs: n(w.intervalMs, 5000, 1000, 120_000) } : {}),
      ...(typeof w.label === 'string' ? { label: w.label.slice(0, 80) } : {}),
      ...(typeof w.goalId === 'string' && /^[0-9A-Za-z_-]{1,40}$/.test(w.goalId) ? { goalId: w.goalId } : {}),
      ...(typeof w.user === 'string' && /^(twitch|youtube|kick):\S{1,100}$/i.test(w.user) ? { user: w.user.toLowerCase() } : {}),
      ...(w.animate === 'none' || w.animate === 'count-up' ? { animate: w.animate } : {}),
      ...(typeof w.period === 'string' && ['stream', 'week', 'month', 'all'].includes(w.period) ? { period: w.period as 'stream' } : {}),
    };
  }
  if (Array.isArray(v.keyframes) && v.keyframes.length) l.keyframes = keyframes(v.keyframes);
  if (l.keyframes?.length && v.keyframesLoop === true) l.keyframesLoop = true;
  if (kind === 'particles' && isObj(v.particles)) {
    const p = v.particles;
    l.particles = {
      count: n(p.count, 40, 1, 150),
      color: css(p.color, 200) ?? '#ffffff',
      shape: (['dot', 'spark', 'square', 'heart', 'star'] as const).find((x) => x === p.shape) ?? 'dot',
      speed: n(p.speed, 1, 0.01, 10),
      direction: (['up', 'down', 'burst', 'drift'] as const).find((x) => x === p.direction) ?? 'drift',
      size: n(p.size, 6, 1, 60),
    };
  }
  if (kind === 'custom' && isObj(v.custom)) {
    const c = v.custom;
    const code = (k: string) => {
      const t = typeof c[k] === 'string' ? (c[k] as string) : '';
      if (t.length > 500_000) throw new DocError('Codice personalizzato troppo grande');
      return t;
    };
    const fields: NonNullable<Layer['custom']>['fields'] = {};
    if (isObj(c.fields)) {
      for (const [k, f] of Object.entries(c.fields).slice(0, 100)) {
        if (!/^[A-Za-z_][\w-]{0,40}$/.test(k) || !isObj(f)) continue;
        const val = f.value;
        fields[k] = {
          type: s(f.type, 'text', 30),
          ...(typeof f.label === 'string' ? { label: f.label.slice(0, 80) } : {}),
          ...(['string', 'number', 'boolean'].includes(typeof val) || val === null ? { value: typeof val === 'string' ? val.slice(0, 2000) : val } : Array.isArray(val) ? { value: strList(val, 20, 500) } : {}),
          ...(isObj(f.options) ? { options: Object.fromEntries(Object.entries(f.options).slice(0, 50).map(([a, bb]) => [a.slice(0, 60), String(bb).slice(0, 80)])) } : {}),
          ...(typeof f.min === 'number' ? { min: f.min } : {}),
          ...(typeof f.max === 'number' ? { max: f.max } : {}),
          ...(typeof f.step === 'number' ? { step: f.step } : {}),
          ...(typeof f.group === 'string' ? { group: f.group.slice(0, 60) } : {}),
        };
      }
    }
    l.custom = {
      html: code('html'),
      css: code('css'),
      js: code('js'),
      fields,
      compat: c.compat === 'streamelements' ? 'streamelements' : 'none',
      allowNetwork: strList(c.allowNetwork, 20, 120).filter((h) => /^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?$/i.test(h)),
      ...(typeof c.packageId === 'string' && /^[0-9A-Z]{26}$/.test(c.packageId) ? { packageId: c.packageId } : {}),
      ...(typeof c.entry === 'string' && !c.entry.includes('..') ? { entry: c.entry.slice(0, 240) } : {}),
    };
  }
  return l;
}

export function cleanDoc(v: unknown): OverlayDoc {
  if (!isObj(v)) throw new DocError('Documento overlay non valido');
  if (v.format !== undefined && v.format !== 'streamforge.overlay') throw new DocError('Formato del documento non riconosciuto');
  const st = isObj(v.settings) ? v.settings : {};
  const count = { n: 0 };
  const doc: OverlayDoc = {
    format: 'streamforge.overlay',
    version: 1,
    width: Math.round(n(v.width, 1920, 100, 7680)),
    height: Math.round(n(v.height, 1080, 100, 7680)),
    background: css(v.background, 200) ?? 'transparent',
    alertDurationMs: n(v.alertDurationMs, 6000, 1000, 60_000),
    settings: { reducedMotion: st.reducedMotion === 'ignore' ? 'ignore' : 'respect', effects: b(st.effects, true), intensity: n(st.intensity, 1, 0, 2), speed: n(st.speed, 1, 0.25, 4) },
    variables: (Array.isArray(v.variables) ? v.variables : []).slice(0, 50).flatMap((x) => {
      if (!isObj(x) || typeof x.key !== 'string' || !/^[A-Za-z_][\w]{0,40}$/.test(x.key)) return [];
      const type = (['color', 'text', 'number', 'image', 'bool'] as const).find((t) => t === x.type) ?? 'text';
      const val = typeof x.value === 'string' ? x.value.slice(0, 500) : typeof x.value === 'number' || typeof x.value === 'boolean' ? x.value : '';
      return [{ key: x.key, label: s(x.label, x.key, 80), type, value: val }];
    }),
    layers: (Array.isArray(v.layers) ? v.layers : []).map((l) => layer(l, count, 0)).filter((x): x is Layer => !!x),
  };
  const snd = cleanSrc(v.alertSound);
  if (snd) doc.alertSound = snd;
  if (typeof v.alertVolume === 'number') doc.alertVolume = n(v.alertVolume, 80, 0, 100);
  if (isObj(v.labels)) doc.labels = Object.fromEntries(Object.entries(v.labels).slice(0, 40).filter(([k]) => /^[a-z_]{1,30}$/.test(k)).map(([k, x]) => [k, String(x).slice(0, 60)]));
  return doc;
}

/** Risorse locali citate dal documento (per l'esportazione e il controllo delle risorse mancanti). */
export function docAssets(doc: OverlayDoc): string[] {
  const out = new Set<string>();
  const visit = (ls: Layer[]) => {
    for (const l of ls) {
      if (l.src?.startsWith('asset:')) out.add(l.src.slice(6));
      if (l.children) visit(l.children);
    }
  };
  visit(doc.layers);
  if (doc.alertSound?.startsWith('asset:')) out.add(doc.alertSound.slice(6));
  return [...out];
}

export function docPackages(doc: OverlayDoc): string[] {
  const out = new Set<string>();
  const visit = (ls: Layer[]) => {
    for (const l of ls) {
      if (l.custom?.packageId) out.add(l.custom.packageId);
      if (l.children) visit(l.children);
    }
  };
  visit(doc.layers);
  return [...out];
}
