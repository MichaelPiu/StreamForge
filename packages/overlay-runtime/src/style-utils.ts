import type { Gradient, LayerStyle } from '@streamforge/shared';

export function cssGradient(g: Gradient): string {
  const stops = g.stops.map((s) => `${s.color} ${Math.round(s.at * 100)}%`).join(', ');
  if (g.type === 'radial') return `radial-gradient(circle at 50% 50%, ${stops})`;
  if (g.type === 'conic') return `conic-gradient(from ${g.angle}deg, ${stops})`;
  return `linear-gradient(${g.angle}deg, ${stops})`;
}

const CLIP: Record<string, string> = {
  hexagon: 'polygon(25% 0, 75% 0, 100% 50%, 75% 100%, 25% 100%, 0 50%)',
  diamond: 'polygon(50% 0, 100% 50%, 50% 100%, 0 50%)',
  parallelogram: 'polygon(6% 0, 100% 0, 94% 100%, 0 100%)',
  chevron: 'polygon(0 0, 60% 0, 100% 50%, 60% 100%, 0 100%, 40% 50%)',
};

/** Contorno di un poligono di clip-path come immagine SVG (larghezza in px costante, metà resta fuori dal ritaglio). */
function polygonStroke(clip: string, color: string, width: number): string | null {
  if (!/^[#a-zA-Z0-9(),.%\s-]{1,60}$/.test(color)) return null;
  const pts = clip.replace(/^polygon\(|\)$/g, '').split(',').map((p) => p.trim().split(/\s+/).map((v) => parseFloat(v) || 0).join(',')).join(' ');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><polygon points="${pts}" fill="none" stroke="${color}" stroke-width="${Math.min(40, width * 2)}" vector-effect="non-scaling-stroke" stroke-linejoin="miter"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") center / 100% 100% no-repeat`;
}

const MASK: Record<string, string> = {
  'fade-x': 'linear-gradient(90deg, transparent, #000 15%, #000 85%, transparent)',
  'fade-y': 'linear-gradient(180deg, transparent, #000 25%, #000 75%, transparent)',
  ellipse: 'radial-gradient(ellipse at center, #000 55%, transparent 72%)',
};

/** Applica lo stile di un livello. Solo proprietà CSS note: nessuna stringa arbitraria. */
export function applyStyle(el: HTMLElement, s: LayerStyle, kind: string): void {
  const st = el.style;
  if (kind !== 'text' && kind !== 'widget') {
    if (s.gradient) st.background = cssGradient(s.gradient);
    else if (s.fill) st.background = s.fill;
  } else if (kind === 'text' && (s.fill || s.gradient)) {
    st.background = s.gradient ? cssGradient(s.gradient) : (s.fill ?? '');
  }
  if (s.borderWidth && s.borderColor) {
    const outline = s.shape && CLIP[s.shape] ? polygonStroke(CLIP[s.shape]!, s.borderColor, s.borderWidth) : null;
    // Sulle forme ritagliate (clip-path) un bordo CSS seguirebbe il rettangolo e verrebbe tagliato
    // sui lati obliqui: il contorno si disegna come SVG lungo il poligono, sopra lo sfondo.
    if (outline) st.background = st.background ? `${outline}, ${st.background}` : outline;
    else st.border = `${s.borderWidth}px solid ${s.borderColor}`;
  }
  if (s.radius !== undefined) st.borderRadius = s.shape === 'ellipse' ? '50%' : `${s.radius}px`;
  if (s.shape === 'ellipse') st.borderRadius = '50%';
  if (s.shape === 'blob') st.borderRadius = '42% 58% 63% 37% / 41% 44% 56% 59%';
  if (s.shape && CLIP[s.shape]) st.clipPath = CLIP[s.shape]!;
  if (s.shadows?.length && kind !== 'widget') st.boxShadow = s.shadows.map((x) => `${x.inset ? 'inset ' : ''}${x.x}px ${x.y}px ${x.blur}px ${x.spread}px ${x.color}`).join(', ');
  const filters: string[] = [];
  if (s.blur) filters.push(`blur(${s.blur}px)`);
  if (filters.length) st.filter = filters.join(' ');
  if (s.backdropBlur) {
    const v = `blur(${s.backdropBlur}px) saturate(${s.backdropSaturate ?? 140}%)`;
    st.backdropFilter = v;
    (st as unknown as Record<string, string>).webkitBackdropFilter = v;
  }
  if (s.blend) st.mixBlendMode = s.blend;
  if (s.mask && s.mask !== 'none') {
    if (s.mask === 'hexagon' || s.mask === 'diamond') st.clipPath = CLIP[s.mask]!;
    else if (s.mask === 'rounded') {
      st.borderRadius = '24px';
      st.overflow = 'hidden';
    } else if (MASK[s.mask]) {
      st.maskImage = MASK[s.mask]!;
      (st as unknown as Record<string, string>).webkitMaskImage = MASK[s.mask]!;
    }
  }
  if (kind === 'text' || kind === 'widget') {
    if (s.color) st.color = s.color;
    if (s.fontFamily) st.fontFamily = s.fontFamily;
    if (s.fontSize) st.fontSize = `${s.fontSize}px`;
    if (s.fontWeight) st.fontWeight = String(s.fontWeight);
    if (s.letterSpacing) st.letterSpacing = `${s.letterSpacing}px`;
    if (s.lineHeight) st.lineHeight = String(s.lineHeight);
    if (s.align) st.textAlign = s.align;
    if (s.uppercase) st.textTransform = 'uppercase';
    if (s.italic) st.fontStyle = 'italic';
    if (s.textShadow) st.textShadow = s.textShadow;
    if (s.textStroke) {
      (st as unknown as Record<string, string>).webkitTextStroke = s.textStroke;
      st.setProperty('paint-order', 'stroke fill');
    }
    if (s.padding) st.padding = `${s.padding}px`;
  }
}

export function applyTextGradient(span: HTMLElement, s: LayerStyle): void {
  if (!s.textGradient) return;
  span.style.background = cssGradient(s.textGradient);
  (span.style as unknown as Record<string, string>).webkitBackgroundClip = 'text';
  span.style.backgroundClip = 'text';
  span.style.color = 'transparent';
  (span.style as unknown as Record<string, string>).webkitTextFillColor = 'transparent';
}
