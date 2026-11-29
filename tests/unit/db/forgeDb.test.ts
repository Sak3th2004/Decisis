import { beforeEach, describe, expect, it, vi } from 'vitest';

const execute = vi.fn();
const bindParams = vi.fn();
const prepare = vi.fn();
vi.mock('@forge/sql', () => ({ sql: { prepare } }));

const { forgeDb, withRetry, isDuplicateEntry, isTransient } = await import('../../../src/db/forgeDb');
const { DbError } = await import('../../../src/db/db');

const apiError = (status: number, extra: object = {}) =>
  Object.assign(new Error('x'), { code: 'SQL_EXECUTION_ERROR', responseDetails: { status }, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  const stmt = { bindParams, execute };
  prepare.mockReturnValue(stmt);
  bindParams.mockReturnValue(stmt);
});

describe('forgeDb', () => {
  it('prepares, binds every parameter and returns rows', async () => {
    execute.mockResolvedValue({ rows: [{ a: 1 }] });
    await expect(forgeDb.query('SELECT a FROM t WHERE b = ? AND c = ?', ['x', 2])).resolves.toEqual([{ a: 1 }]);
    expect(prepare).toHaveBeenCalledWith('SELECT a FROM t WHERE b = ? AND c = ?');
    expect(bindParams).toHaveBeenCalledWith('x', 2);
  });

  it('returns affectedRows for writes', async () => {
    execute.mockResolvedValue({ rows: { affectedRows: 3 } });
    await expect(forgeDb.exec('DELETE FROM t')).resolves.toEqual({ affectedRows: 3 });
  });

  it('maps MySQL duplicate entry to DbError DUPLICATE_KEY without retrying', async () => {
    execute.mockRejectedValue(
      apiError(400, { context: { debug: { errno: 1062, sqlMessage: "Duplicate entry '7' for key 'uq_seq'" } } }),
    );
    const e = await forgeDb.exec('INSERT INTO t VALUES (?)', [1]).catch((x) => x);
    expect(e).toBeInstanceOf(DbError);
    expect(e.code).toBe('DUPLICATE_KEY');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('withRetry', () => {
  const noWait = async () => {};

  it('retries 429 and 5xx up to 4 tries', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(apiError(429))
      .mockRejectedValueOnce(apiError(503))
      .mockResolvedValue('ok');
    await expect(withRetry(run, noWait)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);

    const always = vi.fn().mockRejectedValue(apiError(500));
    await expect(withRetry(always, noWait)).rejects.toThrow();
    expect(always).toHaveBeenCalledTimes(4);
  });

  it('does not retry client errors', async () => {
    const run = vi.fn().mockRejectedValue(apiError(400));
    await expect(withRetry(run, noWait)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('classifies errors', () => {
    expect(isDuplicateEntry({ message: 'Duplicate entry x for key y' })).toBe(true);
    expect(isDuplicateEntry(new Error('boom'))).toBe(false);
    expect(isTransient(apiError(502))).toBe(true);
    expect(isTransient(new Error('boom'))).toBe(false);
  });
});
