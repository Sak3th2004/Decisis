import api, { route } from '@forge/api';
import type { AsyncEvent } from '@forge/events';
import { z } from 'zod';
import { toPlainText, type AdfNode } from '../../capture/adf/decisions';
import { GuardJob } from '../../contracts';
import { forgeDb } from '../../db/forgeDb';
import { getAdjudicator, getBackgroundAdjudicator } from '../../guard/adjudicator';
import { conflictCommentBody } from '../../guard/comment';
import { guardProjectAllowed } from '../../guard/events';
import { runGuard, type RaisedConflict } from '../../guard/pipeline';
import { log } from '../../platform/log';
import { getSettings } from '../../platform/settings';

// Only the root is checked; the ADF walker tolerates unknown nodes.
const Adf = z.object({ type: z.literal('doc'), content: z.array(z.object({ type: z.string() }).loose()) }).loose();
const Issue = z.object({
  fields: z.object({
    summary: z.string().nullish(),
    description: Adf.nullish(),
    labels: z.array(z.string()).nullish(),
    project: z.object({ key: z.string() }),
    status: z.object({ statusCategory: z.object({ key: z.string() }) }).nullish(),
  }),
});

export interface FetchedWorkItem {
  text: string;
  project: string;
  labels: string[];
  done: boolean;
}

/** Read a work item as the app. null = deleted, not visible to the app, or an unexpected body; other HTTP errors throw. */
export async function fetchWorkItem(issueKey: string): Promise<FetchedWorkItem | null> {
  const res = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,labels,project,status`);
  if (!res.ok) {
    log.warn('guard.fetch-failed', { issueKey, status: res.status });
    if (res.status === 404) return null;
    throw new Error(`issue fetch failed: ${res.status}`); // a queue retries; the done gate fails open
  }
  const issue = Issue.safeParse(await res.json());
  if (!issue.success) {
    log.error('guard.unexpected-body', { issueKey });
    return null;
  }
  const f = issue.data.fields;
  return {
    text: [f.summary ?? '', f.description ? toPlainText(f.description as AdfNode) : ''].join('\n'),
    project: f.project.key,
    labels: f.labels ?? [],
    done: f.status?.statusCategory.key === 'done',
  };
}

/** Guard one work item: fetch (asApp), run the pipeline in persist mode, optionally comment on new conflicts. */
export async function guardConsumer(event: AsyncEvent): Promise<void> {
  const job = GuardJob.safeParse(event.body);
  if (!job.success) {
    log.error('guard.job.invalid', {});
    return;
  }
  const { issueKey } = job.data;
  const started = Date.now();
  const item = await fetchWorkItem(issueKey);
  if (!item) return;
  const settings = await getSettings(); // settings can change between enqueue and delivery
  if (!guardProjectAllowed(settings, item.project)) {
    log.info('guard.issue.ignored', { issueKey, reason: 'project-not-guarded' });
    return;
  }
  if (item.done) {
    log.info('guard.issue.ignored', { issueKey, reason: 'done' });
    return;
  }

  const { text } = item;
  const result = await runGuard(
    { db: forgeDb, adjudicate: job.data.reason === 'reconcile' ? getBackgroundAdjudicator() : getAdjudicator() },
    { issueKey, text, project: item.project, labels: item.labels },
    { mode: 'persist' },
  );
  let commented = 0;
  if (settings.postComments) for (const c of result.raised) if (await postComment(issueKey, c)) commented++;
  log.info('guard.done', {
    issueKey,
    reason: job.data.reason,
    findings: result.findings.length,
    conflicts: result.findings.filter((x) => x.verdict === 'CONFLICT').length,
    raised: result.raised.length,
    commented,
    ...result.stats,
    ms: Date.now() - started,
  });
}

/**
 * One comment per (work item, decision): `raised` only holds conflicts whose CONFLICTS link is new. The app's
 * own comment never loops back: the comment trigger ignores self-generated and app-authored comments.
 */
async function postComment(issueKey: string, c: RaisedConflict): Promise<boolean> {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: conflictCommentBody(c) }),
  });
  if (!res.ok) log.warn('guard.comment-failed', { issueKey, ref: c.ref, status: res.status });
  return res.ok;
}
