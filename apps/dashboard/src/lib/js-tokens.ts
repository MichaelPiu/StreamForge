/** Tokenizzatore JavaScript minimo per l'evidenziazione dell'editor di script (nessuna dipendenza). */

export type Tok = { t: 'kw' | 'str' | 'num' | 'com' | 'api' | 'txt'; s: string };

const KEYWORDS = new Set(
  'break case catch class const continue default delete do else false finally for function if in instanceof let new null of return switch this throw true try typeof undefined var void while yield async await'.split(' '),
);
const API_NAMES = new Set(['args', 'event', 'globals', 'action', 'sf', 'console', 'JSON', 'Math', 'Date', 'Object', 'Array', 'String', 'Number']);

/** Tokenizzatore minimo per l'evidenziazione (non un parser: un errore produce solo colori diversi). */
export function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  const push = (t: Tok['t'], s: string) => {
    const last = out[out.length - 1];
    if (last && last.t === t && t === 'txt') last.s += s;
    else out.push({ t, s });
  };
  let i = 0;
  while (i < src.length) {
    const c = src.charAt(i);
    const rest = src.slice(i);
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const j = end === -1 ? src.length : end;
      push('com', src.slice(i, j));
      i = j;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const j = end === -1 ? src.length : end + 2;
      push('com', src.slice(i, j));
      i = j;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') j++;
        else if (src[j] === '\n' && c !== '`') break;
        j++;
      }
      j = Math.min(j + 1, src.length);
      push('str', src.slice(i, j));
      i = j;
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(0[xob][0-9a-f_]+|[0-9_]*\.?[0-9_]+(e[+-]?[0-9]+)?n?)/i.exec(rest);
      const s = m?.[0] || c;
      push('num', s);
      i += s.length;
    } else if (/[A-Za-z_$]/.test(c)) {
      const s = /^[A-Za-z_$][\w$]*/.exec(rest)![0];
      push(KEYWORDS.has(s) ? 'kw' : API_NAMES.has(s) ? 'api' : 'txt', s);
      i += s.length;
    } else {
      push('txt', c);
      i++;
    }
  }
  return out;
}
