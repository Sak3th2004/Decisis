import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { cachedPricing, createModelResolver } from '../../../src/intelligence/models';
import {
  costMicroUsd,
  createSpendGuard,
  DEFAULT_CAP_USD,
  effectiveCapMicros,
  FALLBACK_PRICING,
  LEGACY_SPEND_KEY,
  STALE_RESERVATION_MS,
} from '../../../src/intelligence/spend';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

const memory = () => {
  const m = new Map<string, unknown>();
  return {
    m,
    async get<T>(k: string, schema: z.ZodType<T>) {
      const r = schema.safeParse(m.get(k));
      return m.has(k) && r.success ? r.data : null;
    },
    async set<T>(k: string, v: T) {
      m.set(k, v);
    },
  };
};

describe('costMicroUsd', () => {
  it('matches the Forge pricing page worked example (Haiku 4.5: 2M in, 0.5M out = $4.50)', () => {
    const haiku45 = { inputCreditsPerMillionTokens: 10, outputCreditsPerMillionTokens: 10 };
    expect(costMicroUsd(haiku45, 2_000_000, 500_000)).toBe(4_500_000);
  });

  it('prices a typical enrichment call (Haiku 5.5, ~1k in / 500 out) at under a quarter of a cent', () => {
    const haiku55 = { inputCreditsPerMillionTokens: 5, outputCreditsPerMillionTokens: 5 };
    const micros = costMicroUsd(haiku55, 1_000, 500);
    expect(micros).toBe(1_750); // $0.00175
  });

  it('never returns a negative cost', () => {
    expect(costMicroUsd(FALLBACK_PRICING, -5, -5)).toBe(0);
  });
});

describe('effectiveCapMicros', () => {
  it('uses the environment ceiling', () => expect(effectiveCapMicros('1.5', undefined)).toBe(1_500_000));
  it('falls back to the default when unset or invalid', () => {
    expect(effectiveCapMicros(undefined, undefined)).toBe(DEFAULT_CAP_USD * 1_000_000);
    expect(effectiveCapMicros('', undefined)).toBe(DEFAULT_CAP_USD * 1_000_000);
    expect(effectiveCapMicros('lots', undefined)).toBe(DEFAULT_CAP_USD * 1_000_000);
    expect(effectiveCapMicros('-3', undefined)).toBe(DEFAULT_CAP_USD * 1_000_000);
  });
  it('lets the site admin lower the cap but never raise it', () => {
    expect(effectiveCapMicros('1.5', 0.5)).toBe(500_000);
    expect(effectiveCapMicros('1.5', 50)).toBe(1_500_000);
    expect(effectiveCapMicros('1.5', 0)).toBe(0);
  });
});

describe('spend guard (SQL ledger)', () => {
  let clock = 1_000_000_000_000;
  const now = () => clock;
  const guardOn = (db: FakeDb, cap: number, store = memory()) => createSpendGuard(db, store, async () => cap, now);
  const ledger = (db: FakeDb) =>
    db.sqlite.prepare('SELECT spent_micros AS spent, reserved_micros AS reserved FROM spend_ledger').all();

  it('reserves until the cap, then refuses; settling moves the reservation to spent', async () => {
    const db = createFakeDb();
    const guard = guardOn(db, 10_000);
    expect(await guard.canSpend(4_000)).toBe(true);
    const a = await guard.reserve(8_000);
    expect(a).toBe(8_000);
    expect(await guard.canSpend(2_001)).toBe(false);
    expect(await guard.reserve(2_001)).toBeNull();
    const b = await guard.reserve(2_000);
    await guard.settle(a!, 8_000);
    await guard.settle(b!, 2_000);
    expect(await guard.status()).toEqual({ spentMicros: 10_000, capMicros: 10_000, exhausted: true });
    expect(ledger(db)).toEqual([{ spent: 10_000, reserved: 0 }]);
  });

  it('20 concurrent reservations against a small cap never exceed it', async () => {
    const db = createFakeDb();
    const guard = guardOn(db, 10_000);
    const granted = await Promise.all(Array.from({ length: 20 }, () => guard.reserve(1_500)));
    expect(granted.filter((g) => g !== null)).toHaveLength(6); // 6 × 1,500 = 9,000 ≤ 10,000 < 7 × 1,500
    expect(ledger(db)).toEqual([{ spent: 0, reserved: 9_000 }]);
    // each settles at its full estimate, still concurrently: the total stays within the cap
    await Promise.all(granted.map((g) => g !== null && guard.settle(g, g)));
    expect(ledger(db)).toEqual([{ spent: 9_000, reserved: 0 }]);
  });

  it('settling at a lower actual cost frees the rest of the reservation', async () => {
    const db = createFakeDb();
    const guard = guardOn(db, 10_000);
    const r = await guard.reserve(9_000);
    expect(await guard.reserve(2_000)).toBeNull();
    await guard.settle(r!, 3_000);
    expect(await guard.reserve(7_000)).toBe(7_000);
    expect((await guard.status()).spentMicros).toBe(3_000);
  });

  it('a failed call (settled at 0) releases its reservation; settle never goes negative', async () => {
    const db = createFakeDb();
    const guard = guardOn(db, 10_000);
    const r = await guard.reserve(10_000);
    expect(await guard.reserve(1)).toBeNull();
    await guard.settle(r!, 0);
    expect(ledger(db)).toEqual([{ spent: 0, reserved: 0 }]);
    await guard.settle(5_000, -7); // a double settle or negative cost cannot drive reserved or spent below 0
    expect(ledger(db)).toEqual([{ spent: 0, reserved: 0 }]);
  });

  it('background calls stop at their share of the cap, leaving the rest for interactive use', async () => {
    const db = createFakeDb();
    const guard = guardOn(db, 10_000);
    await guard.settle((await guard.reserve(4_500))!, 4_500);
    expect(await guard.canSpend(501, 0.5)).toBe(false);
    expect(await guard.reserve(501, 0.5)).toBeNull();
    expect(await guard.reserve(500, 0.5)).toBe(500);
    expect(await guard.reserve(1, 0.5)).toBeNull(); // the in-flight reservation counts against the share
    expect(await guard.reserve(5_000)).toBe(5_000); // interactive still has the reserve
  });

  it('a zero cap refuses everything, even a zero estimate', async () => {
    const guard = guardOn(createFakeDb(), 0);
    expect(await guard.canSpend(1)).toBe(false);
    expect(await guard.reserve(0)).toBeNull();
  });

  it('reservations left by an invocation that died mid-call expire', async () => {
    const db = createFakeDb();
    const guard = guardOn(db, 10_000);
    expect(await guard.reserve(10_000)).not.toBeNull(); // never settled
    expect(await guard.reserve(1)).toBeNull();
    clock += STALE_RESERVATION_MS + 1;
    expect(await guard.canSpend(10_000)).toBe(true);
    expect(await guard.reserve(10_000)).toBe(10_000);
  });

  it('seeds the ledger once from the legacy KVS total, so spend counted before the migration is kept', async () => {
    const db = createFakeDb();
    const store = memory();
    store.m.set(LEGACY_SPEND_KEY, 7_000);
    // two cold invocations seeding at the same time: one row, seeded once
    const [g1, g2] = [guardOn(db, 10_000, store), guardOn(db, 10_000, store)];
    await Promise.all([g1.status(), g2.status()]);
    expect(ledger(db)).toEqual([{ spent: 7_000, reserved: 0 }]);
    expect(await g1.reserve(3_001)).toBeNull();
    // KVS is no longer written; a later invocation does not seed again
    store.m.set(LEGACY_SPEND_KEY, 99_999);
    expect((await guardOn(db, 10_000, store).status()).spentMicros).toBe(7_000);
    expect(store.m.get(LEGACY_SPEND_KEY)).toBe(99_999);
  });

  it('starts at zero without a legacy total, and retries seeding after a failure', async () => {
    const db = createFakeDb();
    const store = memory();
    let fail = true;
    const flaky = {
      ...store,
      get: async <T>(k: string, s: z.ZodType<T>) => {
        if (fail) throw new Error('kvs down');
        return store.get(k, s);
      },
    };
    const guard = createSpendGuard(db, flaky, async () => 10_000, now);
    await expect(guard.status()).rejects.toThrow('kvs down');
    fail = false;
    expect(await guard.status()).toEqual({ spentMicros: 0, capMicros: 10_000, exhausted: false });
  });
});

describe('model pricing cache', () => {
  it('keeps live credit rates from list() and returns null for unknown models', async () => {
    const store = memory();
    const resolve = createModelResolver(store, async () => [
      {
        model: 'family-haiku-5',
        status: 'active',
        class: 'haiku',
        pricing: { inputCreditsPerMillionTokens: 5, outputCreditsPerMillionTokens: 5 },
      },
    ]);
    expect(await resolve('haiku')).toBe('family-haiku-5');
    expect(await cachedPricing(store, 'family-haiku-5')).toEqual({
      inputCreditsPerMillionTokens: 5,
      outputCreditsPerMillionTokens: 5,
    });
    expect(await cachedPricing(store, 'other')).toBeNull();
  });
});
