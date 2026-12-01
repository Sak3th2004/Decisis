// Permission-aware reads: a decision's content is returned only when the caller can view at least one of its
// sources. The probe (asUser product REST call) is injected; results are cached for one invocation only.
import type { DecisionSource } from '../contracts';
import type { Db } from '../db/db';
import { SourcesRepo } from '../db/sources';

export type Target =
  | { kind: 'page'; pageId: string }
  | { kind: 'issue'; issueKey: string }
  | { kind: 'comment'; issueKey: string; commentId: string };

/** true = visible, false = denied/not found, null = could not be confirmed (treated as hidden). */
export type Probe = (target: Target) => Promise<boolean | null>;

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,9}-\d+$/;
const BROWSE = /\/browse\/([A-Z][A-Z0-9_]{1,9}-\d+)/;

export const isIssueKey = (s: string) => ISSUE_KEY.test(s);

function issueKeyFrom(source: DecisionSource): string | null {
  if (ISSUE_KEY.test(source.productRef)) return source.productRef;
  try {
    return BROWSE.exec(new URL(source.url).pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** What to check for a source; null when it cannot be checked (then it never counts as visible). */
export function targetOf(source: DecisionSource): Target | null {
  switch (source.sourceType) {
    case 'CONFLUENCE_DECISION_ITEM':
    case 'CONFLUENCE_DACI':
      return /^\d+$/.test(source.productRef) ? { kind: 'page', pageId: source.productRef } : null;
    case 'JIRA_COMMENT': {
      const issueKey = issueKeyFrom(source);
      return issueKey && /^\d+$/.test(source.productRef)
        ? { kind: 'comment', issueKey, commentId: source.productRef }
        : null;
    }
    default: {
      // JIRA_DESCRIPTION, and MANUAL / ROVO_PROPOSAL recorded against a work item
      const issueKey = issueKeyFrom(source);
      return issueKey ? { kind: 'issue', issueKey } : null;
    }
  }
}

const keyOf = (t: Target) =>
  t.kind === 'page' ? `page:${t.pageId}` : t.kind === 'issue' ? `issue:${t.issueKey}` : `comment:${t.commentId}`;

export type Visibility = ReturnType<typeof createVisibility>;

export function createVisibility(probe: Probe) {
  const cache = new Map<string, Promise<boolean | null>>();
  const unconfirmed = new Set<string>();

  function check(t: Target): Promise<boolean | null> {
    const key = keyOf(t);
    let p = cache.get(key);
    if (!p) {
      p = probe(t)
        .catch(() => null)
        .then((v) => {
          if (v === null) unconfirmed.add(key);
          return v;
        });
      cache.set(key, p);
    }
    return p;
  }

  async function canSee(source: DecisionSource): Promise<boolean> {
    const t = targetOf(source);
    return t ? (await check(t)) === true : false;
  }

  return {
    canSee,
    canSeeIssue: async (issueKey: string) =>
      ISSUE_KEY.test(issueKey) && (await check({ kind: 'issue', issueKey })) === true,
    canSeePage: async (pageId: string) => /^\d+$/.test(pageId) && (await check({ kind: 'page', pageId })) === true,
    /** The sources the caller can view, in their original order. */
    async visibleSources<S extends DecisionSource>(sources: readonly S[]): Promise<S[]> {
      const seen = await Promise.all(sources.map(canSee));
      return sources.filter((_, i) => seen[i]);
    },
    /** Notes describing checks that could not be completed. */
    notes(): string[] {
      return unconfirmed.size
        ? [`Access to ${unconfirmed.size} source item(s) could not be confirmed, so content from them was left out.`]
        : [];
    },
  };
}

/** Can the caller view this decision (uuid)? Yes when at least one of its sources is visible to them. */
export async function canSeeDecision(db: Db, visibility: Visibility, decisionId: string): Promise<boolean> {
  return (await visibility.visibleSources(await new SourcesRepo(db).listByDecision(decisionId))).length > 0;
}
