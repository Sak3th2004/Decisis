import api, { route, type APIResponse } from '@forge/api';
import { Queue, type AsyncEvent } from '@forge/events';
import * as engine from '../../capture/backfill/engine';
import { BackfillStatus, statusKey, type BackfillDeps, type BackfillTarget } from '../../capture/backfill/engine';
import { captureTarget } from '../../capture/persist';
import { BackfillJob } from '../../contracts';
import { forgeDb } from '../../db/forgeDb';
import { SourcesRepo } from '../../db/sources';
import { guardProjectAllowed } from '../../guard/events';
import { enqueueGuard } from '../../guard/queue';
import { kvGet, kvSet } from '../../platform/kvs';
import { log } from '../../platform/log';
import { captureSpaceAllowed, getSettings } from '../../platform/settings';
import { pushCaptureJobs } from '../triggers/confluencePage';
import { pageGone, removeSources } from './captureConsumer';

const backfillQueue = new Queue<BackfillJob>({ key: 'backfill-queue' });
const PAGE_SIZE = 50;

/** JSON body; null when the search is rejected (4xx); throws on 429/5xx so the queue retries. */
async function searchJson(res: APIResponse, what: string, key: string): Promise<unknown> {
  if (res.ok) return res.json();
  log.warn('backfill.search-failed', { what, key, status: res.status });
  if (res.status === 429 || res.status >= 500) throw new Error(`${what} search failed: ${res.status}`);
  return null;
}

const PAGE_SOURCES = captureTarget({ kind: 'page', pageId: '0', spaceKey: '' }).sourceTypes;

/** One CQL result page with each page's space (`expand=content.space`); `spaceKey` is the fallback. */
async function cqlPage(cql: string, cursor: string | null, spaceKey: string | null, what: string) {
  const expand = 'content.space';
  const res = await api
    .asApp()
    .requestConfluence(
      cursor
        ? route`/wiki/rest/api/search?cql=${cql}&limit=${PAGE_SIZE}&expand=${expand}&cursor=${cursor}`
        : route`/wiki/rest/api/search?cql=${cql}&limit=${PAGE_SIZE}&expand=${expand}`,
    );
  const raw = await searchJson(res, 'cql', what);
  return raw === null ? null : engine.parseCqlPage(raw, spaceKey);
}

const sweepDeps: engine.SweepDeps = {
  listPageRefs: (after, limit) => new SourcesRepo(forgeDb).listProductRefs(PAGE_SOURCES, after, limit),
  pageGone,
  async removePage(pageId) {
    const s = await removeSources({ kind: 'page', pageId, spaceKey: '' });
    if (s.removed) log.info('capture.page.gone', { pageId, removed: s.removed });
  },
};

const deps: BackfillDeps = {
  async search(target, key, cursor) {
    if (target === 'space') {
      if (key === engine.SWEEP_KEY) return engine.sweepPages(sweepDeps, cursor);
      if (key === engine.RECONCILE_KEY)
        return cqlPage(engine.reconcileCql((await getSettings()).captureSpaces), cursor, null, key);
      return cqlPage(`space = "${key}" and type = page`, cursor, key, key);
    }
    const reconcile = key === engine.RECONCILE_KEY;
    const jql = reconcile ? engine.RECONCILE_JQL : `project = "${key}" ORDER BY key ASC`;
    const fields = reconcile ? 'description,comment,project' : 'description,comment';
    const res = await api
      .asApp()
      .requestJira(
        cursor
          ? route`/rest/api/3/search/jql?jql=${jql}&maxResults=${PAGE_SIZE}&fields=${fields}&nextPageToken=${cursor}`
          : route`/rest/api/3/search/jql?jql=${jql}&maxResults=${PAGE_SIZE}&fields=${fields}`,
      );
    const raw = await searchJson(res, 'jql', key);
    if (raw === null) return null;
    if (!reconcile) return engine.parseJqlPage(raw);
    const settings = await getSettings();
    return engine.parseJqlPage(raw, (project) => guardProjectAllowed(settings, project));
  },
  enqueueCaptures: pushCaptureJobs,
  async enqueueGuards(issueKeys) {
    for (const k of issueKeys) await enqueueGuard(k, 'reconcile'); // automatic: background spend share
  },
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
  if (key.startsWith('_')) return null; // reserved for the nightly reconcile chains
  if (target === 'space' && !captureSpaceAllowed(await getSettings(), key)) return null;
  const s = await engine.startBackfill(deps, target, key);
  log.info('backfill.started', { target, key: s.key });
  return s;
}

/**
 * Nightly reconcile (missed or out-of-order product events): restarts three resumable chains on the backfill
 * queue: pages modified in the last 26 h, work items updated in the last 26 h (capture + guard), and a sweep of
 * stored page sources that flags deleted pages. Capture and guard are idempotent, so overlap with events is harmless.
 */
export async function startReconcile(): Promise<void> {
  await engine.startBackfill(deps, 'space', engine.RECONCILE_KEY);
  await engine.startBackfill(deps, 'project', engine.RECONCILE_KEY);
  await engine.startBackfill(deps, 'space', engine.SWEEP_KEY);
}

/**
 * Manual "Rescan page": enqueues a capture of one page, found by id with CQL (gives its space key). Returns false
 * when the page is not visible to the app or its space is not captured. Callers authorise the user first.
 */
export async function rescanPage(pageId: string): Promise<{ queued: boolean; reason?: string }> {
  if (!/^\d{1,20}$/.test(pageId)) return { queued: false, reason: 'invalid-page-id' };
  const found = await cqlPage(`id = ${pageId} and type = page`, null, null, 'rescan');
  const job = found?.jobs[0];
  if (!job || job.kind !== 'page') return { queued: false, reason: 'not-found' };
  if (!captureSpaceAllowed(await getSettings(), job.spaceKey)) return { queued: false, reason: 'space-not-captured' };
  await pushCaptureJobs([job]);
  log.info('capture.page.rescan', { pageId });
  return { queued: true };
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
