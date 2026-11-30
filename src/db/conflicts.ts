import { z } from 'zod';
import { ConflictState, EventType, Verdict } from '../contracts';
import { uuidv7 } from '../platform/ids';
import { DbError, fromSqlDate, isDuplicateKey, num, placeholders, toSqlDate, type Db } from './db';
import { EventsRepo } from './events';

export const NewEvaluation = z.object({
  decisionId: z.string().min(1).max(36),
  decisionVersion: z.number().int().positive(),
  issueKey: z.string().min(1).max(64),
  issueTextHash: z.string().regex(/^[0-9a-f]{64}$/),
  verdict: Verdict,
  confidence: z.number().min(0).max(1),
  verified: z.boolean(),
  decisionQuote: z.string(),
  workItemQuote: z.string(),
  explanation: z.string(),
  state: ConflictState.default('OPEN'),
});
export type NewEvaluation = z.input<typeof NewEvaluation>;
const Verdicts = NewEvaluation.pick({
  verdict: true,
  confidence: true,
  verified: true,
  decisionQuote: true,
  workItemQuote: true,
  explanation: true,
});

export interface ConflictRow extends z.output<typeof NewEvaluation> {
  id: string;
  resolvedBy: string | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

type Raw = Record<string, unknown>;
const toRow = (r: Raw): ConflictRow => ({
  id: String(r.id),
  decisionId: String(r.decision_id),
  decisionVersion: num(r.decision_version),
  issueKey: String(r.issue_key),
  issueTextHash: String(r.issue_text_hash),
  verdict: Verdict.parse(r.verdict),
  confidence: num(r.confidence),
  verified: num(r.verified) === 1,
  decisionQuote: String(r.decision_quote),
  workItemQuote: String(r.work_item_quote),
  explanation: String(r.explanation),
  state: ConflictState.parse(r.state),
  resolvedBy: r.resolved_by == null ? null : String(r.resolved_by),
  resolutionNote: r.resolution_note == null ? null : String(r.resolution_note),
  createdAt: fromSqlDate(r.created_at),
  updatedAt: fromSqlDate(r.updated_at),
});

export class ConflictsRepo {
  private readonly events: EventsRepo;
  constructor(private readonly db: Db) {
    this.events = new EventsRepo(db);
  }

  /**
   * Idempotent on uq_eval (decision, decision version, issue, issue text hash): a repeat evaluation returns the
   * stored row with `created: false` and changes nothing. A new CONFLICT verdict appends CONFLICT_RAISED.
   */
  async upsertEvaluation(
    input: NewEvaluation,
    now: Date = new Date(),
  ): Promise<{ conflict: ConflictRow; created: boolean }> {
    const e = NewEvaluation.parse(input);
    const ts = toSqlDate(now);
    let created = true;
    try {
      await this.db.exec(
        `INSERT INTO conflicts (id, decision_id, decision_version, issue_key, issue_text_hash, verdict, confidence, verified, decision_quote, work_item_quote, explanation, state, created_at, updated_at) VALUES (${placeholders(14)})`,
        [
          uuidv7(now.getTime()),
          e.decisionId,
          e.decisionVersion,
          e.issueKey,
          e.issueTextHash,
          e.verdict,
          e.confidence,
          e.verified ? 1 : 0,
          e.decisionQuote,
          e.workItemQuote,
          e.explanation,
          e.state,
          ts,
          ts,
        ],
      );
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      created = false;
    }
    const [r] = await this.db.query<Raw>(
      'SELECT * FROM conflicts WHERE decision_id = ? AND decision_version = ? AND issue_key = ? AND issue_text_hash = ?',
      [e.decisionId, e.decisionVersion, e.issueKey, e.issueTextHash],
    );
    if (!r) throw new Error('Evaluation vanished after upsert');
    const conflict = toRow(r);
    if (created && conflict.verdict === 'CONFLICT') {
      await this.events.append(
        {
          decisionId: conflict.decisionId,
          type: 'CONFLICT_RAISED',
          actorAccountId: null,
          payload: { conflictId: conflict.id, issueKey: conflict.issueKey, verified: conflict.verified },
        },
        now,
      );
    }
    return { conflict, created };
  }

  /**
   * Replaces the verdict of an OPEN evaluation in place (a later adjudication of the same text), keeping its id.
   * Returns null when the row is gone or no longer OPEN: a human-handled row is never rewritten. Appends no event.
   */
  async updateVerdict(
    id: string,
    v: Pick<NewEvaluation, 'verdict' | 'confidence' | 'verified' | 'decisionQuote' | 'workItemQuote' | 'explanation'>,
    now: Date = new Date(),
  ): Promise<ConflictRow | null> {
    const e = Verdicts.parse(v);
    const { affectedRows } = await this.db.exec(
      "UPDATE conflicts SET verdict = ?, confidence = ?, verified = ?, decision_quote = ?, work_item_quote = ?, explanation = ?, updated_at = ? WHERE id = ? AND state = 'OPEN'",
      [
        e.verdict,
        e.confidence,
        e.verified ? 1 : 0,
        e.decisionQuote,
        e.workItemQuote,
        e.explanation,
        toSqlDate(now),
        id,
      ],
    );
    return affectedRows ? this.getById(id) : null;
  }

  async getById(id: string): Promise<ConflictRow | null> {
    const [r] = await this.db.query<Raw>('SELECT * FROM conflicts WHERE id = ?', [id]);
    return r ? toRow(r) : null;
  }

  /** Newest first. */
  async listByIssue(issueKey: string, states: readonly ConflictState[] = []): Promise<ConflictRow[]> {
    return this.listBy('issue_key', issueKey, states);
  }

  async listByDecision(decisionId: string, states: readonly ConflictState[] = []): Promise<ConflictRow[]> {
    return this.listBy('decision_id', decisionId, states);
  }

  private async listBy(column: 'issue_key' | 'decision_id', value: string, states: readonly ConflictState[]) {
    const rows = await this.db.query<Raw>(
      `SELECT * FROM conflicts WHERE ${column} = ?${states.length ? ` AND state IN (${placeholders(states.length)})` : ''} ORDER BY updated_at DESC, id DESC LIMIT 500`,
      [value, ...states],
    );
    return rows.map(toRow);
  }

  /**
   * Optimistic state change (the state machine itself lives with the guard). Throws STATE_CONFLICT when the
   * stored state is no longer `from`, NOT_FOUND when there is no such conflict. Always appends `event`.
   */
  async transition(
    id: string,
    from: ConflictState,
    to: { state: ConflictState; resolvedBy: string | null; resolutionNote: string | null },
    event: EventType,
    now: Date = new Date(),
  ): Promise<ConflictRow> {
    const { affectedRows } = await this.db.exec(
      'UPDATE conflicts SET state = ?, resolved_by = ?, resolution_note = ?, updated_at = ? WHERE id = ? AND state = ?',
      [ConflictState.parse(to.state), to.resolvedBy, to.resolutionNote, toSqlDate(now), id, from],
    );
    const row = await this.getById(id);
    if (!row) throw new DbError('NOT_FOUND', 'Conflict not found');
    if (affectedRows === 0) throw new DbError('STATE_CONFLICT', `Conflict is ${row.state}, expected ${from}`);
    await this.events.append(
      {
        decisionId: row.decisionId,
        type: EventType.parse(event),
        actorAccountId: to.resolvedBy,
        payload: { conflictId: id, issueKey: row.issueKey, from, to: to.state, note: to.resolutionNote },
      },
      now,
    );
    return row;
  }
}
