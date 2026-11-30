// Runs the REAL src/guard/pipeline.ts runGuard through the eval adapter, so a change to its signature or result
// shape fails here (and in typecheck) instead of only at `npm run eval` time.
import { describe, expect, it, vi } from 'vitest';
import { THRESHOLDS } from '../../../src/guard/thresholds';
import { evaluate } from '../../../tools/eval/evaluate';
import {
  MAX_ADJUDICATIONS,
  SHIPPED,
  callCost,
  decisionKey,
  guardClassifier,
  guardPoints,
  parseRecording,
  planCostMicroUsd,
  toThresholds,
  unrecorded,
  type GuardThresholds,
  type Plan,
  type RecordedCall,
} from '../../../tools/eval/guard';
import { loadAdversarial, loadGolden, type GoldenItem } from '../../../tools/eval/schema';

// The eval must never reach the live adjudicator (@forge/llm only works inside Forge).
vi.mock('../../../src/guard/adjudicator', () => ({
  getAdjudicator: () => {
    throw new Error('eval reached the live LLM adjudicator');
  },
  getBackgroundAdjudicator: () => {
    throw new Error('eval reached the live LLM adjudicator');
  },
}));

const golden = loadGolden();
const byId = (id: string) => golden.find((i) => i.id === id)!;
// a few domains, every label, shared decisions (data-*) and an item whose decision is never retrieved (sec-008)
const SUBSET = [
  'data-001',
  'data-002',
  'data-003',
  'data-004',
  'data-005',
  'sec-001',
  'sec-003',
  'sec-005',
  'sec-008',
  'api-001',
  'api-004',
  'api-006',
].map(byId);
const ADVERSARIAL = loadAdversarial(undefined, golden).filter((a) => SUBSET.some((g) => g.id === a.twin));

const LOOSE: GuardThresholds = { tauR: 0, tauP: 0.2, tauC: 0.6 };

const verdict = (v: 'CONFLICT' | 'RELATED' | 'UNRELATED', confidence: number, verified = true) => ({
  verdict: { verdict: v, confidence, decisionQuote: 'q', workItemQuote: 'q', explanation: 'e' },
  verified,
  model: 'recorded-model',
  escalated: false,
});
const call = (id: string, d: GoldenItem['decision'] | string, over: Partial<RecordedCall> = {}): RecordedCall => ({
  id,
  decisionKey: typeof d === 'string' ? d : decisionKey(d),
  result: verdict('CONFLICT', 0.9),
  inputTokens: 1000,
  outputTokens: 100,
  pricing: { inputCreditsPerMillionTokens: 1, outputCreditsPerMillionTokens: 5 },
  ...over,
});
const jsonl = (calls: RecordedCall[]) => calls.map((c) => JSON.stringify(c)).join('\n') + '\n';

/** Every adjudication the real guard asks for on `item` over the grid, from plan mode. */
async function planFor(item: GoldenItem): Promise<Plan> {
  const plan: Plan = new Map();
  const c = guardClassifier({ plan });
  await c.prepare(SUBSET);
  await c.signals(item);
  return plan;
}

describe('guard thresholds', () => {
  it('maps τ_r/τ_p/τ_c onto the real fields and keeps every other threshold', () => {
    expect(toThresholds({ tauR: 0.1, tauP: 0.3, tauC: 0.65 })).toEqual({
      ...THRESHOLDS,
      retrievalMin: 0.1,
      prefilterMin: 0.3,
      conflictConfidence: 0.65,
    });
    expect(toThresholds(SHIPPED)).toEqual(THRESHOLDS);
  });

  it('grid covers τ_r × τ_p × the five confidence floors of docs/08 §3, and the shipped point', () => {
    const pts = guardPoints();
    expect(new Set(pts.map((p) => p.tauC))).toEqual(new Set([0.6, 0.65, 0.7, 0.75, 0.8]));
    expect(pts.length).toBe(new Set(pts.map((p) => JSON.stringify(p))).size);
    expect(pts).toContainEqual(SHIPPED);
    expect(pts).toContainEqual(LOOSE);
  });
});

describe('guard classifier, deterministic (adjudicate = null)', () => {
  it('runs the real runGuard end to end with stage and path diagnostics', async () => {
    const r = await evaluate(SUBSET, guardClassifier(), ADVERSARIAL);
    expect(r.classifier).toBe('guard (deterministic)');
    expect(r.items).toHaveLength(SUBSET.length);
    expect(r.costMicroUsd!.total).toBe(0);
    expect(r.reference!.thresholds).toEqual(SHIPPED);
    // no LLM: every pair is judged deterministically or not at all
    expect(Object.keys(r.byPath!).every((p) => p === 'deterministic' || p === 'not-judged')).toBe(true);
    // the error stages partition the misclassified items
    const wrong = r.items.filter((i) => i.label !== i.predicted).length;
    expect(r.errors!.retrievalMisses + r.errors!.prefilter + r.errors!.verdict).toBe(wrong);
    const sig = (id: string) => r.items.find((i) => i.id === id)!.signals as { retrieved: boolean; path: string };
    expect(sig('data-001')).toMatchObject({ retrieved: true, path: 'deterministic' });
    expect(sig('sec-008')).toMatchObject({ retrieved: false, path: 'not-judged' });
    expect(r.adversarial!.n).toBe(ADVERSARIAL.length);
    expect(r.adversarial!.n).toBeGreaterThan(0);
  }, 30_000);
});

describe('guard classifier, recorded replay', () => {
  it('replays recorded verdicts through the real fusion (τ_c, verified) and prices the recorded tokens', async () => {
    const item = byId('data-001');
    const recording = parseRecording(jsonl([call(item.id, item.decision, { result: verdict('CONFLICT', 0.72) })]));
    const c = guardClassifier({ recording });
    expect(c.name).toBe('guard (recorded LLM)');
    await c.prepare(SUBSET);
    const s = await c.signals(item);
    expect(c.decide(s, LOOSE)).toBe('CONFLICT');
    expect(c.decide(s, { ...LOOSE, tauC: 0.75 })).toBe('RELATED'); // below τ_c → RELATED
    expect(c.diagnose!(s, LOOSE)).toMatchObject({ retrieved: true, path: 'verified' });
    // 1000 in × 1 credit/M × $0.10 + 100 out × 5 credits/M × $0.50 = 350 µ$
    expect(callCost(call(item.id, item.decision))).toBe(350);
    expect(c.cost!(s, LOOSE)).toBe(350);
    // the other candidates had no recording → misses (adjudicator returned null → deterministic for them)
    expect(c.describe!(s, LOOSE)).toMatchObject({ calls: 1, misses: expect.any(Number) });
    expect(unrecorded([item, byId('api-001')], recording)).toEqual(['api-001']);
  });

  it('an unverified CONFLICT is RELATED, and a recorded UNRELATED leaves no finding', async () => {
    const [a, b] = [byId('data-001'), byId('sec-001')];
    const c = guardClassifier({
      recording: parseRecording(
        jsonl([
          call(a.id, a.decision, { result: verdict('CONFLICT', 0.95, false) }),
          call(b.id, b.decision, { result: verdict('UNRELATED', 0.9) }),
        ]),
      ),
    });
    await c.prepare(SUBSET);
    const sa = await c.signals(a);
    expect(c.decide(sa, LOOSE)).toBe('RELATED');
    expect(c.diagnose!(sa, LOOSE).path).toBe('llm-unverified');
    const sb = await c.signals(b);
    expect(c.decide(sb, LOOSE)).toBe('UNRELATED');
    expect(c.diagnose!(sb, LOOSE).path).toBe('verified');
  });

  it('counts a CONFLICT on another decision of the corpus as an unexpected false positive', async () => {
    const item = byId('data-001');
    const plan = await planFor(item);
    const other = [...plan.values()].find((p) => !p.pair)!;
    expect(other).toBeDefined();
    const recording = parseRecording(
      jsonl([call(item.id, item.decision), call(item.id, other.decisionKey, { result: verdict('CONFLICT', 0.9) })]),
    );
    const c = guardClassifier({ recording });
    await c.prepare(SUBSET);
    const s = await c.signals(item);
    expect(c.decide(s, LOOSE)).toBe('CONFLICT');
    expect(c.diagnose!(s, LOOSE).unexpectedConflicts).toBe(1);
    expect(c.describe!(s, LOOSE)).toMatchObject({ unexpectedConflicts: [other.input.decision.ref] });

    const r = await evaluate(SUBSET, guardClassifier({ recording }));
    // the report's count is the sum over items at the chosen thresholds, and it is part of fp
    const listed = r.items.reduce(
      (n, i) => n + (i.signals as { unexpectedConflicts: string[] }).unexpectedConflicts.length,
      0,
    );
    expect(r.metrics.all.conflict.unexpected).toBe(listed);
    const cm = r.metrics.all.confusion;
    expect(r.metrics.all.conflict.fp).toBe(cm.RELATED.CONFLICT + cm.UNRELATED.CONFLICT + listed);
    expect(r.byPath).toHaveProperty('verified');
    expect(r.byPath).toHaveProperty('deterministic');
  }, 30_000);
});

describe('guard classifier, planning a recording', () => {
  it('collects each adjudication the grid could ask for once, keyed like a recording', async () => {
    const item = byId('data-001');
    const plan = await planFor(item);
    const pairs = [...plan.values()].filter((p) => p.pair);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ id: 'data-001', input: { workItem: { key: null } } });
    expect(plan.size).toBeLessThanOrEqual(MAX_ADJUDICATIONS * guardPoints().length);
    expect(planCostMicroUsd(plan)).toBeGreaterThan(0);
    // a recording made from the plan covers it exactly
    const rec = parseRecording(jsonl([...plan.values()].map((p) => call(p.id, p.decisionKey))));
    expect(rec.size).toBe(plan.size);
    expect(unrecorded([item], rec)).toEqual([]);
    expect(() => guardClassifier({ plan, recording: rec })).toThrow(/mutually exclusive/);
  });
});

describe('recordings', () => {
  it('a measured cost wins over the token estimate', () => {
    expect(callCost({ ...call('data-001', byId('data-001').decision), costMicroUsd: 42 })).toBe(42);
  });

  it('rejects malformed recordings with the line number', () => {
    const ok = call('data-001', byId('data-001').decision);
    expect(() => parseRecording(jsonl([ok, { ...ok, decisionKey: 'xyz' }]), 'calls.jsonl')).toThrow(/calls\.jsonl:2/);
  });
});
