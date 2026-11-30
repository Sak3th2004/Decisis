import { beforeEach, describe, expect, it } from 'vitest';
import { ConflictState, ResolutionAction } from '../../../src/contracts';
import { ConflictsRepo } from '../../../src/db/conflicts';
import { EventsRepo } from '../../../src/db/events';
import { ACTIONS, TRANSITIONS, applyResolution, canTransition } from '../../../src/guard/lifecycle';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

let db: FakeDb;
let repo: ConflictsRepo;
beforeEach(() => {
  db = createFakeDb();
  repo = new ConflictsRepo(db);
});

const DECISION = '0190a1b2-0000-7000-8000-000000000001';
const NOTE = 'Vendor appliance needs it until Q3';

async function conflictIn(state: ConflictState) {
  const { conflict } = await repo.upsertEvaluation({
    decisionId: DECISION,
    decisionVersion: 1,
    issueKey: 'OPS-12',
    issueTextHash: 'a'.repeat(64),
    verdict: 'CONFLICT',
    confidence: 0.9,
    verified: true,
    decisionQuote: 'q',
    workItemQuote: 'w',
    explanation: 'e',
    state,
  });
  return conflict;
}

const run = (conflictId: string, action: ResolutionAction, note = NOTE) =>
  applyResolution(db, { conflictId, action, note, actorAccountId: 'acc-1' });

describe('TRANSITIONS', () => {
  it('is the documented machine', () => {
    expect(TRANSITIONS).toEqual({
      OPEN: ['ACKNOWLEDGED', 'SUPERSEDING', 'DISMISSED'],
      ACKNOWLEDGED: ['RESOLVED'],
      SUPERSEDING: ['RESOLVED'],
      DISMISSED: ['RESOLVED'],
      RESOLVED: [],
    });
    expect(canTransition('OPEN', 'RESOLVED')).toBe(false);
    expect(canTransition('DISMISSED', 'RESOLVED')).toBe(true);
  });

  // every state × every action, against the real repository
  const cases = ConflictState.options.flatMap((from) => ResolutionAction.options.map((a) => [from, a] as const));
  it.each(cases)('%s + %s', async (from, action) => {
    const c = await conflictIn(from);
    const r = await run(c.id, action);
    const legal = TRANSITIONS[from].includes(ACTIONS[action].to);
    if (legal) {
      expect(r).toMatchObject({ ok: true, conflict: { state: ACTIONS[action].to, resolvedBy: 'acc-1' } });
    } else {
      expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_TRANSITION' } });
      expect((await repo.getById(c.id))!.state).toBe(from);
    }
  });
});

describe('applyResolution', () => {
  it('ACK records the exception the get-decision action reads', async () => {
    const c = await conflictIn('OPEN');
    expect((await run(c.id, 'ACK', `  ${NOTE}  `)).ok).toBe(true);
    const [e] = await new EventsRepo(db).listByDecision(DECISION, { types: ['EXCEPTION_GRANTED'] });
    expect(e).toMatchObject({
      actorAccountId: 'acc-1',
      payload: { conflictId: c.id, issueKey: 'OPS-12', note: NOTE, from: 'OPEN', to: 'ACKNOWLEDGED' },
    });
    expect((await repo.getById(c.id))!.resolutionNote).toBe(NOTE);
  });

  it('ACK needs a justification of at least 10 characters', async () => {
    const c = await conflictIn('OPEN');
    expect(await run(c.id, 'ACK', ' too short ')).toMatchObject({ ok: false, error: { code: 'NOTE_REQUIRED' } });
    expect((await repo.getById(c.id))!.state).toBe('OPEN');
    expect((await run(c.id, 'ACK', '0123456789')).ok).toBe(true);
  });

  it.each([
    ['DISMISS', 'DISMISSED'],
    ['SUPERSEDE', 'SUPERSEDED'],
  ] as const)('%s appends %s with the reason; an empty note is stored as null', async (action, type) => {
    const c = await conflictIn('OPEN');
    await run(c.id, action, 'Not about this service');
    const [e] = await new EventsRepo(db).listByDecision(DECISION, { types: [type] });
    expect(e!.payload).toMatchObject({ conflictId: c.id, note: 'Not about this service' });
    const other = await repo.upsertEvaluation({ ...c, issueTextHash: 'b'.repeat(64), state: 'OPEN' });
    expect((await run(other.conflict.id, action, '   ')).ok).toBe(true);
    expect((await repo.getById(other.conflict.id))!.resolutionNote).toBeNull();
  });

  it('RESOLVE closes an acknowledged conflict', async () => {
    const c = await conflictIn('OPEN');
    await run(c.id, 'ACK');
    expect(await run(c.id, 'RESOLVE', '')).toMatchObject({ ok: true, conflict: { state: 'RESOLVED' } });
    const types = (await new EventsRepo(db).listByDecision(DECISION)).map((e) => e.type);
    expect(types).toEqual(['CONFLICT_RAISED', 'EXCEPTION_GRANTED', 'STATUS_CHANGED']);
  });

  it('unknown conflict is NOT_FOUND', async () => {
    expect(await run('0190a1b2-0000-7000-8000-00000000ffff', 'ACK')).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
  });

  it('two people resolving at once: one wins, the other gets STATE_CONFLICT', async () => {
    const c = await conflictIn('OPEN');
    const results = await Promise.all([run(c.id, 'ACK'), run(c.id, 'DISMISS')]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ error: { code: 'STATE_CONFLICT' } });
  });
});
