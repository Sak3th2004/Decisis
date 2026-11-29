import { sql, type UpdateQueryResponse } from '@forge/sql';
import { log } from '../platform/log';
import { DbError, sleep, type Db, type SqlParam } from './db';

const MAX_TRIES = 4;
const MYSQL_DUP_ENTRY = 1062;

type SqlError = {
  code?: string;
  message?: string;
  responseDetails?: { status?: number };
  context?: { debug?: { errno?: number; sqlMessage?: string } };
};

export function isDuplicateEntry(e: unknown): boolean {
  const err = e as SqlError;
  const debug = err?.context?.debug;
  return (
    debug?.errno === MYSQL_DUP_ENTRY || /duplicate entry/i.test(`${err?.message ?? ''} ${debug?.sqlMessage ?? ''}`)
  );
}

/** Rate limit or server-side failure: worth another try. */
export function isTransient(e: unknown): boolean {
  const status = (e as SqlError)?.responseDetails?.status ?? 0;
  return status === 429 || status >= 500;
}

/** Runs one statement with exponential backoff on 429/5xx and maps duplicate-key errors to DbError. */
export async function withRetry<T>(run: () => Promise<T>, wait: (ms: number) => Promise<void> = sleep): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (isDuplicateEntry(e)) throw new DbError('DUPLICATE_KEY', 'Duplicate key');
      if (!isTransient(e) || attempt >= MAX_TRIES) throw e;
      log.warn('db.retry', { attempt, status: (e as SqlError).responseDetails?.status });
      await wait(100 * 2 ** attempt + Math.random() * 100);
    }
  }
}

/** Thin Forge SQL adapter: prepared statements with bound params only. */
export const forgeDb: Db = {
  async query<T>(query: string, params: readonly SqlParam[] = []) {
    const res = await withRetry(() =>
      sql
        .prepare<T>(query)
        .bindParams(...params)
        .execute(),
    );
    return res.rows as T[];
  },
  async exec(query: string, params: readonly SqlParam[] = []) {
    const res = await withRetry(() =>
      sql
        .prepare<UpdateQueryResponse>(query)
        .bindParams(...params)
        .execute(),
    );
    return { affectedRows: res.rows.affectedRows };
  },
};
