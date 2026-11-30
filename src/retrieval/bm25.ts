// BM25F-style scoring: BM25 per field, weighted and summed. Pure: no Forge imports.

export const FIELDS = ['title', 'statement', 'predicate', 'rationale', 'keywords'] as const;
export type Field = (typeof FIELDS)[number];
export type FieldLengths = Record<Field, number>;

// keywords = enrichment-written expansion vocabulary: below the decision's own words so it widens recall without
// outranking what the decision actually says
export const FIELD_WEIGHTS: Readonly<FieldLengths> = {
  title: 1.5,
  statement: 2.0,
  predicate: 2.0,
  rationale: 0.5,
  keywords: 1.0,
};
export const K1 = 1.2;
export const B = 0.75;

export interface Posting {
  term: string;
  decisionId: string;
  field: Field;
  tf: number;
}

export interface CorpusStats {
  /** number of indexed decisions */
  n: number;
  avgLen: FieldLengths;
}

export interface Scored {
  decisionId: string;
  score: number;
  /** query terms that matched, for explanations */
  terms: string[];
}

/** Robertson–Spärck Jones IDF with the +1 that keeps it positive. */
export const idf = (n: number, df: number): number => Math.log(1 + (n - df + 0.5) / (df + 0.5));

/**
 * Scores every decision that has at least one posting. `postings` must be all postings of the query terms
 * (document frequency is derived from them). Sorted by score desc, then decision id asc for a stable order.
 */
export function score(
  postings: readonly Posting[],
  docLens: ReadonlyMap<string, FieldLengths>,
  corpus: CorpusStats,
): Scored[] {
  const docsByTerm = new Map<string, Set<string>>();
  for (const p of postings) {
    const s = docsByTerm.get(p.term) ?? new Set<string>();
    s.add(p.decisionId);
    docsByTerm.set(p.term, s);
  }
  const out = new Map<string, Scored>();
  for (const p of postings) out.set(p.decisionId, { decisionId: p.decisionId, score: 0, terms: [] });
  // stale corpus stats must not make df > N (negative idf)
  const n = Math.max(corpus.n, out.size, 1);
  for (const p of postings) {
    const len = docLens.get(p.decisionId)?.[p.field] ?? 0;
    const avg = corpus.avgLen[p.field] || 1;
    const tfNorm = (p.tf * (K1 + 1)) / (p.tf + K1 * (1 - B + (B * len) / avg));
    const s = FIELD_WEIGHTS[p.field] * idf(n, docsByTerm.get(p.term)!.size) * tfNorm;
    const cur = out.get(p.decisionId)!;
    cur.score += s;
    if (!cur.terms.includes(p.term)) cur.terms.push(p.term);
  }
  return [...out.values()].sort((a, b) => b.score - a.score || (a.decisionId < b.decisionId ? -1 : 1));
}

/** Term frequencies of one field's tokens. */
export function termFrequencies(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  return tf;
}
