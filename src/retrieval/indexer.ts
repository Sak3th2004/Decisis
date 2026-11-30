import type { GuardPredicate } from '../contracts';
import { chunk, num, placeholders, type Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
import { PredicatesRepo } from '../db/predicates';
import { FIELDS, termFrequencies, type CorpusStats, type Field, type FieldLengths } from './bm25';
import { tokenize } from './tokenizer';

const BATCH_ROWS = 200;
const SMALLINT_MAX = 32767;
const cap = (n: number) => Math.min(n, SMALLINT_MAX);

export interface IndexableDecision {
  title: string;
  statement: string;
  rationale: string | null;
  predicates: readonly Pick<GuardPredicate, 'subject' | 'subjectTerms' | 'actionTerms'>[];
  searchTerms?: readonly string[];
}

/** Pure: per-field term frequencies and field lengths (in tokens) of one decision. */
export function buildPostings(d: IndexableDecision): {
  postings: { term: string; field: Field; tf: number }[];
  lens: FieldLengths;
} {
  const text: Record<Field, string> = {
    title: d.title,
    statement: d.statement,
    predicate: d.predicates.flatMap((p) => [p.subject, ...p.subjectTerms, ...p.actionTerms]).join(' '),
    rationale: d.rationale ?? '',
    keywords: (d.searchTerms ?? []).join(' '),
  };
  const postings: { term: string; field: Field; tf: number }[] = [];
  const lens = {} as FieldLengths;
  for (const field of FIELDS) {
    const tokens = tokenize(text[field]);
    lens[field] = cap(tokens.length);
    for (const [term, tf] of termFrequencies(tokens)) postings.push({ term, field, tf: cap(tf) });
  }
  return { postings, lens };
}

export async function readCorpusStats(db: Db): Promise<CorpusStats> {
  const rows = await db.query<{ k: string; v: unknown }>('SELECT k, v FROM corpus_stats');
  const kv = new Map(rows.map((r) => [r.k, num(r.v)]));
  return {
    n: kv.get('N') ?? 0,
    avgLen: Object.fromEntries(FIELDS.map((f) => [f, kv.get(`avg_${f}`) ?? 0])) as FieldLengths,
  };
}

/** Recomputes N and average field lengths from doc_stats (exact, so concurrent indexers cannot drift it). */
export async function refreshCorpusStats(db: Db): Promise<CorpusStats> {
  const [r] = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS n, SUM(len_title) AS title, SUM(len_statement) AS statement, SUM(len_predicate) AS predicate, SUM(len_rationale) AS rationale, SUM(len_keywords) AS keywords FROM doc_stats',
  );
  const n = num(r?.n);
  const avgLen = Object.fromEntries(FIELDS.map((f) => [f, n ? num(r?.[f]) / n : 0])) as FieldLengths;
  const kv: [string, number][] = [['N', n], ...FIELDS.map((f): [string, number] => [`avg_${f}`, avgLen[f]])];
  await db.exec(`REPLACE INTO corpus_stats (k, v) VALUES ${kv.map(() => '(?, ?)').join(', ')}`, kv.flat());
  return { n, avgLen };
}

export type IndexResult =
  | { status: 'indexed'; version: number; postings: number }
  | { status: 'skipped'; version: number }
  | { status: 'missing' };

/**
 * (Re)builds one decision's postings from its stored state: delete then insert in batches, then doc_stats and
 * corpus_stats. Skips when doc_stats already holds this version (duplicate queue deliveries); pass `force`
 * after changing predicates without a version bump. If the decision changes while we write, it rebuilds again.
 */
export async function indexDecision(db: Db, decisionId: string, opts: { force?: boolean } = {}): Promise<IndexResult> {
  const decisions = new DecisionsRepo(db);
  let force = opts.force ?? false;
  let result: IndexResult = { status: 'missing' };
  for (let attempt = 0; attempt < 3; attempt++) {
    const d = await decisions.getById(decisionId);
    if (!d) return { status: 'missing' };
    if (!force) {
      const [s] = await db.query<{ v: unknown }>('SELECT indexed_version AS v FROM doc_stats WHERE decision_id = ?', [
        decisionId,
      ]);
      if (s && num(s.v) >= d.version) return { status: 'skipped', version: d.version };
    }
    const predicates = await new PredicatesRepo(db).listByDecision(decisionId);
    const { postings, lens } = buildPostings({ ...d, predicates });

    await db.exec('DELETE FROM term_postings WHERE decision_id = ?', [decisionId]);
    for (const rows of chunk(postings, BATCH_ROWS)) {
      await db.exec(
        `REPLACE INTO term_postings (term, decision_id, field, tf) VALUES ${rows.map(() => `(${placeholders(4)})`).join(', ')}`,
        rows.flatMap((p) => [p.term, decisionId, p.field, p.tf]),
      );
    }
    await db.exec(
      'REPLACE INTO doc_stats (decision_id, len_title, len_statement, len_predicate, len_rationale, len_keywords, indexed_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [decisionId, lens.title, lens.statement, lens.predicate, lens.rationale, lens.keywords, d.version],
    );
    await refreshCorpusStats(db);
    result = { status: 'indexed', version: d.version, postings: postings.length };

    const now = await decisions.getById(decisionId);
    if (!now || now.version === d.version) return result;
    force = true; // a newer version landed while we wrote; our postings may be stale
  }
  return result;
}
