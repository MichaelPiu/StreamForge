import { useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { LifeBuoy, RefreshCw } from 'lucide-react';
import type { AuthStatus, ChannelRewardListResponse, RestoreHold, RestoreHoldDetail, RestoreHoldKind, RestoreHoldsPage, RestoreReleaseResult, RestoreSummary, RestrictedRun, RestrictedRunsPage } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { LINKS_URL } from '../lib/channel-rewards.ts';
import { HOLD_KIND, HOLD_READ, RECOVERY_URL, canRelease, currentFacts, holdUrl, holdsUrl, unreleasable, type HoldState } from '../lib/recovery.ts';
import { Badge, Button, Card, Empty, Input, Modal, Notice, PageHeader, Select, useToast } from '../components/ui.tsx';
import { Tabs } from '../components/forms.tsx';
import { ConfirmDialog, ErrorField, LoadError } from './community/common.tsx';
import { RedemptionRecovery } from './community/RedemptionRecovery.tsx';

const at = (iso: string) => new Date(iso).toLocaleString();
type Tab = RestoreHoldKind | 'restricted' | 'inspect';

export function RecoveryPage() {
  const qc = useQueryClient();
  const status = qc.getQueryData<AuthStatus>(['auth']);
  const caps = new Set<string>(status?.capabilities ?? []);
  const restores = useQuery({ queryKey: ['recovery', 'restores'], queryFn: () => api.get<{ restores: RestoreSummary[] }>(`${RECOVERY_URL}/restores`) });
  const [chosen, setTab] = useState<Tab>('link');
  const kinds = (Object.keys(HOLD_KIND) as RestoreHoldKind[]).filter((k) => caps.has(HOLD_READ[k]));
  const tabs: { id: Tab; label: string }[] = [
    ...kinds.map((k) => ({ id: k as Tab, label: HOLD_KIND[k].plural })),
    ...(caps.has('automation:read') ? [{ id: 'restricted' as const, label: 'Restrizioni residue' }] : []),
    ...(caps.has('community:adjust') && status?.enabledModules?.includes('community') ? [{ id: 'inspect' as const, label: 'Esame di un riscatto' }] : []),
  ];
  const tab = tabs.some((t) => t.id === chosen) ? chosen : tabs[0]?.id;
  const list = restores.data?.restores ?? [];
  return (
    <>
      <PageHeader title="Recupero dopo ripristino" description="Dopo il ripristino di un backup StreamForge sospende ciò che potrebbe ripetere una consegna già avvenuta. Qui si esamina e si rilascia un elemento alla volta: rilasciare non avvia, non ripete e non invia nulla." />
      <div className="space-y-4">
        <Restores q={restores} />
        {tab && <Tabs<Tab> value={tab} onChange={setTab} tabs={tabs} />}
        {tab === 'restricted' ? <Restricted restores={list} may={canRelease(caps, 'run')} /> : tab === 'inspect' ? <InspectCard /> : tab && <Holds key={tab} kind={tab} restores={list} caps={caps} />}
      </div>
    </>
  );
}

function Restores({ q }: { q: { data?: { restores: RestoreSummary[] }; isPending: boolean; isError: boolean; isFetching: boolean; error: Error | null; refetch: () => unknown } }) {
  return (
    <Card title="Ripristini" description="Ogni ripristino completato su questa installazione.">
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento dei ripristini…</p>}
      {q.isError && <LoadError error={q.error} retry={() => void q.refetch()} busy={q.isFetching} />}
      {q.data && !q.data.restores.length && <Empty icon={<LifeBuoy />} title="Nessun ripristino">Non c’è nulla da recuperare.</Empty>}
      {!!q.data?.restores.length && (
        <>
          <ul className="text-sm">
            {q.data.restores.map((r) => (
              <li key={r.restoreId} className="flex flex-wrap items-center gap-2 border-t border-line py-2">
                <span>Completato il {at(r.finalizedAt)}</span>
                <span className="text-muted">backup del {at(r.backupCreatedAt)}</span>
                <Badge tone={r.active ? 'warn' : 'ok'}>{r.active} sospesi</Badge>
                <Badge>{r.released} rilasciati</Badge>
              </li>
            ))}
          </ul>
          <div className="mt-3">
            <Notice tone="info" title="Credenziali esterne">Dopo un ripristino le chiavi API e i webhook in entrata del backup sono revocati: vanno creati di nuovo da «Plugin e API», aggiornando i programmi esterni e i trigger «Webhook in entrata». Anche i dispositivi del Desktop Bridge vanno associati di nuovo.</Notice>
          </div>
        </>
      )}
    </Card>
  );
}

const restoreName = (list: readonly RestoreSummary[], id: string): string => {
  const r = list.find((x) => x.restoreId === id);
  return r ? `ripristino del ${at(r.finalizedAt)}` : 'ripristino non registrato';
};

/** I numeri, gli elenchi e gli stati di Community e Automation cambiano insieme. */
function useReload() {
  const qc = useQueryClient();
  return () => {
    void qc.resetQueries({ queryKey: ['recovery'] });
    void qc.invalidateQueries({ queryKey: ['channel-rewards'] });
    void qc.invalidateQueries({ queryKey: ['automation'] });
    void qc.invalidateQueries({ queryKey: ['deliveries'] });
  };
}

function Holds({ kind, restores, caps }: { kind: RestoreHoldKind; restores: readonly RestoreSummary[]; caps: ReadonlySet<string> }) {
  const [f, setF] = useState<{ state: HoldState; restoreId: string }>({ state: 'active', restoreId: '' });
  const [open, setOpen] = useState<string | null>(null);
  const q = useInfiniteQuery({
    queryKey: ['recovery', 'holds', kind, f],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.get<RestoreHoldsPage>(holdsUrl(kind, f, pageParam)),
    getNextPageParam: (p) => p.nextBefore ?? undefined,
    gcTime: 0,
  });
  const rows = q.data?.pages.flatMap((p) => p.holds) ?? [];
  return (
    <Card title={`${HOLD_KIND[kind].plural}: sospensioni dopo ripristino`} action={<Button className="shrink-0" onClick={() => void q.refetch()} disabled={q.isFetching} aria-label="Aggiorna le sospensioni"><RefreshCw className="h-4 w-4" /></Button>}>
      <div className="mb-3 flex flex-wrap gap-2">
        <Select aria-label="Stato" value={f.state} onChange={(e) => setF((x) => ({ ...x, state: e.target.value as HoldState }))} className="w-40">
          <option value="active">Attive</option>
          <option value="released">Rilasciate</option>
          <option value="all">Tutte</option>
        </Select>
        {restores.length > 1 && (
          <Select aria-label="Ripristino" value={f.restoreId} onChange={(e) => setF((x) => ({ ...x, restoreId: e.target.value }))} className="w-64 max-w-full">
            <option value="">Tutti i ripristini</option>
            {restores.map((r) => <option key={r.restoreId} value={r.restoreId}>{at(r.finalizedAt)}</option>)}
          </Select>
        )}
      </div>
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento…</p>}
      {q.isError && <LoadError error={q.error} retry={() => void (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())} busy={q.isFetching} />}
      {q.data && !rows.length && <Empty title={f.state === 'active' ? 'Nessuna sospensione attiva' : 'Nessuna sospensione'} />}
      <ul className="text-sm">{rows.map((h) => <HoldRow key={h.id} h={h} onOpen={() => setOpen(h.id)} />)}</ul>
      {q.hasNextPage && <div className="mt-3 text-center"><Button onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>Carica altre</Button></div>}
      {open && <HoldDialog key={open} kind={kind} id={open} restores={restores} caps={caps} onClose={() => setOpen(null)} />}
    </Card>
  );
}

export function HoldRow({ h, onOpen }: { h: RestoreHold; onOpen: () => void }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 border-t border-line py-2">
      <div className="min-w-0 flex-1 basis-64">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={h.releasedAt === null ? 'warn' : 'neutral'}>{h.releasedAt === null ? 'sospeso dopo ripristino' : 'rilasciato'}</Badge>
          <span className="text-xs text-muted">dal {at(h.heldAt)}{h.releasedAt !== null && <> · rilasciato il {at(h.releasedAt)}{h.releasedBy && <> da <bdi>{h.releasedBy}</bdi></>}</>}</span>
        </div>
        <p className="break-words">{h.explanation}</p>
      </div>
      <Button className="!px-2" onClick={onOpen}>Dettagli</Button>
    </li>
  );
}

function HoldDialog({ kind, id, restores, caps, onClose }: { kind: RestoreHoldKind; id: string; restores: readonly RestoreSummary[]; caps: ReadonlySet<string>; onClose: () => void }) {
  const toast = useToast();
  const reload = useReload();
  const q = useQuery({ queryKey: ['recovery', 'hold', kind, id], queryFn: () => api.get<RestoreHoldDetail>(holdUrl(kind, id)), gcTime: 0 });
  const [ask, setAsk] = useState(false);
  const d = q.data;
  const may = canRelease(caps, kind);
  return (
    <Modal title={`${HOLD_KIND[kind].one}: sospensione dopo ripristino`} onClose={onClose} managed>
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento…</p>}
      {q.isError && <LoadError error={q.error} retry={() => void q.refetch()} busy={q.isFetching} />}
      {d && <HoldDetail d={d} />}
      {d && d.hold.releasedAt === null && !may && <p className="text-sm text-muted">Il tuo ruolo può consultare questa sospensione ma non rilasciarla.</p>}
      {d && (
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose}>Chiudi</Button>
          {d.hold.releasedAt === null && may && <Button variant="primary" disabled={q.isFetching} onClick={() => setAsk(true)}>Rilascia…</Button>}
        </div>
      )}
      {ask && d && (
        <ConfirmDialog
          title={`Rilasciare questa sospensione?`}
          confirm="Rilascia"
          reason
          uncertainHint="Il rilascio potrebbe essere riuscito: chiudi e controlla lo stato."
          onClose={() => { setAsk(false); void q.refetch(); }}
          onConfirm={async (reason) => {
            const r = await api.post<RestoreReleaseResult>(holdUrl(kind, id, 'release'), { reason });
            toast('ok', r.otherActive.length ? `Rilasciata. Restano ${r.otherActive.length} sospensioni sullo stesso elemento` : 'Rilasciata: nulla è stato avviato');
            onClose();
            reload();
          }}
        >
          <p className="text-sm">{HOLD_KIND[kind].released}</p>
          {!!d.otherActive.length && <Notice tone="warn" title={`Restano altre ${d.otherActive.length} sospensioni`}>Lo stesso elemento è sospeso anche da: {d.otherActive.map((h) => restoreName(restores, h.restoreId)).join(', ')}. Ognuna si rilascia a parte.</Notice>}
        </ConfirmDialog>
      )}
    </Modal>
  );
}

export function HoldDetail({ d }: { d: RestoreHoldDetail }) {
  const facts = d.current && currentFacts(d.current);
  return (
    <div className="space-y-3 text-sm">
      <p>{d.hold.explanation}</p>
      <p className="text-muted">
        Sospeso il {at(d.hold.heldAt)}{d.restore && <>, dal ripristino di un backup del {at(d.restore.backupCreatedAt)}</>}.
        {d.hold.releasedAt !== null && <> Rilasciato il {at(d.hold.releasedAt)}.</>}
      </p>
      <h3 className="font-medium">Stato attuale</h3>
      {facts?.length ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          {facts.map((x) => <div key={x.label} className="contents"><dt className="text-muted">{x.label}</dt><dd className="break-words"><bdi>{x.value}</bdi></dd></div>)}
        </dl>
      ) : (
        <p className="text-muted">L’elemento non è più in questo database.</p>
      )}
      {!!d.otherActive.length && <p className="text-warn">Altre {d.otherActive.length} sospensioni attive sullo stesso elemento.</p>}
      {d.restriction && d.restriction.blockedBy !== null && d.hold.releasedAt !== null && <p className="text-warn">Non si può ancora rieseguire: {unreleasable(d.restriction) ?? 'restano altre restrizioni di ripristino, nella scheda «Restrizioni residue».'}</p>}
    </div>
  );
}

function Restricted({ restores, may }: { restores: readonly RestoreSummary[]; may: boolean }) {
  const toast = useToast();
  const reload = useReload();
  const [ask, setAsk] = useState<{ run: RestrictedRun; restoreId: string } | null>(null);
  const q = useInfiniteQuery({
    queryKey: ['recovery', 'restricted'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.get<RestrictedRunsPage>(`${RECOVERY_URL}/runs/restricted?limit=50${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: (p) => p.nextBefore ?? undefined,
    gcTime: 0,
  });
  const rows = q.data?.pages.flatMap((p) => p.runs) ?? [];
  return (
    <Card title="Restrizioni residue sulle esecuzioni" description="Esecuzioni che non si possono ripetere per un contrassegno di ripristino, senza una sospensione propria.">
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento…</p>}
      {q.isError && <LoadError error={q.error} retry={() => void (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())} busy={q.isFetching} />}
      {q.data && !rows.length && <Empty title="Nessuna restrizione residua" />}
      <ul className="text-sm">{rows.map((r) => <RestrictedRow key={r.runId} r={r} restores={restores} may={may} onRelease={(restoreId) => setAsk({ run: r, restoreId })} />)}</ul>
      {q.hasNextPage && <div className="mt-3 text-center"><Button onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>Carica altre</Button></div>}
      {ask && (
        <ConfirmDialog
          title="Rilasciare questa restrizione?"
          confirm="Rilascia"
          reason
          onClose={() => setAsk(null)}
          onConfirm={async (reason) => {
            await api.post<RestoreReleaseResult>(`${RECOVERY_URL}/runs/restricted/${encodeURIComponent(ask.run.runId)}/release`, { restoreId: ask.restoreId, reason });
            toast('ok', 'Restrizione rilasciata: nulla è stato avviato');
            setAsk(null);
            reload();
          }}
        >
          <p className="text-sm"><bdi>{ask.run.actionName}</bdi>, {restoreName(restores, ask.restoreId)}. {HOLD_KIND.run.released}</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}

export function RestrictedRow({ r, restores, may, onRelease }: { r: RestrictedRun; restores: readonly RestoreSummary[]; may: boolean; onRelease: (restoreId: string) => void }) {
  const why = unreleasable(r.restriction);
  return (
    <li className="space-y-1 border-t border-line py-2">
      <div className="flex flex-wrap items-center gap-2"><span className="font-medium break-words"><bdi>{r.actionName}</bdi></span>{r.finishedAt !== null && <span className="text-xs text-muted">finita il {new Date(r.finishedAt).toLocaleString()}</span>}{why && <Badge tone="bad">non rilasciabile</Badge>}</div>
      {r.error && <p className="text-xs break-words text-muted">{r.error}</p>}
      {why ? <p className="text-[13px] text-muted">{why}</p> : r.restriction.pendingRestoreIds.length ? (
        <div className="flex flex-wrap gap-2">{r.restriction.pendingRestoreIds.map((id) => <span key={id} className="flex items-center gap-2 text-[13px] text-muted">{restoreName(restores, id)}{may && <Button className="!h-7 !px-2 text-xs" onClick={() => onRelease(id)}>Rilascia…</Button>}</span>)}</div>
      ) : <p className="text-[13px] text-muted">Dipende da un’esecuzione precedente della stessa catena: rilascia prima quella.</p>}
    </li>
  );
}

/** Per i riscatti che il registro non ha: l'id si legge nella coda dei riscatti di Twitch o nell'evento ricevuto. */
function InspectCard() {
  const links = useQuery({ queryKey: ['channel-rewards', 'links'], queryFn: () => api.get<ChannelRewardListResponse>(`${LINKS_URL}?includeArchived=true`) });
  const [linkId, setLink] = useState('');
  const [text, setText] = useState('');
  const [open, setOpen] = useState<{ linkId: string; redemptionId: string; n: number } | null>(null);
  const id = text.trim();
  const valid = /^[0-9A-Za-z_-]{1,80}$/.test(id);
  const usable = links.data?.links.filter((s) => s.link.kind === 'inventory') ?? [];
  return (
    <Card title="Esame di un riscatto" description="Legge un riscatto da Twitch e lo confronta con il registro. Serve anche per un riscatto fatto dopo il backup, che qui non risulta.">
      {links.isError && <LoadError error={links.error} retry={() => void links.refetch()} busy={links.isFetching} />}
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); if (linkId && valid) setOpen((x) => ({ linkId, redemptionId: id, n: (x?.n ?? 0) + 1 })); }}>
        <div className="w-64 max-w-full">
          <ErrorField label="Collegamento">
            {(a) => <Select {...a} value={linkId} disabled={!links.data} onChange={(e) => { setLink(e.target.value); setOpen(null); }}><option value="">Scegli…</option>{usable.map((s) => <option key={s.link.id} value={s.link.id}>{s.link.rewardTitle}{s.link.archivedAt !== null ? ' (archiviato)' : ''}</option>)}</Select>}
          </ErrorField>
        </div>
        <div className="w-80 max-w-full">
          <ErrorField label="Id del riscatto su Twitch" error={id && !valid ? 'Solo lettere, numeri, trattini' : undefined}>
            {(a) => <Input {...a} value={text} maxLength={120} onChange={(e) => { setText(e.target.value); setOpen(null); }} />}
          </ErrorField>
        </div>
        <Button type="submit" variant="primary" disabled={!linkId || !valid}>Esamina</Button>
      </form>
      {links.data && !usable.length && <p className="mt-2 text-sm text-muted">Nessun collegamento a un oggetto dell’inventario.</p>}
      {open && <div className="mt-4"><RedemptionRecovery key={open.n} linkId={open.linkId} redemptionId={open.redemptionId} onRecovered={() => undefined} /></div>}
    </Card>
  );
}
