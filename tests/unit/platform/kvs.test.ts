import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const data = new Map<string, unknown>();
const setCalls: unknown[][] = [];
vi.mock('@forge/kvs', () => ({
  kvs: {
    get: async (k: string) => data.get(k),
    set: async (...args: unknown[]) => {
      setCalls.push(args);
      data.set(args[0] as string, args[1]);
    },
  },
}));

const { kvGet, kvSet } = await import('../../../src/platform/kvs');

describe('platform kvs wrapper', () => {
  beforeEach(() => {
    data.clear();
    setCalls.length = 0;
  });

  it('round-trips a valid value and returns null for missing or malformed ones', async () => {
    await kvSet('a', { n: 1 });
    expect(await kvGet('a', z.object({ n: z.number() }))).toEqual({ n: 1 });
    expect(await kvGet('missing', z.number())).toBeNull();
    data.set('bad', 'x');
    expect(await kvGet('bad', z.number())).toBeNull();
  });

  it('passes a TTL in seconds only when given', async () => {
    await kvSet('t', 1, 60);
    await kvSet('u', 2);
    expect(setCalls[0]?.[2]).toEqual({ ttl: { unit: 'SECONDS', value: 60 } });
    expect(setCalls[1]?.[2]).toBeUndefined();
  });
});
