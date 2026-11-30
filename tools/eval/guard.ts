// The one adapter between the eval and the guard pipeline (src/guard, SA-05). Everything that depends on the exact
// shape of runGuard lives here, so a signature change is a one-file fix.
//
// Modes: deterministic (adjudicator = null, what the guard does when the LLM is off or the budget is spent) and
// recorded (`--recorded <file>`: LLM verdicts captured once on the dev site, replayed through the Adjudicator
// interface of src/contracts/guard.ts, so calibration costs nothing after the first recording).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { AdjudicationInput, Adjudicator, AdjudicationResult, Verdict } from '../../src/contracts/guard';
import { Finding } from '../../src/contracts/guard';
import { LlmVerdict } from '../../src/contracts/llm';
import type { Db } from '../../src/db/db';
import { ADJUDICATE_MAX_OUTPUT_TOKENS, buildAdjudicatePrompt } from '../../src/intelligence/prompts/adjudicate';
import { FALLBACK_PRICING, costMicroUsd } from '../../src/intelligence/spend';
import { buildCorpus, itemText, type Classifier, type Corpus } from './classifier';
import type { GoldenItem, Label } from './schema';

export const GUARD_PIPELINE = fileURLToPath(new URL('../../src/guard/pipeline.ts', import.meta.url));
export const GUARD_THRESHOLDS = fileURLToPath(new URL('../../src/guard/thresholds.ts', import.meta.url));

export interface GuardThresholds {
  /** retrieval floor on BM25 normalised to the top hit (0..1) */
  tauR: number;
  /** fused prefilter floor (0.6·bm25Norm + 0.4·tension) for adjudication */
  tauP: number;
  /** minimum adjudication confidence for CONFLICT */
  tauC: number;
}

/** docs/08 §3: confidence ∈ {0.6 … 0.8}; τ_r and τ_p over the useful part of their 0..1 range. */
export const GUARD_GRID = {
  tauR: [0, 0.2, 0.35, 0.5],
  tauP: [0.2, 0.3, 0.4, 0.5, 0.6],
  tauC: [0.6, 0.65, 0.7, 0.75, 0.8],
} as const;
/** Production adjudicates the top 3 candidates (architecture §5.2). */
export const MAX_ADJUDICATIONS = 3;

export interface GuardDeps {
  db: Db;
  adjudicator: Adjudicator | null;
  thresholds: GuardThresholds;
}
export interface GuardInput {
  issueKey: string | null;
  text: string;
  project?: string;
  labels?: string[];
}
export type RunGuard = (
  deps: GuardDeps,
  input: GuardInput,
  opts: { mode: 'dryRun'; maxAdjudications: number },
) => Promise<unknown>;
export interface GuardModule {
  runGuard: RunGuard;
  /** Exported thresholds object of src/guard/thresholds.ts, overridden in place when it is mutable. */
  thresholds?: object;
}

export class GuardUnavailable extends Error {
  constructor() {
    super('guard not available yet: src/guard/pipeline.ts is not on this branch (SA-05). Nothing was evaluated.');
  }
}

/** Imports the guard only when its file exists, so this tool compiles and runs before the guard merges. */
export async function loadGuard(): Promise<GuardModule | null> {
  if (!existsSync(GUARD_PIPELINE)) return null;
  const mod = (await import(pathToFileURL(GUARD_PIPELINE).href)) as { runGuard?: unknown };
  if (typeof mod.runGuard !== 'function') throw new Error(`${GUARD_PIPELINE} does not export runGuard`);
  const th = existsSync(GUARD_THRESHOLDS)
    ? ((await import(pathToFileURL(GUARD_THRESHOLDS).href)) as { THRESHOLDS?: unknown }).THRESHOLDS
    : undefined;
  return { runGuard: mod.runGuard as RunGuard, thresholds: typeof th === 'object' && th !== null ? th : undefined };
}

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
  /** true when this is the item's own (labelled) decision: the only calls that can change a metric */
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
  /** recorded calls replayed for this item at these thresholds */
  calls: number;
  /** adjudications the guard asked for that the recording does not hold (they returned null = LLM unavailable) */
  misses: number;
  costMicroUsd: number;
}
export type GuardSignals = Record<string, GuardPoint>;

const pointKey = (t: GuardThresholds) => `${t.tauR}/${t.tauP}/${t.tauC}`;
const LABEL_OF: Record<Verdict, Label> = {
  CONFLICT: 'CONFLICT',
  RELATED: 'RELATED',
  ALIGNED: 'RELATED',
  UNRELATED: 'UNRELATED',
};
const FindingSignals = Finding.pick({ decisionId: true, verdict: true, confidence: true, verified: true });
const findingsOf = (r: unknown): z.infer<typeof FindingSignals>[] =>
  z.array(FindingSignals).parse(Array.isArray(r) ? r : ((r as { findings?: unknown } | null)?.findings ?? []));

export function guardPoints(): GuardThresholds[] {
  return GUARD_GRID.tauR.flatMap((tauR) =>
    GUARD_GRID.tauP.flatMap((tauP) => GUARD_GRID.tauC.map((tauC) => ({ tauR, tauP, tauC }))),
  );
}

/**
 * The production guard in dry-run mode over the in-memory corpus. runGuard is called once per grid point per item
 * (no LLM spend: deterministic or recorded), and `decide` just reads the label back.
 */
export function guardClassifier(
  opts: {
    recording?: Recording;
    /** collect every adjudication the guard asks for over the whole grid (answering null) instead of replaying */
    plan?: Plan;
    load?: () => Promise<GuardModule | null>;
  } = {},
): Classifier<GuardSignals, GuardThresholds> {
  const { recording, plan, load = loadGuard } = opts;
  if (recording && plan) throw new Error('recording and plan are mutually exclusive');
  let guard: GuardModule;
  let corpus: Corpus;
  let current!: GoldenItem; // the item whose runGuard call is in flight (calls are sequential)
  let used = new Map<string, RecordedCall | null>();
  const adjudicator: Adjudicator | null =
    recording || plan
      ? async (input) => {
          const dk = decisionKey(input.decision);
          const k = recKey(current.id, dk);
          if (plan) {
            plan.set(k, { id: current.id, decisionKey: dk, pair: dk === decisionKey(current.decision), input });
            return null;
          }
          const rec = recording!.get(k);
          used.set(k, rec ?? null);
          return (rec?.result ?? null) as AdjudicationResult | null;
        }
      : null;

  return {
    name: recording ? 'guard (recorded LLM)' : plan ? 'guard (planning a recording)' : 'guard (deterministic)',
    async prepare(items) {
      const g = await load();
      if (!g) throw new GuardUnavailable();
      guard = g;
      corpus = await buildCorpus(items);
    },
    async signals(item) {
      const ref = corpus.rowOf(item.decision).ref;
      const out: GuardSignals = {};
      for (const t of guardPoints()) {
        // shortcut: assumes thresholds.ts exports a mutable THRESHOLDS {tauR,tauP,tauC}; reconcile at integration
        if (guard.thresholds && !Object.isFrozen(guard.thresholds)) Object.assign(guard.thresholds, t);
        current = item;
        used = new Map();
        const res = await guard.runGuard(
          { db: corpus.db, adjudicator, thresholds: t },
          { issueKey: null, text: itemText(item), project: item.workItem.project },
          { mode: 'dryRun', maxAdjudications: MAX_ADJUDICATIONS },
        );
        const f = findingsOf(res).find((x) => x.decisionId === ref);
        const calls = [...used.values()].filter((c): c is RecordedCall => c !== null);
        out[pointKey(t)] = {
          label: f ? LABEL_OF[f.verdict] : 'UNRELATED',
          verdict: f?.verdict ?? null,
          confidence: f?.confidence ?? null,
          verified: f?.verified ?? null,
          calls: calls.length,
          misses: used.size - calls.length,
          costMicroUsd: calls.reduce((s, c) => s + callCost(c), 0),
        };
      }
      return out;
    },
    grid: () => guardPoints(),
    decide: (s, t) => s[pointKey(t)]!.label,
    cost: (s, t) => s[pointKey(t)]!.costMicroUsd,
    describe: (s, t) => s[pointKey(t)],
  };
}

/** Items in `items` that have no recorded call at all, so a recording's coverage is visible before calibrating. */
export const unrecorded = (items: readonly GoldenItem[], recording: Recording) => {
  const ids = new Set([...recording.values()].map((c) => c.id));
  return items.filter((i) => !ids.has(i.id)).map((i) => i.id);
};
