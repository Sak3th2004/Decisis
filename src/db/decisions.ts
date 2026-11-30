import { z } from 'zod';
import {
  Alternative,
  DecisionRecord,
  DecisionRef,
  DecisionStatus,
  EventType,
  Scope,
  decisionRef,
  type DecisionRecord as DecisionRecordT,
} from '../contracts';
import { uuidv7 } from '../platform/ids';
import { scopeMatches, type ScopeFilter } from '../retrieval/scope';
import { encodeCursor, decodeCursor, pageSize, type Cursor } from './cursor';
import {
  DbError,
  fromJson,
  fromSqlDate,
  fromSqlDateOrNull,
  isDuplicateKey,
  num,
  placeholders,
  sleep,
  toSqlDate,
  type Db,
  type SqlParam,
} from './db';
import { EventsRepo } from './events';
import { PredicatesRepo } from './predicates';
import { SourcesRepo } from './sources';

export const NewDecision = z.object({
  title: z.string().min(1).max(255),
  statement: z.string().min(1),
  rationale: z.string().nullable(),
  alternatives: z.array(Alternative),
  status: DecisionStatus,
  scope: Scope,
  ownerAccountId: z.string().max(128).nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  confidence: z.number().min(0).max(1),
  /** sha256 hex of the normalised statement, used for dedupe. */
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** enrichment-written retrieval vocabulary (not shown as evidence; never quoted) */
  searchTerms: z.array(z.string()).default([]),
});
export type NewDecision = z.input<typeof NewDecision>;

export const DecisionPatch = NewDecision.extend({ supersededBy: z.string().uuid().nullable() }).partial();
export type DecisionPatch = z.input<typeof DecisionPatch>;

export interface DecisionRow extends z.output<typeof NewDecision> {
  id: string;
  seq: number;
  /** DEC-<seq> */
  ref: string;
  /** id (uuid) of the superseding decision */
  supersededBy: string | null;
  healthScore: number | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionFilter extends ScopeFilter {
  statuses?: readonly DecisionStatus[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// patch key -> column (a fixed allowlist: column names never come from input)
const COLUMNS: Record<keyof z.output<typeof DecisionPatch>, string> = {
  title: 'title',
  statement: 'statement',
  rationale: 'rationale',
  alternatives: 'alternatives',
  status: 'status',
  scope: 'scope',
  ownerAccountId: 'owner_account_id',
  decidedAt: 'decided_at',
  confidence: 'confidence',
  contentHash: 'content_hash',
  supersededBy: 'superseded_by',
  searchTerms: 'search_terms',
};
const encode = (key: string, v: unknown): SqlParam => {
  if (v === null) return null;
  if (key === 'alternatives' || key === 'scope' || key === 'searchTerms') return JSON.stringify(v);
  if (key === 'decidedAt') return toSqlDate(v as string);
  return v as SqlParam;
};

type Raw = Record<string, unknown>;
const toRow = (r: Raw): DecisionRow => {
  const seq = num(r.seq);
  return {
    id: String(r.id),
    seq,
    ref: decisionRef(seq),
    title: String(r.title),
    statement: String(r.statement),
    rationale: r.rationale == null ? null : String(r.rationale),
    alternatives: z.array(Alternative).parse(fromJson(r.alternatives) ?? []),
    status: DecisionStatus.parse(r.status),
    scope: Scope.parse(fromJson(r.scope)),
    ownerAccountId: r.owner_account_id == null ? null : String(r.owner_account_id),
    decidedAt: fromSqlDateOrNull(r.decided_at),
    supersededBy: r.superseded_by == null ? null : String(r.superseded_by),
    confidence: num(r.confidence),
    healthScore: r.health_score == null ? null : num(r.health_score),
    version: num(r.version),
    contentHash: String(r.content_hash),
    searchTerms: z
      .array(z.string())
      .catch([])
      .parse(fromJson(r.search_terms) ?? []),
    createdAt: fromSqlDate(r.created_at),
    updatedAt: fromSqlDate(r.updated_at),
  };
};

const SEQ_ATTEMPTS = 6;
const SEQ_BACKOFF_MS = 25;
const SCAN_BATCH = 200;
const SCAN_ROUNDS = 5;

export class DecisionsRepo {
  private readonly events: EventsRepo;
  constructor(private readonly db: Db) {
    this.events = new EventsRepo(db);
  }

  /**
   * Inserts a decision with the next DEC-<seq> and appends CAPTURED.
   * seq = MAX(seq)+1, retried with jitter when a concurrent writer took it (uq_seq). Gaps are tolerated.
   */
  async create(input: NewDecision, actorAccountId: string | null, now: Date = new Date()): Promise<DecisionRow> {
    const d = NewDecision.parse(input);
    const id = uuidv7(now.getTime());
    const ts = toSqlDate(now);
    for (let attempt = 1; ; attempt++) {
      const [next] = await this.db.query<{ next: unknown }>('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM decisions');
      try {
        await this.db.exec(
          `INSERT INTO decisions (id, seq, title, statement, rationale, alternatives, status, scope, owner_account_id, decided_at, superseded_by, confidence, health_score, version, content_hash, search_terms, created_at, updated_at) VALUES (${placeholders(18)})`,
          [
            id,
            num(next?.next),
            d.title,
            d.statement,
            d.rationale,
            JSON.stringify(d.alternatives),
            d.status,
            JSON.stringify(d.scope),
            d.ownerAccountId,
            d.decidedAt ? toSqlDate(d.decidedAt) : null,
            null,
            d.confidence,
            null,
            1,
            d.contentHash,
            JSON.stringify(d.searchTerms),
            ts,
            ts,
          ],
        );
        break;
      } catch (e) {
        if (!isDuplicateKey(e)) throw e;
        if (await this.getById(id)) break; // a retried request had already landed our row
        if (attempt >= SEQ_ATTEMPTS) throw e;
        await sleep(Math.random() * SEQ_BACKOFF_MS * 2 ** attempt);
      }
    }
    const row = (await this.getById(id))!;
    await this.events.append(
      { decisionId: id, type: 'CAPTURED', actorAccountId, payload: { ref: row.ref, status: row.status } },
      now,
    );
    return row;
  }

  async getById(id: string): Promise<DecisionRow | null> {
    const [r] = await this.db.query<Raw>('SELECT * FROM decisions WHERE id = ?', [id]);
    return r ? toRow(r) : null;
  }

  async getBySeq(seq: number): Promise<DecisionRow | null> {
    const [r] = await this.db.query<Raw>('SELECT * FROM decisions WHERE seq = ?', [seq]);
    return r ? toRow(r) : null;
  }

  /** Accepts the human id (DEC-<seq>). */
  async getByRef(ref: string): Promise<DecisionRow | null> {
    return DecisionRef.safeParse(ref).success ? this.getBySeq(Number(ref.slice(ref.indexOf('-') + 1))) : null;
  }

  /** Oldest decision with this content hash, for capture dedupe. */
  async findByHash(contentHash: string): Promise<DecisionRow | null> {
    const [r] = await this.db.query<Raw>('SELECT * FROM decisions WHERE content_hash = ? ORDER BY seq LIMIT 1', [
      contentHash,
    ]);
    return r ? toRow(r) : null;
  }

  async getByIds(ids: readonly string[]): Promise<DecisionRow[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.query<Raw>(`SELECT * FROM decisions WHERE id IN (${placeholders(ids.length)})`, [
      ...ids,
    ]);
    return rows.map(toRow);
  }

  /**
   * Most recently updated first, keyset-paginated on (updated_at, id); page size ≤ 50.
   * Status filters in SQL; scope (project/space/labels) filters in memory over at most 1,000 scanned rows
   * per page, so a sparse scope can return a short page with a cursor to continue.
   */
  async list(filter: DecisionFilter = {}, cursor: string | null = null, limit?: number): Promise<Page<DecisionRow>> {
    const size = pageSize(limit);
    const statuses = filter.statuses ?? [];
    const scoped = !!filter.project || !!filter.space || (filter.labels?.length ?? 0) > 0;
    const batch = scoped ? SCAN_BATCH : size + 1;
    let after: Cursor | null = cursor ? decodeCursor(cursor) : null;
    const items: DecisionRow[] = [];
    let done = false;
    scan: for (let round = 0; round < SCAN_ROUNDS; round++) {
      const where: string[] = [];
      const params: SqlParam[] = [];
      if (statuses.length) {
        where.push(`status IN (${placeholders(statuses.length)})`);
        params.push(...statuses);
      }
      if (after) {
        const at = toSqlDate(after.updatedAt);
        where.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
        params.push(at, at, after.id);
      }
      const rows = await this.db.query<Raw>(
        `SELECT * FROM decisions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC LIMIT ${batch}`,
        params,
      );
      for (const [i, r] of rows.entries()) {
        const row = toRow(r);
        after = { updatedAt: row.updatedAt, id: row.id };
        if (scopeMatches(row.scope, filter)) items.push(row);
        if (items.length === size) {
          done = i === rows.length - 1 && rows.length < batch;
          break scan;
        }
      }
      if (rows.length < batch) {
        done = true;
        break;
      }
    }
    return { items, nextCursor: done || !after ? null : encodeCursor(after) };
  }

  /**
   * Optimistic update: applies `patch` only if the stored version is `expectedVersion`, bumps the version and
   * appends `event`. Throws VERSION_CONFLICT (stale) or NOT_FOUND.
   */
  async updateVersioned(
    id: string,
    expectedVersion: number,
    patch: DecisionPatch,
    event: { type: EventType; actorAccountId: string | null; payload?: Record<string, unknown> },
    now: Date = new Date(),
  ): Promise<DecisionRow> {
    const p = DecisionPatch.parse(patch);
    const keys = (Object.keys(p) as (keyof typeof COLUMNS)[]).filter((k) => p[k] !== undefined);
    const sets = [...keys.map((k) => `${COLUMNS[k]} = ?`), 'version = version + 1', 'updated_at = ?'];
    const { affectedRows } = await this.db.exec(
      `UPDATE decisions SET ${sets.join(', ')} WHERE id = ? AND version = ?`,
      [...keys.map((k) => encode(k, p[k])), toSqlDate(now), id, expectedVersion],
    );
    if (affectedRows === 0) {
      const current = await this.getById(id);
      if (!current) throw new DbError('NOT_FOUND', 'Decision not found');
      throw new DbError('VERSION_CONFLICT', `Decision is at version ${current.version}, expected ${expectedVersion}`);
    }
    await this.events.append(
      {
        decisionId: id,
        type: EventType.parse(event.type),
        actorAccountId: event.actorAccountId,
        payload: { ...event.payload, version: expectedVersion + 1, fields: keys },
      },
      now,
    );
    return (await this.getById(id))!;
  }

  /** Derived value: no version bump, no event, updated_at untouched (keeps conflict evaluations and list order). */
  async setHealthScore(id: string, score: number): Promise<void> {
    await this.db.exec('UPDATE decisions SET health_score = ? WHERE id = ?', [
      Math.round(Math.min(Math.max(score, 0), 100) * 100) / 100,
      id,
    ]);
  }

  /** Full contract record with sources and predicates. */
  async getRecord(id: string): Promise<DecisionRecordT | null> {
    const d = await this.getById(id);
    if (!d) return null;
    const [sources, predicates, superseding] = await Promise.all([
      new SourcesRepo(this.db).listByDecision(id),
      new PredicatesRepo(this.db).listByDecision(id),
      d.supersededBy ? this.getById(d.supersededBy) : Promise.resolve(null),
    ]);
    return DecisionRecord.parse({
      ...d,
      supersededBy: superseding?.ref ?? null,
      sources: sources.map(({ id: _id, decisionId: _d, ...s }) => s),
      predicates: predicates.map(({ id: _id, decisionId: _d, ...p }) => p),
    });
  }
}
