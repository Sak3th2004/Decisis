// Guard thresholds (architecture §5.2). Initial values, chosen by reasoning and a deterministic run over the
// golden set v1; the eval calibration (docs/08 §3) owns them from here and records the report hash next to them.

export const THRESHOLDS = {
  /** Retrieval depth (k) for the guard. */
  topK: 8,
  /** τ_r: minimum BM25 score relative to the best hit of the same query (0..1). */
  retrievalMin: 0.25,
  /** Prefilter fusion weights: pre = bm25 · bm25Norm + predicate · tension. */
  weights: { bm25: 0.6, predicate: 0.4 },
  /** τ_p: minimum prefilter score for a candidate to be adjudicated (or judged deterministically). */
  prefilterMin: 0.45,
  /** τ_c: a verified LLM CONFLICT needs at least this confidence; below it the finding is RELATED. */
  conflictConfidence: 0.7,
  /** Deterministic fallback (LLM off/over budget/timed out): CONFLICT needs this predicate tension ... */
  deterministicTension: 1.0,
  /** ... and the decision must be at least this close to the best retrieval hit. */
  deterministicMinBm25: 0.5,
  /** Adjudications per run: persist (issue events) and dry run (Rovo / MCP, ≤ 8 s). */
  maxAdjudications: { persist: 3, dryRun: 2 },
  /** Total adjudication time per run, ms (the consumer has 300 s; actions have 8 s overall). */
  budgetMs: { persist: 60_000, dryRun: 5_000 },
  /** Cap per single adjudication call, ms. */
  perCallMs: 20_000,
  /** Work item text is cut to this many characters before hashing and matching. */
  textMaxChars: 3000,
} as const;

export type Thresholds = typeof THRESHOLDS;
