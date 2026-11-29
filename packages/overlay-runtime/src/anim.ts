import type { AnimPreset, AnimStep, LoopPreset } from '@streamforge/shared';

// Animazioni con la Web Animations API (Chromium ≥ 84: compatibile con il CEF di OBS).
// Solo transform, opacity, filter e clip-path: niente layout, niente lavoro sul backend.

export interface MotionPrefs {
  reduced: boolean;
  effects: boolean;
  intensity: number;
  speed: number;
}

type KF = Keyframe[];

/** Molla smorzata campionata: rimbalzo naturale senza librerie. */
function spring(from: number, to: number, stiffness = 170, damping = 12, samples = 24): number[] {
  const out: number[] = [];
  const w0 = Math.sqrt(stiffness);
  const zeta = damping / (2 * w0);
  const wd = w0 * Math.sqrt(Math.max(1e-6, 1 - zeta * zeta));
  for (let i = 0; i <= samples; i++) {
    const t = (i / samples) * 1.2;
    const e = Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
    out.push(to + (from - to) * e);
  }
  out[out.length - 1] = to;
  return out;
}

export function enterFrames(p: AnimPreset, k: number): KF {
  const d = 60 * k;
  switch (p) {
    case 'none':
      return [];
    case 'fade':
      return [{ opacity: 0 }, { opacity: 1 }];
    case 'slide-up':
      return [{ opacity: 0, transform: `translateY(${d}px)` }, { opacity: 1, transform: 'none' }];
    case 'slide-down':
      return [{ opacity: 0, transform: `translateY(${-d}px)` }, { opacity: 1, transform: 'none' }];
    case 'slide-left':
      return [{ opacity: 0, transform: `translateX(${d * 1.5}px)` }, { opacity: 1, transform: 'none' }];
    case 'slide-right':
      return [{ opacity: 0, transform: `translateX(${-d * 1.5}px)` }, { opacity: 1, transform: 'none' }];
    case 'zoom':
      return [{ opacity: 0, transform: `scale(${1 - 0.4 * k})` }, { opacity: 1, transform: 'none' }];
    case 'spring-pop': {
      const s = spring(0.2, 1, 220, 11);
      return s.map((v, i) => ({ transform: `scale(${v})`, opacity: Math.min(1, i / 4), offset: i / (s.length - 1) }));
    }
    case 'elastic': {
      const s = spring(-d * 2, 0, 260, 8);
      return s.map((v, i) => ({ transform: `translateY(${v}px) scaleY(${1 + (v / (d * 40 || 1)) * 0.5})`, opacity: Math.min(1, i / 3), offset: i / (s.length - 1) }));
    }
    case 'drop-bounce': {
      const s = spring(-d * 6, 0, 300, 9);
      return s.map((v, i) => ({ transform: `translateY(${v}px)`, opacity: Math.min(1, i / 2), offset: i / (s.length - 1) }));
    }
    case 'flip-3d':
      return [{ opacity: 0, transform: `perspective(900px) rotateY(${-90 * k}deg)` }, { opacity: 1, transform: 'perspective(900px) rotateY(0deg)' }];
    case 'tilt-3d':
      return [{ opacity: 0, transform: `perspective(900px) rotateX(${45 * k}deg) translateY(${d}px)` }, { opacity: 1, transform: 'perspective(900px) rotateX(0) translateY(0)' }];
    case 'glitch':
      return [
        { opacity: 0, transform: 'translate(0,0)', clipPath: 'inset(0 0 100% 0)', filter: 'none' },
        { opacity: 1, transform: `translate(${-8 * k}px, ${3 * k}px)`, clipPath: 'inset(10% 0 60% 0)', filter: `hue-rotate(${90 * k}deg)`, offset: 0.2 },
        { opacity: 0.6, transform: `translate(${10 * k}px, ${-2 * k}px)`, clipPath: 'inset(50% 0 20% 0)', offset: 0.4 },
        { opacity: 1, transform: `translate(${-4 * k}px, 0)`, clipPath: 'inset(0 0 40% 0)', filter: 'none', offset: 0.6 },
        { opacity: 1, transform: `translate(${3 * k}px, ${1 * k}px)`, clipPath: 'inset(30% 0 0 0)', offset: 0.8 },
        { opacity: 1, transform: 'none', clipPath: 'inset(0 0 0 0)', filter: 'none' },
      ];
    case 'rgb-split':
      return [
        { opacity: 0, filter: `drop-shadow(${-14 * k}px 0 0 #ff0040) drop-shadow(${14 * k}px 0 0 #00e5ff)`, transform: `scaleX(${1 + 0.15 * k})` },
        { opacity: 1, filter: `drop-shadow(${-6 * k}px 0 0 #ff0040) drop-shadow(${6 * k}px 0 0 #00e5ff)`, offset: 0.5 },
        { opacity: 1, filter: 'drop-shadow(0 0 0 #ff004000) drop-shadow(0 0 0 #00e5ff00)', transform: 'none' },
      ];
    case 'chromatic':
      return [
        { opacity: 0, filter: `drop-shadow(${8 * k}px ${4 * k}px 0 #ff00aa) drop-shadow(${-8 * k}px ${-4 * k}px 0 #00ffcc) blur(${4 * k}px)` },
        { opacity: 1, filter: 'drop-shadow(0 0 0 #ff00aa00) drop-shadow(0 0 0 #00ffcc00) blur(0)' },
      ];
    case 'blur-in':
      return [{ opacity: 0, filter: `blur(${18 * k}px)`, transform: `scale(${1 + 0.08 * k})` }, { opacity: 1, filter: 'blur(0)', transform: 'none' }];
    case 'liquid':
      return [
        { opacity: 0, transform: `scale(${1 - 0.5 * k}, ${1 + 0.3 * k})`, borderRadius: '50%' },
        { opacity: 1, transform: `scale(${1 + 0.08 * k}, ${1 - 0.06 * k})`, offset: 0.55 },
        { transform: `scale(${1 - 0.03 * k}, ${1 + 0.03 * k})`, offset: 0.8 },
        { opacity: 1, transform: 'none' },
      ];
    case 'morph':
      return [
        { opacity: 0, transform: 'scale(0.3) rotate(-20deg)', borderRadius: '50% 20% 50% 20%' },
        { opacity: 1, transform: 'scale(1.05) rotate(4deg)', borderRadius: '30% 50% 30% 50%', offset: 0.6 },
        { opacity: 1, transform: 'none' },
      ];
    case 'reveal-cinematic':
      return [
        { opacity: 0, clipPath: 'inset(48% 0 48% 0)', filter: `blur(${10 * k}px)`, letterSpacing: '0.4em' },
        { opacity: 1, clipPath: 'inset(0 0 0 0)', filter: 'blur(0)', letterSpacing: 'normal' },
      ];
    case 'reveal-wipe':
      return [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }];
    case 'light-sweep':
      return [{ opacity: 0, filter: 'brightness(3)' }, { opacity: 1, filter: 'brightness(1)' }];
    case 'typewriter':
      return [{ opacity: 1 }, { opacity: 1 }];
  }
  return [{ opacity: 0 }, { opacity: 1 }];
}

export function exitFrames(p: AnimPreset, k: number): KF {
  if (p === 'none') return [];
  if (p === 'typewriter') return [{ opacity: 1 }, { opacity: 0 }];
  if (p === 'reveal-wipe') return [{ clipPath: 'inset(0 0 0 0)' }, { clipPath: 'inset(0 0 0 100%)' }];
  if (p === 'reveal-cinematic') return [{ opacity: 1, clipPath: 'inset(0 0 0 0)' }, { opacity: 0, clipPath: 'inset(50% 0 50% 0)' }];
  if (p === 'spring-pop' || p === 'zoom' || p === 'elastic') return [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `scale(${1 - 0.4 * k})` }];
  if (p === 'drop-bounce') return [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateY(${120 * k}px)` }];
  return [...enterFrames(p, k)].reverse().map((f, i, a) => ({ ...f, offset: a.length > 1 ? i / (a.length - 1) : 1 }));
}

export function loopFrames(p: LoopPreset, k: number): KF {
  switch (p) {
    case 'none':
    case 'scanline':
    case 'shimmer':
    case 'holo':
    case 'light-sweep':
      return [];
    case 'float':
      return [{ transform: 'translateY(0)' }, { transform: `translateY(${-10 * k}px)` }, { transform: 'translateY(0)' }];
    case 'pulse':
      return [{ transform: 'scale(1)' }, { transform: `scale(${1 + 0.06 * k})` }, { transform: 'scale(1)' }];
    case 'breathe':
      return [{ opacity: 1, transform: 'scale(1)' }, { opacity: 0.82, transform: `scale(${1 + 0.03 * k})` }, { opacity: 1, transform: 'scale(1)' }];
    case 'neon-pulse':
      return [
        { filter: 'brightness(1) saturate(1)', opacity: 1 },
        { filter: `brightness(${1 + 0.35 * k}) saturate(${1 + 0.4 * k})`, opacity: 1, offset: 0.45 },
        { filter: 'brightness(0.6)', opacity: 0.7, offset: 0.5 },
        { filter: `brightness(${1 + 0.25 * k})`, opacity: 1, offset: 0.55 },
        { filter: 'brightness(1) saturate(1)', opacity: 1 },
      ];
    case 'glitch':
      return [
        { transform: 'none', clipPath: 'inset(0 0 0 0)' },
        { transform: 'none', clipPath: 'inset(0 0 0 0)', offset: 0.86 },
        { transform: `translate(${-6 * k}px, ${2 * k}px)`, clipPath: 'inset(20% 0 55% 0)', offset: 0.88 },
        { transform: `translate(${6 * k}px, ${-1 * k}px)`, clipPath: 'inset(60% 0 10% 0)', offset: 0.91 },
        { transform: `translate(${-3 * k}px, 0)`, clipPath: 'inset(5% 0 75% 0)', offset: 0.94 },
        { transform: 'none', clipPath: 'inset(0 0 0 0)', offset: 0.97 },
        { transform: 'none', clipPath: 'inset(0 0 0 0)' },
      ];
    case 'chromatic':
      return [
        { filter: 'drop-shadow(0 0 0 #ff00aa00) drop-shadow(0 0 0 #00ffcc00)' },
        { filter: `drop-shadow(${3 * k}px 0 0 #ff00aaaa) drop-shadow(${-3 * k}px 0 0 #00ffccaa)` },
        { filter: 'drop-shadow(0 0 0 #ff00aa00) drop-shadow(0 0 0 #00ffcc00)' },
      ];
    case 'rgb-cycle':
      return [{ filter: 'hue-rotate(0deg)' }, { filter: 'hue-rotate(360deg)' }];
    case 'wobble':
      return [{ transform: 'rotate(0)' }, { transform: `rotate(${-3 * k}deg)` }, { transform: `rotate(${3 * k}deg)` }, { transform: 'rotate(0)' }];
    case 'spin':
      return [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }];
    case 'liquid':
      return [
        { borderRadius: '42% 58% 63% 37% / 41% 44% 56% 59%' },
        { borderRadius: '63% 37% 41% 59% / 58% 36% 64% 42%' },
        { borderRadius: '38% 62% 52% 48% / 62% 54% 46% 38%' },
        { borderRadius: '42% 58% 63% 37% / 41% 44% 56% 59%' },
      ];
  }
  return [];
}

/** Effetti di permanenza realizzati con un elemento sovrapposto (gradiente animato). */
export const OVERLAY_LOOPS = new Set<LoopPreset>(['scanline', 'shimmer', 'holo', 'light-sweep']);

export function scale(step: AnimStep, prefs: MotionPrefs): { duration: number; delay: number; k: number } {
  const speed = prefs.speed > 0 ? prefs.speed : 1;
  return { duration: Math.max(0, step.durationMs / speed), delay: Math.max(0, step.delayMs / speed), k: Math.max(0, Math.min(2, step.intensity * prefs.intensity)) };
}

export const EASE: Record<string, string> = {
  smooth: 'cubic-bezier(.22,.61,.36,1)',
  out: 'cubic-bezier(.16,1,.3,1)',
  in: 'cubic-bezier(.7,0,.84,0)',
  linear: 'linear',
};

/** Testo che si scrive lettera per lettera (rispetta la velocità; nessun HTML). */
export function typewriter(el: HTMLElement, full: string, durationMs: number, delayMs: number): () => void {
  const chars = [...full];
  el.textContent = '';
  let cancelled = false;
  const start = performance.now() + delayMs;
  const per = chars.length ? Math.max(12, durationMs / chars.length) : durationMs;
  const tick = (now: number) => {
    if (cancelled) return;
    const n = Math.max(0, Math.min(chars.length, Math.floor((now - start) / per)));
    el.textContent = chars.slice(0, n).join('');
    if (n < chars.length) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return () => {
    cancelled = true;
    el.textContent = full;
  };
}

/** Numero che conta fino al valore (contatori, obiettivi). */
export function countTo(el: HTMLElement, from: number, to: number, durationMs: number, format: (n: number) => string): void {
  const start = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / Math.max(1, durationMs));
    const e = 1 - (1 - t) ** 3;
    el.textContent = format(from + (to - from) * e);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
