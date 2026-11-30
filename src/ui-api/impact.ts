// Impact graph data (resolver getImpactGraph): a decision, the sources the caller can view, the people and teams
// around it, the work items linked to it and their goals, pull requests and deployments. Product reads and
// Teamwork Graph both run as the calling user. Missing or partial data is reported in notes, never as "none".
import { GetDecisionInput, err, ok, type ResolverResult } from '../contracts';
import { CALL_TIMEOUT_MS, withTimeout } from '../actions/limits';
import { targetOf, type Visibility } from '../actions/visibility';
import type { Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
import { LinksRepo } from '../db/links';
import { log } from '../platform/log';
import { issueAri, pageAri, userAri, type createTwg } from '../twg/client';
import {
  PAGE_CONTRIBUTORS,
  PAGE_OWNERS,
  USER_TEAMS,
  WORK_ITEM_DEPLOYMENTS,
  WORK_ITEM_GOALS,
  WORK_ITEM_PULL_REQUESTS,
  type LinkedNode,
  type TeamNode,
  type UserNode,
} from '../twg/queries';

export type ImpactNodeType = 'decision' | 'page' | 'issue' | 'person' | 'team' | 'goal' | 'pullRequest' | 'deployment';
export type ImpactRelation =
  | 'source'
  | 'implements'
  | 'conflicts'
  | 'exception'
  | 'mentions'
  | 'owner'
  | 'contributor'
  | 'memberOf'
  | 'goal'
  | 'pullRequest'
  | 'deployment';
export interface ImpactNode {
  /** stable, unique within the graph: `<type>:<product id or ARI>` */
  id: string;
  type: ImpactNodeType;
  label: string;
  /** absolute https URL, or site-relative for the decision (Register deep link) */
  url?: string;
}
export interface ImpactEdge {
  from: string;
  to: string;
  relation: ImpactRelation;
}
export interface ImpactGraph {
  nodes: ImpactNode[];
  edges: ImpactEdge[];
  /** true when the node cap cut the graph */
  truncated: boolean;
  notes: string[];
}

export interface ImpactDeps {
  db: Db;
  /** per-invocation source visibility for the caller */
  visibility: Visibility;
  twg: ReturnType<typeof createTwg>;
  /** site id from the resolver context; Teamwork Graph page / work item lookups need it */
  cloudId: string | null;
  registerPath: string;
  /** page title as the caller sees it; null when unknown */
  pageTitle: (pageId: string) => Promise<string | null>;
  /** numeric id, summary and browse URL as the caller sees the work item; null when missing or not visible */
  readWorkItem: (issueKey: string) => Promise<{ id: string; summary: string; url: string } | null>;
  budgetMs?: number;
}

export const MAX_NODES = 150;
const MAX_PAGES = 3;
const MAX_TEAMS = 3;
const MAX_ISSUES = 10;
const BUDGET_MS = 15_000;
const SLOW_NOTE = 'Teamwork Graph did not answer in time, so some people, goals or pull requests may be missing.';

const https = (u: string | null | undefined) => (u && /^https:\/\//i.test(u) ? { url: u } : {});

function createGraph() {
  const nodes = new Map<string, ImpactNode>();
  const edges: ImpactEdge[] = [];
  const seen = new Set<string>();
  let truncated = false;
  return {
    add(node: ImpactNode): boolean {
      if (nodes.has(node.id)) return true;
      if (nodes.size >= MAX_NODES) {
        truncated = true;
        return false;
      }
      nodes.set(node.id, node);
      return true;
    },
    /** Adds `node` (once) and an edge to it; false when the node cap is reached. */
    link(from: string, node: ImpactNode, relation: ImpactRelation): boolean {
      if (!this.add(node)) return false;
      const key = `${from}|${node.id}|${relation}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push({ from, to: node.id, relation });
      }
      return true;
    },
    done: (notes: string[]): ImpactGraph => ({ nodes: [...nodes.values()], edges, truncated, notes }),
  };
}

export async function getImpactGraph(deps: ImpactDeps, raw: unknown): Promise<ResolverResult<ImpactGraph>> {
  const input = GetDecisionInput.safeParse(raw);
  if (!input.success) return err('INVALID_INPUT', input.error.issues[0]?.message ?? 'Invalid input');
  const started = Date.now();
  try {
    const graph = await build(deps, input.data.decisionId, started + (deps.budgetMs ?? BUDGET_MS));
    if (!graph) return err('NOT_FOUND', 'Decision not found, or you cannot view any of its sources.');
    log.info('ui.impact', { nodes: graph.nodes.length, edges: graph.edges.length, ms: Date.now() - started });
    return ok(graph);
  } catch (e) {
    log.error('ui.impact.failed', { message: e instanceof Error ? e.message : String(e) });
    return err('IMPACT_FAILED', 'Could not build the impact graph.');
  }
}

async function build(deps: ImpactDeps, ref: string, deadline: number): Promise<ImpactGraph | null> {
  const repo = new DecisionsRepo(deps.db);
  const row = await repo.getByRef(ref);
  const record = row ? await repo.getRecord(row.id) : null;
  const sources = record ? await deps.visibility.visibleSources(record.sources) : [];
  if (!record || sources.length === 0) return null;

  const g = createGraph();
  const notes: string[] = [];
  const root = `decision:${record.ref}`;
  g.add({ id: root, type: 'decision', label: record.title, url: `${deps.registerPath}/decision/${record.ref}` });
  const run = <N>(op: string, field: string, query: string, vars: Record<string, unknown>) =>
    withTimeout(deps.twg.all<N>(op, field, query, vars, 1), CALL_TIMEOUT_MS, {
      nodes: [] as N[],
      complete: false,
      notes: [SLOW_NOTE],
    });

  // Hop 1: sources. Pages by page id; work items join the linked work items below.
  const pages = new Map<string, string>();
  const issues = new Map<string, Set<ImpactRelation>>();
  const relate = (key: string, rel: ImpactRelation) => issues.set(key, (issues.get(key) ?? new Set()).add(rel));
  for (const s of sources) {
    const t = targetOf(s);
    if (t?.kind === 'page' && !pages.has(t.pageId)) pages.set(t.pageId, s.url);
    else if (t && t.kind !== 'page') relate(t.issueKey, 'source');
  }
  const pageIds = [...pages.keys()].slice(0, MAX_PAGES);
  if (pages.size > pageIds.length) notes.push(`Showing ${pageIds.length} of ${pages.size} source pages.`);
  const titles = await Promise.all(pageIds.map((id) => deps.pageTitle(id).catch(() => null)));
  pageIds.forEach((id, i) =>
    g.link(
      root,
      { id: `page:${id}`, type: 'page', label: titles[i] || 'Confluence page', ...https(pages.get(id)) },
      'source',
    ),
  );

  // Hop 2: page owners and contributors, the decision owner and their teams (Teamwork Graph, as the caller).
  const { cloudId } = deps;
  if (pageIds.length && !cloudId) notes.push('Page owners and contributors could not be looked up without a site id.');
  const ari = (id: string) => ({ id: pageAri(cloudId!, id) });
  const owner = record.ownerAccountId;
  const [owners, contributors, teams] = await Promise.all([
    Promise.all(
      (cloudId ? pageIds : []).map((id) => run<UserNode>('pageOwners', 'confluencePageOwners', PAGE_OWNERS, ari(id))),
    ),
    Promise.all(
      (cloudId ? pageIds : []).map((id) =>
        run<UserNode>('pageContributors', 'confluencePageContributors', PAGE_CONTRIBUTORS, ari(id)),
      ),
    ),
    owner ? run<TeamNode>('userTeams', 'atlassianUserInTeams', USER_TEAMS, { userId: userAri(owner) }) : null,
  ]);
  const names = new Map<string, string>();
  for (const n of [...owners, ...contributors].flatMap((r) => r.nodes))
    if (n.accountId && n.name) names.set(n.accountId, n.name);
  const person = (accountId: string, fallback: string): ImpactNode => ({
    id: `person:${accountId}`,
    type: 'person',
    label: names.get(accountId) ?? fallback,
  });
  let people = 0;
  const addPeople = (pageId: string, r: { nodes: UserNode[] }, rel: 'owner' | 'contributor') => {
    for (const n of r.nodes)
      if (
        n.__typename === 'AtlassianUser' &&
        n.accountId &&
        g.link(`page:${pageId}`, person(n.accountId, 'Person'), rel)
      )
        people++;
  };
  pageIds.forEach((id, i) => owners[i] && addPeople(id, owners[i], 'owner'));
  pageIds.forEach((id, i) => contributors[i] && addPeople(id, contributors[i], 'contributor'));
  if (owner) {
    const ownerNode = person(owner, 'Decision owner');
    g.link(root, ownerNode, 'owner');
    const teamNodes = (teams?.nodes ?? []).filter((t) => t.__typename === 'AtlassianTeam' && t.id);
    for (const t of teamNodes.slice(0, MAX_TEAMS))
      g.link(ownerNode.id, { id: `team:${t.id}`, type: 'team', label: t.displayName || 'Team' }, 'memberOf');
    if (teamNodes.length > MAX_TEAMS) notes.push(`Showing ${MAX_TEAMS} of the owner's ${teamNodes.length} teams.`);
    if (teams?.complete && teamNodes.length === 0)
      notes.push('Teamwork Graph lists no teams for the decision owner, or you cannot view them.');
  } else notes.push('This decision has no recorded owner, so owner teams are not shown.');
  if (cloudId && pageIds.length && people === 0 && [...owners, ...contributors].every((r) => r.complete))
    notes.push('Teamwork Graph lists no owners or contributors for the source pages, or you cannot view them.');
  for (const r of [...owners, ...contributors, ...(teams ? [teams] : [])]) notes.push(...r.notes);

  // Hop 3: work items linked to the decision, checked as the caller.
  for (const l of await new LinksRepo(deps.db).listByDecision(record.id))
    if (l.targetType === 'JIRA_ISSUE' && l.relation !== 'SOURCE')
      relate(l.targetRef, l.relation.toLowerCase() as ImpactRelation);
  const keys = [...issues.keys()].slice(0, MAX_ISSUES);
  if (issues.size > keys.length) notes.push(`Showing ${keys.length} of ${issues.size} linked work items.`);
  if (keys.length === 0) notes.push('No work items are linked to this decision yet.');
  const items = await Promise.all(
    keys.map((k) =>
      withTimeout(
        deps.readWorkItem(k).catch(() => null),
        CALL_TIMEOUT_MS,
        null,
      ),
    ),
  );
  const shown: { key: string; id: string }[] = [];
  keys.forEach((key, i) => {
    const w = items[i];
    if (!w) return;
    const node: ImpactNode = {
      id: `issue:${key}`,
      type: 'issue',
      label: `${key} ${w.summary}`.trim(),
      ...https(w.url),
    };
    for (const rel of issues.get(key)!) g.link(root, node, rel);
    shown.push({ key, id: w.id });
  });
  const hidden = keys.length - shown.length;
  if (hidden) notes.push(`${hidden} linked work item(s) are not shown because you cannot view them.`);

  // Hop 4: goals, pull requests and deployments of those work items, one work item at a time (3 queries in flight).
  if (shown.length && !cloudId)
    notes.push('Goals, pull requests and deployments could not be looked up without a site id.');
  let linked = 0;
  let expanded = 0;
  const hops = [
    ['workItemGoals', 'jiraWorkItemGoals', WORK_ITEM_GOALS, 'goal', 'AtlassianGoal', 'Goal'],
    [
      'workItemPullRequests',
      'jiraWorkItemLinkedExternalPullRequests',
      WORK_ITEM_PULL_REQUESTS,
      'pullRequest',
      'ExternalPullRequest',
      'Pull request',
    ],
    [
      'workItemDeployments',
      'jiraWorkItemLinkedExternalDeployments',
      WORK_ITEM_DEPLOYMENTS,
      'deployment',
      'ExternalDeployment',
      'Deployment',
    ],
  ] as const;
  for (const w of cloudId ? shown : []) {
    if (Date.now() >= deadline) {
      notes.push(
        `Goals, pull requests and deployments were looked up for ${expanded} of ${shown.length} work items (time limit).`,
      );
      break;
    }
    const vars = { id: issueAri(cloudId!, w.id) };
    const results = await Promise.all(hops.map(([op, field, query]) => run<LinkedNode>(op, field, query, vars)));
    hops.forEach(([, , , type, typename, fallback], i) => {
      const r = results[i]!;
      notes.push(...r.notes);
      for (const n of r.nodes) {
        if (n.__typename !== typename || !n.id) continue;
        const label = n.name || n.displayName || fallback;
        if (g.link(`issue:${w.key}`, { id: `${type}:${n.id}`, type, label, ...https(n.url) }, type)) linked++;
      }
    });
    expanded++;
  }
  if (cloudId && expanded && linked === 0)
    notes.push(
      'Teamwork Graph lists no goals, pull requests or deployments for these work items, or you cannot view them.',
    );

  const graph = g.done([]);
  if (graph.truncated) notes.push(`The graph shows the first ${MAX_NODES} items.`);
  graph.notes = [...new Set([...notes, ...deps.visibility.notes()])];
  return graph;
}
