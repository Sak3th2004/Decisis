// Decision lifecycle: status changes (accept, reject, deprecate, reinstate, reopen) and supersession.
// DecisionsRepo.updateVersioned gives optimistic concurrency and appends the event; legality is decided here.
// Callers check visibility and rights first (mayManage); nothing here talks to a product API.
import type { DecisionStatus, GuardJob } from '../contracts';
import { ConflictsRepo } from '../db/conflicts';
import { DbError, type Db } from '../db/db';
import { DecisionsRepo, type DecisionRow } from '../db/decisions';
import { SourcesRepo } from '../db/sources';
import { log } from '../platform/log';

/** Legal status changes. SUPERSEDED is reached only through supersede(), which needs a successor. */
export const DECISION_TRANSITIONS: Readonly<Record<DecisionStatus, readonly DecisionStatus[]>> = {
  PROPOSED: ['ACCEPTED', 'REJECTED'],
  ACCEPTED: ['DEPRECATED'],
  REJECTED: ['PROPOSED'],
  DEPRECATED: ['ACCEPTED'],
  SUPERSEDED: [],
};

/** What a manager may do from `status`, supersession included (shown as its own action). */
export const allowedTransitions = (status: DecisionStatus): DecisionStatus[] => [
  ...DECISION_TRANSITIONS[status],
  ...(status === 'ACCEPTED' ? (['SUPERSEDED'] as const) : []),
];

export const NOTE_MAX = 2000;
/** Conflicts closed and work items rechecked per supersession; the rest wait for the nightly reconcile. */
export const SUPERSEDE_CONFLICTS_MAX = 50;
const CHAIN_MAX = 50;

export type LifecycleErrorCode = 'NOT_FOUND' | 'INVALID_TRANSITION' | 'STATE_CONFLICT' | 'CYCLE' | 'NOT_ALLOWED';
export type LifecycleError = { ok: false; error: { code: LifecycleErrorCode; message: string } };
export const fail = (code: LifecycleErrorCode, message: string): LifecycleError => ({
  ok: false,
  error: { code, message },
});

/**
 * Rights to change a decision: its owner, an author of one of its sources, or a Jira administrator. The admin
 * check (a product call as the user) runs only when the cheap checks fail.
 */
export async function mayManage(
  d: { ownerAccountId: string | null; originalAuthorAccountId: string | null },
  accountId: string,
  isAdmin: () => Promise<boolean>,
): Promise<boolean> {
  if (!accountId) return false;
  if (d.ownerAccountId === accountId) return true;
  // Only the ORIGINAL source's author: restating a decision in a later comment attaches another source to it, and
  // that must not let anyone who can comment on a work item deprecate or supersede the team's decision.
  if (d.originalAuthorAccountId === accountId) return true;
  return isAdmin().catch(() => false);
}

/** Who may manage `d`: its owner and the author of its first source (source ids are insert-time ordered). */
export async function managers(
  db: Db,
  d: { id: string; ownerAccountId: string | null },
): Promise<{ ownerAccountId: string | null; originalAuthorAccountId: string | null }> {
  return { ownerAccountId: d.ownerAccountId, originalAuthorAccountId: await new SourcesRepo(db).originalAuthor(d.id) };
}

const cleanNote = (note: string | undefined) => note?.trim().slice(0, NOTE_MAX) || null;

/** updateVersioned with its concurrency errors as data. */
async function versioned(
  run: () => Promise<DecisionRow>,
): Promise<{ ok: true; decision: DecisionRow } | LifecycleError> {
  try {
    return { ok: true, decision: await run() };
  } catch (e) {
    if (e instanceof DbError && e.code === 'VERSION_CONFLICT')
      return fail('STATE_CONFLICT', 'The decision changed meanwhile. Reload and try again.');
    if (e instanceof DbError && e.code === 'NOT_FOUND') return fail('NOT_FOUND', 'Decision not found');
    throw e;
  }
}

export interface StatusChange {
  decisionId: string;
  to: DecisionStatus;
  actorAccountId: string;
  note?: string;
  now?: Date;
}

/** Moves a decision along DECISION_TRANSITIONS; STATUS_CHANGED records {from, to, note}. */
export async function changeStatus(
  db: Db,
  cmd: StatusChange,
): Promise<{ ok: true; decision: DecisionRow } | LifecycleError> {
  const repo = new DecisionsRepo(db);
  const d = await repo.getById(cmd.decisionId);
  if (!d) return fail('NOT_FOUND', 'Decision not found');
  if (!DECISION_TRANSITIONS[d.status].includes(cmd.to)) {
    return fail(
      'INVALID_TRANSITION',
      cmd.to === 'SUPERSEDED'
        ? 'Name the decision that replaces this one to supersede it'
        : `A ${d.status.toLowerCase()} decision cannot be moved to ${cmd.to.toLowerCase()}`,
    );
  }
  return versioned(() =>
    repo.updateVersioned(
      d.id,
      d.version,
      { status: cmd.to },
      {
        type: 'STATUS_CHANGED',
        actorAccountId: cmd.actorAccountId,
        payload: { from: d.status, to: cmd.to, note: cleanNote(cmd.note) },
      },
      cmd.now,
    ),
  );
}

export interface Supersession {
  oldId: string;
  successorId: string;
  actorAccountId: string;
  note?: string;
  now?: Date;
}

export interface SupersedeResult {
  ok: true;
  decision: DecisionRow;
  successor: DecisionRow;
  resolvedConflicts: number;
  recheckQueued: number;
}

export type EnqueueGuard = (issueKey: string, reason: GuardJob['reason']) => Promise<void>;

/**
 * Replaces an ACCEPTED decision with a PROPOSED (accepted as part of this) or ACCEPTED successor. Then closes
 * the old decision's open conflicts and queues their work items for a recheck against the successor.
 */
export async function supersede(
  db: Db,
  cmd: Supersession,
  deps: { enqueueGuard: EnqueueGuard },
): Promise<SupersedeResult | LifecycleError> {
  const repo = new DecisionsRepo(db);
  if (cmd.oldId === cmd.successorId) return fail('INVALID_TRANSITION', 'A decision cannot supersede itself');
  const [old, next] = await Promise.all([repo.getById(cmd.oldId), repo.getById(cmd.successorId)]);
  if (!old || !next) return fail('NOT_FOUND', 'Decision not found');
  if (old.status !== 'ACCEPTED') {
    return fail('INVALID_TRANSITION', `Only an accepted decision can be superseded; ${old.ref} is ${old.status}`);
  }
  if (next.status !== 'PROPOSED' && next.status !== 'ACCEPTED') {
    return fail('INVALID_TRANSITION', `${next.ref} is ${next.status} and cannot replace another decision`);
  }
  // bounded walk of the successor's own chain; a loop back to the old decision would make both obsolete
  const seen = new Set<string>([next.id]);
  for (let at: DecisionRow | null = next, i = 0; at?.supersededBy && i < CHAIN_MAX; i++) {
    if (at.supersededBy === old.id || seen.has(at.supersededBy))
      return fail('CYCLE', `${next.ref} is already replaced by ${old.ref}`);
    seen.add(at.supersededBy);
    at = await repo.getById(at.supersededBy);
  }
  const note = cleanNote(cmd.note);

  // successor first: if the old decision then fails its version check, an accepted successor is harmless
  let successor = next;
  if (next.status === 'PROPOSED') {
    const r = await versioned(() =>
      repo.updateVersioned(
        next.id,
        next.version,
        { status: 'ACCEPTED' },
        {
          type: 'STATUS_CHANGED',
          actorAccountId: cmd.actorAccountId,
          payload: { from: 'PROPOSED', to: 'ACCEPTED', note, supersedes: old.ref },
        },
        cmd.now,
      ),
    );
    if (!r.ok) return r;
    successor = r.decision;
  }
  const r = await versioned(() =>
    repo.updateVersioned(
      old.id,
      old.version,
      { status: 'SUPERSEDED', supersededBy: next.id },
      { type: 'SUPERSEDED', actorAccountId: cmd.actorAccountId, payload: { supersededBy: next.ref, note } },
      cmd.now,
    ),
  );
  if (!r.ok) return r;

  const { resolved, issueKeys } = await closeConflicts(db, old.id, next.ref, cmd);
  let recheckQueued = 0;
  for (const key of issueKeys) {
    // the supersession already stands; a failed enqueue is caught by the nightly reconcile
    await deps.enqueueGuard(key, 'recheck').then(
      () => recheckQueued++,
      (e: unknown) => log.warn('lifecycle.recheck.failed', { message: e instanceof Error ? e.message : String(e) }),
    );
  }
  log.info('lifecycle.superseded', { resolved, recheckQueued });
  return { ok: true, decision: r.decision, successor, resolvedConflicts: resolved, recheckQueued };
}

/**
 * Open and superseding conflicts on the old decision become RESOLVED. OPEN → RESOLVED skips the human states
 * on purpose, as the pipeline's own system resolutions do: the decision itself is gone, not the work item's issue.
 */
async function closeConflicts(db: Db, decisionId: string, successorRef: string, cmd: Supersession) {
  const conflicts = new ConflictsRepo(db);
  const rows = (await conflicts.listByDecision(decisionId, ['OPEN', 'SUPERSEDING'])).slice(0, SUPERSEDE_CONFLICTS_MAX);
  const note = `Decision superseded by ${successorRef}`;
  const issueKeys = new Set<string>();
  let resolved = 0;
  for (const c of rows) {
    try {
      await conflicts.transition(
        c.id,
        c.state,
        { state: 'RESOLVED', resolvedBy: cmd.actorAccountId, resolutionNote: note },
        'STATUS_CHANGED',
        cmd.now,
      );
      resolved++;
      issueKeys.add(c.issueKey);
    } catch (e) {
      // someone resolved it meanwhile: nothing left to do for this one
      if (!(e instanceof DbError && (e.code === 'STATE_CONFLICT' || e.code === 'NOT_FOUND'))) throw e;
    }
  }
  return { resolved, issueKeys };
}
