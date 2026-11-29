import { z } from 'zod';
import { DecisionRef } from './decision';

export const Verdict = z.enum(['CONFLICT', 'RELATED', 'ALIGNED', 'UNRELATED']);
export const ConflictState = z.enum(['OPEN', 'ACKNOWLEDGED', 'SUPERSEDING', 'DISMISSED', 'RESOLVED']);
export const ResolutionAction = z.enum(['ACK', 'SUPERSEDE', 'DISMISS', 'RESOLVE']);

/** One decision checked against one piece of work (issue or proposal text). */
export const Finding = z.object({
  decisionId: DecisionRef,
  title: z.string(),
  verdict: Verdict,
  confidence: z.number().min(0).max(1),
  /** true = LLM-adjudicated and both quotes verified; false = deterministic only. */
  verified: z.boolean(),
  decisionQuote: z.string(),
  workItemQuote: z.string(),
  explanation: z.string(),
  url: z.string(),
});

export const Conflict = Finding.extend({
  id: z.string().uuid(),
  issueKey: z.string(),
  decisionVersion: z.number().int(),
  state: ConflictState,
  resolvedBy: z.string().nullable(),
  resolutionNote: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Verdict = z.infer<typeof Verdict>;
export type ConflictState = z.infer<typeof ConflictState>;
export type ResolutionAction = z.infer<typeof ResolutionAction>;
export type Finding = z.infer<typeof Finding>;
export type Conflict = z.infer<typeof Conflict>;
