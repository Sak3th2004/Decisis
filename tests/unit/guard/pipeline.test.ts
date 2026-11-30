import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdjudicationResult, Adjudicator, GuardPredicate, LlmVerdict } from '../../../src/contracts';
import { ConflictsRepo } from '../../../src/db/conflicts';
import { DecisionsRepo, type DecisionRow } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { LinksRepo } from '../../../src/db/links';
import { PredicatesRepo } from '../../../src/db/predicates';
import { SourcesRepo } from '../../../src/db/sources';
import { applyResolution } from '../../../src/guard/lifecycle';
import { fuseVerdict, runGuard, textHash } from '../../../src/guard/pipeline';
import { checkDecision } from '../../../src/guard/predicates';
import { THRESHOLDS, type Thresholds } from '../../../src/guard/thresholds';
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
    // every finding explains why it applies: scope reason and the work item's own matched words
    expect(r.findings[0]!.applies).toMatchObject({ reason: expect.any(String), project: null });
    expect(r.findings[0]!.applies!.matchedTerms.length).toBeGreaterThan(0);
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
  const canViewIssue = async (key: string) => key !== 'SECRET-1';

  it('attaches past exceptions of the same decision, most similar first', async () => {
    await decision(BROKERS);
    const deps = { db, adjudicate: null, canViewIssue };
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
    const deps = { db, adjudicate: null, canViewIssue };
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

  it('hides exception notes on work items the caller cannot view, and all of them without a caller', async () => {
    const d = await decision(BROKERS);
    const events = new EventsRepo(db);
    for (const issueKey of ['SECRET-1', 'OPS-3'])
      await events.append(
        {
          decisionId: d.id,
          type: 'EXCEPTION_GRANTED',
          actorAccountId: 'acc-1',
          payload: { issueKey, note: `RabbitMQ approved for notification fan-out on ${issueKey}` },
        },
        new Date(Date.UTC(2026, 10, 1)),
      );
    const dry = { issueKey: null, text: VIOLATING };
    const r = await runGuard({ db, adjudicate: null, canViewIssue }, dry, { mode: 'dryRun' });
    expect(r.findings[0]!.precedents!.map((p) => p.issueKey)).toEqual(['OPS-3']);
    // the app-context consumer has no caller: it gets (and could leak) no notes at all
    const app = await runGuard({ db, adjudicate: null }, { issueKey: ISSUE, text: VIOLATING }, { mode: 'persist' });
    expect(app.findings[0]!.precedents).toBeUndefined();
    // a failing permission check hides the note
    const reject = async () => Promise.reject(new Error('net'));
    const failing = await runGuard({ db, adjudicate: null, canViewIssue: reject }, dry, { mode: 'dryRun' });
    expect(failing.findings[0]!.precedents).toBeUndefined();
  });
});

describe('runGuard: unverified evaluations are judged again', () => {
  const raisedEvents = async (decisionId: string) =>
    (await new EventsRepo(db).listByDecision(decisionId, { types: ['CONFLICT_RAISED'] })).length;
  const persist = (adjudicate: Adjudicator | null, text = VIOLATING) =>
    runGuard({ db, adjudicate }, { issueKey: ISSUE, text }, { mode: 'persist' });
  const ack = (conflictId: string) =>
    applyResolution(db, { conflictId, action: 'ACK', note: 'Approved by the platform team', actorAccountId: 'a' });

  it('AI unavailable then available again: the same row is verified in place, raised and commented once', async () => {
    const d = await decision(BROKERS);
    const offline = await persist(null);
    expect(offline.findings[0]).toMatchObject({ verdict: 'CONFLICT', verified: false });
    expect(offline.raised).toHaveLength(1);
    const [before] = await new ConflictsRepo(db).listByIssue(ISSUE);

    const adjudicate = adjudicator();
    const online = await persist(adjudicate);
    expect(adjudicate).toHaveBeenCalledTimes(1);
    expect(online.stats).toMatchObject({ adjudicated: 1, reused: 0, deterministic: 0 });
    expect(online.findings[0]).toMatchObject({
      verdict: 'CONFLICT',
      verified: true,
      explanation: 'Adds a new broker.',
    });
    expect(online.raised).toEqual([]); // already linked and commented
    expect(await new ConflictsRepo(db).listByIssue(ISSUE)).toEqual([
      expect.objectContaining({ id: before!.id, verified: true, state: 'OPEN' }),
    ]);
    expect(await raisedEvents(d.id)).toBe(1);

    // verified now: reused, the AI is not asked again
    const again = await persist(adjudicate);
    expect(adjudicate).toHaveBeenCalledTimes(1);
    expect(again.stats.reused).toBe(1);
  });

  it('raises (once) a deterministic RELATED the AI finds to be a CONFLICT', async () => {
    const d = await decision(BROKERS);
    const text = 'Retire the last RabbitMQ broker for the email service';
    await persist(null, text);
    const adjudicate = adjudicator();
    const r = await persist(adjudicate, text);
    expect(r.raised).toEqual([expect.objectContaining({ ref: d.ref })]);
    expect(await raisedEvents(d.id)).toBe(1);
    expect(count('conflicts')).toBe(1);
    expect((await persist(adjudicate, text)).raised).toEqual([]);
    expect(await raisedEvents(d.id)).toBe(1);
  });

  it('keeps the deterministic row when the AI is still unavailable', async () => {
    await decision(BROKERS);
    await persist(null);
    const down = adjudicator(null);
    const r = await persist(down);
    expect(down).toHaveBeenCalledTimes(1);
    expect(r.stats).toMatchObject({ reused: 1, adjudicated: 0 });
    expect(r.findings[0]).toMatchObject({ verdict: 'CONFLICT', verified: false });
  });

  it('never re-judges a row a human has handled', async () => {
    await decision(BROKERS);
    await persist(null);
    const [row] = await new ConflictsRepo(db).listByIssue(ISSUE);
    await ack(row!.id);
    const adjudicate = adjudicator({ verdict: verdict({ verdict: 'ALIGNED' }) });
    await persist(adjudicate);
    expect(adjudicate).not.toHaveBeenCalled();
    expect(await new ConflictsRepo(db).getById(row!.id)).toMatchObject({
      state: 'ACKNOWLEDGED',
      verified: false,
      verdict: 'CONFLICT',
    });
  });

  it('does not pay again for an AI answer whose quotes did not verify', async () => {
    await decision(BROKERS);
    const adjudicate = adjudicator({ verified: false });
    await persist(adjudicate);
    await persist(adjudicate);
    expect(adjudicate).toHaveBeenCalledTimes(1);
  });

  it('dry run judges the stored guess again but writes nothing', async () => {
    await decision(BROKERS);
    await persist(null);
    const input = { issueKey: ISSUE, text: VIOLATING };
    const r = await runGuard({ db, adjudicate: adjudicator() }, input, { mode: 'dryRun' });
    expect(r.findings[0]!.verified).toBe(true);
    expect((await new ConflictsRepo(db).listByIssue(ISSUE))[0]!.verified).toBe(false);
  });
});

describe('runGuard: stale conflicts after the work item changes', () => {
  const COMPLIANT = 'Fix the invoice PDF header';
  const RELATED = 'Retire the last RabbitMQ broker for the email service';
  const rows = () => new ConflictsRepo(db).listByIssue(ISSUE);
  const persist = (text: string, opts: { maxAdjudications?: number } = {}) =>
    runGuard({ db, adjudicate: null }, { issueKey: ISSUE, text }, { mode: 'persist', ...opts });

  it('issue rewritten to comply: the old OPEN conflict is resolved by the system, with history kept', async () => {
    const d = await decision(BROKERS);
    await persist(VIOLATING);
    const r = await persist(COMPLIANT);
    expect(r.findings).toEqual([]);
    expect(r.stats).toMatchObject({ retrieved: 0, candidates: 1 }); // re-judged although nothing retrieved it
    const all = await rows();
    expect(all.find((x) => x.verdict === 'CONFLICT')).toMatchObject({
      state: 'RESOLVED',
      resolvedBy: null,
      resolutionNote: 'Work item changed; no longer conflicts.',
    });
    // the re-judgement of the new text is stored (unreported) for reuse
    expect(all.find((x) => x.issueTextHash === r.textHash)).toMatchObject({ verdict: 'UNRELATED', verified: false });
    const [event] = await new EventsRepo(db).listByDecision(d.id, { types: ['STATUS_CHANGED'] });
    expect(event).toMatchObject({ actorAccountId: null, payload: { from: 'OPEN', to: 'RESOLVED' } });
  });

  it('closes the old conflict when the new text is only related, and replaces it when it still conflicts', async () => {
    await decision(BROKERS);
    await persist(VIOLATING);
    await persist(RELATED);
    expect((await rows()).map((r) => [r.verdict, r.state, r.resolutionNote])).toEqual([
      ['RELATED', 'OPEN', null],
      ['CONFLICT', 'RESOLVED', 'Work item changed; no longer conflicts.'],
    ]);
    const still = await persist(`${VIOLATING} With priority queues.`);
    expect(still.raised).toEqual([]); // one comment per work item and decision
    const open = (await rows()).filter((r) => r.state === 'OPEN' && r.verdict === 'CONFLICT');
    expect(open.map((r) => r.issueTextHash)).toEqual([still.textHash]);
  });

  it('never touches a conflict a human has handled', async () => {
    await decision(BROKERS);
    await persist(VIOLATING);
    const [row] = await rows();
    await applyResolution(db, {
      conflictId: row!.id,
      action: 'ACK',
      note: 'Approved by the platform team',
      actorAccountId: 'a',
    });
    await persist(COMPLIANT);
    expect(await new ConflictsRepo(db).getById(row!.id)).toMatchObject({ state: 'ACKNOWLEDGED', resolvedBy: 'a' });
  });

  it('reopens a conflict the system closed when the text comes back', async () => {
    await decision(BROKERS);
    const first = await persist(VIOLATING);
    await persist(COMPLIANT);
    expect((await persist(VIOLATING)).raised).toEqual([]);
    expect(await new ConflictsRepo(db).getById(first.raised[0]!.conflictId)).toMatchObject({
      state: 'OPEN',
      resolvedBy: null,
      resolutionNote: null,
    });
  });

  it('closes the evaluation of an older decision version on the same text', async () => {
    const d = await decision(BROKERS);
    await persist(VIOLATING);
    await new DecisionsRepo(db).updateVersioned(
      d.id,
      d.version,
      { rationale: 'One broker is enough.' },
      { type: 'EDITED', actorAccountId: 'a' },
    );
    await persist(VIOLATING);
    expect((await rows()).map((r) => [r.decisionVersion, r.state, r.resolutionNote])).toEqual([
      [d.version + 1, 'OPEN', null],
      [d.version, 'RESOLVED', 'Decision changed; replaced by a newer evaluation.'],
    ]);
  });

  it('keeps an OPEN conflict on the same text when the decision only dropped out of the ranking', async () => {
    await decision(BROKERS);
    await persist(VIOLATING);
    await persist(VIOLATING, { maxAdjudications: 0 });
    expect((await rows())[0]!.state).toBe('OPEN');
  });

  it('a decision ranked below the cut after an edit that still conflicts stays OPEN (re-checked first)', async () => {
    const d = await decision(BROKERS);
    await persist(VIOLATING);
    const other = await decision('Invoice PDF exports use the shared invoice PDF renderer and template.');
    const edited = `Invoice PDF export: invoice PDF renderer, invoice PDF template.\n${VIOLATING}`;
    // one retrieval slot and one adjudication: the other decision wins retrieval, the re-check still runs first
    const topK: number = 1; // widened like the eval's overrides: Thresholds holds literal types
    const deps = { db, adjudicate: null, thresholds: { ...THRESHOLDS, topK } as Thresholds };
    const dry = await runGuard(deps, { issueKey: ISSUE, text: edited }, { mode: 'dryRun', maxAdjudications: 1 });
    expect(dry.findings.map((f) => f.decisionId)).toEqual([other.ref]); // below the cut without the re-check
    const r = await runGuard(deps, { issueKey: ISSUE, text: edited }, { mode: 'persist', maxAdjudications: 1 });
    expect(r.stats.retrieved).toBe(1);
    expect(r.findings.map((f) => [f.decisionId, f.verdict])).toEqual([[d.ref, 'CONFLICT']]);
    expect(r.findings.map((f) => f.decisionId)).not.toContain(other.ref);
    const open = (await rows()).filter((x) => x.state === 'OPEN' && x.verdict === 'CONFLICT');
    expect(open.map((x) => [x.decisionId, x.issueTextHash])).toEqual([[d.id, r.textHash]]);
    expect(r.raised).toEqual([]); // the same conflict: no second comment
  });

  it('an AI answer that could not be verified does not close a raised conflict', async () => {
    await decision(BROKERS);
    const first = await persist(VIOLATING);
    const unverified = adjudicator({ verdict: verdict({ verdict: 'ALIGNED' }), verified: false });
    await runGuard({ db, adjudicate: unverified }, { issueKey: ISSUE, text: COMPLIANT }, { mode: 'persist' });
    expect(unverified).toHaveBeenCalledTimes(1);
    expect(await new ConflictsRepo(db).getById(first.raised[0]!.conflictId)).toMatchObject({ state: 'OPEN' });
    // a verified answer does
    await runGuard(
      { db, adjudicate: adjudicator({ verdict: verdict({ verdict: 'ALIGNED' }) }) },
      { issueKey: ISSUE, text: `${COMPLIANT}.` },
      { mode: 'persist' },
    );
    expect(await new ConflictsRepo(db).getById(first.raised[0]!.conflictId)).toMatchObject({ state: 'RESOLVED' });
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
