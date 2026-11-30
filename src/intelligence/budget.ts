import { z } from 'zod';
import { DEFAULT_SETTINGS, SETTINGS_KEY, Settings } from '../contracts/settings';
import { log } from '../platform/log';
import type { KvStore } from './models';

// Daily LLM token budget per installation, in KVS `budget:<yyyy-mm-dd>` (UTC). A new UTC day is a new key,
// so the budget resets on its own. When a call is refused, `budget:exhausted:<day>` drives the admin banner.
// This is a rate smoother, not the money guarantee: the hard bound on spend is the lifetime cap in spend.ts,
// which reserves atomically in SQL before every call. A day that slips past its token budget under
// concurrency still cannot spend past that cap.

const KEEP_S = 2 * 24 * 60 * 60;
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
export const budgetKey = (day: string): string => `budget:${day}`;
export const exhaustedKey = (day: string): string => `budget:exhausted:${day}`;

/** Rough token estimate for budgeting before a call: ~4 characters per token, plus the output cap. */
export const estimateTokens = (text: string, maxOutput: number): number => Math.ceil(text.length / 4) + maxOutput;

export function createBudget(store: KvStore, now: () => Date = () => new Date()) {
  const used = async (day: string) => (await store.get(budgetKey(day), z.number().nonnegative())) ?? 0;
  const limit = async () =>
    (await store.get(SETTINGS_KEY, Settings))?.budgetTokensPerDay ?? DEFAULT_SETTINGS.budgetTokensPerDay;

  return {
    /** False when spending `estimatedTokens` today would exceed the budget; callers then go deterministic. */
    async canSpend(estimatedTokens: number): Promise<boolean> {
      const day = utcDay(now());
      const [u, l] = await Promise.all([used(day), limit()]);
      if (u + estimatedTokens <= l) return true;
      await store.set(exhaustedKey(day), true, KEEP_S);
      log.warn('llm.budget.exhausted', { day, used: u, limit: l, estimatedTokens });
      return false;
    },

    // shortcut: read-modify-write, so concurrent consumers can under-count today's tokens a little (bounded
    // by the spend cap above; llm_usage in SQL is the exact ledger). Move to SQL if a daily limit must be exact.
    async recordSpend(tokens: number): Promise<void> {
      const day = utcDay(now());
      await store.set(budgetKey(day), (await used(day)) + Math.max(0, tokens), KEEP_S);
    },

    /** Admin banner flag: true once a call has been refused today. */
    async isExhausted(): Promise<boolean> {
      return (await store.get(exhaustedKey(utcDay(now())), z.boolean())) === true;
    },
  };
}

export type Budget = ReturnType<typeof createBudget>;
