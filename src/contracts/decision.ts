import { z } from 'zod';

export const DecisionStatus = z.enum(['PROPOSED', 'ACCEPTED', 'SUPERSEDED', 'DEPRECATED', 'REJECTED']);
export const SourceType = z.enum([
  'CONFLUENCE_DECISION_ITEM',
  'CONFLUENCE_DACI',
  'JIRA_COMMENT',
  'JIRA_DESCRIPTION',
  'MANUAL',
  'ROVO_PROPOSAL',
]);
export const Polarity = z.enum(['MUST', 'MUST_NOT', 'PREFER', 'AVOID']);
export const EventType = z.enum([
  'CAPTURED',
  'ENRICHED',
  'EDITED',
  'STATUS_CHANGED',
  'CONFLICT_RAISED',
  'EXCEPTION_GRANTED',
  'DISMISSED',
  'SUPERSEDED',
  'LINKED',
  'SOURCE_REMOVED',
]);

/** Human id shown everywhere: DEC-<seq>. */
export const DecisionRef = z.string().regex(/^DEC-\d{1,9}$/, 'Decision id must be DEC followed by a number');
export const decisionRef = (seq: number) => `DEC-${seq}`;

export const Scope = z.object({
  projects: z.array(z.string()).default([]),
  spaces: z.array(z.string()).default([]),
  components: z.array(z.string()).default([]),
  labels: z.array(z.string()).default([]),
  global: z.boolean().default(false),
});

export const Alternative = z.object({
  option: z.string(),
  reasonRejected: z.string().nullable().default(null),
  quote: z.string().nullable().default(null),
});

export const GuardPredicate = z.object({
  polarity: Polarity,
  subject: z.string().min(1).max(255),
  subjectTerms: z.array(z.string()),
  actionTerms: z.array(z.string()),
  conditionText: z.string().nullable(),
  /** Must be a verbatim (normalised) substring of the source excerpt. */
  quote: z.string().min(1),
});

export const DecisionSource = z.object({
  sourceType: SourceType,
  productRef: z.string(), // pageId / issueKey / commentId
  localId: z.string().nullable(), // ADF decisionItem localId when present
  url: z.string().url(),
  excerpt: z.string().max(2000),
  authorAccountId: z.string().nullable(),
  capturedAt: z.string(), // ISO-8601
});

export const DecisionRecord = z.object({
  id: z.string().uuid(),
  ref: DecisionRef,
  title: z.string().max(255),
  statement: z.string(),
  rationale: z.string().nullable(),
  alternatives: z.array(Alternative),
  status: DecisionStatus,
  scope: Scope,
  ownerAccountId: z.string().nullable(),
  decidedAt: z.string().nullable(),
  supersededBy: DecisionRef.nullable(),
  confidence: z.number().min(0).max(1),
  healthScore: z.number().min(0).max(100).nullable(),
  version: z.number().int().positive(),
  predicates: z.array(GuardPredicate),
  sources: z.array(DecisionSource),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** What capture hands to storage/enrichment before an id exists. */
export const DecisionCandidate = z.object({
  statement: z.string().min(1).max(2000),
  source: DecisionSource,
  headingPath: z.array(z.string()),
  /** Surrounding text given to enrichment as context (≤ ~1.5k tokens). */
  context: z.string().max(8000),
  confidence: z.number().min(0).max(1),
  spaceKey: z.string().nullable(),
  projectKey: z.string().nullable(),
});

export type DecisionStatus = z.infer<typeof DecisionStatus>;
export type SourceType = z.infer<typeof SourceType>;
export type Polarity = z.infer<typeof Polarity>;
export type EventType = z.infer<typeof EventType>;
export type Scope = z.infer<typeof Scope>;
export type GuardPredicate = z.infer<typeof GuardPredicate>;
export type DecisionSource = z.infer<typeof DecisionSource>;
export type DecisionRecord = z.infer<typeof DecisionRecord>;
export type DecisionCandidate = z.infer<typeof DecisionCandidate>;
