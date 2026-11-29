import { describe, expect, it } from 'vitest';
import {
  CaptureJob,
  DEFAULT_SETTINGS,
  DecisionsForWorkItemInput,
  GetDecisionInput,
  ResolveConflictInput,
  SearchDecisionsInput,
  decisionRef,
} from '../../src/contracts';

const uuid = '0190a5b2-7c1e-7a00-8000-000000000001';

describe('contracts', () => {
  it('settings defaults match the backlog (all spaces/projects, comments off, 300k budget, balanced)', () => {
    expect(DEFAULT_SETTINGS).toEqual({
      captureSpaces: [],
      guardProjects: [],
      postComments: false,
      budgetTokensPerDay: 300_000,
      sensitivity: 'balanced',
    });
  });

  it('decision refs round-trip and reject other shapes', () => {
    expect(GetDecisionInput.safeParse({ decisionId: decisionRef(7) }).success).toBe(true);
    expect(GetDecisionInput.safeParse({ decisionId: 'DEC-' }).success).toBe(false);
    expect(GetDecisionInput.safeParse({ decisionId: '7' }).success).toBe(false);
  });

  it('search input applies defaults and caps the limit at 25', () => {
    expect(SearchDecisionsInput.parse({ query: 'soap' })).toEqual({ query: 'soap', status: 'ACCEPTED', limit: 10 });
    expect(SearchDecisionsInput.safeParse({ query: 'x', limit: 26 }).success).toBe(false);
    expect(SearchDecisionsInput.parse({ query: 'x', limit: '5' }).limit).toBe(5); // Rovo may send numbers as strings
  });

  it('acknowledging a conflict requires a justification of 10+ characters', () => {
    expect(ResolveConflictInput.safeParse({ conflictId: uuid, action: 'ACK', note: 'too short' }).success).toBe(false);
    expect(ResolveConflictInput.safeParse({ conflictId: uuid, action: 'ACK', note: 'Customer contract' }).success).toBe(
      true,
    );
    expect(ResolveConflictInput.safeParse({ conflictId: uuid, action: 'DISMISS' }).success).toBe(true);
  });

  it('work item keys are validated', () => {
    expect(DecisionsForWorkItemInput.safeParse({ issueKey: 'abc-1' }).success).toBe(false);
    expect(DecisionsForWorkItemInput.safeParse({ issueKey: 'AB-12' }).success).toBe(true);
  });

  it('capture jobs are a closed union', () => {
    expect(CaptureJob.safeParse({ kind: 'page', pageId: '123', spaceKey: 'ARCH' }).success).toBe(true);
    expect(CaptureJob.safeParse({ kind: 'page', pageId: '../x', spaceKey: 'ARCH' }).success).toBe(false);
    expect(CaptureJob.safeParse({ kind: 'blog', id: '1' }).success).toBe(false);
  });
});
