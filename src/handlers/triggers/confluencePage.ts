import { Queue } from '@forge/events';
import { pageJob } from '../../capture/events';
import { captureConcurrencyKey } from '../../capture/persist';
import type { CaptureJob } from '../../contracts';
import { chunk } from '../../db/db';
import { log } from '../../platform/log';
import { captureSpaceAllowed, getSettings } from '../../platform/settings';

export const captureQueue = new Queue<CaptureJob>({ key: 'capture-queue' });

const PUSH_MAX = 50; // async events per push request

/** Enqueues capture jobs, serialised per product ref so duplicate deliveries of one page never run concurrently. */
export async function pushCaptureJobs(jobs: readonly CaptureJob[]): Promise<void> {
  for (const batch of chunk(jobs, PUSH_MAX))
    await captureQueue.push(
      batch.map((body) => ({ body, concurrency: { key: captureConcurrencyKey(body), limit: 1 } })),
    );
}

// Triggers only validate and enqueue; all fetching and parsing happens in the capture consumer.
export async function onConfluencePage(event: unknown): Promise<void> {
  const mapped = pageJob(event);
  if ('skip' in mapped) {
    log.warn('capture.page.ignored', { reason: mapped.skip });
    return;
  }
  if (mapped.job.kind === 'page' && !captureSpaceAllowed(await getSettings(), mapped.job.spaceKey)) {
    log.info('capture.page.ignored', { reason: 'space-not-captured', spaceKey: mapped.job.spaceKey });
    return;
  }
  await pushCaptureJobs([mapped.job]);
  log.info('capture.page.enqueued', { ...mapped.job });
}
