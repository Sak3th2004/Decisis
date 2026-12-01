import api, { route, type APIResponse } from '@forge/api';
import type { AsyncEvent } from '@forge/events';
import { z } from 'zod';
import type { AdfNode } from '../../capture/adf/decisions';
import { commentCandidates, descriptionCandidates, pageCandidates } from '../../capture/candidates';
import { captureTarget, persistCapture } from '../../capture/persist';
import { CaptureJob, DecisionCandidate } from '../../contracts';
import { forgeDb } from '../../db/forgeDb';
import { enrichDecision } from '../../intelligence/llm';
import { log } from '../../platform/log';
import { captureSpaceAllowed, getSettings } from '../../platform/settings';

// Only the root is checked; the walker tolerates missing/unknown node fields.
const Adf = z.object({ type: z.literal('doc'), content: z.array(z.object({ type: z.string() }).loose()) }).loose();

const PageBody = z.object({
  status: z.string().nullish(),
  authorId: z.string().nullish(),
  body: z.object({ atlas_doc_format: z.object({ value: z.string() }) }),
  _links: z.object({ base: z.string().url(), webui: z.string() }),
});
const IssueBody = z.object({
  fields: z.object({ description: Adf.nullish(), project: z.object({ key: z.string() }) }),
});
const CommentBody = z.object({
  body: Adf,
  author: z.object({ accountId: z.string(), accountType: z.string().optional() }).optional(),
});
const ServerInfo = z.object({ baseUrl: z.string().url() });

const GONE_STATUSES = new Set(['trashed', 'deleted']);

/** JSON body, or null when the item is gone / not visible to the app (404). Other failures throw so the queue retries. */
async function fetchJson(res: APIResponse, what: string, ref: string): Promise<unknown> {
  if (res.ok) return res.json();
  log.warn('capture.fetch-failed', { what, ref, status: res.status });
  if (res.status === 404) return null;
  throw new Error(`${what} fetch failed: ${res.status}`);
}

/** The site's own base URL (a REST response's `self` points at the API gateway, not the site). */
export async function jiraBaseUrl(): Promise<string> {
  const info = ServerInfo.parse(
    await fetchJson(await api.asApp().requestJira(route`/rest/api/3/serverInfo`), 'serverInfo', '-'),
  );
  return info.baseUrl.replace(/\/$/, '');
}

/** True only when the page is authoritatively gone: 404 (deleted, or no longer visible to the app) or trashed. */
export async function pageGone(pageId: string): Promise<boolean> {
  const raw = await fetchJson(await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}`), 'page', pageId);
  if (raw === null) return true;
  const status = z.object({ status: z.string().nullish() }).safeParse(raw);
  return status.success && GONE_STATUSES.has(status.data.status ?? '');
}

/** Records SOURCE_REMOVED (once per source) for everything a job's product ref held. Never deletes. */
export const removeSources = (job: CaptureJob) => persistCapture(forgeDb, async () => null, captureTarget(job), []);

/**
 * Candidates of one product ref; [] when the item is gone (404 or trashed), so persistCapture flags its sources as
 * removed; null when the body is unusable (nothing is changed).
 */
async function candidatesFor(job: CaptureJob, capturedAt: string): Promise<DecisionCandidate[] | null> {
  if (job.kind === 'page') {
    const raw = await fetchJson(
      await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${job.pageId}?body-format=atlas_doc_format`),
      'page',
      job.pageId,
    );
    if (raw === null) return [];
    const page = PageBody.safeParse(raw);
    if (!page.success) return invalid('page', job.pageId);
    if (GONE_STATUSES.has(page.data.status ?? '')) return [];
    let doc: unknown;
    try {
      doc = JSON.parse(page.data.body.atlas_doc_format.value);
    } catch {
      return invalid('page-adf', job.pageId);
    }
    if (!Adf.safeParse(doc).success) return invalid('page-adf', job.pageId);
    return pageCandidates(doc as AdfNode, {
      productRef: job.pageId,
      url: page.data._links.base + page.data._links.webui,
      authorAccountId: page.data.authorId ?? null,
      capturedAt,
      spaceKey: job.spaceKey,
      projectKey: null,
    });
  }

  if (job.kind === 'issue') {
    const raw = await fetchJson(
      await api.asApp().requestJira(route`/rest/api/3/issue/${job.issueKey}?fields=description,project`),
      'issue',
      job.issueKey,
    );
    if (raw === null) return [];
    const issue = IssueBody.safeParse(raw);
    if (!issue.success) return invalid('issue', job.issueKey);
    if (!issue.data.fields.description) return [];
    return descriptionCandidates(issue.data.fields.description as AdfNode, {
      productRef: job.issueKey,
      url: `${await jiraBaseUrl()}/browse/${job.issueKey}`,
      authorAccountId: null,
      capturedAt,
      spaceKey: null,
      projectKey: issue.data.fields.project.key,
    });
  }

  const raw = await fetchJson(
    await api.asApp().requestJira(route`/rest/api/3/issue/${job.issueKey}/comment/${job.commentId}`),
    'comment',
    job.commentId,
  );
  if (raw === null) return [];
  const comment = CommentBody.safeParse(raw);
  if (!comment.success) return invalid('comment', job.commentId);
  if (comment.data.author?.accountType === 'app') return [];
  const base = await jiraBaseUrl();
  return commentCandidates(comment.data.body as AdfNode, {
    productRef: job.commentId,
    url: `${base}/browse/${job.issueKey}?focusedCommentId=${job.commentId}`,
    authorAccountId: comment.data.author?.accountId ?? null,
    capturedAt,
    spaceKey: null,
    projectKey: job.issueKey.split('-')[0] ?? null,
  });
}

function invalid(what: string, ref: string): null {
  log.error('capture.unexpected-body', { what, ref });
  return null;
}

export async function captureConsumer(event: AsyncEvent): Promise<void> {
  const job = CaptureJob.safeParse(event.body);
  if (!job.success) {
    log.error('capture.job.invalid', {});
    return;
  }
  // Settings can change between enqueue and delivery.
  if (job.data.kind === 'page' && !captureSpaceAllowed(await getSettings(), job.data.spaceKey)) {
    log.info('capture.page.ignored', { reason: 'space-not-captured', spaceKey: job.data.spaceKey });
    return;
  }
  const started = Date.now();
  const all = await candidatesFor(job.data, new Date().toISOString());
  if (all === null) return;
  const candidates = all.filter((c) => DecisionCandidate.safeParse(c).success);
  const summary = await persistCapture(
    forgeDb,
    (c) => enrichDecision(c, { background: true }), // automatic capture may only use the background share
    captureTarget(job.data),
    candidates,
  );
  log.info('capture.persisted', {
    kind: job.data.kind,
    ref: captureTarget(job.data).productRef,
    candidates: candidates.length,
    invalid: all.length - candidates.length,
    ...summary,
    ms: Date.now() - started,
  });
}
