// Impact Graph layout/mapping and the "My work" view model (pure modules of the Custom UI).
import { describe, expect, it } from 'vitest';
import type { MyWorkDecisions } from '../../../src/actions/mywork';
import type { ImpactGraph } from '../../../src/ui-api/impact';
import {
  MAX_NODES,
  decisionRef,
  layout,
  neighbours,
  prepare,
  shapePath,
  styleOf,
} from '../../../static/register/src/graph';
import { asMyWork, groupByDecision, type MyWorkView } from '../../../static/register/src/mywork';

const node = (id: string, type = 'issue') => ({ id, type, label: id });
const edge = (from: string, to: string) => ({ from, to, relation: 'implements' });

describe('impact graph mapping', () => {
  it('gives every known node type a distinct shape/colour pair and falls back for unknown types', () => {
    const types = ['decision', 'page', 'issue', 'person', 'team', 'goal', 'pullRequest', 'deployment'];
    const keys = new Set(types.map((t) => `${styleOf(t).shape}|${styleOf(t).color}`));
    expect(keys.size).toBe(types.length);
    expect(styleOf('nope').shape).toBe('circle');
    for (const s of ['circle', 'square', 'diamond', 'triangle', 'hexagon'] as const)
      expect(shapePath(s, 10)).toMatch(/^M.*Z$/);
  });

  it('finds neighbours in both edge directions, never the node itself', () => {
    const edges = [edge('a', 'b'), edge('c', 'a'), edge('a', 'a'), edge('x', 'y')];
    expect([...neighbours(edges, 'a')].sort()).toEqual(['b', 'c']);
    expect(neighbours(edges, 'missing').size).toBe(0);
  });

  it('reads decision references from node ids only', () => {
    expect(decisionRef(node('decision:dec-12', 'decision'))).toBe('DEC-12');
    expect(decisionRef(node('issue:ABC-1'))).toBeNull();
  });

  it('caps at 150 nodes, keeps the root and drops edges to removed nodes', () => {
    const many = Array.from({ length: 400 }, (_, i) => node(`n${i}`));
    const g = {
      nodes: [...many, node('root', 'decision')],
      edges: [edge('root', 'n0'), edge('root', 'n399')],
      truncated: true,
      notes: [],
    };
    const p = prepare(g, 'root');
    expect(p.nodes).toHaveLength(MAX_NODES);
    expect(p.nodes[0]?.id).toBe('root');
    expect(p.edges).toEqual([edge('root', 'n0')]);
    expect(prepare({ ...g, nodes: many }, 'root').rootId).toBeNull();
  });

  it('lays out 0, 1 and 150 nodes in bounded time with the root pinned at the origin', () => {
    expect(layout([], [], null)).toEqual([]);
    expect(layout([node('r', 'decision')], [], 'r')).toEqual([{ id: 'r', x: 0, y: 0 }]);
    const nodes = Array.from({ length: 150 }, (_, i) => node(i ? `n${i}` : 'r'));
    const edges = nodes.slice(1).map((n) => edge('r', n.id));
    const placed = layout(nodes, edges, 'r');
    expect(placed).toHaveLength(150);
    expect(placed[0]).toEqual({ id: 'r', x: 0, y: 0 });
    expect(placed.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    expect(layout(nodes, edges, 'r', 5)).not.toEqual(placed); // tick count is honoured
  });

  it('keeps the UI graph type assignable from the backend graph', () => {
    const g: ImpactGraph = { nodes: [], edges: [], truncated: false, notes: [] };
    expect(prepare(g, 'x').nodes).toEqual([]);
  });
});

describe('my work view model', () => {
  const f = (decisionId: string, verdict = 'RELATED') => ({ decisionId, title: `${decisionId} title`, verdict });
  const item = (issueKey: string, findings = [f('DEC-1')], openConflicts: ReturnType<typeof f>[] = []) => ({
    issueKey,
    summary: `${issueKey} summary`,
    url: null,
    findings,
    openConflicts,
  });

  it('groups work items under each decision, conflicts first, without duplicates', () => {
    const data: MyWorkView = {
      checked: 3,
      notes: [],
      items: [item('A-1', [f('DEC-1'), f('DEC-2', 'CONFLICT')]), item('A-2', [f('DEC-1')], [f('DEC-1')])],
    };
    const rows = groupByDecision(data);
    expect(rows.map((r) => r.decisionId)).toEqual(['DEC-1', 'DEC-2']);
    expect(rows[0]).toMatchObject({ conflict: true });
    expect(rows[0]?.workItems.map((w) => w.issueKey)).toEqual(['A-1', 'A-2']);
    expect(rows[1]?.workItems).toHaveLength(1);
    expect(groupByDecision({ items: [], checked: 0, notes: [] })).toEqual([]);
  });

  it('validates the resolver payload and stays assignable from the backend type', () => {
    expect(asMyWork(null)).toBeNull();
    expect(asMyWork({ items: 'x' })).toBeNull();
    const ok = asMyWork({
      items: [{ issueKey: 'A-1', findings: [{ decisionId: 'DEC-1', title: 't' }, 5] }, null],
      notes: ['n', 1],
    });
    expect(ok?.items).toHaveLength(1);
    expect(ok?.items[0]?.findings).toHaveLength(1);
    expect(ok).toMatchObject({ checked: 1, notes: ['n'] });
    const backend: MyWorkDecisions = { items: [], checked: 0, notes: [] };
    expect(groupByDecision(backend)).toEqual([]);
  });
});
