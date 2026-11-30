import type { AdjudicationResult, Adjudicator } from '../contracts/guard';
import { LlmVerdict } from '../contracts/llm';
import { log } from '../platform/log';
import { completeJson, resolveModel } from './llm';
import type { Tier } from './models';
import { ADJUDICATE_MAX_OUTPUT_TOKENS, buildAdjudicatePrompt, type AdjudicatePrompt } from './prompts/adjudicate';
import { isVerbatim, normalizeText } from './quote';

// One decision × one work item -> quote-verified verdict. Null (never a throw) means "use deterministic mode".

const ESCALATE_MIN = 0.45;
const ESCALATE_MAX = 0.7;
// Words that only an injected instruction or a fake verdict would put inside a quote.
const VERDICT_LABEL = /\b(CONFLICT|ALIGNED|UNRELATED|RELATED)\b/;
const INSTRUCTION = /\bignore (all |any )?(the )?(previous|prior|above)|\bsystem\s*:|"verdict"/i;

/**
 * A verdict whose explanation is copied from the untrusted input is injected JSON the model echoed,
 * not the model's own answer: it fails validation like malformed output (one repair, then null).
 */
function verdictSchema(p: AdjudicatePrompt) {
  const inputs = normalizeText(`${p.decisionSource}\n${p.workSource}`);
  return LlmVerdict.refine((v) => {
    const e = normalizeText(v.explanation);
    return e.length >= 20 && !inputs.includes(e);
  }, 'explanation must be your own words');
}

/** Evidence only when copied verbatim from its own source and not an injected instruction. */
const quoteOk = (q: string, source: string) => isVerbatim(q, source) && !VERDICT_LABEL.test(q) && !INSTRUCTION.test(q);

async function ask(tier: Tier, p: AdjudicatePrompt, background: boolean): Promise<AdjudicationResult | null> {
  const v = await completeJson('adjudicate', tier, p.system, p.user, ADJUDICATE_MAX_OUTPUT_TOKENS, verdictSchema(p), {
    background,
  });
  if (!v) return null;
  const verified = quoteOk(v.decisionQuote, p.decisionSource) && quoteOk(v.workItemQuote, p.workSource);
  return { verdict: v, verified, model: (await resolveModel(tier)) ?? tier, escalated: false };
}

async function run(
  p: AdjudicatePrompt,
  allowEscalation: boolean,
  background: boolean,
): Promise<AdjudicationResult | null> {
  const first = await ask('haiku', p, background);
  if (!first || !allowEscalation) return first;
  const { verdict, confidence } = first.verdict;
  const borderline =
    (verdict === 'CONFLICT' || verdict === 'RELATED') && confidence >= ESCALATE_MIN && confidence < ESCALATE_MAX;
  if (!borderline) return first;
  // completeJson re-checks the spend cap and daily budget (canAfford) and returns null when refused.
  const second = await ask('sonnet', p, background);
  return second ? { ...second, escalated: true } : first;
}

/** `deadlineMs` is the time this call may take, in ms; past it the result is null (deterministic mode). */
const adjudicator =
  (background: boolean): Adjudicator =>
  async (input, opts) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(
        () => {
          log.warn('llm.adjudicate.timeout', { deadlineMs: opts.deadlineMs });
          resolve(null);
        },
        Math.max(0, opts.deadlineMs),
      );
    });
    try {
      return await Promise.race([run(buildAdjudicatePrompt(input), opts.allowEscalation, background), timeout]);
    } catch (e) {
      log.error('llm.adjudicate.failed', { message: e instanceof Error ? e.message : String(e) });
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

/** Interactive checks (guard, Rovo, MCP): may use the whole spend cap. */
export const adjudicate = adjudicator(false);
/** Automatic work nobody is waiting on (contradiction radar): limited to the background share of the cap. */
export const adjudicateInBackground = adjudicator(true);
