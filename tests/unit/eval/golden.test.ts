import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tokenize } from '../../../src/retrieval/tokenizer';
import {
  DOMAINS,
  HARD_NEGATIVE,
  LABELS,
  PARAPHRASE,
  ZERO_OVERLAP,
  domainOf,
  loadGolden,
} from '../../../tools/eval/schema';

const items = loadGolden();
const share = (l: string) => items.filter((i) => i.label === l).length / items.length;
const TARGET = { CONFLICT: 0.4, RELATED: 0.3, UNRELATED: 0.3 } as const;

describe('golden eval set (v2)', () => {
  it('parses every line against the schema with unique ids, ≥ 70 pairs, v1 ids intact', () => {
    expect(items.length).toBeGreaterThanOrEqual(70);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    expect(items.slice(0, 2).map((i) => i.id)).toEqual(['api-001', 'api-002']);
    expect(items.some((i) => i.id.startsWith('adv-'))).toBe(false);
  });

  it.each(LABELS)('keeps the %s share within ±10 points of the 40/30/30 target', (label) => {
    expect(Math.abs(share(label) - TARGET[label])).toBeLessThanOrEqual(0.1);
  });

  it('has ≥ 12 hard negatives (never CONFLICT) and ≥ 12 paraphrased conflicts', () => {
    const hard = items.filter((i) => i.notes.startsWith(HARD_NEGATIVE));
    const para = items.filter((i) => i.notes.startsWith(PARAPHRASE));
    expect(hard.length).toBeGreaterThanOrEqual(12);
    expect(hard.every((i) => i.label !== 'CONFLICT')).toBe(true);
    expect(para.length).toBeGreaterThanOrEqual(12);
    expect(para.every((i) => i.label === 'CONFLICT')).toBe(true);
  });

  it('zero-overlap paraphrases share no indexed term with their decision (BM25 cannot find them)', () => {
    const zero = items.filter((i) => i.notes.startsWith(`${PARAPHRASE} ${ZERO_OVERLAP}`));
    expect(zero.length).toBeGreaterThanOrEqual(8);
    for (const i of zero) {
      const decision = new Set(tokenize(`${i.decision.statement} ${i.decision.rationale ?? ''}`));
      const shared = tokenize(`${i.workItem.summary}\n${i.workItem.description}`).filter((t) => decision.has(t));
      expect({ id: i.id, shared }).toEqual({ id: i.id, shared: [] });
    }
  });

  it('has RELATED-but-compatible pairs for most decisions (the baseline cannot tell them from conflicts)', () => {
    const withRelated = new Set(items.filter((i) => i.label === 'RELATED').map((i) => i.decision.statement));
    expect(withRelated.size).toBeGreaterThanOrEqual(20);
  });

  it('covers every domain', () => {
    expect(new Set(items.map(domainOf))).toEqual(new Set(DOMAINS));
  });

  it('pairs sharing a decision statement agree on its rationale and scope', () => {
    const byStatement = new Map<string, string>();
    for (const { decision: d } of items) {
      const rest = JSON.stringify([d.rationale, d.scope]);
      expect(byStatement.get(d.statement) ?? rest).toBe(rest);
      byStatement.set(d.statement, rest);
    }
  });

  it('reports the file and line of an invalid entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'golden-'));
    const ok = JSON.stringify(items[0]);
    writeFileSync(join(dir, 'x.jsonl'), `${ok}\n${JSON.stringify({ ...items[1], label: 'MAYBE' })}\n`);
    expect(() => loadGolden(dir)).toThrow(/x\.jsonl:2/);
    writeFileSync(join(dir, 'x.jsonl'), `${ok}\n${ok}\n`);
    expect(() => loadGolden(dir)).toThrow(/duplicate id/);
    writeFileSync(join(dir, 'x.jsonl'), '{not json\n');
    expect(() => loadGolden(dir)).toThrow(/x\.jsonl:1: invalid JSON/);
  });
});
