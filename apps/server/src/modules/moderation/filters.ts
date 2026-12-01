import type { ModFilter, ModRule } from '@streamforge/shared';
import { safeRegex } from '../automation/vars.ts';

/**
 * Normalisation and filters of the moderation engine (M3, docs/M3_ARCHITECTURE.md §3.4).
 * Pure functions: no I/O, no timers. The per-user windows (flood, repeat) are passed in.
 */

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's' };

/** Lower case, NFKC, no diacritics, digit/symbol substitutions inside words folded, letter runs > 2 collapsed. */
export function normalize(text: string): string {
  let t = text.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '');
  // Only inside words ("h3ll0" → "hello"); plain numbers ("2024") and "@user" at the start stay.
  t = t.replace(/(?<=\p{L})[013457@$]+|[013457$]+(?=\p{L})/gu, (s) => [...s].map((c) => LEET[c] ?? c).join(''));
  // "cciiaaaooo" → "cciiaaoo": three or more of the same letter become two.
  t = t.replace(/(\p{L})\1{2,}/gu, '$1$1');
  return t.replace(/\s+/g, ' ').trim();
}

/** Squeeze for evasion with separators: "b.a.d" / "b a d" → "bad" (single letters only). */
function squeezeSpaced(t: string): string {
  return t.replace(/\b(?:\p{L}[\s._*-]){2,}\p{L}\b/gu, (m) => m.replace(/[\s._*-]/g, ''));
}

const TLDS = 'com|net|org|io|tv|gg|me|co|ly|xyz|ru|de|it|uk|fr|es|info|biz|app|dev|link|site|online|club|shop|live|stream|top|cc|to|be|us|ca|eu';
const URL_RE = new RegExp(`(?:https?:\\/\\/[^\\s]+)|(?:\\bwww\\.[^\\s]+)|(?:\\b[a-z0-9][a-z0-9-]{0,62}(?:\\s?\\.\\s?[a-z0-9-]{1,63})*\\s?\\.\\s?(?:${TLDS})\\b(?:\\/[^\\s]*)?)`, 'giu');

/** Host names found in the text ("twitch.tv", "evil.com"). Spaced dots ("evil . com") count too. */
export function findHosts(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(URL_RE)) {
    let raw = m[0].replace(/\s+/g, '');
    raw = raw.replace(/^https?:\/\//, '').replace(/^www\./, '');
    const host = raw.split(/[/?#:]/)[0]!.replace(/\.+$/, '');
    if (host.includes('.')) out.push(host);
  }
  return out;
}

export function hostAllowed(host: string, allow: string[]): boolean {
  return allow.some((d) => {
    const a = d.toLowerCase().replace(/^\*\./, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return a && (host === a || host.endsWith(`.${a}`));
  });
}

export interface MessageView {
  text: string;
  normalized: string;
  emotes: number;
  /** Recent messages of this user (time ms, normalized text), oldest first, current one excluded. */
  history: { at: number; normalized: string }[];
  now: number;
  /** Link permit for this user is active. */
  permitted: boolean;
}

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);

const regexCache = new Map<string, RegExp | null>();
function cachedRegex(src: string, ignoreCase: boolean): RegExp | null {
  const k = `${ignoreCase ? 'i' : 's'}:${src}`;
  if (!regexCache.has(k)) {
    if (regexCache.size > 500) regexCache.clear();
    regexCache.set(k, safeRegex(src, ignoreCase));
  }
  return regexCache.get(k) ?? null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const termCache = new Map<string, RegExp>();
function termRegex(term: string, whole: boolean, flags: string): RegExp {
  const k = `${whole ? 'w' : 's'}${flags}:${term}`;
  let re = termCache.get(k);
  if (!re) {
    if (termCache.size > 5000) termCache.clear();
    re = new RegExp(whole ? `(?<![\\p{L}\\p{N}])${escapeRe(term)}(?![\\p{L}\\p{N}])` : escapeRe(term), `u${flags}`);
    termCache.set(k, re);
  }
  if (re.global) re.lastIndex = 0;
  return re;
}

/**
 * Compiled form of a word list, cached per params object: the rules list is cached by the store
 * until a rule changes, so terms are normalised once, not for every message.
 */
const wordsCache = new WeakMap<object, { terms: string[]; whole: boolean; exceptions: Set<string>; re: RegExp }>();
function wordsOf(params: Record<string, unknown>) {
  let w = wordsCache.get(params);
  if (!w) {
    const terms = [...new Set(list(params.terms).map((t) => normalize(t)).filter(Boolean))];
    const whole = params.wholeWord !== false;
    const exceptions = new Set(list(params.exceptions).map((t) => normalize(t)));
    const usable = terms.filter((t) => !exceptions.has(t));
    const alt = usable.map(escapeRe).sort((a, b) => b.length - a.length).join('|');
    const re = new RegExp(alt ? (whole ? `(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])` : `(?:${alt})`) : '(?!)', 'u');
    w = { terms: usable, whole, exceptions, re };
    wordsCache.set(params, w);
  }
  return w;
}

/** Normalised text, separators inside words removed ("br.u.t.t.o"), single spaced letters joined. */
const hayCache = new WeakMap<object, string[]>();
function haystacks(m: MessageView): string[] {
  let h = hayCache.get(m);
  if (!h) {
    const joined = m.normalized.replace(/(?<=\p{L})[._*-]+(?=\p{L})/gu, '');
    h = [...new Set([m.normalized, joined, squeezeSpaced(m.normalized)])];
    hayCache.set(m, h);
  }
  return h;
}

/** Returns a short description of what matched, or null. */
export function checkFilter(filter: ModFilter, params: Record<string, unknown>, m: MessageView): string | null {
  switch (filter) {
    case 'words': {
      const w = wordsOf(params);
      if (!w.terms.length) return null;
      for (const h of haystacks(m)) {
        const hit = w.re.exec(h);
        if (!hit) continue;
        // Report the term; an exception containing the match at that position wins ("assassin" vs "ass").
        const word = h.slice(Math.max(0, h.lastIndexOf(' ', hit.index) + 1)).split(' ')[0]!;
        if (w.exceptions.has(word)) {
          // Rare: check the remaining terms one by one, skipping excepted words.
          for (const term of w.terms) {
            for (const x of h.matchAll(termRegex(term, w.whole, 'g'))) {
              const wd = h.slice(Math.max(0, h.lastIndexOf(' ', x.index) + 1)).split(' ')[0]!;
              if (!w.exceptions.has(wd)) return `parola vietata «${term}»`;
            }
          }
          continue;
        }
        return `parola vietata «${w.terms.find((t) => termRegex(t, w.whole, '').test(hit[0])) ?? hit[0]}»`;
      }
      return null;
    }
    case 'links': {
      if (m.permitted) return null;
      const allow = list(params.allowDomains);
      const bad = findHosts(m.text).find((h) => !hostAllowed(h, allow));
      return bad ? `link a ${bad}` : null;
    }
    case 'caps': {
      const letters = [...m.text].filter((c) => /\p{L}/u.test(c));
      if (letters.length < num(params.minLetters, 15)) return null;
      const upper = letters.filter((c) => c !== c.toLowerCase() && c === c.toUpperCase()).length;
      const pct = (upper / letters.length) * 100;
      return pct >= num(params.percent, 70) ? `${Math.round(pct)}% maiuscole` : null;
    }
    case 'symbols': {
      const chars = [...m.text].filter((c) => !/\s/u.test(c));
      if (chars.length < num(params.minChars, 15)) return null;
      const sym = chars.filter((c) => !/[\p{L}\p{N}]/u.test(c)).length;
      const pct = (sym / chars.length) * 100;
      return pct >= num(params.percent, 50) ? `${Math.round(pct)}% simboli` : null;
    }
    case 'length': {
      const n = [...m.text].length;
      return n > num(params.max, 400) ? `${n} caratteri` : null;
    }
    case 'emotes':
      return m.emotes > num(params.max, 15) ? `${m.emotes} emote` : null;
    case 'mentions': {
      const n = (m.text.match(/(?:^|\s)@\w+/g) ?? []).length;
      return n > num(params.max, 5) ? `${n} menzioni` : null;
    }
    case 'flood': {
      const windowMs = num(params.seconds, 10) * 1000;
      const n = m.history.filter((h) => m.now - h.at <= windowMs).length + 1;
      return n >= num(params.messages, 6) ? `${n} messaggi in ${num(params.seconds, 10)} s` : null;
    }
    case 'repeat': {
      if (!m.normalized) return null;
      const windowMs = num(params.seconds, 60) * 1000;
      const n = m.history.filter((h) => m.now - h.at <= windowMs && h.normalized === m.normalized).length + 1;
      return n >= num(params.times, 3) ? `ripetuto ${n} volte` : null;
    }
    case 'regex': {
      const src = String(params.pattern ?? '');
      if (!src) return null;
      const re = cachedRegex(src, params.ignoreCase !== false);
      return re && re.test(m.text) ? 'pattern' : null;
    }
  }
  return null;
}

/** Validation for saved rules: returns an error message or null. */
export function ruleProblem(r: Pick<ModRule, 'filter' | 'params'>): string | null {
  if (r.filter === 'regex') {
    const src = String(r.params.pattern ?? '');
    if (!src) return 'Pattern vuoto';
    if (!safeRegex(src, true)) return 'Pattern non valido o rischioso (max 200 caratteri, niente quantificatori annidati)';
  }
  if (r.filter === 'words' && !list(r.params.terms).length) return 'Aggiungi almeno un termine';
  return null;
}
