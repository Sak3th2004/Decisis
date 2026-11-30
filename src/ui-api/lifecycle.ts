// Register resolvers that change a decision's status or supersede it. The caller must be able to view the
// decision(s) (same NOT_FOUND as the detail page when not) and must have rights on the decision changed.
import { z } from 'zod';
import { DecisionRef, DecisionStatus, err, ok, type ResolverResult } from '../contracts';
import type { Visibility } from '../actions/visibility';
import type { Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
import {
  NOTE_MAX,
  changeStatus,
  managers,
  mayManage,
  supersede,
  type EnqueueGuard,
  type LifecycleError,
} from '../domain/decisionLifecycle';
import { log } from '../platform/log';
import { firstIssue, message } from './decisions';

export interface LifecycleEnv {
  visibility: Visibility;
  /** Jira administrator, asked as the caller */
  isAdmin: () => Promise<boolean>;
  enqueueGuard: EnqueueGuard;
}

const Ref = z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v), DecisionRef);
const Note = z.string().max(NOTE_MAX).optional();

export const ChangeStatusInput = z.object({ decisionRef: Ref, to: DecisionStatus, note: Note });
export const SupersedeInput = z
  .object({ decisionRef: Ref, successorRef: Ref, note: Note })
  .refine((v) => v.decisionRef !== v.successorRef, { message: 'A decision cannot supersede itself' });

const notFound = (ref: string) => err('NOT_FOUND', `${ref} was not found, or you cannot view any of its sources.`);
const notAllowed = () =>
  err('NOT_ALLOWED', "Only the decision's owner, an author of its source, or a Jira administrator can change it.");
const asErr = (r: LifecycleError) => err(r.error.code, r.error.message);

/** The decision when the caller can view it, else null (missing and hidden look the same). */
async function visible(db: Db, visibility: Visibility, ref: string) {
  const repo = new DecisionsRepo(db);
  const row = await repo.getByRef(ref);
  const record = row ? await repo.getRecord(row.id) : null;
  return record && (await visibility.visibleSources(record.sources)).length > 0 ? record : null;
}

export async function changeDecisionStatus(
  db: Db,
  raw: unknown,
  accountId: unknown,
  env: LifecycleEnv,
): Promise<ResolverResult<{ ref: string; status: DecisionStatus; version: number }>> {
  if (typeof accountId !== 'string' || !accountId) return err('NO_USER', 'No user context.');
  const parsed = ChangeStatusInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { decisionRef, to, note } = parsed.data;
  try {
    const d = await visible(db, env.visibility, decisionRef);
    if (!d) return notFound(decisionRef);
    if (!(await mayManage(await managers(db, d), accountId, env.isAdmin))) return notAllowed();
    const r = await changeStatus(db, { decisionId: d.id, to, actorAccountId: accountId, note });
    if (!r.ok) return asErr(r);
    log.info('lifecycle.status', { from: d.status, to });
    return ok({ ref: r.decision.ref, status: r.decision.status, version: r.decision.version });
  } catch (e) {
    log.error('lifecycle.status.failed', { message: message(e) });
    return err('LIFECYCLE_FAILED', 'Could not change the decision status.');
  }
}

export async function supersedeDecision(
  db: Db,
  raw: unknown,
  accountId: unknown,
  env: LifecycleEnv,
): Promise<ResolverResult<{ ref: string; supersededBy: string; resolvedConflicts: number; recheckQueued: number }>> {
  if (typeof accountId !== 'string' || !accountId) return err('NO_USER', 'No user context.');
  const parsed = SupersedeInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { decisionRef, successorRef, note } = parsed.data;
  try {
    const old = await visible(db, env.visibility, decisionRef);
    if (!old) return notFound(decisionRef);
    const next = await visible(db, env.visibility, successorRef);
    if (!next) return notFound(successorRef);
    // rights on the decision being replaced; the successor only has to be visible
    if (!(await mayManage(await managers(db, old), accountId, env.isAdmin))) return notAllowed();
    const r = await supersede(
      db,
      { oldId: old.id, successorId: next.id, actorAccountId: accountId, note },
      { enqueueGuard: env.enqueueGuard },
    );
    if (!r.ok) return asErr(r);
    return ok({
      ref: r.decision.ref,
      supersededBy: r.successor.ref,
      resolvedConflicts: r.resolvedConflicts,
      recheckQueued: r.recheckQueued,
    });
  } catch (e) {
    log.error('lifecycle.supersede.failed', { message: message(e) });
    return err('LIFECYCLE_FAILED', 'Could not supersede the decision.');
  }
}
