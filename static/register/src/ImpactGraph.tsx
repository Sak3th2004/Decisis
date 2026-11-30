/// <reference lib="dom" />
import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { router } from '@forge/bridge';
import { S } from '../../../src/frontend/strings';
import type { ImpactGraphView } from '../../../src/ui-api/types';
import {
  MAX_NODES,
  NODE_R,
  decisionRef,
  layout,
  neighbours,
  prepare,
  shapePath,
  styleOf,
  type GraphNode,
} from './graph';
import { NavContext } from './ui';

const VIEW = { w: 800, h: 520 };
const MIN_K = 0.4;
const MAX_K = 4;
const IDENTITY = { x: 0, y: 0, k: 1 };

/** Force-directed SVG graph. The layout is computed once (bounded ticks) and never animated. */
export default function ImpactGraph({ graph, rootId }: { graph: ImpactGraphView; rootId: string }) {
  const go = useContext(NavContext);
  const { nodes, edges, root } = useMemo(() => {
    const p = prepare(graph, rootId);
    return { nodes: p.nodes, edges: p.edges, root: p.rootId };
  }, [graph, rootId]);
  const pos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    for (const p of layout(nodes, edges, root)) m.set(p.id, p);
    return m;
  }, [nodes, edges, root]);
  const [active, setActive] = useState<string | null>(null);
  const [t, setT] = useState(IDENTITY);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const svg = useRef<SVGSVGElement>(null);

  // wheel zoom needs a non-passive listener so the page does not scroll at the same time
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const f = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setT((c) => ({ ...c, k: Math.min(MAX_K, Math.max(MIN_K, c.k * f)) }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const near = useMemo(() => (active ? neighbours(edges, active) : null), [edges, active]);
  const dim = (id: string) => !!active && id !== active && !near?.has(id);
  const open = (n: GraphNode) => {
    const ref = decisionRef(n);
    if (n.id === root) return;
    if (ref) go({ view: 'decision', ref });
    else if (n.url) void router.open(n.url).catch(() => undefined);
  };
  const onKey = (n: GraphNode) => (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open(n);
    }
  };
  const types = [...new Set(nodes.map((n) => n.type))];
  const relations = [...new Set(edges.map((e) => e.relation))];
  const typeName = (type: string) => S.detail.impactTypes[type] ?? type;

  return (
    <figure className="graph">
      <p className="muted small">
        {S.detail.graphHelp}
        {nodes.length >= MAX_NODES && ` ${S.detail.impactTruncated}`}
      </p>
      <button type="button" className="subtle" onClick={() => setT(IDENTITY)}>
        {S.detail.resetView}
      </button>
      <svg
        ref={svg}
        className="graph-svg"
        viewBox={`${-VIEW.w / 2} ${-VIEW.h / 2} ${VIEW.w} ${VIEW.h}`}
        role="group"
        aria-label={S.detail.graphLabel(Math.max(0, nodes.length - 1))}
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget && !(e.target as Element).classList.contains('graph-bg')) return;
          drag.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const scale = VIEW.w / e.currentTarget.getBoundingClientRect().width;
          const dx = (e.clientX - d.x) * scale;
          const dy = (e.clientY - d.y) * scale;
          drag.current = { x: e.clientX, y: e.clientY };
          setT((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
      >
        <rect className="graph-bg" x={-VIEW.w / 2} y={-VIEW.h / 2} width={VIEW.w} height={VIEW.h} />
        <g transform={`translate(${t.x} ${t.y}) scale(${t.k})`}>
          {edges.map((e, i) => {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) return null;
            const hot = !!active && (e.from === active || e.to === active);
            return (
              <g key={i} className={hot ? 'edge hot' : 'edge'} opacity={active && !hot ? 0.15 : 1}>
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
                {hot && (
                  <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2} textAnchor="middle" className="edge-label">
                    {S.detail.relations[e.relation] ?? e.relation}
                  </text>
                )}
              </g>
            );
          })}
          {nodes.map((n) => {
            const p = pos.get(n.id);
            if (!p) return null;
            const st = styleOf(n.type);
            const isRoot = n.id === root;
            const actionable = !isRoot && (!!decisionRef(n) || !!n.url);
            return (
              <g
                key={n.id}
                className={`gnode${active === n.id ? ' active' : ''}`}
                transform={`translate(${p.x} ${p.y})`}
                opacity={dim(n.id) ? 0.25 : 1}
                tabIndex={0}
                role={actionable ? 'link' : 'img'}
                aria-label={S.detail.nodeLabel(typeName(n.type), n.label)}
                onMouseEnter={() => setActive(n.id)}
                onMouseLeave={() => setActive(null)}
                onFocus={() => setActive(n.id)}
                onBlur={() => setActive(null)}
                onClick={() => open(n)}
                onKeyDown={onKey(n)}
              >
                <path d={shapePath(st.shape, isRoot ? NODE_R * 1.5 : NODE_R)} fill={st.color} className="gshape" />
                <text y={NODE_R * (isRoot ? 1.5 : 1) + 12} textAnchor="middle" className="glabel">
                  {n.label.length > 28 ? `${n.label.slice(0, 27)}…` : n.label}
                </text>
                <title>{n.label}</title>
              </g>
            );
          })}
        </g>
      </svg>
      <figcaption className="graph-legend">
        {types.map((type) => {
          const st = styleOf(type);
          return (
            <span key={type} className="legend-item">
              <svg width="18" height="18" viewBox="-12 -12 24 24" aria-hidden="true">
                <path d={shapePath(st.shape, 10)} fill={st.color} />
              </svg>
              {typeName(type)}
            </span>
          );
        })}
        {relations.length > 0 && (
          <span className="muted small">{relations.map((r) => S.detail.relations[r] ?? r).join(' · ')}</span>
        )}
      </figcaption>
    </figure>
  );
}
