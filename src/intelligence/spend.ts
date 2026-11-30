import { z } from 'zod';
import { log } from '../platform/log';
import type { KvStore } from './models';

// Hard lifetime AI spend cap per installation. Forge LLM usage has no free allowance and is billed to the
// developer, so every call is priced from the live `list()` credit rates and refused once the cap is reached.

/** USD per credit, from the Forge LLMs pricing page: input $0.10/credit, output $0.50/credit. */
const USD_PER_INPUT_CREDIT = 0.1;
const USD_PER_OUTPUT_CREDIT = 0.5;
/** Used when a model's pricing is unknown: the most expensive published rate, so estimates fail safe. */
export const FALLBACK_PRICING = { inputCreditsPerMillionTokens: 50, outputCreditsPerMillionTokens: 50 };
/** Ceiling when the environment does not set one (judge installs on production use this). */
export const DEFAULT_CAP_USD = 0.2;
export const SPEND_KEY = 'spend:total';
/** Background work (automatic capture/backfill enrichment) may use at most this share of the cap, so the
 * conflict check, Rovo and MCP — what people actually see — always keep budget. */
export const BACKGROUND_SHARE = 0.5;

export interface Pricing {
  inputCreditsPerMillionTokens: number;
  outputCreditsPerMillionTokens: number;
}

/** Cost of one call in micro-USD (USD × 1e6). credits = tokens / 1e6 × creditsPerMillion. */
export function costMicroUsd(p: Pricing, inputTokens: number, outputTokens: number): number {
  const micro =
    inputTokens * p.inputCreditsPerMillionTokens * USD_PER_INPUT_CREDIT +
    outputTokens * p.outputCreditsPerMillionTokens * USD_PER_OUTPUT_CREDIT;
  return Math.ceil(Math.max(0, micro));
}

/**
 * Effective cap in micro-USD: the environment ceiling (only the developer can set it), optionally lowered —
 * never raised — by the site admin's setting. Unset or invalid environment value → DEFAULT_CAP_USD.
 */
export function effectiveCapMicros(envValue: string | undefined, adminCapUsd: number | undefined): number {
  const env = Number(envValue);
  const ceiling =
    envValue !== undefined && envValue.trim() !== '' && Number.isFinite(env) && env >= 0 ? env : DEFAULT_CAP_USD;
  const cap = adminCapUsd !== undefined && adminCapUsd >= 0 ? Math.min(ceiling, adminCapUsd) : ceiling;
  return Math.round(cap * 1_000_000);
}

export interface SpendStatus {
  spentMicros: number;
  capMicros: number;
  exhausted: boolean;
}

export function createSpendGuard(store: KvStore, capMicros: () => Promise<number>) {
  const spent = async () => (await store.get(SPEND_KEY, z.number().nonnegative())) ?? 0;
  return {
    /** False when a call estimated at `estimateMicros` would push lifetime spend past `share` of the cap. */
    async canSpend(estimateMicros: number, share = 1): Promise<boolean> {
      const [s, cap] = await Promise.all([spent(), capMicros()]);
      if (s + estimateMicros <= cap * share) return true;
      log.warn('llm.spend.cap', { spentMicros: s, capMicros: cap, estimateMicros, share });
      return false;
    },
    // shortcut: read-modify-write, so parallel consumers can overshoot by about one call (~$0.002);
    // acceptable against caps of $0.20+. Upgrade to a KVS transaction if overshoot is ever observed.
    async record(micros: number): Promise<void> {
      await store.set(SPEND_KEY, (await spent()) + Math.max(0, micros));
    },
    async status(): Promise<SpendStatus> {
      const [s, cap] = await Promise.all([spent(), capMicros()]);
      return { spentMicros: s, capMicros: cap, exhausted: s >= cap };
    },
  };
}

export type SpendGuard = ReturnType<typeof createSpendGuard>;
