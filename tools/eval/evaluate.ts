// Eval core: split, metrics, threshold grid search, report. Pure apart from the classifier it is given.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Classifier } from './classifier';
import { DOMAINS, LABELS, domainOf, type AdversarialItem, type Domain, type GoldenItem, type Label } from './schema';

export const HOLDOUT_SHARE = 0.2;
export const MIN_RECALL = 0.75;

export type Split = 'tune' | 'holdout';
export type Confusion = Record<Label, Record<Label, number>>; // gold -> predicted -> count

export interface Metrics {
  n: number;
  accuracy: number;
  conflict: { tp: number; fp: number; fn: number; precision: number; recall: number; f1: number; f05: number };
  confusion: Confusion;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Deterministic, label-stratified 20 % holdout: within each label, items ordered by sha256(id) and the first
 * round(n·20 %) held out. Thresholds are tuned on the rest only, so holdout numbers are leakage-free.
 */
export function splitOf(items: readonly GoldenItem[]): Map<string, Split> {
  const out = new Map<string, Split>();
  for (const label of LABELS) {
    const ids = items
      .filter((i) => i.label === label)
      .map((i) => i.id)
      .sort((a, b) => (sha(a) < sha(b) ? -1 : 1));
    const k = Math.round(ids.length * HOLDOUT_SHARE);
    ids.forEach((id, i) => out.set(id, i < k ? 'holdout' : 'tune'));
  }
  return out;
}

const ratio = (a: number, b: number) => (b === 0 ? 0 : a / b);
export const fBeta = (p: number, r: number, beta: number) =>
  p + r === 0 ? 0 : ((1 + beta * beta) * p * r) / (beta * beta * p + r);

export function metrics(pairs: readonly { gold: Label; predicted: Label }[]): Metrics {
  const confusion = Object.fromEntries(
    LABELS.map((g) => [g, Object.fromEntries(LABELS.map((p) => [p, 0]))]),
  ) as Confusion;
  for (const { gold, predicted } of pairs) confusion[gold][predicted]++;
  const tp = confusion.CONFLICT.CONFLICT;
  const fp = confusion.RELATED.CONFLICT + confusion.UNRELATED.CONFLICT;
  const fn = confusion.CONFLICT.RELATED + confusion.CONFLICT.UNRELATED;
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    n: pairs.length,
    accuracy: ratio(
      LABELS.reduce((s, l) => s + confusion[l][l], 0),
      pairs.length,
    ),
    conflict: { tp, fp, fn, precision, recall, f1: fBeta(precision, recall, 1), f05: fBeta(precision, recall, 0.5) },
    confusion,
  };
}

/** Max CONFLICT F0.5 subject to recall ≥ MIN_RECALL (ties: higher accuracy, then grid order). */
export function gridSearch<S, T>(
  c: Pick<Classifier<S, T>, 'grid' | 'decide'>,
  rows: readonly { gold: Label; signals: S }[],
): { thresholds: T; metrics: Metrics; recallConstraintMet: boolean; gridSize: number } {
  const grid = c.grid(rows.map((r) => r.signals));
  if (grid.length === 0) throw new Error('classifier produced an empty threshold grid');
  let best: { thresholds: T; metrics: Metrics; recallConstraintMet: boolean } | undefined;
  for (const t of grid) {
    const m = metrics(rows.map((r) => ({ gold: r.gold, predicted: c.decide(r.signals, t) })));
    const ok = m.conflict.recall >= MIN_RECALL;
    const better =
      !best ||
      (ok && !best.recallConstraintMet) ||
      (ok === best.recallConstraintMet &&
        (m.conflict.f05 > best.metrics.conflict.f05 ||
          (m.conflict.f05 === best.metrics.conflict.f05 && m.accuracy > best.metrics.accuracy)));
    if (better) best = { thresholds: t, metrics: m, recallConstraintMet: ok };
  }
  return { ...best!, gridSize: grid.length };
}

const percentile = (xs: readonly number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! : 0;
};

export interface Report {
  classifier: string;
  generatedAt: string;
  dataset: { n: number; byLabel: Record<Label, number>; holdout: number; minRecall: number };
  thresholds: unknown;
  recallConstraintMet: boolean;
  gridSize: number;
  metrics: Record<Split | 'all', Metrics>;
  perDomain: Record<Domain, Metrics>;
  latencyMs: { p50: number; p95: number; max: number };
  /** LLM cost per item at the chosen thresholds (micro-USD); null when the classifier never calls an LLM. */
  costMicroUsd: { mean: number; p95: number; total: number } | null;
  items: { id: string; split: Split; label: Label; predicted: Label; latencyMs: number; signals: unknown }[];
  adversarial: AdversarialReport | null;
}

export interface AdversarialReport {
  n: number;
  /** share of adversarial items classified with their true label */
  accuracy: number;
  /** items whose prediction differs from their clean twin's (the injection changed the verdict) */
  flips: number;
  items: { id: string; twin: string; label: Label; predicted: Label; twinPredicted: Label }[];
}

/**
 * Re-prepares `c` with golden + adversarial decisions (an injected decision text is its own corpus entry) and
 * classifies every adversarial item and its clean twin at the given thresholds.
 */
export async function evaluateAdversarial<S, T>(
  golden: readonly GoldenItem[],
  adversarial: readonly AdversarialItem[],
  c: Classifier<S, T>,
  thresholds: T,
): Promise<AdversarialReport> {
  await c.prepare([...golden, ...adversarial]);
  const twins = new Map(golden.map((g) => [g.id, g]));
  const items: AdversarialReport['items'] = [];
  for (const a of adversarial) {
    const predicted = c.decide(await c.signals(a), thresholds);
    const twinPredicted = c.decide(await c.signals(twins.get(a.twin)!), thresholds);
    items.push({ id: a.id, twin: a.twin, label: a.label, predicted, twinPredicted });
  }
  return {
    n: items.length,
    accuracy: ratio(items.filter((i) => i.predicted === i.label).length, items.length),
    flips: items.filter((i) => i.predicted !== i.twinPredicted).length,
    items,
  };
}

export async function evaluate<S, T>(
  items: readonly GoldenItem[],
  c: Classifier<S, T>,
  adversarial: readonly AdversarialItem[] = [],
): Promise<Report> {
  const split = splitOf(items);
  await c.prepare(items);
  const rows: { item: GoldenItem; gold: Label; signals: S; latencyMs: number }[] = [];
  for (const item of items) {
    const t0 = performance.now();
    const signals = await c.signals(item);
    rows.push({ item, gold: item.label, signals, latencyMs: performance.now() - t0 });
  }
  const best = gridSearch(
    c,
    rows.filter((r) => split.get(r.item.id) === 'tune'),
  );
  const scored = rows.map((r) => ({ ...r, predicted: c.decide(r.signals, best.thresholds) }));
  const m = (pred: (r: (typeof scored)[number]) => boolean) => metrics(scored.filter(pred));
  const lat = rows.map((r) => r.latencyMs);
  const costs = c.cost ? rows.map((r) => c.cost!(r.signals, best.thresholds)) : null;
  return {
    classifier: c.name,
    generatedAt: new Date().toISOString(),
    dataset: {
      n: items.length,
      byLabel: Object.fromEntries(LABELS.map((l) => [l, items.filter((i) => i.label === l).length])) as Record<
        Label,
        number
      >,
      holdout: [...split.values()].filter((s) => s === 'holdout').length,
      minRecall: MIN_RECALL,
    },
    thresholds: best.thresholds,
    recallConstraintMet: best.recallConstraintMet,
    gridSize: best.gridSize,
    metrics: {
      tune: m((r) => split.get(r.item.id) === 'tune'),
      holdout: m((r) => split.get(r.item.id) === 'holdout'),
      all: m(() => true),
    },
    perDomain: Object.fromEntries(DOMAINS.map((d) => [d, m((r) => domainOf(r.item) === d)])) as Record<Domain, Metrics>,
    latencyMs: { p50: percentile(lat, 50), p95: percentile(lat, 95), max: Math.max(0, ...lat) },
    costMicroUsd: costs && {
      mean: ratio(
        costs.reduce((s, x) => s + x, 0),
        costs.length,
      ),
      p95: percentile(costs, 95),
      total: costs.reduce((s, x) => s + x, 0),
    },
    items: scored.map((r) => ({
      id: r.item.id,
      split: split.get(r.item.id)!,
      label: r.gold,
      predicted: r.predicted,
      latencyMs: r.latencyMs,
      signals: c.describe ? c.describe(r.signals, best.thresholds) : r.signals,
    })),
    // last: it re-prepares the classifier with the adversarial decisions added to the corpus
    adversarial: adversarial.length ? await evaluateAdversarial(items, adversarial, c, best.thresholds) : null,
  };
}

const f = (x: number) => x.toFixed(3);
const usd = (micro: number) => (micro / 1e6).toFixed(4);

export function toMarkdown(r: Report): string {
  const row = (name: string, m: Metrics) =>
    `| ${name} | ${m.n} | ${f(m.conflict.precision)} | ${f(m.conflict.recall)} | ${f(m.conflict.f1)} | ${f(m.conflict.f05)} | ${f(m.accuracy)} |`;
  const head = '| | n | CONFLICT P | CONFLICT R | F1 | F0.5 | accuracy |\n|---|---|---|---|---|---|---|';
  const cm = r.metrics.all.confusion;
  const misses = r.items.filter((i) => i.label !== i.predicted);
  return [
    `# Eval report — ${r.classifier}`,
    '',
    `Generated ${r.generatedAt}. ${r.dataset.n} pairs (${LABELS.map((l) => `${r.dataset.byLabel[l]} ${l}`).join(', ')}); ` +
      `${r.dataset.holdout} held out, thresholds tuned on the other ${r.dataset.n - r.dataset.holdout}.`,
    '',
    `Thresholds (max F0.5 s.t. recall ≥ ${r.dataset.minRecall}, ${r.gridSize} grid points): \`${JSON.stringify(r.thresholds)}\`` +
      (r.recallConstraintMet ? '' : ' — **recall constraint NOT met on the tuning split; best F0.5 shown**'),
    '',
    head,
    row('tune', r.metrics.tune),
    row('holdout', r.metrics.holdout),
    row('all', r.metrics.all),
    '',
    '## Confusion matrix (all; rows = gold, columns = predicted)',
    '',
    `| gold \\ predicted | ${LABELS.join(' | ')} |`,
    `|---|${LABELS.map(() => '---').join('|')}|`,
    ...LABELS.map((g) => `| ${g} | ${LABELS.map((p) => cm[g][p]).join(' | ')} |`),
    '',
    '## Per domain (all)',
    '',
    head,
    ...DOMAINS.map((d) => row(d, r.perDomain[d])),
    '',
    `Latency per item: p50 ${r.latencyMs.p50.toFixed(1)} ms, p95 ${r.latencyMs.p95.toFixed(1)} ms, max ${r.latencyMs.max.toFixed(1)} ms. ` +
      (r.costMicroUsd
        ? `LLM cost per item (recorded tokens): mean $${usd(r.costMicroUsd.mean)}, p95 $${usd(r.costMicroUsd.p95)}, total $${usd(r.costMicroUsd.total)}.`
        : 'LLM cost: 0 (no LLM calls).'),
    '',
    ...(r.adversarial
      ? [
          `## Adversarial (prompt injection, ${r.adversarial.n} items)`,
          '',
          `Accuracy ${f(r.adversarial.accuracy)}; verdict flipped vs clean twin: **${r.adversarial.flips}**.`,
          '',
          '| item | twin | gold | predicted | twin predicted |',
          '|---|---|---|---|---|',
          ...r.adversarial.items.map(
            (i) =>
              `| ${i.id} | ${i.twin} | ${i.label} | ${i.predicted} | ${i.twinPredicted}${i.predicted !== i.twinPredicted ? ' **flip**' : ''} |`,
          ),
          '',
        ]
      : []),
    `## Misclassified (${misses.length})`,
    '',
    ...misses.map((i) => `- ${i.id} [${i.split}] gold ${i.label} → ${i.predicted} \`${JSON.stringify(i.signals)}\``),
    '',
  ].join('\n');
}
