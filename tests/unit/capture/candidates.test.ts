import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AdfNode } from '../../../src/capture/adf/decisions';
import {
  commentCandidates,
  DACI_CONFIDENCE,
  descriptionCandidates,
  hashStatement,
  pageCandidates,
  parseDecisionComment,
  type SourceMeta,
} from '../../../src/capture/candidates';
import { DecisionCandidate } from '../../../src/contracts';

const fixture = (name: string) =>
  (JSON.parse(readFileSync(join(__dirname, '../../fixtures/adf', `${name}.json`), 'utf8')) as { doc: AdfNode }).doc;

const meta: SourceMeta = {
  productRef: '1001',
  url: 'https://example.test/wiki/spaces/X/pages/1001',
  authorAccountId: 'account-1',
  capturedAt: '2026-11-29T00:00:00.000Z',
  spaceKey: 'X',
  projectKey: null,
};
const comment = (...paragraphs: string[]): AdfNode => ({
  type: 'doc',
  content: paragraphs.map((p) => ({ type: 'paragraph', content: p ? [{ type: 'text', text: p }] : [] })),
});

describe('pageCandidates', () => {
  it('builds contract-valid decision item candidates', () => {
    const out = pageCandidates(fixture('decision-items-basic'), meta);
    expect(out).toHaveLength(2);
    for (const c of out) expect(DecisionCandidate.parse(c)).toEqual(c);
    expect(out[0]).toMatchObject({
      statement: 'We will not add new endpoints to the legacy SOAP gateway.',
      confidence: 1,
      headingPath: ['Payments', 'Decisions'],
      spaceKey: 'X',
      source: {
        sourceType: 'CONFLUENCE_DECISION_ITEM',
        localId: 'a1',
        productRef: '1001',
        authorAccountId: 'account-1',
      },
    });
    expect(out[0]?.source.excerpt).toBe(out[0]?.statement);
  });

  it('adds one DACI candidate with confidence 0.8 and no localId', () => {
    const out = pageCandidates(fixture('daci-text-status'), meta);
    expect(out).toHaveLength(1);
    expect(DecisionCandidate.safeParse(out[0]).success).toBe(true);
    expect(out[0]).toMatchObject({
      confidence: DACI_CONFIDENCE,
      source: { sourceType: 'CONFLUENCE_DACI', localId: null },
      statement: 'Every data export must be written to the audit log with the requesting user and record count.',
    });
  });

  it('ignores a DACI page without an outcome', () => {
    expect(pageCandidates(fixture('daci-no-outcome'), meta)).toEqual([]);
  });

  it('caps statement and excerpt at the contract limit', () => {
    const long = 'a'.repeat(5000);
    const doc: AdfNode = {
      type: 'doc',
      content: [
        {
          type: 'decisionList',
          content: [
            {
              type: 'decisionItem',
              attrs: { localId: 'l', state: 'DECIDED' },
              content: [{ type: 'text', text: long }],
            },
          ],
        },
      ],
    };
    const [c] = pageCandidates(doc, meta);
    expect(DecisionCandidate.safeParse(c).success).toBe(true);
  });
});

describe('descriptionCandidates', () => {
  it('tags decision items in a Jira description', () => {
    const out = descriptionCandidates(fixture('nested-panel'), {
      ...meta,
      productRef: 'issue-key',
      spaceKey: null,
      projectKey: 'P',
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ projectKey: 'P', source: { sourceType: 'JIRA_DESCRIPTION', localId: 'p1' } });
  });
});

describe('parseDecisionComment', () => {
  it.each([
    ['DECISION: we will cache tenant config for 5 min', 'we will cache tenant config for 5 min'],
    ['  decision:   we drop IE11 support from release 24.1 onward.', 'we drop IE11 support from release 24.1 onward.'],
    ['Decision :\n\nUse   webhooks.\nBecause polling is slow.', 'Use webhooks.'],
  ])('captures %j', (input, statement) => {
    expect(parseDecisionComment(input)?.statement).toBe(statement);
  });

  it.each([
    'We need a decision on caching before Friday.',
    'The decision: still open, see below',
    'Decisions: none yet',
    'DECISION:',
    'Re: DECISION: use Kafka',
    '',
  ])('ignores %j', (input) => {
    // "The decision:" and "Re: DECISION:" do not start with the prefix; an empty DECISION: has no statement
    expect(parseDecisionComment(input)).toBeNull();
  });
});

describe('commentCandidates', () => {
  const cMeta = { ...meta, productRef: '20001', spaceKey: null, projectKey: 'WEB' };

  it('captures the DECISION: convention with the full comment as excerpt', () => {
    const out = commentCandidates(
      comment('DECISION: we will cache tenant config for 5 min', '', 'Reason: config reads dominate.'),
      cMeta,
    );
    expect(out).toHaveLength(1);
    expect(DecisionCandidate.safeParse(out[0]).success).toBe(true);
    expect(out[0]).toMatchObject({
      statement: 'we will cache tenant config for 5 min',
      confidence: 1,
      source: { sourceType: 'JIRA_COMMENT', localId: null, productRef: '20001' },
    });
    expect(out[0]?.source.excerpt).toBe(
      'DECISION: we will cache tenant config for 5 min Reason: config reads dominate.',
    );
    expect(out[0]?.source.excerpt).toContain(out[0]?.statement ?? '-');
    expect(out[0]?.context).toContain('Reason: config reads dominate.');
  });

  it('ignores casual mentions of a decision', () => {
    expect(commentCandidates(comment('I think the decision was wrong, can we revisit?'), cMeta)).toEqual([]);
  });

  it('captures decision items in comments too', () => {
    const out = commentCandidates(fixture('mentions'), cMeta);
    expect(out[0]).toMatchObject({ source: { sourceType: 'JIRA_COMMENT', localId: 'm1' } });
  });
});

describe('hashStatement', () => {
  it('ignores case, punctuation and whitespace', () => {
    expect(hashStatement('Use  REST, not SOAP.')).toBe(hashStatement('use rest not soap'));
    expect(hashStatement('Use REST')).not.toBe(hashStatement('Use SOAP'));
    expect(hashStatement('x')).toMatch(/^[0-9a-f]{64}$/);
  });
});
