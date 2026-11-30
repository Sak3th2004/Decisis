import { describe, expect, it } from 'vitest';
import type { Scope } from '../../../src/contracts';
import { applicability, matchedWords, scopeReason, sharedStems } from '../../../src/guard/applies';
import { describeApplies } from '../../../src/frontend/strings';
import { tokenize } from '../../../src/retrieval/tokenizer';

const scope = (over: Partial<Scope> = {}): Scope => ({
  projects: [],
  spaces: [],
  components: [],
  labels: [],
  global: false,
  ...over,
});

describe('scopeReason', () => {
  it.each([
    ['GLOBAL', scope({ global: true, projects: ['PAY'] }), { project: 'PAY' }],
    ['PROJECT', scope({ projects: ['pay', 'WEB'] }), { project: 'PAY' }],
    ['LABEL', scope({ projects: ['OPS'], labels: ['Billing'] }), { project: 'PAY', labels: ['billing'] }],
    ['SPACE_WIDE', scope({ spaces: ['ARCH'] }), { project: 'PAY' }],
    ['UNSCOPED', scope(), { project: 'PAY' }],
  ] as const)('%s', (reason, s, f) => {
    expect(scopeReason(s, f).reason).toBe(reason);
  });

  it('names the project as the decision writes it, and the spaces of a space-wide decision', () => {
    expect(scopeReason(scope({ projects: ['Pay'] }), { project: 'PAY' }).project).toBe('Pay');
    expect(scopeReason(scope({ spaces: ['ARCH', 'SEC'] }), { project: 'PAY' }).spaces).toEqual(['ARCH', 'SEC']);
  });
});

describe('matchedWords', () => {
  it('returns the work item words as written, not search stems, in order and deduplicated', () => {
    const text = 'Migrate the Billing ledger; migrating billing data to MongoDB';
    const stems = tokenize('migrate billing mongodb');
    expect(matchedWords(text, stems)).toEqual(['migrate', 'billing', 'mongodb']);
  });

  it('caps the list at 8 and returns nothing when nothing matched', () => {
    const words = Array.from({ length: 12 }, (_, i) => `term${String.fromCharCode(97 + i)}x`);
    expect(matchedWords(words.join(' '), tokenize(words.join(' ')))).toHaveLength(8);
    expect(matchedWords('unrelated text', ['soap'])).toEqual([]);
  });
});

describe('sharedStems + describeApplies', () => {
  it('uses the decision words and its search terms, and reads as one line', () => {
    const stems = sharedStems('Add a WSDL endpoint to the payment gateway', {
      title: 'No new SOAP endpoints',
      statement: 'We will not add endpoints to the legacy SOAP gateway',
      searchTerms: ['wsdl'],
    });
    const a = applicability(
      scope({ spaces: ['ARCH'] }),
      { project: 'PAY' },
      'Add a WSDL endpoint to the payment gateway',
      stems,
    );
    expect(a.matchedTerms).toEqual(['add', 'wsdl', 'endpoint', 'gateway']);
    expect(describeApplies(a)).toBe(
      'Written in space ARCH; names no project, so it guards every project · matched on: add, wsdl, endpoint, gateway',
    );
    expect(describeApplies({ ...a, reason: 'PROJECT', project: 'PAY', matchedTerms: [] })).toBe(
      'Applies to project PAY',
    );
  });
});
