// In-memory implementation of the Db port on node:sqlite, loaded with the real migrations from src/db/schema.ts.
// It translates the few MySQL-only bits of DDL and maps unique-key violations to DbError('DUPLICATE_KEY').
// Every statement yields to the event loop first so concurrent callers interleave like they would over HTTP.
import { DatabaseSync } from 'node:sqlite';
import { DbError, type Db, type SqlParam } from '../../src/db/db';
import { MIGRATIONS } from '../../src/db/schema';

const toSqlite = (sql: string): string =>
  sql
    // inline index definitions: drop plain KEYs, keep UNIQUE KEYs as table constraints
    .replace(/,\s*(UNIQUE\s+)?KEY\s+\w+\s*\(([^)]*)\)/gi, (_m, unique: string | undefined, cols: string) =>
      unique ? `, UNIQUE (${cols})` : '',
    )
    .replace(/ADD COLUMN IF NOT EXISTS/gi, 'ADD COLUMN');

export interface FakeDb extends Db {
  readonly sqlite: DatabaseSync;
  /** statements executed so far */
  readonly statements: string[];
}

export function createFakeDb(): FakeDb {
  const sqlite = new DatabaseSync(':memory:');
  for (const [, ddl] of MIGRATIONS) sqlite.exec(toSqlite(ddl));
  const statements: string[] = [];

  const run = async <T>(
    sql: string,
    params: readonly SqlParam[],
    fn: (s: ReturnType<DatabaseSync['prepare']>) => T,
  ) => {
    await new Promise((r) => setImmediate(r));
    statements.push(sql);
    if (/;\s*\S/.test(sql)) throw new Error('One statement per call');
    try {
      return fn(sqlite.prepare(toSqlite(sql)));
    } catch (e) {
      if (/UNIQUE constraint failed|PRIMARY KEY/i.test(String((e as Error).message)))
        throw new DbError('DUPLICATE_KEY', 'Duplicate key');
      throw e;
    }
  };

  return {
    sqlite,
    statements,
    query: <T>(sql: string, params: readonly SqlParam[] = []) =>
      run(sql, params, (s) => s.all(...params) as T[]).then((rows) => rows.map((r) => ({ ...r }) as T)),
    exec: (sql: string, params: readonly SqlParam[] = []) =>
      run(sql, params, (s) => ({ affectedRows: Number(s.run(...params).changes) })),
  };
}
