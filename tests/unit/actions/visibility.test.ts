import { describe, expect, it } from 'vitest';
import { createVisibility, hiddenNote, targetOf, type Target } from '../../../src/actions/visibility';
import type { DecisionSource } from '../../../src/contracts';

const src = (over: Partial<DecisionSource>): DecisionSource => ({
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: '98304',
  localId: null,
  url: 'https://example.atlassian.net/wiki/spaces/ENG/pages/98304',
  excerpt: 'x',
  authorAccountId: null,
  capturedAt: '2026-11-20T10:00:00.000Z',
  ...over,
});

describe('targetOf', () => {
  it('maps each source type to what must be checked', () => {
    expect(targetOf(src({}))).toEqual({ kind: 'page', pageId: '98304' });
    expect(targetOf(src({ sourceType: 'CONFLUENCE_DACI', productRef: 'abc' }))).toBeNull();
    expect(
      targetOf(
        src({ sourceType: 'JIRA_DESCRIPTION', productRef: 'PAY-7', url: 'https://x.atlassian.net/browse/PAY-7' }),
      ),
    ).toEqual({ kind: 'issue', issueKey: 'PAY-7' });
    expect(
      targetOf(
        src({
          sourceType: 'JIRA_COMMENT',
          productRef: '10042',
          url: 'https://x.atlassian.net/browse/PAY-7?focusedCommentId=10042',
        }),
      ),
    ).toEqual({ kind: 'comment', issueKey: 'PAY-7', commentId: '10042' });
    expect(
      targetOf(src({ sourceType: 'MANUAL', productRef: 'manual', url: 'https://x.atlassian.net/jira' })),
    ).toBeNull();
    expect(targetOf(src({ sourceType: 'MANUAL', productRef: 'x', url: 'not a url' as string }))).toBeNull();
  });
});

describe('createVisibility', () => {
  it('asks once per target per invocation and treats unknown as hidden', async () => {
    const calls: Target[] = [];
    const v = createVisibility(async (t) => {
      calls.push(t);
      return t.kind === 'page' ? (t.pageId === '1' ? true : t.pageId === '2' ? false : null) : true;
    });
    const sources = [
      src({ productRef: '1' }),
      src({ productRef: '2' }),
      src({ productRef: '3' }),
      src({ productRef: '1' }),
    ];
    expect((await v.visibleSources(sources)).map((s) => s.productRef)).toEqual(['1', '1']);
    expect(calls).toHaveLength(3);
    expect(v.notes()[0]).toMatch(/could not be confirmed/);
    expect(await v.canSeeIssue('PAY-1')).toBe(true);
    expect(await v.canSeeIssue('not-a-key')).toBe(false);
    expect(await v.canSeePage('abc')).toBe(false);
  });

  it('treats a throwing probe as hidden', async () => {
    const v = createVisibility(async () => {
      throw new Error('NEEDS_AUTHENTICATION_ERR');
    });
    expect(await v.visibleSources([src({})])).toEqual([]);
    expect(v.notes()).toHaveLength(1);
  });

  it('words the hidden note for one and many', () => {
    expect(hiddenNote(1)).toMatch(/^1 decision was hidden/);
    expect(hiddenNote(3)).toMatch(/^3 decisions were hidden/);
  });
});
