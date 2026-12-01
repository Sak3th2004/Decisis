// Done gate: a workflow validator blocks a transition while the work item has an unanswered conflict.
// Only conflicts nobody has acted on block: once someone complies, records an exception (ACK), supersedes or
// dismisses, the team has made a call and the work may move on.
import type { Db } from '../db/db';
import { ConflictsRepo } from '../db/conflicts';
import { DecisionsRepo } from '../db/decisions';
import { workItemHash } from './pipeline';

const CLOSED = new Set(['SUPERSEDED', 'DEPRECATED', 'REJECTED']);
const SHOWN_REFS = 3;

/**
 * Refs (DEC-n) of decisions this work item conflicts with and nobody has answered yet: a CONFLICT verdict on the
 * work item's current text against the decision's current version, still OPEN, and the decision still binding.
 */
export async function blockingConflicts(db: Db, issueKey: string, text: string): Promise<string[]> {
  const open = (await new ConflictsRepo(db).listByIssue(issueKey, ['OPEN'])).filter((c) => c.verdict === 'CONFLICT');
  if (!open.length) return [];
  const hash = workItemHash(text);
  const decisions = new Map(
    (await new DecisionsRepo(db).getByIds([...new Set(open.map((c) => c.decisionId))])).map((d) => [d.id, d]),
  );
  const refs = new Set<string>();
  for (const c of open) {
    const d = decisions.get(c.decisionId);
    if (d && !CLOSED.has(d.status) && c.issueTextHash === hash && c.decisionVersion === d.version) refs.add(d.ref);
  }
  // refs share a prefix: compare their numbers, so 2 sorts before 10
  return [...refs].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

/** The message Jira shows on the blocked transition. It names refs only: the mover may not be allowed to read the
 * decision's source, and the Decisis panel shows each reader only what they can see. */
export function gateMessage(issueKey: string, refs: readonly string[]): string {
  const shown = refs.slice(0, SHOWN_REFS).join(', ');
  const more = refs.length > SHOWN_REFS ? ` and ${refs.length - SHOWN_REFS} more` : '';
  const what = refs.length === 1 ? 'a team decision' : 'team decisions';
  return (
    `Decisis: ${issueKey} conflicts with ${what} (${shown}${more}) that nobody has answered yet. ` +
    'Open the Decisis panel on this work item and comply, record an exception, or supersede the decision, then try again.'
  );
}
