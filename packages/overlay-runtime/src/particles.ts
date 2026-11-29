import type { BuiltinVisual, Layer } from '@streamforge/shared';

// Particelle su canvas, limitate (≤ 150) e fermate quando l'elemento esce dalla pagina.
// Usate dai livelli "particles" dell'Overlay Studio e dagli effetti visivi integrati.

type P = NonNullable<Layer['particles']>;
interface Part {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  rot: number;
  vr: number;
  c: string;
  life: number;
}

const MAX = 150;

function drawShape(g: CanvasRenderingContext2D, s: P['shape'] | 'emoji', p: Part, emoji?: string) {
  g.save();
  g.translate(p.x, p.y);
  g.rotate(p.rot);
  g.fillStyle = p.c;
  g.globalAlpha = Math.max(0, Math.min(1, p.life));
  const r = p.r;
  switch (s) {
    case 'square':
      g.fillRect(-r, -r * 0.6, r * 2, r * 1.2);
      break;
    case 'spark':
      g.beginPath();
      for (let i = 0; i < 4; i++) {
        g.rotate(Math.PI / 2);
        g.moveTo(0, 0);
        g.quadraticCurveTo(r * 0.25, r * 0.25, 0, r * 1.6);
        g.quadraticCurveTo(-r * 0.25, r * 0.25, 0, 0);
      }
      g.fill();
      break;
    case 'heart':
      g.beginPath();
      g.moveTo(0, r * 0.6);
      g.bezierCurveTo(-r * 1.4, -r * 0.4, -r * 0.5, -r * 1.3, 0, -r * 0.45);
      g.bezierCurveTo(r * 0.5, -r * 1.3, r * 1.4, -r * 0.4, 0, r * 0.6);
      g.fill();
      break;
    case 'star':
      g.beginPath();
      for (let i = 0; i < 10; i++) {
        const a = (i * Math.PI) / 5;
        const rr = i % 2 ? r * 0.45 : r;
        g.lineTo(Math.sin(a) * rr, -Math.cos(a) * rr);
      }
      g.closePath();
      g.fill();
      break;
    case 'emoji':
      g.font = `${r * 2.4}px serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(emoji ?? '🎉', 0, 0);
      break;
    default:
      g.beginPath();
      g.arc(0, 0, r, 0, Math.PI * 2);
      g.fill();
  }
  g.restore();
}

export interface ParticleHandle {
  stop(): void;
}

export function startParticles(host: HTMLElement, cfg: P & { once?: boolean; emoji?: string[]; gravity?: number }, w: number, h: number): ParticleHandle {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
  host.append(canvas);
  const g = canvas.getContext('2d');
  const colors = cfg.color.split(',').map((c) => c.trim()).filter(Boolean);
  const n = Math.min(MAX, Math.max(1, cfg.count));
  const speed = Math.max(0.05, cfg.speed);
  const parts: Part[] = [];
  const spawn = (initial: boolean): Part => {
    const c = colors[Math.floor(Math.random() * colors.length)] ?? '#fff';
    const r = cfg.size * (0.5 + Math.random());
    const base = { r, rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 0.1, c, life: 1 };
    switch (cfg.direction) {
      case 'up':
        return { ...base, x: Math.random() * w, y: initial ? Math.random() * h : h + r, vx: (Math.random() - 0.5) * 0.4, vy: -(0.6 + Math.random()) * speed };
      case 'down':
        return { ...base, x: Math.random() * w, y: initial ? Math.random() * h : -r, vx: (Math.random() - 0.5) * 0.8, vy: (0.6 + Math.random()) * speed };
      case 'burst': {
        const a = Math.random() * Math.PI * 2;
        const v = (2 + Math.random() * 6) * speed;
        return { ...base, x: w / 2, y: h / 2, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 2 * speed };
      }
      default:
        return { ...base, x: Math.random() * w, y: Math.random() * h, vx: (Math.random() - 0.5) * speed, vy: (Math.random() - 0.5) * speed };
    }
  };
  for (let i = 0; i < n; i++) parts.push(spawn(true));
  let raf = 0;
  let stopped = false;
  const gravity = cfg.gravity ?? (cfg.direction === 'burst' ? 0.12 : 0);
  const frame = () => {
    if (stopped || !canvas.isConnected || !g) return;
    g.clearRect(0, 0, w, h);
    let alive = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      p.x += p.vx;
      p.y += p.vy;
      p.vy += gravity;
      p.rot += p.vr;
      if (cfg.direction === 'burst') p.life -= 0.008;
      const out = p.y < -50 || p.y > h + 50 || p.x < -50 || p.x > w + 50 || p.life <= 0;
      if (out) {
        if (cfg.once || cfg.direction === 'burst') continue;
        parts[i] = spawn(false);
      }
      alive++;
      const emoji = cfg.emoji ? cfg.emoji[i % cfg.emoji.length] : undefined;
      drawShape(g, cfg.emoji ? 'emoji' : cfg.shape, parts[i]!, emoji);
    }
    if (alive === 0 && (cfg.once || cfg.direction === 'burst')) {
      // Un'esplosione finita si ripete solo nei livelli permanenti.
      if (cfg.once) return;
      for (let i = 0; i < n; i++) parts[i] = spawn(true);
    }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return {
    stop() {
      stopped = true;
      cancelAnimationFrame(raf);
      canvas.remove();
    },
  };
}

/** Effetti visivi integrati per gli effetti interattivi (nessuna GIF esterna necessaria). */
export function builtinVisual(host: HTMLElement, name: BuiltinVisual | string, w: number, h: number): ParticleHandle {
  const svgEl = (markup: string, css: string, keyframes: Keyframe[], ms: number) => {
    const d = document.createElement('div');
    d.style.cssText = `position:absolute;${css}`;
    const parsed = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
    d.append(document.importNode(parsed, true));
    host.append(d);
    d.animate(keyframes, { duration: ms, fill: 'forwards', easing: 'cubic-bezier(.2,.8,.2,1)' });
    return { stop: () => d.remove() };
  };
  switch (name) {
    case 'confetti':
    case 'party':
      return startParticles(host, { count: 140, color: '#f43f5e,#f59e0b,#10b981,#3b82f6,#a855f7,#facc15', shape: 'square', speed: 1.2, direction: 'burst', size: 7, once: true }, w, h);
    case 'hearts':
      return startParticles(host, { count: 60, color: '#fb7185,#f43f5e,#fda4af', shape: 'heart', speed: 1.4, direction: 'up', size: 16 }, w, h);
    case 'stars':
      return startParticles(host, { count: 70, color: '#fde68a,#facc15,#fff', shape: 'star', speed: 1, direction: 'burst', size: 12, once: true }, w, h);
    case 'snow':
      return startParticles(host, { count: 120, color: '#ffffff,#e0f2fe', shape: 'dot', speed: 0.8, direction: 'down', size: 4 }, w, h);
    case 'fire':
      return startParticles(host, { count: 120, color: '#f97316,#ef4444,#facc15', shape: 'dot', speed: 2.2, direction: 'up', size: 9 }, w, h);
    case 'emoji-rain':
      return startParticles(host, { count: 50, color: '#fff', shape: 'dot', speed: 1.6, direction: 'down', size: 18, emoji: ['😂', '🔥', '💜', '🎉', '😮', '👏'] }, w, h);
    case 'explosion': {
      const a = startParticles(host, { count: 120, color: '#fef08a,#f97316,#ef4444,#78716c', shape: 'dot', speed: 2.4, direction: 'burst', size: 10, once: true, gravity: 0.05 }, w, h);
      const b = svgEl('<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="48" fill="none" stroke="#fde68a" stroke-width="6"/></svg>', 'left:50%;top:50%;width:200px;height:200px;margin:-100px 0 0 -100px', [{ transform: 'scale(.2)', opacity: 1 }, { transform: 'scale(6)', opacity: 0 }], 900);
      return { stop: () => (a.stop(), b.stop()) };
    }
    case 'shockwave':
      return svgEl('<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="46" fill="none" stroke="#7dd3fc" stroke-width="5"/><circle cx="50" cy="50" r="30" fill="none" stroke="#e0f2fe" stroke-width="3"/></svg>', 'left:50%;top:50%;width:300px;height:300px;margin:-150px 0 0 -150px', [{ transform: 'scale(.1)', opacity: 1 }, { transform: 'scale(5)', opacity: 0 }], 1200);
    case 'bonk':
      return svgEl(
        '<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg"><rect x="54" y="40" width="12" height="76" rx="4" fill="#a16207"/><rect x="14" y="8" width="92" height="44" rx="12" fill="#e5e7eb" stroke="#1f2937" stroke-width="5"/><text x="60" y="38" font-family="Inter Variable,system-ui,sans-serif" font-size="22" font-weight="900" text-anchor="middle" fill="#1f2937">BONK</text></svg>',
        'left:50%;top:50%;width:320px;height:320px;margin:-260px 0 0 -60px;transform-origin:20% 90%',
        [{ transform: 'rotate(-70deg)' }, { transform: 'rotate(10deg)', offset: 0.35 }, { transform: 'rotate(-6deg)', offset: 0.5 }, { transform: 'rotate(0deg)' }],
        700,
      );
    case 'lightning':
      return svgEl('<svg viewBox="0 0 100 200" xmlns="http://www.w3.org/2000/svg"><path d="M60 0L20 110h30L30 200 85 80H55L75 0z" fill="#fef9c3" stroke="#facc15" stroke-width="3"/></svg>', 'left:50%;top:0;width:220px;height:100%;margin-left:-110px', [{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 0.2, offset: 0.2 }, { opacity: 1, offset: 0.3 }, { opacity: 0 }], 900);
    case 'rainbow':
      return svgEl('<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg"><g fill="none" stroke-width="9">' + ['#ef4444', '#f97316', '#facc15', '#22c55e', '#3b82f6', '#8b5cf6'].map((c, i) => `<path d="M${10 + i * 9} 100a${90 - i * 9} ${90 - i * 9} 0 0 1 ${180 - i * 18} 0" stroke="${c}"/>`).join('') + '</g></svg>', 'left:10%;top:10%;width:80%;height:80%', [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], 1200);
    default:
      return startParticles(host, { count: 80, color: '#fff', shape: 'spark', speed: 1, direction: 'burst', size: 8, once: true }, w, h);
  }
}
