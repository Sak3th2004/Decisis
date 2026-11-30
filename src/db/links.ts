import { z } from 'zod';
import { fromSqlDate, isDuplicateKey, toSqlDate, type Db } from './db';
import { EventsRepo } from './events';

// DECISION: decision-to-decision links (the contradiction radar); target_ref is the other decision's uuid.
export const LinkTargetType = z.enum(['JIRA_ISSUE', 'CONFLUENCE_PAGE', 'DECISION']);
export const LinkRelation = z.enum(['SOURCE', 'IMPLEMENTS', 'CONFLICTS', 'EXCEPTION', 'MENTIONS']);

export const NewLink = z.object({
  decisionId: z.string().min(1).max(36),
  targetType: LinkTargetType,
  targetRef: z.string().min(1).max(128),
  relation: LinkRelation,
});
export type NewLink = z.infer<typeof NewLink>;
export type LinkRow = NewLink & { createdAt: string };

type Raw = Record<string, unknown>;
const toRow = (r: Raw): LinkRow => ({
  decisionId: String(r.decision_id),
  targetType: LinkTargetType.parse(r.target_type),
  targetRef: String(r.target_ref),
  relation: LinkRelation.parse(r.relation),
  createdAt: fromSqlDate(r.created_at),
});

export class LinksRepo {
  private readonly events: EventsRepo;
  constructor(private readonly db: Db) {
    this.events = new EventsRepo(db);
  }

  /** Idempotent. Returns true (and appends a LINKED event) only when the link is new. */
  async add(link: NewLink, actorAccountId: string | null, now: Date = new Date()): Promise<boolean> {
    const l = NewLink.parse(link);
    try {
      await this.db.exec(
        'INSERT INTO decision_links (decision_id, target_type, target_ref, relation, created_at) VALUES (?, ?, ?, ?, ?)',
        [l.decisionId, l.targetType, l.targetRef, l.relation, toSqlDate(now)],
      );
    } catch (e) {
      if (isDuplicateKey(e)) return false;
      throw e;
    }
    await this.events.append(
      {
        decisionId: l.decisionId,
        type: 'LINKED',
        actorAccountId,
        payload: { targetType: l.targetType, targetRef: l.targetRef, relation: l.relation },
      },
      now,
    );
    return true;
  }

  async listByDecision(decisionId: string): Promise<LinkRow[]> {
    const rows = await this.db.query<Raw>(
      'SELECT * FROM decision_links WHERE decision_id = ? ORDER BY created_at, target_type, target_ref, relation',
      [decisionId],
    );
    return rows.map(toRow);
  }

  async listByTarget(targetType: z.infer<typeof LinkTargetType>, targetRef: string): Promise<LinkRow[]> {
    const rows = await this.db.query<Raw>(
      'SELECT * FROM decision_links WHERE target_type = ? AND target_ref = ? ORDER BY created_at, decision_id, relation',
      [targetType, targetRef],
    );
    return rows.map(toRow);
  }
}
