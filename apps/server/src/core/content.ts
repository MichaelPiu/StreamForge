/**
 * Riconoscimento dei tipi di file dal contenuto (non dall'estensione) e analisi del codice
 * importato: URL esterni, API di rete, costrutti pericolosi. Nessun codice viene eseguito.
 */

export type AssetClass = 'image' | 'video' | 'audio' | 'font' | 'svg' | 'html' | 'css' | 'js' | 'json' | 'text';

interface Kind {
  mime: string;
  cls: AssetClass;
}

const EXT: Record<string, Kind> = {
  png: { mime: 'image/png', cls: 'image' },
  jpg: { mime: 'image/jpeg', cls: 'image' },
  jpeg: { mime: 'image/jpeg', cls: 'image' },
  gif: { mime: 'image/gif', cls: 'image' },
  webp: { mime: 'image/webp', cls: 'image' },
  avif: { mime: 'image/avif', cls: 'image' },
  apng: { mime: 'image/apng', cls: 'image' },
  svg: { mime: 'image/svg+xml', cls: 'svg' },
  mp4: { mime: 'video/mp4', cls: 'video' },
  webm: { mime: 'video/webm', cls: 'video' },
  mp3: { mime: 'audio/mpeg', cls: 'audio' },
  ogg: { mime: 'audio/ogg', cls: 'audio' },
  oga: { mime: 'audio/ogg', cls: 'audio' },
  opus: { mime: 'audio/ogg', cls: 'audio' },
  wav: { mime: 'audio/wav', cls: 'audio' },
  m4a: { mime: 'audio/mp4', cls: 'audio' },
  woff2: { mime: 'font/woff2', cls: 'font' },
  woff: { mime: 'font/woff', cls: 'font' },
  ttf: { mime: 'font/ttf', cls: 'font' },
  otf: { mime: 'font/otf', cls: 'font' },
  html: { mime: 'text/html', cls: 'html' },
  htm: { mime: 'text/html', cls: 'html' },
  css: { mime: 'text/css', cls: 'css' },
  js: { mime: 'text/javascript', cls: 'js' },
  mjs: { mime: 'text/javascript', cls: 'js' },
  json: { mime: 'application/json', cls: 'json' },
  txt: { mime: 'text/plain', cls: 'text' },
  md: { mime: 'text/plain', cls: 'text' },
};

export function extOf(path: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(path);
  return m ? m[1]!.toLowerCase() : '';
}

const starts = (b: Buffer, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (b: Buffer, at: number, s: string) => b.subarray(at, at + s.length).toString('latin1') === s;

/** Tipo reale dai "magic bytes"; null se non riconosciuto come binario. */
export function sniff(b: Buffer): Kind | null {
  if (starts(b, [0x89, 0x50, 0x4e, 0x47])) return { mime: 'image/png', cls: 'image' };
  if (starts(b, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', cls: 'image' };
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return { mime: 'image/gif', cls: 'image' };
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return { mime: 'image/webp', cls: 'image' };
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return { mime: 'audio/wav', cls: 'audio' };
  if (ascii(b, 4, 'ftyp')) {
    const brand = b.subarray(8, 12).toString('latin1');
    if (brand.startsWith('avif') || brand.startsWith('avis')) return { mime: 'image/avif', cls: 'image' };
    if (brand.startsWith('M4A')) return { mime: 'audio/mp4', cls: 'audio' };
    return { mime: 'video/mp4', cls: 'video' };
  }
  if (starts(b, [0x1a, 0x45, 0xdf, 0xa3])) return { mime: 'video/webm', cls: 'video' };
  if (ascii(b, 0, 'OggS')) return { mime: 'audio/ogg', cls: 'audio' };
  if (ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)) return { mime: 'audio/mpeg', cls: 'audio' };
  if (ascii(b, 0, 'wOF2')) return { mime: 'font/woff2', cls: 'font' };
  if (ascii(b, 0, 'wOFF')) return { mime: 'font/woff', cls: 'font' };
  if (starts(b, [0x00, 0x01, 0x00, 0x00])) return { mime: 'font/ttf', cls: 'font' };
  if (ascii(b, 0, 'OTTO')) return { mime: 'font/otf', cls: 'font' };
  return null;
}

function isText(b: Buffer): boolean {
  const n = Math.min(b.length, 4096);
  for (let i = 0; i < n; i++) {
    const c = b[i]!;
    if (c === 0) return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, Math.min(b.length, 64 * 1024)));
    return true;
  } catch {
    return false;
  }
}

export class ContentError extends Error {}

/**
 * Tipo del file verificato: il contenuto deve corrispondere all'estensione dichiarata
 * (un ".png" che contiene HTML è rifiutato). Estensioni sconosciute rifiutate.
 */
export function classify(path: string, data: Buffer): Kind {
  const ext = extOf(path);
  const declared = EXT[ext];
  if (!declared) throw new ContentError(`Tipo di file non supportato: ${path}`);
  const real = sniff(data);
  if (['image', 'video', 'audio', 'font'].includes(declared.cls)) {
    if (!real) throw new ContentError(`Il contenuto di ${path} non corrisponde a un file ${ext.toUpperCase()}`);
    // Famiglia coerente (es. .jpg con JPEG, .m4a con MP4 audio). apng = png.
    const ok = real.cls === declared.cls || (declared.cls === 'audio' && real.mime === 'video/mp4') || (ext === 'apng' && real.mime === 'image/png');
    if (!ok) throw new ContentError(`Il contenuto di ${path} non corrisponde all'estensione`);
    return declared.cls === 'audio' && real.mime === 'video/mp4' ? { mime: 'audio/mp4', cls: 'audio' } : real.cls === declared.cls ? real : declared;
  }
  if (real) throw new ContentError(`${path} contiene dati binari non attesi`);
  if (!isText(data)) throw new ContentError(`${path} non è un file di testo UTF-8`);
  return declared;
}

export function mimeForPath(path: string): string {
  return EXT[extOf(path)]?.mime ?? 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// SVG: sanificazione (allowlist)
// ---------------------------------------------------------------------------

const SVG_ELEMENTS = new Set(
  'svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textPath linearGradient radialGradient stop clipPath mask pattern filter feGaussianBlur feOffset feBlend feColorMatrix feComposite feFlood feMerge feMergeNode feMorphology feTurbulence feDisplacementMap feDropShadow animate animateTransform animateMotion set title desc metadata style image marker'.split(' '),
);

/**
 * Sanifica un SVG: rimuove script, gestori di eventi, foreignObject, riferimenti esterni e
 * javascript:. Le immagini SVG sono comunque servite con CSP "sandbox" e usate come <img>.
 * Restituisce l'SVG pulito e l'elenco di ciò che è stato rimosso.
 */
export function sanitizeSvg(src: string): { svg: string; removed: string[] } {
  const removed: string[] = [];
  let s = src.replace(/<\?xml[^>]*>/gi, '').replace(/<!DOCTYPE[^>]*>/gi, () => {
    removed.push('DOCTYPE');
    return '';
  });
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // Elementi con contenuto pericoloso, completi.
  s = s.replace(/<(script|foreignObject|iframe|object|embed|audio|video|handler|listener)\b[\s\S]*?<\/\1\s*>/gi, (_m, tag: string) => {
    removed.push(`<${tag}>`);
    return '';
  });
  s = s.replace(/<(script|foreignObject|iframe|object|embed|handler|listener)\b[^>]*\/?>/gi, (_m, tag: string) => {
    removed.push(`<${tag}>`);
    return '';
  });
  // Tag non in allowlist.
  s = s.replace(/<\/?([a-zA-Z][\w:-]*)\b([^>]*)>/g, (m, tag: string, attrs: string) => {
    const local = tag.includes(':') ? tag.split(':').pop()! : tag;
    if (!SVG_ELEMENTS.has(local)) {
      removed.push(`<${tag}>`);
      return '';
    }
    // Attributi: niente on*, niente href esterni/javascript, niente style con url esterni.
    const clean = attrs.replace(/\s([a-zA-Z_:][\w:.-]*)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g, (am, name: string, val: string) => {
      const v = val.replace(/^["']|["']$/g, '');
      const lname = name.toLowerCase();
      if (lname.startsWith('on')) {
        removed.push(`attributo ${name}`);
        return '';
      }
      if ((lname === 'href' || lname === 'xlink:href' || lname === 'src') && !/^#|^data:image\/(png|jpeg|gif|webp);/i.test(v.trim())) {
        removed.push(`${name}="${v.slice(0, 40)}"`);
        return '';
      }
      if (/javascript:|vbscript:|data:text\/html/i.test(v)) {
        removed.push(`valore ${name}`);
        return '';
      }
      if (/url\(\s*['"]?(?!#)/i.test(v)) {
        removed.push(`url() in ${name}`);
        return '';
      }
      return am;
    });
    return m.startsWith('</') ? `</${tag}>` : `<${tag}${clean}>`;
  });
  // CSS dentro <style>: niente @import e url() esterni.
  s = s.replace(/@import[^;]*;?/gi, () => {
    removed.push('@import');
    return '';
  });
  s = s.replace(/url\(\s*['"]?(?!#|data:image\/)[^)]*\)/gi, () => {
    removed.push('url() esterno');
    return 'none';
  });
  if (!/<svg\b/i.test(s)) throw new ContentError('Il file non contiene un elemento <svg>');
  return { svg: s.trim(), removed: [...new Set(removed)] };
}

// ---------------------------------------------------------------------------
// Analisi del codice (HTML/CSS/JS): solo lettura, per la schermata di revisione
// ---------------------------------------------------------------------------

export interface CodeFinding {
  file: string;
  kind: 'external-url' | 'network-api' | 'dynamic-code' | 'storage' | 'navigation' | 'embed' | 'external-script';
  detail: string;
  line: number;
}

const NETWORK_PATTERNS: [RegExp, CodeFinding['kind'], string][] = [
  [/\bfetch\s*\(/g, 'network-api', 'fetch()'],
  [/\bXMLHttpRequest\b/g, 'network-api', 'XMLHttpRequest'],
  [/\bnew\s+WebSocket\b/g, 'network-api', 'WebSocket'],
  [/\bEventSource\b/g, 'network-api', 'EventSource'],
  [/\bsendBeacon\b/g, 'network-api', 'navigator.sendBeacon'],
  [/\bimport\s*\(/g, 'network-api', 'import() dinamico'],
  [/\bRTCPeerConnection\b/g, 'network-api', 'WebRTC'],
  [/\$\.(ajax|get|post|getJSON)\s*\(/g, 'network-api', 'jQuery AJAX'],
  [/\beval\s*\(/g, 'dynamic-code', 'eval()'],
  [/\bnew\s+Function\s*\(/g, 'dynamic-code', 'new Function()'],
  [/\bset(Timeout|Interval)\s*\(\s*["'`]/g, 'dynamic-code', 'setTimeout con stringa'],
  [/\b(localStorage|sessionStorage|indexedDB|document\.cookie)\b/g, 'storage', 'archiviazione locale'],
  [/\b(window\.open|location\s*=|location\.href\s*=|top\.location|parent\.)/g, 'navigation', 'navigazione/accesso alla pagina principale'],
  [/<(iframe|object|embed)\b/gi, 'embed', 'contenuto incorporato'],
];

const URL_RE = /(?:\b(?:https?|wss?):)?\/\/[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?[^\s"'`)<>]*/gi;

export function scanCode(file: string, text: string): CodeFinding[] {
  const out: CodeFinding[] = [];
  const lineOf = (i: number) => text.slice(0, i).split('\n').length;
  for (const [re, kind, detail] of NETWORK_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) out.push({ file, kind, detail, line: lineOf(m.index) });
  }
  URL_RE.lastIndex = 0;
  for (let m = URL_RE.exec(text); m; m = URL_RE.exec(text)) {
    const url = m[0];
    // Namespace XML/SVG: non sono richieste di rete.
    if (/^https?:\/\/www\.w3\.org\//i.test(url)) continue;
    const before = text.slice(Math.max(0, m.index - 30), m.index);
    const kind: CodeFinding['kind'] = /<script[^>]*src\s*=\s*["']?$/i.test(before) ? 'external-script' : 'external-url';
    out.push({ file, kind, detail: url.slice(0, 200), line: lineOf(m.index) });
  }
  return out;
}

export function hostsOf(findings: CodeFinding[]): string[] {
  const hosts = new Set<string>();
  for (const f of findings) {
    if (f.kind !== 'external-url' && f.kind !== 'external-script') continue;
    try {
      hosts.add(new URL(f.detail.startsWith('//') ? `https:${f.detail}` : f.detail.replace(/^wss?:/, 'https:')).host);
    } catch {
      /* */
    }
  }
  return [...hosts].sort();
}
