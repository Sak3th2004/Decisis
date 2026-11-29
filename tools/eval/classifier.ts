// Pluggable classifiers for the eval runner.
//
// A classifier is split in two so threshold calibration never re-runs expensive work (BM25 now, Forge LLM
// adjudication later): `signals` runs once per item and is timed; `decide` maps signals + thresholds to a label
// and is called for every point of the grid. The guard pipeline plugs in next sprint as another Classifier whose
// signals are {bm25Norm, predicate, fused, llm verdict/confidence (recorded or live)} and whose thresholds are
// {τ_r, τ_p, confidence} — see docs/08 §3.
import { createHash } from 'node:crypto';
import type { Db } from '../../src/db/db';
import { DecisionsRepo } from '../../src/db/decisions';
import { indexDecision } from '../../src/retrieval/indexer';
import { searchDecisions } from '../../src/retrieval/search';
import { createFakeDb } from '../../tests/fakes/sqliteDb';
import type { GoldenItem, Label } from './schema';

export interface Classifier<S = unknown, T = unknown> {
  readonly name: string;
  /** Loads the whole golden set as the decision corpus (every pair's decision competes with all the others). */
  prepare(items: readonly GoldenItem[]): Promise<void>;
  signals(item: GoldenItem): Promise<S>;
  /** Candidate thresholds, given the signals observed on the tuning split. */
  grid(signals: readonly S[]): T[];
  decide(signals: S, thresholds: T): Label;
}

export interface RetrievalSignals {
  /** 1-based rank of the pair's decision in the top-k, null when not retrieved */
  rank: number | null;
  /** BM25 score of the pair's decision (0 when not retrieved) */
  score: number;
  matchedTerms: string[];
}

export interface RetrievalThresholds {
  /** CONFLICT needs rank ≤ maxRank and score ≥ conflictScore */
  maxRank: number;
  conflictScore: number;
  /** otherwise RELATED when score ≥ relatedScore */
  relatedScore: number;
}

/** Same k as the production guard (architecture §5.2). */
export const TOP_K = 8;
const key = (d: GoldenItem['decision']) => JSON.stringify([d.statement, d.scope]);

/**
 * Baseline: production BM25 retrieval (src/retrieval as-is) with rank + score thresholds. It has no notion of
 * polarity, so it can only tell "on topic" from "off topic" — the numbers it gets are the floor the guard must beat.
 */
export function retrievalBaseline(): Classifier<RetrievalSignals, RetrievalThresholds> {
  let db: Db;
  const ids = new Map<string, string>();
  return {
    name: 'retrieval-baseline',
    async prepare(items) {
      db = createFakeDb();
      const repo = new DecisionsRepo(db);
      for (const { decision: d } of items) {
        if (ids.has(key(d))) continue;
        const row = await repo.create(
          {
            // no enrichment offline: the statement stands in for the LLM-written title, and there are no predicates
            title: d.statement.slice(0, 255),
            statement: d.statement,
            rationale: d.rationale ?? null,
            alternatives: [],
            status: 'ACCEPTED',
            scope: d.scope,
            ownerAccountId: null,
            decidedAt: null,
            confidence: 1,
            contentHash: createHash('sha256').update(d.statement).digest('hex'),
          },
          null,
        );
        await indexDecision(db, row.id);
        ids.set(key(d), row.id);
      }
    },
    async signals(item) {
      const hits = await searchDecisions(db, {
        text: `${item.workItem.summary}\n${item.workItem.description}`,
        scope: { project: item.workItem.project },
        limit: TOP_K,
      });
      const i = hits.findIndex((h) => h.decision.id === ids.get(key(item.decision)));
      const hit = hits[i];
      return { rank: hit ? i + 1 : null, score: hit?.score ?? 0, matchedTerms: hit?.matchedTerms ?? [] };
    },
    grid(signals) {
      const scores = [...new Set(signals.map((s) => s.score).filter((s) => s > 0))].sort((a, b) => a - b);
      const cuts = [...scores, Infinity];
      const out: RetrievalThresholds[] = [];
      for (const maxRank of [1, 2, 3, TOP_K])
        for (const conflictScore of cuts)
          for (const relatedScore of cuts.filter((c) => c <= conflictScore))
            out.push({ maxRank, conflictScore, relatedScore });
      return out;
    },
    decide(s, t) {
      if (s.rank === null) return 'UNRELATED';
      if (s.rank <= t.maxRank && s.score >= t.conflictScore) return 'CONFLICT';
      return s.score >= t.relatedScore ? 'RELATED' : 'UNRELATED';
    },
  };
}

export const CLASSIFIERS: Record<string, () => Classifier> = {
  'retrieval-baseline': retrievalBaseline as () => Classifier,
};
