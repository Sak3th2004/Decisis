import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Finding } from '../../../src/contracts/guard';
import { searchDecisions } from '../../../src/retrieval/search';
import { evaluate } from '../../../tools/eval/evaluate';
import {
  GUARD_PIPELINE,
  GuardUnavailable,
  MAX_ADJUDICATIONS,
  planCostMicroUsd,
  type Plan,
  callCost,
  decisionKey,
  guardClassifier,
  guardPoints,
  loadGuard,
  parseRecording,
  unrecorded,
  type GuardModule,
  type RecordedCall,
  type RunGuard,
} from '../../../tools/eval/guard';
import { loadGolden, type GoldenItem } from '../../../tools/eval/schema';

const golden = loadGolden();
const byId = (id: string) => golden.find((i) => i.id === id)!;

/** Stand-in for SA-05's runGuard with the agreed signature: BM25 → τ_r/τ_p → adjudicate top n → τ_c. */
const fakeRunGuard: RunGuard = async (deps, input, opts) => {
  const hits = await searchDecisions(deps.db, { text: input.text, scope: { project: input.project }, limit: 8 });
  const top = hits[0]?.score ?? 1;
  const findings: Partial<Finding>[] = [];
  let adjudicated = 0;
  for (const h of hits) {
    const norm = h.score / top;
    if (norm < deps.thresholds.tauR) continue;
    const base = { decisionId: h.decision.ref, title: h.decision.title, verified: false };
    const r =
      deps.adjudicator && norm >= deps.thresholds.tauP && adjudicated++ < opts.maxAdjudications
        ? await deps.adjudicator(
            {
              decision: {
                ref: h.decision.ref,
                title: h.decision.title,
                statement: h.decision.statement,
                rationale: h.decision.rationale,
                sourceExcerpt: h.decision.statement,
                predicates: [],
              },
              workItem: { key: input.issueKey, text: input.text },
            },
            { allowEscalation: false, deadlineMs: 1000 },
          )
        : null;
    if (r) {
      const conflict = r.verdict.verdict === 'CONFLICT' && r.verdict.confidence >= deps.thresholds.tauC;
      findings.push({
        ...base,
        verdict: conflict || r.verdict.verdict !== 'CONFLICT' ? r.verdict.verdict : 'RELATED',
        confidence: r.verdict.confidence,
        verified: r.verified,
      });
    } else findings.push({ ...base, verdict: norm >= 0.9 ? 'CONFLICT' : 'RELATED', confidence: norm });
  }
  return { findings };
};

const fakeGuard = (thresholds?: object): (() => Promise<GuardModule>) => {
  return async () => ({ runGuard: fakeRunGuard, thresholds });
};

const call = (item: GoldenItem, over: Partial<RecordedCall> = {}): RecordedCall => ({
  id: item.id,
  decisionKey: decisionKey(item.decision),
  result: {
    verdict: { verdict: 'CONFLICT', confidence: 0.9, decisionQuote: 'q', workItemQuote: 'q', explanation: 'e' },
    verified: true,
    model: 'recorded-model',
    escalated: false,
  },
  inputTokens: 1000,
  outputTokens: 100,
  pricing: { inputCreditsPerMillionTokens: 1, outputCreditsPerMillionTokens: 5 },
  ...over,
});
const jsonl = (calls: RecordedCall[]) => calls.map((c) => JSON.stringify(c)).join('\n') + '\n';

describe('guard classifier', () => {
  it('reports "not available yet" until src/guard/pipeline.ts exists', async () => {
    if (!existsSync(GUARD_PIPELINE)) expect(await loadGuard()).toBeNull();
    const c = guardClassifier({ load: async () => null });
    await expect(c.prepare(golden)).rejects.toBeInstanceOf(GuardUnavailable);
  });

  it('grid covers τ_r × τ_p × the five confidence floors of docs/08 §3', () => {
    const pts = guardPoints();
    expect(new Set(pts.map((p) => p.tauC))).toEqual(new Set([0.6, 0.65, 0.7, 0.75, 0.8]));
    expect(pts.length).toBe(new Set(pts.map((p) => JSON.stringify(p))).size);
  });

  it('deterministic mode maps the pair decision’s finding to a label and costs nothing', async () => {
    const thresholds = { tauR: 0.35, tauP: 0.4, tauC: 0.7 };
    const c = guardClassifier({ load: fakeGuard(thresholds) });
    expect(c.name).toBe('guard (deterministic)');
    await c.prepare(golden);
    const s = await c.signals(byId('data-001'));
    const t = { tauR: 0, tauP: 0.2, tauC: 0.6 };
    expect(c.decide(s, t)).toBe('CONFLICT'); // rank 1 → norm 1 → fake deterministic CONFLICT
    expect(c.cost!(s, t)).toBe(0);
    // never retrieved → no finding → UNRELATED
    expect(c.decide(await c.signals(byId('sec-008')), t)).toBe('UNRELATED');
    // shipped thresholds object is overridden in place for each grid point
    expect(thresholds).toEqual(guardPoints().at(-1));
  });

  it('recorded mode replays verdicts through the Adjudicator and prices the recorded tokens', async () => {
    const item = byId('data-001');
    const recording = parseRecording(
      jsonl([
        call(item),
        // a recorded null (LLM unavailable on the dev site) is replayed as null, not as a miss
        call(byId('data-002'), { result: null, inputTokens: 0, outputTokens: 0 }),
      ]),
    );
    const c = guardClassifier({ recording, load: fakeGuard() });
    expect(c.name).toBe('guard (recorded LLM)');
    await c.prepare(golden);
    const s = await c.signals(item);
    const lo = { tauR: 0, tauP: 0.2, tauC: 0.6 };
    expect(c.decide(s, lo)).toBe('CONFLICT');
    expect(c.decide(s, { ...lo, tauC: 0.8 })).toBe('CONFLICT');
    // 1000 in × 1 credit/M × $0.10 + 100 out × 5 credits/M × $0.50 = 350 µ$
    expect(callCost(call(item))).toBe(350);
    expect(c.cost!(s, lo)).toBe(350);
    expect(c.describe!(s, lo)).toMatchObject({ verdict: 'CONFLICT', verified: true, calls: 1 });
    // the other top-3 candidates had no recording → counted as misses (adjudicator returned null)
    expect((c.describe!(s, lo) as { misses: number }).misses).toBeGreaterThan(0);
    expect(unrecorded([item, byId('api-001')], recording)).toEqual(['api-001']);
  });

  it('applies τ_c: a recorded CONFLICT below the floor is not a CONFLICT', async () => {
    const item = byId('data-001');
    const low = call(item, {
      result: { ...call(item).result!, verdict: { ...call(item).result!.verdict, confidence: 0.62 } },
    });
    const c = guardClassifier({ recording: parseRecording(jsonl([low])), load: fakeGuard() });
    await c.prepare(golden);
    const s = await c.signals(item);
    expect(c.decide(s, { tauR: 0, tauP: 0.2, tauC: 0.6 })).toBe('CONFLICT');
    expect(c.decide(s, { tauR: 0, tauP: 0.2, tauC: 0.65 })).toBe('RELATED');
  });

  it('plan mode collects each adjudication the grid could ask for once, keyed like a recording', async () => {
    const plan: Plan = new Map();
    const c = guardClassifier({ plan, load: fakeGuard() });
    await c.prepare(golden);
    const item = byId('data-001');
    await c.signals(item);
    const own = [...plan.values()].find((p) => p.decisionKey === decisionKey(item.decision))!;
    expect(own).toMatchObject({ id: 'data-001', pair: true, input: { workItem: { key: null } } });
    expect([...plan.values()].filter((p) => p.pair)).toHaveLength(1);
    expect(plan.size).toBeLessThanOrEqual(MAX_ADJUDICATIONS); // deduplicated across the 100 grid points
    expect(planCostMicroUsd(plan)).toBeGreaterThan(0);
    // a recording made from the plan replays it exactly
    const rec = parseRecording(
      jsonl([...plan.values()].map((p) => ({ ...call(item), id: p.id, decisionKey: p.decisionKey }))),
    );
    expect(unrecorded([item], rec)).toEqual([]);
    expect(() => guardClassifier({ plan, recording: rec })).toThrow(/mutually exclusive/);
  });

  it('a measured cost wins over the token estimate', () => {
    expect(callCost({ ...call(byId('data-001')), costMicroUsd: 42 })).toBe(42);
  });

  it('rejects malformed recordings with the line number', () => {
    const bad = { ...call(byId('data-001')), decisionKey: 'xyz' };
    expect(() => parseRecording(jsonl([call(byId('data-001')), bad]), 'calls.jsonl')).toThrow(/calls\.jsonl:2/);
  });

  it('runs end to end through evaluate with cost per item and compact per-item signals', async () => {
    const subset = ['data-001', 'data-003', 'data-007', 'api-001', 'api-003', 'api-004', 'sec-001', 'sec-006'].map(
      byId,
    );
    const recording = parseRecording(jsonl([call(byId('data-001')), call(byId('sec-001'))]));
    const r = await evaluate(subset, guardClassifier({ recording, load: fakeGuard() }));
    expect(r.classifier).toBe('guard (recorded LLM)');
    expect(r.costMicroUsd!.total).toBeGreaterThan(0);
    expect(r.items[0]!.signals).toHaveProperty('label');
    expect(r.adversarial).toBeNull();
  });
});
