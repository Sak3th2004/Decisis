import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { cachedPricing, createModelResolver } from '../../../src/intelligence/models';
import {
  costMicroUsd,
  createSpendGuard,
  DEFAULT_CAP_USD,
  effectiveCapMicros,
  FALLBACK_PRICING,
  SPEND_KEY,
} from '../../../src/intelligence/spend';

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

describe('spend guard', () => {
  it('allows calls until the cap, then refuses', async () => {
    const store = memory();
    const guard = createSpendGuard(store, async () => 10_000);
    expect(await guard.canSpend(4_000)).toBe(true);
    await guard.record(8_000);
    expect(await guard.canSpend(2_000)).toBe(true);
    expect(await guard.canSpend(2_001)).toBe(false);
    await guard.record(2_000);
    expect(await guard.status()).toEqual({ spentMicros: 10_000, capMicros: 10_000, exhausted: true });
    expect(store.m.get(SPEND_KEY)).toBe(10_000);
  });

  it('background calls stop at their share of the cap, leaving the rest for interactive use', async () => {
    const guard = createSpendGuard(memory(), async () => 10_000);
    await guard.record(4_500);
    expect(await guard.canSpend(500, 0.5)).toBe(true);
    expect(await guard.canSpend(501, 0.5)).toBe(false);
    expect(await guard.canSpend(5_500)).toBe(true); // interactive still has the reserve
  });

  it('a zero cap refuses everything', async () => {
    const guard = createSpendGuard(memory(), async () => 0);
    expect(await guard.canSpend(1)).toBe(false);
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
