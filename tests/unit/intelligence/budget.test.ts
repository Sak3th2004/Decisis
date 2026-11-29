import { describe, expect, it } from 'vitest';
import { budgetKey, createBudget, estimateTokens, exhaustedKey, utcDay } from '../../../src/intelligence/budget';
import { memoryStore } from '../../fixtures/memoryStore';

describe('budget', () => {
  let now = new Date('2026-11-29T23:59:00Z');
  const clock = () => now;

  it('allows spending up to the default 300k and refuses beyond, setting the banner flag', async () => {
    now = new Date('2026-11-29T23:59:00Z');
    const m = memoryStore();
    const b = createBudget(m.store, clock);
    expect(await b.canSpend(300_000)).toBe(true);
    await b.recordSpend(299_000);
    expect(m.data.get(budgetKey('2026-11-29'))).toBe(299_000);
    expect(await b.isExhausted()).toBe(false);
    expect(await b.canSpend(1_000)).toBe(true);
    expect(await b.canSpend(1_001)).toBe(false);
    expect(await b.isExhausted()).toBe(true);
    expect(m.data.get(exhaustedKey('2026-11-29'))).toBe(true);
    expect(m.ttl.get(budgetKey('2026-11-29'))).toBeGreaterThan(86_400);
  });

  it('reads the limit from settings and resets on the next UTC day', async () => {
    now = new Date('2026-11-29T23:59:00Z');
    const m = memoryStore({ 'settings:v1': { budgetTokensPerDay: 1_000 } });
    const b = createBudget(m.store, clock);
    await b.recordSpend(1_000);
    expect(await b.canSpend(1)).toBe(false);
    now = new Date('2026-11-30T00:00:01Z');
    expect(await b.isExhausted()).toBe(false);
    expect(await b.canSpend(1_000)).toBe(true);
  });

  it('a zero budget disables LLM calls; negative spend is ignored', async () => {
    const m = memoryStore({ 'settings:v1': { budgetTokensPerDay: 0 } });
    const b = createBudget(m.store, clock);
    expect(await b.canSpend(1)).toBe(false);
    await b.recordSpend(-50);
    expect(m.data.get(budgetKey(utcDay(now)))).toBe(0);
  });

  it('falls back to the default limit when settings are malformed', async () => {
    const b = createBudget(memoryStore({ 'settings:v1': { budgetTokensPerDay: 'lots' } }).store, clock);
    expect(await b.canSpend(300_000)).toBe(true);
    expect(await b.canSpend(300_001)).toBe(false);
  });

  it('helpers', () => {
    expect(utcDay(new Date('2026-01-02T23:30:00-05:00'))).toBe('2026-01-03');
    expect(estimateTokens('abcdefgh', 100)).toBe(102);
    expect(createBudget(memoryStore().store)).toHaveProperty('canSpend');
  });
});
