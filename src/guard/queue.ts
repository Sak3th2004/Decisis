import { Queue } from '@forge/events';
import { GuardJob } from '../contracts';

export const guardQueue = new Queue<GuardJob>({ key: 'guard-queue' });

/** Enqueues a guard run, one at a time per work item so duplicate events never evaluate concurrently. */
export async function enqueueGuard(issueKey: string, reason: GuardJob['reason']): Promise<void> {
  const body = GuardJob.parse({ issueKey, reason });
  await guardQueue.push([{ body, concurrency: { key: `guard-${issueKey}`, limit: 1 } }]);
}
