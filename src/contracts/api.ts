import { z } from 'zod';
import { DecisionRef, DecisionStatus, EventType } from './decision';
import { ConflictState, Finding, ResolutionAction } from './guard';

// ---------- envelopes ----------
export const ErrorBody = z.object({ code: z.string(), message: z.string() });
/** UI resolvers return this envelope; never throw raw errors to the UI. */
export type ResolverResult<T> = { ok: true; data: T } | { ok: false; error: z.infer<typeof ErrorBody> };
export const ok = <T>(data: T): ResolverResult<T> => ({ ok: true, data });
export const err = (code: string, message: string): ResolverResult<never> => ({ ok: false, error: { code, message } });

const IssueKey = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{1,9}-\d+$/, 'Work item key must be a project key, a hyphen and a number');
const notes = z.array(z.string());

// ---------- Rovo actions / MCP tools (all GET, ≤ 25 items, ≤ 200 KB) ----------
export const SearchDecisionsInput = z.object({
  query: z.string().min(1).max(500),
  status: z.enum(['ACCEPTED', 'PROPOSED', 'SUPERSEDED', 'ALL']).default('ACCEPTED'),
  project: z.string().max(20).optional(),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});
export const DecisionSummary = z.object({
  id: DecisionRef,
  title: z.string(),
  statement: z.string(),
  status: DecisionStatus,
  owner: z.object({ accountId: z.string(), name: z.string().optional() }).nullable(),
  decidedAt: z.string().nullable(),
  url: z.string(),
  score: z.number().optional(),
});
export const SearchDecisionsOutput = z.object({ decisions: z.array(DecisionSummary), notes });

export const GetDecisionInput = z.object({ decisionId: DecisionRef });
export const ExceptionEntry = z.object({ issueKey: z.string(), note: z.string(), by: z.string(), at: z.string() });

export const CheckProposalInput = z.object({
  text: z.string().min(1).max(4000),
  project: z.string().max(20).optional(),
});
export const CheckProposalOutput = z.object({
  verdict: z.enum(['CONFLICT', 'RELATED', 'CLEAR']),
  findings: z.array(Finding),
  verified: z.boolean(),
  notes,
});

export const DecisionsForWorkItemInput = z.object({ issueKey: IssueKey });
export const DecisionsForWorkItemOutput = z.object({
  issueKey: z.string(),
  findings: z.array(Finding),
  openConflicts: z.array(Finding.extend({ state: ConflictState })),
  notes,
});

export const DecisionStakeholdersInput = z.object({ decisionId: DecisionRef });
const Person = z.object({ accountId: z.string(), name: z.string().optional() });
export const DecisionStakeholdersOutput = z.object({
  owner: Person.nullable(),
  pageOwners: z.array(Person),
  contributors: z.array(Person),
  teams: z.array(z.object({ name: z.string(), members: z.array(Person) })),
  notes,
});

export const DecisionTimelineInput = z.object({ decisionId: DecisionRef });
export const DecisionTimelineOutput = z.object({
  events: z.array(z.object({ type: EventType, at: z.string(), actor: z.string().nullable(), summary: z.string() })),
  notes,
});

// ---------- UI resolvers ----------
export const IssueKeyInput = z.object({ issueKey: IssueKey });
export const ResolveConflictInput = z
  .object({ conflictId: z.string().uuid(), action: ResolutionAction, note: z.string().max(2000).default('') })
  .refine((v) => v.action !== 'ACK' || v.note.trim().length >= 10, {
    message: 'Acknowledging needs a justification of at least 10 characters',
    path: ['note'],
  });
export const RecordDecisionInput = z.object({
  statement: z.string().min(10).max(2000),
  rationale: z.string().max(2000).optional(),
  // required: a decision with no source is visible to nobody, yet would claim its statement for later captures
  issueKey: IssueKey,
});
export const ListDecisionsInput = z.object({
  status: z.array(DecisionStatus).optional(),
  query: z.string().max(500).optional(),
  space: z.string().optional(),
  project: z.string().optional(),
  cursor: z.string().nullable().default(null),
  limit: z.number().int().min(1).max(50).default(25),
});
export const PageDecisionsInput = z.object({ pageId: z.string().regex(/^\d+$/) });

export type SearchDecisionsInput = z.infer<typeof SearchDecisionsInput>;
export type SearchDecisionsOutput = z.infer<typeof SearchDecisionsOutput>;
export type DecisionSummary = z.infer<typeof DecisionSummary>;
export type CheckProposalInput = z.infer<typeof CheckProposalInput>;
export type CheckProposalOutput = z.infer<typeof CheckProposalOutput>;
export type DecisionsForWorkItemOutput = z.infer<typeof DecisionsForWorkItemOutput>;
export type DecisionStakeholdersOutput = z.infer<typeof DecisionStakeholdersOutput>;
export type DecisionTimelineOutput = z.infer<typeof DecisionTimelineOutput>;
export type ExceptionEntry = z.infer<typeof ExceptionEntry>;
export type ResolveConflictInput = z.infer<typeof ResolveConflictInput>;
export type RecordDecisionInput = z.infer<typeof RecordDecisionInput>;
export type ListDecisionsInput = z.infer<typeof ListDecisionsInput>;
