// Contract tests for every Rovo action / MCP tool, through the router, on the in-memory DB with fake
// visibility and Teamwork Graph. Payloads follow the documented Forge action shape: inputs + context.moduleKey.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeAction, normalizeInputs, type RouterDeps } from '../../../src/actions/router';
import { EMPTY_TWG_NOTE } from '../../../src/actions/stakeholders';
import type { Probe, Target } from '../../../src/actions/visibility';
import {
  DecisionStakeholdersOutput,
  DecisionSummary,
  DecisionTimelineOutput,
  ExceptionEntry,
  SearchDecisionsOutput,
  type DecisionSource,
} from '../../../src/contracts';
import type { Db } from '../../../src/db/db';
import { ConflictsRepo } from '../../../src/db/conflicts';
import { DecisionsRepo } from '../../../src/db/decisions';
import { workItemHash } from '../../../src/guard/pipeline';
import { EventsRepo } from '../../../src/db/events';
import { SourcesRepo } from '../../../src/db/sources';
import { indexDecision } from '../../../src/retrieval/indexer';
import { createTwg, PARTIAL_NOTE, type TwgRequest } from '../../../src/twg/client';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

const OWNER = '5b10ac8d82e05b22cc7d4ef5';
const CLOUD = '7607d59e-650b-4c16-adcf-c19d17c915ac';

let db: FakeDb;
let visible: Set<string>;
let probed: Target[];
const keyOf = (t: Target) =>
  t.kind === 'page' ? `page:${t.pageId}` : t.kind === 'issue' ? `issue:${t.issueKey}` : `comment:${t.commentId}`;
const probe: Probe = async (t) => {
  probed.push(t);
  return visible.has(keyOf(t));
};

type TwgReplies = Record<string, { status: number; body: unknown } | undefined>;
const twgCalls: { op: string; vars: Record<string, unknown> }[] = [];
const fakeTwg = (replies: TwgReplies) => {
  const request: TwgRequest = async (_q, vars, op) => {
    twgCalls.push({ op, vars });
    const r = replies[op] ?? { status: 200, body: { data: {} } };
    return { status: r.status, json: async () => r.body };
  };
  return () => createTwg(request, async () => {});
};

const workItems = new Map<string, { text: string; project: string | null; labels: string[] }>();
const deps = (over: Partial<RouterDeps> = {}): RouterDeps => ({
  db,
  probe,
  twg: fakeTwg({}),
  adjudicate: null,
  readIssue: async (key) => workItems.get(key) ?? null,
  ...over,
});
const call = (moduleKey: string, inputs: Record<string, unknown>, d: RouterDeps = deps()) =>
  routeAction({ ...inputs, context: { moduleKey, cloudId: CLOUD } }, d) as Promise<Record<string, unknown>>;

// each call is a distinct decision item: sources are unique per (type, ref, localId)
let item = 0;
const page = (id: string): DecisionSource => ({
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: id,
  localId: `item-${++item}`,
  url: `https://example.atlassian.net/wiki/spaces/ENG/pages/${id}`,
  excerpt: 'Excerpt',
  authorAccountId: OWNER,
  capturedAt: '2026-11-20T10:00:00.000Z',
});
const issue = (key: string): DecisionSource => ({
  sourceType: 'JIRA_DESCRIPTION',
  productRef: key,
  localId: `item-${++item}`,
  url: `https://example.atlassian.net/browse/${key}`,
  excerpt: 'Excerpt',
  authorAccountId: null,
  capturedAt: '2026-11-20T10:00:00.000Z',
});

async function seed(statement: string, sources: DecisionSource[], over: Parameters<typeof newDecision>[0] = {}) {
  const d = await new DecisionsRepo(db).create(
    newDecision({ title: statement.slice(0, 60), statement, ownerAccountId: OWNER, ...over }),
    OWNER,
  );
  for (const s of sources) await new SourcesRepo(db).upsert(d.id, s);
  await indexDecision(db, d.id);
  return d;
}

beforeEach(() => {
  db = createFakeDb();
  workItems.clear();
  visible = new Set(['page:100', 'issue:PAY-1']);
  probed = [];
  twgCalls.length = 0;
});

describe('router', () => {
  it('reads the action key from payload.context.moduleKey', async () => {
    expect(await routeAction({ query: 'x' }, deps())).toEqual({
      error: { code: 'UNKNOWN_ACTION', message: expect.any(String) },
    });
    expect(await call('delete-everything', {})).toMatchObject({ error: { code: 'UNKNOWN_ACTION' } });
    expect(await routeAction(null, deps())).toMatchObject({ error: { code: 'UNKNOWN_ACTION' } });
  });

  it('normalises what an LLM sends', () => {
    expect(
      normalizeInputs({ decisionId: ' dec 12 ', status: 'all', limit: '', project: 'pay', context: { a: 1 }, x: null }),
    ).toEqual({ decisionId: 'DEC-12', status: 'ALL', project: 'PAY' });
  });

  it('returns INTERNAL as data when storage fails', async () => {
    const broken: Db = {
      query: async () => {
        throw new Error('boom');
      },
      exec: async () => ({ affectedRows: 0 }),
    };
    expect(await call('search-decisions', { query: 'kafka' }, deps({ db: broken }))).toEqual({
      error: { code: 'INTERNAL', message: expect.stringMatching(/try again/) },
    });
  });

  describe('budget', () => {
    afterEach(() => vi.useRealTimers());
    it('answers TIMEOUT after 8 s', async () => {
      vi.useFakeTimers();
      const hanging: Db = { query: () => new Promise(() => {}), exec: () => new Promise(() => {}) };
      const pending = call('search-decisions', { query: 'kafka' }, deps({ db: hanging }));
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await pending).toMatchObject({ error: { code: 'TIMEOUT' } });
    });
  });
});

describe('search-decisions', () => {
  it('returns visible decisions with DEC ids and coerces string numbers', async () => {
    await seed('All service events are published to Kafka topics', [page('100')]);
    await seed('Kafka retention is seven days', [issue('PAY-1')]);
    const out = await call('search-decisions', { query: 'kafka', limit: '5', status: 'accepted' });
    const parsed = SearchDecisionsOutput.parse(out);
    expect(parsed.decisions.map((d) => d.id).sort()).toEqual(['DEC-1', 'DEC-2']);
    expect(parsed.decisions[0]).toMatchObject({ status: 'ACCEPTED', owner: { accountId: OWNER } });
    expect(parsed.decisions.every((d) => d.url.startsWith('https://example.atlassian.net/'))).toBe(true);
    expect(parsed.notes).toEqual([]);
  });

  it('rejects invalid input with a readable message', async () => {
    expect(await call('search-decisions', {})).toEqual({
      error: { code: 'INVALID_INPUT', message: 'query is required' },
    });
    expect(await call('search-decisions', { query: 'kafka', limit: 99 })).toMatchObject({
      error: { code: 'INVALID_INPUT', message: expect.stringMatching(/^limit: /) },
    });
    expect(await call('search-decisions', { query: 'kafka', status: 'maybe' })).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    });
  });

  it('gives guidance on an empty result', async () => {
    const out = SearchDecisionsOutput.parse(await call('search-decisions', { query: 'kafka' }));
    expect(out.decisions).toEqual([]);
    expect(out.notes[0]).toMatch(/No accepted decisions you can view matched "kafka".*status ALL/);
  });

  it('omits decisions whose every source is hidden without counting them', async () => {
    await seed('Kafka is the event bus', [page('100')]);
    await seed('Kafka clusters live in the secure zone', [page('999'), issue('SEC-4')]);
    const out = SearchDecisionsOutput.parse(await call('search-decisions', { query: 'kafka' }));
    expect(out.decisions.map((d) => d.statement)).toEqual(['Kafka is the event bus']);
    expect(out.notes).toEqual([]); // a hidden count per query would reveal restricted vocabulary
    expect(JSON.stringify(out)).not.toMatch(/secure zone|hidden/);
  });

  it('filters by status and project scope', async () => {
    await seed('Kafka proposal for payments', [page('100')], {
      status: 'PROPOSED',
      scope: { projects: ['PAY'], spaces: [], components: [], labels: [], global: false },
    });
    await seed('Kafka rule for search', [page('100')], {
      scope: { projects: ['SRCH'], spaces: [], components: [], labels: [], global: false },
    });
    const proposed = SearchDecisionsOutput.parse(
      await call('search-decisions', { query: 'kafka', status: 'PROPOSED' }),
    );
    expect(proposed.decisions.map((d) => d.status)).toEqual(['PROPOSED']);
    const all = SearchDecisionsOutput.parse(
      await call('search-decisions', { query: 'kafka', status: 'ALL', project: 'pay' }),
    );
    expect(all.decisions.map((d) => d.statement)).toEqual(['Kafka proposal for payments']);
  });

  it('stays under 200 KB with 25 long decisions', async () => {
    for (let i = 0; i < 25; i++) {
      await seed(`Kafka rule ${i} ${'detail '.repeat(1500)}`, [page('100')]);
      await seed(`Unrelated topic ${i}`, [page('100')]); // keeps the query term discriminative for BM25
    }
    const out = await call('search-decisions', { query: 'kafka', limit: 25 });
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(200_000);
    expect(out.truncated).toBe(true);
    expect((out.decisions as unknown[]).length).toBe(25);
    expect(out.notes).toContain('Some long text was shortened to keep the response small.');
  });
});

describe('get-decision', () => {
  it('returns the full visible record with exceptions and successor', async () => {
    const d = await seed('No new SOAP endpoints', [page('100'), page('999')], {
      rationale: 'SOAP clients are being retired',
    });
    const next = await seed('Use REST for partner APIs', [page('100')]);
    const repo = new DecisionsRepo(db);
    await repo.updateVersioned(
      d.id,
      1,
      { status: 'SUPERSEDED', supersededBy: next.id },
      { type: 'SUPERSEDED', actorAccountId: OWNER, payload: { supersededBy: next.ref } },
    );
    const events = new EventsRepo(db);
    await events.append({
      decisionId: d.id,
      type: 'EXCEPTION_GRANTED',
      actorAccountId: OWNER,
      payload: { issueKey: 'PAY-1', note: 'Legacy partner until March' },
    });
    await events.append({
      decisionId: d.id,
      type: 'EXCEPTION_GRANTED',
      actorAccountId: OWNER,
      payload: { issueKey: 'SEC-9', note: 'Secret exception' },
    });

    const out = await call('get-decision', { decisionId: 'dec-1' });
    const decision = out.decision as Record<string, unknown>;
    expect(DecisionSummary.parse(decision)).toMatchObject({ id: 'DEC-1', status: 'SUPERSEDED' });
    expect(decision.rationale).toBe('SOAP clients are being retired');
    expect(decision.sources).toEqual([
      expect.objectContaining({ url: 'https://example.atlassian.net/wiki/spaces/ENG/pages/100' }),
    ]);
    expect(ExceptionEntry.array().parse(out.exceptions)).toEqual([
      { issueKey: 'PAY-1', note: 'Legacy partner until March', by: OWNER, at: expect.any(String) },
    ]);
    expect(out.supersededBy).toBe('DEC-2');
    expect(out.notes).toEqual([
      '1 source(s) of this decision are not shown because you cannot view them.',
      '1 exception(s) are not shown because you cannot view their work items.',
    ]);
    expect(JSON.stringify(out)).not.toMatch(/Secret exception|SEC-9/);
  });

  it('answers NOT_FOUND the same way for missing and hidden decisions', async () => {
    await seed('Hidden rule', [page('999')]);
    const hidden = await call('get-decision', { decisionId: 'DEC-1' });
    const missing = await call('get-decision', { decisionId: 'DEC-2' });
    expect(hidden).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect((missing as { error: { message: string } }).error.message).toBe(
      (hidden as { error: { message: string } }).error.message.replace('DEC-1', 'DEC-2'),
    );
    expect(JSON.stringify(hidden)).not.toMatch(/Hidden rule/);
  });

  it('rejects a malformed id', async () => {
    expect(await call('get-decision', { decisionId: 'twelve' })).toEqual({
      error: { code: 'INVALID_INPUT', message: 'decisionId: Decision id must be DEC followed by a number' },
    });
  });

  it('treats a decision without checkable sources as hidden', async () => {
    await seed('Manual rule', []);
    expect(await call('get-decision', { decisionId: 'DEC-1' })).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });
});

describe('decision-timeline', () => {
  it('describes events and hides work items the caller cannot view', async () => {
    const d = await seed('No new SOAP endpoints', [page('100')]);
    const events = new EventsRepo(db);
    const at = (s: number) => new Date(Date.UTC(2026, 10, 21, 0, 0, s));
    await events.append(
      { decisionId: d.id, type: 'CONFLICT_RAISED', actorAccountId: null, payload: { issueKey: 'PAY-1' } },
      at(1),
    );
    await events.append(
      { decisionId: d.id, type: 'CONFLICT_RAISED', actorAccountId: null, payload: { issueKey: 'SEC-9' } },
      at(2),
    );
    await events.append(
      {
        decisionId: d.id,
        type: 'STATUS_CHANGED',
        actorAccountId: OWNER,
        payload: { from: 'PROPOSED', to: 'ACCEPTED' },
      },
      at(3),
    );
    await events.append(
      {
        decisionId: d.id,
        type: 'LINKED',
        actorAccountId: null,
        payload: { targetType: 'CONFLUENCE_PAGE', targetRef: '100' },
      },
      at(4),
    );
    for (const type of [
      'ENRICHED',
      'EDITED',
      'EXCEPTION_GRANTED',
      'DISMISSED',
      'SUPERSEDED',
      'SOURCE_REMOVED',
    ] as const)
      await events.append({ decisionId: d.id, type, actorAccountId: null, payload: {} }, at(5));

    const out = DecisionTimelineOutput.parse(await call('decision-timeline', { decisionId: 'DEC-1' }));
    const lines = out.events.map((e) => e.summary);
    expect(lines).toContain('Possible conflict raised on PAY-1');
    expect(lines).toContain('Possible conflict raised');
    expect(lines).toContain('Status changed from PROPOSED to ACCEPTED');
    expect(lines).toContain('Linked to Confluence page 100');
    expect(lines.join('\n')).not.toMatch(/SEC-9/);
    expect(out.events).toHaveLength(11);
    expect(out.notes).toEqual([]);
  });

  it('keeps the latest 25 events', async () => {
    const d = await seed('Rule', [page('100')]);
    for (let i = 0; i < 30; i++)
      await new EventsRepo(db).append(
        { decisionId: d.id, type: 'EDITED', actorAccountId: null, payload: { version: i } },
        new Date(Date.UTC(2030, 0, 1, 0, 0, i)),
      );
    const out = DecisionTimelineOutput.parse(await call('decision-timeline', { decisionId: 'DEC-1' }));
    expect(out.events).toHaveLength(25);
    expect(out.events.at(-1)?.summary).toBe('Decision edited (version 29)');
    expect(out.notes).toEqual(['Showing the latest 25 of 31 events.']);
  });
});

describe('decision-stakeholders', () => {
  const users = (field: string, people: [string, string][]) => ({
    status: 200,
    body: {
      data: {
        [field]: {
          edges: people.map(([accountId, name]) => ({
            node: { __typename: 'AtlassianUser', id: `ari:cloud:identity::user/${accountId}`, accountId, name },
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  });

  it('returns owner, page people and the owner teams from Teamwork Graph', async () => {
    await seed('No new SOAP endpoints', [page('100')]);
    const twg = fakeTwg({
      precdnt_pageOwners: users('confluencePageOwners', [[OWNER, 'Ana Owner']]),
      precdnt_pageContributors: users('confluencePageContributors', [
        ['u-2', 'Bo'],
        ['u-2', 'Bo'],
      ]),
      precdnt_userTeams: {
        status: 200,
        body: {
          data: {
            atlassianUserInTeams: {
              edges: [
                { node: { __typename: 'AtlassianTeam', id: 'ari:cloud:identity::team/t-1', displayName: 'Payments' } },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
      precdnt_teamMembers: users('atlassianTeamMembers', [
        [OWNER, 'Ana Owner'],
        ['u-3', 'Cy'],
      ]),
    });
    const out = DecisionStakeholdersOutput.parse(
      await call('decision-stakeholders', { decisionId: 'DEC-1' }, deps({ twg })),
    );
    expect(out).toEqual({
      owner: { accountId: OWNER, name: 'Ana Owner' },
      pageOwners: [{ accountId: OWNER, name: 'Ana Owner' }],
      contributors: [{ accountId: 'u-2', name: 'Bo' }],
      teams: [
        {
          name: 'Payments',
          members: [
            { accountId: OWNER, name: 'Ana Owner' },
            { accountId: 'u-3', name: 'Cy' },
          ],
        },
      ],
      notes: [],
    });
    expect(twgCalls.find((c) => c.op === 'precdnt_pageOwners')?.vars.id).toBe(`ari:cloud:confluence:${CLOUD}:page/100`);
    expect(twgCalls.find((c) => c.op === 'precdnt_teamMembers')?.vars.teamAri).toBe('ari:cloud:identity::team/t-1');
  });

  it('explains an empty Teamwork Graph instead of saying there are no stakeholders', async () => {
    await seed('No new SOAP endpoints', [page('100')]);
    const out = DecisionStakeholdersOutput.parse(await call('decision-stakeholders', { decisionId: 'DEC-1' }));
    expect(out.owner).toEqual({ accountId: OWNER });
    expect(out.notes).toContain(EMPTY_TWG_NOTE);
  });

  it('flags partial Teamwork Graph data', async () => {
    await seed('No new SOAP endpoints', [page('100')]);
    const twg = fakeTwg({
      precdnt_pageOwners: { status: 200, body: { errors: [{ message: 'denied' }] } },
      precdnt_pageContributors: users('confluencePageContributors', [['u-2', 'Bo']]),
    });
    const out = DecisionStakeholdersOutput.parse(
      await call('decision-stakeholders', { decisionId: 'DEC-1' }, deps({ twg })),
    );
    expect(out.contributors).toEqual([{ accountId: 'u-2', name: 'Bo' }]);
    expect(out.notes).toContain(PARTIAL_NOTE);
    expect(out.notes).not.toContain(EMPTY_TWG_NOTE);
  });

  it('notes missing site id, owner and Confluence sources', async () => {
    await seed('Jira-only rule', [issue('PAY-1')], { ownerAccountId: null });
    const out = DecisionStakeholdersOutput.parse(await call('decision-stakeholders', { decisionId: 'DEC-1' }));
    expect(out.owner).toBeNull();
    expect(out.notes.join(' ')).toMatch(
      /No Confluence source page.*no recorded owner.*Teamwork Graph returned no people/,
    );
    expect(twgCalls).toEqual([]);

    await seed('Page rule', [page('100')]);
    const noSite = (await routeAction(
      { decisionId: 'DEC-2', context: { moduleKey: 'decision-stakeholders' } },
      deps(),
    )) as { notes: string[] };
    expect(noSite.notes[0]).toMatch(/no site id/);
  });

  it('hides stakeholders of a decision the caller cannot see', async () => {
    await seed('Hidden rule', [page('999')]);
    expect(await call('decision-stakeholders', { decisionId: 'DEC-1' })).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(twgCalls).toEqual([]);
  });
});

describe('check-proposal and decisions-for-work-item', () => {
  const SOAP = 'We will not add new endpoints to the legacy SOAP gateway; all new APIs go through the REST gateway.';

  it('answers CLEAR when no recorded decision applies, without reading as an approval', async () => {
    const r = await call('check-proposal', { text: 'Update the footer copyright year' });
    expect(r).toMatchObject({ verdict: 'CLEAR', findings: [], verified: true });
    expect(r.notes).toEqual([
      expect.stringMatching(
        /^No applicable decision found in a completed check: no recorded decision .*not an approval/,
      ),
    ]);
    expect(await call('check-proposal', { text: 'x'.repeat(4001) })).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    });
  });

  it('finds a decision the proposal touches, marked unverified without the AI comparison', async () => {
    await seed(SOAP, [page('100')]);
    const r = await call('check-proposal', { text: 'Add an invoice export endpoint to the legacy SOAP gateway' });
    expect(r.verdict).not.toBe('CLEAR');
    expect(r.findings).toEqual([
      expect.objectContaining({ decisionId: expect.stringMatching(/^DEC-\d+$/), verified: false }),
    ]);
    expect(r.verified).toBe(false);
    expect(r.notes).toEqual([expect.stringMatching(/^Check was limited \(AI comparison unavailable\).*unverified/)]);
  });

  it('is verified only when every finding is, and names a spent AI budget as a limit', async () => {
    await seed(SOAP, [page('100')]);
    const text = 'Add an invoice export endpoint to the legacy SOAP gateway';
    const verdict = (verified: boolean) => async () => ({
      verdict: {
        verdict: 'CONFLICT' as const,
        confidence: 0.9,
        decisionQuote: 'We will not add new endpoints',
        workItemQuote: 'Add an invoice export endpoint',
        explanation: 'Adds an endpoint to the frozen gateway.',
      },
      verified,
      model: 'test-model',
      escalated: false,
    });
    const ok = await call('check-proposal', { text }, deps({ adjudicate: verdict(true) }));
    expect(ok).toMatchObject({ verdict: 'CONFLICT', verified: true, notes: [] });
    const unchecked = await call('check-proposal', { text }, deps({ adjudicate: verdict(false) }));
    expect(unchecked).toMatchObject({ verdict: 'RELATED', verified: false });
    expect(unchecked.notes).toEqual([expect.stringMatching(/^Check was limited \(some AI findings could not be/)]);
    const spent = await call('check-proposal', { text }, deps({ adjudicate: async () => null }));
    expect(spent.verified).toBe(false);
    expect(spent.notes).toEqual([
      expect.stringMatching(/^Check was limited \(AI comparison unavailable or its budget/),
    ]);
  });

  it('treats a decision the caller cannot view as absent: not judged (no AI), not counted, not hinted at', async () => {
    await seed(SOAP, [page('900')]);
    const adjudicate = vi.fn(async () => null);
    const text = 'Add an invoice export endpoint to the legacy SOAP gateway';
    const hidden = await call('check-proposal', { text }, deps({ adjudicate }));
    expect(adjudicate).not.toHaveBeenCalled();
    expect(hidden).toMatchObject({ verdict: 'CLEAR', findings: [] });
    // the answer is exactly what a site without that decision gets: nothing reveals that it exists
    expect(JSON.stringify(hidden.notes)).not.toMatch(/hidden|cannot view|limited/i);
    expect(JSON.stringify(hidden.notes)).toContain('no recorded decision is close enough to compare');
  });

  it('shows precedent notes only from work items the caller can view', async () => {
    const d = await seed(SOAP, [page('100')]);
    for (const issueKey of ['PAY-1', 'PAY-99'])
      await new EventsRepo(db).append({
        decisionId: d.id,
        type: 'EXCEPTION_GRANTED',
        actorAccountId: OWNER,
        payload: { issueKey, note: `Invoice export endpoint on the SOAP gateway allowed for ${issueKey}` },
      });
    const r = await call('check-proposal', { text: 'Add an invoice export endpoint to the legacy SOAP gateway' });
    const [finding] = r.findings as { precedents?: { issueKey: string }[] }[];
    expect(finding!.precedents!.map((p) => p.issueKey)).toEqual(['PAY-1']);
    expect(JSON.stringify(r)).not.toContain('PAY-99');
  });

  it('reads the work item as the caller and reports NOT_FOUND when it is hidden or missing', async () => {
    expect(await call('decisions-for-work-item', { issueKey: 'pay-12' })).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(await call('decisions-for-work-item', { issueKey: 'not a key' })).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    });
  });

  it('lists open conflicts on the current text, hiding ones the caller cannot view and older evaluations', async () => {
    const seen = await seed(SOAP, [page('100')]);
    const hidden = await seed('Billing data stays in PostgreSQL.', [page('900')]);
    const stale = await seed('Reports are generated nightly.', [page('100')]);
    workItems.set('PAY-12', { text: 'Footer copy change', project: 'PAY', labels: [] });
    const evaluation = (decisionId: string, text = 'Footer copy change') => ({
      decisionId,
      decisionVersion: 1,
      issueKey: 'PAY-12',
      issueTextHash: workItemHash(text),
      verdict: 'CONFLICT' as const,
      confidence: 0.9,
      verified: true,
      decisionQuote: 'We will not add new endpoints',
      workItemQuote: 'Add an invoice export endpoint',
      explanation: 'Adds an endpoint to the frozen gateway.',
    });
    await new ConflictsRepo(db).upsertEvaluation(evaluation(seen.id));
    await new ConflictsRepo(db).upsertEvaluation(evaluation(hidden.id));
    await new ConflictsRepo(db).upsertEvaluation(evaluation(stale.id, 'An earlier description'));
    const r = await call('decisions-for-work-item', { issueKey: 'PAY-12' });
    expect(r.openConflicts).toEqual([
      expect.objectContaining({
        decisionId: seen.ref,
        state: 'OPEN',
        verified: true,
        url: expect.stringContaining('/pages/100'),
      }),
    ]);
  });

  it('returns findings for a visible work item', async () => {
    await seed(SOAP, [page('100')]);
    workItems.set('PAY-12', {
      text: 'Add an invoice export endpoint to the legacy SOAP gateway',
      project: 'PAY',
      labels: [],
    });
    const r = await call('decisions-for-work-item', { issueKey: 'PAY-12' });
    expect(r).toMatchObject({ issueKey: 'PAY-12', openConflicts: [] });
    expect((r.findings as unknown[]).length).toBe(1);
  });
});
