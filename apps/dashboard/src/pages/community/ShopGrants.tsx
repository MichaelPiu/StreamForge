import { X } from 'lucide-react';
import { INVENTORY_LIMITS, type InventoryItem, type ShopGrant } from '@streamforge/shared';
import { ITEM_STATUS_LABEL, grantViews, selectableItems, type GrantDraft, type GrantView } from '../../lib/inventory.ts';
import { Badge, Button, Input, Notice, Select } from '../../components/ui.tsx';

// Premi dello Shop che consegnano oggetti dell'inventario (D-67).

const statusText = (s: GrantView['status']) => (s === 'missing' ? 'non trovato' : s === 'active' || s === 'unknown' ? null : ITEM_STATUS_LABEL[s]);

/** Contenuto completo del premio, senza troncamenti. */
export function GrantList({ grants, catalog }: { grants: readonly ShopGrant[] | undefined; catalog: readonly InventoryItem[] | undefined }) {
  return (
    <ul className="text-xs text-muted" aria-label="Contenuto del premio">
      {grantViews(grants, catalog).map((g) => {
        const st = statusText(g.status);
        return <li key={g.itemId} className="break-words">{g.quantity} × <bdi>{g.icon ? `${g.icon} ` : ''}{g.name}</bdi>{st && <Badge tone="warn" className="ml-1">{st}</Badge>}</li>;
      })}
    </ul>
  );
}

export function GrantsEditor({ rows, onChange, catalog, loading, error }: { rows: GrantDraft[]; onChange: (rows: GrantDraft[]) => void; catalog: readonly InventoryItem[] | undefined; loading: boolean; error: string | null }) {
  const views = grantViews(rows.map((r) => ({ itemId: r.itemId, quantity: 0 })), catalog);
  const free = selectableItems(catalog ?? [], rows);
  const full = rows.length >= INVENTORY_LIMITS.maxShopGrants;
  return (
    <fieldset className="space-y-2 rounded-lg border border-line p-3">
      <legend className="px-1 text-[13px] font-medium text-muted">Oggetti consegnati ({rows.length} di {INVENTORY_LIMITS.maxShopGrants})</legend>
      {rows.map((r, n) => {
        const v = views[n]!;
        const st = statusText(v.status);
        return (
          <div key={r.itemId} className="flex flex-wrap items-center gap-2 text-sm">
            <Input inputMode="numeric" aria-label={`Quantità di ${v.name}`} value={r.quantity} onChange={(e) => onChange(rows.map((x, i) => (i === n ? { ...x, quantity: e.target.value } : x)))} className="w-20" />
            <span className="min-w-0 flex-1 break-words">× <bdi>{v.icon ? `${v.icon} ` : ''}{v.name}</bdi>{st && <Badge tone="warn" className="ml-1">{st}</Badge>}</span>
            <Button type="button" className="!px-2" aria-label={`Togli ${v.name}`} onClick={() => onChange(rows.filter((_, i) => i !== n))}><X className="h-3.5 w-3.5" /></Button>
          </div>
        );
      })}
      {full ? (
        <p className="text-xs text-muted">Raggiunto il massimo di {INVENTORY_LIMITS.maxShopGrants} oggetti diversi.</p>
      ) : (
        <Select aria-label="Aggiungi un oggetto" value="" disabled={!free.length} onChange={(e) => e.target.value && onChange([...rows, { itemId: e.target.value, quantity: '1' }])}>
          <option value="">{loading ? 'Caricamento del catalogo…' : free.length ? 'Aggiungi un oggetto…' : catalog ? 'Nessun altro oggetto attivo nel catalogo' : 'Catalogo non disponibile'}</option>
          {free.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </Select>
      )}
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
      <Notice tone="info" title="Premio non rimborsabile dopo la consegna">
        Gli oggetti sono virtuali e il prezzo è in punti virtuali. Addebito e consegna di tutti gli oggetti avvengono insieme: se uno non è disponibile non si addebita nulla. Dopo la consegna il rimborso ordinario non è possibile, servono rettifiche esplicite.
      </Notice>
    </fieldset>
  );
}
