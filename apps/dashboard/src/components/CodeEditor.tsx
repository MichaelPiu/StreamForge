import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { api, ApiError } from '../lib/api.ts';
import { tokenize, type Tok } from '../lib/js-tokens.ts';
import { Button, cx } from './ui.tsx';

/**
 * Editor di script (Platform Completion fase 1). Nessuna dipendenza: una <textarea> trasparente
 * sopra un <pre> con l'evidenziazione. I token sono testo React (nessun innerHTML): il codice
 * dell'utente non viene mai interpretato come HTML.
 */

const TOK_CLASS: Record<Tok['t'], string> = {
  kw: 'text-violet-soft',
  str: 'text-ok',
  num: 'text-warn',
  com: 'text-faint italic',
  api: 'text-cyan',
  txt: '',
};

export interface ScriptCheck {
  ok: boolean;
  error?: { kind: string; message: string; line?: number } | null;
}

export function CodeEditor({ value, onChange, label = 'Script', minRows = 10 }: { value: string; onChange: (v: string) => void; label?: string; minRows?: number }) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const [check, setCheck] = useState<ScriptCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const toks = useMemo(() => tokenize(value), [value]);
  const lines = Math.max(value.split('\n').length, minRows);

  const sync = () => {
    if (!ta.current) return;
    if (pre.current) {
      pre.current.scrollTop = ta.current.scrollTop;
      pre.current.scrollLeft = ta.current.scrollLeft;
    }
    if (gutter.current) gutter.current.scrollTop = ta.current.scrollTop;
  };

  // Tab inserisce due spazi (Esc poi Tab esce dal campo: la tastiera non resta intrappolata).
  const escaped = useRef(false);
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      escaped.current = true;
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !escaped.current) {
      e.preventDefault();
      const el = e.currentTarget;
      const { selectionStart: a, selectionEnd: b } = el;
      onChange(value.slice(0, a) + '  ' + value.slice(b));
      requestAnimationFrame(() => el.setSelectionRange(a + 2, a + 2));
    }
    escaped.current = false;
  };

  const verify = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      setCheck(await api.post<ScriptCheck>('/api/v1/automation/script/check', { code: value }));
    } catch (e) {
      setCheck(null);
      setCheckError(e instanceof ApiError ? e.message : 'Verifica non riuscita');
    } finally {
      setChecking(false);
    }
  };

  const errLine = check && !check.ok ? check.error?.line : undefined;
  const lineEls: ReactNode[] = [];
  for (let n = 1; n <= lines; n++)
    lineEls.push(
      <div key={n} className={cx(n === errLine && 'bg-bad/20 text-bad')}>
        {n}
      </div>,
    );

  const font = 'font-mono text-[12.5px] leading-[1.55] whitespace-pre';
  return (
    <div>
      <div className="relative flex overflow-hidden rounded-lg border border-line bg-bg/60 focus-within:border-violet/70 focus-within:ring-2 focus-within:ring-violet/25">
        {/* Numeri di riga posizionati in assoluto: non decidono l'altezza, seguono lo scorrimento. */}
        <div ref={gutter} aria-hidden="true" className="relative shrink-0 select-none overflow-hidden border-r border-line" style={{ width: `${String(lines).length + 2}ch` }}>
          <div className={cx(font, 'absolute inset-x-0 top-0 px-1.5 py-2 text-right text-faint')}>{lineEls}</div>
        </div>
        <div className="relative min-w-0 flex-1">
          <pre ref={pre} aria-hidden="true" className={cx(font, 'pointer-events-none absolute inset-0 m-0 overflow-hidden px-3 py-2 text-ink')} style={{ tabSize: 2 }}>
            {toks.map((t, i) =>
              t.t === 'txt' ? (
                t.s
              ) : (
                <span key={i} className={TOK_CLASS[t.t]}>
                  {t.s}
                </span>
              ),
            )}
            {'\n'}
          </pre>
          <textarea
            ref={ta}
            aria-label={label}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            value={value}
            rows={minRows}
            onChange={(e) => {
              onChange(e.target.value);
              setCheck(null);
            }}
            onScroll={sync}
            onKeyDown={onKey}
            className={cx(font, 'relative block w-full resize-y bg-transparent px-3 py-2 text-transparent caret-ink outline-none selection:bg-violet/35')}
            style={{ minHeight: `${minRows * 1.55 + 1}rem`, tabSize: 2 }}
          />
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        <Button type="button" onClick={() => void verify()} loading={checking}>
          Verifica sintassi
        </Button>
        <span className="text-faint">{value.length.toLocaleString('it-IT')} / 65.536 caratteri</span>
        {check?.ok && (
          <span role="status" className="text-ok">
            Sintassi corretta
          </span>
        )}
        {check && !check.ok && (
          <span role="alert" className="text-bad">
            {check.error?.line ? `Riga ${check.error.line}: ` : ''}
            {check.error?.message ?? 'Errore'}
          </span>
        )}
        {checkError && (
          <span role="alert" className="text-bad">
            {checkError}
          </span>
        )}
      </div>
      <details className="mt-2 text-xs text-muted">
        <summary className="cursor-pointer text-faint">API disponibili nello script</summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          <li>
            <code>args</code> (alias <code>event</code>): argomenti dell’esecuzione, in sola lettura
          </li>
          <li>
            <code>globals</code>: le variabili elencate in “Globali leggibili”; <code>action</code>: <code>id</code> e <code>name</code>
          </li>
          <li>
            <code>sf.setArg(nome, valore)</code>, <code>sf.setGlobal(nome, valore)</code> (solo “Globali scrivibili”), <code>sf.log(…)</code>, <code>console.log/warn/error</code>
          </li>
          <li>
            <code>return valore</code>: salvato nell’argomento indicato in “Salva il risultato in”
          </li>
          <li>Nessun accesso a file, rete, processi o timer. Tempo, memoria e output sono limitati.</li>
        </ul>
      </details>
    </div>
  );
}
