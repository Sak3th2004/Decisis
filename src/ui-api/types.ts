// Resolver output shapes shared by the resolvers and both frontends (UI Kit byline, Custom UI Register).
// Type-only imports keep this file free of server code so the Custom UI bundle can import it.
import type { ConflictState, DecisionStatus, PrecedentEntry, SourceType, Verdict } from '../contracts';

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
}
export interface RegisterPage {
  items: RegisterRow[];
  nextCursor: string | null;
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
