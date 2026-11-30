import { beforeEach, describe, expect, it } from 'vitest';
import { ConflictsRepo } from '../../../src/db/conflicts';
import { DecisionsRepo, type DecisionRow } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { LinksRepo } from '../../../src/db/links';
import { healthOf, healthScore, recomputeHealth, type HealthInputs } from '../../../src/domain/health';
import { applyResolution } from '../../../src/guard/lifecycle';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

const NOW = new Date('2026-11-30T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const healthy: HealthInputs = {
  hasRationale: true,
  hasOwner: true,
  openConflicts30d: 0,
  exceptions90d: 0,
  ageDays: 10,
  linkedActivity30d: 0,
};

describe('healthScore (architecture §5.5)', () => {
  it.each<[string, Partial<HealthInputs>, number, boolean]>([
    ['healthy', {}, 100, false],
    ['no rationale', { hasRationale: false }, 75, false],
    ['no owner', { hasOwner: false }, 85, false],
    ['no rationale and no owner', { hasRationale: false, hasOwner: false }, 60, false],
    ['one open conflict', { openConflicts30d: 1 }, 94, false],
    ['five open conflicts hit the cap', { openConflicts30d: 5 }, 70, false],
    ['nine open conflicts stay capped at 30', { openConflicts30d: 9 }, 70, false],
    ['one exception', { exceptions90d: 1 }, 96, false],
    ['two exceptions: under pressure at 92', { exceptions90d: 2 }, 92, true],
    ['eight exceptions stay capped at 20', { exceptions90d: 8 }, 80, true],
    ['old and still linked', { ageDays: 181, linkedActivity30d: 1 }, 90, false],
    ['exactly 180 days is not old', { ageDays: 180, linkedActivity30d: 3 }, 100, false],
    ['old but quiet', { ageDays: 400, linkedActivity30d: 0 }, 100, false],
    ['below 60 is under pressure', { hasRationale: false, hasOwner: false, openConflicts30d: 1 }, 54, true],
    [
      'everything wrong reaches 0',
      {
        hasRationale: false,
        hasOwner: false,
        openConflicts30d: 10,
        exceptions90d: 10,
        ageDays: 365,
        linkedActivity30d: 2,
      },
      0,
      true,
    ],
  ])('%s → %i', (_name, over, score, pressure) => {
    const h = healthScore({ ...healthy, ...over });
    expect(h.score).toBe(score);
    expect(h.underPressure).toBe(pressure);
    expect(100 - Object.values(h.penalties).reduce((a, b) => a + b, 0)).toBe(score);
  });

  it('score 60 exactly is not under pressure, 56 is', () => {
    expect(healthScore({ ...healthy, hasRationale: false, hasOwner: false }).underPressure).toBe(false);
    expect(healthScore({ ...healthy, hasRationale: false, hasOwner: false, exceptions90d: 1 })).toMatchObject({
      score: 56,
      underPressure: true,
    });
  });
});

describe('healthOf / recomputeHealth', () => {
  let db: FakeDb;
  beforeEach(() => {
    db = createFakeDb();
  });

  const make = (over: Parameters<typeof newDecision>[0] = {}, at = daysAgo(200)) =>
    new DecisionsRepo(db).create(newDecision(over), null, at);

  async function conflict(d: DecisionRow, issueKey: string, at: Date, verdict: 'CONFLICT' | 'RELATED' = 'CONFLICT') {
    const { conflict: c } = await new ConflictsRepo(db).upsertEvaluation(
      {
        decisionId: d.id,
        decisionVersion: d.version,
        issueKey,
        issueTextHash: 'a'.repeat(64),
        verdict,
        confidence: 0.9,
        verified: true,
        decisionQuote: 'quote',
        workItemQuote: 'quote',
        explanation: 'explanation',
      },
      at,
    );
    return c;
  }

  it('reads the inputs from conflicts, exceptions and links, with their windows', async () => {
    const d = await make({ rationale: null, ownerAccountId: 'acc-owner' });
    await conflict(d, 'PAY-1', daysAgo(5));
    await conflict(d, 'PAY-2', daysAgo(40)); // outside 30 days
    await conflict(d, 'PAY-3', daysAgo(5), 'RELATED'); // an open RELATED evaluation is not a conflict
    const events = new EventsRepo(db);
    for (const at of [daysAgo(10), daysAgo(80), daysAgo(100)])
      await events.append({ decisionId: d.id, type: 'EXCEPTION_GRANTED', actorAccountId: 'a', payload: {} }, at);
    const links = new LinksRepo(db);
    await links.add({ decisionId: d.id, targetType: 'JIRA_ISSUE', targetRef: 'PAY-9', relation: 'SOURCE' }, null, NOW);

    const quiet = await healthOf(db, d.id, NOW);
    expect(quiet?.inputs).toEqual({
      hasRationale: false,
      hasOwner: true,
      openConflicts30d: 1,
      exceptions90d: 2,
      ageDays: 200,
      linkedActivity30d: 0, // a SOURCE link is not activity
    });
    expect(quiet).toMatchObject({ score: 100 - 25 - 6 - 8, underPressure: true });

    await links.add(
      { decisionId: d.id, targetType: 'JIRA_ISSUE', targetRef: 'PAY-1', relation: 'CONFLICTS' },
      null,
      NOW,
    );
    expect((await healthOf(db, d.id, NOW))?.penalties.staleButActive).toBe(10);
    expect(await healthOf(db, 'missing', NOW)).toBeNull();
  });

  it('uses the decision date for age when there is one', async () => {
    const d = await make({ decidedAt: daysAgo(3).toISOString() });
    expect((await healthOf(db, d.id, NOW))?.inputs.ageDays).toBe(3);
  });

  it('stores scores for every decision across batches and rewrites only the changed ones', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 105; i++) ids.push((await make({ rationale: i % 2 ? 'Because.' : null })).id);

    expect(await recomputeHealth(db, { now: NOW })).toEqual({ scanned: 105, updated: 105, complete: true });
    const repo = new DecisionsRepo(db);
    expect((await repo.getById(ids[0]!))?.healthScore).toBe(60);
    expect((await repo.getById(ids[1]!))?.healthScore).toBe(85);

    expect(await recomputeHealth(db, { now: NOW })).toEqual({ scanned: 105, updated: 0, complete: true });
  });

  it('stops at the deadline', async () => {
    await make();
    expect(await recomputeHealth(db, { now: NOW, deadlineMs: 0 })).toEqual({ scanned: 0, updated: 0, complete: false });
  });

  it('a conflict resolution refreshes the decision score', async () => {
    const d = await make({ rationale: 'Because.', ownerAccountId: 'acc-owner' });
    const c = await conflict(d, 'PAY-3', daysAgo(1));
    await recomputeHealth(db, { now: NOW });
    expect((await new DecisionsRepo(db).getById(d.id))?.healthScore).toBe(94);

    const r = await applyResolution(db, { conflictId: c.id, action: 'DISMISS', note: '', actorAccountId: 'acc' }, NOW);
    expect(r.ok).toBe(true);
    expect((await new DecisionsRepo(db).getById(d.id))?.healthScore).toBe(100);
  });
});
