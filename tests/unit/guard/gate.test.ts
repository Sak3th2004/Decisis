import { beforeEach, describe, expect, it } from 'vitest';
import type { ConflictState, Verdict } from '../../../src/contracts';
import { ConflictsRepo } from '../../../src/db/conflicts';
import { DecisionsRepo, type DecisionRow } from '../../../src/db/decisions';
import { blockingConflicts, gateMessage } from '../../../src/guard/gate';
import { workItemHash } from '../../../src/guard/pipeline';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

const KEY = 'PAY-7';
const TEXT = 'Call the card processor directly from checkout to cut latency';

let db: FakeDb;
beforeEach(() => {
  db = createFakeDb();
});

const decision = (over: Parameters<typeof newDecision>[0] = {}) =>
  new DecisionsRepo(db).create(newDecision(over), null);

async function evaluation(
  d: DecisionRow,
  { verdict = 'CONFLICT', state = 'OPEN', text = TEXT, version = d.version, issueKey = KEY } = {} as {
    verdict?: Verdict;
    state?: ConflictState;
    text?: string;
    version?: number;
    issueKey?: string;
  },
) {
  await new ConflictsRepo(db).upsertEvaluation({
    decisionId: d.id,
    decisionVersion: version,
    issueKey,
    issueTextHash: workItemHash(text),
    verdict,
    confidence: 0.9,
    verified: true,
    decisionQuote: 'q',
    workItemQuote: 'w',
    explanation: 'e',
    state,
  });
}

describe('blockingConflicts', () => {
  it('blocks on an unanswered conflict against the current text and decision version', async () => {
    const d = await decision();
    await evaluation(d);
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([d.ref]);
  });

  it('does not block once the team has answered the conflict', async () => {
    for (const state of ['ACKNOWLEDGED', 'SUPERSEDING', 'DISMISSED', 'RESOLVED'] as const) {
      const d = await decision();
      await evaluation(d, { state });
    }
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([]);
  });

  it('ignores verdicts that are not conflicts', async () => {
    for (const verdict of ['RELATED', 'ALIGNED', 'UNRELATED'] as const) await evaluation(await decision(), { verdict });
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([]);
  });

  it('ignores evaluations of older text: the guard re-checks edited work', async () => {
    await evaluation(await decision(), { text: 'an earlier description' });
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([]);
  });

  it('ignores evaluations of an older decision version', async () => {
    const d = await decision();
    await evaluation(d, { version: d.version + 1 });
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([]);
  });

  it('does not block on decisions that no longer bind', async () => {
    for (const status of ['SUPERSEDED', 'DEPRECATED', 'REJECTED'] as const)
      await evaluation(await decision({ status }));
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([]);
  });

  it('only looks at the work item being moved', async () => {
    await evaluation(await decision(), { issueKey: 'PAY-8' });
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([]);
  });

  it('lists every blocking decision once, in numeric order', async () => {
    const ds: DecisionRow[] = [];
    for (let i = 0; i < 10; i++) ds.push(await decision());
    await evaluation(ds[9]!);
    await evaluation(ds[1]!);
    expect(await blockingConflicts(db, KEY, TEXT)).toEqual([ds[1]!.ref, ds[9]!.ref]);
    expect(ds[1]!.ref).toBe('DEC-2');
    expect(ds[9]!.ref).toBe('DEC-10');
  });
});

describe('gateMessage', () => {
  it('names the decisions by ref only and says how to proceed', () => {
    const m = gateMessage(KEY, ['DEC-4']);
    expect(m).toContain('PAY-7 conflicts with a team decision (DEC-4)');
    expect(m).toMatch(/comply, record an exception, or supersede/);
  });

  it('caps the refs it lists', () => {
    expect(gateMessage(KEY, ['DEC-1', 'DEC-2', 'DEC-3', 'DEC-4', 'DEC-5'])).toContain(
      'team decisions (DEC-1, DEC-2, DEC-3 and 2 more)',
    );
  });
});
