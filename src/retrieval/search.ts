import type { DecisionStatus } from '../contracts';
import { chunk, num, placeholders, type Db } from '../db/db';
import { DecisionsRepo, type DecisionRow } from '../db/decisions';
import { FIELDS, score, type Field, type FieldLengths, type Posting } from './bm25';
import { readCorpusStats } from './indexer';
import { appliesTo, type ScopeFilter } from './scope';
import { tokenize } from './tokenizer';

export const MAX_QUERY_TERMS = 64;

export interface SearchQuery {
  text: string;
  /** Default: ACCEPTED only. */
  statuses?: readonly DecisionStatus[];
  scope?: ScopeFilter;
  /** Default 8, max 50. */
  limit?: number;
}

export interface SearchHit {
  decision: DecisionRow;
  score: number;
  /** stemmed query terms that matched, for explanations */
  matchedTerms: string[];
}

const isField = (f: unknown): f is Field => FIELDS.includes(f as Field);

/** BM25 over title/statement/predicate/rationale, then status and scope filters; best first, ties by id. */
export async function searchDecisions(db: Db, q: SearchQuery): Promise<SearchHit[]> {
  const terms = [...new Set(tokenize(q.text))].slice(0, MAX_QUERY_TERMS);
  if (terms.length === 0) return [];
  const corpus = await readCorpusStats(db);
  if (corpus.n === 0) return [];

  const rows = await db.query<Record<string, unknown>>(
    `SELECT term, decision_id, field, tf FROM term_postings WHERE term IN (${placeholders(terms.length)})`,
    terms,
  );
  const postings: Posting[] = rows
    .filter((r) => isField(r.field))
    .map((r) => ({ term: String(r.term), decisionId: String(r.decision_id), field: r.field as Field, tf: num(r.tf) }));

  const docLens = new Map<string, FieldLengths>();
  for (const ids of chunk([...new Set(postings.map((p) => p.decisionId))], 500)) {
    const stats = await db.query<Record<string, unknown>>(
      `SELECT * FROM doc_stats WHERE decision_id IN (${placeholders(ids.length)})`,
      ids,
    );
    for (const s of stats) {
      docLens.set(String(s.decision_id), {
        title: num(s.len_title),
        statement: num(s.len_statement),
        predicate: num(s.len_predicate),
        rationale: num(s.len_rationale),
        keywords: num(s.len_keywords),
      });
    }
  }

  const statuses = new Set<DecisionStatus>(q.statuses ?? ['ACCEPTED']);
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 8), 1), 50);
  const repo = new DecisionsRepo(db);
  const hits: SearchHit[] = [];
  for (const batch of chunk(score(postings, docLens, corpus), 100)) {
    const byId = new Map((await repo.getByIds(batch.map((s) => s.decisionId))).map((d) => [d.id, d]));
    for (const s of batch) {
      const d = byId.get(s.decisionId);
      if (!d || !statuses.has(d.status) || !appliesTo(d.scope, q.scope ?? {})) continue;
      hits.push({ decision: d, score: s.score, matchedTerms: s.terms });
      if (hits.length === limit) return hits;
    }
  }
  return hits;
}
