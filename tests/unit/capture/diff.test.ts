import { describe, expect, it } from 'vitest';
import { hashStatement } from '../../../src/capture/candidates';
import { diffSources, type StoredSource } from '../../../src/capture/diff';
import type { DecisionCandidate, SourceType } from '../../../src/contracts';

const cand = (sourceType: SourceType, localId: string | null, statement: string): DecisionCandidate => ({
  statement,
  source: {
    sourceType,
    productRef: '1001',
    localId,
    url: 'https://example.test/p/1001',
    excerpt: statement,
    authorAccountId: null,
    capturedAt: '2026-11-29T00:00:00.000Z',
  },
  headingPath: [],
  context: '',
  confidence: 1,
  spaceKey: 'X',
  projectKey: null,
});
const stored = (
  sourceType: SourceType,
  localId: string | null,
  statement: string,
  decisionId: string,
): StoredSource => ({
  sourceType,
  localId,
  contentHash: hashStatement(statement),
  decisionId,
});

describe('diffSources', () => {
  it('classifies created, edited, unchanged and removed by (sourceType, localId)', () => {
    const before = [
      stored('CONFLUENCE_DECISION_ITEM', 'a', 'Use REST.', 'd-a'),
      stored('CONFLUENCE_DECISION_ITEM', 'b', 'Keep Postgres.', 'd-b'),
      stored('CONFLUENCE_DECISION_ITEM', 'gone', 'Old decision.', 'd-gone'),
      stored('CONFLUENCE_DACI', null, 'Audit every export.', 'd-daci'),
    ];
    const after = [
      cand('CONFLUENCE_DECISION_ITEM', 'a', 'use  rest'), // whitespace/case/punctuation only
      cand('CONFLUENCE_DECISION_ITEM', 'b', 'Keep Postgres for billing.'),
      cand('CONFLUENCE_DECISION_ITEM', 'new', 'Adopt webhooks.'),
      cand('CONFLUENCE_DACI', null, 'Audit every export with record count.'),
    ];
    const diff = diffSources(before, after);
    expect(diff.unchanged.map((m) => m.previous.decisionId)).toEqual(['d-a']);
    expect(diff.edited.map((m) => m.previous.decisionId)).toEqual(['d-b', 'd-daci']);
    expect(diff.edited[0]?.contentHash).toBe(hashStatement('Keep Postgres for billing.'));
    expect(diff.created.map((c) => c.candidate.source.localId)).toEqual(['new']);
    expect(diff.removed.map((s) => s.decisionId)).toEqual(['d-gone']);
  });

  it('same localId under a different source type is a different source', () => {
    const diff = diffSources([stored('JIRA_COMMENT', null, 'x', 'd1')], [cand('CONFLUENCE_DACI', null, 'x')]);
    expect(diff.created).toHaveLength(1);
    expect(diff.removed).toHaveLength(1);
  });

  it('first capture: everything is created; empty page: everything is removed', () => {
    expect(diffSources([], [cand('CONFLUENCE_DECISION_ITEM', 'a', 'x')]).created).toHaveLength(1);
    const gone = diffSources([stored('CONFLUENCE_DECISION_ITEM', 'a', 'x', 'd1')], []);
    expect(gone).toEqual({
      created: [],
      edited: [],
      unchanged: [],
      removed: [stored('CONFLUENCE_DECISION_ITEM', 'a', 'x', 'd1')],
    });
  });

  it('duplicate text under different localIds stays two sources', () => {
    const diff = diffSources(
      [stored('CONFLUENCE_DECISION_ITEM', 'a', 'Use REST.', 'd1')],
      [cand('CONFLUENCE_DECISION_ITEM', 'a', 'Use REST.'), cand('CONFLUENCE_DECISION_ITEM', 'b', 'Use REST.')],
    );
    expect(diff.unchanged).toHaveLength(1);
    expect(diff.created).toHaveLength(1);
  });
});
