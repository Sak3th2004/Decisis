import { z } from 'zod';
import type { Db } from '../db/db';

// "Delete all Precedent data". NEVER add spend_ledger, llm_usage, settings or budget keys here: wiping spend would
// reset the AI cap. One bounded statement per call; the maintenance consumer re-enqueues itself until empty.
export const PURGE_TABLES = [
  'decision_events',
  'conflicts',
  'decision_links',
  'guard_predicates',
  'term_postings',
  'doc_stats',
  'corpus_stats',
  'decision_sources',
  'decisions',
] as const;
export const PURGE_BATCH = 500;
export const PURGE_STATUS_KEY = 'purge:status';
export const PURGE_CONFIRM_WORD = 'DELETE';
const PURGE_STALE_MS = 10 * 60_000;

export const PurgeStatus = z.object({
  state: z.enum(['running', 'done']),
  startedAt: z.string(),
  updatedAt: z.string(),
  deleted: z.number().int(),
});
export type PurgeStatus = z.infer<typeof PurgeStatus>;

export interface PurgeDeps {
  db: Db;
  /** Deletes one bounded batch of capture-cursor KVS keys; returns how many (0 = none left). */
  deleteCursorBatch(): Promise<number>;
  getStatus(): Promise<PurgeStatus | null>;
  setStatus(s: PurgeStatus): Promise<void>;
  /** Schedules the next step. */
  next(): Promise<void>;
  now(): string;
}

/** One bounded step: up to PURGE_BATCH rows from the first non-empty table, else a batch of cursor keys. */
export async function purgeStep(deps: PurgeDeps): Promise<PurgeStatus> {
  const at = deps.now();
  const prev: PurgeStatus = (await deps.getStatus()) ?? { state: 'running', startedAt: at, updatedAt: at, deleted: 0 };
  if (prev.state === 'done') return prev;
  let n = 0;
  for (const t of PURGE_TABLES) {
    n = (await deps.db.exec(`DELETE FROM ${t} LIMIT ${PURGE_BATCH}`)).affectedRows;
    if (n > 0) break;
  }
  if (n === 0) n = await deps.deleteCursorBatch();
  const status: PurgeStatus = {
    ...prev,
    state: n === 0 ? 'done' : 'running',
    updatedAt: at,
    deleted: prev.deleted + n,
  };
  await deps.setStatus(status);
  if (n > 0) await deps.next();
  return status;
}

export const purgeRunning = (s: PurgeStatus | null, nowMs: number): boolean =>
  s?.state === 'running' && nowMs - Date.parse(s.updatedAt) < PURGE_STALE_MS;
