// Editor visuale dell'Automation Center: conversione bidirezionale albero ⇄ grafo.
//
// L'albero di SubActionNode resta l'unico formato eseguibile (un solo motore). Il grafo è una sua
// vista: un nodo Start con le proprietà dell'azione, i nodi Trigger collegati allo Start e un nodo
// per ogni sub-action. Gli archi hanno porte con un significato preciso:
//   next  → nodo successivo nella stessa sequenza
//   body  → primo figlio di un contenitore (Gruppo, Ripeti, Finché, Scegli, Caso)
//   then  → primo figlio del ramo principale di Se/Prova
//   else  → primo figlio del ramo "altrimenti"/"errore"
//   trigger → da un Trigger allo Start
// `toTree` valida il grafo (un solo genitore per nodo, nessun ciclo, nessun nodo scollegato, porte
// ammesse) e ricostruisce l'albero; `toTree(toGraph(a))` restituisce l'azione identica, a meno
// delle posizioni (`layout`), che sono solo presentazione.

import { SUBACTION_CATALOG, type ActionDef, type SubActionDescriptor, type SubActionNode, type TriggerDef } from './automation.ts';
import { stableJson } from './automation-tools.ts';

export type GraphPort = 'next' | 'body' | 'then' | 'else' | 'trigger';

export interface XY {
  x: number;
  y: number;
}

export type ActionProps = Omit<ActionDef, 'subActions' | 'layout'>;

export type GraphNode =
  | { id: 'start'; kind: 'start'; position: XY; action: ActionProps }
  | { id: string; kind: 'trigger'; position: XY; trigger: Omit<TriggerDef, 'actionId'> }
  | {
      id: string;
      kind: 'sub';
      position: XY;
      /** Id originale della sub-action (diverso dall'id del nodo solo se l'albero aveva id duplicati). */
      subId: string;
      type: string;
      enabled: boolean;
      params: Record<string, unknown>;
      weight?: number;
      /** Presenza degli elenchi di figli nell'albero (anche vuoti): serve al round-trip esatto. */
      hasChildren: boolean;
      hasElse: boolean;
    };

export type SubGraphNode = Extract<GraphNode, { kind: 'sub' }>;

export interface GraphEdge {
  id: string;
  source: string;
  port: GraphPort;
  target: string;
}

export interface ActionGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphIssue {
  code: 'no_start' | 'two_parents' | 'cycle' | 'disconnected' | 'bad_port' | 'port_taken' | 'bad_target' | 'unknown_node' | 'trigger_disconnected';
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export type ToTreeResult = { ok: true; action: ActionDef; triggers: Omit<TriggerDef, 'actionId'>[] } | { ok: false; issues: GraphIssue[] };

const START = 'start';
const DESCRIPTORS = new Map<string, SubActionDescriptor>(SUBACTION_CATALOG.map((d) => [d.type, d]));

/** Contenitore a due rami (Se/Altrimenti, Prova/Errore) o a un ramo (Gruppo, cicli, Scegli, Caso). */
export function containerKind(type: string, catalog: Map<string, SubActionDescriptor> = DESCRIPTORS): 'if' | 'children' | null {
  return catalog.get(type)?.container ?? null;
}

/** Porte in uscita ammesse per un tipo di sub-action. */
export function portsFor(type: string, catalog: Map<string, SubActionDescriptor> = DESCRIPTORS): GraphPort[] {
  const c = containerKind(type, catalog);
  return c === 'if' ? ['next', 'then', 'else'] : c === 'children' ? ['next', 'body'] : ['next'];
}

const edgeId = (source: string, port: GraphPort, target: string) => `${source}:${port}>${target}`;

/**
 * Porte di un nodo del grafo: quelle del suo tipo, più quelle dei rami già presenti nell'albero.
 * L'API accetta figli anche su sub-action che non li usano (dati importati): il grafo li conserva
 * così l'azione torna identica, anche se l'editor non offre quelle porte per i nodi nuovi.
 */
export function portsOf(n: GraphNode, catalog: Map<string, SubActionDescriptor> = DESCRIPTORS): GraphPort[] {
  if (n.kind !== 'sub') return n.kind === 'start' ? ['next'] : ['trigger'];
  const ports = new Set(portsFor(n.type, catalog));
  const ifLike = containerKind(n.type, catalog) === 'if';
  if (n.hasChildren) ports.add(ifLike ? 'then' : 'body');
  if (n.hasElse) ports.add('else');
  return [...ports];
}

// --- Layout automatico ------------------------------------------------------
const COL = 300;
const ROW = 110;

interface Box {
  width: number;
  height: number;
}

// ---------------------------------------------------------------------------
// Albero → grafo
// ---------------------------------------------------------------------------

export function toGraph(action: ActionDef, triggers: Omit<TriggerDef, 'actionId'>[] | TriggerDef[] = []): ActionGraph {
  const { subActions, layout, ...props } = action;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const used = new Set<string>([START]);
  const auto = new Map<string, XY>();
  const unique = (id: string) => {
    let g = id;
    for (let i = 2; used.has(g); i++) g = `${id}~${i}`;
    used.add(g);
    return g;
  };

  // Sequenza di sub-action collegata a `parent` sulla porta `port`; ritorna l'ingombro per il layout.
  const addList = (list: SubActionNode[], parent: string, port: GraphPort, x: number, y: number): Box => {
    let prev = parent;
    let prevPort = port;
    let cy = y;
    let width = list.length ? COL : 0;
    for (const n of list) {
      const id = unique(n.id);
      const kind = containerKind(n.type);
      nodes.push({ id, kind: 'sub', position: { x: 0, y: 0 }, subId: n.id, type: n.type, enabled: n.enabled, params: n.params ?? {}, ...(n.weight !== undefined ? { weight: n.weight } : {}), hasChildren: n.children !== undefined, hasElse: n.elseChildren !== undefined });
      auto.set(id, { x, y: cy });
      edges.push({ id: edgeId(prev, prevPort, id), source: prev, port: prevPort, target: id });
      const a = addList(n.children ?? [], id, kind === 'if' ? 'then' : 'body', x + COL, cy + ROW);
      const b = addList(n.elseChildren ?? [], id, 'else', x + COL + a.width, cy + ROW);
      width = Math.max(width, COL + a.width + b.width);
      cy += ROW + Math.max(a.height, b.height);
      prev = id;
      prevPort = 'next';
    }
    return { width, height: cy - y };
  };

  nodes.push({ id: START, kind: 'start', position: { x: 0, y: 0 }, action: props });
  auto.set(START, { x: 0, y: 0 });
  addList(subActions, START, 'next', 0, ROW);
  triggers.forEach((t, i) => {
    const { actionId: _a, ...tr } = t as TriggerDef;
    const id = unique(`trigger:${tr.id}`);
    nodes.push({ id, kind: 'trigger', position: { x: 0, y: 0 }, trigger: tr });
    auto.set(id, { x: -COL, y: i * ROW - Math.max(0, triggers.length - 1) * (ROW / 2) });
    edges.push({ id: edgeId(id, 'trigger', START), source: id, port: 'trigger', target: START });
  });
  // Posizioni salvate dove esistono, layout automatico per il resto.
  for (const n of nodes) n.position = layout?.[n.id] ?? auto.get(n.id)!;
  return { nodes, edges };
}

// ---------------------------------------------------------------------------
// Grafo → albero (con validazione)
// ---------------------------------------------------------------------------

export function validateGraph(g: ActionGraph, catalog: Map<string, SubActionDescriptor> = DESCRIPTORS): GraphIssue[] {
  return build(g, catalog, false).issues;
}

export function toTree(g: ActionGraph, opts: { keepLayout?: boolean; catalog?: Map<string, SubActionDescriptor> } = {}): ToTreeResult {
  const r = build(g, opts.catalog ?? DESCRIPTORS, opts.keepLayout !== false);
  return r.issues.length ? { ok: false, issues: r.issues } : { ok: true, action: r.action!, triggers: r.triggers };
}

function build(g: ActionGraph, catalog: Map<string, SubActionDescriptor>, keepLayout: boolean): { issues: GraphIssue[]; action?: ActionDef; triggers: Omit<TriggerDef, 'actionId'>[] } {
  const issues: GraphIssue[] = [];
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const start = g.nodes.find((n): n is Extract<GraphNode, { kind: 'start' }> => n.kind === 'start');
  if (!start) return { issues: [{ code: 'no_start', message: 'Manca il nodo di inizio' }], triggers: [] };

  const out = new Map<string, GraphEdge>();
  const parentOf = new Map<string, GraphEdge>();
  const triggerEdges = new Set<string>();
  for (const e of g.edges) {
    const src = byId.get(e.source);
    const dst = byId.get(e.target);
    if (!src || !dst) {
      issues.push({ code: 'unknown_node', message: 'Collegamento verso un nodo che non esiste', edgeId: e.id });
      continue;
    }
    if (e.port === 'trigger') {
      if (src.kind !== 'trigger' || dst.kind !== 'start') issues.push({ code: 'bad_port', message: 'Un trigger si collega solo all’inizio dell’azione', edgeId: e.id, nodeId: src.id });
      else triggerEdges.add(src.id);
      continue;
    }
    if (src.kind === 'trigger') {
      issues.push({ code: 'bad_port', message: 'Un trigger si collega solo all’inizio dell’azione', edgeId: e.id, nodeId: src.id });
      continue;
    }
    const allowed: GraphPort[] = src.kind === 'start' ? ['next'] : portsOf(src, catalog);
    if (!allowed.includes(e.port)) {
      issues.push({ code: 'bad_port', message: `«${src.kind === 'sub' ? (catalog.get(src.type)?.label ?? src.type) : 'Inizio'}» non ha l’uscita «${e.port}»`, edgeId: e.id, nodeId: src.id });
      continue;
    }
    if (dst.kind !== 'sub') {
      issues.push({ code: 'bad_target', message: 'Si può collegare solo a una sub-action', edgeId: e.id, nodeId: dst.id });
      continue;
    }
    const key = `${e.source}|${e.port}`;
    if (out.has(key)) {
      issues.push({ code: 'port_taken', message: 'Questa uscita è già collegata: una sequenza va in una sola direzione', edgeId: e.id, nodeId: e.source });
      continue;
    }
    if (parentOf.has(e.target)) {
      issues.push({ code: 'two_parents', message: 'Il nodo ha già un collegamento in entrata: ogni passo ha un solo predecessore', edgeId: e.id, nodeId: e.target });
      continue;
    }
    out.set(key, e);
    parentOf.set(e.target, e);
  }

  // Visita dallo Start: costruisce le sequenze e rileva i cicli.
  const visited = new Set<string>();
  const seq = (from: string, port: GraphPort, stack: Set<string>): SubActionNode[] => {
    const list: SubActionNode[] = [];
    let e = out.get(`${from}|${port}`);
    const local = new Set<string>();
    while (e) {
      const id = e.target;
      if (stack.has(id) || local.has(id)) {
        issues.push({ code: 'cycle', message: 'Ciclo nel grafo: per ripetere usa i nodi “Ripeti” o “Finché”', nodeId: id, edgeId: e.id });
        break;
      }
      local.add(id);
      visited.add(id);
      const n = byId.get(id) as SubGraphNode;
      const inner = new Set([...stack, ...local]);
      const kind = containerKind(n.type, catalog);
      const children = seq(id, kind === 'if' ? 'then' : 'body', inner);
      const elseChildren = seq(id, 'else', inner);
      const node: SubActionNode = { id: n.subId, type: n.type, enabled: n.enabled, params: n.params };
      if (n.weight !== undefined) node.weight = n.weight;
      if (n.hasChildren || children.length) node.children = children;
      if (n.hasElse || elseChildren.length) node.elseChildren = elseChildren;
      list.push(node);
      e = out.get(`${id}|next`);
    }
    return list;
  };
  const subActions = seq(START, 'next', new Set([START]));

  // Pezzi staccati dall'inizio: si segnala la radice di ogni pezzo (il primo nodo senza
  // predecessore); un pezzo senza radice è un ciclo chiuso.
  const unvisited = g.nodes.filter((n) => n.kind === 'sub' && !visited.has(n.id)).map((n) => n.id);
  const reached = new Set<string>();
  const reach = (id: string) => {
    if (reached.has(id)) return;
    reached.add(id);
    for (const e of out.values()) if (e.source === id) reach(e.target);
  };
  for (const id of unvisited) {
    if (parentOf.has(id)) continue;
    issues.push({ code: 'disconnected', message: 'Nodo non collegato: non verrebbe mai eseguito', nodeId: id });
    reach(id);
  }
  for (const id of unvisited) {
    if (reached.has(id) || issues.some((i) => i.code === 'cycle' && i.nodeId === id)) continue;
    issues.push({ code: 'cycle', message: 'Ciclo nel grafo: per ripetere usa i nodi “Ripeti” o “Finché”', nodeId: id });
    reach(id);
  }
  for (const n of g.nodes) if (n.kind === 'trigger' && !triggerEdges.has(n.id)) issues.push({ code: 'trigger_disconnected', message: 'Trigger non collegato all’inizio dell’azione', nodeId: n.id });

  const triggers = g.nodes.filter((n): n is Extract<GraphNode, { kind: 'trigger' }> => n.kind === 'trigger' && triggerEdges.has(n.id)).map((n) => n.trigger);
  const action: ActionDef = { ...start.action, subActions };
  if (keepLayout) {
    const layout: Record<string, XY> = {};
    for (const n of g.nodes) layout[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
    action.layout = layout;
  }
  return { issues, action, triggers };
}

/** Uguaglianza dell'azione ignorando la sola presentazione (layout). */
export function sameAction(a: ActionDef, b: ActionDef): boolean {
  const { layout: _la, createdAt: _ca, updatedAt: _ua, ...x } = a;
  const { layout: _lb, createdAt: _cb, updatedAt: _ub, ...y } = b;
  return stableJson(x) === stableJson(y);
}

// ---------------------------------------------------------------------------
// Operazioni dell'editor (pure, testate sul server)
// ---------------------------------------------------------------------------

/** Si può collegare `source` (porta `port`) a `target`? Ritorna il motivo se no. */
export function canConnect(g: ActionGraph, source: string, port: GraphPort, target: string, catalog: Map<string, SubActionDescriptor> = DESCRIPTORS): string | null {
  const src = g.nodes.find((n) => n.id === source);
  const dst = g.nodes.find((n) => n.id === target);
  if (!src || !dst) return 'Nodo inesistente';
  if (port === 'trigger') return src.kind === 'trigger' && dst.kind === 'start' ? (g.edges.some((e) => e.source === source) ? 'Trigger già collegato' : null) : 'Un trigger si collega solo all’inizio';
  if (src.kind === 'trigger') return 'Un trigger si collega solo all’inizio';
  if (dst.kind !== 'sub') return 'Si può collegare solo a una sub-action';
  if (source === target) return 'Un nodo non si collega a sé stesso';
  const allowed: GraphPort[] = src.kind === 'start' ? ['next'] : portsOf(src, catalog);
  if (!allowed.includes(port)) return 'Uscita non disponibile per questo nodo';
  if (g.edges.some((e) => e.source === source && e.port === port)) return 'Uscita già collegata';
  if (g.edges.some((e) => e.target === target && e.port !== 'trigger')) return 'Il nodo ha già un predecessore';
  // Ciclo: il target non deve essere un antenato del source.
  const up = new Map(g.edges.filter((e) => e.port !== 'trigger').map((e) => [e.target, e.source]));
  for (let cur: string | undefined = source; cur; cur = up.get(cur)) if (cur === target) return 'Creerebbe un ciclo';
  return null;
}

export function connect(g: ActionGraph, source: string, port: GraphPort, target: string): ActionGraph {
  return { nodes: g.nodes, edges: [...g.edges, { id: edgeId(source, port, target), source, port, target }] };
}

/**
 * Elimina dei nodi. Una sub-action eliminata viene "sfilata" dalla sua sequenza: il suo
 * successore prende il suo posto; i suoi rami (figli) vengono eliminati con lei.
 */
export function removeNodes(g: ActionGraph, ids: string[]): ActionGraph {
  const selected = new Set(ids.filter((id) => id !== START && g.nodes.some((n) => n.id === id)));
  const drop = new Set(selected);
  // Rami dei contenitori eliminati: tutto ciò che si raggiunge dalle porte body/then/else.
  const queue = g.edges.filter((e) => selected.has(e.source) && (e.port === 'body' || e.port === 'then' || e.port === 'else')).map((e) => e.target);
  while (queue.length) {
    const c = queue.pop()!;
    if (drop.has(c)) continue;
    drop.add(c);
    for (const e of g.edges) if (e.source === c && e.port !== 'trigger') queue.push(e.target);
  }
  const nextOf = new Map(g.edges.filter((e) => e.port === 'next').map((e) => [e.source, e.target]));
  const edges: GraphEdge[] = [];
  for (const e of g.edges) {
    if (drop.has(e.source)) continue;
    if (!drop.has(e.target)) {
      edges.push(e);
      continue;
    }
    // Arco da fuori verso un nodo eliminato: si collega al primo successore sopravvissuto.
    let t: string | undefined = e.target;
    while (t && drop.has(t)) t = nextOf.get(t);
    if (t && e.port !== 'trigger') edges.push({ id: edgeId(e.source, e.port, t), source: e.source, port: e.port, target: t });
  }
  return { nodes: g.nodes.filter((n) => !drop.has(n.id)), edges };
}

/** Inserisce una sub-action nuova dopo `after` sulla porta `port` (in mezzo alla sequenza se occupata). */
export function insertNode(g: ActionGraph, node: Omit<SubGraphNode, 'kind' | 'hasChildren' | 'hasElse' | 'subId'> & { subId?: string }, after: string, port: GraphPort): ActionGraph {
  const n: SubGraphNode = { kind: 'sub', hasChildren: containerKind(node.type) !== null, hasElse: containerKind(node.type) === 'if', subId: node.subId ?? node.id, ...node };
  const old = g.edges.find((e) => e.source === after && e.port === port);
  const edges = g.edges.filter((e) => e !== old);
  edges.push({ id: edgeId(after, port, n.id), source: after, port, target: n.id });
  if (old) edges.push({ id: edgeId(n.id, 'next', old.target), source: n.id, port: 'next', target: old.target });
  return { nodes: [...g.nodes, n], edges };
}

/**
 * Duplica le sub-action indicate (con i collegamenti interni alla selezione), spostate di
 * `offset`. Le copie non sono collegate al resto: l'utente decide dove inserirle.
 */
export function duplicateNodes(g: ActionGraph, ids: string[], newId: () => string, offset: XY = { x: 40, y: 40 }): { graph: ActionGraph; map: Map<string, string> } {
  const map = new Map<string, string>();
  const copies: GraphNode[] = [];
  for (const n of g.nodes) {
    if (n.kind !== 'sub' || !ids.includes(n.id)) continue;
    const id = newId();
    map.set(n.id, id);
    copies.push({ ...n, id, subId: id, params: { ...n.params }, position: { x: n.position.x + offset.x, y: n.position.y + offset.y } });
  }
  const edges = g.edges.filter((e) => map.has(e.source) && map.has(e.target)).map((e) => ({ id: edgeId(map.get(e.source)!, e.port, map.get(e.target)!), source: map.get(e.source)!, port: e.port, target: map.get(e.target)! }));
  return { graph: { nodes: [...g.nodes, ...copies], edges: [...g.edges, ...edges] }, map };
}
