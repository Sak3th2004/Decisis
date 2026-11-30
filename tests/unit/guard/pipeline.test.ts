import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdjudicationResult, Adjudicator, GuardPredicate, LlmVerdict } from '../../../src/contracts';
import { DecisionsRepo, type DecisionRow } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { LinksRepo } from '../../../src/db/links';
import { PredicatesRepo } from '../../../src/db/predicates';
import { SourcesRepo } from '../../../src/db/sources';
import { applyResolution } from '../../../src/guard/lifecycle';
import { fuseVerdict, runGuard, textHash } from '../../../src/guard/pipeline';
import { checkDecision } from '../../../src/guard/predicates';
import { THRESHOLDS } from '../../../src/guard/thresholds';
import { indexDecision } from '../../../src/retrieval/indexer';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

const ISSUE = 'NOTIF-7';
const BROKERS = 'Teams do not stand up additional message brokers such as RabbitMQ or Amazon SQS for new services.';
const VIOLATING =
  'Introduce RabbitMQ for notification fan-out\nRun a three node RabbitMQ cluster for the notification service.';

let db: FakeDb;
beforeEach(() => {
  db = createFakeDb();
});

async function decision(
  statement: string,
  over: { predicates?: GuardPredicate[]; status?: DecisionRow['status']; owner?: string } = {},
): Promise<DecisionRow> {
  const d = await new DecisionsRepo(db).create(
    newDecision({
      statement,
      title: statement.slice(0, 60),
      status: over.status ?? 'ACCEPTED',
      ownerAccountId: over.owner ?? null,
    }),
    null,
  );
  await new SourcesRepo(db).upsert(d.id, {
    sourceType: 'CONFLUENCE_DECISION_ITEM',
    productRef: String(1000 + d.seq),
    localId: `item-${d.seq}`,
    url: `https://example.atlassian.net/wiki/pages/${1000 + d.seq}`,
    excerpt: statement,
    authorAccountId: null,
    capturedAt: '2026-11-01T00:00:00.000Z',
  });
  if (over.predicates) await new PredicatesRepo(db).replaceForDecision(d.id, over.predicates);
  await indexDecision(db, d.id, { force: true });
  return d;
}

const count = (table: string) =>
  Number((db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

const verdict = (v: Partial<LlmVerdict> = {}): LlmVerdict => ({
  verdict: 'CONFLICT',
  confidence: 0.9,
  decisionQuote: 'do not stand up additional message brokers',
  workItemQuote: 'Introduce RabbitMQ',
  explanation: 'Adds a new broker.',
  ...v,
});
const adjudicator = (r: Partial<AdjudicationResult> | null = {}) =>
  vi.fn<Adjudicator>(async () =>
    r === null ? null : { verdict: verdict(), verified: true, model: 'test-model', escalated: false, ...r },
  );

describe('runGuard: deterministic mode', () => {
  it('raises an unverified CONFLICT with quotes, a CONFLICTS link and a CONFLICT_RAISED event', async () => {
    const d = await decision(BROKERS, { owner: 'acc-owner' });
    const r = await runGuard(
      { db, adjudicate: null },
      { issueKey: ISSUE, text: VIOLATING, project: 'NOTIF' },
      { mode: 'persist' },
    );
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({
      decisionId: d.ref,
      verdict: 'CONFLICT',
      verified: false,
      decisionQuote: BROKERS,
      workItemQuote: 'Introduce RabbitMQ for notification fan-out',
      url: expect.stringContaining('/wiki/pages/'),
    });
    expect(r.stats).toMatchObject({ retrieved: 1, candidates: 1, deterministic: 1, adjudicated: 0 });
    expect(r.raised).toEqual([expect.objectContaining({ ref: d.ref, ownerAccountId: 'acc-owner' })]);
    expect(await new LinksRepo(db).listByTarget('JIRA_ISSUE', ISSUE)).toEqual([
      expect.objectContaining({ decisionId: d.id, relation: 'CONFLICTS' }),
    ]);
    const types = (await new EventsRepo(db).listByDecision(d.id)).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['CONFLICT_RAISED', 'LINKED']));
  });

  it('marks on-topic work that pulls nowhere as RELATED and links it as MENTIONS', async () => {
    const d = await decision(BROKERS);
    const r = await runGuard(
      { db, adjudicate: null },
      { issueKey: ISSUE, text: 'Retire the last RabbitMQ broker for the email service' },
      { mode: 'persist' },
    );
    expect(r.findings[0]).toMatchObject({ verdict: 'RELATED', verified: false });
    expect(r.raised).toEqual([]);
    expect((await new LinksRepo(db).listByDecision(d.id)).map((l) => l.relation)).toEqual(['MENTIONS']);
  });

  it('returns nothing for empty text, no corpus or off-topic text', async () => {
    const deps = { db, adjudicate: null };
    expect((await runGuard(deps, { issueKey: null, text: '  ' }, { mode: 'dryRun' })).findings).toEqual([]);
    expect((await runGuard(deps, { issueKey: null, text: VIOLATING }, { mode: 'dryRun' })).stats.retrieved).toBe(0);
    await decision(BROKERS);
    expect(
      (await runGuard(deps, { issueKey: null, text: 'Fix the invoice PDF header' }, { mode: 'dryRun' })).findings,
    ).toEqual([]);
  });

  it('never matches decisions that are not ACCEPTED', async () => {
    await decision(BROKERS, { status: 'SUPERSEDED' });
    await decision(`${BROKERS} Draft.`, { status: 'PROPOSED' });
    const r = await runGuard({ db, adjudicate: null }, { issueKey: null, text: VIOLATING }, { mode: 'dryRun' });
    expect(r.findings).toEqual([]);
  });
});

describe('runGuard: idempotency and cost control', () => {
  it('evaluates the same text against the same decision version once', async () => {
    await decision(BROKERS);
    const adjudicate = adjudicator();
    const deps = { db, adjudicate };
    const first = await runGuard(deps, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' });
    const second = await runGuard(deps, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' });
    expect(adjudicate).toHaveBeenCalledTimes(1);
    expect(count('conflicts')).toBe(1);
    expect(second.stats).toMatchObject({ reused: 1, adjudicated: 0 });
    expect(second.findings).toEqual(first.findings);
    expect(second.raised).toEqual([]);
  });

  it('re-evaluates edited text but raises (comments) only once per work item and decision', async () => {
    await decision(BROKERS);
    const deps = { db, adjudicate: null };
    const a = await runGuard(deps, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' });
    const b = await runGuard(
      deps,
      { issueKey: ISSUE, text: `${VIOLATING}\nWith priority queues.` },
      { mode: 'persist' },
    );
    expect(count('conflicts')).toBe(2);
    expect(a.raised).toHaveLength(1);
    expect(b.raised).toEqual([]);
    expect(a.textHash).not.toBe(b.textHash);
  });

  it('concurrent duplicate deliveries still store one evaluation', async () => {
    await decision(BROKERS);
    const deps = { db, adjudicate: null };
    await Promise.all([1, 2].map(() => runGuard(deps, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' })));
    expect(count('conflicts')).toBe(1);
  });

  it('caps adjudications per run and passes no escalation with a bounded duration', async () => {
    for (const n of [1, 2, 3]) await decision(`${BROKERS.replace('.', '')} in region ${n}.`);
    const adjudicate = adjudicator();
    const r = await runGuard({ db, adjudicate }, { issueKey: null, text: VIOLATING }, { mode: 'dryRun' });
    expect(adjudicate).toHaveBeenCalledTimes(THRESHOLDS.maxAdjudications.dryRun);
    expect(r.findings).toHaveLength(2);
    const [input, opts] = adjudicate.mock.calls[0]!;
    expect(opts.allowEscalation).toBe(false);
    expect(opts.deadlineMs).toBeGreaterThan(0);
    expect(opts.deadlineMs).toBeLessThanOrEqual(THRESHOLDS.budgetMs.dryRun);
    expect(input.workItem).toEqual({ key: null, text: VIOLATING });
    expect(input.decision.sourceExcerpt).toContain('message brokers');
  });

  it('falls back to deterministic verdicts when the budget is spent or the adjudicator fails', async () => {
    await decision(BROKERS);
    const adjudicate = adjudicator();
    const spent = await runGuard(
      { db, adjudicate },
      { issueKey: null, text: VIOLATING },
      { mode: 'dryRun', budgetMs: 0 },
    );
    expect(adjudicate).not.toHaveBeenCalled();
    expect(spent.findings[0]).toMatchObject({ verdict: 'CONFLICT', verified: false });
    const failing = vi.fn<Adjudicator>(async () => {
      throw new Error('LLM down');
    });
    const r = await runGuard({ db, adjudicate: failing }, { issueKey: null, text: VIOLATING }, { mode: 'dryRun' });
    expect(r.stats.deterministic).toBe(1);
    expect(r.findings[0]!.verified).toBe(false);
  });
});

describe('runGuard: modes', () => {
  it('dry run writes nothing, even with a work item key', async () => {
    await decision(BROKERS);
    const before = count('decision_events');
    const r = await runGuard({ db, adjudicate: null }, { issueKey: ISSUE, text: VIOLATING }, { mode: 'dryRun' });
    expect(r.findings[0]!.verdict).toBe('CONFLICT');
    expect(count('conflicts')).toBe(0);
    expect(count('decision_links')).toBe(0);
    expect(count('decision_events')).toBe(before);
  });

  it('persist mode needs a work item key', async () => {
    await expect(
      runGuard({ db, adjudicate: null }, { issueKey: null, text: VIOLATING }, { mode: 'persist' }),
    ).rejects.toThrow();
  });

  it('stores UNRELATED adjudications for reuse but does not report them', async () => {
    await decision(BROKERS);
    const adjudicate = adjudicator({ verdict: verdict({ verdict: 'UNRELATED', confidence: 0.8 }) });
    const r = await runGuard({ db, adjudicate }, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' });
    expect(r.findings).toEqual([]);
    expect(count('conflicts')).toBe(1);
    expect(count('decision_links')).toBe(0);
  });
});

describe('runGuard: precedents', () => {
  it('attaches past exceptions of the same decision, most similar first', async () => {
    await decision(BROKERS);
    const deps = { db, adjudicate: null };
    for (const [key, text, note] of [
      ['OPS-1', VIOLATING, 'Temporary RabbitMQ for notification fan-out during the Kafka migration'],
      ['OPS-2', `${VIOLATING} Again.`, 'Vendor appliance ships with its own broker, approved by architecture'],
    ] as const) {
      const r = await runGuard(deps, { issueKey: key, text }, { mode: 'persist' });
      const [row] = await db.query<{ id: string }>('SELECT id FROM conflicts WHERE issue_key = ?', [key]);
      expect(r.findings[0]!.precedents ?? []).toHaveLength(key === 'OPS-1' ? 0 : 1);
      await applyResolution(db, { conflictId: row!.id, action: 'ACK', note, actorAccountId: 'acc-1' });
    }
    const r = await runGuard(deps, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' });
    const precedents = r.findings[0]!.precedents!;
    expect(precedents.map((p) => p.issueKey)).toEqual(['OPS-1', 'OPS-2']);
    expect(precedents[0]).toMatchObject({ by: 'acc-1', note: expect.stringContaining('Temporary') });
    expect(precedents[0]!.similarity).toBeGreaterThan(precedents[1]!.similarity);
  });

  it("never cites a work item's own exception as its precedent", async () => {
    await decision(BROKERS);
    const deps = { db, adjudicate: null };
    await runGuard(deps, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' });
    const [row] = await db.query<{ id: string }>('SELECT id FROM conflicts WHERE issue_key = ?', [ISSUE]);
    await applyResolution(db, {
      conflictId: row!.id,
      action: 'ACK',
      note: 'Approved one-off for this ticket',
      actorAccountId: 'a',
    });
    const again = await runGuard(deps, { issueKey: ISSUE, text: VIOLATING }, { mode: 'dryRun' });
    expect(again.findings[0]!.precedents ?? []).toEqual([]);
    const other = await runGuard(deps, { issueKey: null, text: VIOLATING }, { mode: 'dryRun' });
    expect(other.findings[0]!.precedents!.map((p) => p.issueKey)).toEqual([ISSUE]);
  });
});

describe('fuseVerdict', () => {
  const ev = checkDecision({ statement: BROKERS, predicates: [] }, VIOLATING);
  const c = { bm25Norm: 1, pre: 1, ev, statement: BROKERS };
  const llm = (v: Partial<LlmVerdict>, verified = true): AdjudicationResult => ({
    verdict: verdict(v),
    verified,
    model: 'test-model',
    escalated: false,
  });

  it.each([
    ['verified confident CONFLICT', llm({}), 'CONFLICT', true],
    ['verified CONFLICT below τ_c', llm({ confidence: 0.6 }), 'RELATED', true],
    ['unverified CONFLICT', llm({}, false), 'RELATED', false],
    ['RELATED', llm({ verdict: 'RELATED' }), 'RELATED', true],
    ['ALIGNED never becomes CONFLICT', llm({ verdict: 'ALIGNED', confidence: 0.99 }), 'ALIGNED', true],
    ['UNRELATED never becomes CONFLICT', llm({ verdict: 'UNRELATED', confidence: 0.99 }), 'UNRELATED', true],
  ] as const)('%s', (_n, res, expected, verified) => {
    expect(fuseVerdict(res, c)).toMatchObject({ verdict: expected, verified });
  });

  it('deterministic: CONFLICT needs full tension and a close retrieval match', () => {
    expect(fuseVerdict(null, c)).toMatchObject({ verdict: 'CONFLICT', verified: false, confidence: 1 });
    expect(fuseVerdict(null, { ...c, bm25Norm: 0.4 }).verdict).toBe('RELATED');
    const weak = checkDecision({ statement: BROKERS, predicates: [] }, 'Retire the last RabbitMQ broker');
    expect(fuseVerdict(null, { ...c, ev: weak, pre: 0.6 })).toMatchObject({ verdict: 'RELATED', confidence: 0.6 });
    const none = { tension: 0, aligned: false, evidence: null };
    expect(fuseVerdict(null, { ...c, ev: none })).toMatchObject({ decisionQuote: BROKERS, workItemQuote: '' });
  });
});

it('textHash ignores whitespace and case', () => {
  expect(textHash('Add  RabbitMQ\n')).toBe(textHash('add rabbitmq'));
});
