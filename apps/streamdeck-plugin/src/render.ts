import { sanitizeDiagnosticMessage, type StreamDeckStateSnapshot } from './state.ts';

export type ActionViewTone = 'neutral' | 'ok' | 'active' | 'live' | 'warning' | 'danger' | 'loading';

export interface ActionViewSpec {
  readonly badge: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly title?: string;
  readonly tone: ActionViewTone;
  readonly indicator?: boolean;
}

export interface ActionView {
  readonly title: string;
  readonly svg: string;
  readonly image: string;
  readonly tone: ActionViewTone;
}

interface TonePalette {
  readonly bgTop: string;
  readonly bgBottom: string;
  readonly border: string;
  readonly badgeBg: string;
  readonly badgeText: string;
  readonly labelText: string;
  readonly subtitleText: string;
  readonly indicator: string;
}

const TONE_PALETTES: Readonly<Record<ActionViewTone, TonePalette>> = {
  neutral: {
    bgTop: '#181c24',
    bgBottom: '#11141a',
    border: '#343b4a',
    badgeBg: '#272d3a',
    badgeText: '#cbd5e1',
    labelText: '#f8fafc',
    subtitleText: '#94a3b8',
    indicator: '#64748b',
  },
  ok: {
    bgTop: '#11261e',
    bgBottom: '#0b1914',
    border: '#1f7a53',
    badgeBg: '#164e37',
    badgeText: '#86efac',
    labelText: '#f0fdf4',
    subtitleText: '#86efac',
    indicator: '#22c55e',
  },
  active: {
    bgTop: '#13263d',
    bgBottom: '#0c1929',
    border: '#2563eb',
    badgeBg: '#1d4ed8',
    badgeText: '#dbeafe',
    labelText: '#eff6ff',
    subtitleText: '#93c5fd',
    indicator: '#3b82f6',
  },
  live: {
    bgTop: '#33121a',
    bgBottom: '#1f0b10',
    border: '#dc2626',
    badgeBg: '#b91c1c',
    badgeText: '#fee2e2',
    labelText: '#fff1f2',
    subtitleText: '#fda4af',
    indicator: '#ef4444',
  },
  warning: {
    bgTop: '#33220d',
    bgBottom: '#1f1508',
    border: '#d97706',
    badgeBg: '#92400e',
    badgeText: '#fef3c7',
    labelText: '#fffbeb',
    subtitleText: '#fcd34d',
    indicator: '#f59e0b',
  },
  danger: {
    bgTop: '#3a1219',
    bgBottom: '#220a0f',
    border: '#e11d48',
    badgeBg: '#9f1239',
    badgeText: '#ffe4e6',
    labelText: '#fff1f2',
    subtitleText: '#fda4af',
    indicator: '#f43f5e',
  },
  loading: {
    bgTop: '#1e1b33',
    bgBottom: '#131122',
    border: '#6366f1',
    badgeBg: '#3730a3',
    badgeText: '#e0e7ff',
    labelText: '#eef2ff',
    subtitleText: '#a5b4fc',
    indicator: '#818cf8',
  },
};

/** Escaping XML completo dei 5 caratteri riservati per impedire injection negli SVG. */
export function escapeXml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Sanitizza il testo destinato a SVG o titolo:
 * - redige eventuali pattern API key / Bearer tramite `sanitizeDiagnosticMessage`;
 * - rimuove caratteri di controllo e normalizza gli spazi;
 * - tronca in modo pulito entro `maxLen`.
 */
export function sanitizeRenderText(raw: string, maxLen = 18): string {
  const safeMax = Math.max(1, Math.floor(maxLen));
  const wellFormed = typeof raw.toWellFormed === 'function' ? raw.toWellFormed() : raw;
  const redacted = sanitizeDiagnosticMessage(wellFormed);
  let cleaned = '';
  for (const ch of redacted) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      cleaned += ' ';
    } else {
      cleaned += ch;
    }
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  const codePoints = Array.from(collapsed);
  if (codePoints.length <= safeMax) {
    return collapsed;
  }
  if (safeMax <= 1) {
    return codePoints.slice(0, safeMax).join('');
  }
  return `${codePoints.slice(0, safeMax - 1).join('').trimEnd()}…`;
}

/** Codifica l'SVG come Data URI `image/svg+xml` pronta per `KeyAction.setImage`. */
export function toSvgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`;
}

/** Genera SVG valido 144x144 e titolo sintetico con escaping XML completo. */
export function renderKeyView(spec: ActionViewSpec): ActionView {
  const palette = TONE_PALETTES[spec.tone];
  const badgeText = escapeXml(sanitizeRenderText(spec.badge, 14) || 'SF');
  const labelText = escapeXml(sanitizeRenderText(spec.label, 16) || 'StreamForge');
  const subtitleRaw = spec.subtitle ? sanitizeRenderText(spec.subtitle, 20) : '';
  const subtitleXml = subtitleRaw ? escapeXml(subtitleRaw) : '';
  const title = sanitizeRenderText(spec.title ?? spec.label, 20);

  const indicatorXml = spec.indicator === false
    ? ''
    : `<circle cx="122" cy="24" r="5" fill="${palette.indicator}" />`;

  const subtitleNode = subtitleXml
    ? `<text x="72" y="114" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="500" fill="${palette.subtitleText}">${subtitleXml}</text>`
    : '';

  const labelY = subtitleXml ? 84 : 92;

  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144" role="img">',
    '<defs>',
    '<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">',
    `<stop offset="0%" stop-color="${palette.bgTop}" />`,
    `<stop offset="100%" stop-color="${palette.bgBottom}" />`,
    '</linearGradient>',
    '</defs>',
    `<rect x="4" y="4" width="136" height="136" rx="18" fill="url(#bg)" stroke="${palette.border}" stroke-width="3" />`,
    `<rect x="14" y="14" width="92" height="22" rx="11" fill="${palette.badgeBg}" />`,
    `<text x="60" y="29" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="${palette.badgeText}">${badgeText}</text>`,
    indicatorXml,
    `<text x="72" y="${labelY}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="17" font-weight="700" fill="${palette.labelText}">${labelText}</text>`,
    subtitleNode,
    '</svg>',
  ].join('');

  return {
    title,
    svg,
    image: toSvgDataUri(svg),
    tone: spec.tone,
  };
}

/**
 * Restituisce una vista coerente per tutti gli stati non connessi.
 * Ritorna `null` quando `snapshot.connectionStatus === 'connected'`.
 */
export function renderConnectionStateView(
  snapshot: StreamDeckStateSnapshot,
  opts: { actionLabel: string; loading?: boolean },
): ActionView | null {
  if (snapshot.connectionStatus === 'connected') {
    return null;
  }

  const label = sanitizeRenderText(opts.actionLabel, 16) || 'StreamForge';

  switch (snapshot.connectionStatus) {
    case 'disconnected':
      return renderKeyView({
        badge: 'OFFLINE',
        label,
        subtitle: snapshot.keyId ? 'Disconnesso' : 'Non configurato',
        title: label,
        tone: 'neutral',
      });
    case 'connecting':
    case 'authenticating':
      return renderKeyView({
        badge: 'CONN...',
        label,
        subtitle: 'Connessione',
        title: label,
        tone: 'loading',
      });
    case 'reconnecting':
      return renderKeyView({
        badge: 'RETRY',
        label,
        subtitle: 'Riconnessione',
        title: label,
        tone: 'warning',
      });
    case 'unauthorized':
      return renderKeyView({
        badge: 'AUTH ERR',
        label,
        subtitle: 'Chiave non valida',
        title: 'Auth err',
        tone: 'danger',
      });
    case 'rate_limited':
      return renderKeyView({
        badge: 'LIMITE',
        label,
        subtitle: 'Attendi cooldown',
        title: 'Rate limit',
        tone: 'warning',
      });
    case 'error':
      return renderKeyView({
        badge: 'ERRORE',
        label,
        subtitle: snapshot.lastError?.message ?? 'Errore connessione',
        title: 'Errore',
        tone: 'danger',
      });
  }
}

export function renderScopeMissingView(actionLabel: string, scope: string): ActionView {
  const safeScope = sanitizeRenderText(scope, 14);
  return renderKeyView({
    badge: 'NO SCOPE',
    label: actionLabel,
    subtitle: `Serve ${safeScope}`,
    title: actionLabel,
    tone: 'warning',
  });
}

export function renderLoadingView(actionLabel: string, detail = 'Invio...'): ActionView {
  return renderKeyView({
    badge: 'ATTENDI',
    label: actionLabel,
    subtitle: detail,
    title: actionLabel,
    tone: 'loading',
  });
}
