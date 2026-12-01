import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdfNode } from '../../../src/capture/adf/decisions';
import { commentCandidates, pageCandidates, type SourceMeta } from '../../../src/capture/candidates';
import {
  captureConcurrencyKey,
  captureTarget,
  persistCapture,
  titleFromStatement,
  type Enrich,
} from '../../../src/capture/persist';
import type { DecisionCandidate, EnrichedDecision } from '../../../src/contracts';
import { DecisionsRepo } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { PredicatesRepo } from '../../../src/db/predicates';
import { SourcesRepo } from '../../../src/db/sources';
import { searchDecisions } from '../../../src/retrieval/search';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

// the capture path reaches the contradiction radar; keep the Forge LLM runtime out of unit tests
vi.mock('../../../src/guard/adjudicator', () => ({ getAdjudicator: () => null, getBackgroundAdjudicator: () => null }));

const meta: SourceMeta = {
  productRef: '7001',
  url: 'https://example.test/wiki/spaces/PAY/pages/7001/Gateway',
  authorAccountId: 'account-author',
  capturedAt: '2026-11-29T09:00:00.000Z',
  spaceKey: 'PAY',
  projectKey: null,
};
const PAGE = captureTarget({ kind: 'page', pageId: '7001', spaceKey: 'PAY' });

const item = (localId: string, text: string, state = 'DECIDED'): AdfNode => ({
  type: 'decisionItem',
  attrs: { localId, state },
  content: [{ type: 'text', text }],
});
const page = (...items: AdfNode[]): AdfNode => ({
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Decisions' }] },
    { type: 'decisionList', attrs: { localId: 'l' }, content: items },
  ],
});

const SOAP = 'We will not add new endpoints to the legacy SOAP gateway.';
const CACHE = 'Tenant configuration is cached for five minutes.';

const enriched = (c: DecisionCandidate): EnrichedDecision => ({
  title: `Enriched: ${c.statement.slice(0, 30)}`,
  rationale: null,
  rationaleQuote: null,
  alternatives: [],
  scope: { projects: [], spaces: ['PAY'], components: [], labels: [], global: false },
  ownerHint: null,
  searchTerms: [],
  predicates: [
    {
      polarity: 'MUST_NOT',
      subject: 'legacy SOAP gateway',
      subjectTerms: ['soap', 'gateway'],
      actionTerms: ['add', 'endpoint'],
      conditionText: null,
      quote: 'legacy SOAP gateway',
    },
  ],
});

let db: FakeDb;
let decisions: DecisionsRepo;
let events: EventsRepo;
const writes = () => db.statements.filter((s) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(s)).length;
const noEnrich: Enrich = async () => null;
const capture = (doc: AdfNode, enrich: Enrich = noEnrich) =>
  persistCapture(db, enrich, PAGE, pageCandidates(doc, meta));
const eventTypes = async (id: string) => (await events.listByDecision(id)).map((e) => e.type);

beforeEach(() => {
  db = createFakeDb();
  decisions = new DecisionsRepo(db);
  events = new EventsRepo(db);
});

describe('persistCapture', () => {
  it('stores an unenriched decision with a deterministic title, its source, and makes it searchable', async () => {
    const sum = await capture(page(item('a1', SOAP), item('a2', 'Maybe later', 'UNDECIDED')));
    expect(sum).toMatchObject({ created: 1, enriched: 0 });
    const d = (await decisions.getBySeq(1))!;
    expect(d).toMatchObject({
      ref: 'DEC-1',
      title: SOAP,
      statement: SOAP,
      status: 'ACCEPTED',
      rationale: null,
      ownerAccountId: 'account-author',
      confidence: 1,
      version: 1,
    });
    expect(d.scope.spaces).toEqual(['PAY']);
    const [src] = await new SourcesRepo(db).listByDecision(d.id);
    expect(src).toMatchObject({ sourceType: 'CONFLUENCE_DECISION_ITEM', localId: 'a1', url: meta.url });
    expect(await eventTypes(d.id)).toEqual(['CAPTURED']);
    const hits = await searchDecisions(db, { text: 'SOAP endpoints' });
    expect(hits.map((h) => h.decision.id)).toEqual([d.id]);
  });

  it('writes enrichment (title, scope, predicates) with an ENRICHED event and indexes the new version', async () => {
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    await capture(page(item('a1', SOAP)), enrich);
    expect(enrich).toHaveBeenCalledOnce();
    const d = (await decisions.getBySeq(1))!;
    expect(d).toMatchObject({ title: `Enriched: ${SOAP.slice(0, 30)}`, version: 2 });
    expect(await new PredicatesRepo(db).listByDecision(d.id)).toHaveLength(1);
    expect(await eventTypes(d.id)).toEqual(['CAPTURED', 'ENRICHED']);
    const [stats] = db.sqlite.prepare('SELECT indexed_version AS v FROM doc_stats WHERE decision_id = ?').all(d.id);
    expect(stats).toEqual({ v: 2 });
  });

  it('still stores the decision when enrichment throws', async () => {
    await capture(page(item('a1', SOAP)), async () => {
      throw new Error('model down');
    });
    expect((await decisions.getBySeq(1))?.title).toBe(SOAP);
  });

  it('is idempotent: a duplicate delivery of the same page writes nothing', async () => {
    const enrich = vi.fn(async (c: DecisionCandidate) => enriched(c));
    await capture(page(item('a1', SOAP), item('a2', CACHE)), enrich);
    const before = writes();
    const sum = await capture(page(item('a1', SOAP), item('a2', CACHE)), enrich);
    expect(sum).toMatchObject({ created: 0, edited: 0, unchanged: 2, removed: 0 });
    expect(writes()).toBe(before);
    expect(enrich).toHaveBeenCalledTimes(2);
  });

  it('repairs an ungrounded stored title without AI when re-enrichment is not due (measured: "_placeholder")', async () => {
    const enrich = vi.fn(async (c: DecisionCandidate) => ({ ...enriched(c), title: '_placeholder' }));
    await capture(page(item('a1', SOAP)), enrich);
    const [d] = (await decisions.list({}, null, 10)).items;
    expect(d!.title).toBe('_placeholder'); // enrichment output stored as is (finalizeEnrichment is not in this fake)
    enrich.mockClear();
    const sum = await capture(page(item('a1', SOAP)), enrich);
    expect(enrich).not.toHaveBeenCalled(); // context unchanged: no AI
    expect(sum).toMatchObject({ unchanged: 1, titlesRepaired: 1 });
    expect((await decisions.getById(d!.id))!.title).toBe(SOAP);
    expect(await eventTypes(d!.id)).toContain('EDITED');
    // idempotent: a grounded title is left alone
    expect(await capture(page(item('a1', SOAP)), enrich)).toMatchObject({ titlesRepaired: 0 });
  });

  it('ignores punctuation/whitespace-only edits', async () => {
    await capture(page(item('a1', SOAP)));
    const sum = await capture(page(item('a1', `  ${SOAP.replace('.', '')}  `)));
    expect(sum).toMatchObject({ unchanged: 1, edited: 0 });
  });

  it('edited text → new version, EDITED event, re-titled while unenriched, re-indexed', async () => {
    await capture(page(item('a1', SOAP)));
    const edited = 'We will not add new endpoints to the legacy SOAP gateway or the FTP bridge.';
    const sum = await capture(page(item('a1', edited)));
    expect(sum.edited).toBe(1);
    const d = (await decisions.getBySeq(1))!;
    expect(d).toMatchObject({ statement: edited, title: edited, version: 2 });
    const evts = await events.listByDecision(d.id);
    expect(evts.map((e) => e.type)).toEqual(['CAPTURED', 'EDITED']);
    expect(evts[1]?.payload).toMatchObject({ localId: 'a1', productRef: '7001' });
    expect((await searchDecisions(db, { text: 'FTP bridge' })).map((h) => h.decision.id)).toEqual([d.id]);
    expect(await decisions.getBySeq(2)).toBeNull();
  });

  it('edited + enrichment fails → keeps the enriched title, drops predicates whose quote is gone', async () => {
    await capture(page(item('a1', SOAP)), async (c) => enriched(c));
    await capture(page(item('a1', 'We will not add new endpoints to the payments API.')));
    const d = (await decisions.getBySeq(1))!;
    expect(d.title).toBe(`Enriched: ${SOAP.slice(0, 30)}`);
    expect(await new PredicatesRepo(db).listByDecision(d.id)).toEqual([]);
  });

  it('edited + enrichment fails → keeps predicates whose quote is still there', async () => {
    await capture(page(item('a1', SOAP)), async (c) => enriched(c));
    await capture(page(item('a1', 'Nobody may add endpoints to the legacy SOAP gateway.')));
    expect(await new PredicatesRepo(db).listByDecision((await decisions.getBySeq(1))!.id)).toHaveLength(1);
  });

  it('removed item → one SOURCE_REMOVED event, decision kept, no repeat on re-delivery', async () => {
    await capture(page(item('a1', SOAP), item('a2', CACHE)));
    const sum = await capture(page(item('a2', CACHE)));
    expect(sum.removed).toBe(1);
    const again = await capture(page(item('a2', CACHE)));
    expect(again.removed).toBe(0);
    const d = (await decisions.getBySeq(1))!;
    expect(d.status).toBe('ACCEPTED');
    const evts = await events.listByDecision(d.id);
    expect(evts.map((e) => e.type)).toEqual(['CAPTURED', 'SOURCE_REMOVED']);
    expect(evts[1]?.payload).toEqual({ sourceType: 'CONFLUENCE_DECISION_ITEM', productRef: '7001', localId: 'a1' });
  });

  it('the same statement from another page attaches a source to the existing decision', async () => {
    await capture(page(item('a1', SOAP)));
    const other = { ...meta, productRef: '7002', url: 'https://example.test/wiki/spaces/PAY/pages/7002' };
    const sum = await persistCapture(
      db,
      noEnrich,
      captureTarget({ kind: 'page', pageId: '7002', spaceKey: 'PAY' }),
      pageCandidates(page(item('b1', SOAP)), other),
    );
    expect(sum).toMatchObject({ created: 0, attached: 1 });
    const d = (await decisions.getBySeq(1))!;
    expect((await new SourcesRepo(db).listByDecision(d.id)).map((s) => s.productRef)).toEqual(['7001', '7002']);
  });

  it('captures a DECISION: comment as ACCEPTED, identity without localId', async () => {
    const target = captureTarget({ kind: 'comment', issueKey: 'KEY-9', commentId: '10500' });
    const doc: AdfNode = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'DECISION: we will cache tenant config for 5 min' }] },
      ],
    };
    const cmeta = { ...meta, productRef: '10500', url: 'https://example.test/browse/KEY-9?focusedCommentId=10500' };
    const cands = commentCandidates(doc, cmeta);
    await persistCapture(db, noEnrich, target, cands);
    const again = await persistCapture(db, noEnrich, target, cands);
    expect(again).toMatchObject({ created: 0, unchanged: 1 });
    expect((await decisions.getBySeq(1))?.statement).toBe('we will cache tenant config for 5 min');
  });

  it('runs the contradiction radar after each created or edited decision, not for unchanged ones', async () => {
    const radar = vi.fn(async () => {});
    const run = (text: string) =>
      persistCapture(db, noEnrich, PAGE, pageCandidates(page(item('a1', text)), meta), undefined, radar);
    await run(SOAP);
    const d = (await decisions.getBySeq(1))!;
    expect(radar).toHaveBeenCalledWith(db, d.id);
    await run(`${SOAP} Not even for reporting.`);
    await run(`${SOAP} Not even for reporting.`);
    expect(radar).toHaveBeenCalledTimes(2);
  });

  it('ignores candidates for another ref or source type', async () => {
    const stray = pageCandidates(page(item('a1', SOAP)), { ...meta, productRef: '9999' });
    expect((await persistCapture(db, noEnrich, PAGE, stray)).created).toBe(0);
  });
});

describe('helpers', () => {
  it('titleFromStatement keeps short statements and cuts long ones at a word', () => {
    expect(titleFromStatement('  Use   Postgres ')).toBe('Use Postgres');
    const long = `${'word '.repeat(30)}end`;
    const t = titleFromStatement(long);
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.endsWith('word…')).toBe(true);
    expect(titleFromStatement('x'.repeat(100))).toBe(`${'x'.repeat(79)}…`);
  });

  it('captureTarget / concurrency key per job kind', () => {
    expect(captureTarget({ kind: 'issue', issueKey: 'KEY-1', field: 'description' })).toEqual({
      productRef: 'KEY-1',
      sourceTypes: ['JIRA_DESCRIPTION'],
    });
    expect(captureConcurrencyKey({ kind: 'page', pageId: '42', spaceKey: 'X' })).toBe('capture-page-42');
  });
});
