import { beforeEach, describe, expect, it } from 'vitest';
import { ConflictsRepo } from '../../../src/db/conflicts';
import { decodeCursor, encodeCursor, pageSize } from '../../../src/db/cursor';
import { DbError, fromSqlDate, toSqlDate } from '../../../src/db/db';
import { DecisionsRepo } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { LinksRepo } from '../../../src/db/links';
import { PredicatesRepo } from '../../../src/db/predicates';
import { SourcesRepo } from '../../../src/db/sources';
import type { DecisionSource, GuardPredicate } from '../../../src/contracts';
import { newDecision, sha256 } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

let db: FakeDb;
let decisions: DecisionsRepo;
let events: EventsRepo;
beforeEach(() => {
  db = createFakeDb();
  decisions = new DecisionsRepo(db);
  events = new EventsRepo(db);
});

const source = (over: Partial<DecisionSource> = {}): DecisionSource => ({
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: '98304',
  localId: 'a1b2c3',
  url: 'https://example.atlassian.net/wiki/spaces/ENG/pages/98304',
  excerpt: 'We will retire the SOAP gateway by Q3.',
  authorAccountId: '5b10ac8d82e05b22cc7d4ef5',
  capturedAt: '2026-11-20T10:00:00.000Z',
  ...over,
});

const predicate: GuardPredicate = {
  polarity: 'MUST_NOT',
  subject: 'legacy SOAP gateway',
  subjectTerms: ['soap', 'gateway'],
  actionTerms: ['add', 'endpoint'],
  conditionText: null,
  quote: 'retire the SOAP gateway',
};

describe('helpers', () => {
  it('round-trips DATETIME and cursors, rejects junk cursors', () => {
    expect(toSqlDate('2026-11-29T08:07:06.789Z')).toBe('2026-11-29 08:07:06');
    expect(fromSqlDate('2026-11-29 08:07:06')).toBe('2026-11-29T08:07:06.000Z');
    const c = { updatedAt: '2026-11-29T08:07:06.000Z', id: '0190a1b2-0000-7000-8000-000000000000' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    for (const bad of ['', 'not-base64', encodeCursor({ updatedAt: '', id: 'x' })]) {
      expect(() => decodeCursor(bad)).toThrow(expect.objectContaining({ code: 'INVALID_CURSOR' }));
    }
    expect([pageSize(undefined), pageSize(0), pageSize(500), pageSize(10.7)]).toEqual([25, 1, 50, 10]);
  });
});

describe('DecisionsRepo', () => {
  it('creates DEC-1, DEC-2… with a CAPTURED event and reads back by id, seq, ref and hash', async () => {
    const a = await decisions.create(
      newDecision({
        title: 'Retire SOAP',
        statement: 'No new SOAP endpoints',
        rationale: 'Cost',
        alternatives: [{ option: 'Keep SOAP', reasonRejected: 'cost', quote: null }],
        scope: { projects: ['PAY'], spaces: ['ENG'], components: [], labels: [], global: false },
        ownerAccountId: 'acc-1',
        decidedAt: '2026-11-01T09:30:00.000Z',
        confidence: 0.9,
      }),
      'acc-1',
    );
    const b = await decisions.create(newDecision(), null);
    expect([a.seq, a.ref, b.seq]).toEqual([1, 'DEC-1', 2]);
    expect(a).toMatchObject({
      title: 'Retire SOAP',
      rationale: 'Cost',
      alternatives: [{ option: 'Keep SOAP', reasonRejected: 'cost', quote: null }],
      scope: { projects: ['PAY'], spaces: ['ENG'], global: false },
      decidedAt: '2026-11-01T09:30:00.000Z',
      confidence: 0.9,
      version: 1,
      supersededBy: null,
      healthScore: null,
    });
    expect(await decisions.getBySeq(1)).toEqual(a);
    expect(await decisions.getByRef('DEC-2')).toEqual(b);
    expect(await decisions.getByRef('nope')).toBeNull();
    expect(await decisions.findByHash(sha256('No new SOAP endpoints'))).toEqual(a);
    expect(await decisions.findByHash(sha256('absent'))).toBeNull();
    expect(await decisions.getById('missing')).toBeNull();
    expect(await events.listByDecision(a.id)).toMatchObject([
      { type: 'CAPTURED', actorAccountId: 'acc-1', payload: { status: 'ACCEPTED' } },
    ]);
  });

  it('rejects invalid input before touching the database', async () => {
    await expect(decisions.create(newDecision({ contentHash: 'nope' }), null)).rejects.toThrow();
    await expect(decisions.create(newDecision({ title: '' }), null)).rejects.toThrow();
    expect(db.statements).toEqual([]);
  });

  it('allocates 20 unique seqs under 20 concurrent creates (duplicate-key retry)', async () => {
    const rows = await Promise.all(Array.from({ length: 20 }, () => decisions.create(newDecision(), null)));
    const seqs = rows.map((r) => r.seq).sort((x, y) => x - y);
    expect(new Set(seqs).size).toBe(20);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    // contention really happened: more seq reads than inserts that succeeded
    expect(db.statements.filter((s) => s.startsWith('SELECT COALESCE')).length).toBeGreaterThan(20);
  });

  it('updates optimistically: bumps version, appends the event, rejects stale versions', async () => {
    const d = await decisions.create(newDecision(), null);
    const next = await decisions.create(newDecision(), null);
    const u = await decisions.updateVersioned(
      d.id,
      1,
      { status: 'SUPERSEDED', supersededBy: next.id, rationale: null, decidedAt: '2026-11-02T00:00:00Z' },
      { type: 'SUPERSEDED', actorAccountId: 'acc-2', payload: { by: next.ref } },
    );
    expect(u).toMatchObject({ version: 2, status: 'SUPERSEDED', supersededBy: next.id });
    await expect(
      decisions.updateVersioned(d.id, 1, { title: 'x' }, { type: 'EDITED', actorAccountId: null }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(
      decisions.updateVersioned('missing', 1, { title: 'x' }, { type: 'EDITED', actorAccountId: null }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const evs = await events.listByDecision(d.id);
    expect(evs.map((e) => e.type)).toEqual(['CAPTURED', 'SUPERSEDED']);
    expect(evs[1]?.payload).toMatchObject({ by: next.ref, version: 2 });
    expect(await events.listByDecision(d.id, { types: ['SUPERSEDED'], limit: 1 })).toHaveLength(1);
  });

  it('sets the health score without a version bump or event', async () => {
    const d = await decisions.create(newDecision(), null);
    await decisions.setHealthScore(d.id, 123.456);
    expect(await decisions.getById(d.id)).toMatchObject({ healthScore: 100, version: 1, updatedAt: d.updatedAt });
    expect(await events.listByDecision(d.id)).toHaveLength(1);
  });

  it('pages with a keyset cursor, newest first, without gaps or repeats', async () => {
    const created = [];
    for (let i = 0; i < 7; i++)
      created.push(await decisions.create(newDecision(), null, new Date(Date.UTC(2026, 10, 1 + (i % 3)))));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<DecisionsRepo['list']>> = await decisions.list({}, cursor, 3);
      expect(page.items.length).toBeLessThanOrEqual(3);
      seen.push(...page.items.map((d) => d.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    const expected = [...created].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    expect(seen).toEqual(expected.map((d) => d.id));
    expect((await decisions.list({}, null, 7)).nextCursor).toBeNull();
    await expect(decisions.list({}, 'garbage')).rejects.toBeInstanceOf(DbError);
  });

  it('filters by status in SQL and by scope in memory', async () => {
    const scope = (s: object) => ({ projects: [], spaces: [], components: [], labels: [], global: false, ...s });
    const pay = await decisions.create(newDecision({ scope: scope({ projects: ['PAY'] }) }), null);
    const eng = await decisions.create(newDecision({ scope: scope({ spaces: ['ENG'] }) }), null);
    const glob = await decisions.create(newDecision({ scope: scope({ global: true }) }), null);
    await decisions.create(newDecision({ scope: scope({ projects: ['OPS'] }), status: 'PROPOSED' }), null);
    const ids = async (f: Parameters<DecisionsRepo['list']>[0]) =>
      (await decisions.list(f)).items.map((d) => d.id).sort();

    expect(await ids({ project: 'pay' })).toEqual([pay.id, glob.id].sort());
    expect(await ids({ space: 'ENG' })).toEqual([eng.id, glob.id].sort());
    expect(await ids({ statuses: ['PROPOSED'] })).toHaveLength(1);
    expect(await ids({ statuses: ['PROPOSED'], project: 'PAY' })).toEqual([]);
    const first = await decisions.list({ project: 'PAY' }, null, 1);
    expect(first.items).toHaveLength(1);
    const second = await decisions.list({ project: 'PAY' }, first.nextCursor, 1);
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  });

  it('assembles the contract record with sources, predicates and the superseding ref', async () => {
    const d = await decisions.create(newDecision(), null);
    const by = await decisions.create(newDecision(), null);
    await new SourcesRepo(db).upsert(d.id, source());
    await new PredicatesRepo(db).replaceForDecision(d.id, [predicate]);
    await decisions.updateVersioned(d.id, 1, { supersededBy: by.id }, { type: 'SUPERSEDED', actorAccountId: null });
    const rec = await decisions.getRecord(d.id);
    expect(rec).toMatchObject({ id: d.id, ref: 'DEC-1', supersededBy: 'DEC-2', version: 2 });
    expect(rec?.sources).toEqual([source()]);
    expect(rec?.predicates).toEqual([predicate]);
    expect(await decisions.getRecord('missing')).toBeNull();
  });
});

describe('SourcesRepo', () => {
  it('upserts by (type, productRef, localId), including sources without a localId', async () => {
    const repo = new SourcesRepo(db);
    const d = await decisions.create(newDecision(), null);
    const other = await decisions.create(newDecision(), null);
    const first = await repo.upsert(d.id, source());
    expect(first.created).toBe(true);
    const again = await repo.upsert(d.id, source({ excerpt: 'edited', capturedAt: '2026-11-21T00:00:00Z' }));
    expect(again).toMatchObject({ created: false, source: { id: first.source.id, excerpt: 'edited' } });
    // same source claimed by another decision: left alone
    expect(await repo.upsert(other.id, source({ excerpt: 'x' }))).toMatchObject({
      created: false,
      source: { decisionId: d.id, excerpt: 'edited' },
    });

    const comment = source({ sourceType: 'JIRA_COMMENT', productRef: '10042', localId: null });
    expect((await repo.upsert(d.id, comment)).created).toBe(true);
    expect((await repo.upsert(d.id, comment)).created).toBe(false);
    expect(await repo.findByRef('JIRA_COMMENT', '10042', null)).toMatchObject({ localId: null });

    expect(await repo.listByDecision(d.id)).toHaveLength(2);
    expect(await repo.listByDecisions([d.id, other.id, d.id])).toHaveLength(2);
    expect(await repo.listByProductRef('98304', ['CONFLUENCE_DECISION_ITEM', 'CONFLUENCE_DACI'])).toHaveLength(1);
    expect(await repo.listByProductRef('98304', ['JIRA_COMMENT'])).toEqual([]);
    expect(await repo.listByProductRef('98304', [])).toEqual([]);
    await expect(repo.upsert(d.id, source({ excerpt: 'x'.repeat(2001) }))).rejects.toThrow();
  });

  it('freshness stamps and a resumable sweep over distinct product refs', async () => {
    const repo = new SourcesRepo(db);
    const d = await decisions.create(newDecision(), null);
    const { source: s } = await repo.upsert(d.id, source());
    await repo.upsert(d.id, source({ localId: 'second' }));
    await repo.upsert(d.id, source({ productRef: '98305' }));
    await repo.upsert(d.id, source({ sourceType: 'JIRA_COMMENT', productRef: '10042', localId: null }));
    expect((await repo.freshness([d.id])).every((f) => f.contextHash === null && f.refreshedAt === null)).toBe(true);
    await repo.setContextHash(s.id, sha256('context'));
    await repo.setRefreshedAt(s.id, new Date('2026-11-29T10:00:00Z'));
    expect((await repo.freshness([d.id])).find((f) => f.id === s.id)).toEqual({
      id: s.id,
      decisionId: d.id,
      contextHash: sha256('context'),
      refreshedAt: '2026-11-29T10:00:00.000Z',
    });
    const pages = ['CONFLUENCE_DECISION_ITEM', 'CONFLUENCE_DACI'] as const;
    expect(await repo.listProductRefs(pages, null, 10)).toEqual(['98304', '98305']);
    expect(await repo.listProductRefs(pages, null, 1)).toEqual(['98304']);
    expect(await repo.listProductRefs(pages, '98304', 10)).toEqual(['98305']);
    expect(await repo.listProductRefs([], null, 10)).toEqual([]);
  });
});

describe('PredicatesRepo', () => {
  it('replaces all predicates of a decision', async () => {
    const repo = new PredicatesRepo(db);
    await repo.replaceForDecision('d1', [predicate, { ...predicate, polarity: 'PREFER', subject: 'REST' }]);
    expect(await repo.listByDecision('d1')).toHaveLength(2);
    await repo.replaceForDecision('d1', [predicate]);
    expect(await repo.listByDecision('d1')).toMatchObject([{ ...predicate, decisionId: 'd1' }]);
    await repo.replaceForDecision('d1', []);
    expect(await repo.listByDecisions(['d1'])).toEqual([]);
  });
});

describe('LinksRepo', () => {
  it('adds links idempotently with one LINKED event', async () => {
    const repo = new LinksRepo(db);
    const d = await decisions.create(newDecision(), null);
    const link = { decisionId: d.id, targetType: 'JIRA_ISSUE', targetRef: '10001', relation: 'IMPLEMENTS' } as const;
    expect(await repo.add(link, 'acc-1')).toBe(true);
    expect(await repo.add(link, 'acc-1')).toBe(false);
    expect(await repo.listByDecision(d.id)).toMatchObject([link]);
    expect(await repo.listByTarget('JIRA_ISSUE', '10001')).toHaveLength(1);
    expect((await events.listByDecision(d.id, { types: ['LINKED'] })).map((e) => e.payload)).toEqual([
      { targetType: 'JIRA_ISSUE', targetRef: '10001', relation: 'IMPLEMENTS' },
    ]);
    await expect(repo.add({ ...link, relation: 'BOGUS' as never }, null)).rejects.toThrow();
  });
});

describe('ConflictsRepo', () => {
  const evaluation = (over = {}) => ({
    decisionId: 'd1',
    decisionVersion: 1,
    issueKey: 'PAY-7',
    issueTextHash: sha256('issue text'),
    verdict: 'CONFLICT' as const,
    confidence: 0.82,
    verified: true,
    decisionQuote: 'retire the SOAP gateway',
    workItemQuote: 'add a SOAP endpoint',
    explanation: 'Adds to what was retired',
    ...over,
  });

  it('honours uq_eval: the same evaluation is stored once and raises one event', async () => {
    const repo = new ConflictsRepo(db);
    const a = await repo.upsertEvaluation(evaluation());
    const b = await repo.upsertEvaluation(evaluation({ explanation: 'different wording' }));
    expect(a.created).toBe(true);
    expect(b).toMatchObject({
      created: false,
      conflict: { id: a.conflict.id, explanation: 'Adds to what was retired' },
    });
    expect(a.conflict).toMatchObject({ state: 'OPEN', verified: true, confidence: 0.82 });
    // new decision version = new evaluation
    expect((await repo.upsertEvaluation(evaluation({ decisionVersion: 2, verdict: 'RELATED' }))).created).toBe(true);
    expect(await repo.listByIssue('PAY-7')).toHaveLength(2);
    expect(await repo.listByIssue('PAY-7', ['OPEN'])).toHaveLength(2);
    expect(await repo.listByDecision('d1', ['DISMISSED'])).toEqual([]);
    expect((await events.listByDecision('d1')).map((e) => e.type)).toEqual(['CONFLICT_RAISED']);
  });

  it('transitions state optimistically and records the event with the note', async () => {
    const repo = new ConflictsRepo(db);
    const { conflict } = await repo.upsertEvaluation(evaluation());
    const acked = await repo.transition(
      conflict.id,
      'OPEN',
      { state: 'ACKNOWLEDGED', resolvedBy: 'acc-9', resolutionNote: 'Vendor contract needs it until March' },
      'EXCEPTION_GRANTED',
    );
    expect(acked).toMatchObject({ state: 'ACKNOWLEDGED', resolvedBy: 'acc-9' });
    await expect(
      repo.transition(
        conflict.id,
        'OPEN',
        { state: 'DISMISSED', resolvedBy: 'acc-9', resolutionNote: null },
        'DISMISSED',
      ),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    await expect(
      repo.transition('missing', 'OPEN', { state: 'DISMISSED', resolvedBy: null, resolutionNote: null }, 'DISMISSED'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const granted = await events.listByDecision('d1', { types: ['EXCEPTION_GRANTED'] });
    expect(granted[0]).toMatchObject({
      actorAccountId: 'acc-9',
      payload: {
        conflictId: conflict.id,
        from: 'OPEN',
        to: 'ACKNOWLEDGED',
        note: 'Vendor contract needs it until March',
      },
    });
    expect(await repo.getById('missing')).toBeNull();
  });

  it('rewrites the verdict of an OPEN evaluation in place, never a handled one, without events', async () => {
    const repo = new ConflictsRepo(db);
    const { conflict } = await repo.upsertEvaluation(evaluation({ verdict: 'RELATED', verified: false }));
    const verdict = {
      verdict: 'CONFLICT' as const,
      confidence: 0.9,
      verified: true,
      decisionQuote: 'retire the SOAP gateway',
      workItemQuote: 'add a SOAP endpoint',
      explanation: 'Verified by the AI comparison',
    };
    const updated = await repo.updateVerdict(conflict.id, verdict, new Date(Date.UTC(2026, 10, 2)));
    expect(updated).toMatchObject({ id: conflict.id, state: 'OPEN', ...verdict });
    expect(updated!.updatedAt).toBe('2026-11-02T00:00:00.000Z');
    await repo.transition(
      conflict.id,
      'OPEN',
      { state: 'DISMISSED', resolvedBy: 'a', resolutionNote: null },
      'DISMISSED',
    );
    expect(await repo.updateVerdict(conflict.id, { ...verdict, verdict: 'ALIGNED' })).toBeNull();
    expect(await repo.getById(conflict.id)).toMatchObject({ verdict: 'CONFLICT', state: 'DISMISSED' });
    expect(await repo.updateVerdict('missing', verdict)).toBeNull();
    expect((await events.listByDecision('d1')).map((e) => e.type)).toEqual(['DISMISSED']);
  });
});
