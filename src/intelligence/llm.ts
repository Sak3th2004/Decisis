import { chat, list } from '@forge/llm';
import { sql } from '@forge/sql';
import type { z } from 'zod';
import type { DecisionCandidate } from '../contracts/decision';
import { EnrichedDecision } from '../contracts/llm';
import { forgeDb } from '../db/forgeDb';
import { log } from '../platform/log';
import { kvGet, kvSet } from '../platform/kvs';
import { createBudget, estimateTokens } from './budget';
import { answerTool, completeJson as completeJsonWith, toolArguments } from './json';
import { cachedPricing, createModelResolver, type Tier } from './models';
import { BACKGROUND_SHARE, costMicroUsd, createSpendGuard, effectiveCapMicros, FALLBACK_PRICING } from './spend';
import { DEFAULT_SETTINGS, SETTINGS_KEY, Settings } from '../contracts/settings';
import { buildEnrichPrompt, ENRICH_MAX_OUTPUT_TOKENS, finalizeEnrichment } from './prompts/enrich';

// Thin Forge LLM adapter. Sampling parameters are not sent: several current models reject `temperature`,
// so determinism comes from strict JSON prompts, schema validation and quote verification instead.

const store = { get: kvGet, set: kvSet };
export const budget = createBudget(store);
export const resolveModel = createModelResolver(store, async () => (await list()).models);
export const spend = createSpendGuard(forgeDb, store, async () =>
  effectiveCapMicros(
    process.env.PRECEDENT_AI_CAP_USD,
    ((await store.get(SETTINGS_KEY, Settings)) ?? DEFAULT_SETTINGS).aiSpendCapUsd,
  ),
);

/**
 * Live credit rates of a model. A cached model list saved without pricing (older cache entry) would silently charge the
 * fail-safe worst-case rate (10× Haiku), exhausting caps early: refresh the list once before falling back.
 */
async function pricingOf(model: string) {
  const cached = await cachedPricing(store, model);
  if (cached) return cached;
  await resolveModel('haiku', true).catch(() => null);
  const fresh = await cachedPricing(store, model);
  if (!fresh) log.warn('llm.pricing.missing', { model });
  return fresh ?? FALLBACK_PRICING;
}

/** Worst-case cost of a call before it is made: prompt tokens (~4 chars each) plus the full output cap. */
async function estimateMicros(model: string | null, promptChars: number, maxTokens: number): Promise<number> {
  const p = model ? await pricingOf(model) : FALLBACK_PRICING;
  return costMicroUsd(p, Math.ceil(promptChars / 4), maxTokens);
}

export interface ChatResult {
  model: string;
  text: string;
  inputTokens: number;
  outputTokens: number;
}

type AnswerTool = ReturnType<typeof answerTool>;

async function chatOnce(model: string, system: string, user: string, maxTokens: number, tool?: AnswerTool) {
  return chat({
    model,
    max_completion_tokens: maxTokens,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    ...(tool
      ? { tools: [tool], tool_choice: { type: 'function' as const, function: { name: tool.function.name } } }
      : {}),
  });
}

/**
 * One chat round trip within both limits: checks the daily token budget, atomically reserves the worst-case
 * cost against the lifetime cap, then settles the actual cost (or releases the reservation if the call fails).
 * Returns null when either limit refuses the call.
 */
async function chatWithinCaps(
  purpose: string,
  tier: Tier,
  system: string,
  user: string,
  maxTokens: number,
  background: boolean,
  tool?: AnswerTool,
): Promise<ChatResult | null> {
  let model = await resolveModel(tier);
  if (!model) throw new Error(`no active ${tier} model`);
  if (!(await budget.canSpend(estimateTokens(system + user, maxTokens)))) return null;
  // the tool definition is sent as input too
  const toolChars = tool ? JSON.stringify(tool).length : 0;
  const estimate = await estimateMicros(model, system.length + user.length + toolChars, maxTokens);
  const reserved = await spend.reserve(estimate, background ? BACKGROUND_SHARE : 1);
  if (reserved === null) return null;
  let actualMicros = 0;
  try {
    const started = Date.now();
    let res;
    try {
      res = await chatOnce(model, system, user, maxTokens, tool);
    } catch (e) {
      // The cached model may have been retired since it was listed: re-list and retry once on a different model.
      const next = await resolveModel(tier, true);
      if (!next || next === model) throw e;
      log.warn('llm.model.replaced', { purpose, from: model, to: next });
      model = next;
      res = await chatOnce(model, system, user, maxTokens, tool);
    }
    const message = res.choices[0]?.message;
    const content = message?.content;
    const text = tool
      ? ((message && toolArguments(message)) ?? '')
      : typeof content === 'string'
        ? content
        : (content ?? []).map((p) => p.text).join('');
    const inputTokens = res.usage?.input_tokens ?? 0;
    const outputTokens = res.usage?.output_tokens ?? 0;
    const pricing = await pricingOf(model);
    actualMicros = costMicroUsd(pricing, inputTokens, outputTokens);
    await Promise.all([
      recordUsage(purpose, model, inputTokens, outputTokens),
      budget.recordSpend(inputTokens + outputTokens),
    ]);
    log.info('llm.chat', {
      purpose,
      model,
      inputTokens,
      outputTokens,
      credits: `${pricing.inputCreditsPerMillionTokens}/${pricing.outputCreditsPerMillionTokens}`,
      micros: actualMicros,
      finish: res.choices[0]?.finish_reason,
      ms: Date.now() - started,
    });
    return { model, text, inputTokens, outputTokens };
  } finally {
    await spend.settle(reserved, actualMicros);
  }
}

/** One chat round trip under both limits; throws when they refuse it (pre-check with canAfford for a clean message). */
export async function chatJson(
  purpose: string,
  tier: Tier,
  system: string,
  user: string,
  maxTokens: number,
  opts: { background?: boolean } = {},
): Promise<ChatResult> {
  const r = await chatWithinCaps(purpose, tier, system, user, maxTokens, opts.background === true);
  if (!r) throw new Error('AI spend cap or daily token budget reached');
  return r;
}

/**
 * Budget-checked structured call: validates the reply against `schema`, makes one repair call if needed,
 * and returns null (fail closed) when the budget is spent, the model is unavailable or output stays invalid.
 * Callers treat null as "use deterministic mode".
 */
export async function completeJson<T>(
  purpose: string,
  tier: Tier,
  system: string,
  user: string,
  maxTokens: number,
  schema: z.ZodType<T>,
  opts: { background?: boolean } = {},
): Promise<T | null> {
  const tool = answerTool(schema);
  try {
    return await completeJsonWith(
      schema,
      async (repair) => {
        const prompt = repair ? `${user}\n\n${repair}` : user;
        const r = await chatWithinCaps(purpose, tier, system, prompt, maxTokens, opts.background === true, tool);
        return r?.text ?? null;
      },
      (error, attempt) => log.warn('llm.json.invalid', { purpose, attempt, error }),
    );
  } catch (e) {
    log.error('llm.call.failed', { purpose, message: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** Read-only pre-check of both limits (no reservation); chatJson enforces them atomically. */
export async function canAfford(tier: Tier, prompt: string, maxTokens: number, background = false): Promise<boolean> {
  const share = background ? BACKGROUND_SHARE : 1;
  if (!(await spend.canSpend(await estimateMicros(await resolveModel(tier), prompt.length, maxTokens), share)))
    return false;
  return budget.canSpend(estimateTokens(prompt, maxTokens));
}

/** Structured, quote-verified enrichment of a captured decision; null means "store it unenriched". */
export async function enrichDecision(
  c: DecisionCandidate,
  opts: { background?: boolean } = {},
): Promise<EnrichedDecision | null> {
  const p = buildEnrichPrompt(c);
  const raw = await completeJson('enrich', 'haiku', p.system, p.user, ENRICH_MAX_OUTPUT_TOKENS, EnrichedDecision, opts);
  return raw && finalizeEnrichment(raw, p.source, c);
}

async function recordUsage(purpose: string, model: string, input: number, output: number): Promise<void> {
  await sql
    .prepare(
      `INSERT INTO llm_usage (day, purpose, model, input_tokens, output_tokens, calls)
       VALUES (UTC_DATE(), ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE input_tokens = input_tokens + VALUES(input_tokens),
         output_tokens = output_tokens + VALUES(output_tokens), calls = calls + 1`,
    )
    .bindParams(purpose, model, input, output)
    .execute();
}

export async function usageToday(): Promise<{ calls: number; inputTokens: number; outputTokens: number }> {
  const r = await sql
    .prepare<{ calls: number | null; input_tokens: number | null; output_tokens: number | null }>(
      `SELECT SUM(calls) AS calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
       FROM llm_usage WHERE day = UTC_DATE()`,
    )
    .execute();
  const row = r.rows[0];
  return {
    calls: Number(row?.calls ?? 0),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
  };
}
