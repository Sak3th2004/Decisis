// check-proposal and decisions-for-work-item: the guard pipeline in dry-run mode (never writes), with every
// finding filtered by what the caller may see. Spend is bounded by the guard's own adjudication cap.
import type {
  CheckProposalInput,
  CheckProposalOutput,
  DecisionsForWorkItemOutput,
  FindingWithPrecedents,
} from '../contracts';
import { ConflictsRepo } from '../db/conflicts';
import { DecisionsRepo } from '../db/decisions';
import { runGuard } from '../guard/pipeline';
import { isError, loadVisible, type ActionContext } from './decisions';
import { actionError, type ActionError } from './limits';

/** Adjudication time inside the 8 s action budget. */
const GUARD_BUDGET_MS = 5_000;

const UNVERIFIED_NOTE =
  'Some findings are unverified (AI comparison unavailable or its spend cap reached): treat them as possible conflicts.';

async function visibleFindings(ctx: ActionContext, findings: FindingWithPrecedents[]) {
  const shown: FindingWithPrecedents[] = [];
  let hidden = 0;
  for (const f of findings) {
    const loaded = await loadVisible(ctx, f.decisionId);
    if (isError(loaded)) hidden++;
    else shown.push(f);
  }
  return { shown, hidden };
}

function notesFor(findings: FindingWithPrecedents[], hidden: number): string[] {
  const notes: string[] = [];
  if (hidden) notes.push(`${hidden} related decision(s) are not shown because you cannot view their sources.`);
  if (findings.some((f) => !f.verified)) notes.push(UNVERIFIED_NOTE);
  return notes;
}

export async function checkProposalAction(input: CheckProposalInput, ctx: ActionContext): Promise<CheckProposalOutput> {
  const result = await runGuard(
    { db: ctx.db, adjudicate: ctx.adjudicate },
    { issueKey: null, text: input.text, project: input.project ?? null },
    { mode: 'dryRun', budgetMs: GUARD_BUDGET_MS },
  );
  const { shown, hidden } = await visibleFindings(ctx, result.findings);
  const conflicts = shown.filter((f) => f.verdict === 'CONFLICT');
  return {
    verdict: conflicts.length ? 'CONFLICT' : shown.some((f) => f.verdict === 'RELATED') ? 'RELATED' : 'CLEAR',
    findings: shown,
    verified: shown.every((f) => f.verified),
    notes: [...notesFor(shown, hidden), ...(shown.length ? [] : ['No recorded decision applies to this proposal.'])],
  };
}

export async function decisionsForWorkItemAction(
  input: { issueKey: string },
  ctx: ActionContext,
): Promise<DecisionsForWorkItemOutput | ActionError> {
  // Read as the caller: a work item they cannot open is reported exactly like one that does not exist.
  const issue = await ctx.readIssue(input.issueKey);
  if (!issue) return actionError('NOT_FOUND', `${input.issueKey} was not found, or you do not have access to it.`);

  const result = await runGuard(
    { db: ctx.db, adjudicate: ctx.adjudicate },
    { issueKey: input.issueKey, text: issue.text, project: issue.project, labels: issue.labels },
    { mode: 'dryRun', budgetMs: GUARD_BUDGET_MS },
  );
  const { shown, hidden } = await visibleFindings(ctx, result.findings);

  // Conflicts already raised on this work item and still awaiting a decision from the team.
  const open = await new ConflictsRepo(ctx.db).listByIssue(input.issueKey, ['OPEN', 'SUPERSEDING']);
  const decisions = new Map(
    (await new DecisionsRepo(ctx.db).getByIds([...new Set(open.map((c) => c.decisionId))])).map((d) => [d.id, d]),
  );
  const openConflicts: DecisionsForWorkItemOutput['openConflicts'] = [];
  for (const c of open.filter((c) => c.verdict === 'CONFLICT')) {
    const d = decisions.get(c.decisionId);
    const loaded = d ? await loadVisible(ctx, d.ref) : null;
    if (!d || !loaded || isError(loaded)) continue;
    openConflicts.push({
      decisionId: d.ref,
      title: d.title,
      verdict: c.verdict,
      confidence: c.confidence,
      verified: c.verified,
      decisionQuote: c.decisionQuote,
      workItemQuote: c.workItemQuote,
      explanation: c.explanation,
      url: loaded.sources[0]?.url ?? '',
      state: c.state,
    });
  }
  return { issueKey: input.issueKey, findings: shown, openConflicts, notes: notesFor(shown, hidden) };
}
