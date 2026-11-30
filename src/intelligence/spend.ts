import { z } from 'zod';
import { isDuplicateKey, num, type Db } from '../db/db';
import { log } from '../platform/log';
import type { KvStore } from './models';

// Hard lifetime AI spend cap per installation. Forge LLM usage has no free allowance and is billed to the
// developer, so every call is priced from the live `list()` credit rates and refused once the cap is reached.
// The ledger is one Forge SQL row. A call first reserves its worst-case cost with a single conditional UPDATE
// (granted only while spent + reserved + estimate stays within the cap), then settles the actual cost, so
// concurrent consumers cannot pass the check together and overshoot.

/** USD per credit, from the Forge LLMs pricing page: input $0.10/credit, output $0.50/credit. */
const USD_PER_INPUT_CREDIT = 0.1;
const USD_PER_OUTPUT_CREDIT = 0.5;
/** Used when a model's pricing is unknown: the most expensive published rate, so estimates fail safe. */
export const FALLBACK_PRICING = { inputCreditsPerMillionTokens: 50, outputCreditsPerMillionTokens: 50 };
/** Ceiling when the environment does not set one (judge installs on production use this). */
export const DEFAULT_CAP_USD = 0.2;
/** Pre-SQL KVS total. Read once to seed the SQL ledger so spend counted before the migration is kept. */
export const LEGACY_SPEND_KEY = 'spend:total';
/** A reservation older than this belongs to an invocation that died mid-call (Forge functions run ≤ 900 s). */
export const STALE_RESERVATION_MS = 20 * 60 * 1000;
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

export function createSpendGuard(
  db: Db,
  store: KvStore,
  capMicros: () => Promise<number>,
  now: () => number = Date.now,
) {
  let ready: Promise<void> | null = null;
  /** Creates the ledger row once per site, seeded from the legacy KVS total. Concurrent seeders insert the same value. */
  const ensureRow = (): Promise<void> =>
    (ready ??= (async () => {
      if ((await db.query('SELECT id FROM spend_ledger WHERE id = 1')).length) return;
      const legacy = (await store.get(LEGACY_SPEND_KEY, z.number().nonnegative())) ?? 0;
      try {
        await db.exec('INSERT INTO spend_ledger (id, spent_micros, reserved_micros, reserved_at) VALUES (1, ?, 0, 0)', [
          Math.ceil(legacy),
        ]);
      } catch (e) {
        if (!isDuplicateKey(e)) throw e;
      }
    })().catch((e: unknown) => {
      ready = null;
      throw e;
    }));

  // Reservations nobody refreshed for STALE_RESERVATION_MS are treated as released (their invocation died).
  const LIVE_RESERVED = 'CASE WHEN reserved_at < ? THEN 0 ELSE reserved_micros END';
  const staleBefore = () => now() - STALE_RESERVATION_MS;

  const read = async () => {
    await ensureRow();
    const [row] = await db.query<{ spent: unknown; reserved: unknown }>(
      `SELECT spent_micros AS spent, ${LIVE_RESERVED} AS reserved FROM spend_ledger WHERE id = 1`,
      [staleBefore()],
    );
    return { spent: num(row?.spent), reserved: num(row?.reserved) };
  };

  return {
    /** Read-only pre-check (no reservation): would a call estimated at `estimateMicros` fit in `share` of the cap? */
    async canSpend(estimateMicros: number, share = 1): Promise<boolean> {
      const [{ spent, reserved }, cap] = await Promise.all([read(), capMicros()]);
      return spent + reserved + estimateMicros <= Math.floor(cap * share);
    },

    /**
     * Atomically reserves `estimateMicros` when it fits in `share` of the cap. Returns the amount reserved
     * (pass it to `settle`), or null when refused.
     */
    async reserve(estimateMicros: number, share = 1): Promise<number | null> {
      const [, cap] = await Promise.all([ensureRow(), capMicros()]);
      // at least 1 so the UPDATE always changes the row: MySQL reports changed rows, not matched rows
      const amount = Math.max(1, Math.ceil(estimateMicros));
      const limit = Math.floor(cap * share);
      const t = now();
      const stale = t - STALE_RESERVATION_MS;
      const { affectedRows } = await db.exec(
        `UPDATE spend_ledger SET reserved_micros = ${LIVE_RESERVED} + ?, reserved_at = ?
         WHERE id = 1 AND spent_micros + ${LIVE_RESERVED} + ? <= ?`,
        [stale, amount, t, stale, amount, limit],
      );
      if (affectedRows === 1) return amount;
      log.warn('llm.spend.cap', { capMicros: cap, estimateMicros: amount, share });
      return null;
    },

    /** Moves a reservation to spent at the call's actual cost; `actualMicros` 0 releases it (failed call). */
    async settle(reservedMicros: number, actualMicros: number): Promise<void> {
      const actual = Math.max(0, Math.ceil(actualMicros));
      await db.exec(
        `UPDATE spend_ledger SET spent_micros = spent_micros + ?,
           reserved_micros = CASE WHEN reserved_micros > ? THEN reserved_micros - ? ELSE 0 END
         WHERE id = 1`,
        [actual, reservedMicros, reservedMicros],
      );
    },

    async status(): Promise<SpendStatus> {
      const [{ spent }, cap] = await Promise.all([read(), capMicros()]);
      return { spentMicros: spent, capMicros: cap, exhausted: spent >= cap };
    },
  };
}

export type SpendGuard = ReturnType<typeof createSpendGuard>;
