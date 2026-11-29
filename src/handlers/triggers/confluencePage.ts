import { Queue } from '@forge/events';
import { z } from 'zod';
import { log } from '../../platform/log';

const PageEvent = z.object({
  eventType: z.string(),
  content: z.object({ id: z.string(), type: z.string(), space: z.object({ key: z.string() }) }),
});

export type CaptureJob = { kind: 'page'; pageId: string; spaceKey: string };
const captureQueue = new Queue<CaptureJob>({ key: 'capture-queue' });

// Triggers only validate and enqueue; all fetching and parsing happens in the capture consumer.
export async function onConfluencePage(event: unknown): Promise<void> {
  const parsed = PageEvent.safeParse(event);
  if (!parsed.success || parsed.data.content.type !== 'page') {
    log.warn('capture.page.ignored', { reason: parsed.success ? 'not-a-page' : 'invalid-event' });
    return;
  }
  const { id, space } = parsed.data.content;
  await captureQueue.push({ body: { kind: 'page', pageId: id, spaceKey: space.key } });
  log.info('capture.page.enqueued', { pageId: id, spaceKey: space.key, eventType: parsed.data.eventType });
}
