import { describe, expect, it } from 'vitest';
import {
  AUTOMATION_TEMPLATES,
  SUBACTION_CATALOG,
  canConnect,
  connect,
  duplicateNodes,
  insertNode,
  removeNodes,
  sameAction,
  stableJson,
  toGraph,
  toTree,
  validateGraph,
  type ActionDef,
  type ActionGraph,
  type SubActionNode,
  type TriggerDef,
} from '../src/index.ts';

// Generatore pseudo-casuale con seme: gli stessi 1000 alberi a ogni esecuzione.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CONTAINERS = SUBACTION_CATALOG.filter((d) => d.container);
const LEAVES = SUBACTION_CATALOG.filter((d) => !d.container);

function randomAction(r: () => number, i: number): { action: ActionDef; triggers: TriggerDef[] } {
  let ids = 0;
  const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)]!;
  const nodes = (depth: number, max: number): SubActionNode[] => {
    const n = Math.floor(r() * max);
    return Array.from({ length: n }, () => {
      const container = depth < 5 && r() < 0.35;
      const d = container ? pick(CONTAINERS) : pick(LEAVES);
      // Id duplicati (dati importati) in circa l'1 % dei nodi.
      const id = r() < 0.01 && ids > 0 ? `n${Math.floor(r() * ids)}` : `n${ids++}`;
      const node: SubActionNode = { id, type: d.type, enabled: r() < 0.9, params: Object.fromEntries(d.params.slice(0, 3).map((p) => [p.key, r() < 0.5 ? `%v${Math.floor(r() * 9)}%` : r() < 0.5 ? Math.floor(r() * 100) : r() < 0.5]) ) };
      if (r() < 0.2) node.weight = Math.floor(r() * 10);
      if (container) {
        if (r() < 0.9) node.children = nodes(depth + 1, 4);
        if (d.container === 'if' && r() < 0.7) node.elseChildren = nodes(depth + 1, 3);
      } else if (r() < 0.02) {
        // Anomalia accettata dall'API: figli su una sub-action che non li usa.
        node.children = nodes(depth + 1, 2);
      }
      return node;
    });
  };
  const action: ActionDef = { id: `a${i}`, name: `Azione ${i}`, group: '', queueId: 'default', enabled: r() < 0.9, random: r() < 0.1, concurrent: r() < 0.1, alwaysRun: false, maxAttempts: 1 + Math.floor(r() * 3), retryDelayMs: 2000, onError: r() < 0.5 ? 'stop' : 'continue', timeoutMs: 60_000, priority: Math.floor(r() * 101), cooldownSec: r() < 0.3 ? 30 : 0, subActions: nodes(0, 8) };
  if (r() < 0.1) Object.assign(action, { kind: 'macro', inputs: [{ name: 'x', required: true }], outputs: ['y'] });
  const triggers: TriggerDef[] = Array.from({ length: Math.floor(r() * 3) }, (_, k) => ({ id: `t${k}`, actionId: action.id, type: 'event.follow', enabled: r() < 0.8, criteria: { platform: '*', user: r() < 0.5 ? 'x' : '' } }));
  return { action, triggers };
}

function roundTrip(action: ActionDef, triggers: TriggerDef[]) {
  const g = toGraph(action, triggers);
  const r = toTree(g);
  if (!r.ok) throw new Error(JSON.stringify(r.issues.slice(0, 3)));
  return r;
}

describe('albero ⇄ grafo: round-trip', () => {
  it('1000 azioni casuali (tutti i contenitori, id duplicati, anomalie) tornano identiche', () => {
    const r = rng(20261201);
    let nodes = 0;
    for (let i = 0; i < 1000; i++) {
      const { action, triggers } = randomAction(r, i);
      const back = roundTrip(action, triggers);
      expect(sameAction(back.action, action), `azione ${i}`).toBe(true);
      expect(stableJson(back.triggers)).toBe(stableJson(triggers.map(({ actionId: _a, ...t }) => t)));
      nodes += toGraph(action).nodes.length;
    }
    expect(nodes).toBeGreaterThan(5000);
  });

  it('ogni template originale torna identico', () => {
    for (const t of AUTOMATION_TEMPLATES) {
      for (const a of t.bundle.actions) {
        const tr = t.bundle.triggers.filter((x) => x.actionId === a.id);
        const back = roundTrip(a, tr);
        expect(sameAction(back.action, a), t.id).toBe(true);
      }
    }
  });

  it('le posizioni salvate tornano nell’editor; senza posizioni il layout automatico non sovrappone i nodi', () => {
    const { action, triggers } = randomAction(rng(7), 1);
    const g = toGraph(action, triggers);
    const ids = new Set(g.nodes.map((n) => `${n.position.x},${n.position.y}`));
    expect(ids.size).toBe(g.nodes.length);
    const moved: ActionGraph = { ...g, nodes: g.nodes.map((n, i) => ({ ...n, position: { x: i * 7, y: i * 13 } })) };
    const back = toTree(moved);
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    const again = toGraph(back.action, back.triggers);
    expect(again.nodes.map((n) => n.position)).toEqual(moved.nodes.map((n) => ({ x: n.position.x, y: n.position.y })));
  });
});

// Azione piccola per i test di validazione: A → Se(B | C) → D
const small = (): { g: ActionGraph; a: ActionDef } => {
  const a: ActionDef = {
    id: 'x', name: 'x', group: '', queueId: 'default', enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 1000, onError: 'stop', timeoutMs: 1000,
    subActions: [
      { id: 'A', type: 'core.log', enabled: true, params: { message: 'a' } },
      { id: 'IF', type: 'logic.if', enabled: true, params: { left: '1', op: 'eq', right: '1' }, children: [{ id: 'B', type: 'core.log', enabled: true, params: {} }], elseChildren: [{ id: 'C', type: 'core.log', enabled: true, params: {} }] },
      { id: 'D', type: 'core.log', enabled: true, params: {} },
    ],
  };
  return { g: toGraph(a, [{ id: 't1', actionId: 'x', type: 'event.follow', enabled: true, criteria: {} }]), a };
};

describe('validazione del grafo', () => {
  it('ciclo, due predecessori, nodo scollegato, uscita sbagliata, uscita occupata, trigger scollegato', () => {
    const { g } = small();
    const cyc: ActionGraph = { ...g, edges: [...g.edges.filter((e) => !(e.source === 'IF' && e.port === 'then')), { id: 'c', source: 'IF', port: 'then', target: 'A' }] };
    expect(validateGraph(cyc).map((i) => i.code)).toContain('two_parents');
    const loop: ActionGraph = { ...g, edges: [...g.edges.filter((e) => e.target !== 'A'), { id: 'c', source: 'D', port: 'next', target: 'A' }] };
    // A → Se → D → A: un ciclo chiuso staccato dall'inizio.
    expect(validateGraph(loop).map((i) => i.code)).toEqual(['cycle']);
    const orphan: ActionGraph = { ...g, edges: g.edges.filter((e) => e.target !== 'D') };
    expect(validateGraph(orphan)).toEqual([expect.objectContaining({ code: 'disconnected', nodeId: 'D' })]);
    const badPort: ActionGraph = { ...g, edges: [...g.edges.filter((e) => e.target !== 'D'), { id: 'b', source: 'A', port: 'body', target: 'D' }] };
    expect(validateGraph(badPort).map((i) => i.code)).toContain('bad_port');
    const taken: ActionGraph = { ...g, edges: [...g.edges, { id: 'z', source: 'A', port: 'next', target: 'C' }] };
    expect(validateGraph(taken).map((i) => i.code)).toContain('port_taken');
    const trig: ActionGraph = { ...g, edges: g.edges.filter((e) => e.port !== 'trigger') };
    expect(validateGraph(trig).map((i) => i.code)).toEqual(['trigger_disconnected']);
    const unknown: ActionGraph = { ...g, edges: [...g.edges, { id: 'u', source: 'A', port: 'next', target: 'nessuno' }] };
    expect(validateGraph(unknown).map((i) => i.code)).toContain('unknown_node');
    expect(toTree(orphan).ok).toBe(false);
  });

  it('canConnect: porte del tipo, niente cicli, un solo predecessore', () => {
    const { g } = small();
    const free = removeNodes(g, ['D']);
    const withE = insertNode(free, { id: 'E', type: 'core.log', enabled: true, params: {}, position: { x: 0, y: 0 } }, 'C', 'next');
    expect(canConnect(withE, 'A', 'body', 'E')).toMatch(/Uscita non disponibile/);
    expect(canConnect(withE, 'B', 'next', 'IF')).toMatch(/predecessore|ciclo/);
    expect(canConnect(withE, 'E', 'next', 'E')).toMatch(/sé stesso/);
    expect(canConnect(withE, 'trigger:t1', 'trigger', 'start')).toMatch(/già collegato/);
    expect(canConnect(withE, 'start', 'next', 'trigger:t1')).toMatch(/solo a una sub-action/);
    expect(canConnect(withE, 'IF', 'next', 'E')).toBe('Il nodo ha già un predecessore');
  });
});

describe('operazioni dell’editor', () => {
  it('eliminazione: il successore prende il posto; un contenitore porta via i suoi rami; selezioni consecutive', () => {
    const { g } = small();
    const r1 = toTree(removeNodes(g, ['A']));
    expect(r1.ok && r1.action.subActions.map((n) => n.id)).toEqual(['IF', 'D']);
    const r2 = toTree(removeNodes(g, ['IF']));
    expect(r2.ok && r2.action.subActions.map((n) => n.id)).toEqual(['A', 'D']);
    const after = removeNodes(g, ['IF']);
    expect(after.nodes.some((n) => n.id === 'B' || n.id === 'C')).toBe(false);
    const r3 = toTree(removeNodes(g, ['A', 'IF']));
    expect(r3.ok && r3.action.subActions.map((n) => n.id)).toEqual(['D']);
    const r4 = toTree(removeNodes(g, ['IF', 'A']));
    expect(r4.ok && r4.action.subActions.map((n) => n.id)).toEqual(['D']);
    expect(removeNodes(g, ['start']).nodes.some((n) => n.id === 'start')).toBe(true);
  });

  it('inserimento in mezzo a una sequenza e nei rami; duplicazione della selezione con i collegamenti interni', () => {
    const { g } = small();
    const ins = insertNode(g, { id: 'N', type: 'core.delay', enabled: true, params: { ms: '5' }, position: { x: 0, y: 0 } }, 'A', 'next');
    const r = toTree(ins);
    expect(r.ok && r.action.subActions.map((n) => n.id)).toEqual(['A', 'N', 'IF', 'D']);
    const ins2 = insertNode(g, { id: 'G', type: 'logic.group', enabled: true, params: {}, position: { x: 0, y: 0 } }, 'IF', 'else');
    const r2 = toTree(ins2);
    expect(r2.ok && r2.action.subActions[1]!.elseChildren!.map((n) => n.id)).toEqual(['G', 'C']);
    expect(r2.ok && r2.action.subActions[1]!.elseChildren![0]!.children).toEqual([]);

    let k = 0;
    const { graph, map } = duplicateNodes(g, ['IF', 'B', 'C'], () => `copy${++k}`);
    expect(map.size).toBe(3);
    expect(graph.edges.filter((e) => e.source === map.get('IF')).map((e) => [e.port, e.target]).sort()).toEqual([['else', map.get('C')], ['then', map.get('B')]]);
    // La copia non è collegata al resto: il grafo segnala il nodo scollegato finché non lo inserisci.
    expect(validateGraph(graph).map((i) => i.nodeId)).toEqual([map.get('IF')]);
    const linked = connect(removeNodes(graph, []), 'D', 'next', map.get('IF')!);
    const r3 = toTree(linked);
    expect(r3.ok && r3.action.subActions.map((n) => n.id)).toEqual(['A', 'IF', 'D', map.get('IF')]);
  });
});
