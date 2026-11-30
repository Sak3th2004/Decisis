// Decision health (architecture §5.5): a pure score with its breakdown, the batched inputs from SQL, and the
// recompute that stores decisions.health_score (nightly, and after a conflict is resolved).
import { fromSqlDate, num, placeholders, toSqlDate, type Db, type SqlParam } from '../db/db';

const DAY_MS = 86_400_000;
export const HEALTH = {
  conflictDays: 30,
  exceptionDays: 90,
  staleAfterDays: 180,
  activityDays: 30,
  /** below this score a decision is under pressure */
  pressureScore: 60,
  /** ... and so is one with at least this many exceptions in the exception window */
  pressureExceptions: 2,
  batch: 100,
} as const;

export interface HealthInputs {
  hasRationale: boolean;
  hasOwner: boolean;
  /** OPEN work item conflicts (CONFLICT verdict) raised in the last 30 days */
  openConflicts30d: number;
  /** EXCEPTION_GRANTED events in the last 90 days */
  exceptions90d: number;
  /** days since decided (or captured, when no decision date is known) */
  ageDays: number;
  /** links other than its sources created in the last 30 days */
  linkedActivity30d: number;
}

export interface HealthBreakdown {
  score: number;
  underPressure: boolean;
  /** points taken off, per rule; score = 100 − their sum */
  penalties: {
    noRationale: number;
    noOwner: number;
    openConflicts: number;
    exceptions: number;
    staleButActive: number;
  };
  inputs: HealthInputs;
}

/** 100 − 25·no rationale − 15·no owner − min(30, 6·conflicts) − min(20, 4·exceptions) − 10·[old and active]. */
export function healthScore(i: HealthInputs): HealthBreakdown {
  const penalties = {
    noRationale: i.hasRationale ? 0 : 25,
    noOwner: i.hasOwner ? 0 : 15,
    openConflicts: Math.min(30, 6 * i.openConflicts30d),
    exceptions: Math.min(20, 4 * i.exceptions90d),
    staleButActive: i.ageDays > HEALTH.staleAfterDays && i.linkedActivity30d > 0 ? 10 : 0,
  };
  const score = 100 - Object.values(penalties).reduce((a, b) => a + b, 0);
  return {
    score,
    underPressure: score < HEALTH.pressureScore || i.exceptions90d >= HEALTH.pressureExceptions,
    penalties,
    inputs: i,
  };
}

type Raw = Record<string, unknown>;
const COLUMNS = 'id, rationale, owner_account_id, decided_at, created_at, health_score';

/** One grouped count per decision id. */
async function countBy(db: Db, sql: string, ids: string[], params: SqlParam[]): Promise<Map<string, number>> {
  const rows = await db.query<Raw>(`${sql} AND decision_id IN (${placeholders(ids.length)}) GROUP BY decision_id`, [
    ...params,
    ...ids,
  ]);
  return new Map(rows.map((r) => [String(r.decision_id), num(r.n)]));
}

/** Breakdowns for a batch of decision rows: three grouped queries, whatever the batch size. */
async function breakdowns(db: Db, rows: Raw[], now: Date): Promise<Map<string, HealthBreakdown>> {
  if (rows.length === 0) return new Map();
  const ids = rows.map((r) => String(r.id));
  const since = (days: number) => toSqlDate(new Date(now.getTime() - days * DAY_MS));
  const [conflicts, exceptions, activity] = await Promise.all([
    // RELATED / ALIGNED evaluations are stored OPEN too; only a CONFLICT verdict is a conflict
    countBy(
      db,
      "SELECT decision_id, COUNT(*) AS n FROM conflicts WHERE state = 'OPEN' AND verdict = 'CONFLICT' AND created_at >= ?",
      ids,
      [since(HEALTH.conflictDays)],
    ),
    countBy(
      db,
      "SELECT decision_id, COUNT(*) AS n FROM decision_events WHERE type = 'EXCEPTION_GRANTED' AND created_at >= ?",
      ids,
      [since(HEALTH.exceptionDays)],
    ),
    countBy(
      db,
      "SELECT decision_id, COUNT(*) AS n FROM decision_links WHERE relation <> 'SOURCE' AND created_at >= ?",
      ids,
      [since(HEALTH.activityDays)],
    ),
  ]);
  return new Map(
    rows.map((r) => {
      const id = String(r.id);
      const born = fromSqlDate(r.decided_at ?? r.created_at);
      return [
        id,
        healthScore({
          hasRationale: typeof r.rationale === 'string' && r.rationale.trim() !== '',
          hasOwner: r.owner_account_id != null && String(r.owner_account_id) !== '',
          openConflicts30d: conflicts.get(id) ?? 0,
          exceptions90d: exceptions.get(id) ?? 0,
          ageDays: Math.floor((now.getTime() - Date.parse(born)) / DAY_MS),
          linkedActivity30d: activity.get(id) ?? 0,
        }),
      ];
    }),
  );
}

/** Stores the scores that changed, in one statement. */
async function store(db: Db, rows: Raw[], scores: Map<string, HealthBreakdown>): Promise<number> {
  const changed = rows.flatMap((r) => {
    const s = scores.get(String(r.id))!.score;
    return r.health_score != null && num(r.health_score) === s ? [] : [[String(r.id), s] as const];
  });
  if (changed.length === 0) return 0;
  await db.exec(
    `UPDATE decisions SET health_score = CASE id ${changed.map(() => 'WHEN ? THEN ?').join(' ')} END WHERE id IN (${placeholders(changed.length)})`,
    [...changed.flat(), ...changed.map(([id]) => id)],
  );
  return changed.length;
}

/** The decision's current health with its breakdown (computed live, so the UI can explain the number). */
export async function healthOf(db: Db, decisionId: string, now: Date = new Date()): Promise<HealthBreakdown | null> {
  const rows = await db.query<Raw>(`SELECT ${COLUMNS} FROM decisions WHERE id = ?`, [decisionId]);
  return (await breakdowns(db, rows, now)).get(decisionId) ?? null;
}

/** Recomputes and stores one decision's score (after a conflict changes state). */
export async function refreshHealth(db: Db, decisionId: string, now: Date = new Date()): Promise<void> {
  const rows = await db.query<Raw>(`SELECT ${COLUMNS} FROM decisions WHERE id = ?`, [decisionId]);
  await store(db, rows, await breakdowns(db, rows, now));
}

/**
 * Every decision, in id order and batches of 100 (five statements per batch). Stops at the deadline; the next
 * run starts over, so a partial run only delays scores.
 */
export async function recomputeHealth(
  db: Db,
  opts: { now?: Date; deadlineMs?: number } = {},
): Promise<{ scanned: number; updated: number; complete: boolean }> {
  const now = opts.now ?? new Date();
  const stopAt = Date.now() + (opts.deadlineMs ?? Infinity);
  let after = '';
  let scanned = 0;
  let updated = 0;
  for (;;) {
    if (Date.now() >= stopAt) return { scanned, updated, complete: false };
    const rows = await db.query<Raw>(
      `SELECT ${COLUMNS} FROM decisions WHERE id > ? ORDER BY id LIMIT ${HEALTH.batch}`,
      [after],
    );
    if (rows.length === 0) return { scanned, updated, complete: true };
    updated += await store(db, rows, await breakdowns(db, rows, now));
    scanned += rows.length;
    after = String(rows[rows.length - 1]!.id);
  }
}
