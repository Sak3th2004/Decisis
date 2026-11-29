import api, { route } from '@forge/api';
import type { AsyncEvent } from '@forge/events';
import { z } from 'zod';
import { extractDecisions, type AdfNode } from '../../capture/adf/decisions';
import { log } from '../../platform/log';

const Job = z.object({ kind: z.literal('page'), pageId: z.string().regex(/^\d+$/), spaceKey: z.string() });
const PageBody = z.object({ body: z.object({ atlas_doc_format: z.object({ value: z.string() }) }) });

export async function captureConsumer(event: AsyncEvent): Promise<void> {
  const job = Job.safeParse(event.body);
  if (!job.success) {
    log.error('capture.job.invalid', {});
    return;
  }
  const started = Date.now();
  const { pageId, spaceKey } = job.data;
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=atlas_doc_format`);
  if (!res.ok) {
    // 404 = deleted or not visible to the app: nothing to capture. Other errors are retried by the queue.
    log.warn('capture.page.fetch-failed', { pageId, status: res.status });
    if (res.status === 404) return;
    throw new Error(`page fetch failed: ${res.status}`);
  }
  const page = PageBody.safeParse(await res.json());
  if (!page.success) {
    log.error('capture.page.unexpected-body', { pageId });
    return;
  }
  const decisions = extractDecisions(JSON.parse(page.data.body.atlas_doc_format.value) as AdfNode);
  log.info('capture.page.parsed', { pageId, spaceKey, decisions: decisions.length, ms: Date.now() - started });
}
