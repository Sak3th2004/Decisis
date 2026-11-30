// Resolver output shapes shared by the resolvers and both frontends (UI Kit byline, Custom UI Register).
// Type-only imports keep this file free of server code so the Custom UI bundle can import it.
import type {
  Alternative,
  Applicability,
  ConflictState,
  DecisionStatus,
  EventType,
  Polarity,
  PrecedentEntry,
  Scope,
  SourceType,
  Verdict,
} from '../contracts';
import type { z } from 'zod';

export interface Person {
  accountId: string;
  /** null when the name could not be read (hidden profile, lookup failed) */
  name: string | null;
}

// ---------- Decision Register ----------
export const REGISTER_SORTS = ['activity', 'newest', 'oldest', 'health'] as const;
export type RegisterSort = (typeof REGISTER_SORTS)[number];
export const HEALTH_BANDS = ['healthy', 'watch', 'pressure', 'unscored'] as const;
export type HealthBand = (typeof HEALTH_BANDS)[number];
/** Architecture §5.5: a decision is under pressure below 60. */
export const UNDER_PRESSURE_BELOW = 60; // same as HEALTH.pressureScore (src/domain/health), which the UI bundle cannot import
export const HEALTHY_FROM = 80;
export const healthBand = (score: number | null): HealthBand =>
  score === null
    ? 'unscored'
    : score >= HEALTHY_FROM
      ? 'healthy'
      : score >= UNDER_PRESSURE_BELOW
        ? 'watch'
        : 'pressure';
/** Owner filter value for decisions without an owner (account ids never look like this). */
export const NO_OWNER = 'none';

export interface RegisterRow {
  id: string;
  ref: string;
  title: string;
  statement: string;
  status: DecisionStatus;
  owner: { accountId: string; name: string | null } | null;
  decidedAt: string | null;
  updatedAt: string;
  sources: { type: SourceType; url: string }[];
  healthScore: number | null;
  /** CONFLICT verdicts still OPEN or SUPERSEDING */
  openConflicts: number;
}
export interface RegisterPage {
  items: RegisterRow[];
  nextCursor: string | null;
  /** a ranked text search returned only its best matches; more may exist (refine the search to see them) */
  topOnly: boolean;
  /** decisions on this page left out because the caller cannot view any of their sources */
  hidden: number;
}
/** Values for the Register's filter menus. */
export interface RegisterFacets {
  projects: string[];
  spaces: string[];
  owners: Person[];
}

// ---------- Decision detail ----------
/** One decision_events row as the detail timeline shows it; work item details only when the caller can view it. */
export interface TimelineEntry {
  id: string;
  type: EventType;
  at: string;
  /** null = Precedent itself */
  actor: Person | null;
  issueKey: string | null;
  /** exception justification / dismissal reason */
  note: string | null;
  /** STATUS_CHANGED: conflict state moves; CAPTURED: initial status */
  from: string | null;
  to: string | null;
  /** EDITED: new version */
  version: number | null;
  /** LINKED: a Confluence page the caller can view */
  pageId: string | null;
}

export interface DetailConflict {
  id: string;
  issueKey: string;
  /** site-relative browse link */
  issueLink: string;
  state: ConflictState;
  verified: boolean;
  confidence: number;
  decisionQuote: string;
  workItemQuote: string;
  explanation: string;
  resolvedBy: Person | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * healthOf() from src/domain/health, unchanged (that module is server code, so the Custom UI reads this mirror;
 * a contract test keeps the two assignable).
 */
export interface HealthView {
  score: number;
  underPressure: boolean;
  /** points taken off, per rule; score = 100 - their sum */
  penalties: {
    noRationale: number;
    noOwner: number;
    openConflicts: number;
    exceptions: number;
    staleButActive: number;
  };
  inputs: {
    hasRationale: boolean;
    hasOwner: boolean;
    openConflicts30d: number;
    exceptions90d: number;
    ageDays: number;
    linkedActivity30d: number;
  };
}

/** A contradictionsFor() item from src/guard/radar, unchanged, plus the other decision's current status. */
export interface Contradiction {
  decisionId: string;
  ref: string;
  title: string;
  verdict: Verdict;
  verified: boolean;
  confidence: number;
  quotes: { thisDecision: string; otherDecision: string };
  explanation: string;
  at: string;
  status: DecisionStatus;
}

/**
 * The getImpactGraph result as the detail view reads it. Mirrors ImpactGraph in ./impact (which pulls in server
 * code, so the Custom UI cannot import it); a contract test keeps the two assignable.
 */
export interface ImpactGraphView {
  nodes: { id: string; type: string; label: string; url?: string }[];
  edges: { from: string; to: string; relation: string }[];
  truncated: boolean;
  notes: string[];
}

export interface DecisionDetail {
  id: string;
  ref: string;
  title: string;
  statement: string;
  rationale: string | null;
  alternatives: z.infer<typeof Alternative>[];
  status: DecisionStatus;
  scope: Scope;
  owner: Person | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  confidence: number;
  healthScore: number | null;
  /** the decision that replaced this one; title only when the caller can view it */
  supersededBy: { ref: string; title: string | null } | null;
  predicates: { polarity: Polarity; subject: string; conditionText: string | null; quote: string }[];
  sources: { type: SourceType; url: string; excerpt: string; capturedAt: string }[];
  hiddenSources: number;
  timeline: TimelineEntry[];
  /** total events; the timeline holds the latest ones */
  timelineTotal: number;
  conflicts: DetailConflict[];
  hiddenConflicts: number;
  notes: string[];
  /** Optional blocks: present only when their provider is wired in and returned data. */
  health?: HealthView;
  contradictions?: Contradiction[];
  /** optional blocks whose data could not be loaded right now (shown as a partial state, never as "none") */
  unavailable: ('health' | 'contradictions')[];
  /** the caller may change this decision's status (owner, source author or Jira administrator) */
  canManage: boolean;
  /** statuses the caller may move it to; SUPERSEDED means "superseded by another decision" */
  allowedTransitions: DecisionStatus[];
}

// ---------- Dashboard ----------
export type AttentionReason = 'LOW_HEALTH' | 'EXCEPTIONS' | 'NO_RATIONALE' | 'NO_OWNER';
export interface DashboardDecision {
  ref: string;
  title: string;
  status: DecisionStatus;
  healthScore: number | null;
  exceptions90d: number;
  reasons: AttentionReason[];
}
export interface Dashboard {
  generatedAt: string;
  decisions: {
    total: number;
    byStatus: Record<DecisionStatus, number>;
    /** among binding and proposed decisions */
    missingRationale: number;
    missingOwner: number;
    underPressure: number;
  };
  conflicts: {
    open: number;
    opened7d: number;
    opened30d: number;
    byState: Record<ConflictState, number>;
    /** share of handled conflicts that people dismissed as not real; null when none were handled */
    dismissalRate: number | null;
    handled: number;
  };
  capture: {
    last30d: number;
    bySource: { type: SourceType; count: number }[];
    /** oldest first, 30 entries, UTC days */
    byDay: { day: string; count: number }[];
  };
  /** null when the spend status could not be read */
  ai: { spentUsd: number; capUsd: number; exhausted: boolean; calls30d: number; tokens30d: number } | null;
  underPressure: DashboardDecision[];
  needsAttention: DashboardDecision[];
  /** list entries left out because the caller cannot view their sources */
  hidden: number;
}

export interface PageDecision {
  ref: string;
  title: string;
  excerpt: string;
  status: DecisionStatus;
  /** Register deep link, relative to the site root */
  link: string;
}
/** `visible: false` when the caller cannot view the page: the byline then shows nothing. */
export interface PageDecisions {
  visible: boolean;
  decisions: PageDecision[];
}

// ---------- Jira issue panel (Decision Guard) ----------
/** One stored evaluation of a decision against this work item, as the panel shows it. */
export interface GuardItem {
  /** conflict row id, used for resolveConflict */
  id: string;
  /** why the decision applies to this work item */
  applies?: Applicability;
  decision: {
    ref: string;
    title: string;
    statement: string;
    status: DecisionStatus;
    ownerAccountId: string | null;
    /** Register deep link, relative to the site root */
    link: string;
  };
  verdict: Verdict;
  state: ConflictState;
  confidence: number;
  verified: boolean;
  decisionQuote: string;
  workItemQuote: string;
  explanation: string;
  resolvedBy: string | null;
  resolutionNote: string | null;
  updatedAt: string;
  /** Past exceptions to the same decision (open conflicts only). */
  precedents: PrecedentEntry[];
}

export interface IssueGuard {
  /** CONFLICT verdicts still open (OPEN or SUPERSEDING) */
  conflicts: GuardItem[];
  /** CONFLICT verdicts a person already acknowledged, dismissed or resolved */
  resolved: GuardItem[];
  related: GuardItem[];
  /** No evaluation yet and the work item changed in the last two minutes: the guard is still running. */
  checking: boolean;
  /** The AI budget or spend cap is reached: new results are deterministic and marked unverified. */
  aiLimited: boolean;
}

export interface RecordedDecision {
  ref: string;
  link: string;
  /** false when the same statement was already recorded: `ref` is that decision */
  created: boolean;
  enriched: boolean;
}
