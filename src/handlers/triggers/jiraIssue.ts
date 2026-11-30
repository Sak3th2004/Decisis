import { issueDescriptionJob } from '../../capture/events';
import { guardJobFor } from '../../guard/events';
import { enqueueGuard } from '../../guard/queue';
import { log } from '../../platform/log';
import { getSettings } from '../../platform/settings';
import { pushCaptureJobs } from './confluencePage';

// Issue created/updated. Each pipeline maps the event to its own job; triggers only enqueue.
export async function onJiraIssue(event: unknown): Promise<void> {
  const capture = issueDescriptionJob(event);
  if ('job' in capture) {
    await pushCaptureJobs([capture.job]);
    log.info('capture.issue.enqueued', { ...capture.job });
  } else log.info('capture.issue.ignored', { reason: capture.skip });

  const guard = guardJobFor(event, await getSettings());
  if ('job' in guard) {
    await enqueueGuard(guard.job.issueKey, guard.job.reason);
    log.info('guard.issue.enqueued', { ...guard.job });
  } else log.info('guard.issue.ignored', { reason: guard.skip });
}
