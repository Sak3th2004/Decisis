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
import { runGuard, type GuardResult } from '../guard/pipeline';
import { isError, loadVisible, type ActionContext } from './decisions';
import { actionError, type ActionError } from './limits';
import { canSeeDecision } from './visibility';

/** Adjudication time inside the 8 s action budget. */
const GUARD_BUDGET_MS = 5_000;

const NOT_APPROVAL = 'This is not an approval: only recorded decisions can be checked.';

/** Caller-scoped guard deps: decisions the caller cannot view are never judged, counted or reported. */
const callerGuard = (ctx: ActionContext) => ({
  db: ctx.db,
  adjudicate: ctx.adjudicate,
  canViewIssue: ctx.visibility.canSeeIssue,
  canSeeDecision: (id: string) => canSeeDecision(ctx.db, ctx.visibility, id),
});

/** Defence in depth (the guard already skipped them): drop any finding the caller cannot view, silently. */
async function visibleFindings(ctx: ActionContext, findings: FindingWithPrecedents[]) {
  const shown: FindingWithPrecedents[] = [];
  for (const f of findings) if (!isError(await loadVisible(ctx, f.decisionId))) shown.push(f);
  return shown;
}

/**
 * What the check covered. `verified` holds only when every finding shown is AI-verified, or when no decision was
 * close enough to compare at all; anything that limited the check is named in the notes.
 */
function assess(result: GuardResult, shown: FindingWithPrecedents[], ai: boolean) {
  const limits: string[] = [];
  const unverified = shown.some((f) => !f.verified);
  if (result.stats.deterministic || (!ai && unverified))
    limits.push(ai ? 'AI comparison unavailable or its budget reached' : 'AI comparison unavailable');
  else if (unverified) limits.push('some AI findings could not be checked against their sources');
  const notes: string[] = [];
  if (limits.length)
    notes.push(`Check was limited (${limits.join('; ')}): treat unverified findings as possible conflicts.`);
  else if (!shown.length)
    notes.push(
      result.stats.candidates
        ? `No applicable decision found in a completed check: ${result.stats.candidates} candidate decision(s) were compared and none apply. ${NOT_APPROVAL}`
        : `No applicable decision found in a completed check: no recorded decision is close enough to compare. ${NOT_APPROVAL}`,
    );
  const verified = shown.length ? shown.every((f) => f.verified) : result.stats.candidates === 0;
  return { verified, notes };
}

export async function checkProposalAction(input: CheckProposalInput, ctx: ActionContext): Promise<CheckProposalOutput> {
  const result = await runGuard(
    callerGuard(ctx),
    { issueKey: null, text: input.text, project: input.project ?? null },
    { mode: 'dryRun', budgetMs: GUARD_BUDGET_MS },
  );
  const shown = await visibleFindings(ctx, result.findings);
  const conflicts = shown.filter((f) => f.verdict === 'CONFLICT');
  return {
    verdict: conflicts.length ? 'CONFLICT' : shown.some((f) => f.verdict === 'RELATED') ? 'RELATED' : 'CLEAR',
    findings: shown,
    ...assess(result, shown, ctx.adjudicate !== null),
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
    callerGuard(ctx),
    { issueKey: input.issueKey, text: issue.text, project: issue.project, labels: issue.labels },
    { mode: 'dryRun', budgetMs: GUARD_BUDGET_MS },
  );
  const shown = await visibleFindings(ctx, result.findings);

  // Conflicts raised on the current text against the current decision version and still awaiting the team.
  const open = await new ConflictsRepo(ctx.db).listByIssue(input.issueKey, ['OPEN', 'SUPERSEDING']);
  const decisions = new Map(
    (await new DecisionsRepo(ctx.db).getByIds([...new Set(open.map((c) => c.decisionId))])).map((d) => [d.id, d]),
  );
  const openConflicts: DecisionsForWorkItemOutput['openConflicts'] = [];
  for (const c of open.filter((c) => c.verdict === 'CONFLICT' && c.issueTextHash === result.textHash)) {
    const d = decisions.get(c.decisionId);
    if (d?.version !== c.decisionVersion) continue; // an older version's evaluation is history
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
  const { notes } = assess(result, shown, ctx.adjudicate !== null);
  return { issueKey: input.issueKey, findings: shown, openConflicts, notes };
}
