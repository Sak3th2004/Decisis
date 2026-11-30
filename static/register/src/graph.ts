// Impact Graph: pure mapping and layout code (no DOM), so it can be unit-tested.
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3-force';
import type { ImpactGraphView } from '../../../src/ui-api/types';

export type GraphNode = ImpactGraphView['nodes'][number];
export type GraphEdge = ImpactGraphView['edges'][number];
export type Shape = 'circle' | 'square' | 'diamond' | 'triangle' | 'hexagon';
export interface NodeStyle {
  shape: Shape;
  /** Atlaskit chart token with a light fallback; the shape also differs per type, so colour is never the only cue */
  color: string;
}

export const MAX_NODES = 150;
export const MAX_TICKS = 300;
export const NODE_R = 11;

const STYLES: Record<string, NodeStyle> = {
  decision: { shape: 'diamond', color: 'var(--ds-chart-blue-bold, #1d7afc)' },
  page: { shape: 'square', color: 'var(--ds-chart-teal-bold, #2898bd)' },
  issue: { shape: 'circle', color: 'var(--ds-chart-green-bold, #4bce97)' },
  person: { shape: 'circle', color: 'var(--ds-chart-orange-bold, #fca700)' },
  team: { shape: 'hexagon', color: 'var(--ds-chart-purple-bold, #9f8fef)' },
  goal: { shape: 'triangle', color: 'var(--ds-chart-magenta-bold, #e774bb)' },
  pullRequest: { shape: 'square', color: 'var(--ds-chart-red-bold, #f87168)' },
  deployment: { shape: 'hexagon', color: 'var(--ds-chart-gray-bold, #8590a2)' },
};
const FALLBACK: NodeStyle = { shape: 'circle', color: 'var(--ds-chart-gray-bold, #8590a2)' };
export const styleOf = (type: string): NodeStyle => STYLES[type] ?? FALLBACK;

/** SVG path of a shape centred on (0,0) with radius r. */
export function shapePath(shape: Shape, r: number): string {
  const poly = (n: number, rot: number) =>
    Array.from({ length: n }, (_, i) => {
      const a = rot + (2 * Math.PI * i) / n;
      return `${i ? 'L' : 'M'}${(r * Math.cos(a)).toFixed(1)},${(r * Math.sin(a)).toFixed(1)}`;
    }).join('') + 'Z';
  switch (shape) {
    case 'square':
      return `M${-r * 0.85},${-r * 0.85}H${r * 0.85}V${r * 0.85}H${-r * 0.85}Z`;
    case 'diamond':
      return poly(4, 0);
    case 'triangle':
      return poly(3, -Math.PI / 2);
    case 'hexagon':
      return poly(6, 0);
    default:
      return `M${-r},0a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`;
  }
}

/** Ids that share an edge with `id` (excluding itself). */
export function neighbours(edges: readonly GraphEdge[], id: string): Set<string> {
  const out = new Set<string>();
  for (const e of edges) {
    if (e.from === id) out.add(e.to);
    else if (e.to === id) out.add(e.from);
  }
  out.delete(id);
  return out;
}

/** Decision reference (DEC-n) of a decision node, or null for any other node. */
export const decisionRef = (n: GraphNode): string | null =>
  /^decision:(DEC-\d+)$/i.exec(n.id)?.[1]?.toUpperCase() ?? null;

/** Nodes capped at MAX_NODES (the root always kept) and only the edges between kept nodes. */
export function prepare(graph: ImpactGraphView, rootId: string) {
  const root = graph.nodes.filter((n) => n.id === rootId);
  const nodes = [...root, ...graph.nodes.filter((n) => n.id !== rootId)].slice(0, MAX_NODES);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  return { nodes, edges, rootId: ids.has(rootId) ? rootId : null };
}

export interface Placed {
  id: string;
  x: number;
  y: number;
}

/** Runs the force simulation synchronously for a bounded number of ticks, then stops. The root is pinned at (0,0). */
export function layout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  rootId: string | null,
  ticks = MAX_TICKS,
): Placed[] {
  type Sim = { id: string; x?: number; y?: number; fx?: number | null; fy?: number | null };
  const sim: Sim[] = nodes.map((n) => (n.id === rootId ? { id: n.id, x: 0, y: 0, fx: 0, fy: 0 } : { id: n.id }));
  const links = edges.map((e) => ({ source: e.from, target: e.to }));
  const s = forceSimulation(sim)
    .force(
      'link',
      forceLink<Sim, { source: string; target: string }>(links)
        .id((d) => d.id)
        .distance(90),
    )
    .force('charge', forceManyBody().strength(-160))
    .force('collide', forceCollide(NODE_R + 6))
    .force('center', forceCenter(0, 0))
    .stop();
  const n = Math.max(0, Math.min(ticks, MAX_TICKS));
  for (let i = 0; i < n; i++) s.tick();
  return sim.map((d) => ({ id: d.id, x: d.x ?? 0, y: d.y ?? 0 }));
}
