import { issueDescriptionJob } from '../../capture/events';
import { log } from '../../platform/log';
import { captureQueue } from './confluencePage';

// Issue created/updated. Each pipeline maps the event to its own job; the guard queue push joins here later.
export async function onJiraIssue(event: unknown): Promise<void> {
  const capture = issueDescriptionJob(event);
  if ('job' in capture) {
    await captureQueue.push({ body: capture.job });
    log.info('capture.issue.enqueued', { ...capture.job });
  } else log.info('capture.issue.ignored', { reason: capture.skip });
}
