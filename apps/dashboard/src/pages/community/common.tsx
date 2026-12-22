import { useId, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { InventoryCatalogResponse } from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import { CATALOG_URL, ITEM_STATUS_LABEL, type ItemStatus, inventoryError } from '../../lib/inventory.ts';
import { Badge, Button, Notice } from '../../components/ui.tsx';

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
