// Hostile / malformed ADF must never throw or hang, and must still yield the legitimate decisions around it.
import { describe, expect, it } from 'vitest';
import { extractDaci, extractDecisionItems, toPlainText, type AdfNode } from '../../src/capture/adf/decisions';

const text = (t: string): AdfNode => ({ type: 'text', text: t });
const item = (localId: string, t: string, state: unknown = 'DECIDED'): AdfNode => ({
  type: 'decisionItem',
  attrs: { localId, state },
  content: [text(t)],
});
const doc = (...content: AdfNode[]): AdfNode => ({ type: 'doc', content });
const list = (...items: AdfNode[]): AdfNode => ({ type: 'decisionList', attrs: { localId: 'l' }, content: items });

function nested(depth: number, leaf: AdfNode): AdfNode {
  let node = leaf;
  for (let i = 0; i < depth; i++) node = { type: i % 2 ? 'listItem' : 'bulletList', content: [node] };
  return node;
}

describe('adversarial ADF', () => {
  it('survives 10,000 levels of nesting without a stack overflow and keeps sibling decisions', () => {
    const hostile = nested(10_000, list(item('deep', 'Buried decision about postgres')));
    const d = doc(hostile, list(item('ok', 'We will use Postgres for billing')));
    expect(() => toPlainText(d)).not.toThrow();
    const items = extractDecisionItems(d);
    expect(items.map((i) => i.localId)).toContain('ok');
    expect(items.find((i) => i.localId === 'ok')?.text).toBe('We will use Postgres for billing');
  });

  it('keeps a huge text node intact but bounds the context window', () => {
    const big = 'x'.repeat(2_000_000);
    const d = doc({ type: 'paragraph', content: [text(big)] }, list(item('a', 'Decision text here')));
    const [it0] = extractDecisionItems(d);
    expect(it0!.text).toBe('Decision text here');
    expect(it0!.context.length).toBeLessThanOrEqual(1500);
  });

  it('ignores unknown node types but still reads their children', () => {
    const d = doc({ type: 'futureWidget', content: [list(item('a', 'Adopt trunk based development'))] });
    expect(extractDecisionItems(d).map((i) => i.text)).toEqual(['Adopt trunk based development']);
    expect(toPlainText({ type: 'mystery' })).toBe('');
  });

  it('tolerates missing content arrays, null content and wrong attr types', () => {
    const odd = [
      { type: 'doc' },
      { type: 'doc', content: null },
      { type: 'doc', content: [{ type: 'paragraph' }, { type: 'decisionList' }, { type: 'text' }] },
      { type: 'doc', content: [{ type: 'decisionItem', attrs: null }] },
      { type: 'doc', content: [{ type: 'heading', attrs: { level: 'NaN' }, content: [text('H')] }] },
      {
        type: 'doc',
        content: [
          { type: 'date', attrs: { timestamp: 'junk' } },
          { type: 'mention', attrs: 5 },
        ],
      },
    ] as unknown as AdfNode[];
    for (const n of odd) {
      expect(() => extractDecisionItems(n)).not.toThrow();
      expect(() => extractDaci(n)).not.toThrow();
    }
    expect(extractDecisionItems(odd[2]!)).toEqual([]);
  });

  it('captures only items whose state is exactly DECIDED', () => {
    const d = doc(
      list(
        { type: 'decisionItem', attrs: { localId: 'nostate' }, content: [text('No state at all here')] },
        item('undecided', 'Still undecided text', 'UNDECIDED'),
        item('lower', 'Lower case state text', 'decided'),
        item('num', 'Numeric state text', 1),
        item('good', 'This one is decided'),
      ),
    );
    expect(extractDecisionItems(d).map((i) => i.localId)).toEqual(['good']);
  });

  it('rejects items with a missing, empty or non-string localId and dedupes repeats', () => {
    const d = doc(
      list(
        { type: 'decisionItem', attrs: { state: 'DECIDED' }, content: [text('No id decision')] },
        item('', 'Empty id decision'),
        item(7 as unknown as string, 'Numeric id decision'),
        item('dup', 'First wins'),
        item('dup', 'Second loses'),
      ),
    );
    expect(extractDecisionItems(d).map((i) => i.text)).toEqual(['First wins']);
  });

  it('passes zero-width and RTL characters through without breaking extraction', () => {
    const t = 'Use​ Redis‮ for ‏caching⁠';
    const [i] = extractDecisionItems(doc(list(item('z', t))));
    expect(i!.text).toBe(t.replace(/\s+/g, ' ').trim());
    expect(i!.localId).toBe('z');
  });

  it('keeps null bytes as data and does not truncate at them', () => {
    const [i] = extractDecisionItems(doc(list(item('n', 'Before\u0000After the null byte'))));
    expect(i!.text).toBe('Before\u0000After the null byte');
  });

  it('does not treat an unclosed or hostile DACI table as a decision', () => {
    const table = {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [text('Status')] }] }],
        },
      ],
    } as AdfNode;
    expect(extractDaci(doc(table))).toBeNull();
    expect(extractDaci(doc(nested(10_000, table)))).toBeNull();
  });
});
