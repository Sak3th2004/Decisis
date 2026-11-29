import { Queue } from '@forge/events';
import { pageJob } from '../../capture/events';
import type { CaptureJob } from '../../contracts';
import { log } from '../../platform/log';

export const captureQueue = new Queue<CaptureJob>({ key: 'capture-queue' });

// Triggers only validate and enqueue; all fetching and parsing happens in the capture consumer.
export async function onConfluencePage(event: unknown): Promise<void> {
  const mapped = pageJob(event);
  if ('skip' in mapped) {
    log.warn('capture.page.ignored', { reason: mapped.skip });
    return;
  }
  await captureQueue.push({ body: mapped.job });
  log.info('capture.page.enqueued', { ...mapped.job });
}
