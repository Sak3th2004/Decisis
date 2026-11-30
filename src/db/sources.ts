import { DecisionSource, SourceType } from '../contracts';
import { uuidv7 } from '../platform/ids';
import { chunk, fromSqlDate, fromSqlDateOrNull, isDuplicateKey, placeholders, toSqlDate, type Db } from './db';

export interface SourceRow extends DecisionSource {
  id: string;
  decisionId: string;
}

/** Enrichment freshness of one source row (kept out of SourceRow so it never reaches API outputs). */
export interface SourceFreshness {
  id: string;
  decisionId: string;
  /** context hash at the last successful enrichment from this source; null = never */
  contextHash: string | null;
  /** last context-driven re-enrichment attempt */
  refreshedAt: string | null;
}

// Column limits the contract does not carry.
const StoredSource = DecisionSource.extend({
  productRef: DecisionSource.shape.productRef.min(1).max(128),
  localId: DecisionSource.shape.localId.unwrap().max(128).nullable(),
  url: DecisionSource.shape.url.max(1024),
  authorAccountId: DecisionSource.shape.authorAccountId.unwrap().max(128).nullable(),
});

// local_id is stored as '' when absent so uq_src (source_type, product_ref, local_id) also dedupes
// sources without an ADF localId (MySQL unique keys treat NULLs as distinct).
const toLocal = (localId: string | null) => localId ?? '';

type Raw = Record<string, unknown>;
const toRow = (r: Raw): SourceRow => ({
  id: String(r.id),
  decisionId: String(r.decision_id),
  sourceType: SourceType.parse(r.source_type),
  productRef: String(r.product_ref),
  localId: r.local_id == null || r.local_id === '' ? null : String(r.local_id),
  url: String(r.url),
  excerpt: String(r.excerpt),
  authorAccountId: r.author_account_id == null ? null : String(r.author_account_id),
  capturedAt: fromSqlDate(r.captured_at),
});

export class SourcesRepo {
  constructor(private readonly db: Db) {}

  /**
   * Inserts the source, or refreshes url/excerpt/author/capturedAt when the same
   * (sourceType, productRef, localId) is already attached to this decision.
   * If it is attached to a different decision it is returned unchanged with `created: false`.
   */
  async upsert(decisionId: string, source: DecisionSource): Promise<{ source: SourceRow; created: boolean }> {
    const s = StoredSource.parse(source);
    const id = uuidv7();
    try {
      await this.db.exec(
        'INSERT INTO decision_sources (id, decision_id, source_type, product_ref, local_id, url, excerpt, author_account_id, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          id,
          decisionId,
          s.sourceType,
          s.productRef,
          toLocal(s.localId),
          s.url,
          s.excerpt,
          s.authorAccountId,
          toSqlDate(s.capturedAt),
        ],
      );
      return { source: (await this.findByRef(s.sourceType, s.productRef, s.localId))!, created: true };
    } catch (e) {
      if (!isDuplicateKey(e)) throw e;
    }
    const existing = await this.findByRef(s.sourceType, s.productRef, s.localId);
    if (!existing) throw new Error('Source vanished after a duplicate-key insert');
    if (existing.decisionId !== decisionId) return { source: existing, created: false };
    await this.db.exec(
      'UPDATE decision_sources SET url = ?, excerpt = ?, author_account_id = ?, captured_at = ? WHERE id = ?',
      [s.url, s.excerpt, s.authorAccountId, toSqlDate(s.capturedAt), existing.id],
    );
    return { source: (await this.findByRef(s.sourceType, s.productRef, s.localId))!, created: false };
  }

  /** Author of the decision's first source (ids are uuidv7, so insert order; upserts never change an id). */
  async originalAuthor(decisionId: string): Promise<string | null> {
    const [r] = await this.db.query<Raw>(
      'SELECT author_account_id FROM decision_sources WHERE decision_id = ? ORDER BY id LIMIT 1',
      [decisionId],
    );
    return r?.author_account_id == null ? null : String(r.author_account_id);
  }

  async findByRef(sourceType: SourceType, productRef: string, localId: string | null): Promise<SourceRow | null> {
    const [r] = await this.db.query<Raw>(
      'SELECT * FROM decision_sources WHERE source_type = ? AND product_ref = ? AND local_id = ?',
      [sourceType, productRef, toLocal(localId)],
    );
    return r ? toRow(r) : null;
  }

  /**
   * Every source of the given types captured from one page / issue / comment, e.g. to spot decision items removed
   * by an edit. Types are required because ids of different products can collide (page id vs comment id).
   */
  async listByProductRef(productRef: string, sourceTypes: readonly SourceType[]): Promise<SourceRow[]> {
    if (sourceTypes.length === 0) return [];
    const rows = await this.db.query<Raw>(
      `SELECT * FROM decision_sources WHERE product_ref = ? AND source_type IN (${placeholders(sourceTypes.length)}) ORDER BY captured_at, id`,
      [productRef, ...sourceTypes],
    );
    return rows.map(toRow);
  }

  /** Distinct product refs of the given source types after `after`, in order: a resumable sweep over stored sources. */
  async listProductRefs(sourceTypes: readonly SourceType[], after: string | null, limit: number): Promise<string[]> {
    if (sourceTypes.length === 0) return [];
    const n = Math.min(Math.max(Math.trunc(limit), 1), 500); // inlined: some protocol paths reject a bound LIMIT
    const rows = await this.db.query<Raw>(
      `SELECT DISTINCT product_ref FROM decision_sources WHERE source_type IN (${placeholders(sourceTypes.length)}) AND product_ref > ? ORDER BY product_ref LIMIT ${n}`,
      [...sourceTypes, after ?? ''],
    );
    return rows.map((r) => String(r.product_ref));
  }

  async freshness(decisionIds: readonly string[]): Promise<SourceFreshness[]> {
    const out: SourceFreshness[] = [];
    for (const ids of chunk([...new Set(decisionIds)], 500)) {
      const rows = await this.db.query<Raw>(
        `SELECT id, decision_id, context_hash, refreshed_at FROM decision_sources WHERE decision_id IN (${placeholders(ids.length)})`,
        ids,
      );
      for (const r of rows)
        out.push({
          id: String(r.id),
          decisionId: String(r.decision_id),
          contextHash: r.context_hash == null ? null : String(r.context_hash),
          refreshedAt: fromSqlDateOrNull(r.refreshed_at),
        });
    }
    return out;
  }

  async setContextHash(sourceId: string, contextHash: string): Promise<void> {
    await this.db.exec('UPDATE decision_sources SET context_hash = ? WHERE id = ?', [contextHash, sourceId]);
  }

  async setRefreshedAt(sourceId: string, at: Date): Promise<void> {
    await this.db.exec('UPDATE decision_sources SET refreshed_at = ? WHERE id = ?', [toSqlDate(at), sourceId]);
  }

  listByDecision(decisionId: string): Promise<SourceRow[]> {
    return this.listByDecisions([decisionId]);
  }

  async listByDecisions(decisionIds: readonly string[]): Promise<SourceRow[]> {
    const out: SourceRow[] = [];
    for (const ids of chunk([...new Set(decisionIds)], 500)) {
      const rows = await this.db.query<Raw>(
        `SELECT * FROM decision_sources WHERE decision_id IN (${placeholders(ids.length)}) ORDER BY captured_at, id`,
        ids,
      );
      out.push(...rows.map(toRow));
    }
    return out;
  }
}
