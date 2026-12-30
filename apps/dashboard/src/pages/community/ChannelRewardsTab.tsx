import { useMemo, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, Gift, Pencil, Plus, Power, RefreshCw, Wrench } from 'lucide-react';
import { INVENTORY_LIMITS, type ChannelRewardArchiveResponse, type ChannelRewardListResponse, type ChannelRewardRedemption, type ChannelRewardRedemptionsResponse, type ChannelRewardState } from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import type { ActionWithTriggers } from '../../lib/refs.ts';
import { TTL_UNITS, itemStatus, ttlText, type TtlUnit } from '../../lib/inventory.ts';
import {
  CONFLICT_STATUS,
  EMPTY_LINK,
  EMPTY_REDEMPTION_FILTERS,
  ISSUE_TEXT,
  LINKS_URL,
  SEVERITY,
  STATUS_LABEL,
  WRAPPER_TEXT,
  adminFailure,
  createRequest,
  draftFromLink,
  durationText,
  findingText,
  linkBadge,
  linkUrl,
  localOutcome,
  manageabilityText,
  needsCoexistence,
  patchRequest,
  redemptionsUrl,
  remoteOutcome,
  viewerName,
  type LinkDraft,
  type LinkField,
  type RedemptionFilters,
} from '../../lib/channel-rewards.ts';
import { Badge, Button, Card, Empty, Input, Modal, Notice, Select, useToast } from '../../components/ui.tsx';
import { Toggle } from '../../components/forms.tsx';
import { ConfirmDialog, ErrorField, LoadError, Time, useAction, useCatalog, type Can } from './common.tsx';
import { RedemptionRecovery, RemoteIntentActions } from './RedemptionRecovery.tsx';

interface TwitchReward { id: string; title: string; cost: number; manageable: boolean; userInput: boolean }

/** Fuori dalla chiave `community`: ogni lettura interroga Twitch, e gli avvisi del modulo sono frequenti durante una live. */
export const LINKS_KEY = ['channel-rewards', 'links'] as const;
export const useLinks = () => useQuery({ queryKey: LINKS_KEY, queryFn: () => api.get<ChannelRewardListResponse>(`${LINKS_URL}?includeArchived=true`) });
const useActions = () => useQuery({ queryKey: ['automation', 'actions'], queryFn: () => api.get<ActionWithTriggers[]>('/api/v1/automation/actions') });

export function ChannelRewardsTab({ can }: { can: Can }) {
  return (
    <div className="space-y-4">
      <Links can={can} />
      <Register can={can} />
    </div>
  );
}

// --- Collegamenti -------------------------------------------------------------------------------

type Dialog = { kind: 'edit' | 'activate' | 'deactivate' | 'repair' | 'archive'; id: string } | { kind: 'new' };

function Links({ can }: { can: Can }) {
  const q = useLinks();
  const qc = useQueryClient();
  const catalog = useCatalog();
  const actions = useActions();
  const [archived, setArchived] = useState(false);
  const [open, setOpen] = useState<Dialog | null>(null);
  const all = q.data?.links ?? [];
  const live = all.filter((s) => s.link.archivedAt === null);
  const shown = archived ? all : live;
  // La finestra segue l'elenco: se il collegamento cambia o sparisce mentre è aperta, mostra lo stato nuovo.
  const target = open && 'id' in open ? all.find((s) => s.link.id === open.id) : undefined;
  const close = () => setOpen(null);
  const reload = () => {
    void qc.invalidateQueries({ queryKey: ['channel-rewards'] });
    void qc.invalidateQueries({ queryKey: ['automation'] });
  };
  return (
    <Card
      title="Collegamenti"
      description="Legano una ricompensa dei punti canale di Twitch a un oggetto dell’inventario o a un’azione. Un collegamento nuovo è spento: funziona solo dopo l’attivazione."
      action={
        <span className="flex shrink-0 gap-2">
          <Button onClick={() => void q.refetch()} disabled={q.isFetching} aria-label="Aggiorna i collegamenti"><RefreshCw className="h-4 w-4" /></Button>
          {can.write && <Button variant="primary" onClick={() => setOpen({ kind: 'new' })} disabled={!q.data || live.length >= q.data.max}><Plus className="h-4 w-4" /> Nuovo</Button>}
        </span>
      }
    >
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento dei collegamenti…</p>}
      {q.isError && <div className="mb-3"><LoadError error={q.error} retry={() => void q.refetch()} busy={q.isFetching} /></div>}
      {q.data && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span className="tabular-nums">{live.length} di {q.data.max} collegamenti{q.isFetching ? ' · aggiornamento…' : ''}</span>
          {all.length > live.length && <Toggle checked={archived} onChange={setArchived} label={`Mostra gli archiviati (${all.length - live.length})`} />}
        </div>
      )}
      {q.data && !shown.length && <Empty icon={<Gift />} title="Nessun collegamento">{can.write ? 'Crea prima la ricompensa su Twitch o dalla pagina Effetti, poi collegala qui.' : 'Chi amministra la Community può crearne uno.'}</Empty>}
      <ul className="text-sm">
        {shown.map((s) => (
          <LinkRow
            key={s.link.id}
            state={s}
            can={can}
            what={targetText(s, catalog.data?.items.find((i) => i.id === s.link.itemId), actions.data?.find((a) => a.id === s.link.targetActionId)?.name)}
            open={(kind) => setOpen({ kind, id: s.link.id })}
          />
        ))}
      </ul>
      {open?.kind === 'new' && <LinkForm state={null} links={all} onClose={close} onDone={reload} />}
      {open?.kind === 'edit' && target && <LinkForm state={target} links={all} onClose={close} onDone={reload} />}
      {open?.kind === 'activate' && target && <ActivateDialog key={target.conflictsKey ?? 'libero'} state={target} onClose={close} onDone={reload} />}
      {open?.kind === 'deactivate' && target && <DeactivateDialog state={target} onClose={close} onDone={reload} />}
      {open?.kind === 'repair' && target && <RepairDialog key={target.wrapper} state={target} onClose={close} onDone={reload} />}
      {open?.kind === 'archive' && target && <ArchiveDialog state={target} onClose={close} onDone={reload} />}
    </Card>
  );
}

function targetText(s: ChannelRewardState, item: Parameters<typeof durationText>[1] & { name: string; icon: string } | undefined, action: string | undefined): string {
  const l = s.link;
  if (l.kind === 'action') return `avvia «${action ?? 'azione non trovata'}»`;
  return `consegna ${l.quantity} × ${item ? `${item.icon ? `${item.icon} ` : ''}${item.name}` : 'oggetto non trovato'} · ${durationText(l, item)}`;
}

export function LinkRow({ state: s, can, what, open }: { state: ChannelRewardState; can: Can; what: string; open: (k: 'edit' | 'activate' | 'deactivate' | 'repair' | 'archive') => void }) {
  const l = s.link;
  const badge = linkBadge(s);
  const gone = l.archivedAt !== null;
  const remote = [l.autoFulfill && 'completa dopo la consegna', l.autoCancel && 'annulla dopo un rifiuto'].filter(Boolean).join(', ');
  return (
    <li className="border-t border-line py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium break-words"><bdi>{l.rewardTitle}</bdi></span>
            <Badge tone={badge.tone}>{badge.label}</Badge>
            {!gone && s.reward === 'unknown' && <Badge>ricompensa non verificata</Badge>}
          </div>
          <p className="text-[13px] break-words text-muted"><bdi>{what}</bdi></p>
          {gone ? (
            <p className="text-xs text-muted">archiviato il <Time ms={l.archivedAt!} /></p>
          ) : (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
              <span>automazione generata: <Badge tone={WRAPPER_TEXT[s.wrapper].tone}>{WRAPPER_TEXT[s.wrapper].label}</Badge></span>
              <span>convivenza: <Badge tone={CONFLICT_STATUS[s.conflicts.status].tone}>{CONFLICT_STATUS[s.conflicts.status].label}</Badge></span>
              {l.kind === 'inventory' && <span>Twitch: {remote || 'nessun aggiornamento automatico'} · {manageabilityText(s)}</span>}
              {l.enabled && l.activeSince !== null && <span>attivo dal <Time ms={l.activeSince} /></span>}
            </p>
          )}
        </div>
        {can.write && !gone && (
          <span className="flex flex-wrap gap-1">
            {l.enabled ? (
              <Button className="!px-2" onClick={() => open('deactivate')} aria-label={`Disattiva ${l.rewardTitle}`}><Power className="h-3.5 w-3.5" /> Disattiva</Button>
            ) : (
              <Button className="!px-2" onClick={() => open('activate')} aria-label={`Attiva ${l.rewardTitle}`}><Power className="h-3.5 w-3.5" /> Attiva…</Button>
            )}
            {s.wrapper !== 'ok' && <Button className="!px-2" onClick={() => open('repair')} aria-label={`Ripara ${l.rewardTitle}`}><Wrench className="h-3.5 w-3.5" /> Ripara…</Button>}
            <Button className="!px-2" onClick={() => open('edit')} aria-label={`Modifica ${l.rewardTitle}`}><Pencil className="h-3.5 w-3.5" /> Modifica</Button>
            <Button className="!px-2" onClick={() => open('archive')} aria-label={`Archivia ${l.rewardTitle}`}><Archive className="h-3.5 w-3.5" /> Archivia</Button>
          </span>
        )}
      </div>
      {!!s.issues.length && <ul className="mt-1 list-disc pl-5 text-[13px] text-bad">{s.issues.map((i) => <li key={i}>{ISSUE_TEXT[i] ?? 'Problema non riconosciuto da questa versione della Dashboard.'}</li>)}</ul>}
      {!gone && !!s.conflicts.findings.length && <details className="mt-1 text-[13px]"><summary className="cursor-pointer text-muted">Altre automazioni sulla stessa ricompensa ({s.conflicts.findings.length})</summary><Findings state={s} /></details>}
    </li>
  );
}

const Findings = ({ state }: { state: ChannelRewardState }) => (
  <ul className="mt-1 space-y-1 text-[13px]">
    {state.conflicts.findings.map((f, i) => (
      <li key={`${f.code}:${f.actionId ?? i}`} className="flex flex-wrap items-baseline gap-1.5"><Badge tone={SEVERITY[f.severity].tone}>{SEVERITY[f.severity].label}</Badge><bdi className="min-w-0 break-words">{findingText(f)}</bdi></li>
    ))}
  </ul>
);

// --- Creazione e modifica ------------------------------------------------------------------------

export function LinkForm({ state, links, onClose, onDone }: { state: ChannelRewardState | null; links: readonly ChannelRewardState[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const catalog = useCatalog();
  const actions = useActions();
  const rewards = useQuery({ queryKey: ['twitch', 'rewards'], queryFn: () => api.get<TwitchReward[]>('/api/v1/integrations/twitch/rewards'), enabled: !state, retry: false });
  // La configurazione di partenza resta quella vista all'apertura: si inviano solo i campi cambiati da chi compila.
  const [link] = useState(state?.link ?? null);
  const [initial] = useState<LinkDraft>(() => (link ? draftFromLink(link) : EMPTY_LINK));
  const [d, setD] = useState(initial);
  const [errors, setErrors] = useState<Partial<Record<LinkField, string>>>({});
  const [ask, setAsk] = useState<string | null>(null);
  const [coexist, setCoexist] = useState(false);
  const { act, busy, failure, setFailure } = useAction();
  const set = (p: Partial<LinkDraft>) => {
    setD((x) => ({ ...x, ...p }));
    setErrors({});
    setFailure(null);
    // Una conferma vale per la configurazione che l'ha richiesta.
    setAsk(null);
    setCoexist(false);
  };
  const taken = useMemo(() => new Set(links.filter((s) => s.link.archivedAt === null).map((s) => s.link.rewardId)), [links]);
  const wrappers = useMemo(() => new Set(links.map((s) => s.link.actionId)), [links]);
  const items = (catalog.data?.items ?? []).filter((i) => itemStatus(i) === 'active' || i.id === d.itemId);
  const item = items.find((i) => i.id === d.itemId);
  const targets = (actions.data ?? []).filter((a) => a.id === d.targetActionId || (a.kind !== 'macro' && a.enabled && !wrappers.has(a.id)));
  const reward = rewards.data?.find((r) => r.id === d.rewardId);
  const manageable = state ? state.manageability === 'manageable' : reward?.manageable === true;
  const save = () =>
    act(async () => {
      const r = link ? patchRequest(d, link, coexist) : createRequest(d, coexist);
      if ('errors' in r) return setErrors(r.errors);
      if (r.request === null) return onClose();
      try {
        if (link) await api.patch<ChannelRewardState>(linkUrl(link.id), r.request);
        else await api.post<ChannelRewardState>(LINKS_URL, r.request);
      } catch (e) {
        const f = adminFailure(e);
        onDone();
        if (f.code === 'coexistence_confirmation_required') {
          setCoexist(false);
          return setAsk(f.message);
        }
        throw e;
      }
      toast('ok', link ? 'Collegamento aggiornato' : 'Collegamento creato: è spento finché non lo attivi');
      onDone();
      onClose();
    });
  return (
    <Modal title={link ? `Modifica «${link.rewardTitle}»` : 'Nuovo collegamento'} onClose={busy ? undefined : onClose} managed escape={d !== initial ? 'confirm' : 'close'}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
        {link ? (
          link.enabled && <Notice tone="warn" title="Il collegamento è attivo">Le modifiche valgono per i riscatti che arriveranno dopo il salvataggio.</Notice>
        ) : (
          <>
            {rewards.isError && <LoadError error={rewards.error} retry={() => void rewards.refetch()} busy={rewards.isFetching} />}
            <ErrorField label="Ricompensa di Twitch" error={errors.rewardId} hint={rewards.isPending ? 'Lettura delle ricompense da Twitch…' : rewards.data && !rewards.data.length ? 'Nessuna ricompensa nel canale collegato: creane una.' : 'Le ricompense già collegate non si possono scegliere.'}>
              {(a) => (
                <Select {...a} required value={d.rewardId} disabled={!rewards.data} onChange={(e) => set({ rewardId: e.target.value, autoFulfill: false, autoCancel: false })}>
                  <option value="">Scegli…</option>
                  {rewards.data?.map((r) => <option key={r.id} value={r.id} disabled={taken.has(r.id)}>{r.title} · {r.cost} punti{taken.has(r.id) ? ' (già collegata)' : r.manageable ? '' : ' (non gestibile)'}</option>)}
                </Select>
              )}
            </ErrorField>
            <ErrorField label="Che cosa fa">
              {(a) => (
                <Select {...a} value={d.kind} onChange={(e) => set({ kind: e.target.value === 'action' ? 'action' : 'inventory' })}>
                  <option value="inventory">Consegna un oggetto dell’inventario</option>
                  <option value="action">Avvia un’azione esistente</option>
                </Select>
              )}
            </ErrorField>
          </>
        )}
        {d.kind === 'action' ? (
          <>
            {actions.isError && <LoadError error={actions.error} retry={() => void actions.refetch()} busy={actions.isFetching} />}
            <ErrorField label="Azione" error={errors.targetActionId} hint="Un’azione normale e attiva: non una macro. StreamForge registra l’avvio, non la riuscita, e non aggiorna il riscatto su Twitch.">
              {(a) => (
                <Select {...a} required value={d.targetActionId} disabled={!actions.data} onChange={(e) => set({ targetActionId: e.target.value })}>
                  <option value="">Scegli…</option>
                  {targets.map((x) => <option key={x.id} value={x.id}>{x.name}{x.enabled ? '' : ' (disattivata)'}</option>)}
                </Select>
              )}
            </ErrorField>
          </>
        ) : (
          <>
            {catalog.isError && <LoadError error={catalog.error} retry={() => void catalog.refetch()} busy={catalog.isFetching} />}
            <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
              <ErrorField label="Oggetto" error={errors.itemId} hint={catalog.data && !items.length ? 'Nessun oggetto attivo: crealo nella scheda Inventario.' : undefined}>
                {(a) => (
                  <Select {...a} required value={d.itemId} disabled={!catalog.data} onChange={(e) => set({ itemId: e.target.value })}>
                    <option value="">Scegli…</option>
                    {items.map((i) => <option key={i.id} value={i.id}>{i.name}{itemStatus(i) === 'active' ? '' : ' (non disponibile)'}</option>)}
                  </Select>
                )}
              </ErrorField>
              <ErrorField label="Quantità" error={errors.quantity} hint={item?.maxPerUser ? `Massimo ${item.maxPerUser} per utente` : `Da 1 a ${INVENTORY_LIMITS.maxGrant}`}>
                {(a) => <Input {...a} inputMode="numeric" required value={d.quantity} onChange={(e) => set({ quantity: e.target.value })} />}
              </ErrorField>
            </div>
            <Toggle checked={d.customDuration} onChange={(v) => set({ customDuration: v })} label="Durata propria del collegamento" hint={d.customDuration ? 'Sostituisce quella del catalogo.' : `Vale la durata del catalogo${item ? `: ${ttlText(item.ttlSec)}` : ''}.`} />
            {d.customDuration && (
              <ErrorField label="Scade dopo" error={errors.ttl}>
                {(a) => (
                  <div className="flex gap-2">
                    <Input {...a} inputMode="numeric" value={d.ttl} onChange={(e) => set({ ttl: e.target.value })} className="w-28" />
                    <Select aria-label="Unità della durata" value={d.ttlUnit} onChange={(e) => set({ ttlUnit: e.target.value as TtlUnit })} className="w-32">{TTL_UNITS.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}</Select>
                  </div>
                )}
              </ErrorField>
            )}
            <fieldset className="space-y-3 rounded-lg border border-line p-3">
              <legend className="px-1 text-[13px] font-medium text-muted">Aggiornamenti automatici su Twitch</legend>
              <p className="text-[13px] text-muted">Spenti per scelta predefinita. StreamForge prova una volta sola: se la risposta non arriva, l’esito resta incerto e va verificato. La consegna dell’oggetto non dipende da questo.</p>
              {(manageable || d.autoFulfill || d.autoCancel) ? (
                <>
                  <Toggle checked={d.autoFulfill} onChange={(v) => set({ autoFulfill: v })} label="Completa il riscatto dopo la consegna" />
                  <Toggle checked={d.autoCancel} onChange={(v) => set({ autoCancel: v })} label="Annulla il riscatto dopo un rifiuto" hint="Chiede a Twitch di annullarlo: la restituzione dei punti canale dipende da Twitch." />
                </>
              ) : (
                <p className="text-[13px] text-warn">{!link && !d.rewardId ? 'Scegli prima la ricompensa.' : 'Twitch non conferma che questa ricompensa sia gestibile da StreamForge: succede con quelle create fuori da StreamForge. Il riscatto va completato o annullato su Twitch.'}</p>
              )}
            </fieldset>
          </>
        )}
        {ask && (
          <div role="alert" className="space-y-2">
            <Notice tone="warn" title="Altre automazioni agiscono su questa ricompensa">{ask}</Notice>
            <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-violet" checked={coexist} onChange={(e) => setCoexist(e.target.checked)} /> Salva comunque, accettando la convivenza</label>
          </div>
        )}
        {failure && <div role="alert"><Notice tone="bad" title={failure.message}>{failure.uncertain && 'Il salvataggio potrebbe essere riuscito: chiudi e controlla l’elenco prima di ripetere.'}</Notice></div>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted">{link ? '' : 'Salvare non attiva il collegamento.'}</span>
          <Button type="button" onClick={onClose} disabled={busy}>Annulla</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!!ask && !coexist}>Salva</Button>
        </div>
      </form>
    </Modal>
  );
}

// --- Attivazione, disattivazione, riparazione, archiviazione ----------------------------------------

interface DialogProps { state: ChannelRewardState; onClose: () => void; onDone: () => void }

/** Riletto lo stato anche dopo un rifiuto: se i conflitti sono cambiati la finestra si rimonta e la conferma va ridata. */
async function submit<T>(p: DialogProps, send: () => Promise<T>, done: (r: T) => void): Promise<void> {
  try {
    done(await send());
  } finally {
    p.onDone();
  }
  p.onClose();
}

export function ActivateDialog(p: DialogProps) {
  const toast = useToast();
  const { state: s } = p;
  const l = s.link;
  const ask = needsCoexistence(s);
  const already = s.conflicts.findings.some((f) => f.code === 'target_already_active');
  const blocked = l.enabled || already || s.wrapper !== 'ok' || s.issues.includes('restore_hold');
  return (
    <ConfirmDialog
      title={`Attivare «${l.rewardTitle}»?`}
      confirm="Attiva"
      blocked={blocked}
      checks={ask && !already ? [{ id: 'convivenza', label: 'Accetto la convivenza con le automazioni segnalate qui sopra, comprese quelle dubbie' }] : []}
      onClose={p.onClose}
      onConfirm={() => submit(p, () => api.post<ChannelRewardState>(linkUrl(l.id, 'activate'), s.conflictsKey ? { confirmConflicts: s.conflictsKey } : {}), () => toast('ok', 'Collegamento attivato'))}
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>Da ora ogni nuovo riscatto {l.kind === 'inventory' ? 'consegna l’oggetto allo spettatore' : 'avvia l’azione scelta'}.</li>
        <li>I riscatti precedenti non vengono elaborati.</li>
        {l.kind === 'inventory' && <li>Su Twitch: {l.autoFulfill || l.autoCancel ? 'gli aggiornamenti automatici scelti partono dopo l’esito locale.' : 'nessun aggiornamento automatico, i riscatti restano in sospeso.'}</li>}
      </ul>
      {!!s.issues.length && <Notice tone="bad" title="Da risolvere prima"><ul className="list-disc pl-4">{s.issues.map((i) => <li key={i}>{ISSUE_TEXT[i]}</li>)}</ul></Notice>}
      {!!s.conflicts.findings.length && <Findings state={s} />}
      <p className="text-xs text-muted">L’analisi riguarda solo le automazioni di StreamForge: bot e altri programmi collegati a Twitch non si vedono.</p>
    </ConfirmDialog>
  );
}

function DeactivateDialog(p: DialogProps) {
  const toast = useToast();
  const l = p.state.link;
  return (
    <ConfirmDialog title={`Disattivare «${l.rewardTitle}»?`} confirm="Disattiva" onClose={p.onClose} onConfirm={() => submit(p, () => api.post<ChannelRewardState>(linkUrl(l.id, 'deactivate')), () => toast('ok', 'Collegamento disattivato'))}>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>I nuovi riscatti non consegnano e non avviano più nulla. Su Twitch la ricompensa resta disponibile agli spettatori: se serve, mettila in pausa lì.</li>
        <li>I riscatti già registrati e non conclusi restano come sono.</li>
      </ul>
    </ConfirmDialog>
  );
}

export function RepairDialog(p: DialogProps) {
  const toast = useToast();
  const l = p.state.link;
  const modified = p.state.wrapper === 'modified';
  return (
    <ConfirmDialog
      title={`Riparare «${l.rewardTitle}»?`}
      confirm="Ripara e lascia spento"
      danger={modified}
      blocked={p.state.wrapper === 'ok'}
      checks={modified ? [{ id: 'sostituisci', label: 'Sostituisci le modifiche fatte a mano con la versione generata dal collegamento' }] : []}
      onClose={p.onClose}
      onConfirm={() => submit(p, () => api.post<ChannelRewardState>(linkUrl(l.id, 'repair'), modified ? { replaceModified: true } : {}), () => toast('ok', 'Collegamento riparato: è spento, attivalo quando vuoi'))}
    >
      <p className="text-sm">{modified ? 'L’automazione generata è stata modificata a mano. La versione attuale resta tra le versioni dell’automazione.' : p.state.wrapper === 'missing' ? 'L’automazione generata è stata eliminata: viene ricreata.' : 'L’automazione generata è integra: non c’è nulla da riparare.'}</p>
      <p className="text-sm">Dopo la riparazione <b>il collegamento è spento</b> e va attivato di nuovo.</p>
    </ConfirmDialog>
  );
}

function ArchiveDialog(p: DialogProps) {
  const toast = useToast();
  const l = p.state.link;
  return (
    <ConfirmDialog title={`Archiviare «${l.rewardTitle}»?`} confirm="Archivia definitivamente" danger checks={[{ id: 'ok', label: 'Ho capito che non si può annullare' }]} onClose={p.onClose} onConfirm={() => submit(p, () => api.del<ChannelRewardArchiveResponse>(linkUrl(l.id)), (r) => toast('ok', r.alreadyArchived ? 'Il collegamento era già archiviato' : 'Collegamento archiviato'))} uncertainHint="Puoi riprovare: se è già archiviato non succede altro.">
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>Il collegamento si spegne e la sua automazione generata viene tolta. La ricompensa su Twitch resta.</li>
        <li>Il registro dei riscatti e gli oggetti consegnati restano.</li>
        <li>La stessa ricompensa si potrà collegare di nuovo, con un collegamento nuovo.</li>
      </ul>
    </ConfirmDialog>
  );
}

// --- Registro ---------------------------------------------------------------------------------------

function Register({ can }: { can: Can }) {
  const qc = useQueryClient();
  const links = useLinks();
  const catalog = useCatalog();
  const [f, setF] = useState<RedemptionFilters>(EMPTY_REDEMPTION_FILTERS);
  const [inspect, setInspect] = useState<ChannelRewardRedemption | null>(null);
  const key = ['channel-rewards', 'redemptions', f];
  const q = useInfiniteQuery({
    queryKey: key,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.get<ChannelRewardRedemptionsResponse>(redemptionsUrl(f, pageParam)),
    getNextPageParam: (p) => p.nextBefore ?? undefined,
    gcTime: 0,
  });
  const rows = q.data?.pages.flatMap((p) => p.redemptions) ?? [];
  const reload = () => void qc.resetQueries({ queryKey: key });
  const title = (id: string) => links.data?.links.find((s) => s.link.id === id)?.link.rewardTitle ?? 'Ricompensa';
  return (
    <Card title="Registro dei riscatti" description="Che cosa ha fatto StreamForge e, a parte, l’ultimo stato conosciuto su Twitch. Una consegna riuscita non significa che il riscatto sia completato su Twitch." action={<Button className="shrink-0" onClick={reload} disabled={q.isFetching} aria-label="Aggiorna il registro"><RefreshCw className="h-4 w-4" /></Button>}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select aria-label="Collegamento" value={f.linkId} onChange={(e) => setF((x) => ({ ...x, linkId: e.target.value }))} className="w-56 max-w-full">
          <option value="">Tutti i collegamenti</option>
          {links.data?.links.map((s) => <option key={s.link.id} value={s.link.id}>{s.link.rewardTitle}{s.link.archivedAt !== null ? ' (archiviato)' : ''}</option>)}
        </Select>
        <Select aria-label="Esito" value={f.status} onChange={(e) => setF((x) => ({ ...x, status: e.target.value as RedemptionFilters['status'] }))} className="w-44">
          <option value="">Tutti gli esiti</option>
          {Object.entries(STATUS_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
        {(f.linkId || f.status) && <Button onClick={() => setF(EMPTY_REDEMPTION_FILTERS)}>Azzera filtri</Button>}
      </div>
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento dei riscatti…</p>}
      {q.isError && <LoadError error={q.error} retry={() => void (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())} busy={q.isFetching} />}
      {q.data && !rows.length && <Empty title={f.linkId || f.status ? 'Nessun riscatto corrisponde ai filtri' : 'Nessun riscatto registrato'}>{!f.linkId && !f.status && 'Compaiono qui i riscatti ricevuti mentre un collegamento è attivo.'}</Empty>}
      <ul className="text-sm">
        {rows.map((r) => <RedemptionRow key={`${r.broadcasterId}:${r.redemptionId}`} r={r} title={title(r.linkId)} item={catalog.data?.items.find((i) => i.id === r.applied.itemId)?.name} can={can} onInspect={() => setInspect(r)} onChanged={reload} />)}
      </ul>
      {q.hasNextPage && <div className="mt-3 text-center"><Button onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>Carica altri</Button></div>}
      {q.data && !q.hasNextPage && rows.length > 0 && <p className="mt-2 text-xs text-muted">{rows.length} riscatti · fine del registro · date nel fuso orario del browser</p>}
      {inspect && (
        <Modal title="Esame di un riscatto" onClose={() => setInspect(null)} managed>
          <RedemptionRecovery linkId={inspect.linkId} redemptionId={inspect.redemptionId} onRecovered={reload} />
        </Modal>
      )}
    </Card>
  );
}

export function RedemptionRow({ r, title, item, can, onInspect, onChanged }: { r: ChannelRewardRedemption; title: string; item: string | undefined; can: Can; onInspect: () => void; onChanged: () => void }) {
  const local = localOutcome(r);
  const remote = remoteOutcome(r);
  return (
    <li className="border-t border-line py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium break-all"><bdi>{viewerName(r.user)}</bdi></span>
        <span className="min-w-0 break-words text-muted"><bdi>{title}</bdi></span>
        <Badge tone={local.tone}>{local.label}</Badge>
        {remote && <Badge tone={remote.tone}>{remote.label}</Badge>}
        <span className="text-xs text-muted sm:ml-auto"><Time ms={r.redeemedAt} /></span>
      </div>
      <p className="text-xs break-words text-muted">
        {r.applied.kind === 'inventory' ? <>{r.applied.quantity} × <bdi>{item ?? 'oggetto non più nel catalogo'}</bdi> · {ttlText(r.applied.expiresInSec)}</> : 'avvio di un’azione'}
        {local.text && <> · {local.text}</>}
        {remote?.text && <> · {remote.text}</>}
        {r.remote?.observedAt != null && <> · Twitch letto il <Time ms={r.remote.observedAt} /></>}
      </p>
      {can.adjust && (r.applied.kind === 'inventory' || r.remote?.pending) && (
        <div className="mt-1 flex flex-wrap gap-1">
          {r.applied.kind === 'inventory' && r.status !== 'delivered' && <Button className="!h-7 !px-2 text-xs" onClick={onInspect}>Esamina su Twitch</Button>}
          {r.remote?.pending && !r.held && <RemoteIntentActions r={r} onChanged={onChanged} />}
        </div>
      )}
    </li>
  );
}
