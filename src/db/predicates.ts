import { z } from 'zod';
import { GuardPredicate, Polarity } from '../contracts';
import { uuidv7 } from '../platform/ids';
import { chunk, fromJson, placeholders, type Db } from './db';

export interface PredicateRow extends GuardPredicate {
  id: string;
  decisionId: string;
}

const Terms = z.array(z.string());
type Raw = Record<string, unknown>;
const toRow = (r: Raw): PredicateRow => ({
  id: String(r.id),
  decisionId: String(r.decision_id),
  polarity: Polarity.parse(r.polarity),
  subject: String(r.subject),
  subjectTerms: Terms.parse(fromJson(r.subject_terms)),
  actionTerms: Terms.parse(fromJson(r.action_terms)),
  conditionText: r.condition_text == null ? null : String(r.condition_text),
  quote: String(r.quote),
});

export class PredicatesRepo {
  constructor(private readonly db: Db) {}

  /** Replaces all predicates of a decision (delete then insert; there are no transactions in Forge SQL). */
  async replaceForDecision(decisionId: string, predicates: readonly GuardPredicate[]): Promise<PredicateRow[]> {
    const ps = z.array(GuardPredicate).parse(predicates);
    await this.db.exec('DELETE FROM guard_predicates WHERE decision_id = ?', [decisionId]);
    if (ps.length === 0) return [];
    const rows = ps.map((p) => ({ ...p, id: uuidv7(), decisionId }));
    await this.db.exec(
      `INSERT INTO guard_predicates (id, decision_id, polarity, subject, subject_terms, action_terms, condition_text, quote) VALUES ${rows.map(() => `(${placeholders(8)})`).join(', ')}`,
      rows.flatMap((p) => [
        p.id,
        decisionId,
        p.polarity,
        p.subject,
        JSON.stringify(p.subjectTerms),
        JSON.stringify(p.actionTerms),
        p.conditionText,
        p.quote,
      ]),
    );
    return rows;
  }

  listByDecision(decisionId: string): Promise<PredicateRow[]> {
    return this.listByDecisions([decisionId]);
  }

  async listByDecisions(decisionIds: readonly string[]): Promise<PredicateRow[]> {
    const out: PredicateRow[] = [];
    for (const ids of chunk([...new Set(decisionIds)], 500)) {
      const rows = await this.db.query<Raw>(
        `SELECT * FROM guard_predicates WHERE decision_id IN (${placeholders(ids.length)}) ORDER BY id`,
        ids,
      );
      out.push(...rows.map(toRow));
    }
    return out;
  }
}
