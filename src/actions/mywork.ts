// "Decisions for my work": the caller's open assigned work items (Teamwork Graph, as the user), each checked by
// the guard in dry-run mode. The issue key is passed, so a stored evaluation of the same text is reused at no AI
// cost; new AI comparisons share one small budget and the rest fall back to deterministic results.
import type { Adjudicator, DecisionsForWorkItemOutput } from '../contracts';
import { userAri } from '../twg/client';
import { USER_WORK_ITEMS, type WorkItemNode } from '../twg/queries';
import { isError, type ActionContext } from './decisions';
import { decisionsForWorkItemAction } from './guard';
import { CALL_TIMEOUT_MS, withTimeout } from './limits';
import { isIssueKey } from './visibility';

const MAX_WORK_ITEMS = 10;
const MAX_ADJUDICATIONS = 6;
const BUDGET_MS = 15_000;
const ITEM_MS = 8_000;
const PARALLEL = 3;

export interface MyWorkItem {
  issueKey: string;
  summary: string;
  url: string | null;
  findings: DecisionsForWorkItemOutput['findings'];
  openConflicts: DecisionsForWorkItemOutput['openConflicts'];
}
export interface MyWorkDecisions {
  /** work items with at least one applying decision or open conflict, in Teamwork Graph order */
  items: MyWorkItem[];
  /** how many work items were checked */
  checked: number;
  notes: string[];
}

/** At most `max` new AI comparisons across all runs; after that the adjudicator answers null (deterministic). */
export function sharedAdjudicator(adjudicate: Adjudicator | null, max: number): Adjudicator | null {
  if (!adjudicate) return null;
  let left = max;
  return (input, opts) => (left-- > 0 ? adjudicate(input, opts) : Promise.resolve(null));
}

export async function myWorkDecisions(
  ctx: ActionContext,
  accountId: string,
  budgetMs = BUDGET_MS,
): Promise<MyWorkDecisions> {
  const deadline = Date.now() + budgetMs;
  const notes: string[] = [];
  const assigned = await withTimeout(
    ctx
      .twg()
      .all<WorkItemNode>(
        'assignedWork',
        'atlassianUserAssignedJiraWorkItems',
        USER_WORK_ITEMS,
        { userId: userAri(accountId) },
        1,
      ),
    CALL_TIMEOUT_MS,
    { nodes: [], complete: false, notes: ['Teamwork Graph did not answer in time.'] },
  );
  notes.push(...assigned.notes);

  const open = new Map<string, WorkItemNode>();
  for (const n of assigned.nodes)
    if (n.__typename === 'JiraWorkItem' && n.key && isIssueKey(n.key) && n.status?.statusCategory?.key !== 'done')
      open.set(n.key, n);
  const work = [...open.values()].slice(0, MAX_WORK_ITEMS);
  if (open.size > work.length) notes.push(`Checked ${work.length} of your ${open.size} open assigned work items.`);
  if (open.size === 0)
    notes.push(
      assigned.complete
        ? 'Teamwork Graph lists no open work items assigned to you.'
        : 'No assigned work items could be read from Teamwork Graph.',
    );

  const shared = { ...ctx, adjudicate: sharedAdjudicator(ctx.adjudicate, MAX_ADJUDICATIONS) };
  const results: (Awaited<ReturnType<typeof decisionsForWorkItemAction>> | null | undefined)[] = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < work.length; i = next++) {
      const left = deadline - Date.now();
      if (left < 1_000) continue; // stays undefined: not checked
      results[i] = await withTimeout(
        decisionsForWorkItemAction({ issueKey: work[i]!.key! }, shared),
        Math.min(ITEM_MS, left),
        null,
      );
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));

  const items: MyWorkItem[] = [];
  let checked = 0;
  let hidden = 0;
  let late = 0;
  work.forEach((n, i) => {
    const r = results[i];
    if (!r) return void late++;
    if (isError(r)) return void hidden++;
    checked++;
    notes.push(...r.notes);
    if (!r.findings.length && !r.openConflicts.length) return;
    items.push({
      issueKey: r.issueKey,
      summary: n.summary ?? '',
      url: n.webUrl && /^https:\/\//i.test(n.webUrl) ? n.webUrl : null,
      findings: r.findings,
      openConflicts: r.openConflicts,
    });
  });
  if (late) notes.push(`${late} work item(s) were not checked in time. Open them to see their decisions.`);
  if (hidden) notes.push(`${hidden} work item(s) could not be read with your access.`);
  if (checked && !items.length) notes.push('No recorded decision applies to your checked work items.');
  return { items, checked, notes: [...new Set([...notes, ...ctx.visibility.notes()])] };
}
