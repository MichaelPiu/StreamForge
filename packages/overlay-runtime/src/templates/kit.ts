import type { Gradient, Layer, LayerStyle, OverlayDoc, Shadow, TemplateMeta, WidgetConfig } from '@streamforge/shared';
import { anim, layer, newDoc } from '../doc.ts';

// Mattoncini per comporre i template. Ogni template è un documento normale dell'Overlay
// Studio: dopo l'installazione l'utente lo modifica nell'editor come qualsiasi altro overlay.

export interface Template {
  meta: TemplateMeta;
  build(): OverlayDoc;
}

export const F = {
  sans: 'Inter Variable, Inter, system-ui, sans-serif',
  display: 'Space Grotesk Variable, Inter Variable, system-ui, sans-serif',
  tech: 'Orbitron Variable, Space Grotesk Variable, Inter Variable, sans-serif',
  pixel: '"Press Start 2P", ui-monospace, monospace',
  serif: 'Playfair Display Variable, Georgia, serif',
  mono: 'JetBrains Mono Variable, ui-monospace, monospace',
};

export const lin = (angle: number, ...stops: string[]): Gradient => ({ type: 'linear', angle, stops: stops.map((color, i) => ({ color, at: stops.length === 1 ? 0 : i / (stops.length - 1) })) });
export const rad = (...stops: string[]): Gradient => ({ type: 'radial', angle: 0, stops: stops.map((color, i) => ({ color, at: i / Math.max(1, stops.length - 1) })) });
export const conic = (angle: number, ...stops: string[]): Gradient => ({ type: 'conic', angle, stops: stops.map((color, i) => ({ color, at: i / Math.max(1, stops.length - 1) })) });
export const sh = (x: number, y: number, blur: number, color: string, spread = 0, inset = false): Shadow => ({ x, y, blur, spread, color, inset });
export const glow = (color: string, blur = 24): Shadow[] => [sh(0, 0, blur, color), sh(0, 0, blur * 2.5, color)];

type Box = { x: number; y: number; w: number; h: number };
type Opts = Partial<Layer>;

export const ALERT = (events: string[]): Layer['bind'] => ({ show: 'event', events });

export function box(name: string, b: Box, style: LayerStyle, o: Opts = {}): Layer {
  return layer('shape', { name, ...b, style, ...o });
}
export function text(name: string, b: Box, content: string, style: LayerStyle, o: Opts = {}): Layer {
  return layer('text', { name, ...b, text: content, style: { fontFamily: F.sans, color: '#fff', fontSize: 32, fontWeight: 700, valign: 'middle', ...style }, ...o });
}
export function svg(name: string, b: Box, markup: string, o: Opts = {}): Layer {
  return layer('svg', { name, ...b, svg: markup, ...o });
}
export function img(name: string, b: Box, src: string, o: Opts = {}): Layer {
  return layer('image', { name, ...b, src, style: { objectFit: 'contain' }, ...o });
}
export function particles(name: string, b: Box, p: NonNullable<Layer['particles']>, o: Opts = {}): Layer {
  return layer('particles', { name, ...b, particles: p, ...o });
}
export function widget(name: string, b: Box, w: WidgetConfig, style: LayerStyle = {}, o: Opts = {}): Layer {
  return layer('widget', { name, ...b, widget: w, style: { fontFamily: F.sans, color: '#fff', fontSize: 24, ...style }, ...o });
}
export function group(name: string, b: Box, children: Layer[], o: Opts = {}): Layer {
  return layer('group', { name, ...b, children, ...o });
}

/** Alert standard: tutti i livelli del gruppo compaiono con l'evento. */
export function alertGroup(events: string[], b: Box, children: Layer[], enter: Parameters<typeof anim>[0] = 'spring-pop', exit: Parameters<typeof anim>[2] = 'fade', loop: Parameters<typeof anim>[1] = 'none'): Layer {
  return group('Alert', b, children, { bind: ALERT(events), anim: anim(enter, loop, exit, { enterMs: 800, exitMs: 500 }) });
}

export function doc(layers: Layer[], o: Partial<OverlayDoc> = {}): OverlayDoc {
  return newDoc({ layers, ...o });
}

// SVG originali riutilizzati dai template (disegnati per StreamForge).
export const ICONS = {
  heart: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M12 21s-7.5-4.6-9.6-9.2C.9 8.4 3 4.5 6.7 4.5c2.1 0 3.6 1.2 4.3 2.4.7-1.2 2.2-2.4 4.3-2.4 3.7 0 5.8 3.9 4.3 7.3C19.5 16.4 12 21 12 21z"/></svg>',
  star: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4 6.1 20.5l1.2-6.5L2.5 9.4l6.6-.9z"/></svg>',
  bolt: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M13.5 2L4 14h6.5L9.5 22 20 9.5h-6.6z"/></svg>',
  crown: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 11H5zM5 20h14v1.5H5z"/></svg>',
  gift: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M4 10h16v3H4zm1 4h6v7H5zm8 0h6v7h-6zM11 10h2v11h-2zM12 9c-2-3-6-4-6-1.5S10 9 12 9zm0 0c2-3 6-4 6-1.5S14 9 12 9z"/></svg>',
  coin: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" fill="currentColor"/><circle cx="12" cy="12" r="6.2" fill="none" stroke="#0006" stroke-width="1.6"/><path d="M12 8v8M9.8 10h3.4a1.6 1.6 0 010 3.2H10.8a1.6 1.6 0 000 3.2h3.4" stroke="#0008" stroke-width="1.4" fill="none"/></svg>',
  rocket: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M14 3c3.5 0 6 .9 7 1.9 1 1 1.9 3.5 1.9 7-2.7 2.7-6.1 5.3-9.4 6.6l-3.1-3.1C11.7 12.1 14.3 8.7 17 6 14.4 6.4 11.6 7.9 9 10.4L6.1 10C8.6 6.4 11 4 14 3zM5 15.5c-1.6.4-2.6 2-3 5 3-.4 4.6-1.4 5-3z"/></svg>',
  mic: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor"/><path d="M6 11a6 6 0 0012 0M12 17v4M8.5 21h7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>',
  music: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M9 18.5a2.5 2.5 0 11-2-2.45V5l12-2v12.5a2.5 2.5 0 11-2-2.45V7.2L9 8.6z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M4 4h16a1 1 0 011 1v11a1 1 0 01-1 1H9l-5 4v-4H4a1 1 0 01-1-1V5a1 1 0 011-1z"/></svg>',
  trophy: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M7 3h10v2h3v3a4 4 0 01-4 4h-.3A5 5 0 0113 15v3h3v3H8v-3h3v-3a5 5 0 01-2.7-3H8a4 4 0 01-4-4V5h3zm-1 4v1a2 2 0 002 2V7zm12 0h-2v3a2 2 0 002-2z"/></svg>',
  petal: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M12 2c3 3 5 6 5 9.5A5 5 0 0112 17a5 5 0 01-5-5.5C7 8 9 5 12 2z" opacity=".9"/></svg>',
  points: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M8 12l3 3 5-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

export const tint = (svgMarkup: string, color: string) => svgMarkup.replace(/currentColor/g, color);
