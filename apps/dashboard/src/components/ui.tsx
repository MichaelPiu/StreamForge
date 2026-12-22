import { createContext, useCallback, useContext, useEffect, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type RefObject, type SelectHTMLAttributes } from 'react';
import { CheckCircle2, Loader2, TriangleAlert, X } from 'lucide-react';

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(' ');
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

export function Button({ variant = 'secondary', loading, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean }) {
  const styles: Record<Variant, string> = {
    primary: 'bg-gradient-to-b from-violet to-[#6a4cf0] text-white shadow-[0_1px_0_0_rgb(255_255_255/0.18)_inset,0_8px_24px_-12px_rgb(124_92_255/0.8)] hover:brightness-110',
    secondary: 'bg-raised text-ink border border-line hover:border-line-strong hover:bg-[#1c1e2d]',
    ghost: 'text-muted hover:text-ink hover:bg-raised',
    danger: 'bg-bad/10 text-bad border border-bad/30 hover:bg-bad/15',
  };
  return (
    <button
      {...rest}
      disabled={rest.disabled || loading}
      className={cx(
        'inline-flex h-9 items-center justify-center gap-2 rounded-lg px-3.5 text-sm font-medium transition duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50',
        styles[variant],
        className,
      )}
    >
      {loading && <Loader2 className="size-4 animate-spin" />}
      {children}
    </button>
  );
}

export function Card({ title, description, action, children, className }: { title?: ReactNode; description?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-xl border border-line bg-surface/80 shadow-[0_1px_0_0_rgb(255_255_255/0.03)_inset]', className)}>
      {(title || action) && (
        <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            {title && <h2 className="text-sm font-semibold text-ink">{title}</h2>}
            {description && <p className="mt-0.5 text-[13px] text-muted">{description}</p>}
          </div>
          {action}
        </header>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function Badge({ tone = 'neutral', children, className }: { tone?: 'neutral' | 'ok' | 'warn' | 'bad' | 'violet' | 'cyan'; children: ReactNode; className?: string }) {
  const tones = {
    neutral: 'bg-white/5 text-muted border-white/10',
    ok: 'bg-ok/10 text-ok border-ok/25',
    warn: 'bg-warn/10 text-warn border-warn/25',
    bad: 'bg-bad/10 text-bad border-bad/25',
    violet: 'bg-violet/12 text-violet-soft border-violet/30',
    cyan: 'bg-cyan/10 text-cyan border-cyan/25',
  };
  return <span className={cx('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium', tones[tone], className)}>{children}</span>;
}

export function Dot({ tone }: { tone: 'ok' | 'warn' | 'bad' | 'neutral' }) {
  const c = { ok: 'bg-ok shadow-[0_0_10px] shadow-ok/60', warn: 'bg-warn', bad: 'bg-bad', neutral: 'bg-faint' }[tone];
  return <span className={cx('inline-block size-2 rounded-full', c)} />;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

const inputCls =
  'h-9 rounded-lg border border-line bg-bg/60 px-3 text-sm text-ink placeholder:text-faint transition focus:border-violet/70 focus:bg-bg focus:outline-none focus:ring-2 focus:ring-violet/25';

/** Larghezza piena salvo che il chiamante ne indichi una (w-…): due classi w-* in conflitto le decide l'ordine del CSS, non quello delle classi. */
const widthCls = (className?: string) => (/(^|\s)w-/.test(className ?? '') ? '' : 'w-full');

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(inputCls, widthCls(props.className), props.className)} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cx(inputCls, widthCls(props.className), 'appearance-none pr-8', props.className)} />;
}

export function Stat({ label, value, sub, icon }: { label: string; value: ReactNode; sub?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-surface/80 p-4">
      <div className="flex items-center justify-between text-[13px] text-muted">
        {label}
        <span className="text-faint">{icon}</span>
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      {sub && <div className="mt-1 text-xs text-faint">{sub}</div>}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-line px-6 py-10 text-center">
      {icon && <div className="mb-3 text-faint">{icon}</div>}
      <div className="text-sm font-medium">{title}</div>
      {children && <div className="mt-1 max-w-md text-[13px] text-muted">{children}</div>}
    </div>
  );
}

export function PageHeader({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-sm text-muted">{description}</p>}
      </div>
      {action}
    </div>
  );
}

// --- Toast -----------------------------------------------------------------

interface Toast {
  id: number;
  tone: 'ok' | 'bad';
  text: string;
}
const ToastCtx = createContext<(tone: Toast['tone'], text: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((tone: Toast['tone'], text: string) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x.slice(-3), { id, tone, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), 4200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2">
        {items.map((t) => (
          <div key={t.id} role="status" className="pointer-events-auto flex animate-rise items-start gap-2.5 rounded-lg border border-line-strong bg-raised/95 px-3.5 py-3 text-sm shadow-2xl backdrop-blur">
            {t.tone === 'ok' ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" /> : <TriangleAlert className="mt-0.5 size-4 shrink-0 text-bad" />}
            <span className="flex-1">{t.text}</span>
            <button className="text-faint hover:text-ink" onClick={() => setItems((x) => x.filter((i) => i.id !== t.id))} aria-label="Chiudi">
              <X className="size-4" />
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// --- Finestra modale ---------------------------------------------------------

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** Focus dentro la finestra all'apertura, Tab che non ne esce, ritorno all'elemento di partenza alla chiusura. */
function useDialogFocus(ref: RefObject<HTMLDivElement | null>, active: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const before = document.activeElement as HTMLElement | null;
    el.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const list = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
      const first = list[0];
      const last = list[list.length - 1];
      if (!first || !last) return e.preventDefault();
      const at = document.activeElement;
      if (e.shiftKey ? at === first || at === el : at === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('keydown', onKey);
      before?.focus();
    };
  }, [ref, active]);
}

/**
 * `managed`: gestione del focus, Esc e scorrimento interno per i contenuti alti. Senza, il comportamento storico.
 * `escape` (solo con `managed`): `close` chiude; `confirm` chiede prima, per le modifiche non salvate; `off` ignora
 * Esc, mentre una richiesta è in corso. Senza `onClose` Esc non fa nulla.
 */
export function Modal({ title, children, onClose, managed = false, escape = 'close' }: { title: string; children: ReactNode; onClose?: () => void; managed?: boolean; escape?: 'close' | 'confirm' | 'off' }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, managed);
  useEffect(() => {
    if (!managed || !onClose || escape === 'off') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.repeat) return;
      e.preventDefault();
      if (escape === 'close' || window.confirm('Ci sono modifiche non salvate. Uscire?')) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [managed, onClose, escape]);
  return (
    <div ref={ref} tabIndex={managed ? -1 : undefined} className="fixed inset-0 z-40 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={title}>
      <div className={cx('w-full max-w-xl animate-rise rounded-xl border border-line-strong bg-surface shadow-2xl', managed && 'flex max-h-[calc(100dvh-2rem)] min-w-0 flex-col')}>
        <header className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2 className="text-sm font-semibold">{title}</h2>
          {onClose && (
            <button className="text-faint hover:text-ink" onClick={onClose} aria-label="Chiudi">
              <X className="size-4" />
            </button>
          )}
        </header>
        <div className={cx('space-y-4 p-5', managed && 'min-h-0 overflow-y-auto')}>{children}</div>
      </div>
    </div>
  );
}

export function Notice({ tone, title, children, action }: { tone: 'warn' | 'bad' | 'ok' | 'info'; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  const tones = {
    warn: 'border-warn/30 bg-warn/[0.07] text-warn',
    bad: 'border-bad/35 bg-bad/[0.08] text-bad',
    ok: 'border-ok/30 bg-ok/[0.07] text-ok',
    info: 'border-violet/30 bg-violet/[0.07] text-violet-soft',
  };
  return (
    <div className={cx('flex flex-wrap items-start gap-3 rounded-lg border px-4 py-3', tones[tone])}>
      {tone === 'ok' ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <TriangleAlert className="mt-0.5 size-4 shrink-0" />}
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        {children && <div className="mt-0.5 text-[13px] text-muted">{children}</div>}
      </div>
      {action}
    </div>
  );
}
