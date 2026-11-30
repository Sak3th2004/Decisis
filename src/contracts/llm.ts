import { z } from 'zod';
import { Alternative, Polarity, Scope } from './decision';
import { Verdict } from './guard';

/**
 * Enrichment output. Every quote must be verified against the source; unverifiable fields become null.
 * Models often omit a field they would set to null, so nullable fields default to null instead of failing the answer.
 */
export const EnrichedDecision = z.object({
  title: z.string().min(1).max(120),
  rationale: z.string().nullable().default(null),
  rationaleQuote: z.string().nullable().default(null),
  alternatives: z.array(Alternative).max(5).default([]),
  scope: Scope,
  ownerHint: z.string().nullable().default(null),
  predicates: z
    .array(
      z.object({
        polarity: Polarity,
        subject: z.string().min(1),
        subjectTerms: z.array(z.string()).max(12),
        actionTerms: z.array(z.string()).max(12),
        conditionText: z.string().nullable().default(null),
        quote: z.string().min(1),
      }),
    )
    .max(5),
  /** words and short phrases engineers would use in work this decision governs (retrieval only, never evidence) */
  searchTerms: z.array(z.string()).max(40).default([]),
});

/** Adjudication output for one decision × work item pair. */
export const LlmVerdict = z.object({
  verdict: Verdict,
  confidence: z.number().min(0).max(1),
  decisionQuote: z.string(),
  workItemQuote: z.string(),
  explanation: z.string().max(400),
});

export type EnrichedDecision = z.infer<typeof EnrichedDecision>;
export type LlmVerdict = z.infer<typeof LlmVerdict>;
