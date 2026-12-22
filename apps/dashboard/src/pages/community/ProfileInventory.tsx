import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { type AuthStatus, type InventoryAdjustOp, type InventoryAdjustRequest, type InventoryAdjustResponse, type InventoryHeldItem, type InventoryItem, type InventoryLotsResponse, type ProfileInventoryResponse } from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import { ADJUST_OPS, REASON_MAX, REASON_MIN, REF_MAX, adjustController, attachAdjust, maxQuantity, unsettledUsers } from '../../lib/inventory-adjust.ts';
import { onPendingChange } from '../../lib/inventory-pending.ts';
import { ITEM_STATUS_LABEL, inventoryError, itemStatus, profileInventoryUrl, profileLotsUrl, ttlText } from '../../lib/inventory.ts';
import { Badge, Button, Empty, Input, Notice, Select } from '../../components/ui.tsx';
import { Section, Textarea, Toggle } from '../../components/forms.tsx';
import { ErrorField, Expiry, LoadError, StatusBadge, Time, useCatalog, type Can } from './common.tsx';

const adjustUrl = (user: string) => `/api/v1/community/profiles/${encodeURIComponent(user)}/inventory/adjust`;

/** Cosa succede nel pannello delle rettifiche, per decidere se Esc può chiudere la finestra. */
export type AdjustActivity = 'idle' | 'editing' | 'sending';

/** Inventario di un profilo, identificato sempre da `piattaforma:login`. */
export function ProfileInventory({ user, can, onAdjusting }: { user: string; can: Can; onAdjusting?: (state: AdjustActivity) => void }) {
  const qc = useQueryClient();
  const operator = qc.getQueryData<AuthStatus>(['auth'])?.user?.id ?? '';
  const refresh = () => {
    for (const k of ['profile-inventory', 'profile-lots']) void qc.invalidateQueries({ queryKey: ['community', k, user] });
  };
  const catalog = useCatalog();
  // La chiave contiene l'identità completa: la risposta di un altro profilo, anche in ritardo, non arriva qui.
  const q = useInfiniteQuery({
    queryKey: ['community', 'profile-inventory', user],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.get<ProfileInventoryResponse>(profileInventoryUrl(user, pageParam)),
    getNextPageParam: (last) => last.nextAfter ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const missing = q.isError && inventoryError(q.error).code === 'not_found';
  return (
    <div className="border-t border-line pt-3">
      <Section title="Inventario" action={<span className="flex items-center gap-2 text-xs break-all text-muted">{user}{q.isFetching && !q.isPending ? ' · aggiornamento…' : ''}<Button className="!h-7 !px-2" onClick={refresh} disabled={q.isFetching} aria-label="Aggiorna l’inventario"><RefreshCw className="h-3.5 w-3.5" /></Button></span>}>
        {q.isPending && <p role="status" className="text-muted">Caricamento dell’inventario…</p>}
        {missing ? <Notice tone="warn" title="Profilo non trovato">L’inventario esiste solo per gli utenti che hanno già un profilo.</Notice> : q.isError && <LoadError error={q.error} retry={() => void (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())} busy={q.isFetching} />}
        {q.data && !items.length && <Empty title="Nessun oggetto disponibile">I lotti scaduti non compaiono; restano nella cronologia dei movimenti.</Empty>}
        <ul>{items.map((h) => <Held key={h.itemId} user={user} held={h} item={catalog.data?.items.find((i) => i.id === h.itemId)} />)}</ul>
        {q.hasNextPage && <div className="mt-2 text-center"><Button onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>Carica altri</Button></div>}
      </Section>
      {can.adjust && !missing && <AdjustPanel key={`${operator} ${user}`} operator={operator} user={user} items={catalog.data?.items} onActivity={onAdjusting} />}
    </div>
  );
}

function Held({ user, held, item }: { user: string; held: InventoryHeldItem; item: InventoryItem | undefined }) {
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <li className="border-t border-line py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium break-words"><bdi>{item?.icon ? `${item.icon} ` : ''}{held.name}</bdi></span>
        {item ? <StatusBadge status={itemStatus(item)} /> : <Badge tone={held.active ? 'ok' : 'warn'}>{held.active ? 'attivo' : 'non utilizzabile'}</Badge>}
        <span className="tabular-nums sm:ml-auto">posseduti <b>{held.quantity}</b> · utilizzabili <b>{held.usable}</b></span>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
        <span>{held.lots} {held.lots === 1 ? 'lotto' : 'lotti'} · {held.nextExpiry ? <>prossima scadenza <Time ms={held.nextExpiry} /></> : 'permanente'}</span>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="inline-flex items-center gap-0.5 rounded py-1 text-violet-soft hover:underline"><Icon className="size-3.5" /> Lotti<span className="sr-only"> di {held.name}</span></button>
      </div>
      {open && <Lots user={user} held={held} />}
    </li>
  );
}

/** Quantità e scadenza di ogni lotto, dai saldi attuali del server. Una pagina alla volta, su richiesta. */
function Lots({ user, held }: { user: string; held: InventoryHeldItem }) {
  const q = useInfiniteQuery({
    // Sotto `community`: si rilegge con gli avvisi del server, insieme ai totali.
    queryKey: ['community', 'profile-lots', user, held.itemId],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => api.get<InventoryLotsResponse>(profileLotsUrl(user, held.itemId, pageParam)),
    getNextPageParam: (last) => last.nextAfter ?? undefined,
    gcTime: 0,
  });
  if (q.isPending) return <p role="status" className="text-xs text-muted">Caricamento dei lotti…</p>;
  const lots = q.data?.pages.flatMap((p) => p.lots) ?? [];
  return (
    <div className="mt-1 space-y-1 rounded-lg border border-line px-3 py-2 text-xs">
      {q.isError && <LoadError error={q.error} retry={() => void (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())} busy={q.isFetching} />}
      <ul aria-label={`Lotti di ${held.name}`}>{lots.map((l) => <li key={l.expiresAt} className="flex flex-wrap justify-between gap-2 py-0.5"><span className="tabular-nums">{l.quantity} unità</span>{l.permanent ? <span>permanente</span> : <Expiry ms={l.expiresAt} />}</li>)}</ul>
      {q.data && !lots.length && <p className="text-muted">Nessun lotto disponibile.</p>}
      {q.hasNextPage && <Button className="!h-7 !px-2" onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>Altri lotti</Button>}
      {q.data && <p className="text-muted">Situazione al <Time ms={q.data.pages[0]!.asOf} />{lots.length > 1 && ' · consumi e revoche partono dal lotto che scade prima'}</p>}
    </div>
  );
}

// --- Rettifiche -------------------------------------------------------------------------------

function AdjustPanel({ operator, user, items, onActivity }: { operator: string; user: string; items: InventoryItem[] | undefined; onActivity?: (state: AdjustActivity) => void }) {
  const qc = useQueryClient();
  const [c] = useState(() => adjustController(operator, user));
  useEffect(() => attachAdjust(operator, user, c), [operator, user, c]);
  const s = useSyncExternalStore(c.subscribe, c.get, c.get);
  // A ogni passaggio il pulsante premuto sparisce: il focus va al nuovo contenuto e resta nella finestra.
  const box = useRef<HTMLDivElement>(null);
  const shown = useRef(s.phase);
  useEffect(() => {
    if (shown.current !== s.phase) box.current?.focus();
    shown.current = s.phase;
  }, [s.phase]);
  const d = s.draft;
  // Modulo compilato ma non inviato, o in attesa di conferma: chiudendo si perderebbe. Una richiesta incerta invece è conservata.
  const activity: AdjustActivity = s.phase === 'sending' ? 'sending' : s.phase === 'confirm' || s.phase === 'conflict' || (s.phase === 'edit' && (d.itemId !== '' || d.reason !== '' || d.ref !== '')) ? 'editing' : 'idle';
  useEffect(() => onActivity?.(activity), [onActivity, activity]);
  const send = () =>
    void c.send(
      (body) => api.post<InventoryAdjustResponse>(adjustUrl(user), body),
      () => qc.invalidateQueries({ queryKey: ['community'] }),
    );
  const nameOf = (id: string) => items?.find((i) => i.id === id)?.name ?? id;
  const selected = items?.find((i) => i.id === d.itemId);
  // La revoca vale anche per oggetti disattivati o archiviati; il resto solo per quelli attivi.
  const choices = (items ?? []).filter((i) => d.op === 'revoke' || itemStatus(i) === 'active' || i.id === d.itemId);

  return (
    <div ref={box} tabIndex={-1} className="outline-none">
      <Section title="Rettifica dell’inventario">
        {s.phase === 'edit' && (
          <form className="space-y-3" noValidate onSubmit={(e) => { e.preventDefault(); c.prepare(Date.now()); }}>
            <div className="grid gap-3 sm:grid-cols-2">
              <ErrorField label="Operazione" hint={ADJUST_OPS[d.op].hint}>
                {(a) => <Select {...a} value={d.op} onChange={(e) => c.edit({ op: e.target.value as InventoryAdjustOp })}>{(Object.keys(ADJUST_OPS) as InventoryAdjustOp[]).map((o) => <option key={o} value={o}>{ADJUST_OPS[o].label}</option>)}</Select>}
              </ErrorField>
              <ErrorField label="Oggetto" error={s.errors.itemId}>
                {(a) => (
                  <Select {...a} value={d.itemId} onChange={(e) => c.edit({ itemId: e.target.value })}>
                    <option value="">Scegli…</option>
                    {d.itemId && !selected && <option value={d.itemId}>{d.itemId}</option>}
                    {choices.map((i) => <option key={i.id} value={i.id}>{i.name}{itemStatus(i) === 'active' ? '' : ` (${ITEM_STATUS_LABEL[itemStatus(i)]})`}</option>)}
                  </Select>
                )}
              </ErrorField>
              <ErrorField label="Quantità" error={s.errors.quantity} hint={`Da 1 a ${maxQuantity(d.op)}`}>
                {(a) => <Input {...a} inputMode="numeric" value={d.quantity} onChange={(e) => c.edit({ quantity: e.target.value })} />}
              </ErrorField>
              {d.op !== 'consume' && (
                <ErrorField label="Riferimento (facoltativo)" error={s.errors.ref} hint="Per esempio l’id di un riscatto o di un’operazione">
                  {(a) => <Input {...a} maxLength={REF_MAX} value={d.ref} onChange={(e) => c.edit({ ref: e.target.value })} />}
                </ErrorField>
              )}
            </div>
            {d.op === 'grant' && (
              <>
                <Toggle checked={d.customExpiry} onChange={(v) => c.edit({ customExpiry: v })} label="Scadenza diversa da quella dell’oggetto" hint={`Spento: vale la durata del catalogo${selected ? ` (${ttlText(selected.ttlSec)})` : ''}. Acceso: scade all’istante scelto, qualunque sia la durata del catalogo.`} />
                {d.customExpiry && (
                  <ErrorField label="Scade il" error={s.errors.expiresAt} hint="Nel fuso orario del browser">
                    {(a) => <Input {...a} type="datetime-local" value={d.expiresAt} onChange={(e) => c.edit({ expiresAt: e.target.value })} className="w-60 max-w-full" />}
                  </ErrorField>
                )}
              </>
            )}
            <ErrorField label="Motivo (obbligatorio, va nella cronologia)" error={s.errors.reason} hint={`Da ${REASON_MIN} a ${REASON_MAX} caratteri`}>
              {(a) => <Textarea {...a} rows={2} maxLength={REASON_MAX} value={d.reason} onChange={(e) => c.edit({ reason: e.target.value })} className="!min-h-14" />}
            </ErrorField>
            {s.error && <div role="alert"><Notice tone="bad" title={s.error.message}>Nessun effetto: i valori sono ancora nel modulo.</Notice></div>}
            <div className="flex justify-end"><Button type="submit" variant="primary">Controlla e conferma</Button></div>
          </form>
        )}

        {s.request && s.phase !== 'edit' && s.phase !== 'done' && (
          <div className="space-y-3 rounded-lg border border-line-strong p-3">
            <Frozen user={user} r={s.request} name={nameOf(s.request.item)} item={items?.find((i) => i.id === s.request!.item)} />
            {s.restoredAt !== null && <p className="text-xs text-muted">Richiesta recuperata dopo un ricaricamento della pagina. Ultimo invio: <Time ms={s.restoredAt} />. Non è stata ripetuta da sola.</p>}
            {s.unsaved && s.phase !== 'sending' && <div role="alert"><Notice tone="warn" title="Il browser non permette di conservare questa richiesta">Se la pagina si ricarica durante o dopo l’invio non potrai recuperarla, e dovrai controllare la cronologia. Puoi inviarla comunque.</Notice></div>}
            {s.phase === 'sending' && <p role="status" className="text-muted">Invio in corso…</p>}
            {s.phase === 'retry' && <div role="alert"><Notice tone="warn" title={s.error?.message ?? 'L’ultimo invio non ha avuto effetto'}>Non è stato registrato nulla. Riprovare usa lo stesso identificativo.</Notice></div>}
            {s.phase === 'uncertain' && (
              <div role="alert">
                <Notice tone="warn" title="Esito incerto: la richiesta potrebbe essere già stata eseguita">
                  {s.error && `${s.error.message} `}Riprovala così com’è: se era già registrata non si ripete. Per questo i valori non si possono cambiare.
                </Notice>
              </div>
            )}
            {s.phase === 'conflict' && <div role="alert"><Notice tone="bad" title={s.error?.message}>Controlla la cronologia dei movimenti prima di preparare un’altra operazione.</Notice></div>}
            <div className="flex flex-wrap justify-end gap-2">
              {(s.phase === 'confirm' || s.phase === 'retry') && !s.uncertain && <Button onClick={() => c.back()}>Modifica</Button>}
              {(s.phase === 'uncertain' || s.phase === 'conflict') && <Button variant="danger" className="!h-auto min-h-9 py-1.5" onClick={() => c.abandon()}>{s.phase === 'uncertain' ? 'Abbandona e prepara una nuova operazione' : 'Prepara una nuova operazione'}</Button>}
              {s.phase === 'confirm' && <Button variant={s.request.op === 'grant' ? 'primary' : 'danger'} onClick={send}>{s.unsaved ? 'Invia comunque' : 'Conferma'}: {ADJUST_OPS[s.request.op].label.toLowerCase()}</Button>}
              {s.phase === 'sending' && <Button variant="primary" loading>Invio</Button>}
              {(s.phase === 'retry' || s.phase === 'uncertain') && <Button variant="primary" onClick={send}>Riprova la stessa richiesta</Button>}
            </div>
            {s.phase === 'uncertain' && <p className="text-xs text-muted">Abbandonare non annulla nulla: se la richiesta era stata eseguita, i suoi effetti restano. La prossima conferma sarà un’operazione distinta e si sommerebbe: controlla prima la cronologia dei movimenti.</p>}
          </div>
        )}

        {s.phase === 'done' && s.response && (
          <div role="status" className="space-y-3">
            <Notice tone="ok" title={s.response.duplicate ? 'Operazione già registrata: nessun nuovo effetto' : 'Operazione registrata'}>
              {s.response.duplicate && 'Il server aveva già eseguito questa richiesta; ecco l’esito originale. '}
              {ADJUST_OPS[s.response.result.op].label} {s.response.result.quantity} × <bdi>{s.response.result.itemName}</bdi>. Disponibili dopo l’operazione: {s.response.result.balance}.
              {s.response.result.op === 'grant' && s.response.result.expiresAt !== undefined && <> Lotto <Expiry ms={s.response.result.expiresAt} />.</>}
            </Notice>
            <div className="flex justify-end"><Button onClick={() => c.next()}>Nuova rettifica</Button></div>
          </div>
        )}
      </Section>
    </div>
  );
}

function Frozen({ user, r, name, item }: { user: string; r: InventoryAdjustRequest; name: string; item: InventoryItem | undefined }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 [&_dd]:min-w-0 [&_dd]:break-words [&_dt]:text-muted">
      <dt>Operazione</dt><dd><b>{ADJUST_OPS[r.op].label}</b></dd>
      <dt>Utente</dt><dd className="break-all">{user}</dd>
      <dt>Oggetto</dt><dd>{r.quantity} × <bdi>{name}</bdi></dd>
      {r.op === 'grant' && <><dt>Scadenza</dt><dd>{r.expiresAt !== undefined ? <Expiry ms={r.expiresAt} /> : <>durata del catalogo{item ? ` (${ttlText(item.ttlSec)})` : ''}</>}</dd></>}
      <dt>Motivo</dt><dd><bdi>{r.reason}</bdi></dd>
      {r.ref && <><dt>Riferimento</dt><dd><bdi>{r.ref}</bdi></dd></>}
      <dt>Richiesta</dt><dd className="font-mono text-xs break-all">{r.requestId}</dd>
    </dl>
  );
}

/** Rettifiche dell'operatore ancora da chiarire, anche dopo un ricaricamento: si aprono, mai si inviano da sole. */
export function PendingAdjusts({ onOpen }: { onOpen: (user: string) => void }) {
  const operator = useQueryClient().getQueryData<AuthStatus>(['auth'])?.user?.id ?? '';
  // Istantanea come testo: resta uguale finché l'elenco non cambia.
  const snapshot = () => JSON.stringify(unsettledUsers(operator));
  const users = JSON.parse(useSyncExternalStore(onPendingChange, snapshot, snapshot)) as string[];
  if (!users.length) return null;
  return (
    <div className="mb-4">
      <Notice tone="warn" title={users.length === 1 ? 'Una rettifica dell’inventario è da chiarire' : `${users.length} rettifiche dell’inventario sono da chiarire`}>
        L’esito non è confermato. Apri il profilo per riprovare la stessa richiesta o abbandonarla.
        <span className="mt-2 flex flex-wrap gap-2">{users.map((u) => <Button key={u} className="!h-auto min-h-8 py-1 break-all" onClick={() => onOpen(u)}>{u}</Button>)}</span>
      </Notice>
    </div>
  );
}
