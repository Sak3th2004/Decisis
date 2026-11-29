import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DOMAINS, HARD_NEGATIVE, LABELS, PARAPHRASE, domainOf, loadGolden } from '../../../tools/eval/schema';

const items = loadGolden();
const share = (l: string) => items.filter((i) => i.label === l).length / items.length;
const TARGET = { CONFLICT: 0.4, RELATED: 0.3, UNRELATED: 0.3 } as const;

describe('golden eval set', () => {
  it('parses every line against the schema with unique ids', () => {
    expect(items.length).toBeGreaterThanOrEqual(25);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it.each(LABELS)('keeps the %s share within ±10 points of the v2 target', (label) => {
    expect(Math.abs(share(label) - TARGET[label])).toBeLessThanOrEqual(0.1);
  });

  it('has ≥ 5 hard negatives (never CONFLICT) and ≥ 5 paraphrased conflicts', () => {
    const hard = items.filter((i) => i.notes.startsWith(HARD_NEGATIVE));
    const para = items.filter((i) => i.notes.startsWith(PARAPHRASE));
    expect(hard.length).toBeGreaterThanOrEqual(5);
    expect(hard.every((i) => i.label !== 'CONFLICT')).toBe(true);
    expect(para.length).toBeGreaterThanOrEqual(5);
    expect(para.every((i) => i.label === 'CONFLICT')).toBe(true);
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
