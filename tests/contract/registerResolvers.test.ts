// Contract tests for the Register v2 list, filter facets, decision detail and dashboard resolvers.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionSource } from '../../src/contracts';
import { createVisibility, type Target } from '../../src/actions/visibility';
import { ConflictsRepo } from '../../src/db/conflicts';
import { DecisionsRepo, type DecisionRow } from '../../src/db/decisions';
import { EventsRepo } from '../../src/db/events';
import { LinksRepo } from '../../src/db/links';
import { PredicatesRepo } from '../../src/db/predicates';
import { SourcesRepo } from '../../src/db/sources';
import { indexDecision } from '../../src/retrieval/indexer';
import { getDashboard } from '../../src/ui-api/dashboard';
import { listDecisions, registerFacets } from '../../src/ui-api/decisions';
import { decisionDetail, type DetailEnv } from '../../src/ui-api/detail';
import { HEALTH, healthOf } from '../../src/domain/health';
import type { ContradictionView } from '../../src/guard/radar';
import type { ImpactGraph } from '../../src/ui-api/impact';
import {
  NO_OWNER,
  UNDER_PRESSURE_BELOW,
  healthBand,
  type HealthView,
  type ImpactGraphView,
} from '../../src/ui-api/types';
import { newDecision, sha256 } from '../fakes/decisions';
import { createFakeDb, type FakeDb } from '../fakes/sqliteDb';

let db: FakeDb;
let repo: DecisionsRepo;
let sources: SourcesRepo;
let conflicts: ConflictsRepo;
beforeEach(() => {
  db = createFakeDb();
  repo = new DecisionsRepo(db);
  sources = new SourcesRepo(db);
  conflicts = new ConflictsRepo(db);
});

const NOW = new Date(Date.UTC(2026, 10, 30, 12));
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute));
const noNames = async () => new Map<string, string>();
const names = async (ids: string[]) => new Map(ids.map((i) => [i, `Name of ${i}`]));

const page = (pageId: string, localId = 'x'): DecisionSource => ({
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: pageId,
  localId,
  url: `https://site.example/wiki/pages/${pageId}`,
  excerpt: `excerpt of page ${pageId}`,
  authorAccountId: null,
  capturedAt: '2026-11-01T00:00:00.000Z',
});
const comment = (issueKey: string, commentId: string): DecisionSource => ({
  sourceType: 'JIRA_COMMENT',
  productRef: commentId,
  localId: null,
  url: `https://site.example/browse/${issueKey}?focusedCommentId=${commentId}`,
  excerpt: 'DECISION: comment text',
  authorAccountId: null,
  capturedAt: '2026-11-02T00:00:00.000Z',
});

/** Visibility where only the listed pages/issues/comments can be seen. */
function seeOnly(visible: string[]) {
  const probe = vi.fn(async (t: Target) =>
    visible.includes(t.kind === 'page' ? t.pageId : t.kind === 'issue' ? t.issueKey : t.commentId),
  );
  return { visibility: createVisibility(probe), probe };
}

async function decision(over: Parameters<typeof newDecision>[0] = {}, pageId?: string, when?: Date) {
  const d = await repo.create(newDecision(over), null, when);
  if (pageId) await sources.upsert(d.id, page(pageId));
  return d;
}

async function conflict(d: DecisionRow, issueKey: string, when = NOW, over: { verdict?: 'CONFLICT' | 'RELATED' } = {}) {
  return (
    await conflicts.upsertEvaluation(
      {
        decisionId: d.id,
        decisionVersion: d.version,
        issueKey,
        issueTextHash: sha256(`${issueKey}${Math.random()}`),
        verdict: over.verdict ?? 'CONFLICT',
        confidence: 0.9,
        verified: true,
        decisionQuote: 'decision quote',
        workItemQuote: 'work item quote',
        explanation: 'explanation',
      },
      when,
    )
  ).conflict;
}

// ---------------------------------------------------------------------------------------------------------------
describe('listDecisions v2', () => {
  it('rejects unknown sorts, health bands and oversize owners', async () => {
    for (const bad of [{ sort: 'random' }, { health: 'great' }, { owner: '' }, { owner: 'x'.repeat(129) }]) {
      const r = await listDecisions(db, bad, noNames);
      expect(!r.ok && r.error.code).toBe('INVALID_INPUT');
    }
  });

  it('filters by owner, including decisions without one', async () => {
    const mine = await decision({ ownerAccountId: 'acc-1' }, '1');
    await decision({ ownerAccountId: 'acc-2' }, '2');
    const none = await decision({}, '3');
    const r1 = await listDecisions(db, { owner: 'acc-1' }, noNames);
    expect(r1.ok && r1.data.items.map((d) => d.id)).toEqual([mine.id]);
    const r2 = await listDecisions(db, { owner: NO_OWNER }, noNames);
    expect(r2.ok && r2.data.items.map((d) => d.id)).toEqual([none.id]);
  });

  it('filters by health band and sorts by lowest health first, unscored last', async () => {
    const healthy = await decision({}, '1');
    const watch = await decision({}, '2');
    const low = await decision({}, '3');
    const unscored = await decision({}, '4');
    await repo.setHealthScore(healthy.id, 92);
    await repo.setHealthScore(watch.id, 70);
    await repo.setHealthScore(low.id, 35);
    const band = async (health: string) => {
      const r = await listDecisions(db, { health }, noNames);
      return r.ok ? r.data.items.map((d) => d.id) : null;
    };
    expect(await band('healthy')).toEqual([healthy.id]);
    expect(await band('watch')).toEqual([watch.id]);
    expect(await band('pressure')).toEqual([low.id]);
    expect(await band('unscored')).toEqual([unscored.id]);

    const sorted = await listDecisions(db, { sort: 'health' }, noNames);
    expect(sorted.ok && sorted.data.items.map((d) => [d.id, d.healthScore])).toEqual([
      [low.id, 35],
      [watch.id, 70],
      [healthy.id, 92],
      [unscored.id, null],
    ]);
    expect([92, 70, 35, null].map(healthBand)).toEqual(['healthy', 'watch', 'pressure', 'unscored']);
  });

  it('pages every sort with keyset cursors, without gaps or repeats', async () => {
    const made: DecisionRow[] = [];
    for (let i = 0; i < 7; i++) made.push(await decision({}, String(i), at(i % 3))); // ties on updated_at
    for (const [i, d] of made.entries()) if (i % 2) await repo.setHealthScore(d.id, 50 + i);
    for (const sort of ['activity', 'newest', 'oldest', 'health']) {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const r = await listDecisions(db, { sort, limit: 3, cursor }, noNames);
        if (!r.ok) throw new Error(r.error.message);
        seen.push(...r.data.items.map((d) => d.ref));
        cursor = r.data.nextCursor;
        if (!cursor) break;
      }
      expect(new Set(seen).size, sort).toBe(7);
      expect(seen, sort).toHaveLength(7);
    }
    const newest = await listDecisions(db, { sort: 'newest', limit: 2 }, noNames);
    expect(newest.ok && newest.data.items.map((d) => d.ref)).toEqual([made[6]!.ref, made[5]!.ref]);
  });

  it('refuses a cursor from another sort', async () => {
    for (let i = 0; i < 3; i++) await decision({}, String(i));
    const first = await listDecisions(db, { sort: 'newest', limit: 1 }, noNames);
    const cursor = first.ok ? first.data.nextCursor : null;
    expect(cursor).not.toBeNull();
    const r = await listDecisions(db, { sort: 'oldest', cursor }, noNames);
    expect(!r.ok && r.error.code).toBe('INVALID_CURSOR');
  });

  it('combines project scope with other filters and still pages through sparse matches', async () => {
    const scope = (projects: string[]) => ({ projects, spaces: [], components: [], labels: [], global: false });
    const wanted: string[] = [];
    for (let i = 0; i < 12; i++) {
      const d = await decision({ scope: scope(i % 4 === 0 ? ['PAY'] : ['WEB']), status: 'ACCEPTED' }, String(i));
      if (i % 4 === 0) wanted.push(d.id);
    }
    const r = await listDecisions(db, { project: 'PAY', status: ['ACCEPTED'], sort: 'oldest' }, noNames);
    expect(r.ok && r.data.items.map((d) => d.id)).toEqual(wanted);
  });

  it('hides decisions whose sources the caller cannot view, and the sources they cannot view', async () => {
    const visible = await decision({ title: 'Visible' }, '10');
    await sources.upsert(visible.id, page('11', 'y'));
    const restricted = await decision({ title: 'Restricted' }, '20');
    const { visibility } = seeOnly(['10']);
    const r = await listDecisions(db, {}, noNames, undefined, visibility);
    expect(r.ok && r.data.hidden).toBe(1);
    expect(r.ok && r.data.items.map((d) => [d.title, d.sources.map((s) => s.url)])).toEqual([
      ['Visible', ['https://site.example/wiki/pages/10']],
    ]);
    // a text query never counts hidden matches: that would confirm what restricted decisions contain
    const probe = await listDecisions(db, { query: restricted.ref }, noNames, undefined, visibility);
    expect(probe.ok && probe.data).toMatchObject({ hidden: 0, items: [] });
  });

  it('counts open conflicts per decision', async () => {
    const d = await decision({}, '1');
    await conflict(d, 'PAY-1');
    const handled = await conflict(d, 'PAY-2');
    await conflicts.transition(
      handled.id,
      'OPEN',
      { state: 'DISMISSED', resolvedBy: 'acc', resolutionNote: null },
      'DISMISSED',
    );
    await conflict(d, 'PAY-3', NOW, { verdict: 'RELATED' });
    const r = await listDecisions(db, {}, noNames);
    expect(r.ok && r.data.items[0]).toMatchObject({ openConflicts: 1, healthScore: null });
  });

  it('applies owner and health filters to text search and id lookups', async () => {
    const d = await decision(
      { title: 'Queue', statement: 'Use the shared queue for retries', ownerAccountId: 'acc-1' },
      '1',
    );
    await indexDecision(db, d.id);
    const hit = await listDecisions(db, { query: 'queue retries', owner: 'acc-1' }, noNames);
    expect(hit.ok && hit.data.items.map((x) => x.id)).toEqual([d.id]);
    const miss = await listDecisions(db, { query: 'queue retries', owner: NO_OWNER }, noNames);
    expect(miss.ok && miss.data.items).toEqual([]);
    const byRef = await listDecisions(db, { query: d.ref, health: 'pressure' }, noNames);
    expect(byRef.ok && byRef.data.items).toEqual([]);
  });

  it('searches 1,000 decisions inside the 1.5 s budget', async () => {
    const topics = ['gateway', 'billing', 'queue', 'cache', 'auth'];
    for (let i = 0; i < 1000; i++) {
      const t = topics[i % topics.length]!;
      const d = await repo.create(
        newDecision({ title: `${t} decision ${i}`, statement: `We will keep the ${t} simple, rule ${i}` }),
        null,
      );
      await indexDecision(db, d.id);
    }
    const started = performance.now();
    const r = await listDecisions(db, { query: 'billing simple', limit: 50 }, noNames);
    const ms = performance.now() - started;
    expect(r.ok && r.data.items).toHaveLength(50);
    expect(r.ok && r.data.topOnly).toBe(true); // 200 decisions match: the UI must say these are the best 50
    expect(ms).toBeLessThan(1500);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('registerFacets', () => {
  it('is empty on an empty register', async () => {
    expect(await registerFacets(db, noNames, seeOnly([]).visibility)).toEqual({
      ok: true,
      data: { projects: [], spaces: [], owners: [] },
    });
  });

  it('lists distinct projects, spaces and owners of visible decisions only, named owners first', async () => {
    const scope = { projects: ['WEB', 'PAY'], spaces: ['ENG'], components: [], labels: [], global: false };
    await decision({ scope, ownerAccountId: 'acc-b' }, '1');
    await decision({ scope: { ...scope, projects: ['PAY'] }, ownerAccountId: 'acc-a' }, '2');
    await decision({ ownerAccountId: 'acc-hidden' }, '3');
    await decision({ scope: { ...scope, projects: ['SECRET'], spaces: ['VAULT'] }, ownerAccountId: 'acc-x' }, '4');
    await decision({ scope: { ...scope, projects: ['NOSOURCE'] }, ownerAccountId: 'acc-y' });
    const r = await registerFacets(
      db,
      async (ids) => new Map(ids.filter((i) => i !== 'acc-hidden').map((i) => [i, i.toUpperCase()])),
      seeOnly(['1', '2', '3']).visibility,
    );
    expect(r).toEqual({
      ok: true,
      data: {
        projects: ['PAY', 'WEB'],
        spaces: ['ENG'],
        owners: [
          { accountId: 'acc-a', name: 'ACC-A' },
          { accountId: 'acc-b', name: 'ACC-B' },
          { accountId: 'acc-hidden', name: null },
        ],
      },
    });
  });

  it('maps storage failures to FACETS_FAILED', async () => {
    const broken = { query: () => Promise.reject(new Error('down')), exec: () => Promise.reject(new Error('down')) };
    const r = await registerFacets(broken, noNames, seeOnly([]).visibility);
    expect(!r.ok && r.error.code).toBe('FACETS_FAILED');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('decisionDetail', () => {
  const env = (visible: string[], over: Partial<DetailEnv> = {}): DetailEnv => ({
    ...seeOnly(visible),
    userNames: names,
    ...over,
  });

  it('rejects input that is not a decision id', async () => {
    for (const bad of [{}, { ref: 'DECISION-1' }, { ref: 12 }, null]) {
      const r = await decisionDetail(db, bad, env([]));
      expect(!r.ok && r.error.code).toBe('INVALID_INPUT');
    }
  });

  it('answers NOT_FOUND the same way for a missing and a hidden decision', async () => {
    const d = await decision({}, '10');
    const missing = await decisionDetail(db, { ref: 'DEC-999' }, env(['10']));
    const hidden = await decisionDetail(db, { ref: d.ref }, env([]));
    expect(!missing.ok && missing.error.code).toBe('NOT_FOUND');
    expect(!hidden.ok && hidden.error.code).toBe('NOT_FOUND');
    expect(!hidden.ok && hidden.error.message).not.toContain(d.title);
  });

  it('returns a bare decision with null fields and empty sections', async () => {
    const d = await decision({ title: 'Bare', statement: 'Use one queue' }, '10');
    const r = await decisionDetail(db, { ref: d.ref.toLowerCase() }, env(['10']));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toMatchObject({
      ref: d.ref,
      title: 'Bare',
      rationale: null,
      owner: null,
      decidedAt: null,
      healthScore: null,
      supersededBy: null,
      alternatives: [],
      predicates: [],
      conflicts: [],
      hiddenSources: 0,
      hiddenConflicts: 0,
      notes: [],
    });
    expect(r.data.timeline.map((t) => [t.type, t.to])).toEqual([['CAPTURED', 'ACCEPTED']]);
    expect(r.data).not.toHaveProperty('health');
    expect(r.data).not.toHaveProperty('contradictions');
  });

  it('returns every section, permission-filtered', async () => {
    const d = await decision(
      {
        title: 'No SOAP',
        statement: 'No new endpoints on the SOAP gateway',
        rationale: 'It is being retired',
        alternatives: [{ option: 'Extend SOAP', reasonRejected: 'Retiring', quote: null }],
        ownerAccountId: 'acc-owner',
      },
      '10',
    );
    await sources.upsert(d.id, page('20', 'hidden-page'));
    await sources.upsert(d.id, comment('PAY-1', '5001'));
    await new PredicatesRepo(db).replaceForDecision(d.id, [
      {
        polarity: 'MUST_NOT',
        subject: 'SOAP gateway',
        subjectTerms: ['soap'],
        actionTerms: ['add'],
        conditionText: null,
        quote: 'No new endpoints',
      },
    ]);
    const seen = await conflict(d, 'PAY-1');
    await conflicts.transition(
      seen.id,
      'OPEN',
      { state: 'ACKNOWLEDGED', resolvedBy: 'acc-ack', resolutionNote: 'Legacy client needs it' },
      'EXCEPTION_GRANTED',
    );
    const secret = await conflict(d, 'SEC-9');
    await conflicts.transition(
      secret.id,
      'OPEN',
      { state: 'ACKNOWLEDGED', resolvedBy: 'acc-ack', resolutionNote: 'secret reason' },
      'EXCEPTION_GRANTED',
    );
    await new LinksRepo(db).add(
      { decisionId: d.id, targetType: 'CONFLUENCE_PAGE', targetRef: '20', relation: 'MENTIONS' },
      null,
    );
    const successor = await decision({ title: 'Successor' }, '30');
    await repo.updateVersioned(
      d.id,
      d.version,
      { supersededBy: successor.id, status: 'SUPERSEDED' },
      {
        type: 'SUPERSEDED',
        actorAccountId: 'acc-owner',
      },
    );

    const r = await decisionDetail(db, { ref: d.ref }, env(['10', 'PAY-1', '5001']));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const x = r.data;
    expect(x.owner).toEqual({ accountId: 'acc-owner', name: 'Name of acc-owner' });
    expect(x.status).toBe('SUPERSEDED');
    expect(x.supersededBy).toEqual({ ref: successor.ref, title: null }); // successor page 30 is not visible
    expect(x.sources.map((s) => s.type)).toEqual(['CONFLUENCE_DECISION_ITEM', 'JIRA_COMMENT']);
    expect(x.hiddenSources).toBe(1);
    expect(x.predicates).toEqual([
      { polarity: 'MUST_NOT', subject: 'SOAP gateway', conditionText: null, quote: 'No new endpoints' },
    ]);
    expect(x.conflicts.map((c) => [c.issueKey, c.state, c.issueLink, c.resolvedBy?.name])).toEqual([
      ['PAY-1', 'ACKNOWLEDGED', '/browse/PAY-1', 'Name of acc-ack'],
    ]);
    expect(x.hiddenConflicts).toBe(1);
    // hidden work items never leak their key or justification through the timeline
    const exceptions = x.timeline.filter((t) => t.type === 'EXCEPTION_GRANTED');
    expect(exceptions.map((t) => [t.issueKey, t.note])).toEqual([
      ['PAY-1', 'Legacy client needs it'],
      [null, null],
    ]);
    expect(JSON.stringify(x)).not.toContain('SEC-9');
    expect(JSON.stringify(x)).not.toContain('secret reason');
    const linked = x.timeline.find((t) => t.type === 'LINKED');
    expect(linked?.pageId).toBeNull();
    expect(x.timeline.find((t) => t.type === 'EDITED' || t.type === 'SUPERSEDED')).toBeTruthy();
    expect(x.timelineTotal).toBe(x.timeline.length);

    const withSuccessor = await decisionDetail(db, { ref: d.ref }, env(['10', '30']));
    expect(withSuccessor.ok && withSuccessor.data.supersededBy).toEqual({ ref: successor.ref, title: 'Successor' });
  });

  it('adds the live health breakdown and contradictions, permission-filtering the other decision', async () => {
    const d = await decision({}, '10'); // no rationale, no owner
    await conflict(d, 'PAY-1');
    const visibleOther = await decision({ title: 'Other visible', status: 'PROPOSED' }, '11');
    const hiddenOther = await decision({ title: 'Other hidden' }, '12');
    const view = (decisionId: string, ref: string): ContradictionView => ({
      decisionId,
      ref,
      title: 'from the radar',
      verdict: 'CONFLICT',
      verified: true,
      confidence: 0.9,
      quotes: { thisDecision: 'a', otherDecision: 'b' },
      explanation: 'Opposite rule',
      at: NOW.toISOString(),
    });
    const contradictions = vi.fn(async () => [
      view(visibleOther.id, visibleOther.ref),
      view(hiddenOther.id, hiddenOther.ref),
      view('gone', 'DEC-999'),
    ]);
    const r = await decisionDetail(db, { ref: d.ref }, env(['10', '11'], { health: healthOf, contradictions }));
    // health and contradictions pass through in their modules' own shapes
    expect(r.ok && r.data.health).toEqual(await healthOf(db, d.id));
    expect(r.ok && r.data.health).toMatchObject({
      score: 54,
      underPressure: true,
      penalties: { noRationale: 25, noOwner: 15, openConflicts: 6, exceptions: 0, staleButActive: 0 },
    });
    expect(r.ok && r.data.contradictions).toEqual([{ ...view(visibleOther.id, visibleOther.ref), status: 'PROPOSED' }]);
    expect(r.ok && r.data.unavailable).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(hiddenOther.ref);
    expect(contradictions).toHaveBeenCalledWith(db, d.id);
  });

  it('keeps the UI copies of shared constants and module shapes in step with their modules', async () => {
    expect(UNDER_PRESSURE_BELOW).toBe(HEALTH.pressureScore);
    const d = await decision({}, '10');
    const health: HealthView | null = await healthOf(db, d.id); // compile-time: healthOf stays assignable
    expect(health?.score).toBe(60);
    const graph: ImpactGraph = { nodes: [], edges: [], truncated: false, notes: [] };
    const view: ImpactGraphView = graph; // compile-time check: the server type must stay assignable
    expect(view).toBe(graph);
  });

  it('leaves out an optional block whose provider fails or has nothing', async () => {
    const d = await decision({}, '10');
    const r = await decisionDetail(
      db,
      { ref: d.ref },
      env(['10'], { health: async () => null, contradictions: () => Promise.reject(new Error('boom')) }),
    );
    expect(r.ok).toBe(true);
    expect(r.ok && 'health' in r.data).toBe(false);
    expect(r.ok && 'contradictions' in r.data).toBe(false);
    // a failure is reported as a partial state; "nothing to show" is not
    expect(r.ok && r.data.unavailable).toEqual(['contradictions']);
  });

  it('notes sources whose access could not be confirmed, and maps storage failures to DETAIL_FAILED', async () => {
    const d = await decision({}, '10');
    await sources.upsert(d.id, page('11', 'y'));
    const visibility = createVisibility(async (t) => (t.kind === 'page' && t.pageId === '10' ? true : null));
    const r = await decisionDetail(db, { ref: d.ref }, { visibility, userNames: noNames });
    expect(r.ok && r.data.notes).toHaveLength(1);
    expect(r.ok && r.data.hiddenSources).toBe(1);

    const broken = { query: () => Promise.reject(new Error('down')), exec: () => Promise.reject(new Error('down')) };
    const failed = await decisionDetail(broken, { ref: d.ref }, env(['10']));
    expect(!failed.ok && failed.error.code).toBe('DETAIL_FAILED');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('getDashboard', () => {
  const spend = async () => ({ spentMicros: 30_000, capMicros: 1_500_000, exhausted: false });

  it('returns zeroes, not placeholders, on an empty site', async () => {
    const r = await getDashboard(db, { ...seeOnly([]), spend, now: () => NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.decisions).toMatchObject({ total: 0, missingRationale: 0, missingOwner: 0, underPressure: 0 });
    expect(r.data.conflicts).toMatchObject({ open: 0, opened7d: 0, opened30d: 0, dismissalRate: null, handled: 0 });
    expect(r.data.capture.last30d).toBe(0);
    expect(r.data.capture.bySource).toEqual([]);
    expect(r.data.capture.byDay).toHaveLength(30);
    expect(r.data.capture.byDay.at(-1)).toEqual({ day: '2026-11-30', count: 0 });
    expect(r.data.ai).toEqual({ spentUsd: 0.03, capUsd: 1.5, exhausted: false, calls30d: 0, tokens30d: 0 });
    expect(r.data.underPressure).toEqual([]);
    expect(r.data.needsAttention).toEqual([]);
  });

  it('computes every number from the database and lists only visible decisions', async () => {
    const low = await decision({ title: 'Low health', rationale: 'why', ownerAccountId: 'a' }, '1', daysAgo(2));
    await repo.setHealthScore(low.id, 40);
    const excepted = await decision(
      { title: 'Many exceptions', rationale: 'why', ownerAccountId: 'a' },
      '2',
      daysAgo(40),
    );
    const hidden = await decision({ title: 'Hidden low', rationale: 'why', ownerAccountId: 'a' }, '3', daysAgo(3));
    await repo.setHealthScore(hidden.id, 10);
    const bare = await decision({ title: 'Bare', status: 'PROPOSED' }, undefined, daysAgo(1));
    await sources.upsert(bare.id, comment('PAY-1', '77'));
    await decision({ title: 'Old rejected', status: 'REJECTED' }, '5', daysAgo(60));

    const events = new EventsRepo(db);
    for (const when of [daysAgo(10), daysAgo(20), daysAgo(200)])
      await events.append(
        { decisionId: excepted.id, type: 'EXCEPTION_GRANTED', actorAccountId: 'a', payload: {} },
        when,
      );

    await conflict(low, 'PAY-1', daysAgo(1));
    await conflict(low, 'PAY-2', daysAgo(10));
    const dismissed = await conflict(low, 'PAY-3', daysAgo(40));
    await conflicts.transition(
      dismissed.id,
      'OPEN',
      { state: 'DISMISSED', resolvedBy: 'a', resolutionNote: null },
      'DISMISSED',
    );
    const acked = await conflict(excepted, 'PAY-4', daysAgo(5));
    await conflicts.transition(
      acked.id,
      'OPEN',
      { state: 'ACKNOWLEDGED', resolvedBy: 'a', resolutionNote: 'ok ok ok ok' },
      'EXCEPTION_GRANTED',
    );
    await conflict(low, 'PAY-5', daysAgo(2), { verdict: 'RELATED' });

    const day = (d: Date) => d.toISOString().slice(0, 10);
    await db.exec(
      'INSERT INTO llm_usage (day, purpose, model, input_tokens, output_tokens, calls) VALUES (?, ?, ?, ?, ?, ?)',
      [day(daysAgo(3)), 'enrich', 'model-a', 1000, 200, 4],
    );
    await db.exec(
      'INSERT INTO llm_usage (day, purpose, model, input_tokens, output_tokens, calls) VALUES (?, ?, ?, ?, ?, ?)',
      [day(daysAgo(45)), 'enrich', 'model-a', 9999, 9999, 99],
    );

    await conflict(hidden, 'SEC-1', daysAgo(1)); // on a decision the caller cannot view: never counted
    const r = await getDashboard(db, { ...seeOnly(['1', '2', '77', 'PAY-1']), spend, now: () => NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const x = r.data;
    expect(x.decisions.total).toBe(3);
    expect(x.decisions.byStatus).toMatchObject({ ACCEPTED: 2, PROPOSED: 1, REJECTED: 0, SUPERSEDED: 0 });
    expect(x.decisions.missingRationale).toBe(1);
    expect(x.decisions.missingOwner).toBe(1);
    expect(x.decisions.underPressure).toBe(2);
    expect(x.underPressure.map((d) => [d.title, d.reasons])).toEqual([
      ['Low health', ['LOW_HEALTH']],
      ['Many exceptions', ['EXCEPTIONS']],
    ]);
    expect(x.underPressure[1]?.exceptions90d).toBe(3); // two seeded + the acknowledged conflict
    expect(x.needsAttention.map((d) => [d.title, d.reasons])).toEqual([['Bare', ['NO_RATIONALE', 'NO_OWNER']]]);
    expect(x.hidden).toBe(2);
    expect(JSON.stringify(x)).not.toContain('Hidden low');
    expect(x.conflicts).toEqual({
      open: 2,
      opened7d: 2,
      opened30d: 3,
      byState: { OPEN: 2, ACKNOWLEDGED: 1, SUPERSEDING: 0, DISMISSED: 1, RESOLVED: 0 },
      dismissalRate: 0.5,
      handled: 2,
    });
    expect(x.capture.last30d).toBe(2);
    expect(x.capture.bySource).toEqual([
      { type: 'CONFLUENCE_DECISION_ITEM', count: 1 },
      { type: 'JIRA_COMMENT', count: 1 },
    ]);
    expect(x.capture.byDay.reduce((a, d) => a + d.count, 0)).toBe(2);
    expect(x.capture.byDay.find((d) => d.day === day(daysAgo(1)))?.count).toBe(1);
    expect(x.ai).toMatchObject({ calls30d: 4, tokens30d: 1200 });
  });

  it('shows the dashboard without AI numbers when the spend status cannot be read', async () => {
    const r = await getDashboard(db, { ...seeOnly([]), spend: () => Promise.reject(new Error('kvs')), now: () => NOW });
    expect(r.ok && r.data.ai).toBeNull();
  });

  it('maps storage failures to DASHBOARD_FAILED', async () => {
    const broken = { query: () => Promise.reject(new Error('down')), exec: () => Promise.reject(new Error('down')) };
    const r = await getDashboard(broken, { ...seeOnly([]), spend });
    expect(!r.ok && r.error).toEqual({ code: 'DASHBOARD_FAILED', message: 'Could not load the dashboard.' });
  });
});
