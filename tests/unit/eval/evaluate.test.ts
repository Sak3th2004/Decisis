import { describe, expect, it } from 'vitest';
import { retrievalBaseline } from '../../../tools/eval/classifier';
import { evaluate, fBeta, gridSearch, metrics, splitOf, toMarkdown } from '../../../tools/eval/evaluate';
import { loadGolden, type Label } from '../../../tools/eval/schema';

const pairs = (spec: [Label, Label, number][]) =>
  spec.flatMap(([gold, predicted, n]) => Array.from({ length: n }, () => ({ gold, predicted })));

describe('metrics', () => {
  it('computes CONFLICT precision/recall/F and the confusion matrix', () => {
    const m = metrics(
      pairs([
        ['CONFLICT', 'CONFLICT', 3],
        ['CONFLICT', 'RELATED', 1],
        ['RELATED', 'CONFLICT', 1],
        ['UNRELATED', 'UNRELATED', 5],
      ]),
    );
    expect(m.conflict).toMatchObject({ tp: 3, fp: 1, fn: 1, precision: 0.75, recall: 0.75, f1: 0.75 });
    expect(m.accuracy).toBe(0.8);
    expect(m.confusion.CONFLICT).toEqual({ CONFLICT: 3, RELATED: 1, UNRELATED: 0 });
  });

  it('counts CONFLICTs on other decisions as false positives, outside the pair confusion matrix', () => {
    const m = metrics([
      { gold: 'CONFLICT', predicted: 'CONFLICT', unexpected: 2 },
      { gold: 'UNRELATED', predicted: 'UNRELATED', unexpected: 1 },
    ]);
    expect(m.conflict).toMatchObject({ tp: 1, fp: 3, unexpected: 3, precision: 0.25, recall: 1 });
    expect(m.accuracy).toBe(1);
  });

  it('is zero, not NaN, with no predictions', () => {
    expect(metrics([]).conflict).toMatchObject({ precision: 0, recall: 0, f05: 0 });
    expect(fBeta(0.5, 1, 0.5)).toBeCloseTo(0.5556, 4);
  });
});

describe('gridSearch', () => {
  // signal = a score; threshold t → CONFLICT when score ≥ t
  const c = {
    grid: () => [0, 0.5, 0.9],
    decide: (s: number, t: number): Label => (s >= t ? 'CONFLICT' : 'UNRELATED'),
  };
  const rows = [
    { gold: 'CONFLICT' as const, signals: 1 },
    { gold: 'CONFLICT' as const, signals: 0.95 },
    { gold: 'CONFLICT' as const, signals: 0.6 },
    { gold: 'CONFLICT' as const, signals: 0.6 },
    { gold: 'UNRELATED' as const, signals: 0.7 },
    { gold: 'UNRELATED' as const, signals: 0.1 },
  ];

  it('maximises F0.5 among thresholds that keep recall ≥ 0.75', () => {
    // 0.9 has precision 1 (best F0.5 overall) but recall 0.5, so 0.5 wins
    const r = gridSearch(c, rows);
    expect(r).toMatchObject({ thresholds: 0.5, recallConstraintMet: true, gridSize: 3 });
  });

  it('falls back to the best F0.5 and flags it when no threshold reaches the recall floor', () => {
    const r = gridSearch({ ...c, grid: () => [0.9] }, rows);
    expect(r).toMatchObject({ thresholds: 0.9, recallConstraintMet: false });
  });
});

describe('retrieval baseline on the golden set', () => {
  const items = loadGolden();

  it('holds out ~20 % of every label, deterministically', () => {
    const a = splitOf(items);
    expect(Object.fromEntries(splitOf([...items].reverse()))).toEqual(Object.fromEntries(a));
    for (const l of ['CONFLICT', 'RELATED', 'UNRELATED'] as const) {
      const ids = items.filter((i) => i.label === l).map((i) => i.id);
      expect(ids.filter((id) => a.get(id) === 'holdout').length).toBe(Math.round(ids.length * 0.2));
    }
  });

  it('runs end to end and reports per split, per domain and per item', async () => {
    const r = await evaluate(items, retrievalBaseline());
    expect(r.dataset.n).toBe(items.length);
    expect(r.metrics.tune.n + r.metrics.holdout.n).toBe(items.length);
    expect(r.items).toHaveLength(items.length);
    // a pair whose work item shares vocabulary with its decision is retrieved at rank 1
    expect(r.items.find((i) => i.id === 'data-001')?.signals).toMatchObject({ rank: 1 });
    expect(toMarkdown(r)).toContain('Confusion matrix');
  });
});
