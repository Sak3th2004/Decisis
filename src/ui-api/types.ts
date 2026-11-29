// Resolver output shapes shared by the resolvers and both frontends (UI Kit byline, Custom UI Register).
// Type-only imports keep this file free of server code so the Custom UI bundle can import it.
import type { DecisionStatus, SourceType } from '../contracts';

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
