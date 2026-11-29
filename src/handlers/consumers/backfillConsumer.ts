import api, { route, type APIResponse } from '@forge/api';
import { Queue, type AsyncEvent } from '@forge/events';
import * as engine from '../../capture/backfill/engine';
import { BackfillStatus, statusKey, type BackfillDeps, type BackfillTarget } from '../../capture/backfill/engine';
import { BackfillJob } from '../../contracts';
import { kvGet, kvSet } from '../../platform/kvs';
import { log } from '../../platform/log';
import { captureSpaceAllowed, getSettings } from '../../platform/settings';
import { pushCaptureJobs } from '../triggers/confluencePage';

const backfillQueue = new Queue<BackfillJob>({ key: 'backfill-queue' });
const PAGE_SIZE = 50;

/** JSON body; null when the search is rejected (4xx); throws on 429/5xx so the queue retries. */
async function searchJson(res: APIResponse, what: string, key: string): Promise<unknown> {
  if (res.ok) return res.json();
  log.warn('backfill.search-failed', { what, key, status: res.status });
  if (res.status === 429 || res.status >= 500) throw new Error(`${what} search failed: ${res.status}`);
  return null;
}

const deps: BackfillDeps = {
  async search(target, key, cursor) {
    if (target === 'space') {
      const cql = `space = "${key}" and type = page`;
      const res = await api
        .asApp()
        .requestConfluence(
          cursor
            ? route`/wiki/rest/api/search?cql=${cql}&limit=${PAGE_SIZE}&cursor=${cursor}`
            : route`/wiki/rest/api/search?cql=${cql}&limit=${PAGE_SIZE}`,
        );
      const raw = await searchJson(res, 'cql', key);
      return raw === null ? null : engine.parseCqlPage(raw, key);
    }
    const jql = `project = "${key}" ORDER BY key ASC`;
    const fields = 'description,comment';
    const res = await api
      .asApp()
      .requestJira(
        cursor
          ? route`/rest/api/3/search/jql?jql=${jql}&maxResults=${PAGE_SIZE}&fields=${fields}&nextPageToken=${cursor}`
          : route`/rest/api/3/search/jql?jql=${jql}&maxResults=${PAGE_SIZE}&fields=${fields}`,
      );
    const raw = await searchJson(res, 'jql', key);
    return raw === null ? null : engine.parseJqlPage(raw);
  },
  enqueueCaptures: pushCaptureJobs,
  async pushBackfill(job, delaySeconds) {
    await backfillQueue.push({ body: job, ...(delaySeconds ? { delayInSeconds: delaySeconds } : {}) });
  },
  getStatus: (target, key) => kvGet(statusKey(target, key), BackfillStatus),
  setStatus: (s) => kvSet(statusKey(s.target, s.key), s),
  now: () => Date.now(),
};

/**
 * Starts (or restarts) a backfill of one space or project. A space outside settings.captureSpaces is refused,
 * since the capture consumer would ignore its pages. Throws on an invalid key.
 */
export async function startBackfill(target: BackfillTarget, key: string): Promise<BackfillStatus | null> {
  if (target === 'space' && !captureSpaceAllowed(await getSettings(), key)) return null;
  const s = await engine.startBackfill(deps, target, key);
  log.info('backfill.started', { target, key: s.key });
  return s;
}

export async function getBackfillStatus(target: BackfillTarget, key: string): Promise<BackfillStatus | null> {
  return engine.BackfillKey.safeParse(key).success ? deps.getStatus(target, key) : null;
}

export async function backfillConsumer(event: AsyncEvent): Promise<void> {
  const job = BackfillJob.safeParse(event.body);
  if (!job.success || !engine.BackfillKey.safeParse(job.data.key).success) {
    log.error('backfill.job.invalid', {});
    return;
  }
  const s = await engine.runBackfill(deps, job.data);
  log.info('backfill.run', {
    target: job.data.target,
    key: job.data.key,
    processed: s?.processed ?? 0,
    enqueued: s?.enqueued ?? 0,
    errors: s?.errors ?? 0,
    done: s?.done ?? null,
  });
}
