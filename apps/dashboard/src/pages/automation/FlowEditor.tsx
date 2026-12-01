import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Background, Controls, MarkerType, MiniMap, ReactFlow, ReactFlowProvider, useReactFlow, type Connection, type Dimensions, type Edge, type NodeChangeset, type EdgeChangeset } from '@xyflow/react';
import { ArrowLeft, Bug, CircleDot, Copy, History, LayoutGrid, Play, Plus, Redo2, Save, Square, StepForward, Trash2, Undo2, Zap } from 'lucide-react';
import {
  canConnect,
  connect,
  diffActions,
  duplicateNodes,
  insertNode,
  isEmptyDiff,
  removeNodes,
  toGraph,
  toTree,
  validateGraph,
  type ActionDef,
  type ActionDiff,
  type ActionGraph,
  type ActionRunDto,
  type DebugSessionDto,
  type GraphIssue,
  type GraphNode,
  type GraphPort,
  type SubActionDescriptor,
  type SubGraphNode,
  type TraceEntry,
  type TriggerDef,
  type TriggerDescriptor,
} from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import { useLiveData } from '../../lib/live-context.ts';
import { newId, useCatalog, useRefs, type ActionWithTriggers } from '../../lib/refs.ts';
import { Badge, Button, Field, Input, Modal, Notice, Select, cx, useToast } from '../../components/ui.tsx';
import { ParamForm, Textarea, Toggle, useRun, type RefLists } from '../../components/forms.tsx';
import { NODE_TYPES, type AnyFlowNode } from './FlowNodes.tsx';

/**
 * Editor visuale dell'Automation Center (caricato solo quando si apre: `@xyflow/react` vive in
 * questo chunk). Il grafo è una vista dell'albero delle sub-action: si converte con le funzioni
 * di `@streamforge/shared`, provate sul server con test di round-trip. Salvare manda al server
 * lo stesso formato dell'editor a elenco, quindi un solo motore esegue entrambi.
 */

type Catalog = { triggers: TriggerDescriptor[]; subActions: SubActionDescriptor[]; available: string[] };
type DraftDef = { graph: ActionGraph; baseUpdatedAt: string | null };

const BLANK: ActionDef = { id: '', name: 'Nuova azione', group: '', queueId: 'default', enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 2000, onError: 'stop', timeoutMs: 60_000, priority: 50, subActions: [] };
const HISTORY = 100;
const AUTOSAVE_MS = 1500;
const PORT_STYLE: Record<string, { stroke: string; label?: string }> = {
  next: { stroke: '#63677f' },
  body: { stroke: '#22d3ee', label: 'corpo' },
  then: { stroke: '#22d3ee', label: 'allora' },
  else: { stroke: '#fbbf24', label: 'altrimenti' },
  trigger: { stroke: '#22d3ee' },
};

function summaryOf(d: SubActionDescriptor | undefined, params: Record<string, unknown>): string {
  return (d?.params ?? [])
    .slice(0, 2)
    .map((p) => params[p.key])
    .filter((v) => v !== undefined && v !== '')
    .map(String)
    .join(' · ');
}

/** Ultimo nodo della sequenza principale (per accodare un nodo senza selezione). */
function lastOfMain(g: ActionGraph): string {
  let cur = 'start';
  for (;;) {
    const e = g.edges.find((x) => x.source === cur && x.port === 'next');
    if (!e) return cur;
    cur = e.target;
  }
}

export function FlowEditor({ id }: { id: string }) {
  return (
    <ReactFlowProvider>
      <Editor id={id} />
    </ReactFlowProvider>
  );
}

function Editor({ id }: { id: string }) {
  const catalog = useCatalog();
  const refs = useRefs();
  const isNew = id === 'new';
  // L'editor si ricostruisce solo quando lo chiede lui (ripristino di una versione): un nuovo
  // caricamento dei dati (focus della finestra, invalidazioni) non deve cancellare le modifiche.
  const [reload, setReload] = useState(0);
  const action = useQuery({ queryKey: ['automation', 'action', id, reload], enabled: !isNew, staleTime: Infinity, refetchOnWindowFocus: false, queryFn: () => api.get<ActionWithTriggers>(`/api/v1/automation/actions/${id}`) });
  if (catalog.data && (isNew || action.data)) return <Loaded key={`${id}:${reload}`} initial={isNew ? { ...BLANK, triggers: [] } : action.data!} catalog={catalog.data} refs={refs} onReload={() => setReload((r) => r + 1)} />;
  if (action.error) return <Notice tone="bad" title="Azione non trovata">{(action.error as Error).message}</Notice>;
  return <div className="py-16 text-center text-sm text-faint">Caricamento dell’editor…</div>;
}

function Loaded({ initial, catalog, refs, onReload }: { initial: ActionWithTriggers; catalog: Catalog; refs: RefLists; onReload: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { navigate } = useLiveData();
  const { run, busy } = useRun();
  const rf = useReactFlow();
  const descriptors = useMemo(() => new Map(catalog.subActions.map((d) => [d.type, d])), [catalog]);
  const triggerDescs = useMemo(() => new Map(catalog.triggers.map((d) => [d.type, d])), [catalog]);
  const available = useMemo(() => new Set(catalog.available), [catalog]);
  const actionId = initial.id || null;
  const [draftKey] = useState(() => actionId ?? `new-${newId().slice(1, 13)}`);

  // --- Stato del grafo, cronologia per annulla/ripeti -------------------------
  const [graph, setGraph] = useState<ActionGraph>(() => toGraph(initial, initial.triggers));
  const past = useRef<ActionGraph[]>([]);
  const future = useRef<ActionGraph[]>([]);
  const [dirty, setDirty] = useState(false);
  const commit = useCallback((next: ActionGraph | ((g: ActionGraph) => ActionGraph)) => {
    setGraph((g) => {
      const n = typeof next === 'function' ? next(g) : next;
      if (n === g) return g;
      past.current = [...past.current.slice(-HISTORY + 1), g];
      future.current = [];
      return n;
    });
    setDirty(true);
  }, []);
  const undo = useCallback(() => {
    const prev = past.current.pop();
    if (!prev) return;
    setGraph((g) => {
      future.current.push(g);
      return prev;
    });
    setDirty(true);
  }, []);
  const redo = useCallback(() => {
    const next = future.current.pop();
    if (!next) return;
    setGraph((g) => {
      past.current.push(g);
      return next;
    });
    setDirty(true);
  }, []);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectedEdges, setSelectedEdges] = useState<Set<string>>(new Set());
  const [measured, setMeasured] = useState<Map<string, Dimensions>>(new Map());
  const [breakpoints, setBreakpoints] = useState<Set<string>>(new Set());
  const [trace, setTrace] = useState<TraceEntry[] | null>(null);
  const [debug, setDebug] = useState<DebugSessionDto | null>(null);
  const [panel, setPanel] = useState<'inspector' | 'versions' | 'debug'>('inspector');
  const [testOpen, setTestOpen] = useState<'test' | 'debug' | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const issues = useMemo(() => validateGraph(graph, descriptors), [graph, descriptors]);
  const issueByNode = useMemo(() => new Map(issues.filter((i) => i.nodeId).map((i) => [i.nodeId!, i.message])), [issues]);

  // --- Bozza: salvataggio automatico senza toccare l'azione attiva ------------
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const [offerDraft, setOfferDraft] = useState<{ def: DraftDef; updatedAt: number } | null>(null);
  useEffect(() => {
    if (!actionId) return;
    api
      .get<{ def: DraftDef; updatedAt: number } | null>(`/api/v1/automation/drafts/${draftKey}`)
      .then((d) => {
        const base = initial.updatedAt ? Date.parse(initial.updatedAt) : 0;
        if (d?.def?.graph?.nodes && d.updatedAt > base) setOfferDraft(d);
      })
      .catch(() => {});
  }, [actionId, draftKey, initial.updatedAt]);
  useEffect(() => {
    if (!dirty) return;
    const t = setTimeout(() => {
      api
        .put<{ updatedAt: number }>(`/api/v1/automation/drafts/${draftKey}`, { def: { graph, baseUpdatedAt: initial.updatedAt ?? null } satisfies DraftDef })
        .then((r) => setDraftSavedAt(r.updatedAt))
        .catch(() => {});
    }, AUTOSAVE_MS);
    return () => clearTimeout(t);
  }, [graph, dirty, draftKey, initial.updatedAt]);

  // --- Nodi e archi per React Flow -------------------------------------------
  const subIdToNode = useMemo(() => new Map(graph.nodes.filter((n): n is SubGraphNode => n.kind === 'sub').map((n) => [n.subId, n.id])), [graph]);
  const traceByNode = useMemo(() => {
    const m = new Map<string, TraceEntry>();
    for (const t of debug?.trace ?? trace ?? []) if (t.depth === 0) m.set(subIdToNode.get(t.nodeId) ?? t.nodeId, t);
    return m;
  }, [trace, debug, subIdToNode]);
  const pausedNode = debug?.pausedAt && debug.pausedAt.depth === 0 ? subIdToNode.get(debug.pausedAt.nodeId) : undefined;

  const start = graph.nodes.find((n) => n.kind === 'start') as Extract<GraphNode, { kind: 'start' }>;
  const rfNodes = useMemo<AnyFlowNode[]>(
    () =>
      graph.nodes.map((n): AnyFlowNode => {
        const base = { id: n.id, position: n.position, selected: selected.has(n.id), measured: measured.get(n.id) };
        if (n.kind === 'start') {
          const a = n.action;
          return { ...base, type: 'start', deletable: false, data: { name: a.name, info: `${a.kind === 'macro' ? 'Macro · ' : ''}coda ${a.queueId} · priorità ${a.priority ?? 50}${a.cooldownSec ? ` · cooldown ${a.cooldownSec}s` : ''}`, issue: issueByNode.get(n.id) ?? null } };
        }
        if (n.kind === 'trigger') {
          const d = triggerDescs.get(n.trigger.type);
          return { ...base, type: 'trigger', data: { label: d?.label ?? n.trigger.type, summary: summaryOf(d as unknown as SubActionDescriptor, n.trigger.criteria), enabled: n.trigger.enabled, issue: issueByNode.get(n.id) ?? null } };
        }
        const d = descriptors.get(n.type);
        const c = d?.container;
        const t = traceByNode.get(n.id);
        return {
          ...base,
          type: 'sub',
          data: {
            label: d?.label ?? n.type,
            summary: summaryOf(d, n.params),
            category: d?.category ?? '',
            ports: c === 'if' ? ['then', 'else'] : c === 'children' ? ['body'] : [...(n.hasChildren ? (['body'] as const) : []), ...(n.hasElse ? (['else'] as const) : [])],
            enabled: n.enabled,
            unavailable: d?.requires && !available.has(n.type) ? `richiede ${d.requires}` : !d ? 'tipo non più disponibile' : null,
            breakpoint: breakpoints.has(n.subId),
            trace: t ? { outcome: t.outcome, ms: t.ms, error: t.error, n: t.n } : null,
            paused: pausedNode === n.id,
            issue: issueByNode.get(n.id) ?? null,
          },
        };
      }),
    [graph, selected, measured, descriptors, triggerDescs, available, breakpoints, traceByNode, pausedNode, issueByNode],
  );
  const rfEdges = useMemo<Edge[]>(
    () =>
      graph.edges.map((e) => {
        const st = PORT_STYLE[e.port] ?? PORT_STYLE.next!;
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.port,
          targetHandle: e.port === 'trigger' ? 'trigger' : 'in',
          type: 'smoothstep',
          selected: selectedEdges.has(e.id),
          label: st.label,
          labelStyle: { fill: '#9195ad', fontSize: 10 },
          labelBgStyle: { fill: '#11121c' },
          style: { stroke: selectedEdges.has(e.id) ? '#a594ff' : st.stroke, strokeWidth: 1.6 },
          markerEnd: { type: MarkerType.ArrowClosed, color: st.stroke },
          animated: debug?.status === 'running' && traceByNode.has(e.target),
        };
      }),
    [graph, selectedEdges, debug?.status, traceByNode],
  );

  const onNodesChange = useCallback(
    (changes: NodeChangeset<AnyFlowNode>) => {
      const dims = changes.getByType('dimensions').filter((c) => c.dimensions);
      if (dims.length) setMeasured((m) => new Map([...m, ...dims.map((c) => [c.id, c.dimensions!] as const)]));
      const pos = changes.getByType('position').filter((c) => c.position);
      if (pos.length) {
        const map = new Map(pos.map((c) => [c.id, c.position!]));
        // Durante il trascinamento si aggiorna senza cronologia; alla fine si registra un passo.
        const ended = pos.some((c) => c.dragging === false);
        const apply = (g: ActionGraph) => ({ ...g, nodes: g.nodes.map((n) => (map.has(n.id) ? { ...n, position: map.get(n.id)! } : n)) as GraphNode[] });
        if (ended) commit(apply);
        else setGraph(apply);
      }
      const sel = changes.getByType('select');
      if (sel.length)
        setSelected((prev) => {
          const s = new Set(prev);
          for (const c of sel) {
            if (c.selected) s.add(c.id);
            else s.delete(c.id);
          }
          return s;
        });
    },
    [commit],
  );
  const onEdgesChange = useCallback((changes: EdgeChangeset<Edge>) => {
    const sel = changes.getByType('select');
    if (sel.length)
      setSelectedEdges((prev) => {
        const s = new Set(prev);
        for (const c of sel) {
            if (c.selected) s.add(c.id);
            else s.delete(c.id);
          }
        return s;
      });
  }, []);

  const onConnect = useCallback(
    (c: Connection) => {
      const port = (c.sourceHandle ?? 'next') as GraphPort;
      const why = canConnect(graph, c.source, port, c.target, descriptors);
      if (why) toast('bad', why);
      else commit(connect(graph, c.source, port, c.target));
    },
    [graph, descriptors, commit, toast],
  );
  const isValidConnection = useCallback((c: Edge | Connection) => !canConnect(graph, c.source, (c.sourceHandle ?? 'next') as GraphPort, c.target, descriptors), [graph, descriptors]);

  const deleteSelection = useCallback(
    (nodeIds: string[], edgeIds: string[]) => {
      commit((g) => {
        let n = removeNodes(g, nodeIds);
        if (edgeIds.length) n = { ...n, edges: n.edges.filter((e) => !edgeIds.includes(e.id)) };
        return n;
      });
      setSelected(new Set());
      setSelectedEdges(new Set());
    },
    [commit],
  );
  const onBeforeDelete = useCallback(
    async ({ nodes, edges }: { nodes: AnyFlowNode[]; edges: Edge[] }) => {
      deleteSelection(
        nodes.map((n) => n.id),
        edges.map((e) => e.id),
      );
      return false; // la rimozione (con la ricucitura della sequenza) la fa il grafo
    },
    [deleteSelection],
  );

  // --- Aggiunta di nodi: clic sulla palette o trascinamento sul canvas -------
  const addSub = useCallback(
    (type: string, at?: { x: number; y: number }) => {
      const d = descriptors.get(type);
      const id = newId();
      const params = Object.fromEntries((d?.params ?? []).filter((p) => p.default !== undefined).map((p) => [p.key, p.default]));
      if (at) {
        const c = d?.container;
        commit((g) => ({ ...g, nodes: [...g.nodes, { id, subId: id, kind: 'sub', type, enabled: true, params, position: at, hasChildren: !!c, hasElse: c === 'if' }] }));
      } else {
        const anchor = [...selected].find((s) => graph.nodes.some((n) => n.id === s && n.kind !== 'trigger')) ?? lastOfMain(graph);
        const a = graph.nodes.find((n) => n.id === anchor)!;
        commit((g) => insertNode(g, { id, type, enabled: true, params, position: { x: a.position.x, y: a.position.y + 110 } }, anchor, 'next'));
      }
      setSelected(new Set([id]));
      setPanel('inspector');
    },
    [descriptors, commit, selected, graph],
  );
  const addTrigger = () => {
    const tid = newId();
    const nid = `trigger:${tid}`;
    const n = graph.nodes.filter((x) => x.kind === 'trigger').length;
    commit((g) => ({
      nodes: [...g.nodes, { id: nid, kind: 'trigger', position: { x: start.position.x - 300, y: start.position.y + n * 70 }, trigger: { id: tid, type: 'event.follow', enabled: true, criteria: {} } }],
      edges: [...g.edges, { id: `${nid}:trigger>start`, source: nid, port: 'trigger', target: 'start' }],
    }));
    setSelected(new Set([nid]));
    setPanel('inspector');
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('application/sf-subaction');
    if (type) addSub(type, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };
  const duplicate = () => {
    const ids = [...selected].filter((s) => graph.nodes.some((n) => n.id === s && n.kind === 'sub'));
    if (!ids.length) return;
    const { graph: g, map } = duplicateNodes(graph, ids, newId, { x: 60, y: 60 });
    commit(g);
    setSelected(new Set(map.values()));
    toast('ok', 'Copia creata: collegala dove serve');
  };
  const relayout = () => {
    const r = toTree(graph, { keepLayout: false, catalog: descriptors });
    if (!r.ok) return toast('bad', 'Riordina: prima risolvi i problemi segnalati');
    commit(toGraph({ ...r.action, layout: undefined }, r.triggers));
    setTimeout(() => void rf.fitView({ padding: 0.2 }), 50);
  };

  // Scorciatoie: annulla/ripeti, duplica.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        duplicate();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });

  // --- Salvataggio ----------------------------------------------------------
  const save = async () => {
    const r = toTree(graph, { catalog: descriptors });
    if (!r.ok) {
      toast('bad', `Da sistemare prima di salvare: ${r.issues[0]!.message}`);
      return;
    }
    const body = { ...r.action, triggers: r.triggers, draftKey };
    const saved = await run('save', () => (actionId ? api.put<ActionWithTriggers>(`/api/v1/automation/actions/${actionId}`, body) : api.post<ActionWithTriggers>('/api/v1/automation/actions', body)), 'Azione salvata (nuova versione)');
    if (!saved) return;
    setDirty(false);
    setDraftSavedAt(null);
    await qc.invalidateQueries({ queryKey: ['automation'] });
    if (!actionId) navigate(`/automations/flow/${saved.id}`);
  };

  // --- Prova e debug -------------------------------------------------------
  // La prova è una sessione del debugger senza punti di interruzione: fuori dalle code della live,
  // e simulata se non si chiedono esplicitamente gli effetti reali.
  const startTest = async (args: Record<string, string>, simulate: boolean) => {
    if (!actionId) return;
    setTestOpen(null);
    setDebug(null);
    const r = await run('test', () => api.post<DebugSessionDto>(`/api/v1/automation/actions/${actionId}/debug`, { breakpoints: [], step: false, simulate, args }), simulate ? 'Prova simulata avviata' : 'Prova con effetti reali avviata');
    if (!r) return;
    // La traccia della prova si disegna sui nodi a esecuzione finita.
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      await new Promise((res) => setTimeout(res, 700));
      const run = await api.get<ActionRunDto>(`/api/v1/automation/runs/${r.runId}`).catch(() => null);
      if (run && !['queued', 'running'].includes(run.status)) {
        setTrace(run.trace ?? []);
        const sim = (run.trace ?? []).filter((t) => t.outcome === 'simulated').length;
        toast(run.status === 'done' ? 'ok' : 'bad', run.status === 'done' ? `Prova completata in ${run.steps} passi${sim ? ` (${sim} simulati)` : ''}` : `Prova: ${run.error ?? run.status}`);
        return;
      }
    }
  };
  const startDebug = async (args: Record<string, string>, simulate: boolean) => {
    if (!actionId) return;
    setTestOpen(null);
    setTrace(null);
    // Senza punti di interruzione si procede passo-passo dal primo nodo.
    const s = await run('debug', () => api.post<DebugSessionDto>(`/api/v1/automation/actions/${actionId}/debug`, { breakpoints: [...breakpoints], step: breakpoints.size === 0, simulate, args }));
    if (s) {
      setDebug(s);
      setPanel('debug');
    }
  };
  const debugCmd = async (command: 'continue' | 'step' | 'stop') => {
    if (!debug) return;
    const s = await run(`dbg-${command}`, () => api.post<DebugSessionDto>(`/api/v1/automation/debug/${debug.runId}`, { command, breakpoints: [...breakpoints] }));
    if (s) setDebug(s);
  };
  // Stato del debug: messaggi live dalla dashboard, con un controllo periodico di riserva.
  const debugRun = debug?.runId;
  const debugActive = debug && (debug.status === 'running' || debug.status === 'paused');
  useEffect(() => {
    if (!debugRun) return;
    const on = (e: Event) => {
      const s = (e as CustomEvent<DebugSessionDto>).detail;
      if (s.runId === debugRun) setDebug(s);
    };
    window.addEventListener('sf:automation-debug', on);
    const t = debugActive ? setInterval(() => void api.get<DebugSessionDto>(`/api/v1/automation/debug/${debugRun}`).then(setDebug).catch(() => {}), 1500) : undefined;
    return () => {
      window.removeEventListener('sf:automation-debug', on);
      if (t) clearInterval(t);
    };
  }, [debugRun, debugActive]);

  const selNode = selected.size === 1 ? graph.nodes.find((n) => n.id === [...selected][0]) : undefined;
  const updateNode = (nid: string, fn: (n: GraphNode) => GraphNode) => commit((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === nid ? fn(n) : n)) }));

  return (
    <div className="-mx-2 flex h-[calc(100vh-4rem)] flex-col gap-3">
      <header className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" onClick={() => navigate('/automations')} aria-label="Torna alle automazioni">
          <ArrowLeft className="size-4" />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-semibold">{start.action.name || 'Azione'}</div>
          <div className="text-[11px] text-faint">
            Editor visuale · {issues.length ? <span className="text-bad">{issues.length} da sistemare</span> : <span className="text-ok">valida</span>}
            {dirty && (draftSavedAt ? ` · bozza salvata alle ${new Date(draftSavedAt).toLocaleTimeString()}` : ' · modifiche non salvate')}
          </div>
        </div>
        <Button variant="ghost" onClick={undo} disabled={!past.current.length} title="Annulla (Ctrl+Z)" aria-label="Annulla">
          <Undo2 className="size-4" />
        </Button>
        <Button variant="ghost" onClick={redo} disabled={!future.current.length} title="Ripeti (Ctrl+Shift+Z)" aria-label="Ripeti">
          <Redo2 className="size-4" />
        </Button>
        <Button variant="ghost" onClick={duplicate} disabled={!selected.size} title="Duplica (Ctrl+D)">
          <Copy className="size-4" />
        </Button>
        <Button variant="ghost" onClick={() => deleteSelection([...selected], [...selectedEdges])} disabled={!selected.size && !selectedEdges.size} title="Elimina (Canc)">
          <Trash2 className="size-4" />
        </Button>
        <Button variant="ghost" onClick={relayout} title="Riordina automaticamente">
          <LayoutGrid className="size-4" />
        </Button>
        <Button onClick={addTrigger}>
          <Zap className="size-4" /> Trigger
        </Button>
        {actionId && (
          <>
            <Button onClick={() => setTestOpen('test')} disabled={dirty} title={dirty ? 'Salva prima di provare: la prova esegue l’azione salvata' : undefined}>
              <Play className="size-4" /> Prova
            </Button>
            <Button onClick={() => setTestOpen('debug')} disabled={dirty || !!debugActive} title={dirty ? 'Salva prima del debug' : breakpoints.size ? 'Fino al primo punto di interruzione' : 'Passo-passo dal primo nodo'}>
              <Bug className="size-4" /> Debug
            </Button>
            <Button variant="ghost" onClick={() => setPanel(panel === 'versions' ? 'inspector' : 'versions')} title="Versioni">
              <History className="size-4" />
            </Button>
          </>
        )}
        <Button variant="primary" loading={busy === 'save'} disabled={issues.length > 0} onClick={() => void save()}>
          <Save className="size-4" /> Salva
        </Button>
      </header>

      {offerDraft && (
        <Notice
          tone="info"
          title="C’è una bozza più recente di questa azione"
          action={
            <div className="flex gap-2">
              <Button
                onClick={() => {
                  commit(offerDraft.def.graph);
                  setOfferDraft(null);
                }}
              >
                Riprendi la bozza
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  void api.del(`/api/v1/automation/drafts/${draftKey}`);
                  setOfferDraft(null);
                }}
              >
                Scarta
              </Button>
            </div>
          }
        >
          Salvata automaticamente il {new Date(offerDraft.updatedAt).toLocaleString()}. L’azione attiva non è stata modificata.
        </Notice>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-[210px_1fr_320px] gap-3">
        <Palette catalog={catalog} available={available} onAdd={(t) => addSub(t)} />
        <div className="relative min-h-0 overflow-hidden rounded-xl border border-line bg-bg" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
          <ReactFlow<AnyFlowNode, Edge>
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onBeforeDelete={onBeforeDelete}
            deleteKeyCode={['Backspace', 'Delete']}
            forceColorMode="dark"
            fitView
            minZoom={0.2}
            maxZoom={1.6}
          >
            <Background gap={20} color="#232536" />
            <Controls showInteractive={false} />
            <MiniMap position="top-right" style={{ width: 150, height: 100 }} pannable zoomable maskColor="rgb(10 11 18 / 0.7)" nodeColor={(n) => (n.type === 'start' ? '#7c5cff' : n.type === 'trigger' ? '#22d3ee' : '#2f3247')} />
          </ReactFlow>
        </div>
        <aside className="min-h-0 overflow-y-auto rounded-xl border border-line bg-surface p-3">
          {panel === 'versions' && actionId ? (
            <VersionsPanel actionId={actionId} current={graph} descriptors={descriptors} onRestored={async () => {
              setDirty(false);
              onReload();
            }} />
          ) : panel === 'debug' && debug ? (
            <DebugPanel s={debug} onCmd={(c) => void debugCmd(c)} onClose={() => { setPanel('inspector'); if (!debugActive) setDebug(null); }} busy={busy} />
          ) : (
            <Inspector
              node={selNode}
              catalog={catalog}
              descriptors={descriptors}
              refs={refs}
              breakpoints={breakpoints}
              onBreakpoint={(sid, on) => setBreakpoints((b) => { const n = new Set(b); if (on) n.add(sid); else n.delete(sid); return n; })}
              onChange={(fn) => selNode && updateNode(selNode.id, fn)}
              onDelete={() => selNode && deleteSelection([selNode.id], [])}
              issues={issues}
              onSaveTemplate={actionId ? () => setTemplateOpen(true) : undefined}
            />
          )}
        </aside>
      </div>
      {testOpen && <TestModal mode={testOpen} breakpoints={breakpoints.size} onClose={() => setTestOpen(null)} onRun={(a, sim) => void (testOpen === 'debug' ? startDebug(a, sim) : startTest(a, sim))} />}
      {templateOpen && actionId && <SaveTemplateModal actionId={actionId} name={start.action.name} onClose={() => setTemplateOpen(false)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------

function Palette({ catalog, available, onAdd }: { catalog: Catalog; available: Set<string>; onAdd: (type: string) => void }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const m = new Map<string, SubActionDescriptor[]>();
    for (const d of catalog.subActions) if (!q || `${d.label} ${d.category} ${d.type}`.toLowerCase().includes(q.toLowerCase())) m.set(d.category, [...(m.get(d.category) ?? []), d]);
    return [...m];
  }, [catalog, q]);
  return (
    <aside className="flex min-h-0 flex-col rounded-xl border border-line bg-surface p-2">
      <Input placeholder="Cerca un nodo…" value={q} onChange={(e) => setQ(e.target.value)} className="mb-2" />
      <p className="mb-2 px-1 text-[10.5px] text-faint">Clic: aggiunge dopo il nodo selezionato. Trascina: lo posa libero sul canvas.</p>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
        {groups.map(([cat, list]) => (
          <div key={cat}>
            <div className="px-1 pb-0.5 text-[10px] font-semibold tracking-wider text-faint uppercase">{cat}</div>
            {list.map((d) => (
              <button
                key={d.type}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData('application/sf-subaction', d.type);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onClick={() => onAdd(d.type)}
                className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] text-muted hover:bg-raised hover:text-ink"
                title={d.requires && !available.has(d.type) ? `Richiede ${d.requires}` : d.type}
              >
                <Plus className="size-3 shrink-0 text-faint" />
                <span className="truncate">{d.label}</span>
                {d.requires && !available.has(d.type) && <span className="ml-auto size-1.5 shrink-0 rounded-full bg-warn" />}
              </button>
            ))}
          </div>
        ))}
      </div>
    </aside>
  );
}

function Inspector({
  node,
  catalog,
  descriptors,
  refs,
  breakpoints,
  onBreakpoint,
  onChange,
  onDelete,
  issues,
  onSaveTemplate,
}: {
  node: GraphNode | undefined;
  catalog: Catalog;
  descriptors: Map<string, SubActionDescriptor>;
  refs: RefLists;
  breakpoints: Set<string>;
  onBreakpoint: (subId: string, on: boolean) => void;
  onChange: (fn: (n: GraphNode) => GraphNode) => void;
  onDelete: () => void;
  issues: GraphIssue[];
  onSaveTemplate?: () => void;
}) {
  const queues = useQuery({ queryKey: ['automation', 'queues'], queryFn: () => api.get<{ id: string; name: string }[]>('/api/v1/automation/queues') });
  if (!node)
    return (
      <div className="space-y-3 text-[12.5px] text-muted">
        <p>Seleziona un nodo per modificarlo. Collega le uscite in basso (sequenza) e a destra (rami) agli ingressi in alto.</p>
        {issues.length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] font-semibold tracking-wider text-bad uppercase">Da sistemare</div>
            {issues.slice(0, 12).map((i, k) => (
              <div key={k} className="rounded-md border border-bad/30 bg-bad/5 px-2 py-1 text-[11.5px] text-bad">
                {i.message}
              </div>
            ))}
          </div>
        )}
        {onSaveTemplate && (
          <Button variant="ghost" onClick={onSaveTemplate}>
            Salva come template
          </Button>
        )}
      </div>
    );

  if (node.kind === 'start') {
    const a = node.action;
    const set = (p: Partial<typeof a>) => onChange((n) => (n.kind === 'start' ? { ...n, action: { ...n.action, ...p } } : n));
    return (
      <div className="space-y-3">
        <div className="text-[11px] font-semibold tracking-wider text-faint uppercase">Azione</div>
        <Field label="Nome">
          <Input value={a.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Gruppo">
          <Input value={a.group} onChange={(e) => set({ group: e.target.value })} />
        </Field>
        <Field label="Coda">
          <Select value={a.queueId} onChange={(e) => set({ queueId: e.target.value })}>
            {queues.data?.map((q) => (
              <option key={q.id} value={q.id}>
                {q.name}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Priorità (0–100)">
            <Input type="number" min={0} max={100} value={a.priority ?? 50} onChange={(e) => set({ priority: Number(e.target.value) })} />
          </Field>
          <Field label="Timeout (ms)">
            <Input type="number" min={1000} value={a.timeoutMs} onChange={(e) => set({ timeoutMs: Number(e.target.value) })} />
          </Field>
          <Field label="Tentativi">
            <Input type="number" min={1} max={10} value={a.maxAttempts} onChange={(e) => set({ maxAttempts: Number(e.target.value) })} />
          </Field>
          <Field label="Attesa tentativi (ms)">
            <Input type="number" min={100} value={a.retryDelayMs} onChange={(e) => set({ retryDelayMs: Number(e.target.value) })} />
          </Field>
          {a.kind !== 'macro' && (
            <>
              <Field label="Cooldown (s)">
                <Input type="number" min={0} value={a.cooldownSec ?? 0} onChange={(e) => set({ cooldownSec: Number(e.target.value) })} />
              </Field>
              <Field label="Per utente (s)">
                <Input type="number" min={0} value={a.userCooldownSec ?? 0} onChange={(e) => set({ userCooldownSec: Number(e.target.value) })} />
              </Field>
            </>
          )}
        </div>
        <div className="space-y-2">
          <Toggle checked={a.enabled} onChange={(v) => set({ enabled: v })} label="Abilitata" />
          <Toggle checked={a.random} onChange={(v) => set({ random: v })} label="Casuale" hint="Un solo nodo di primo livello, scelto col peso" />
          <Toggle checked={a.concurrent} onChange={(v) => set({ concurrent: v })} label="In parallelo" />
          <Toggle checked={a.alwaysRun} onChange={(v) => set({ alwaysRun: v })} label="Sempre eseguita" hint="Anche con la coda in pausa" />
          <Toggle checked={a.onError === 'continue'} onChange={(v) => set({ onError: v ? 'continue' : 'stop' })} label="Continua dopo un errore" />
          <Toggle checked={a.kind === 'macro'} onChange={(v) => set(v ? { kind: 'macro', inputs: a.inputs ?? [], outputs: a.outputs ?? [] } : { kind: 'action' })} label="Macro" hint="Senza trigger, chiamata con “Chiama macro”" />
        </div>
        {a.kind === 'macro' && (
          <>
            <Field label="Ingressi (nome, nome=predefinito, nome*)">
              <Textarea rows={3} className="font-mono text-[12px]" defaultValue={(a.inputs ?? []).map((i) => `${i.name}${i.required ? '*' : ''}${i.default !== undefined ? `=${i.default}` : ''}`).join('\n')} onBlur={(e) => set({ inputs: e.target.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const eq = l.indexOf('='); const head = (eq >= 0 ? l.slice(0, eq) : l).trim(); return { name: head.replace(/\*$/, ''), ...(head.endsWith('*') ? { required: true } : {}), ...(eq >= 0 ? { default: l.slice(eq + 1) } : {}) }; }) })} />
            </Field>
            <Field label="Uscite (separate da virgola)">
              <Input defaultValue={(a.outputs ?? []).join(', ')} onBlur={(e) => set({ outputs: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
            </Field>
          </>
        )}
      </div>
    );
  }

  if (node.kind === 'trigger') {
    const t = node.trigger;
    const d = catalog.triggers.find((x) => x.type === t.type);
    const set = (p: Partial<typeof t>) => onChange((n) => (n.kind === 'trigger' ? { ...n, trigger: { ...n.trigger, ...p } } : n));
    const cats = [...new Set(catalog.triggers.map((x) => x.category))];
    return (
      <div className="space-y-3">
        <div className="text-[11px] font-semibold tracking-wider text-faint uppercase">Trigger</div>
        <Field label="Quando">
          <Select value={t.type} onChange={(e) => set({ type: e.target.value, criteria: {} })}>
            {cats.map((c) => (
              <optgroup key={c} label={c}>
                {catalog.triggers.filter((x) => x.category === c).map((x) => (
                  <option key={x.type} value={x.type}>
                    {x.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </Field>
        <Toggle checked={t.enabled} onChange={(v) => set({ enabled: v })} label="Attivo" />
        {d && <ParamForm params={d.params} value={t.criteria} onChange={(criteria) => set({ criteria })} refs={refs} />}
        <Button variant="danger" onClick={onDelete}>
          <Trash2 className="size-4" /> Elimina trigger
        </Button>
      </div>
    );
  }

  const d = descriptors.get(node.type);
  const set = (p: Partial<SubGraphNode>) => onChange((n) => (n.kind === 'sub' ? { ...n, ...p } : n));
  return (
    <div className="space-y-3">
      <div>
        <div className="text-[11px] font-semibold tracking-wider text-faint uppercase">{d?.category ?? 'Sub-action'}</div>
        <div className="text-sm font-medium">{d?.label ?? node.type}</div>
        <code className="text-[10.5px] text-faint">{node.type}</code>
      </div>
      <div className="flex flex-wrap gap-3">
        <Toggle checked={node.enabled} onChange={(v) => set({ enabled: v })} label="Attiva" />
        <Toggle checked={breakpoints.has(node.subId)} onChange={(v) => onBreakpoint(node.subId, v)} label={<span className="inline-flex items-center gap-1"><CircleDot className="size-3.5 text-bad" /> Interruzione</span>} />
      </div>
      {d ? <ParamForm params={d.params} value={node.params} onChange={(params) => set({ params })} refs={refs} /> : <Notice tone="warn" title="Tipo non disponibile">Il modulo o plugin che forniva questa sub-action non è attivo: resta salvata ma in esecuzione fallisce.</Notice>}
      <Field label="Peso (gruppi casuali)">
        <Input type="number" min={0} max={1000} value={node.weight ?? 1} onChange={(e) => set({ weight: Number(e.target.value) })} />
      </Field>
      <Button variant="danger" onClick={onDelete}>
        <Trash2 className="size-4" /> Elimina nodo
      </Button>
    </div>
  );
}

/** Argomenti di prova condivisi tra Prova e Debug (restano per la sessione dell'editor). */
let lastArgs = 'user=Spettatore\nuserLogin=spettatore\nmessage=ciao';

function TestModal({ mode, breakpoints, onClose, onRun }: { mode: 'test' | 'debug'; breakpoints: number; onClose: () => void; onRun: (args: Record<string, string>, simulate: boolean) => void }) {
  const [text, setText] = useState(lastArgs);
  // Gli effetti reali si chiedono ogni volta: la scelta non viene ricordata.
  const [real, setReal] = useState(false);
  return (
    <Modal title={mode === 'debug' ? 'Debug dell’azione' : 'Prova dell’azione'} onClose={onClose}>
      <p className="text-[12.5px] text-muted">
        {mode === 'debug'
          ? `L’azione salvata viene eseguita fuori dalle code della live, ${breakpoints ? `fino al primo dei ${breakpoints} punti di interruzione` : 'passo-passo dal primo nodo'}.`
          : 'L’azione salvata viene eseguita fuori dalle code della live.'}{' '}
        Argomenti: uno per riga, nome=valore. Gli esiti compaiono sui nodi.
      </p>
      <Textarea rows={6} className="font-mono text-[12.5px]" value={text} onChange={(e) => setText(e.target.value)} />
      <Toggle
        checked={real}
        onChange={setReal}
        label="Esegui anche gli effetti reali"
        hint={real ? 'Chat, Twitch, OBS, overlay, effetti, rete, Desktop Bridge, variabili globali, contatori, punti, file e code verranno modificati davvero.' : 'Simulazione: questi nodi non vengono eseguiti e compaiono come «simulato»; logica, argomenti e letture locali sì.'}
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Annulla
        </Button>
        <Button
          variant="primary"
          onClick={() => {
            lastArgs = text;
            onRun(
              Object.fromEntries(
                text
                  .split('\n')
                  .map((l) => l.trim())
                  .filter((l) => l.includes('='))
                  .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1)])
                  .filter(([k]) => /^[A-Za-z_]\w{0,40}$/.test(k!)),
              ),
              !real,
            );
          }}
        >
          {mode === 'debug' ? <Bug className="size-4" /> : <Play className="size-4" />} {mode === 'debug' ? 'Avvia il debug' : 'Esegui'}
        </Button>
      </div>
    </Modal>
  );
}

function DebugPanel({ s, onCmd, onClose, busy }: { s: DebugSessionDto; onCmd: (c: 'continue' | 'step' | 'stop') => void; onClose: () => void; busy: string | null }) {
  const active = s.status === 'running' || s.status === 'paused';
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-semibold tracking-wider text-faint uppercase">Debug</div>
        <Badge tone={s.status === 'paused' ? 'warn' : s.status === 'done' ? 'ok' : s.status === 'running' ? 'violet' : 'bad'}>{s.status === 'paused' ? 'in pausa' : s.status === 'running' ? 'in corso' : s.status === 'done' ? 'completata' : s.status === 'cancelled' ? 'fermata' : 'errore'}</Badge>
      </div>
      <p className="text-[11.5px] text-muted">
        Fuori dalle code della live. {s.simulate ? 'Simulazione: i nodi con effetti (chat, OBS, rete, globali, code…) non vengono eseguiti.' : 'Effetti reali: le sub-action agiscono davvero.'} Una pausa senza comandi si ferma dopo 10 minuti.
      </p>
      {s.pausedAt && <div className="rounded-md border border-warn/30 bg-warn/5 px-2 py-1 text-[12px] text-warn">Fermo prima di: {s.pausedAt.type}{s.pausedAt.depth ? ` (dentro una macro o azione, livello ${s.pausedAt.depth})` : ''}</div>}
      {s.error && <div className="rounded-md border border-bad/30 bg-bad/5 px-2 py-1 text-[12px] text-bad">{s.error}</div>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={s.status !== 'paused'} loading={busy === 'dbg-step'} onClick={() => onCmd('step')}>
          <StepForward className="size-4" /> Passo
        </Button>
        <Button disabled={s.status !== 'paused'} loading={busy === 'dbg-continue'} onClick={() => onCmd('continue')}>
          <Play className="size-4" /> Continua
        </Button>
        <Button variant="danger" disabled={!active} onClick={() => onCmd('stop')}>
          <Square className="size-4" /> Ferma
        </Button>
        {!active && (
          <Button variant="ghost" onClick={onClose}>
            Chiudi
          </Button>
        )}
      </div>
      <div>
        <div className="mb-1 text-[11px] font-semibold tracking-wider text-faint uppercase">Argomenti</div>
        <div className="max-h-72 overflow-auto rounded-lg border border-line bg-bg">
          <table className="w-full text-left font-mono text-[11px]">
            <tbody>
              {Object.entries(s.args).map(([k, v]) => (
                <tr key={k} className="border-b border-line last:border-0">
                  <td className="py-0.5 pr-2 pl-2 text-violet-soft">{k}</td>
                  <td className="break-all text-muted">{typeof v === 'string' ? v : JSON.stringify(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="text-[11px] text-faint">{s.trace.reduce((a, t) => a + (t.n ?? 1), 0)} passi eseguiti in {s.trace.length} nodi</div>
    </div>
  );
}

function VersionsPanel({ actionId, current, descriptors, onRestored }: { actionId: string; current: ActionGraph; descriptors: Map<string, SubActionDescriptor>; onRestored: () => Promise<void> }) {
  const qc = useQueryClient();
  const { run, busy } = useRun();
  const versions = useQuery({ queryKey: ['automation', 'versions', actionId], queryFn: () => api.get<{ n: number; name: string; reason: string; author: string | null; createdAt: number }[]>(`/api/v1/automation/actions/${actionId}/versions`) });
  const [open, setOpen] = useState<number | null>(null);
  const version = useQuery({ queryKey: ['automation', 'version', actionId, open], enabled: open !== null, queryFn: () => api.get<{ def: ActionDef; triggers: TriggerDef[] }>(`/api/v1/automation/actions/${actionId}/versions/${open}`) });
  const diff = useMemo<ActionDiff | null>(() => {
    if (!version.data) return null;
    const r = toTree(current, { catalog: descriptors });
    if (!r.ok) return null;
    return diffActions(version.data.def, r.action, version.data.triggers, r.triggers);
  }, [version.data, current, descriptors]);
  const label = (t: string) => descriptors.get(t)?.label ?? t;
  return (
    <div className="space-y-3">
      <div className="text-[11px] font-semibold tracking-wider text-faint uppercase">Versioni</div>
      <p className="text-[11.5px] text-muted">Una versione per salvataggio (ultime 50). Il confronto è con ciò che vedi ora nell’editor.</p>
      <div className="space-y-1">
        {versions.data?.map((v) => (
          <button key={v.n} onClick={() => setOpen(open === v.n ? null : v.n)} className={cx('w-full rounded-md border px-2 py-1.5 text-left text-[12px]', open === v.n ? 'border-violet bg-violet/10' : 'border-line hover:border-line-strong')}>
            <div className="flex justify-between">
              <span className="font-medium">v{v.n}</span>
              <span className="text-faint">{new Date(v.createdAt).toLocaleString()}</span>
            </div>
            <div className="text-[11px] text-muted">
              {v.reason}
              {v.author ? ` · ${v.author}` : ''}
            </div>
          </button>
        ))}
      </div>
      {open !== null && diff && (
        <div className="space-y-2 rounded-lg border border-line bg-bg p-2 text-[11.5px]">
          {isEmptyDiff(diff) ? (
            <div className="text-ok">Identica a quella nell’editor.</div>
          ) : (
            <>
              {diff.props.map((p) => (
                <div key={p.key} className="text-muted">
                  <span className="text-ink">{p.key}</span>: {JSON.stringify(p.from)} → {JSON.stringify(p.to)}
                </div>
              ))}
              {diff.added.map((n) => (
                <div key={`a${n.id}`} className="text-ok">+ {label(n.type)}</div>
              ))}
              {diff.removed.map((n) => (
                <div key={`r${n.id}`} className="text-bad">− {label(n.type)}</div>
              ))}
              {diff.changed.map((n) => (
                <div key={`c${n.id}`} className="text-warn">
                  ~ {label(n.type)}: {n.fields.map((f) => f.key.replace(/^params\./, '')).join(', ')}
                </div>
              ))}
              {diff.moved.length > 0 && <div className="text-muted">{diff.moved.length} nodi spostati</div>}
              {(diff.triggers.added.length > 0 || diff.triggers.removed.length > 0 || diff.triggers.changed.length > 0) && (
                <div className="text-muted">Trigger: +{diff.triggers.added.length} −{diff.triggers.removed.length} ~{diff.triggers.changed.length}</div>
              )}
            </>
          )}
          <Button
            loading={busy === 'restore'}
            onClick={() =>
              void run(
                'restore',
                async () => {
                  await api.post(`/api/v1/automation/actions/${actionId}/versions/${open}/restore`);
                  await qc.invalidateQueries({ queryKey: ['automation'] });
                  await onRestored();
                },
                `Ripristinata la v${open} (come nuova versione)`,
              )
            }
          >
            Ripristina questa versione
          </Button>
        </div>
      )}
    </div>
  );
}

function SaveTemplateModal({ actionId, name, onClose }: { actionId: string; name: string; onClose: () => void }) {
  const { run, busy } = useRun();
  const [n, setN] = useState(name);
  const [desc, setDesc] = useState('');
  return (
    <Modal title="Salva come template" onClose={onClose}>
      <p className="text-[12.5px] text-muted">Il template include l’azione salvata, le macro che chiama e i comandi dei suoi trigger. Applicarlo crea sempre copie nuove.</p>
      <Field label="Nome">
        <Input value={n} onChange={(e) => setN(e.target.value)} />
      </Field>
      <Field label="Descrizione">
        <Textarea rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} />
      </Field>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Annulla
        </Button>
        <Button variant="primary" disabled={!n.trim()} loading={busy === 'tpl'} onClick={() => void run('tpl', () => api.post('/api/v1/automation/templates', { name: n.trim(), description: desc, actionIds: [actionId] }), 'Template salvato').then((r) => r && onClose())}>
          Salva
        </Button>
      </div>
    </Modal>
  );
}
