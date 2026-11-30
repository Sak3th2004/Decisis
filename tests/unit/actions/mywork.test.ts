import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '../../../src/actions/decisions';
import { myWorkDecisions, sharedAdjudicator } from '../../../src/actions/mywork';
import { createVisibility, type Target } from '../../../src/actions/visibility';
import type { Adjudicator, AdjudicationResult, DecisionSource } from '../../../src/contracts';
import { ConflictsRepo } from '../../../src/db/conflicts';
import { DecisionsRepo } from '../../../src/db/decisions';
import { SourcesRepo } from '../../../src/db/sources';
import { textHash } from '../../../src/guard/pipeline';
import { indexDecision } from '../../../src/retrieval/indexer';
import { PARTIAL_NOTE } from '../../../src/twg/client';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';
import { connection, dataFetchingError, rateLimited, scriptedTwg, type Reply } from '../../fixtures/twg';

const ME = '5b10ac8d82e05b22cc7d4ef5';
const SOAP = 'We will not add new endpoints to the legacy SOAP gateway; all new APIs go through the REST gateway.';
const SOAP_WORK = 'Add an invoice export endpoint to the legacy SOAP gateway';

let db: FakeDb;
let visible: Set<string>;
const texts = new Map<string, string>();

const workItem = (key: string, category = 'indeterminate') => ({
  __typename: 'JiraWorkItem',
  id: `ari:cloud:jira:site:issue/${key.length}`,
  key,
  summary: `Summary of ${key}`,
  webUrl: `https://example.atlassian.net/browse/${key}`,
  status: { statusCategory: { key: category } },
});

const source: DecisionSource = {
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: '100',
  localId: 'item-1',
  url: 'https://example.atlassian.net/wiki/spaces/ENG/pages/100',
  excerpt: 'Excerpt',
  authorAccountId: ME,
  capturedAt: '2026-11-20T10:00:00.000Z',
};

async function seedSoap() {
  const d = await new DecisionsRepo(db).create(newDecision({ title: 'No new SOAP endpoints', statement: SOAP }), ME);
  await new SourcesRepo(db).upsert(d.id, source);
  await indexDecision(db, d.id);
  return d;
}

function ctx(reply: Reply | Reply[], adjudicate: Adjudicator | null = null) {
  const fake = scriptedTwg({ precdnt_assignedWork: reply });
  const c: ActionContext = {
    db,
    visibility: createVisibility(async (t: Target) =>
      visible.has(t.kind === 'page' ? `page:${t.pageId}` : `issue:${t.kind === 'issue' ? t.issueKey : ''}`),
    ),
    twg: () => fake.twg,
    cloudId: 'site',
    adjudicate,
    readIssue: async (key) => {
      const text = texts.get(key);
      return text === undefined ? null : { text, project: 'PAY', labels: [] };
    },
  };
  return { ctx: c, calls: fake.calls };
}

const verdict = (v: 'CONFLICT' | 'UNRELATED'): AdjudicationResult => ({
  verdict: {
    verdict: v,
    confidence: 0.95,
    decisionQuote: 'We will not add new endpoints to the legacy SOAP gateway',
    workItemQuote: 'Add an invoice export endpoint to the legacy SOAP gateway',
    explanation: 'Adds an endpoint to the frozen gateway.',
  },
  verified: true,
  model: 'test',
  escalated: false,
});

beforeEach(() => {
  db = createFakeDb();
  visible = new Set(['page:100']);
  texts.clear();
});

describe('myWorkDecisions', () => {
  it('checks open assigned work items and lists the ones with applying decisions', async () => {
    await seedSoap();
    texts.set('PAY-1', SOAP_WORK);
    texts.set('PAY-3', 'Update the footer copyright year');
    const { ctx: c, calls } = ctx(
      connection('atlassianUserAssignedJiraWorkItems', [
        workItem('PAY-1'),
        workItem('PAY-2', 'done'),
        workItem('PAY-3', 'new'),
        workItem('PAY-4'), // the caller cannot read it
        workItem('PAY-1'), // duplicate edge
        { __typename: 'ExternalWorkItem', id: 'x' },
      ]),
    );
    const out = await myWorkDecisions(c, ME);
    expect(calls[0]).toMatchObject({ op: 'precdnt_assignedWork', vars: { userId: `ari:cloud:identity::user/${ME}` } });
    expect(out.checked).toBe(2);
    expect(out.items).toEqual([
      expect.objectContaining({
        issueKey: 'PAY-1',
        summary: 'Summary of PAY-1',
        url: 'https://example.atlassian.net/browse/PAY-1',
        findings: [expect.objectContaining({ title: 'No new SOAP endpoints', verified: false })],
        openConflicts: [],
      }),
    ]);
    expect(out.notes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/1 work item\(s\) could not be read/),
        expect.stringMatching(/unverified/),
      ]),
    );
  });

  it('reuses a stored evaluation for the same text instead of a new AI comparison', async () => {
    const d = await seedSoap();
    texts.set('PAY-1', SOAP_WORK);
    await new ConflictsRepo(db).upsertEvaluation({
      decisionId: d.id,
      decisionVersion: d.version,
      issueKey: 'PAY-1',
      issueTextHash: textHash(SOAP_WORK),
      ...verdict('CONFLICT').verdict,
      verdict: 'CONFLICT',
      verified: true,
    });
    const adjudicate = vi.fn<Adjudicator>(async () => verdict('UNRELATED'));
    const { ctx: c } = ctx(connection('atlassianUserAssignedJiraWorkItems', [workItem('PAY-1')]), adjudicate);
    const out = await myWorkDecisions(c, ME);
    expect(adjudicate).not.toHaveBeenCalled();
    expect(out.items[0]).toMatchObject({
      findings: [expect.objectContaining({ verdict: 'CONFLICT', verified: true })],
      openConflicts: [expect.objectContaining({ decisionId: d.ref, state: 'OPEN' })],
    });
  });

  it('checks at most 10 items, retries a rate limit and says what was left out', async () => {
    await seedSoap();
    const keys = Array.from({ length: 12 }, (_, i) => `PAY-${i + 1}`);
    for (const k of keys) texts.set(k, 'Update the footer copyright year');
    const { ctx: c, calls } = ctx([
      rateLimited,
      connection(
        'atlassianUserAssignedJiraWorkItems',
        keys.map((k) => workItem(k)),
        true,
      ),
    ]);
    const out = await myWorkDecisions(c, ME);
    expect(calls).toHaveLength(2);
    expect(out.checked).toBe(10);
    expect(out.items).toEqual([]);
    expect(out.notes).toEqual(
      expect.arrayContaining([
        'Teamwork Graph results were truncated.',
        'Checked 10 of your 12 open assigned work items.',
        'No recorded decision applies to your checked work items.',
      ]),
    );
  });

  it('reports empty and failed Teamwork Graph answers differently', async () => {
    const empty = await myWorkDecisions(ctx(connection('atlassianUserAssignedJiraWorkItems', [])).ctx, ME);
    expect(empty).toEqual({
      items: [],
      checked: 0,
      notes: ['Teamwork Graph lists no open work items assigned to you.'],
    });
    const failed = await myWorkDecisions(ctx(dataFetchingError).ctx, ME);
    expect(failed.notes).toEqual([PARTIAL_NOTE, 'No assigned work items could be read from Teamwork Graph.']);
  });

  it('leaves items unchecked once the time budget is spent', async () => {
    texts.set('PAY-1', SOAP_WORK);
    const out = await myWorkDecisions(
      ctx(connection('atlassianUserAssignedJiraWorkItems', [workItem('PAY-1')])).ctx,
      ME,
      0,
    );
    expect(out.checked).toBe(0);
    expect(out.notes).toEqual(
      expect.arrayContaining([expect.stringMatching(/1 work item\(s\) were not checked in time/)]),
    );
  });
});

describe('sharedAdjudicator', () => {
  it('allows a fixed number of AI comparisons across runs, then answers deterministic', async () => {
    const inner = vi.fn<Adjudicator>(async () => verdict('UNRELATED'));
    const shared = sharedAdjudicator(inner, 2)!;
    const input = {} as Parameters<Adjudicator>[0];
    const opts = { allowEscalation: false, deadlineMs: 100 };
    const results = await Promise.all([1, 2, 3].map(() => shared(input, opts)));
    expect(inner).toHaveBeenCalledTimes(2);
    expect(results[2]).toBeNull();
    expect(sharedAdjudicator(null, 2)).toBeNull();
  });
});
