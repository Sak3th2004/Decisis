import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_MAX,
  extractDaci,
  extractDecisionItems,
  toPlainText,
  type AdfNode,
} from '../../../src/capture/adf/decisions';

interface ExpectedItem {
  localId: string;
  text: string;
  headingPath: string[];
  contextIncludes?: string;
}
interface Fixture {
  description: string;
  doc: AdfNode;
  expected: {
    items: ExpectedItem[];
    daci: { text: string; headingPath: string[]; contextIncludes?: string } | null;
  };
}

const dir = join(__dirname, '../../fixtures/adf');
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => [f.replace(/\.json$/, ''), JSON.parse(readFileSync(join(dir, f), 'utf8')) as Fixture] as const);

describe('ADF fixture library', () => {
  it('has at least 20 documents', () => expect(fixtures.length).toBeGreaterThanOrEqual(20));

  it.each(fixtures)('%s: decision items', (_name, { doc, expected }) => {
    const items = extractDecisionItems(doc);
    expect(items.map(({ localId, text, headingPath }) => ({ localId, text, headingPath }))).toEqual(
      expected.items.map(({ localId, text, headingPath }) => ({ localId, text, headingPath })),
    );
    expected.items.forEach((e, i) => {
      const context = items[i]?.context ?? '';
      expect(context).toContain(e.text);
      expect(context.length).toBeLessThanOrEqual(CONTEXT_MAX);
      if (e.contextIncludes) expect(context).toContain(e.contextIncludes);
    });
  });

  it.each(fixtures)('%s: DACI outcome', (_name, { doc, expected }) => {
    const daci = extractDaci(doc);
    if (!expected.daci) return expect(daci).toBeNull();
    expect(daci).toMatchObject({ text: expected.daci.text, headingPath: expected.daci.headingPath });
    if (expected.daci.contextIncludes) expect(daci?.context).toContain(expected.daci.contextIncludes);
  });
});

const text = (t: string): AdfNode => ({ type: 'text', text: t });
const para = (t: string): AdfNode => ({ type: 'paragraph', content: [text(t)] });
const item = (localId: string, t: string): AdfNode => ({
  type: 'decisionItem',
  attrs: { localId, state: 'DECIDED' },
  content: [text(t)],
});

describe('toPlainText', () => {
  it('separates blocks with newlines and keeps inline content together', () => {
    const d: AdfNode = { type: 'doc', content: [para('one'), { type: 'paragraph', content: [text('a'), text('b')] }] };
    expect(toPlainText(d)).toBe('one\nab');
  });

  it('renders an invalid date as nothing', () => {
    expect(toPlainText({ type: 'date', attrs: { timestamp: 'soon' } })).toBe('');
  });
});

describe('section context', () => {
  it('windows a long section around the item', () => {
    const filler = (n: number) => Array.from({ length: n }, (_, i) => para(`filler paragraph number ${i}`));
    const d: AdfNode = {
      type: 'doc',
      content: [...filler(200), { type: 'decisionList', content: [item('w', 'THE ITEM')] }, ...filler(200)],
    };
    const [only] = extractDecisionItems(d);
    expect(only?.context.length).toBe(CONTEXT_MAX);
    const at = only?.context.indexOf('THE ITEM') ?? -1;
    expect(at).toBeGreaterThan(CONTEXT_MAX / 3);
    expect(at).toBeLessThan((2 * CONTEXT_MAX) / 3);
  });

  it('includes a neighbouring Rationale section in the context', () => {
    const d: AdfNode = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [text('Decision')] },
        { type: 'decisionList', content: [item('r', 'Billing data stays in PostgreSQL.')] },
        { type: 'heading', attrs: { level: 2 }, content: [text('Rationale')] },
        para('Billing needs multi-row transactions and point-in-time recovery.'),
      ],
    };
    const [only] = extractDecisionItems(d);
    expect(only?.context).toContain('Rationale');
    expect(only?.context).toContain('multi-row transactions');
    expect(only?.headingPath).toEqual(['Decision']);
  });

  it('handles a ~2 MB document quickly', () => {
    const blocks: AdfNode[] = [];
    for (let i = 0; i < 6000; i++) {
      blocks.push({ type: 'heading', attrs: { level: 2 }, content: [text(`Section ${i}`)] });
      blocks.push(para('x'.repeat(200)));
      if (i % 100 === 0) blocks.push({ type: 'decisionList', content: [item(`big-${i}`, `Decision ${i}`)] });
    }
    const d: AdfNode = { type: 'doc', content: blocks };
    expect(JSON.stringify(d).length).toBeGreaterThan(2_000_000);
    const started = Date.now();
    const items = extractDecisionItems(d);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(items).toHaveLength(60);
    expect(items[1]).toMatchObject({ localId: 'big-100', headingPath: ['Section 100'] });
  });
});
