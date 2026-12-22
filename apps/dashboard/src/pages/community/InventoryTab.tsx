import { useMemo, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, Package, Pencil, Plus, RefreshCw } from 'lucide-react';
import { INVENTORY_LIMITS, type InventoryArchiveResponse, type InventoryItem, type InventoryMovesResponse, type InventoryOpKind } from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import {
  EMPTY_ITEM,
  EMPTY_MOVE_FILTERS,
  ITEM_STATUS_LABEL,
  ITEM_TEXT_MAX,
  OP_KIND_LABEL,
  TTL_UNITS,
  draftFromItem,
  filterCatalog,
  graphemeCount,
  inventoryError,
  itemRequest,
  itemStatus,
  itemUrl,
  moveUserError,
  movesUrl,
  nextMovesCursor,
  sameNameItem,
  ttlText,
  type InventoryFailure,
  type ItemDraft,
  type ItemField,
  type ItemStatus,
  type MoveFilters,
  type TtlUnit,
} from '../../lib/inventory.ts';
import { Badge, Button, Card, Empty, Input, Modal, Notice, Select, useToast } from '../../components/ui.tsx';
import { Textarea, Toggle } from '../../components/forms.tsx';
import { ErrorField, Expiry, LoadError, StatusBadge, Time, useCatalog, type Can } from './common.tsx';

export function InventoryTab({ can }: { can: Can }) {
  return (
    <div className="space-y-4">
      <Catalog can={can} />
      <Moves />
    </div>
  );
}

// --- Catalogo ---------------------------------------------------------------------------------

function Catalog({ can }: { can: Can }) {
  const q = useCatalog();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'' | ItemStatus>('');
  const [edit, setEdit] = useState<InventoryItem | 'new' | null>(null);
  const [archive, setArchive] = useState<InventoryItem | null>(null);
  const items = useMemo(() => filterCatalog(q.data?.items ?? [], search, status), [q.data, search, status]);
  const full = !!q.data && q.data.total >= q.data.max;
  return (
    <Card
      title="Catalogo degli oggetti"
      description="Oggetti esclusivamente virtuali: si ottengono con i punti virtuali o per assegnazione, non si comprano con denaro e non si convertono in punti o denaro."
      action={can.write && <Button className="shrink-0" onClick={() => setEdit('new')} disabled={!q.data || full}><Plus className="h-4 w-4" /> Nuovo</Button>}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input type="search" placeholder="Cerca nome o descrizione…" aria-label="Cerca nel catalogo" value={search} onChange={(e) => setSearch(e.target.value)} className="w-56 max-w-full" />
        <Select aria-label="Stato" value={status} onChange={(e) => setStatus(e.target.value as '' | ItemStatus)} className="w-40">
          <option value="">Tutti gli stati</option>
          {(Object.keys(ITEM_STATUS_LABEL) as ItemStatus[]).map((s) => <option key={s} value={s}>{ITEM_STATUS_LABEL[s]}</option>)}
        </Select>
        {q.data && <span className="text-xs text-muted tabular-nums">{q.data.total} di {q.data.max} oggetti, archiviati compresi{q.isFetching ? ' · aggiornamento…' : ''}</span>}
      </div>
      {full && <div className="mb-3"><Notice tone="warn" title="Catalogo pieno">Gli oggetti archiviati contano nel limite: archiviarne altri non libera posti.</Notice></div>}
      {q.isError && <div className="mb-3"><LoadError error={q.error} retry={() => void q.refetch()} busy={q.isFetching} /></div>}
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento del catalogo…</p>}
      {q.data && !items.length && (q.data.items.length ? <Empty title="Nessun oggetto corrisponde ai filtri" /> : <Empty icon={<Package />} title="Nessun oggetto">Crea il primo oggetto, poi assegnalo dal profilo di uno spettatore o mettilo in un premio dello Shop.</Empty>)}
      <ul className="text-sm">
        {items.map((i) => {
          const st = itemStatus(i);
          return (
            <li key={i.id} className="flex flex-wrap items-start justify-between gap-2 border-t border-line py-2">
              <div className="min-w-0 flex-1 basis-56">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium break-words"><bdi>{i.icon ? `${i.icon} ` : ''}{i.name}</bdi></span>
                  <StatusBadge status={st} />
                  {i.transferable && <Badge tone="cyan">trasferibile con automazioni</Badge>}
                </div>
                {i.description && <p className="text-[13px] break-words text-muted"><bdi>{i.description}</bdi></p>}
                <p className="text-xs text-muted">{i.maxPerUser ? `massimo ${i.maxPerUser} per utente` : 'nessun limite proprio per utente'} · {ttlText(i.ttlSec)}{i.archivedAt !== null && <> · archiviato il <Time ms={i.archivedAt} /></>}</p>
              </div>
              {st !== 'archived' && can.write && (
                <span className="flex gap-1">
                  <Button className="!px-2" onClick={() => setEdit(i)} aria-label={`Modifica ${i.name}`}><Pencil className="h-3.5 w-3.5" /> Modifica</Button>
                  {can.adjust && <Button className="!px-2" onClick={() => setArchive(i)} aria-label={`Archivia ${i.name}`}><Archive className="h-3.5 w-3.5" /> Archivia</Button>}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {edit && <ItemForm item={edit === 'new' ? null : edit} onClose={() => setEdit(null)} />}
      {archive && <ArchiveDialog item={archive} onClose={() => setArchive(null)} />}
    </Card>
  );
}

function ItemForm({ item, onClose }: { item: InventoryItem | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const catalog = useCatalog();
  const [initial] = useState<ItemDraft>(() => (item ? draftFromItem(item) : EMPTY_ITEM));
  const [d, setD] = useState(initial);
  // Una creazione precedente senza risposta: resta un dubbio anche se il tentativo dopo riceve un rifiuto.
  const [doubt, setDoubt] = useState(false);
  const twin = doubt ? sameNameItem(catalog.data?.items ?? [], d.name) : undefined;
  const [errors, setErrors] = useState<Partial<Record<ItemField, string>>>({});
  const [failure, setFailure] = useState<InventoryFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<ItemDraft>) => {
    setD((x) => ({ ...x, ...p }));
    setErrors({});
  };
  const save = async () => {
    if (busy) return;
    const r = itemRequest(d);
    if ('errors' in r) return setErrors(r.errors);
    setBusy(true);
    setFailure(null);
    try {
      await api.put<InventoryItem>(itemUrl(item?.id ?? 'new'), r.request);
      toast('ok', item ? 'Oggetto aggiornato' : 'Oggetto creato');
      void qc.invalidateQueries({ queryKey: ['community'] });
      onClose();
    } catch (e) {
      const f = inventoryError(e);
      if (f.code === 'name_taken') setErrors({ name: f.message });
      else setFailure(f);
      if (!item && f.uncertain) setDoubt(true);
      // Dopo un esito incerto o uno stato cambiato altrove si rilegge il catalogo; il modulo resta com'è.
      void qc.invalidateQueries({ queryKey: ['community', 'inventory-items'] });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={item ? `Modifica «${item.name}»` : 'Nuovo oggetto'} onClose={busy ? undefined : onClose} managed escape={d !== initial ? 'confirm' : 'close'}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
        <div className="grid gap-3 sm:grid-cols-[1fr_7rem]">
          <ErrorField label="Nome" error={errors.name} hint={`${graphemeCount(d.name)} di ${ITEM_TEXT_MAX.name} caratteri. Non può finire con uno spazio e un numero.`}>
            {(a) => <Input {...a} required value={d.name} onChange={(e) => set({ name: e.target.value })} />}
          </ErrorField>
          <ErrorField label="Icona" error={errors.icon} hint="Un’emoji">
            {(a) => <Input {...a} value={d.icon} onChange={(e) => set({ icon: e.target.value })} />}
          </ErrorField>
        </div>
        <ErrorField label="Descrizione" error={errors.description} hint={`${graphemeCount(d.description)} di ${ITEM_TEXT_MAX.description} caratteri`}>
          {(a) => <Textarea {...a} rows={3} value={d.description} onChange={(e) => set({ description: e.target.value })} />}
        </ErrorField>
        <ErrorField label="Massimo per utente" error={errors.maxPerUser} hint={`0 = nessun limite proprio dell’oggetto (vale quello tecnico, ${INVENTORY_LIMITS.maxBalance}). Ridurlo non toglie nulla a chi ne ha di più.`}>
          {(a) => <Input {...a} inputMode="numeric" value={d.maxPerUser} onChange={(e) => set({ maxPerUser: e.target.value })} className="w-40" />}
        </ErrorField>
        <Toggle checked={d.enabled} onChange={(v) => set({ enabled: v })} label="Attivo" hint="Disattivato: resta negli inventari, ma non si assegna, compra, usa o trasferisce." />
        <Toggle checked={d.transferable} onChange={(v) => set({ transferable: v })} label="Trasferibile con le automazioni" hint="Solo tramite automazioni configurate da te: qui non esiste un trasferimento diretto." />
        <Toggle checked={d.expires} onChange={(v) => set({ expires: v })} label="Scade dopo un certo tempo" hint="Vale per le assegnazioni successive. Spento: permanente." />
        {d.expires && (
          <ErrorField label="Durata predefinita" error={errors.ttl}>
            {(a) => (
              <div className="flex gap-2">
                <Input {...a} inputMode="numeric" value={d.ttl} onChange={(e) => set({ ttl: e.target.value })} className="w-28" />
                <Select aria-label="Unità della durata" value={d.ttlUnit} onChange={(e) => set({ ttlUnit: e.target.value as TtlUnit })} className="w-32">{TTL_UNITS.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}</Select>
              </div>
            )}
          </ErrorField>
        )}
        {failure && (
          <div role="alert">
            <Notice tone="bad" title={failure.message}>{failure.uncertain && (item ? 'Le modifiche potrebbero essere state salvate. Salvare di nuovo gli stessi valori non ha altri effetti.' : 'L’oggetto potrebbe essere stato creato: la creazione non si ripete da sola.')}</Notice>
          </div>
        )}
        {doubt && (
          <Notice tone="warn" title="Una creazione precedente non ha avuto risposta" action={<Button type="button" onClick={() => void catalog.refetch()} loading={catalog.isFetching}>Aggiorna il catalogo</Button>}>
            {catalog.isError
              ? 'Il catalogo non si è aggiornato: riprova prima di creare di nuovo.'
              : twin
                ? <>Nel catalogo c’è già «<bdi>{twin.name}</bdi>» ({ITEM_STATUS_LABEL[itemStatus(twin)]}). Può venire da quella richiesta o da un altro operatore: il nome da solo non lo dimostra, controlla i suoi dati.</>
                : 'Nel catalogo letto ora non c’è un oggetto con questo nome. Se la richiesta fosse ancora in corso potrebbe comparire dopo: aggiorna prima di riprovare.'}
          </Notice>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose} disabled={busy}>Annulla</Button>
          <Button type="submit" variant="primary" loading={busy}>Salva</Button>
        </div>
      </form>
    </Modal>
  );
}

function ArchiveDialog({ item, onClose }: { item: InventoryItem; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<InventoryFailure | null>(null);
  const archive = async () => {
    if (busy || !ok) return;
    setBusy(true);
    setFailure(null);
    try {
      const r = await api.del<InventoryArchiveResponse>(itemUrl(item.id));
      toast('ok', r.alreadyArchived ? 'L’oggetto era già archiviato' : 'Oggetto archiviato');
      void qc.invalidateQueries({ queryKey: ['community'] });
      onClose();
    } catch (e) {
      setFailure(inventoryError(e));
      void qc.invalidateQueries({ queryKey: ['community', 'inventory-items'] });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`Archiviare «${item.name}»?`} onClose={busy ? undefined : onClose} managed>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>Non si potrà più assegnare, comprare, usare o trasferire.</li>
        <li>Gli inventari e la cronologia restano: non è un’eliminazione. Le unità possedute si possono ancora revocare.</li>
        <li>Il nome resta riservato e l’oggetto continua a contare nel limite del catalogo.</li>
        <li><b>L’archiviazione è irreversibile.</b> Per una sospensione temporanea, disattiva l’oggetto.</li>
      </ul>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5 size-4 accent-violet" checked={ok} onChange={(e) => setOk(e.target.checked)} />
        Ho capito che non si può annullare
      </label>
      {failure && <div role="alert"><Notice tone="bad" title={failure.message}>{failure.uncertain && 'Puoi riprovare: se l’oggetto è già archiviato non succede altro.'}</Notice></div>}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>Annulla</Button>
        <Button variant="danger" disabled={!ok} loading={busy} onClick={() => void archive()}>Archivia definitivamente</Button>
      </div>
    </Modal>
  );
}

// --- Cronologia -------------------------------------------------------------------------------

function Moves() {
  const qc = useQueryClient();
  const catalog = useCatalog();
  const [f, setF] = useState<MoveFilters>(EMPTY_MOVE_FILTERS);
  // Il filtro utente si applica con Invio o uscendo dal campo: niente richieste a ogni tasto.
  const [user, setUser] = useState('');
  const userError = moveUserError(user);
  const applyUser = () => {
    if (!userError) setF((x) => ({ ...x, user: user.trim().toLowerCase() }));
  };
  // Fuori dalla chiave `community`: un avviso del server non deve ricaricare tutte le pagine già aperte.
  const key = ['inventory-moves', f];
  const q = useInfiniteQuery({
    queryKey: key,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => api.get<InventoryMovesResponse>(movesUrl(f, pageParam)),
    getNextPageParam: nextMovesCursor,
    gcTime: 0,
  });
  const rows = q.data?.pages.flatMap((p) => p.entries) ?? [];
  const lastEmpty = q.data?.pages.at(-1)?.entries.length === 0;
  return (
    <Card title="Cronologia dei movimenti" description="Ogni entrata e uscita, dalla più recente. Le righe non si modificano e conservano il nome dell’oggetto di allora." action={<Button className="shrink-0" onClick={() => void qc.resetQueries({ queryKey: key })} disabled={q.isFetching} aria-label="Aggiorna la cronologia"><RefreshCw className="h-4 w-4" /></Button>}>
      <form className="mb-3 flex flex-wrap items-start gap-2" onSubmit={(e) => { e.preventDefault(); applyUser(); }}>
        <div className="w-60 max-w-full">
          <Input placeholder="Utente (piattaforma:login)" aria-label="Utente" aria-invalid={!!userError} aria-describedby={userError ? 'inv-moves-user' : undefined} value={user} onChange={(e) => setUser(e.target.value)} onBlur={applyUser} />
          {userError && <p id="inv-moves-user" className="mt-1 text-xs text-bad">{userError}</p>}
        </div>
        <Select aria-label="Oggetto" value={f.itemId} onChange={(e) => setF((x) => ({ ...x, itemId: e.target.value }))} className="w-52 max-w-full">
          <option value="">Tutti gli oggetti</option>
          {catalog.data?.items.map((i) => <option key={i.id} value={i.id}>{i.name}{i.archivedAt !== null ? ' (archiviato)' : ''}</option>)}
        </Select>
        <Select aria-label="Tipo di movimento" value={f.kind} onChange={(e) => setF((x) => ({ ...x, kind: e.target.value as '' | InventoryOpKind }))} className="w-44">
          <option value="">Tutti i tipi</option>
          {Object.entries(OP_KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
        {(Object.values(f).some(Boolean) || user) && <Button type="button" onClick={() => { setUser(''); setF(EMPTY_MOVE_FILTERS); }}>Azzera filtri</Button>}
      </form>
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento dei movimenti…</p>}
      {q.isError && <LoadError error={q.error} retry={() => void (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())} busy={q.isFetching} />}
      {q.data && !rows.length && !q.hasNextPage && <Empty title="Nessun movimento" />}
      <ul className="text-sm">
        {rows.map((r) => (
          <li key={r.seq} className="border-t border-line py-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold tabular-nums">{r.delta > 0 ? `+${r.delta}` : `−${-r.delta}`}</span>
              <span className="font-medium break-words"><bdi>{r.itemName}</bdi></span>
              <Badge tone={r.delta > 0 ? 'ok' : 'neutral'}>{OP_KIND_LABEL[r.kind] ?? r.kind}</Badge>
              <span className="break-all">{r.user}</span>
              <span className="text-xs text-muted sm:ml-auto"><Time ms={r.createdAt} /></span>
            </div>
            <p className="text-xs break-words text-muted">
              saldo del lotto {r.lotAfter} · lotto <Expiry ms={r.expiresAt} />
              {r.actor && <> · operatore {r.actor}</>}
              {r.reason && <> · <bdi>{r.reason}</bdi></>}
              {r.ref && <> · rif. <bdi>{r.ref}</bdi></>}
              <span className="break-all"> · operazione {r.opId}</span>
            </p>
          </li>
        ))}
      </ul>
      {q.hasNextPage && (
        <div className="mt-3 text-center">
          {lastEmpty && <p role="status" className="mb-2 text-sm text-muted">Nessun altro risultato in questo tratto della cronologia: ci sono movimenti più vecchi da esaminare.</p>}
          <Button onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>{lastEmpty ? 'Continua la ricerca' : 'Carica altri'}</Button>
        </div>
      )}
      {q.data && !q.hasNextPage && rows.length > 0 && <p className="mt-2 text-xs text-muted">{rows.length} movimenti · fine della cronologia · date nel fuso orario del browser</p>}
    </Card>
  );
}
