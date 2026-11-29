import { commentJob } from '../../capture/events';
import { log } from '../../platform/log';
import { captureQueue } from './confluencePage';

// Only validates and enqueues; the capture consumer fetches the comment.
export async function onJiraComment(event: unknown): Promise<void> {
  const mapped = commentJob(event);
  if ('skip' in mapped) {
    log.info('capture.comment.ignored', { reason: mapped.skip });
    return;
  }
  await captureQueue.push({ body: mapped.job });
  log.info('capture.comment.enqueued', { ...mapped.job });
}
