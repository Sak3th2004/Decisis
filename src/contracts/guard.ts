import { z } from 'zod';
import { DecisionRef, type GuardPredicate } from './decision';
import type { LlmVerdict } from './llm';

export const Verdict = z.enum(['CONFLICT', 'RELATED', 'ALIGNED', 'UNRELATED']);
export const ConflictState = z.enum(['OPEN', 'ACKNOWLEDGED', 'SUPERSEDING', 'DISMISSED', 'RESOLVED']);
export const ResolutionAction = z.enum(['ACK', 'SUPERSEDE', 'DISMISS', 'RESOLVE']);

/** One decision checked against one piece of work (issue or proposal text). */
/** Why a decision applies to the work: scope reason plus the work item's words that matched it. */
export const Applicability = z.object({
  /** GLOBAL: applies everywhere; PROJECT: names this project; LABEL: shares a label; SPACE_WIDE: written for a
   *  Confluence space and names no project, so it guards all projects; UNSCOPED: names no scope at all */
  reason: z.enum(['GLOBAL', 'PROJECT', 'LABEL', 'SPACE_WIDE', 'UNSCOPED']),
  project: z.string().nullable(),
  spaces: z.array(z.string()),
  labels: z.array(z.string()),
  matchedTerms: z.array(z.string()).max(8),
});
export type Applicability = z.infer<typeof Applicability>;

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
  applies: Applicability.optional(),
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

// ---------- Sprint 2 additions (guard ↔ adjudication ↔ UI) ----------

/** A past exception to the same decision, shown as precedent next to a new conflict. */
export const PrecedentEntry = z.object({
  decisionId: DecisionRef,
  issueKey: z.string(),
  note: z.string(),
  by: z.string().nullable(),
  at: z.string(),
  similarity: z.number().min(0).max(1),
});
export type PrecedentEntry = z.infer<typeof PrecedentEntry>;

/** Findings may carry precedents; absent means none were found or the lookup was skipped. */
export const FindingWithPrecedents = Finding.extend({ precedents: z.array(PrecedentEntry).max(3).optional() });
export type FindingWithPrecedents = z.infer<typeof FindingWithPrecedents>;

export interface AdjudicationInput {
  decision: {
    ref: string;
    title: string;
    statement: string;
    rationale: string | null;
    /** Verbatim source text; decisionQuote must verify against statement + this. */
    sourceExcerpt: string;
    predicates: GuardPredicate[];
  };
  /** Work item key, or null for a free-text proposal (check-proposal). */
  workItem: { key: string | null; text: string };
}
export interface AdjudicationResult {
  verdict: LlmVerdict;
  /** true only when both quotes verified against their sources. */
  verified: boolean;
  model: string;
  escalated: boolean;
}
/** Returns null when the LLM is unavailable, the budget is spent, the deadline passes or output stays invalid. */
export type Adjudicator = (
  input: AdjudicationInput,
  opts: { allowEscalation: boolean; deadlineMs: number },
) => Promise<AdjudicationResult | null>;

/** UI → guard lifecycle command; actor comes from the Forge context, never from the client. */
export interface ResolutionCommand {
  conflictId: string;
  action: ResolutionAction;
  note: string;
  actorAccountId: string;
}
