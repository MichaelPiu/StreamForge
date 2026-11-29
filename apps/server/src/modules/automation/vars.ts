/**
 * Sostituzione delle variabili e funzioni in linea, senza mai eseguire codice:
 *
 *   %nome%            argomento dell'esecuzione (argument stack)
 *   %nome.campo%      campo di un argomento oggetto (es. %response.data.id%)
 *   ~nome~            variabile globale persistente
 *   $math(espr)$      espressione aritmetica (parser proprio: + - * / % ^, parentesi,
 *                     min max round floor ceil abs sqrt pow random clamp)
 *   $length(testo)$   $upper(t)$ $lower(t)$ $trim(t)$ $random(a,b)$ $pick(a|b|c)$
 *   $date(formato)$   yyyy MM dd HH mm ss
 *
 * Limiti: testo risultante ≤ 10 000 caratteri, espressioni ≤ 500 caratteri.
 */

export type Args = Map<string, unknown>;

const MAX_LEN = 10_000;

export function getPath(args: Args, path: string): unknown {
  if (args.has(path)) return args.get(path);
  const [head, ...rest] = path.split('.');
  let v: unknown = args.get(head!);
  for (const k of rest) {
    if (v === null || v === undefined) return undefined;
    if (typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        return undefined;
      }
    }
    if (typeof v !== 'object') return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}

export function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6);
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
}

export function substitute(text: string, args: Args, globals: (name: string) => unknown = () => undefined): string {
  if (!text) return '';
  let s = text.replace(/%([A-Za-z_][\w.]{0,80})%/g, (m, name: string) => {
    const v = getPath(args, name);
    return v === undefined ? m : stringify(v);
  });
  s = s.replace(/~([A-Za-z_][\w.]{0,80})~/g, (m, name: string) => {
    const v = globals(name);
    return v === undefined ? m : stringify(v);
  });
  s = applyFunctions(s);
  return s.length > MAX_LEN ? s.slice(0, MAX_LEN) : s;
}

function applyFunctions(s: string): string {
  // Funzioni dall'interno verso l'esterno: un argomento non contiene "$".
  for (let guard = 0; guard < 20; guard++) {
    const next = s.replace(/\$(math|length|upper|lower|trim|random|pick|date|round|abs)\(([^$]*?)\)\$/g, (_m, fn: string, arg: string) => callFn(fn, arg));
    if (next === s) break;
    s = next;
  }
  return s;
}

function callFn(fn: string, arg: string): string {
  switch (fn) {
    case 'math':
    case 'round':
    case 'abs': {
      try {
        const v = evalMath(fn === 'math' ? arg : `${fn}(${arg})`);
        return stringify(v);
      } catch {
        return 'NaN';
      }
    }
    case 'length':
      return String([...arg].length);
    case 'upper':
      return arg.toUpperCase();
    case 'lower':
      return arg.toLowerCase();
    case 'trim':
      return arg.trim();
    case 'random': {
      const [a, b] = arg.split(',').map((x) => Number(x.trim()));
      if (!Number.isFinite(a) || !Number.isFinite(b)) return 'NaN';
      const lo = Math.ceil(Math.min(a!, b!));
      const hi = Math.floor(Math.max(a!, b!));
      return String(lo + Math.floor(Math.random() * (hi - lo + 1)));
    }
    case 'pick': {
      const items = arg.split('|');
      return items[Math.floor(Math.random() * items.length)] ?? '';
    }
    case 'date':
      return formatDate(new Date(), arg || 'yyyy-MM-dd HH:mm');
    default:
      return '';
  }
}

export function formatDate(d: Date, f: string): string {
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return f
    .replace(/yyyy/g, String(d.getFullYear()))
    .replace(/MM/g, p(d.getMonth() + 1))
    .replace(/dd/g, p(d.getDate()))
    .replace(/HH/g, p(d.getHours()))
    .replace(/mm/g, p(d.getMinutes()))
    .replace(/ss/g, p(d.getSeconds()));
}

// ---------------------------------------------------------------------------
// Parser aritmetico a discesa ricorsiva (nessun eval)
// ---------------------------------------------------------------------------

const FUNCS: Record<string, (...a: number[]) => number> = {
  min: Math.min,
  max: Math.max,
  round: (x, d = 0) => Math.round(x! * 10 ** d) / 10 ** d,
  floor: Math.floor,
  ceil: Math.ceil,
  abs: Math.abs,
  sqrt: Math.sqrt,
  pow: Math.pow,
  random: (a = 0, b = 1) => a + Math.random() * (b - a),
  clamp: (x, a, b) => Math.min(Math.max(x!, a!), b!),
};

export function evalMath(src: string): number {
  if (src.length > 500) throw new Error('Espressione troppo lunga');
  const tokens = src.match(/\d+(?:\.\d+)?(?:e[+-]?\d+)?|[A-Za-z_]+|\*\*|[-+*/%^(),]|\S/gi) ?? [];
  let i = 0;
  const peek = () => tokens[i];
  const take = () => tokens[i++];
  const expect = (t: string) => {
    if (take() !== t) throw new Error(`Atteso "${t}"`);
  };
  let depth = 0;
  const expr = (): number => {
    if (++depth > 50) throw new Error('Espressione troppo annidata');
    let v = term();
    while (peek() === '+' || peek() === '-') v = take() === '+' ? v + term() : v - term();
    depth--;
    return v;
  };
  const term = (): number => {
    let v = power();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = take();
      const r = power();
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const power = (): number => {
    const b = unary();
    if (peek() === '^' || peek() === '**') {
      take();
      return b ** power();
    }
    return b;
  };
  const unary = (): number => {
    if (peek() === '-') {
      take();
      return -unary();
    }
    if (peek() === '+') {
      take();
      return unary();
    }
    return atom();
  };
  const atom = (): number => {
    const t = take();
    if (t === undefined) throw new Error('Espressione incompleta');
    if (t === '(') {
      const v = expr();
      expect(')');
      return v;
    }
    if (/^\d/.test(t)) return Number(t);
    const lower = t.toLowerCase();
    if (lower === 'pi') return Math.PI;
    if (lower === 'e') return Math.E;
    const fn = FUNCS[lower];
    if (fn) {
      expect('(');
      const a: number[] = [];
      if (peek() !== ')') {
        a.push(expr());
        while (peek() === ',') {
          take();
          a.push(expr());
        }
      }
      expect(')');
      return fn(...a);
    }
    throw new Error(`Simbolo non riconosciuto: ${t}`);
  };
  const v = expr();
  if (i !== tokens.length) throw new Error('Simboli in eccesso');
  return v;
}

// ---------------------------------------------------------------------------
// Condizioni
// ---------------------------------------------------------------------------

export interface ConditionCtx {
  inGroup(group: string, user: string): boolean;
  hasRole(role: string): boolean;
}

export function compare(left: string, op: string, right: string, ignoreCase: boolean, ctx?: ConditionCtx, leftRaw?: string): boolean {
  const l = ignoreCase ? left.toLowerCase() : left;
  const r = ignoreCase ? right.toLowerCase() : right;
  const ln = Number(left);
  const rn = Number(right);
  const numeric = left.trim() !== '' && right.trim() !== '' && Number.isFinite(ln) && Number.isFinite(rn);
  switch (op) {
    case 'eq':
      return numeric ? ln === rn : l === r;
    case 'ne':
      return numeric ? ln !== rn : l !== r;
    case 'lt':
      return numeric ? ln < rn : l < r;
    case 'le':
      return numeric ? ln <= rn : l <= r;
    case 'gt':
      return numeric ? ln > rn : l > r;
    case 'ge':
      return numeric ? ln >= rn : l >= r;
    case 'contains':
      return l.includes(r);
    case 'not_contains':
      return !l.includes(r);
    case 'starts':
      return l.startsWith(r);
    case 'ends':
      return l.endsWith(r);
    case 'regex':
      return safeRegex(right, ignoreCase)?.test(left) ?? false;
    case 'empty':
      return left.trim() === '';
    case 'not_empty':
      return left.trim() !== '';
    // "esiste": la variabile è stata sostituita (non è rimasto il segnaposto %nome%).
    case 'exists':
      return !(leftRaw !== undefined && left === leftRaw && /%[\w.]+%/.test(leftRaw));
    case 'not_exists':
      return leftRaw !== undefined && left === leftRaw && /%[\w.]+%/.test(leftRaw);
    case 'in_group':
      return ctx ? ctx.inGroup(right, left) : false;
    case 'has_role':
      return ctx ? ctx.hasRole(right) : false;
    default:
      return false;
  }
}

/** Regex dell'utente con limiti contro il backtracking catastrofico più comune. */
export function safeRegex(src: string, ignoreCase: boolean): RegExp | null {
  if (src.length > 200) return null;
  // Quantificatori annidati del tipo (a+)+ / (a*)* / (a|a)+: rifiutati.
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(src)) return null;
  try {
    return new RegExp(src, ignoreCase ? 'iu' : 'u');
  } catch {
    return null;
  }
}
