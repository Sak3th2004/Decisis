import { z } from 'zod';
import { forgeDb } from '../../db/forgeDb';
import { guardProjectAllowed } from '../../guard/events';
import { blockingConflicts, gateMessage } from '../../guard/gate';
import { log } from '../../platform/log';
import { getSettings } from '../../platform/settings';
import { fetchWorkItem } from '../consumers/guardConsumer';

const Args = z.object({ issue: z.object({ key: z.string().min(1).max(64) }) }).loose();

export interface ValidatorResult {
  result: boolean;
  errorMessage?: string;
}

/**
 * jira:workflowValidator: refuse the transition while the work item has a conflict nobody has answered.
 * Fails open: a fault in Decisis must never stop a team from moving its own work.
 */
export async function doneGate(args: unknown): Promise<ValidatorResult> {
  const parsed = Args.safeParse(args);
  if (!parsed.success) {
    log.warn('gate.invalid-args', {});
    return { result: true };
  }
  const issueKey = parsed.data.issue.key;
  try {
    const item = await fetchWorkItem(issueKey);
    if (!item || !guardProjectAllowed(await getSettings(), item.project)) return { result: true };
    const refs = await blockingConflicts(forgeDb, issueKey, item.text);
    if (!refs.length) return { result: true };
    log.info('gate.blocked', { issueKey, conflicts: refs.length });
    return { result: false, errorMessage: gateMessage(issueKey, refs) };
  } catch (e) {
    log.error('gate.failed-open', { issueKey, message: e instanceof Error ? e.message : String(e) });
    return { result: true };
  }
}
