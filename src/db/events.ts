import { EventType } from '../contracts';
import { uuidv7 } from '../platform/ids';
import { fromJson, fromSqlDate, placeholders, toSqlDate, type Db } from './db';

export interface NewEvent {
  decisionId: string;
  type: EventType;
  /** null = system */
  actorAccountId: string | null;
  payload: Record<string, unknown>;
}
export interface EventRow extends NewEvent {
  id: string;
  createdAt: string;
}

type Raw = Record<string, unknown>;
const toRow = (r: Raw): EventRow => ({
  id: String(r.id),
  decisionId: String(r.decision_id),
  type: EventType.parse(r.type),
  actorAccountId: r.actor_account_id == null ? null : String(r.actor_account_id),
  payload: (fromJson(r.payload) ?? {}) as Record<string, unknown>,
  createdAt: fromSqlDate(r.created_at),
});

/** Append-only audit trail. There is deliberately no update or delete. */
export class EventsRepo {
  constructor(private readonly db: Db) {}

  async append(e: NewEvent, at: Date = new Date()): Promise<string> {
    const id = uuidv7(at.getTime());
    await this.db.exec(
      'INSERT INTO decision_events (id, decision_id, type, actor_account_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, e.decisionId, EventType.parse(e.type), e.actorAccountId, JSON.stringify(e.payload), toSqlDate(at)],
    );
    return id;
  }

  /** Oldest first; ids are time-ordered so they break ties within a second. */
  async listByDecision(decisionId: string, opts: { types?: EventType[]; limit?: number } = {}): Promise<EventRow[]> {
    const types = opts.types ?? [];
    // LIMIT is inlined as a clamped integer: some MySQL protocol paths reject a bound LIMIT parameter.
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 200), 1), 500);
    const rows = await this.db.query<Raw>(
      `SELECT * FROM decision_events WHERE decision_id = ?${types.length ? ` AND type IN (${placeholders(types.length)})` : ''} ORDER BY created_at, id LIMIT ${limit}`,
      [decisionId, ...types],
    );
    return rows.map(toRow);
  }
}
