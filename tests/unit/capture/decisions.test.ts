import { describe, expect, it } from 'vitest';
import { extractDecisions, type AdfNode } from '../../../src/capture/adf/decisions';

const text = (t: string): AdfNode => ({ type: 'text', text: t });
const heading = (level: number, t: string): AdfNode => ({ type: 'heading', attrs: { level }, content: [text(t)] });
const item = (localId: string, state: string, ...content: AdfNode[]): AdfNode => ({
  type: 'decisionItem',
  attrs: { localId, state },
  content,
});
const list = (...items: AdfNode[]): AdfNode => ({ type: 'decisionList', attrs: { localId: 'L' }, content: items });
const doc = (...content: AdfNode[]): AdfNode => ({ type: 'doc', content });

describe('extractDecisions', () => {
  it('returns only DECIDED items with id, text and heading path', () => {
    const d = doc(
      heading(1, 'Payments'),
      heading(2, 'Decision'),
      list(item('a', 'DECIDED', text('Use REST.')), item('b', 'UNDECIDED', text('Maybe gRPC?'))),
      heading(2, 'Later'),
      list(item('c', 'DECIDED', text('Keep  Postgres'), { type: 'hardBreak' }, text('for billing'))),
    );
    expect(extractDecisions(d)).toEqual([
      { localId: 'a', text: 'Use REST.', headingPath: ['Payments', 'Decision'] },
      { localId: 'c', text: 'Keep Postgres for billing', headingPath: ['Payments', 'Later'] },
    ]);
  });

  it('finds decisions nested in panels, tables, expands and layouts', () => {
    const nested = (type: string, ...c: AdfNode[]): AdfNode => ({ type, content: c });
    const d = doc(
      nested('panel', list(item('p', 'DECIDED', text('in panel')))),
      nested('table', nested('tableRow', nested('tableCell', list(item('t', 'DECIDED', text('in table')))))),
      nested('expand', list(item('e', 'DECIDED', text('in expand')))),
      nested('layoutSection', nested('layoutColumn', list(item('l', 'DECIDED', text('in layout'))))),
    );
    expect(extractDecisions(d).map((x) => x.localId)).toEqual(['p', 't', 'e', 'l']);
  });

  it('renders mentions and emoji as text', () => {
    const d = doc(
      list(
        item('m', 'DECIDED', { type: 'mention', attrs: { text: '@Ana' } }, text(' owns rollout '), {
          type: 'emoji',
          attrs: { shortName: ':rocket:' },
        }),
      ),
    );
    expect(extractDecisions(d)[0]?.text).toBe('@Ana owns rollout :rocket:');
  });

  it('a lower-level heading resets deeper headings', () => {
    const d = doc(heading(1, 'A'), heading(3, 'A.x'), heading(2, 'B'), list(item('z', 'DECIDED', text('x'))));
    expect(extractDecisions(d)[0]?.headingPath).toEqual(['A', 'B']);
  });

  it.each([
    ['empty doc', doc()],
    ['empty decision text', doc(list(item('x', 'DECIDED', text('   '))))],
    ['missing localId', doc(list({ type: 'decisionItem', attrs: { state: 'DECIDED' }, content: [text('x')] }))],
  ])('ignores %s', (_label, d) => {
    expect(extractDecisions(d)).toEqual([]);
  });
});
