// Pluggable classifiers for the eval runner.
//
// A classifier is split in two so threshold calibration never re-runs expensive work (BM25, recorded or live
// adjudication): `signals` runs once per item and is timed; `decide` maps signals + thresholds to a label and is
// called for every point of the grid. The guard pipeline is the `guard` classifier in ./guard.ts.
import { createHash } from 'node:crypto';
import type { Db } from '../../src/db/db';
import { DecisionsRepo, type DecisionRow } from '../../src/db/decisions';
import { PredicatesRepo } from '../../src/db/predicates';
import { indexDecision } from '../../src/retrieval/indexer';
import { searchDecisions } from '../../src/retrieval/search';
import { createFakeDb } from '../../tests/fakes/sqliteDb';
import { decisionKey, type EnrichmentRecording } from './enrichment';
import type { GoldenItem, Label } from './schema';

export interface Classifier<S = unknown, T = unknown> {
  readonly name: string;
  /** Loads every item's decision as the corpus (every pair's decision competes with all the others). */
  prepare(items: readonly GoldenItem[]): Promise<void>;
  signals(item: GoldenItem): Promise<S>;
  /** Candidate thresholds, given the signals observed on the tuning split. */
  grid(signals: readonly S[]): T[];
  decide(signals: S, thresholds: T): Label;
  /** LLM cost of the item at these thresholds, in micro-USD; absent = the classifier never calls an LLM. */
  cost?(signals: S, thresholds: T): number;
  /** What the report shows per item at the chosen thresholds; default = the raw signals. */
  describe?(signals: S, thresholds: T): unknown;
  /** Pipeline classifiers: where an item was lost, and the false alarms a user sees beyond the labelled pair. */
  diagnose?(signals: S, thresholds: T): Diagnosis;
  /** Thresholds the product ships today (must be a grid point), reported next to the tuned ones. */
  readonly reference?: T;
}

export interface Diagnosis {
  /** the pair's decision is in the top-k retrieval */
  retrieved: boolean;
  /** how the pair's verdict was reached: LLM (verified quotes or not), deterministic fallback, or never judged */
  path: 'verified' | 'llm-unverified' | 'deterministic' | 'not-judged';
  /** CONFLICT findings on other decisions of the shared corpus: counted as CONFLICT false positives */
  unexpectedConflicts: number;
}

/** Same k as the production guard (architecture §5.2). */
export const TOP_K = 8;

export interface Corpus {
  db: Db;
  /** The indexed row of an item's decision. */
  rowOf(d: GoldenItem['decision']): DecisionRow;
}

/** Indexes each distinct decision once (identical decision objects share a row) into a fresh in-memory DB. */
export async function buildCorpus(items: readonly GoldenItem[], enrichment?: EnrichmentRecording): Promise<Corpus> {
  const db = createFakeDb();
  const repo = new DecisionsRepo(db);
  const rows = new Map<string, DecisionRow>();
  for (const { decision: d } of items) {
    const k = JSON.stringify(d);
    if (rows.has(k)) continue;
    // recorded enrichment (title, predicates, search terms) when given; otherwise the statement stands in for the
    // LLM-written title and there are no predicates. Rationale and scope stay the labelled ones.
    const e = enrichment?.get(decisionKey(d));
    const row = await repo.create(
      {
        title: (e?.title ?? d.statement).slice(0, 255),
        searchTerms: e?.searchTerms ?? [],
        statement: d.statement,
        rationale: d.rationale ?? null,
        alternatives: [],
        status: 'ACCEPTED',
        scope: d.scope,
        ownerAccountId: null,
        decidedAt: null,
        confidence: 1,
        contentHash: createHash('sha256').update(k).digest('hex'),
      },
      null,
    );
    if (e) await new PredicatesRepo(db).replaceForDecision(row.id, e.predicates);
    await indexDecision(db, row.id, { force: true });
    rows.set(k, row);
  }
  return {
    db,
    rowOf(d) {
      const row = rows.get(JSON.stringify(d));
      if (!row) throw new Error(`decision not in corpus: ${d.statement.slice(0, 60)}`);
      return row;
    },
  };
}

export const itemText = (item: GoldenItem) => `${item.workItem.summary}\n${item.workItem.description}`;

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

/**
 * Baseline: production BM25 retrieval (src/retrieval as-is) with rank + score thresholds. It has no notion of
 * polarity, so it can only tell "on topic" from "off topic" — the numbers it gets are the floor the guard must beat.
 */
export function retrievalBaseline(
  opts: { enrichment?: EnrichmentRecording } = {},
): Classifier<RetrievalSignals, RetrievalThresholds> {
  let corpus: Corpus;
  return {
    name: 'retrieval-baseline',
    async prepare(items) {
      corpus = await buildCorpus(items, opts.enrichment);
    },
    async signals(item) {
      const hits = await searchDecisions(corpus.db, {
        text: itemText(item),
        scope: { project: item.workItem.project },
        limit: TOP_K,
      });
      const i = hits.findIndex((h) => h.decision.id === corpus.rowOf(item.decision).id);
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
