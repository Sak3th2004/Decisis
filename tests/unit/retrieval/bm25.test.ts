import { describe, expect, it } from 'vitest';
import { FIELD_WEIGHTS, idf, score, type FieldLengths, type Posting } from '../../../src/retrieval/bm25';
import { appliesTo, scopeMatches } from '../../../src/retrieval/scope';

const lens = (l: Partial<FieldLengths> = {}): FieldLengths => ({
  title: 5,
  statement: 10,
  predicate: 4,
  rationale: 0,
  keywords: 0,
  ...l,
});
const corpus = { n: 10, avgLen: lens() };

describe('bm25 score', () => {
  it('prefers rare terms, more matches and heavier fields', () => {
    const postings: Posting[] = [
      { term: 'soap', decisionId: 'a', field: 'statement', tf: 1 },
      { term: 'gateway', decisionId: 'a', field: 'statement', tf: 1 },
      { term: 'gateway', decisionId: 'b', field: 'statement', tf: 1 },
      { term: 'gateway', decisionId: 'c', field: 'rationale', tf: 1 },
    ];
    const docLens = new Map([
      ['a', lens()],
      ['b', lens()],
      ['c', lens({ rationale: 10 })],
    ]);
    const ranked = score(postings, docLens, corpus);
    expect(ranked.map((s) => s.decisionId)).toEqual(['a', 'b', 'c']);
    expect(ranked[0]?.terms).toEqual(['soap', 'gateway']);
    expect(idf(10, 1)).toBeGreaterThan(idf(10, 3));
    expect(idf(10, 10)).toBeGreaterThan(0);
  });

  it('normalises by field length and applies field weights', () => {
    const p = (decisionId: string, field: Posting['field']): Posting => ({ term: 't', decisionId, field, tf: 1 });
    const short = score(
      [p('s', 'statement'), p('l', 'statement')],
      new Map([
        ['s', lens({ statement: 5 })],
        ['l', lens({ statement: 40 })],
      ]),
      corpus,
    );
    expect(short.map((x) => x.decisionId)).toEqual(['s', 'l']);

    const [t, r] = score(
      [p('t', 'title'), p('r', 'rationale')],
      new Map([
        ['t', lens({ title: 5 })],
        ['r', lens({ rationale: 5 })],
      ]),
      { n: 10, avgLen: lens({ rationale: 5 }) },
    );
    expect(t!.score / r!.score).toBeCloseTo(FIELD_WEIGHTS.title / FIELD_WEIGHTS.rationale);
  });

  it('breaks ties by decision id and survives missing stats', () => {
    const p = (decisionId: string): Posting => ({ term: 't', decisionId, field: 'title', tf: 2 });
    const ranked = score([p('b'), p('a'), p('c')], new Map(), { n: 0, avgLen: lens({ title: 0 }) });
    expect(ranked.map((x) => x.decisionId)).toEqual(['a', 'b', 'c']);
    expect(ranked.every((x) => Number.isFinite(x.score) && x.score > 0)).toBe(true);
  });
});

describe('scopeMatches', () => {
  const s = (over = {}) => ({ projects: [], spaces: [], components: [], labels: [], global: false, ...over });
  it.each([
    [s({ projects: ['PAY'] }), { project: 'PAY' }, true],
    [s({ projects: ['PAY'] }), { project: 'pay' }, true],
    [s({ projects: ['PAY'] }), { project: 'OPS' }, false],
    [s({ spaces: ['ENG'] }), { project: 'PAY', space: 'ENG' }, true],
    [s({ labels: ['security'] }), { project: 'PAY', labels: ['Security'] }, true],
    [s({ global: true, projects: ['OPS'] }), { project: 'PAY' }, true],
    [s(), { project: 'PAY' }, true], // unscoped applies everywhere
    [s({ components: ['billing'] }), { project: 'PAY' }, false],
    [s({ projects: ['OPS'] }), {}, true], // no filter
  ])('%j vs %j -> %s', (scope, filter, expected) => {
    expect(scopeMatches(scope, filter)).toBe(expected);
  });
});

describe('appliesTo (retrieval applicability)', () => {
  const sc = (x: object) => ({ projects: [], spaces: [], components: [], labels: [], global: false, ...x });
  it.each([
    [sc({ spaces: ['ARCH'] }), { project: 'PAY' }, true], // a Confluence space decision guards Jira work
    [sc({ projects: ['PAY'] }), { project: 'PAY' }, true],
    [sc({ projects: ['PAY'] }), { project: 'WEB' }, false],
    [sc({ spaces: ['ARCH'] }), { space: 'SEC' }, false],
    [sc({ global: true, projects: ['PAY'] }), { project: 'WEB' }, true],
    [sc({ labels: ['billing'] }), { project: 'PAY', labels: ['frontend'] }, false],
    [sc({ labels: ['billing'] }), { project: 'PAY', labels: ['Billing'] }, true],
    [sc({ labels: ['billing'] }), { project: 'PAY' }, true], // unlabeled work is not excluded
    [sc({}), {}, true],
  ])('%j vs %j -> %s', (scope, filter, expected) => {
    expect(appliesTo(scope, filter)).toBe(expected);
  });
});
