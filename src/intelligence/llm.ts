import { chat, list } from '@forge/llm';
import { sql } from '@forge/sql';
import { log } from '../platform/log';
import { pickModel, type Tier } from './models';

// Thin Forge LLM adapter. Sampling parameters are not sent: several current models reject `temperature`,
// so determinism comes from strict JSON prompts, schema validation and quote verification instead.

export async function resolveModel(tier: Tier): Promise<string | null> {
  const { models } = await list();
  return pickModel(models, tier);
}

export interface ChatResult {
  model: string;
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export async function chatJson(
  purpose: string,
  tier: Tier,
  system: string,
  user: string,
  maxTokens: number,
): Promise<ChatResult> {
  const model = await resolveModel(tier);
  if (!model) throw new Error(`no active ${tier} model`);
  const started = Date.now();
  const res = await chat({
    model,
    max_completion_tokens: maxTokens,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });
  const content = res.choices[0]?.message.content;
  const text = typeof content === 'string' ? content : (content ?? []).map((p) => p.text).join('');
  const inputTokens = res.usage?.input_tokens ?? 0;
  const outputTokens = res.usage?.output_tokens ?? 0;
  await recordUsage(purpose, model, inputTokens, outputTokens);
  log.info('llm.chat', { purpose, model, inputTokens, outputTokens, ms: Date.now() - started });
  return { model, text, inputTokens, outputTokens };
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
