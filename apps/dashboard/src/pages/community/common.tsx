import { useId, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { InventoryCatalogResponse } from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import { CATALOG_URL, ITEM_STATUS_LABEL, type ItemStatus, inventoryError } from '../../lib/inventory.ts';
import { adminFailure, type AdminFailure } from '../../lib/channel-rewards.ts';
import { Badge, Button, Input, Modal, Notice } from '../../components/ui.tsx';

// Parti comuni alle sezioni dell'inventario nella pagina Community (Step 4.5.8).

export interface Can {
  write: boolean;
  operate: boolean;
  adjust: boolean;
}

/** Catalogo completo, archiviati compresi. Sotto la chiave `community`: si aggiorna con gli avvisi esistenti del server. */
export const useCatalog = () => useQuery({ queryKey: ['community', 'inventory-items'], queryFn: () => api.get<InventoryCatalogResponse>(CATALOG_URL) });

const TONE = { active: 'ok', disabled: 'warn', archived: 'neutral' } as const;
export const StatusBadge = ({ status }: { status: ItemStatus }) => <Badge tone={TONE[status]}>{ITEM_STATUS_LABEL[status]}</Badge>;

/** Data nel fuso del browser; l'istante UTC resta leggibile nell'attributo e nel suggerimento. */
export function Time({ ms }: { ms: number }) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return <span>data non valida</span>;
  return <time dateTime={d.toISOString()} title={`${d.toISOString()} (UTC)`}>{d.toLocaleString()}</time>;
}

export const Expiry = ({ ms }: { ms: number }) => (ms === 0 ? <span>permanente</span> : <span>scade il <Time ms={ms} /></span>);

/** Come `Field`, con l'errore collegato al campo (`aria-describedby`, `aria-invalid`). */
export function ErrorField({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string; children: (a: { id: string; 'aria-describedby': string | undefined; 'aria-invalid': boolean }) => ReactNode }) {
  const id = useId();
  const described = [error && `${id}-e`, hint && `${id}-h`].filter(Boolean).join(' ') || undefined;
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1.5 block text-[13px] font-medium text-muted">{label}</label>
      {children({ id, 'aria-describedby': described, 'aria-invalid': !!error })}
      {error && <p id={`${id}-e`} role="alert" className="mt-1 text-xs text-bad">{error}</p>}
      {hint && <p id={`${id}-h`} className="mt-1 text-xs text-muted">{hint}</p>}
    </div>
  );
}

export function LoadError({ error, retry, busy }: { error: unknown; retry: () => void; busy?: boolean }) {
  const e = inventoryError(error);
  return <Notice tone="bad" title="Caricamento non riuscito" action={<Button onClick={retry} loading={busy}>Riprova</Button>}>{e.code === 'network' ? 'Nessuna risposta valida dal server.' : e.message}</Notice>;
}

/** Una richiesta alla volta: il blocco è sincrono, non aspetta che il pulsante risulti disabilitato. Un errore non fa ripetere nulla. */
export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AdminFailure | null>(null);
  const act = async (fn: () => Promise<void>): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await fn();
    } catch (e) {
      setFailure(adminFailure(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { act, busy, failure, setFailure };
}

export const REASON_LIMITS = { min: 3, max: 500 } as const;
export const reasonOk = (r: string): boolean => {
  const t = r.trim();
  return t.length >= REASON_LIMITS.min && t.length <= REASON_LIMITS.max;
};

/**
 * Conferma di un'operazione delicata. `checks` sono affermazioni da spuntare una per una, `reason` chiede la motivazione conservata
 * nell'audit. Chi la usa la rimonta (`key`) quando cambia ciò che si sta confermando: una spunta non vale per una situazione diversa.
 */
export function ConfirmDialog({ title, confirm, danger = false, checks = [], reason = false, blocked = false, uncertainHint, onConfirm, onClose, children }: {
  title: string;
  confirm: string;
  danger?: boolean;
  checks?: readonly { id: string; label: ReactNode }[];
  reason?: boolean;
  blocked?: boolean;
  /** Che cosa fare se la risposta non arriva. */
  uncertainHint?: string;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { act, busy, failure } = useAction();
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const [why, setWhy] = useState('');
  const ready = !blocked && checks.every((c) => done.has(c.id)) && (!reason || reasonOk(why));
  return (
    <Modal title={title} onClose={busy ? undefined : onClose} managed escape={why ? 'confirm' : 'close'}>
      {children}
      {checks.map((c) => (
        <label key={c.id} className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-violet" checked={done.has(c.id)} disabled={busy} onChange={(e) => setDone((x) => { const n = new Set(x); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; })} />
          <span>{c.label}</span>
        </label>
      ))}
      {reason && (
        <ErrorField label="Motivazione" hint={`Obbligatoria, da ${REASON_LIMITS.min} a ${REASON_LIMITS.max} caratteri. Resta nel registro di audit.`}>
          {(a) => <Input {...a} required maxLength={REASON_LIMITS.max} value={why} disabled={busy} onChange={(e) => setWhy(e.target.value)} />}
        </ErrorField>
      )}
      {failure && <div role="alert"><Notice tone="bad" title={failure.message}>{failure.uncertain && (uncertainHint ?? 'Aggiorna l’elenco e controlla lo stato prima di riprovare.')}</Notice></div>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>Annulla</Button>
        <Button variant={danger ? 'danger' : 'primary'} disabled={!ready} loading={busy} onClick={() => { if (ready) void act(() => onConfirm(why.trim())); }}>{confirm}</Button>
      </div>
    </Modal>
  );
}
