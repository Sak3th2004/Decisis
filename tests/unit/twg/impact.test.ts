import { beforeEach, describe, expect, it } from 'vitest';
import { createVisibility, type Target } from '../../../src/actions/visibility';
import type { DecisionSource } from '../../../src/contracts';
import type { Db } from '../../../src/db/db';
import { DecisionsRepo } from '../../../src/db/decisions';
import { LinksRepo } from '../../../src/db/links';
import { SourcesRepo } from '../../../src/db/sources';
import { PARTIAL_NOTE } from '../../../src/twg/client';
import { getImpactGraph, MAX_NODES, type ImpactDeps, type ImpactGraph } from '../../../src/ui-api/impact';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';
import { connection, dataFetchingError, rateLimited, scriptedTwg, user, type Reply } from '../../fixtures/twg';

const OWNER = '5b10ac8d82e05b22cc7d4ef5';
const CLOUD = '7607d59e-650b-4c16-adcf-c19d17c915ac';

let db: FakeDb;
let visible: Set<string>;
const workItems = new Map<string, { id: string; summary: string; url: string }>();
const keyOf = (t: Target) => (t.kind === 'page' ? `page:${t.pageId}` : t.kind === 'issue' ? `issue:${t.issueKey}` : '');

let n = 0;
const page = (id: string): DecisionSource => ({
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: id,
  localId: `item-${++n}`,
  url: `https://example.atlassian.net/wiki/spaces/ENG/pages/${id}`,
  excerpt: 'Excerpt',
  authorAccountId: OWNER,
  capturedAt: '2026-11-20T10:00:00.000Z',
});

async function seed(
  sources: DecisionSource[],
  links: [string, 'CONFLICTS' | 'MENTIONS' | 'EXCEPTION' | 'IMPLEMENTS'][],
  owner: string | null = OWNER,
) {
  const d = await new DecisionsRepo(db).create(
    newDecision({ title: 'No new SOAP endpoints', ownerAccountId: owner }),
    OWNER,
  );
  for (const s of sources) await new SourcesRepo(db).upsert(d.id, s);
  for (const [key, relation] of links)
    await new LinksRepo(db).add({ decisionId: d.id, targetType: 'JIRA_ISSUE', targetRef: key, relation }, null);
  return d;
}

function deps(replies: Record<string, Reply | Reply[]>, over: Partial<ImpactDeps> = {}) {
  const fake = scriptedTwg(replies);
  const d: ImpactDeps = {
    db,
    visibility: createVisibility(async (t) => visible.has(keyOf(t))),
    twg: fake.twg,
    cloudId: CLOUD,
    registerPath: '/jira/apps/app/env',
    pageTitle: async (id) => (id === '100' ? 'Gateway policy' : null),
    readWorkItem: async (key) => (visible.has(`issue:${key}`) ? (workItems.get(key) ?? null) : null),
    ...over,
  };
  return { deps: d, calls: fake.calls };
}

const graphOf = (r: Awaited<ReturnType<typeof getImpactGraph>>): ImpactGraph => {
  if (!r.ok) throw new Error(r.error.code);
  return r.data;
};

beforeEach(() => {
  db = createFakeDb();
  visible = new Set(['page:100', 'issue:PAY-1']);
  workItems.clear();
  workItems.set('PAY-1', { id: '10001', summary: 'Invoice export', url: 'https://example.atlassian.net/browse/PAY-1' });
  workItems.set('PAY-2', { id: '10002', summary: 'Hidden', url: 'https://example.atlassian.net/browse/PAY-2' });
});

describe('getImpactGraph', () => {
  it('builds decision → page → people/teams and decision → work item → goal / PR / deployment', async () => {
    const d = await seed(
      [page('100')],
      [
        ['PAY-1', 'CONFLICTS'],
        ['PAY-2', 'MENTIONS'],
      ],
    );
    const { deps: dd, calls } = deps({
      precdnt_pageOwners: connection('confluencePageOwners', [user(OWNER, 'Ana Owner')]),
      precdnt_pageContributors: connection('confluencePageContributors', [user('u-2', 'Bo'), user(OWNER, 'Ana Owner')]),
      precdnt_userTeams: connection('atlassianUserInTeams', [
        { __typename: 'AtlassianTeam', id: 'ari:cloud:identity::team/t-1', displayName: 'Payments' },
      ]),
      precdnt_workItemGoals: connection('jiraWorkItemGoals', [
        {
          __typename: 'AtlassianGoal',
          id: 'ari:goal/1',
          name: 'Retire SOAP',
          url: 'https://home.atlassian.com/goal/1',
        },
      ]),
      // rate limited once, then the recorded page
      precdnt_workItemDeployments: [
        rateLimited,
        connection('jiraWorkItemLinkedExternalDeployments', [
          { __typename: 'ExternalDeployment', id: 'ari:dep/1', displayName: 'prod #42', url: 'javascript:alert(1)' },
        ]),
      ],
      precdnt_workItemPullRequests: connection('jiraWorkItemLinkedExternalPullRequests', [
        {
          __typename: 'ExternalPullRequest',
          id: 'ari:pr/7',
          displayName: 'Add invoice export',
          url: 'https://git/pr/7',
        },
      ]),
    });
    const g = graphOf(await getImpactGraph(dd, { decisionId: d.ref }));

    const ids = g.nodes.map((x) => `${x.type}:${x.label}`);
    expect(ids).toEqual(
      expect.arrayContaining([
        'decision:No new SOAP endpoints',
        'page:Gateway policy',
        'person:Ana Owner',
        'person:Bo',
        'team:Payments',
        'issue:PAY-1 Invoice export',
        'goal:Retire SOAP',
        'pullRequest:Add invoice export',
        'deployment:prod #42',
      ]),
    );
    expect(g.nodes).toHaveLength(9); // owner deduplicated, hidden work item left out
    expect(g.nodes.find((x) => x.type === 'decision')?.url).toBe(`/jira/apps/app/env/decision/${d.ref}`);
    expect(g.nodes.find((x) => x.type === 'deployment')?.url).toBeUndefined(); // only https links survive
    const root = `decision:${d.ref}`;
    expect(g.edges).toEqual(
      expect.arrayContaining([
        { from: root, to: 'page:100', relation: 'source' },
        { from: 'page:100', to: `person:${OWNER}`, relation: 'owner' },
        { from: 'page:100', to: 'person:u-2', relation: 'contributor' },
        { from: root, to: `person:${OWNER}`, relation: 'owner' },
        { from: `person:${OWNER}`, to: 'team:ari:cloud:identity::team/t-1', relation: 'memberOf' },
        { from: root, to: 'issue:PAY-1', relation: 'conflicts' },
        { from: 'issue:PAY-1', to: 'goal:ari:goal/1', relation: 'goal' },
        { from: 'issue:PAY-1', to: 'pullRequest:ari:pr/7', relation: 'pullRequest' },
        { from: 'issue:PAY-1', to: 'deployment:ari:dep/1', relation: 'deployment' },
      ]),
    );
    const nodeIds = new Set(g.nodes.map((x) => x.id));
    expect(g.edges.every((e) => nodeIds.has(e.from) && nodeIds.has(e.to))).toBe(true);
    expect(g.notes).toEqual([expect.stringMatching(/1 linked work item\(s\) are not shown/)]);
    expect(g.truncated).toBe(false);

    // ARIs: page and work item ARIs carry the site id; user ARIs use identity
    expect(calls.find((c) => c.op === 'precdnt_pageOwners')?.vars.id).toBe(`ari:cloud:confluence:${CLOUD}:page/100`);
    expect(calls.find((c) => c.op === 'precdnt_workItemGoals')?.vars.id).toBe(`ari:cloud:jira:${CLOUD}:issue/10001`);
    expect(calls.find((c) => c.op === 'precdnt_userTeams')?.vars.userId).toBe(`ari:cloud:identity::user/${OWNER}`);
    expect(calls.filter((c) => c.op === 'precdnt_workItemDeployments')).toHaveLength(2);
  });

  it('flags partial and empty hops in notes instead of saying none', async () => {
    const d = await seed([page('100')], [['PAY-1', 'IMPLEMENTS']]);
    const { deps: dd } = deps({
      precdnt_pageOwners: dataFetchingError,
      precdnt_workItemGoals: connection('jiraWorkItemGoals', [], true), // short page that claims more
    });
    const g = graphOf(await getImpactGraph(dd, { decisionId: d.ref }));
    expect(g.notes).toEqual(
      expect.arrayContaining([
        PARTIAL_NOTE,
        'Teamwork Graph results were truncated.',
        expect.stringMatching(/no teams for the decision owner/),
        expect.stringMatching(/no goals, pull requests or deployments/),
      ]),
    );
    // owners failed, so "no owners or contributors" is not claimed
    expect(g.notes.some((x) => /no owners or contributors/.test(x))).toBe(false);
  });

  it('says what is missing when the graph is empty around the decision', async () => {
    const d = await seed([page('100')], [], null);
    const { deps: dd, calls } = deps({}, { cloudId: null });
    const g = graphOf(await getImpactGraph(dd, { decisionId: d.ref }));
    expect(calls).toHaveLength(0);
    expect(g.nodes.map((x) => x.type)).toEqual(['decision', 'page']);
    expect(g.notes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/without a site id/),
        expect.stringMatching(/no recorded owner/),
        'No work items are linked to this decision yet.',
      ]),
    );
  });

  it('lists empty Teamwork Graph answers for pages', async () => {
    const d = await seed([page('100')], []);
    const g = graphOf(await getImpactGraph(deps({}).deps, { decisionId: d.ref }));
    expect(g.notes).toEqual(expect.arrayContaining([expect.stringMatching(/no owners or contributors/)]));
  });

  it('caps the graph at 150 nodes', async () => {
    visible = new Set(['page:100', 'page:101', 'page:102']);
    const d = await seed([page('100'), page('101'), page('102')], []);
    const people = (prefix: string) => Array.from({ length: 25 }, (_, i) => user(`${prefix}-${i}`, `${prefix} ${i}`));
    let batch = 0;
    const { deps: dd } = deps({
      precdnt_pageOwners: [0, 1, 2].map(() => connection('confluencePageOwners', people(`o${batch++}`))),
      precdnt_pageContributors: [0, 1, 2].map(() => connection('confluencePageContributors', people(`c${batch++}`))),
    });
    const g = graphOf(await getImpactGraph(dd, { decisionId: d.ref }));
    expect(g.nodes).toHaveLength(MAX_NODES);
    expect(g.truncated).toBe(true);
    expect(g.notes).toEqual(expect.arrayContaining([`The graph shows the first ${MAX_NODES} items.`]));
    const nodeIds = new Set(g.nodes.map((x) => x.id));
    expect(g.edges.every((e) => nodeIds.has(e.from) && nodeIds.has(e.to))).toBe(true);
  });

  it('stops expanding work items when the time budget is spent', async () => {
    const d = await seed([page('100')], [['PAY-1', 'EXCEPTION']]);
    const { deps: dd, calls } = deps({}, { budgetMs: 0 });
    const g = graphOf(await getImpactGraph(dd, { decisionId: d.ref }));
    expect(calls.some((c) => c.op === 'precdnt_workItemGoals')).toBe(false);
    expect(g.notes).toEqual(expect.arrayContaining([expect.stringMatching(/for 0 of 1 work items \(time limit\)/)]));
    expect(g.edges).toEqual(expect.arrayContaining([expect.objectContaining({ relation: 'exception' })]));
  });

  it('rejects bad input, hides decisions the caller cannot view and reports storage failures', async () => {
    expect(await getImpactGraph(deps({}).deps, { decisionId: 'nope' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    expect(await getImpactGraph(deps({}).deps, { decisionId: 'DEC-404' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    const d = await seed([page('900')], []);
    expect(await getImpactGraph(deps({}).deps, { decisionId: d.ref })).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    const broken: Db = {
      query: async () => {
        throw new Error('boom');
      },
      exec: async () => ({ affectedRows: 0 }),
    };
    expect(await getImpactGraph(deps({}, { db: broken }).deps, { decisionId: d.ref })).toMatchObject({
      error: { code: 'IMPACT_FAILED' },
    });
  });
});
