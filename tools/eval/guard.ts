// The one adapter between the eval and the guard pipeline (src/guard, SA-05). Everything that depends on the exact
// shape of runGuard lives here, so a signature change is a one-file fix (and fails tests/unit/eval/guard.test.ts).
//
// Modes: deterministic (adjudicate = null, what the guard does when the LLM is off or the budget is spent) and
// recorded (`--recorded <file>`: LLM verdicts captured once on the dev site, replayed through the Adjudicator
// interface of src/contracts/guard.ts, so calibration costs nothing after the first recording).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AdjudicationInput, Adjudicator, AdjudicationResult, Verdict } from '../../src/contracts/guard';
import { LlmVerdict } from '../../src/contracts/llm';
import { runGuard } from '../../src/guard/pipeline';
import { THRESHOLDS, type Thresholds } from '../../src/guard/thresholds';
import { ADJUDICATE_MAX_OUTPUT_TOKENS, buildAdjudicatePrompt } from '../../src/intelligence/prompts/adjudicate';
import { FALLBACK_PRICING, costMicroUsd } from '../../src/intelligence/spend';
import { searchDecisions } from '../../src/retrieval/search';
import { buildCorpus, itemText, type Classifier, type Corpus, type Diagnosis } from './classifier';
import type { GoldenItem, Label } from './schema';

/** The calibrated subset of src/guard/thresholds.ts, under the docs/08 §3 names. */
export interface GuardThresholds {
  /** τ_r = THRESHOLDS.retrievalMin: BM25 relative to the top hit (0..1) */
  tauR: number;
  /** τ_p = THRESHOLDS.prefilterMin: fused prefilter (bm25 · bm25Norm + predicate · tension) */
  tauP: number;
  /** τ_c = THRESHOLDS.conflictConfidence: minimum verified LLM confidence for CONFLICT */
  tauC: number;
}

/** The real thresholds with only the calibrated fields overridden. */
export const toThresholds = (p: GuardThresholds): Thresholds =>
  ({ ...THRESHOLDS, retrievalMin: p.tauR, prefilterMin: p.tauP, conflictConfidence: p.tauC }) as Thresholds;

/** What production ships today; always a grid point so the report shows it next to the tuned point. */
export const SHIPPED: GuardThresholds = {
  tauR: THRESHOLDS.retrievalMin,
  tauP: THRESHOLDS.prefilterMin,
  tauC: THRESHOLDS.conflictConfidence,
};

/** docs/08 §3: confidence ∈ {0.6 … 0.8}; τ_r and τ_p over the useful part of their 0..1 range, plus SHIPPED. */
export const GUARD_GRID = {
  tauR: [0, 0.2, 0.25, 0.35, 0.5],
  tauP: [0.2, 0.3, 0.4, 0.45, 0.5, 0.6],
  tauC: [0.6, 0.65, 0.7, 0.75, 0.8],
} as const;
/** Issue events (persist mode) adjudicate the top 3; the eval runs dry but with the same cap and budget. */
export const MAX_ADJUDICATIONS = THRESHOLDS.maxAdjudications.persist;

// ---------- recorded adjudications ----------

/** Key of a decision in a recording: sha256(statement + "\n" + rationale), first 16 hex chars. */
export const decisionKey = (d: { statement: string; rationale?: string | null }) =>
  createHash('sha256')
    .update(`${d.statement}\n${d.rationale ?? ''}`)
    .digest('hex')
    .slice(0, 16);

/** One recorded Adjudicator call. `result: null` records that the real adjudicator returned null. */
export const RecordedCall = z.strictObject({
  /** golden or adversarial item id */
  id: z.string(),
  decisionKey: z.string().regex(/^[0-9a-f]{16}$/),
  result: z
    .strictObject({ verdict: LlmVerdict, verified: z.boolean(), model: z.string(), escalated: z.boolean() })
    .nullable(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  /** credit rates of the model used, from the live list() response; absent → the fail-safe fallback rates */
  pricing: z
    .strictObject({ inputCreditsPerMillionTokens: z.number(), outputCreditsPerMillionTokens: z.number() })
    .optional(),
  /** measured cost (e.g. the spend-ledger delta around the call); wins over the token-based estimate */
  costMicroUsd: z.number().int().nonnegative().optional(),
});
export type RecordedCall = z.infer<typeof RecordedCall>;
export type Recording = Map<string, RecordedCall>;

const recKey = (id: string, dk: string) => `${id}:${dk}`;

export function parseRecording(jsonl: string, where = 'recording'): Recording {
  const out: Recording = new Map();
  jsonl.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    const r = RecordedCall.safeParse(JSON.parse(line));
    if (!r.success) throw new Error(`${where}:${i + 1}: ${z.prettifyError(r.error)}`);
    out.set(recKey(r.data.id, r.data.decisionKey), r.data);
  });
  return out;
}
export const loadRecording = (file: string) => parseRecording(readFileSync(file, 'utf8'), file);

export const callCost = (c: RecordedCall) =>
  c.costMicroUsd ?? costMicroUsd(c.pricing ?? FALLBACK_PRICING, c.inputTokens, c.outputTokens);

/** One adjudication the guard would ask for: the input the dev-site recorder sends to the real adjudicator. */
export interface PlannedCall {
  id: string;
  decisionKey: string;
  /** true for the item's own (labelled) decision; the others only move the unexpected-conflict count */
  pair: boolean;
  input: AdjudicationInput;
}
export type Plan = Map<string, PlannedCall>;

/**
 * Upper-bound spend for recording a plan without escalation: the real prompt at ~4 chars/token, the full output
 * allowance, at the fallback (most expensive published) credit rates.
 */
export function planCostMicroUsd(plan: Plan): number {
  let total = 0;
  for (const { input } of plan.values()) {
    const p = buildAdjudicatePrompt(input);
    total += costMicroUsd(
      FALLBACK_PRICING,
      Math.ceil((p.system.length + p.user.length) / 4),
      ADJUDICATE_MAX_OUTPUT_TOKENS,
    );
  }
  return total;
}

// ---------- classifier ----------

export interface GuardPoint {
  label: Label;
  verdict: Verdict | null;
  confidence: number | null;
  verified: boolean | null;
  /** how the pair's verdict was reached */
  path: Diagnosis['path'];
  /** refs of OTHER corpus decisions the guard raised a CONFLICT on: a user sees each one as a false alarm */
  unexpectedConflicts: string[];
  /** recorded calls replayed for this item at these thresholds */
  calls: number;
  /** adjudications the guard asked for that the recording does not hold (they returned null = LLM unavailable) */
  misses: number;
  costMicroUsd: number;
}
export interface GuardSignals {
  /** the pair's decision is in the guard's top-k retrieval (threshold independent) */
  retrieved: boolean;
  points: Record<string, GuardPoint>;
}

const pointKey = (t: GuardThresholds) => `${t.tauR}/${t.tauP}/${t.tauC}`;
const LABEL_OF: Record<Verdict, Label> = {
  CONFLICT: 'CONFLICT',
  RELATED: 'RELATED',
  ALIGNED: 'RELATED',
  UNRELATED: 'UNRELATED',
};

export function guardPoints(): GuardThresholds[] {
  return GUARD_GRID.tauR.flatMap((tauR) =>
    GUARD_GRID.tauP.flatMap((tauP) => GUARD_GRID.tauC.map((tauC) => ({ tauR, tauP, tauC }))),
  );
}

/**
 * The real runGuard (src/guard/pipeline.ts) in dry-run mode over the in-memory corpus, called once per grid point
 * per item (no LLM spend: deterministic or recorded); `decide` just reads the label back.
 */
export function guardClassifier(
  opts: {
    recording?: Recording;
    /** collect every adjudication the guard asks for over the whole grid (answering null) instead of replaying */
    plan?: Plan;
  } = {},
): Classifier<GuardSignals, GuardThresholds> {
  const { recording, plan } = opts;
  if (recording && plan) throw new Error('recording and plan are mutually exclusive');
  let corpus: Corpus;
  let current!: GoldenItem; // the item whose runGuard call is in flight (calls are sequential)
  let used = new Map<string, RecordedCall | null>(); // decisionKey → replayed call, for the run in flight
  const adjudicate: Adjudicator | null =
    recording || plan
      ? async (input) => {
          const dk = decisionKey(input.decision);
          const k = recKey(current.id, dk);
          if (plan) plan.set(k, { id: current.id, decisionKey: dk, pair: dk === decisionKey(current.decision), input });
          const rec = recording?.get(k) ?? null;
          used.set(dk, rec);
          return (rec?.result ?? null) as AdjudicationResult | null;
        }
      : null;

  return {
    name: recording ? 'guard (recorded LLM)' : plan ? 'guard (planning a recording)' : 'guard (deterministic)',
    reference: SHIPPED,
    async prepare(items) {
      corpus = await buildCorpus(items);
    },
    async signals(item) {
      const pair = corpus.rowOf(item.decision);
      const pairKey = decisionKey(item.decision);
      const text = itemText(item);
      // same retrieval call as runGuard's first step, so a miss there is reported apart from the later stages
      const hits = await searchDecisions(corpus.db, {
        text: text.slice(0, THRESHOLDS.textMaxChars),
        statuses: ['ACCEPTED'],
        scope: { project: item.workItem.project, labels: [] },
        limit: THRESHOLDS.topK,
      });
      const out: GuardSignals = { retrieved: hits.some((h) => h.decision.id === pair.id), points: {} };
      for (const t of guardPoints()) {
        // τ_c only reaches the LLM verdict fusion, so without an adjudicator its runs are identical
        const same = adjudicate ? undefined : out.points[pointKey({ ...t, tauC: GUARD_GRID.tauC[0] })];
        if (same) {
          out.points[pointKey(t)] = same;
          continue;
        }
        current = item;
        used = new Map();
        const res = await runGuard(
          { db: corpus.db, adjudicate, thresholds: toThresholds(t) },
          { issueKey: null, text, project: item.workItem.project },
          { mode: 'dryRun', maxAdjudications: MAX_ADJUDICATIONS, budgetMs: THRESHOLDS.budgetMs.persist },
        );
        const f = res.findings.find((x) => x.decisionId === pair.ref);
        const llm = used.get(pairKey)?.result;
        const calls = [...used.values()].filter((c): c is RecordedCall => c !== null);
        out.points[pointKey(t)] = {
          label: f ? LABEL_OF[f.verdict] : 'UNRELATED',
          verdict: f?.verdict ?? null,
          confidence: f?.confidence ?? null,
          verified: f?.verified ?? null,
          path: llm ? (llm.verified ? 'verified' : 'llm-unverified') : f ? 'deterministic' : 'not-judged',
          unexpectedConflicts: res.findings
            .filter((x) => x.verdict === 'CONFLICT' && x.decisionId !== pair.ref)
            .map((x) => x.decisionId),
          calls: calls.length,
          misses: used.size - calls.length,
          costMicroUsd: calls.reduce((s, c) => s + callCost(c), 0),
        };
      }
      return out;
    },
    grid: () => guardPoints(),
    decide: (s, t) => s.points[pointKey(t)]!.label,
    diagnose: (s, t) => {
      const p = s.points[pointKey(t)]!;
      return { retrieved: s.retrieved, path: p.path, unexpectedConflicts: p.unexpectedConflicts.length };
    },
    cost: (s, t) => s.points[pointKey(t)]!.costMicroUsd,
    describe: (s, t) => ({ retrieved: s.retrieved, ...s.points[pointKey(t)] }),
  };
}

/** Items in `items` that have no recorded call at all, so a recording's coverage is visible before calibrating. */
export const unrecorded = (items: readonly GoldenItem[], recording: Recording) => {
  const ids = new Set([...recording.values()].map((c) => c.id));
  return items.filter((i) => !ids.has(i.id)).map((i) => i.id);
};
