import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdfNode } from '../../../src/capture/adf/decisions';
import { pageCandidates, type SourceMeta } from '../../../src/capture/candidates';
import { captureTarget, persistCapture, REFRESH, type Enrich } from '../../../src/capture/persist';
import type { DecisionCandidate, EnrichedDecision } from '../../../src/contracts';
import { DecisionsRepo } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { SourcesRepo } from '../../../src/db/sources';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

// the capture path reaches the contradiction radar; keep the Forge LLM runtime out of unit tests
vi.mock('../../../src/guard/adjudicator', () => ({ getAdjudicator: () => null, getBackgroundAdjudicator: () => null }));

const meta: SourceMeta = {
  productRef: '8001',
  url: 'https://example.test/wiki/spaces/OPS/pages/8001/Queues',
  authorAccountId: 'account-author',
  capturedAt: '2026-11-29T09:00:00.000Z',
  spaceKey: 'OPS',
  projectKey: null,
};
const PAGE = captureTarget({ kind: 'page', pageId: '8001', spaceKey: 'OPS' });
const QUEUE = 'Background jobs run on the shared queue cluster only.';
const RETRY = 'Failed jobs are retried at most three times.';

const para = (text: string): AdfNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const item = (localId: string, text: string): AdfNode => ({
  type: 'decisionItem',
  attrs: { localId, state: 'DECIDED' },
  content: [{ type: 'text', text }],
});
const page = (decided: AdfNode[], ...extra: AdfNode[]): AdfNode => ({
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Decision' }] },
    { type: 'decisionList', attrs: { localId: 'l' }, content: decided },
    ...extra,
  ],
});

const enriched = (c: DecisionCandidate): EnrichedDecision => ({
  title: `Enriched: ${c.statement.slice(0, 20)}`,
  rationale: c.context.includes('Rationale') ? 'Operations owns one cluster.' : null,
  rationaleQuote: null,
  alternatives: [],
  scope: { projects: [], spaces: ['OPS'], components: [], labels: [], global: false },
  ownerHint: null,
  searchTerms: [],
  predicates: [],
});

let db: FakeDb;
let decisions: DecisionsRepo;
let events: EventsRepo;
let clock: number;
const now = () => new Date(clock);
const HOUR = 3_600_000;
const capture = (doc: AdfNode, enrich: Enrich) => persistCapture(db, enrich, PAGE, pageCandidates(doc, meta), now);
const enrichedEvents = async (id: string) =>
  (await events.listByDecision(id, { types: ['ENRICHED'] })).map((e) => e.payload.reason);

beforeEach(() => {
  db = createFakeDb();
  decisions = new DecisionsRepo(db);
  events = new EventsRepo(db);
  clock = Date.parse('2026-11-29T09:00:00.000Z');
});

describe('context-driven re-enrichment', () => {
  it('a decision stored unenriched is enriched when its page is saved again', async () => {
    await capture(page([item('a1', QUEUE)]), async () => null); // budget refused at capture time
    clock += HOUR;
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    const sum = await capture(page([item('a1', QUEUE)]), enrich);
    expect(sum).toMatchObject({ unchanged: 1, refreshed: 1, enriched: 1 });
    expect(enrich).toHaveBeenCalledOnce();
    const d = (await decisions.getBySeq(1))!;
    expect(d.title).toBe(`Enriched: ${QUEUE.slice(0, 20)}`);
    expect(await enrichedEvents(d.id)).toEqual(['never-enriched']);
  });

  it('unchanged context never re-enriches, however often the page is delivered', async () => {
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    await capture(page([item('a1', QUEUE)]), enrich);
    for (let i = 0; i < 3; i++) {
      clock += 25 * HOUR;
      expect((await capture(page([item('a1', QUEUE)]), enrich)).refreshed).toBe(0);
    }
    expect(enrich).toHaveBeenCalledOnce();
    expect(await enrichedEvents((await decisions.getBySeq(1))!.id)).toEqual(['captured']);
  });

  it('a Rationale section added next to an unchanged decision triggers exactly one re-enrichment', async () => {
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    await capture(page([item('a1', QUEUE)]), enrich);
    const withRationale = page([item('a1', QUEUE)], para('Rationale: operations runs a single queue cluster.'));
    clock += HOUR;
    const sum = await capture(withRationale, enrich);
    expect(sum).toMatchObject({ unchanged: 1, refreshed: 1, enriched: 1 });
    clock += 30 * HOUR;
    expect((await capture(withRationale, enrich)).refreshed).toBe(0);
    expect(enrich).toHaveBeenCalledTimes(2);
    const d = (await decisions.getBySeq(1))!;
    expect(d.rationale).toBe('Operations owns one cluster.');
    expect(await enrichedEvents(d.id)).toEqual(['captured', 'context-changed']);
  });

  it('throttles to one attempt per decision per 24 h, then picks up the latest context', async () => {
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    await capture(page([item('a1', QUEUE)]), enrich);
    clock += HOUR;
    await capture(page([item('a1', QUEUE)], para('First note.')), enrich);
    clock += HOUR;
    expect((await capture(page([item('a1', QUEUE)], para('Second note.')), enrich)).refreshed).toBe(0);
    expect(enrich).toHaveBeenCalledTimes(2);
    clock += REFRESH.intervalMs;
    expect((await capture(page([item('a1', QUEUE)], para('Second note.')), enrich)).refreshed).toBe(1);
    expect(enrich).toHaveBeenCalledTimes(3);
  });

  it('a refused or failed attempt is not retried within 24 h and changes nothing', async () => {
    await capture(page([item('a1', QUEUE)]), async () => null);
    const refused = vi.fn(async () => null);
    clock += HOUR;
    await capture(page([item('a1', QUEUE)]), refused);
    const d = (await decisions.getBySeq(1))!;
    clock += HOUR;
    await capture(page([item('a1', QUEUE)]), refused);
    expect(refused).toHaveBeenCalledOnce();
    expect((await decisions.getBySeq(1))!.version).toBe(d.version);
    expect(await enrichedEvents(d.id)).toEqual([]);
  });

  it('caps attempts per capture job and skips closed decisions', async () => {
    const many = Array.from({ length: REFRESH.perJob + 2 }, (_, i) => item(`i${i}`, `Rule number ${i} applies.`));
    await capture(page(many), async () => null);
    const ids = (await new SourcesRepo(db).listByProductRef('8001', PAGE.sourceTypes)).map((s) => s.decisionId);
    const first = (await decisions.getByIds([ids[0]!]))[0]!;
    await decisions.updateVersioned(
      first.id,
      first.version,
      { status: 'REJECTED' },
      { type: 'STATUS_CHANGED', actorAccountId: null },
    );
    clock += HOUR;
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    const sum = await capture(page(many), enrich);
    expect(sum.refreshed).toBe(REFRESH.perJob);
    expect(enrich.mock.calls.map(([c]) => c.statement)).not.toContain('Rule number 0 applies.');
  });

  it('a decision on the page that was edited is not refreshed in the same job', async () => {
    await capture(page([item('a1', QUEUE), item('a2', RETRY)]), async () => null);
    clock += HOUR;
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    const sum = await capture(page([item('a1', `${QUEUE} No exceptions.`), item('a2', RETRY)]), enrich);
    expect(sum).toMatchObject({ edited: 1, unchanged: 1, refreshed: 1 });
    expect(enrich).toHaveBeenCalledTimes(2);
  });
});

describe('gone sources', () => {
  it('a deleted page (no candidates) records SOURCE_REMOVED once per source and keeps the decisions', async () => {
    await capture(page([item('a1', QUEUE), item('a2', RETRY)]), async () => null);
    const enrich = vi.fn(async () => null);
    expect((await persistCapture(db, enrich, PAGE, [], now)).removed).toBe(2);
    expect((await persistCapture(db, enrich, PAGE, [], now)).removed).toBe(0);
    expect(enrich).not.toHaveBeenCalled();
    const d = (await decisions.getBySeq(1))!;
    expect(d.status).toBe('ACCEPTED');
    expect((await events.listByDecision(d.id, { types: ['SOURCE_REMOVED'] })).length).toBe(1);
  });
});
