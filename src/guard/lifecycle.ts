// Conflict lifecycle (architecture §5.4): the state machine, and applying a human resolution to a conflict.
// ConflictsRepo.transition gives optimistic concurrency and appends the event; legality is decided here.
import type { ConflictState, EventType, ResolutionAction, ResolutionCommand } from '../contracts';
import { ConflictsRepo, type ConflictRow } from '../db/conflicts';
import { DbError, type Db } from '../db/db';
import { refreshHealth } from '../domain/health';
import { log } from '../platform/log';

/** Legal next states per state. */
export const TRANSITIONS: Readonly<Record<ConflictState, readonly ConflictState[]>> = {
  OPEN: ['ACKNOWLEDGED', 'SUPERSEDING', 'DISMISSED'],
  ACKNOWLEDGED: ['RESOLVED'],
  SUPERSEDING: ['RESOLVED'],
  DISMISSED: ['RESOLVED'],
  RESOLVED: [],
};

/** What each action moves to and which decision event records it. */
export const ACTIONS: Readonly<Record<ResolutionAction, { to: ConflictState; event: EventType }>> = {
  // the justification is the precedent future conflicts are shown
  ACK: { to: 'ACKNOWLEDGED', event: 'EXCEPTION_GRANTED' },
  // intent only: the replacing decision is drafted and accepted separately
  SUPERSEDE: { to: 'SUPERSEDING', event: 'SUPERSEDED' },
  DISMISS: { to: 'DISMISSED', event: 'DISMISSED' },
  RESOLVE: { to: 'RESOLVED', event: 'STATUS_CHANGED' },
};

export const ACK_NOTE_MIN = 10;
export const NOTE_MAX = 2000;

export const canTransition = (from: ConflictState, to: ConflictState) => TRANSITIONS[from].includes(to);

export type ResolutionErrorCode = 'NOT_FOUND' | 'INVALID_TRANSITION' | 'NOTE_REQUIRED' | 'STATE_CONFLICT';
export type ResolutionOutcome =
  { ok: true; conflict: ConflictRow } | { ok: false; error: { code: ResolutionErrorCode; message: string } };

const fail = (code: ResolutionErrorCode, message: string): ResolutionOutcome => ({
  ok: false,
  error: { code, message },
});

/**
 * Applies a resolution. The caller (UI resolver) has already checked the actor may edit the work item.
 * ACK needs a note of at least 10 characters; its EXCEPTION_GRANTED event carries {conflictId, issueKey, note}.
 */
export async function applyResolution(
  db: Db,
  cmd: ResolutionCommand,
  now: Date = new Date(),
): Promise<ResolutionOutcome> {
  const repo = new ConflictsRepo(db);
  const current = await repo.getById(cmd.conflictId);
  if (!current) return fail('NOT_FOUND', 'Conflict not found');
  const { to, event } = ACTIONS[cmd.action];
  if (!canTransition(current.state, to)) {
    return fail(
      'INVALID_TRANSITION',
      `A ${current.state.toLowerCase()} conflict cannot be moved to ${to.toLowerCase()}`,
    );
  }
  const note = cmd.note.trim().slice(0, NOTE_MAX);
  if (cmd.action === 'ACK' && note.length < ACK_NOTE_MIN) {
    return fail('NOTE_REQUIRED', `Acknowledging needs a justification of at least ${ACK_NOTE_MIN} characters`);
  }
  try {
    const conflict = await repo.transition(
      current.id,
      current.state,
      { state: to, resolvedBy: cmd.actorAccountId, resolutionNote: note || null },
      event,
      now,
    );
    // derived value: a failed refresh is fixed by the nightly recompute and must not fail the resolution
    await refreshHealth(db, conflict.decisionId, now).catch((e: unknown) =>
      log.warn('health.refresh.failed', { message: e instanceof Error ? e.message : String(e) }),
    );
    return { ok: true, conflict };
  } catch (e) {
    if (e instanceof DbError && e.code === 'STATE_CONFLICT') return fail('STATE_CONFLICT', e.message);
    if (e instanceof DbError && e.code === 'NOT_FOUND') return fail('NOT_FOUND', e.message);
    throw e;
  }
}
