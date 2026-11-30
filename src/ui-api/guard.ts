// Resolver logic for the Jira issue panel (Decision Guard). The guard pipeline's effects and every Forge call are
// injected, so this runs against the in-memory database in tests (only the pure text hash is imported).
import { applicability, sharedStems } from '../guard/applies';
import {
  IssueKeyInput,
  ResolveConflictInput,
  err,
  ok,
  type PrecedentEntry,
  type ResolutionCommand,
  type ResolverResult,
} from '../contracts';
import type { Db } from '../db/db';
import { ConflictsRepo, type ConflictRow } from '../db/conflicts';
import { DecisionsRepo } from '../db/decisions';
import { S } from '../frontend/strings';
import { workItemHash } from '../guard/pipeline';
import { log } from '../platform/log';
import type { GuardItem, IssueGuard } from './types';

/** What the guard pipeline must provide. The orchestrator connects it in src/handlers/resolvers/guardWiring.ts. */
export interface GuardDeps {
  /** Validated state transition + timeline event. May throw (an error `code` of ILLEGAL_TRANSITION, STATE_CONFLICT or NOT_FOUND is shown as such). */
  applyResolution(db: Db, cmd: ResolutionCommand): Promise<unknown>;
  /**
   * Past exceptions to a decision, most similar first. `decisionId` is the decision's internal id (uuid); only
   * notes on work items `canViewIssue` confirms are returned.
   */
  findPrecedents(
    db: Db,
    decisionId: string,
    workItemText: string,
    excludeIssueKey: string | null,
    canViewIssue: (issueKey: string) => Promise<boolean>,
  ): Promise<PrecedentEntry[]>;
  enqueueGuard(issueKey: string, reason: 'recheck'): Promise<unknown>;
}

/** The work item as the calling user sees it; null when they cannot view it. */
export interface IssueView {
  /** summary + description as plain text */
  text: string;
  /** ISO-8601 time of the last change */
  updated: string;
  /** absolute browse URL */
  url: string;
}

/** Forge calls made as the user. */
export interface JiraAccess {
  readIssue(issueKey: string): Promise<IssueView | null>;
  canEditIssue(issueKey: string): Promise<boolean>;
}

export interface PanelEnv {
  registerPath: string;
  /** Can the caller view at least one source of this decision? Hidden decisions are never shown. */
  canSeeDecision: (decisionId: string) => Promise<boolean>;
  /** Can the caller view this work item? Precedent notes from items they cannot open are never shown. */
  canViewIssue: (issueKey: string) => Promise<boolean>;
  aiLimited: () => Promise<boolean>;
  now?: () => Date;
}

/** How long after a change the panel says "checking" while no evaluation exists yet. */
export const CHECKING_WINDOW_MS = 120_000;

const firstIssue = (e: { issues: { message: string }[] }) => e.issues[0]?.message ?? 'Invalid input';
const notReady = () => err('GUARD_NOT_READY', S.guardNotReady);
const OPEN_STATES = new Set(['OPEN', 'SUPERSEDING']);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function getIssueGuard(
  db: Db,
  raw: unknown,
  guard: GuardDeps | null,
  jira: JiraAccess,
  env: PanelEnv,
): Promise<ResolverResult<IssueGuard>> {
  if (!guard) return notReady();
  const parsed = IssueKeyInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { issueKey } = parsed.data;
  try {
    const issue = await jira.readIssue(issueKey);
    if (!issue) return err('FORBIDDEN', S.guardForbidden);

    // A decision is re-evaluated when the work item or the decision changes. Only the evaluation of the current
    // text against the current decision version is live; older ones are history (closed conflicts only).
    const all = await new ConflictsRepo(db).listByIssue(issueKey);
    const decisions = new Map(
      (await new DecisionsRepo(db).getByIds([...new Set(all.map((r) => r.decisionId))])).map((d) => [d.id, d]),
    );
    const hash = workItemHash(issue.text);
    const isCurrent = (r: ConflictRow) =>
      r.issueTextHash === hash && r.decisionVersion === decisions.get(r.decisionId)?.version;
    const current = new Set(all.filter(isCurrent).map((r) => r.id));
    // per decision: its current evaluation when there is one, else its latest closed conflict
    const rows = [...all].sort(
      (a, b) => Number(current.has(b.id)) - Number(current.has(a.id)) || b.createdAt.localeCompare(a.createdAt),
    );
    const seen = new Set<string>();
    const shown = rows.filter(
      (r) =>
        (current.has(r.id)
          ? r.verdict === 'CONFLICT' || r.verdict === 'RELATED'
          : r.verdict === 'CONFLICT' && r.state !== 'OPEN') &&
        !seen.has(r.decisionId) &&
        seen.add(r.decisionId),
    );
    const live = (i: GuardItem) => current.has(i.id) && i.verdict === 'CONFLICT' && OPEN_STATES.has(i.state);

    const toItem = async (r: ConflictRow): Promise<GuardItem | null> => {
      const d = decisions.get(r.decisionId);
      // a restricted source page must not leak its decision quote through the issue panel
      if (!d || !(await env.canSeeDecision(d.id))) return null;
      const open = current.has(r.id) && r.verdict === 'CONFLICT' && OPEN_STATES.has(r.state);
      const precedents = open
        ? await guard.findPrecedents(db, d.id, issue.text, issueKey, env.canViewIssue).catch((e: unknown) => {
            log.warn('ui.guard.precedents.failed', { ref: d.ref, message: message(e) });
            return [];
          })
        : [];
      return {
        id: r.id,
        // a Jira key is <project>-<number>: its project is everything before the last hyphen
        applies: applicability(
          d.scope,
          { project: issueKey.includes('-') ? issueKey.slice(0, issueKey.lastIndexOf('-')) : null },
          issue.text,
          sharedStems(issue.text, d),
        ),
        decision: {
          ref: d.ref,
          title: d.title,
          statement: d.statement,
          status: d.status,
          ownerAccountId: d.ownerAccountId,
          link: `${env.registerPath}/decision/${d.ref}`,
        },
        verdict: r.verdict,
        state: r.state,
        confidence: r.confidence,
        verified: r.verified,
        decisionQuote: r.decisionQuote,
        workItemQuote: r.workItemQuote,
        explanation: r.explanation,
        resolvedBy: r.resolvedBy,
        resolutionNote: r.resolutionNote,
        updatedAt: r.updatedAt,
        precedents,
      };
    };
    const items = (await Promise.all(shown.map(toItem))).filter((i): i is GuardItem => i !== null);

    const now = (env.now ?? (() => new Date()))().getTime();
    const changed = Date.parse(issue.updated);
    const checking = current.size === 0 && Number.isFinite(changed) && now - changed < CHECKING_WINDOW_MS;
    return ok({
      conflicts: items.filter(live),
      resolved: items.filter((i) => i.verdict === 'CONFLICT' && !live(i)),
      related: items.filter((i) => i.verdict === 'RELATED'),
      checking,
      aiLimited: await env.aiLimited().catch(() => false),
    });
  } catch (e) {
    log.error('ui.guard.failed', { issueKey, message: message(e) });
    return err('GUARD_FAILED', S.guardError);
  }
}

const TRANSITION_ERRORS = new Set(['ILLEGAL_TRANSITION', 'STATE_CONFLICT']);

/** Acknowledge / supersede / dismiss one conflict. The actor always comes from the Forge context. */
export async function resolveConflict(
  db: Db,
  raw: unknown,
  actorAccountId: unknown,
  guard: GuardDeps | null,
  jira: JiraAccess,
): Promise<ResolverResult<{ id: string; state: ConflictRow['state'] }>> {
  if (!guard) return notReady();
  if (typeof actorAccountId !== 'string' || !actorAccountId) return err('NO_USER', S.noUser);
  const parsed = ResolveConflictInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { conflictId, action, note } = parsed.data;
  const conflicts = new ConflictsRepo(db);
  try {
    const before = await conflicts.getById(conflictId);
    if (!before) return err('NOT_FOUND', S.conflictNotFound);
    if (!(await jira.canEditIssue(before.issueKey))) return err('FORBIDDEN', S.resolveForbidden);
    try {
      await guard.applyResolution(db, { conflictId, action, note: note.trim(), actorAccountId });
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      if (typeof code === 'string' && TRANSITION_ERRORS.has(code))
        return err('ILLEGAL_TRANSITION', S.illegalTransition);
      if (code === 'NOT_FOUND') return err('NOT_FOUND', S.conflictNotFound);
      throw e;
    }
    const after = await conflicts.getById(conflictId);
    if (!after || after.state === before.state) return err('ILLEGAL_TRANSITION', S.illegalTransition);
    return ok({ id: after.id, state: after.state });
  } catch (e) {
    log.error('ui.resolve.failed', { conflictId, action, message: message(e) });
    return err('RESOLVE_FAILED', S.resolveError);
  }
}

/** Queue a fresh guard run for the work item (the panel then polls getIssueGuard). */
export async function recheckIssue(
  raw: unknown,
  guard: GuardDeps | null,
  jira: JiraAccess,
): Promise<ResolverResult<{ queued: true }>> {
  if (!guard) return notReady();
  const parsed = IssueKeyInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { issueKey } = parsed.data;
  try {
    if (!(await jira.readIssue(issueKey))) return err('FORBIDDEN', S.guardForbidden);
    await guard.enqueueGuard(issueKey, 'recheck');
    return ok({ queued: true });
  } catch (e) {
    log.error('ui.recheck.failed', { issueKey, message: message(e) });
    return err('RECHECK_FAILED', S.recheckError);
  }
}
