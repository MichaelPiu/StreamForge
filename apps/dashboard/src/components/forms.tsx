import { useId, useState, type ReactNode, type TextareaHTMLAttributes } from 'react';
import type { ParamDef } from '@streamforge/shared';
import { ApiError } from '../lib/api.ts';
import { CodeEditor } from './CodeEditor.tsx';
import { cx, Field, Input, Select, useToast } from './ui.tsx';

// Componenti di modulo riutilizzati dalle pagine della milestone (automazioni, effetti, studio).

export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cx('min-h-20 w-full rounded-lg border border-line bg-bg/60 px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-violet/70 focus:outline-none focus:ring-2 focus:ring-violet/25', props.className)} />;
}

/**
 * Interruttore. Nome accessibile = solo l'etichetta (aria-labelledby); il suggerimento è la
 * descrizione (aria-describedby), non parte del nome come accadeva con la sola <label> esterna.
 */
export function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; hint?: ReactNode }) {
  const id = useId();
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-sm">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-l`}
        aria-describedby={hint ? `${id}-h` : undefined}
        onClick={() => onChange(!checked)}
        className={cx('relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition', checked ? 'border-violet bg-violet' : 'border-line-strong bg-raised')}
      >
        <span className={cx('absolute top-0.5 size-3.5 rounded-full bg-white transition', checked ? 'left-[18px]' : 'left-0.5')} />
      </button>
      <span>
        <span id={`${id}-l`} className="text-ink">
          {label}
        </span>
        {hint && (
          <span id={`${id}-h`} className="block text-xs text-faint">
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { id: T; label: ReactNode; badge?: ReactNode }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="mb-5 flex flex-wrap gap-1 rounded-xl border border-line bg-surface/70 p-1" role="tablist">
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={t.id === value}
          onClick={() => onChange(t.id)}
          className={cx('flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition', t.id === value ? 'bg-raised text-ink shadow-[0_0_0_1px_rgb(255_255_255/0.06)_inset]' : 'text-muted hover:text-ink')}
        >
          {t.label}
          {t.badge}
        </button>
      ))}
    </div>
  );
}

export type RefLists = Partial<Record<'action' | 'macro' | 'queue' | 'overlay' | 'effect' | 'sound' | 'counter' | 'group' | 'timer' | 'command', { value: string; label: string }[]>>;

const selectText = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));

/** Un valore fuori dall'elenco va mostrato com'è: il browser, da solo, mostrerebbe la prima scelta come se fosse quella salvata. */
export function oddSelect(v: unknown, options: readonly { value: string }[]): { option: string; note: string } | null {
  const text = selectText(v);
  if (options.some((o) => o.value === text)) return null;
  if (!text) return { option: 'Scegli…', note: 'Nessun valore scelto' };
  const short = text.length > 60 ? `${text.slice(0, 60)}…` : text;
  if (/%[^%\s]+%/.test(text)) return { option: `Da una variabile: ${short}`, note: 'Il valore si conosce solo durante l’esecuzione: se non è tra quelli dell’elenco, il passo può fallire' };
  return { option: `Valore non valido: ${short}`, note: 'Il valore salvato non è tra quelli ammessi: scegline uno dall’elenco' };
}

/** Modulo generato dalla descrizione dei parametri (cataloghi condivisi con il server). */
export function ParamForm({ params, value, onChange, refs = {} }: { params: ParamDef[]; value: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void; refs?: RefLists }) {
  const set = (k: string, v: unknown) => onChange({ ...value, [k]: v });
  if (!params.length) return <p className="text-xs text-faint">Nessun parametro.</p>;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {params.map((p) => {
        const v = value[p.key] ?? p.default;
        const wide = p.kind === 'textarea' || p.kind === 'json' || p.kind === 'code';
        const list = refs[p.kind as keyof RefLists];
        const odd = p.kind === 'select' ? oddSelect(v, p.options ?? []) : null;
        let input: ReactNode;
        if (p.kind === 'bool') input = <Toggle checked={v === true} onChange={(x) => set(p.key, x)} label={p.label} hint={p.hint} />;
        else if (p.kind === 'select') input = (
          <Select value={selectText(v)} onChange={(e) => set(p.key, e.target.value)}>
            {odd && <option value={selectText(v)}>{odd.option}</option>}
            {(p.options ?? []).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        );
        else if (list) input = (
          <>
            <Input list={`dl-${p.key}`} value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value)} placeholder="Scegli o scrivi (anche %variabile%)" />
            <datalist id={`dl-${p.key}`}>
              {list.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </datalist>
          </>
        );
        else if (p.kind === 'code') input = <CodeEditor value={String(v ?? '')} onChange={(x) => set(p.key, x)} label={p.label} />;
        else if (p.kind === 'textarea' || p.kind === 'json') input = <Textarea value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value)} rows={3} className="font-mono text-[12.5px]" />;
        else if (p.kind === 'number') input = <Input type="number" value={v === undefined || v === null ? '' : String(v)} min={p.min} max={p.max} onChange={(e) => set(p.key, e.target.value === '' ? undefined : Number(e.target.value))} />;
        else input = <Input value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value)} />;
        if (p.kind === 'bool') return <div key={p.key} className={wide ? 'sm:col-span-2' : ''}>{input}</div>;
        return (
          <div key={p.key} className={wide ? 'sm:col-span-2' : ''}>
            <Field label={`${p.label}${p.required ? ' *' : ''}`} hint={p.hint}>
              {input}
            </Field>
            {list && v && !list.some((o) => o.value === v) && !String(v).includes('%') ? <p className="mt-1 text-[11px] text-warn">Valore non trovato tra quelli esistenti</p> : null}
            {odd && <p className="mt-1 text-[11px] text-warn">{odd.note}</p>}
          </div>
        );
      })}
    </div>
  );
}

/** Esegue un'operazione mostrando l'esito in un toast. */
export function useRun() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async <T,>(key: string, fn: () => Promise<T>, ok?: string): Promise<T | undefined> => {
    setBusy(key);
    try {
      const r = await fn();
      if (ok) toast('ok', ok);
      return r;
    } catch (e) {
      toast('bad', e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Errore');
      return undefined;
    } finally {
      setBusy(null);
    }
  };
  return { run, busy };
}

export function Section({ title, children, action }: { title: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-[13px] font-semibold tracking-wide text-muted uppercase">{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}
