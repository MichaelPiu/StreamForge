import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, History, LayoutTemplate, Play, Plus, Save, Trash2, Workflow, X } from 'lucide-react';
import { useLiveData } from '../lib/live-context.ts';
import type { ActionDef, ActionRunDto, MacroInput, QueueDef, SubActionDescriptor, SubActionNode, TriggerDef, TriggerDescriptor } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { newId, useCatalog, useRefs, type ActionWithTriggers } from '../lib/refs.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, PageHeader, Select, cx } from '../components/ui.tsx';
import { ParamForm, Tabs, Textarea, Toggle, useRun, type RefLists } from '../components/forms.tsx';
import { ModeBadge, RealEffectsDialog, RunReplay, useReplay } from './automation/RunReplay.tsx';

const blankAction = (): ActionWithTriggers => ({ id: '', name: 'Nuova azione', group: '', queueId: 'default', enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 2000, onError: 'stop', timeoutMs: 60_000, subActions: [], triggers: [] });

/** "nome", "nome=predefinito", "nome*" (obbligatorio), una riga per ingresso. */
function parseInputs(text: string): MacroInput[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const eq = l.indexOf('=');
      const head = (eq >= 0 ? l.slice(0, eq) : l).trim();
      const required = head.endsWith('*');
      const name = head.replace(/\*$/, '').trim();
      return { name, ...(required ? { required } : {}), ...(eq >= 0 ? { default: l.slice(eq + 1) } : {}) };
    })
    .filter((i) => /^[A-Za-z_]\w{0,40}$/.test(i.name));
}

const STATUS_TONE: Record<string, 'ok' | 'bad' | 'warn' | 'neutral' | 'violet'> = { done: 'ok', failed: 'bad', cancelled: 'neutral', interrupted: 'warn', running: 'violet', queued: 'neutral' };

function Picker<T extends { type: string; category: string; label: string }>({ items, onPick, onClose, title, available }: { items: T[]; onPick: (t: T) => void; onClose: () => void; title: string; available?: Set<string> }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const m = new Map<string, T[]>();
    for (const i of items.filter((x) => !q || `${x.label} ${x.category} ${x.type}`.toLowerCase().includes(q.toLowerCase()))) m.set(i.category, [...(m.get(i.category) ?? []), i]);
    return [...m];
  }, [items, q]);
  return (
    <Modal title={title} onClose={onClose}>
      <Input autoFocus placeholder="Cerca…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="max-h-[55vh] space-y-3 overflow-y-auto pr-1">
        {groups.map(([cat, list]) => (
          <div key={cat}>
            <div className="mb-1 text-[11px] font-semibold tracking-wider text-faint uppercase">{cat}</div>
            <div className="grid gap-1 sm:grid-cols-2">
              {list.map((i) => (
                <button key={i.type} onClick={() => onPick(i)} className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-left text-sm hover:border-violet/50 hover:bg-violet/5">
                  <span>{i.label}</span>
                  {available && !available.has(i.type) && <Badge tone="warn">non disponibile</Badge>}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function NodeEditor({ node, desc, refs, onChange, onRemove, onMove, onDuplicate, catalog, available, depth }: { node: SubActionNode; desc: SubActionDescriptor | undefined; refs: RefLists; onChange: (n: SubActionNode) => void; onRemove: () => void; onMove: (d: -1 | 1) => void; onDuplicate: () => void; catalog: SubActionDescriptor[]; available: Set<string>; depth: number }) {
  const [open, setOpen] = useState(depth === 0 && node.params && Object.keys(node.params).length === 0);
  const summary = desc?.params.slice(0, 2).map((p) => node.params[p.key]).filter((v) => v !== undefined && v !== '').map(String).join(' · ');
  return (
    <div className={cx('rounded-lg border bg-bg/40', node.enabled ? 'border-line' : 'border-bad/30 opacity-70')}>
      <div className="flex items-center gap-2 px-3 py-2">
        <button onClick={() => setOpen((o) => !o)} className="text-faint hover:text-ink" aria-label={open ? 'Comprimi' : 'Espandi'}>
          {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            {desc?.label ?? node.type}
            {desc?.requires && !available.has(node.type) && <Badge tone="warn">richiede {desc.requires}</Badge>}
            {!node.enabled && <Badge tone="bad">disattivata</Badge>}
          </div>
          {summary && !open && <div className="truncate text-xs text-faint">{summary}</div>}
        </div>
        <Toggle checked={node.enabled} onChange={(v) => onChange({ ...node, enabled: v })} label="" />
        <button className="p-1 text-faint hover:text-ink" onClick={() => onMove(-1)} aria-label="Su">
          <ArrowUp className="size-3.5" />
        </button>
        <button className="p-1 text-faint hover:text-ink" onClick={() => onMove(1)} aria-label="Giù">
          <ArrowDown className="size-3.5" />
        </button>
        <button className="p-1 text-faint hover:text-ink" onClick={onDuplicate} aria-label="Duplica">
          <Copy className="size-3.5" />
        </button>
        <button className="p-1 text-faint hover:text-bad" onClick={onRemove} aria-label="Elimina">
          <Trash2 className="size-3.5" />
        </button>
      </div>
      {open && (
        <div className="space-y-3 border-t border-line/70 px-3 py-3">
          {desc && <ParamForm params={desc.params} value={node.params} onChange={(params) => onChange({ ...node, params })} refs={refs} />}
          {desc?.container && (
            <NodeList label={desc.container === 'if' ? 'Allora' : 'Esegui'} nodes={node.children ?? []} onChange={(children) => onChange({ ...node, children })} catalog={catalog} available={available} refs={refs} depth={depth + 1} />
          )}
          {desc?.container === 'if' && <NodeList label="Altrimenti" nodes={node.elseChildren ?? []} onChange={(elseChildren) => onChange({ ...node, elseChildren })} catalog={catalog} available={available} refs={refs} depth={depth + 1} />}
          <Field label="Peso (azioni/gruppi casuali)">
            <Input type="number" min={0} className="w-28" value={node.weight ?? 1} onChange={(e) => onChange({ ...node, weight: Number(e.target.value) })} />
          </Field>
        </div>
      )}
    </div>
  );
}

function NodeList({ nodes, onChange, catalog, available, refs, depth, label }: { nodes: SubActionNode[]; onChange: (n: SubActionNode[]) => void; catalog: SubActionDescriptor[]; available: Set<string>; refs: RefLists; depth: number; label?: string }) {
  const [picking, setPicking] = useState(false);
  const byType = useMemo(() => new Map(catalog.map((c) => [c.type, c])), [catalog]);
  const clone = (n: SubActionNode): SubActionNode => ({ ...n, id: newId(), children: n.children?.map(clone), elseChildren: n.elseChildren?.map(clone) });
  return (
    <div className={cx(depth > 0 && 'border-l-2 border-violet/25 pl-3')}>
      {label && <div className="mb-1.5 text-[11px] font-semibold tracking-wider text-faint uppercase">{label}</div>}
      <div className="space-y-2">
        {nodes.map((n, i) => (
          <NodeEditor
            key={n.id}
            node={n}
            desc={byType.get(n.type)}
            refs={refs}
            catalog={catalog}
            available={available}
            depth={depth}
            onChange={(x) => onChange(nodes.map((y, j) => (j === i ? x : y)))}
            onRemove={() => onChange(nodes.filter((_, j) => j !== i))}
            onDuplicate={() => onChange([...nodes.slice(0, i + 1), clone(n), ...nodes.slice(i + 1)])}
            onMove={(d) => {
              const j = i + d;
              if (j < 0 || j >= nodes.length) return;
              const copy = [...nodes];
              [copy[i], copy[j]] = [copy[j]!, copy[i]!];
              onChange(copy);
            }}
          />
        ))}
      </div>
      <Button variant="ghost" className="mt-2" onClick={() => setPicking(true)}>
        <Plus className="size-4" /> Aggiungi sub-action
      </Button>
      {picking && (
        <Picker
          title="Aggiungi sub-action"
          items={catalog}
          available={available}
          onClose={() => setPicking(false)}
          onPick={(d) => {
            const params: Record<string, unknown> = {};
            for (const p of d.params) if (p.default !== undefined) params[p.key] = p.default;
            onChange([...nodes, { id: newId(), type: d.type, enabled: true, params, ...(d.container ? { children: [] } : {}), ...(d.container === 'if' ? { elseChildren: [] } : {}) }]);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}

function TriggerEditor({ triggers, onChange, catalog, refs }: { triggers: TriggerDef[]; onChange: (t: TriggerDef[]) => void; catalog: TriggerDescriptor[]; refs: RefLists }) {
  const [picking, setPicking] = useState(false);
  const byType = new Map(catalog.map((c) => [c.type, c]));
  return (
    <div className="space-y-2">
      {triggers.length === 0 && <p className="text-[13px] text-muted">Nessun trigger: l’azione parte solo a mano, da un’altra azione o dalle API.</p>}
      {triggers.map((t, i) => {
        const d = byType.get(t.type);
        return (
          <div key={t.id} className="rounded-lg border border-line bg-bg/40 p-3">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-sm font-medium">{d?.label ?? t.type}</span>
              <Badge tone="cyan">{d?.category ?? 'trigger'}</Badge>
              {d && d.source !== 'core' && <Badge>{d.source}</Badge>}
              <span className="flex-1" />
              <Toggle checked={t.enabled} onChange={(v) => onChange(triggers.map((x, j) => (j === i ? { ...x, enabled: v } : x)))} label="" />
              <button className="p-1 text-faint hover:text-bad" onClick={() => onChange(triggers.filter((_, j) => j !== i))} aria-label="Rimuovi trigger">
                <X className="size-4" />
              </button>
            </div>
            {d && <ParamForm params={d.params} value={t.criteria} onChange={(criteria) => onChange(triggers.map((x, j) => (j === i ? { ...x, criteria } : x)))} refs={refs} />}
          </div>
        );
      })}
      <Button variant="ghost" onClick={() => setPicking(true)}>
        <Plus className="size-4" /> Aggiungi trigger
      </Button>
      {picking && (
        <Picker
          title="Aggiungi trigger"
          items={catalog}
          onClose={() => setPicking(false)}
          onPick={(d) => {
            const criteria: Record<string, unknown> = {};
            for (const p of d.params) if (p.default !== undefined) criteria[p.key] = p.default;
            onChange([...triggers, { id: newId(), actionId: '', type: d.type, enabled: true, criteria }]);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}

function RunsList({ actionId }: { actionId?: string }) {
  const runs = useQuery({ queryKey: ['automation', 'runs', actionId ?? 'all'], queryFn: () => api.get<ActionRunDto[]>(`/api/v1/automation/runs?limit=100${actionId ? `&actionId=${actionId}` : ''}`), refetchInterval: 3000 });
  const [open, setOpen] = useState<ActionRunDto | null>(null);
  if (!runs.data?.length) return <Empty icon={<History className="size-6" />} title="Nessuna esecuzione" />;
  const live = open && runs.data.find((r) => r.id === open.id);
  return (
    <>
      <div className="divide-y divide-line/60 text-sm">
        {runs.data.map((r) => (
          <button key={r.id} onClick={() => void api.get<ActionRunDto>(`/api/v1/automation/runs/${r.id}`).then(setOpen)} className="flex w-full items-center gap-3 px-1 py-2 text-left hover:bg-white/[0.02]">
            <Badge tone={STATUS_TONE[r.status] ?? 'neutral'}>{r.status}</Badge>
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="max-w-full truncate">{r.actionName}</span>
              <ModeBadge run={r} compact />
            </span>
            <span className="hidden text-xs text-faint sm:inline">{r.source}</span>
            <span className="text-xs text-faint tabular-nums">{r.finishedAt && r.startedAt ? `${r.finishedAt - r.startedAt} ms` : ''}</span>
            <span className="text-xs text-faint tabular-nums">{new Date(r.queuedAt).toLocaleTimeString()}</span>
          </button>
        ))}
      </div>
      {open && <RunDetail run={live ? { ...open, status: live.status, mode: live.mode } : open} onClose={() => setOpen(null)} />}
    </>
  );
}

/** Dettaglio di un'esecuzione. Stato e modalità seguono la cronologia; log e argomenti sono quelli letti all'apertura. */
function RunDetail({ run: r, onClose }: { run: ActionRunDto; onClose: () => void }) {
  const { run } = useRun();
  const { confirming } = useReplay(r.id);
  return (
    <>
      <Modal title={`Esecuzione · ${r.actionName}`} onClose={onClose} managed escape={confirming ? 'off' : 'close'}>
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge tone={STATUS_TONE[r.status] ?? 'neutral'}>{r.status}</Badge>
          <ModeBadge run={r} />
          <Badge>tentativo {r.attempt}</Badge>
          <Badge>{r.steps} passi</Badge>
          <Badge>coda {r.queueId}</Badge>
        </div>
        {r.error && <div className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-sm text-bad">{r.error}</div>}
        <Field label="Log">
          <pre className="max-h-40 overflow-auto rounded-lg border border-line bg-bg p-2 font-mono text-[12px] whitespace-pre-wrap text-muted">{(r.log ?? []).join('\n') || '—'}</pre>
        </Field>
        <Field label="Argomenti (argument stack)">
          <pre className="max-h-56 overflow-auto rounded-lg border border-line bg-bg p-2 font-mono text-[12px] text-muted">{JSON.stringify(r.args ?? {}, null, 2)}</pre>
        </Field>
        <RunReplay run={r}>
          {(r.status === 'queued' || r.status === 'running') && (
            <Button variant="danger" onClick={() => void run('cancel', () => api.post(`/api/v1/automation/runs/${r.id}/cancel`), 'Annullata')}>
              Annulla
            </Button>
          )}
        </RunReplay>
      </Modal>
      <RealEffectsDialog run={r} />
    </>
  );
}

function QueuesPanel() {
  const qc = useQueryClient();
  const queues = useQuery({ queryKey: ['automation', 'queues'], queryFn: () => api.get<(QueueDef & { pending: number })[]>('/api/v1/automation/queues'), refetchInterval: 3000 });
  const { run } = useRun();
  const [name, setName] = useState('');
  const save = (q: QueueDef) => run('q', async () => {
    await api.put(`/api/v1/automation/queues/${q.id}`, { name: q.name, blocking: q.blocking, paused: q.paused });
    await qc.invalidateQueries({ queryKey: ['automation', 'queues'] });
  });
  return (
    <Card title="Code delle azioni" description="Bloccante = una azione alla volta (consigliato per gli alert). In pausa = le azioni restano in attesa, tranne quelle “sempre eseguita”.">
      <div className="space-y-2">
        {queues.data?.map((q) => (
          <div key={q.id} className="flex flex-wrap items-center gap-4 rounded-lg border border-line px-3 py-2">
            <div className="min-w-32 flex-1 text-sm font-medium">
              {q.name} <span className="text-xs text-faint">({q.id})</span>
            </div>
            <Badge tone={q.pending ? 'warn' : 'neutral'}>{q.pending} in attesa</Badge>
            <Toggle checked={q.blocking} onChange={(v) => void save({ ...q, blocking: v })} label="Bloccante" />
            <Toggle checked={q.paused} onChange={(v) => void save({ ...q, paused: v })} label="In pausa" />
            <Button variant="ghost" onClick={() => void run('c', () => api.post(`/api/v1/automation/queues/${q.id}/clear`), 'Coda svuotata')}>
              Svuota
            </Button>
            {q.id !== 'default' && (
              <Button variant="ghost" className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/automation/queues/${q.id}`); await qc.invalidateQueries({ queryKey: ['automation'] }); })}>
                <Trash2 className="size-4" />
              </Button>
            )}
          </div>
        ))}
      </div>
      <div className="mt-3 flex gap-2">
        <Input placeholder="Nome nuova coda (es. Alert)" value={name} onChange={(e) => setName(e.target.value)} className="max-w-xs" />
        <Button disabled={!name.trim()} onClick={() => void save({ id: name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'coda', name: name.trim(), blocking: true, paused: false }).then(() => setName(''))}>
          <Plus className="size-4" /> Crea coda
        </Button>
      </div>
    </Card>
  );
}

type TemplateList = { builtin: { id: string; name: string; category: string; description: string; requires: string[]; actions: number }[]; user: { id: string; name: string; category: string; description: string; author: string | null }[] };

/** Template originali e dell'utente: applicarne uno crea copie nuove (mai sovrascritture). */
function TemplatesModal({ onClose, onApplied }: { onClose: () => void; onApplied: (actionId: string) => void }) {
  const qc = useQueryClient();
  const { run, busy } = useRun();
  const list = useQuery({ queryKey: ['automation', 'templates'], queryFn: () => api.get<TemplateList>('/api/v1/automation/templates') });
  const apply = (id: string) =>
    void run(id, async () => {
      const r = await api.post<{ actionIds: string[] }>(`/api/v1/automation/templates/${id}/apply`);
      await qc.invalidateQueries({ queryKey: ['automation'] });
      onClose();
      // Si apre l'ultima azione creata: nei template con una macro è l'azione che la usa.
      if (r.actionIds.length) onApplied(r.actionIds[r.actionIds.length - 1]!);
    }, 'Template applicato');
  const rows = [...(list.data?.builtin ?? []).map((t) => ({ ...t, user: false })), ...(list.data?.user ?? []).map((t) => ({ ...t, requires: [] as string[], actions: 0, user: true }))];
  return (
    <Modal title="Nuova automazione da template" onClose={onClose}>
      <div className="max-h-[60vh] space-y-2 overflow-y-auto pr-1">
        {rows.map((t) => (
          <div key={t.id} className="rounded-lg border border-line px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="flex-1 text-sm font-medium">{t.name}</span>
              <Badge tone={t.user ? 'cyan' : 'violet'}>{t.category}</Badge>
              <Button loading={busy === t.id} onClick={() => apply(t.id)}>
                Usa
              </Button>
              {t.user && (
                <button className="text-faint hover:text-bad" aria-label={`Elimina il template ${t.name}`} onClick={() => void run(`d${t.id}`, async () => { await api.del(`/api/v1/automation/templates/${t.id}`); await list.refetch(); }, 'Template eliminato')}>
                  <Trash2 className="size-4" />
                </button>
              )}
            </div>
            <p className="mt-1 text-[12px] text-muted">{t.description}</p>
            {t.requires.length > 0 && <p className="mt-0.5 text-[11px] text-faint">Richiede: {t.requires.join(', ')}</p>}
          </div>
        ))}
      </div>
    </Modal>
  );
}

/** Azioni eliminate negli ultimi 30 giorni: si ripristina l'ultima versione salvata. */
function DeletedPanel({ onRestored }: { onRestored: (id: string) => void }) {
  const qc = useQueryClient();
  const { run, busy } = useRun();
  const list = useQuery({ queryKey: ['automation', 'deleted'], queryFn: () => api.get<{ actionId: string; n: number; name: string; createdAt: number }[]>('/api/v1/automation/deleted') });
  return (
    <Card title="Azioni eliminate" description="Restano ripristinabili per 30 giorni dall’eliminazione, con i loro trigger.">
      {!list.data?.length ? (
        <p className="text-[13px] text-muted">Nessuna azione eliminata di recente.</p>
      ) : (
        <div className="space-y-1.5">
          {list.data.map((d) => (
            <div key={d.actionId} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2 text-sm">
              <span className="flex-1">{d.name}</span>
              <span className="text-xs text-faint">{new Date(d.createdAt).toLocaleString()}</span>
              <Button
                loading={busy === d.actionId}
                onClick={() =>
                  void run(d.actionId, async () => {
                    await api.post(`/api/v1/automation/actions/${d.actionId}/versions/${d.n}/restore`);
                    await qc.invalidateQueries({ queryKey: ['automation'] });
                    onRestored(d.actionId);
                  }, 'Azione ripristinata')
                }
              >
                Ripristina
              </Button>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function AutomationsPage() {
  const qc = useQueryClient();
  const catalog = useCatalog();
  const refs = useRefs();
  const actions = useQuery({ queryKey: ['automation', 'actions'], queryFn: () => api.get<ActionWithTriggers[]>('/api/v1/automation/actions') });
  const queues = useQuery({ queryKey: ['automation', 'queues'], queryFn: () => api.get<QueueDef[]>('/api/v1/automation/queues') });
  const [tab, setTab] = useState<'actions' | 'history' | 'queues' | 'deleted'>('actions');
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState<ActionWithTriggers | null>(null);
  const [filter, setFilter] = useState('');
  const [templates, setTemplates] = useState(false);
  const { navigate } = useLiveData();
  const { run, busy } = useRun();

  useEffect(() => {
    if (!sel) return;
    const a = actions.data?.find((x) => x.id === sel);
    if (a) setDraft(structuredClone(a));
  }, [sel, actions.data]);

  const available = useMemo(() => new Set(catalog.data?.available ?? []), [catalog.data]);
  const groups = useMemo(() => {
    const m = new Map<string, ActionWithTriggers[]>();
    for (const a of (actions.data ?? []).filter((x) => !filter || x.name.toLowerCase().includes(filter.toLowerCase()))) m.set(a.group || 'Senza gruppo', [...(m.get(a.group || 'Senza gruppo') ?? []), a]);
    return [...m].sort(([a], [b]) => a.localeCompare(b));
  }, [actions.data, filter]);

  const save = async () => {
    if (!draft) return;
    const body: Partial<ActionDef> & { triggers: TriggerDef[] } = { ...draft };
    const saved = await run('save', () => (draft.id ? api.put<ActionWithTriggers>(`/api/v1/automation/actions/${draft.id}`, body) : api.post<ActionWithTriggers>('/api/v1/automation/actions', body)), 'Azione salvata');
    if (saved) {
      await qc.invalidateQueries({ queryKey: ['automation'] });
      setSel(saved.id);
    }
  };

  return (
    <>
      <PageHeader
        title="Automazioni"
        description="Azioni, trigger e sub-action: dall’evento all’esecuzione, con code, variabili, condizioni, cicli e nuovi tentativi."
        action={
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setTemplates(true)}>
              <LayoutTemplate className="size-4" /> Da template
            </Button>
            <Button onClick={() => navigate('/automations/flow/new')}>
              <Workflow className="size-4" /> Nuova nell’editor visuale
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setSel(null);
                setDraft(blankAction());
                setTab('actions');
              }}
            >
              <Plus className="size-4" /> Nuova azione
            </Button>
          </div>
        }
      />
      {templates && <TemplatesModal onClose={() => setTemplates(false)} onApplied={(id) => navigate(`/automations/flow/${id}`)} />}
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'actions', label: 'Azioni' }, { id: 'history', label: 'Cronologia' }, { id: 'queues', label: 'Code' }, { id: 'deleted', label: 'Eliminate' }]} />
      {tab === 'deleted' && <DeletedPanel onRestored={(id) => { setTab('actions'); setSel(id); }} />}
      {tab === 'history' && (
        <Card title="Cronologia delle esecuzioni" description="Ultimi 7 giorni. Clic su una riga per argomenti e log.">
          <RunsList />
        </Card>
      )}
      {tab === 'queues' && <QueuesPanel />}
      {tab === 'actions' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
          <Card className="self-start">
            <Input placeholder="Filtra azioni…" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <div className="mt-3 max-h-[65vh] space-y-3 overflow-y-auto">
              {groups.length === 0 && <p className="text-[13px] text-muted">Nessuna azione. Creane una o importa un bundle da Import/Export.</p>}
              {groups.map(([g, list]) => (
                <div key={g}>
                  <div className="mb-1 text-[11px] font-semibold tracking-wider text-faint uppercase">{g}</div>
                  {list.map((a) => (
                    <button key={a.id} onClick={() => setSel(a.id)} className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm', sel === a.id ? 'bg-violet/15 text-ink' : 'text-muted hover:bg-white/[0.03] hover:text-ink')}>
                      <span className={cx('size-1.5 rounded-full', a.enabled ? 'bg-ok' : 'bg-faint')} />
                      <span className="min-w-0 flex-1 truncate">{a.name}</span>
                      <span className="text-[11px] text-faint">{a.triggers.length}</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </Card>
          {draft && catalog.data ? (
            <div className="space-y-5">
              <Card
                title={draft.id ? draft.name : 'Nuova azione'}
                action={
                  <div className="flex flex-wrap justify-end gap-2">
                    {draft.id && (
                      <>
                        <Button onClick={() => navigate(`/automations/flow/${draft.id}`)} title="Apri nell’editor visuale a nodi">
                          <Workflow className="size-4" /> Editor visuale
                        </Button>
                        <Button
                          variant="ghost"
                          title="Duplica (i trigger della copia nascono disattivati)"
                          onClick={() =>
                            void run('dup', async () => {
                              const c = await api.post<ActionWithTriggers>(`/api/v1/automation/actions/${draft.id}/duplicate`);
                              await qc.invalidateQueries({ queryKey: ['automation'] });
                              setSel(c.id);
                            }, 'Copia creata, con i trigger disattivati')
                          }
                        >
                          <Copy className="size-4" />
                        </Button>
                        <Button className="whitespace-nowrap" title="Accoda l’azione salvata: gli effetti sono reali. Per una simulazione usa l’editor visuale" onClick={() => void run('run', () => api.post(`/api/v1/automation/actions/${draft.id}/run`, {}), 'Azione accodata con effetti reali')}>
                          <Play className="size-4" /> Prova con effetti reali
                        </Button>
                      </>
                    )}
                    <Button variant="primary" loading={busy === 'save'} onClick={() => void save()}>
                      <Save className="size-4" /> Salva
                    </Button>
                  </div>
                }
              >
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label="Nome">
                    <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                  </Field>
                  <Field label="Gruppo">
                    <Input value={draft.group} onChange={(e) => setDraft({ ...draft, group: e.target.value })} />
                  </Field>
                  <Field label="Coda">
                    <Select value={draft.queueId} onChange={(e) => setDraft({ ...draft, queueId: e.target.value })}>
                      {queues.data?.map((q) => (
                        <option key={q.id} value={q.id}>
                          {q.name}
                          {q.blocking ? ' (bloccante)' : ''}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="Tentativi in caso di errore">
                    <Input type="number" min={1} max={10} value={draft.maxAttempts} onChange={(e) => setDraft({ ...draft, maxAttempts: Number(e.target.value) })} />
                  </Field>
                  <Field label="Attesa tra i tentativi (ms)">
                    <Input type="number" min={100} value={draft.retryDelayMs} onChange={(e) => setDraft({ ...draft, retryDelayMs: Number(e.target.value) })} />
                  </Field>
                  <Field label="Timeout (ms)">
                    <Input type="number" min={1000} value={draft.timeoutMs} onChange={(e) => setDraft({ ...draft, timeoutMs: Number(e.target.value) })} />
                  </Field>
                  <Field label="Priorità nella coda (0–100)" hint="Più alta = parte prima; a parità, ordine di arrivo">
                    <Input type="number" min={0} max={100} value={draft.priority ?? 50} onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })} />
                  </Field>
                  {draft.kind !== 'macro' && (
                    <>
                      <Field label="Cooldown globale (s)" hint="Solo per gli avvii da trigger; il test manuale passa sempre">
                        <Input type="number" min={0} max={86400} value={draft.cooldownSec ?? 0} onChange={(e) => setDraft({ ...draft, cooldownSec: Number(e.target.value) })} />
                      </Field>
                      <Field label="Cooldown per utente (s)">
                        <Input type="number" min={0} max={86400} value={draft.userCooldownSec ?? 0} onChange={(e) => setDraft({ ...draft, userCooldownSec: Number(e.target.value) })} />
                      </Field>
                    </>
                  )}
                </div>
                {draft.kind === 'macro' && (
                  <div className="mt-4 grid gap-4 sm:grid-cols-2">
                    <Field label="Ingressi" hint="Uno per riga: nome, nome=predefinito, oppure nome* se obbligatorio. La macro vede solo questi argomenti.">
                      <Textarea
                        rows={3}
                        className="font-mono text-[12.5px]"
                        defaultValue={(draft.inputs ?? []).map((i) => `${i.name}${i.required ? '*' : ''}${i.default !== undefined ? `=${i.default}` : ''}`).join('\n')}
                        onBlur={(e) => setDraft({ ...draft, inputs: parseInputs(e.target.value) })}
                      />
                    </Field>
                    <Field label="Uscite" hint="Argomenti restituiti al chiamante, separati da virgola.">
                      <Input defaultValue={(draft.outputs ?? []).join(', ')} onBlur={(e) => setDraft({ ...draft, outputs: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
                    </Field>
                  </div>
                )}
                <div className="mt-4 flex flex-wrap gap-5">
                  <Toggle checked={draft.enabled} onChange={(v) => setDraft({ ...draft, enabled: v })} label="Abilitata" />
                  <Toggle checked={draft.random} onChange={(v) => setDraft({ ...draft, random: v })} label="Casuale" hint="Una sola sub-action, scelta col peso" />
                  <Toggle checked={draft.concurrent} onChange={(v) => setDraft({ ...draft, concurrent: v })} label="In parallelo" />
                  <Toggle checked={draft.alwaysRun} onChange={(v) => setDraft({ ...draft, alwaysRun: v })} label="Sempre eseguita" hint="Anche con la coda in pausa" />
                  <Toggle checked={draft.onError === 'continue'} onChange={(v) => setDraft({ ...draft, onError: v ? 'continue' : 'stop' })} label="Continua dopo un errore" />
                  <Toggle checked={draft.kind === 'macro'} onChange={(v) => setDraft(v ? { ...draft, kind: 'macro', inputs: draft.inputs ?? [], outputs: draft.outputs ?? [], triggers: [] } : { ...draft, kind: 'action' })} label="Macro" hint="Riutilizzabile con “Chiama macro”, senza trigger" />
                </div>
              </Card>
              {draft.kind !== 'macro' && (
                <Card title="Trigger" description="Quando parte l’azione. Più trigger = basta che uno corrisponda.">
                  <TriggerEditor triggers={draft.triggers} onChange={(triggers) => setDraft({ ...draft, triggers })} catalog={catalog.data.triggers} refs={refs} />
                </Card>
              )}
              <Card title="Sub-action" description="Eseguite in ordine. Variabili: %user%, %message%, %amount%, %rawInput%, %input0%… · globali ~nome~ · funzioni $math(…)$, $random(1,6)$, $pick(a|b)$.">
                <NodeList nodes={draft.subActions} onChange={(subActions) => setDraft({ ...draft, subActions })} catalog={catalog.data.subActions} available={available} refs={refs} depth={0} />
              </Card>
              {draft.id && (
                <Card title="Ultime esecuzioni" action={<Button variant="danger" onClick={() => void run('del', async () => { if (!window.confirm(`Eliminare "${draft.name}"?`)) return; await api.del(`/api/v1/automation/actions/${draft.id}`); setDraft(null); setSel(null); await qc.invalidateQueries({ queryKey: ['automation'] }); }, 'Azione eliminata')}><Trash2 className="size-4" /> Elimina azione</Button>}>
                  <RunsList actionId={draft.id} />
                </Card>
              )}
            </div>
          ) : (
            <Empty icon={<Workflow className="size-6" />} title="Seleziona o crea un’azione">
              Un’azione è un elenco di sub-action eseguite quando scatta uno dei suoi trigger: un follow, un comando di chat, un riscatto, un timer, un webhook…
            </Empty>
          )}
        </div>
      )}
    </>
  );
}
