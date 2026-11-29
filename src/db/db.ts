// The small SQL port every repository is written against. The Forge adapter lives in forgeDb.ts;
// tests supply an in-memory implementation. SQL is MySQL dialect, one statement per call, `?` params only.

export type SqlParam = string | number | null;

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  exec(sql: string, params?: readonly SqlParam[]): Promise<{ affectedRows: number }>;
}

export type DbErrorCode = 'DUPLICATE_KEY' | 'VERSION_CONFLICT' | 'STATE_CONFLICT' | 'INVALID_CURSOR' | 'NOT_FOUND';

export class DbError extends Error {
  constructor(
    readonly code: DbErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DbError';
  }
}

export const isDuplicateKey = (e: unknown): boolean => e instanceof DbError && e.code === 'DUPLICATE_KEY';

/** `?, ?, ?` for an IN list or a VALUES tuple. */
export const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

/** ISO-8601 → MySQL DATETIME (UTC, whole seconds; DATETIME(0) would round the fraction). */
export const toSqlDate = (iso: string | Date): string => new Date(iso).toISOString().slice(0, 19).replace('T', ' ');

/** MySQL DATETIME string (UTC) → ISO-8601. */
export const fromSqlDate = (v: unknown): string => new Date(`${String(v).replace(' ', 'T')}Z`).toISOString();

export const fromSqlDateOrNull = (v: unknown): string | null => (v == null ? null : fromSqlDate(v));

/** Forge SQL returns JSON columns as strings; tolerate an already-parsed value too. */
export const fromJson = (v: unknown): unknown => (typeof v === 'string' ? JSON.parse(v) : v);

/** Forge SQL returns DECIMAL/BIGINT/SUM() as strings. */
export const num = (v: unknown): number => (v == null ? 0 : Number(v));

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
