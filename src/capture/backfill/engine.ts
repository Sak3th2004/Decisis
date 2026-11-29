// Backfill: page through every page of a space (CQL) or every work item of a project (JQL) and enqueue capture jobs
// for them. Resumable: progress and cursor live in KVS; each run stops before the function timeout (or after a
// batch, to stay under the async-events rate limit) and re-enqueues a continuation. Capture itself is idempotent,
// so a re-run only re-checks sources. Product APIs, queues, KVS and the clock are injected; no Forge imports.
import { z } from 'zod';
import { extractDecisionItems, toPlainText, type AdfNode } from '../adf/decisions';
import { parseDecisionComment } from '../candidates';
import type { BackfillJob, CaptureJob } from '../../contracts';

export type BackfillTarget = BackfillJob['target'];

export const BackfillStatus = z.object({
  target: z.enum(['space', 'project']),
  key: z.string(),
  startedAt: z.string(),
  cursor: z.string().nullable(),
  /** pages / work items scanned */
  processed: z.number().int(),
  /** capture jobs enqueued */
  enqueued: z.number().int(),
  errors: z.number().int(),
  done: z.boolean(),
  updatedAt: z.string(),
});
export type BackfillStatus = z.infer<typeof BackfillStatus>;

export interface SearchPage {
  scanned: number;
  jobs: CaptureJob[];
  next: string | null;
}

export interface BackfillDeps {
  /** One page of search results; null when the search is rejected (bad key, no access). Throws on transient errors. */
  search(target: BackfillTarget, key: string, cursor: string | null): Promise<SearchPage | null>;
  enqueueCaptures(jobs: CaptureJob[]): Promise<void>;
  pushBackfill(job: BackfillJob, delaySeconds?: number): Promise<void>;
  getStatus(target: BackfillTarget, key: string): Promise<BackfillStatus | null>;
  setStatus(status: BackfillStatus): Promise<void>;
  now(): number;
}

// Keys go into CQL/JQL and KVS keys: letters, digits and underscore only (personal "~" spaces are not supported).
export const BackfillKey = z.string().regex(/^[A-Za-z0-9_]{1,100}$/);
export const statusKey = (target: BackfillTarget, key: string) => `capture-cursor:${target}:${key}`;

export const RUN_BUDGET_MS = 840_000; // the consumer times out at 900 s
export const JOBS_PER_RUN = 200; // async events allow 500 pushes per minute per installation
export const CONTINUE_DELAY_S = 60;

export async function startBackfill(deps: BackfillDeps, target: BackfillTarget, key: string): Promise<BackfillStatus> {
  const k = BackfillKey.parse(key);
  const at = new Date(deps.now()).toISOString();
  const status: BackfillStatus = {
    target,
    key: k,
    startedAt: at,
    cursor: null,
    processed: 0,
    enqueued: 0,
    errors: 0,
    done: false,
    updatedAt: at,
  };
  // A new startedAt retires any chain of an earlier run (see runBackfill).
  await deps.setStatus(status);
  await deps.pushBackfill({ target, key: k, cursor: null, startedAt: at });
  return status;
}

/**
 * One consumer run. Stale messages (from a superseded or finished run) are dropped. Resumes from the stored cursor.
 * shortcut: a duplicate delivery mid-run can start a second chain over the same cursor; both finish at `done`
 * and capture is idempotent, so the cost is repeated jobs and inflated counts.
 */
export async function runBackfill(deps: BackfillDeps, job: BackfillJob): Promise<BackfillStatus | null> {
  const stopAt = deps.now() + RUN_BUDGET_MS;
  let s = await deps.getStatus(job.target, job.key);
  if (!s || s.startedAt !== job.startedAt || s.done) return s;
  let jobs = 0;
  const save = async (patch: Partial<BackfillStatus>) => {
    s = { ...s!, ...patch, updatedAt: new Date(deps.now()).toISOString() };
    await deps.setStatus(s);
    return s;
  };
  for (;;) {
    if (deps.now() >= stopAt || jobs >= JOBS_PER_RUN) {
      await deps.pushBackfill({ ...job, cursor: s.cursor }, CONTINUE_DELAY_S);
      return s;
    }
    const page = await deps.search(job.target, job.key, s.cursor);
    if (!page) return save({ errors: s.errors + 1, done: true });
    await deps.enqueueCaptures(page.jobs);
    jobs += page.jobs.length;
    await save({
      cursor: page.next,
      processed: s.processed + page.scanned,
      enqueued: s.enqueued + page.jobs.length,
      done: page.next === null,
    });
    if (s.done) return s;
  }
}

// ---- search result parsing (pure) ----

const CqlPage = z.object({
  results: z.array(z.object({ content: z.object({ id: z.string(), type: z.string() }).nullish() }).loose()),
  _links: z.object({ next: z.string().optional() }).loose().optional(),
});

/** `/wiki/rest/api/search` results → page capture jobs; the next cursor comes from `_links.next`. */
export function parseCqlPage(raw: unknown, spaceKey: string): SearchPage {
  const p = CqlPage.parse(raw);
  const jobs: CaptureJob[] = p.results.flatMap((r) =>
    r.content?.type === 'page' && /^\d+$/.test(r.content.id)
      ? [{ kind: 'page' as const, pageId: r.content.id, spaceKey }]
      : [],
  );
  const next = p._links?.next;
  const cursor = next ? new URLSearchParams(next.slice(next.indexOf('?') + 1)).get('cursor') : null;
  return { scanned: p.results.length, jobs, next: cursor || null };
}

const Adf = z.object({ type: z.literal('doc') }).loose();
const JqlPage = z.object({
  issues: z.array(
    z.object({
      key: z.string(),
      fields: z
        .object({
          description: Adf.nullish(),
          comment: z
            .object({
              comments: z.array(
                z.object({
                  id: z.string(),
                  body: Adf.nullish(),
                  author: z.object({ accountType: z.string().optional() }).loose().nullish(),
                }),
              ),
            })
            .loose()
            .nullish(),
        })
        .loose(),
    }),
  ),
  nextPageToken: z.string().nullish(),
});

const hasItems = (doc: AdfNode) => extractDecisionItems(doc).length > 0;

/**
 * `/rest/api/3/search/jql` results → capture jobs, only for descriptions and comments that hold a decision
 * (decision items or the `DECISION:` convention), so the queue is not flooded with comments that cannot match.
 * shortcut: only the comments embedded in the search result are scanned; very long threads need a comment-page fetch.
 */
export function parseJqlPage(raw: unknown): SearchPage {
  const p = JqlPage.parse(raw);
  const jobs: CaptureJob[] = [];
  for (const issue of p.issues) {
    const { description, comment } = issue.fields;
    if (description && hasItems(description as AdfNode))
      jobs.push({ kind: 'issue', issueKey: issue.key, field: 'description' });
    for (const c of comment?.comments ?? []) {
      if (!c.body || c.author?.accountType === 'app') continue;
      const doc = c.body as AdfNode;
      if (hasItems(doc) || parseDecisionComment(toPlainText(doc)))
        jobs.push({ kind: 'comment', issueKey: issue.key, commentId: c.id });
    }
  }
  return { scanned: p.issues.length, jobs, next: p.nextPageToken || null };
}
