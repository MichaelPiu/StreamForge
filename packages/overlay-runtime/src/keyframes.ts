import { KEYFRAME_PROPS, type Keyframe, type Layer } from '@streamforge/shared';

// Fotogrammi chiave dei livelli (M5): compilati per la Web Animations API, solo transform e opacity
// (composizione sulla GPU, nessun layout). Si applicano all'elemento del livello, includendo la sua
// rotazione di base, così non interferiscono con ingresso e permanenza, che animano il contenuto interno.

type Prop = (typeof KEYFRAME_PROPS)[number];
const BASE: Record<Prop, number> = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 };

export interface CompiledKeyframes {
  frames: Record<string, string | number>[];
  duration: number;
  iterations: number;
}

/** Riempie i valori mancanti interpolando tra i fotogrammi vicini (o tenendo il più vicino). */
export function resolveKeyframes(kfs: Keyframe[]): Required<Pick<Keyframe, Prop | 'at'>>[] {
  const list = [...kfs].sort((a, b) => a.at - b.at);
  return list.map((k, i) => {
    const out = { at: k.at } as Required<Pick<Keyframe, Prop | 'at'>>;
    for (const p of KEYFRAME_PROPS) {
      if (typeof k[p] === 'number') {
        out[p] = k[p]!;
        continue;
      }
      let prev = -1;
      for (let j = i - 1; j >= 0; j--) if (typeof list[j]![p] === 'number') { prev = j; break; }
      let next = -1;
      for (let j = i + 1; j < list.length; j++) if (typeof list[j]![p] === 'number') { next = j; break; }
      if (prev >= 0 && next >= 0) {
        const a = list[prev]!;
        const b = list[next]!;
        const t = b.at === a.at ? 0 : (k.at - a.at) / (b.at - a.at);
        out[p] = a[p]! + (b[p]! - a[p]!) * t;
      } else if (prev >= 0) out[p] = list[prev]![p]!;
      else if (next >= 0) out[p] = list[next]![p]!;
      else out[p] = BASE[p];
    }
    return out;
  });
}

/**
 * Fotogrammi per `Element.animate`. `speed` divide i tempi come le altre animazioni dell'overlay.
 * Restituisce null se non c'è nulla da animare (meno di due fotogrammi o durata zero).
 */
export function compileKeyframes(layer: Pick<Layer, 'keyframes' | 'keyframesLoop' | 'rotation' | 'opacity'>, speed = 1): CompiledKeyframes | null {
  const kfs = layer.keyframes ?? [];
  if (kfs.length < 2) return null;
  const r = resolveKeyframes(kfs);
  const start = r[0]!.at;
  const end = r[r.length - 1]!.at;
  const s = speed > 0 ? speed : 1;
  const duration = end / s;
  if (end - start <= 0 || duration <= 0) return null;
  const frames: Record<string, string | number>[] = [];
  // Prima del primo fotogramma il livello resta nello stato del primo fotogramma.
  if (start > 0) frames.push({ ...frameOf(r[0]!, layer), offset: 0 });
  r.forEach((k, i) => {
    const f: Record<string, string | number> = { ...frameOf(k, layer), offset: Math.round((k.at / end) * 10_000) / 10_000 };
    const easing = kfs.find((x) => x.at === k.at)?.easing;
    if (easing && i < r.length - 1) f.easing = easing;
    frames.push(f);
  });
  return { frames, duration, iterations: layer.keyframesLoop ? Infinity : 1 };
}

function frameOf(k: Required<Pick<Keyframe, Prop>>, layer: Pick<Layer, 'rotation' | 'opacity'>): Record<string, string | number> {
  const rot = (layer.rotation ?? 0) + k.rotation;
  return {
    transform: `translate(${round(k.x)}px, ${round(k.y)}px) rotate(${round(rot)}deg) scale(${round(k.scale)})`,
    opacity: round(Math.max(0, Math.min(1, (layer.opacity ?? 1) * k.opacity))),
  };
}

const round = (n: number) => Math.round(n * 1000) / 1000;
