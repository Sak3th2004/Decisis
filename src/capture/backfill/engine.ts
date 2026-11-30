// Backfill: page through every page of a space (CQL) or every work item of a project (JQL) and enqueue capture jobs
// for them. The nightly reconcile reuses the same resumable chains under reserved keys (see RECONCILE_KEY). Resumable: progress and cursor live in KVS; each run stops before the function timeout (or after a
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
  /** work items to re-guard (nightly reconcile only) */
  guards?: string[];
  next: string | null;
}

export interface BackfillDeps {
  /** One page of search results; null when the search is rejected (bad key, no access). Throws on transient errors. */
  search(target: BackfillTarget, key: string, cursor: string | null): Promise<SearchPage | null>;
  enqueueCaptures(jobs: CaptureJob[]): Promise<void>;
  enqueueGuards(issueKeys: string[]): Promise<void>;
  pushBackfill(job: BackfillJob, delaySeconds?: number): Promise<void>;
  getStatus(target: BackfillTarget, key: string): Promise<BackfillStatus | null>;
  setStatus(status: BackfillStatus): Promise<void>;
  now(): number;
}

// Keys go into CQL/JQL and KVS keys: letters, digits and underscore only (personal "~" spaces are not supported).
export const BackfillKey = z.string().regex(/^[A-Za-z0-9_]{1,100}$/);
export const statusKey = (target: BackfillTarget, key: string) => `capture-cursor:${target}:${key}`;

/**
 * Reserved chain keys (space and project keys never start with "_"). RECONCILE_KEY: everything updated in the
 * last RECONCILE_WINDOW (missed product events). SWEEP_KEY (space only): re-check every stored page source and
 * record SOURCE_REMOVED for pages that are gone.
 */
export const RECONCILE_KEY = '_recent';
export const SWEEP_KEY = '_sources';
export const RECONCILE_WINDOW = '26h';

/** Recently modified pages, limited to settings.captureSpaces when set; unsafe keys are dropped, never quoted in. */
export function reconcileCql(captureSpaces: readonly string[]): string {
  const cql = `type = page and lastmodified >= now("-${RECONCILE_WINDOW}")`;
  if (captureSpaces.length === 0) return cql;
  const keys = captureSpaces.filter((k) => BackfillKey.safeParse(k).success && !k.startsWith('_'));
  // every configured key invalid: match nothing rather than widen to all spaces
  return keys.length ? `${cql} and space in (${keys.map((k) => `"${k}"`).join(',')})` : `${cql} and id = 0`;
}

export const RECONCILE_JQL = `updated >= -${RECONCILE_WINDOW} ORDER BY key ASC`;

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
    const guards = page.guards ?? [];
    await deps.enqueueCaptures(page.jobs);
    if (guards.length) await deps.enqueueGuards(guards);
    jobs += page.jobs.length + guards.length;
    await save({
      cursor: page.next,
      processed: s.processed + page.scanned,
      enqueued: s.enqueued + page.jobs.length + guards.length,
      done: page.next === null,
    });
    if (s.done) return s;
  }
}

// ---- search result parsing (pure) ----

const CqlPage = z.object({
  results: z.array(
    z
      .object({
        content: z
          .object({ id: z.string(), type: z.string(), space: z.object({ key: z.string() }).loose().nullish() })
          .loose()
          .nullish(),
        resultGlobalContainer: z.object({ displayUrl: z.string() }).loose().nullish(),
      })
      .loose(),
  ),
  _links: z.object({ next: z.string().optional() }).loose().optional(),
});

/**
 * `/wiki/rest/api/search` results → page capture jobs; the next cursor comes from `_links.next`. The space key comes
 * from `content.space` (search with `expand=content.space`), then the result's `/spaces/KEY` container URL, else
 * `spaceKey`; pages with none are skipped.
 */
export function parseCqlPage(raw: unknown, spaceKey: string | null): SearchPage {
  const p = CqlPage.parse(raw);
  const jobs: CaptureJob[] = p.results.flatMap((r) => {
    const space =
      r.content?.space?.key ?? /^\/spaces\/([^/?#]+)/.exec(r.resultGlobalContainer?.displayUrl ?? '')?.[1] ?? spaceKey;
    return r.content?.type === 'page' && /^\d+$/.test(r.content.id) && space
      ? [{ kind: 'page' as const, pageId: r.content.id, spaceKey: space }]
      : [];
  });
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
          project: z.object({ key: z.string() }).loose().nullish(),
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
 * With `guard`, every work item whose project it allows is also listed for a guard run (needs `fields=project`).
 * shortcut: only the comments embedded in the search result are scanned; very long threads need a comment-page fetch.
 */
export function parseJqlPage(raw: unknown, guard?: (projectKey: string) => boolean): SearchPage {
  const p = JqlPage.parse(raw);
  const jobs: CaptureJob[] = [];
  const guards: string[] = [];
  for (const issue of p.issues) {
    const { description, comment, project } = issue.fields;
    if (guard && project && guard(project.key)) guards.push(issue.key);
    if (description && hasItems(description as AdfNode))
      jobs.push({ kind: 'issue', issueKey: issue.key, field: 'description' });
    for (const c of comment?.comments ?? []) {
      if (!c.body || c.author?.accountType === 'app') continue;
      const doc = c.body as AdfNode;
      if (hasItems(doc) || parseDecisionComment(toPlainText(doc)))
        jobs.push({ kind: 'comment', issueKey: issue.key, commentId: c.id });
    }
  }
  return { scanned: p.issues.length, jobs, ...(guard ? { guards } : {}), next: p.nextPageToken || null };
}

// ---- stored-source sweep (pure) ----

export interface SweepDeps {
  /** stored page ids after `after`, ascending */
  listPageRefs(after: string | null, limit: number): Promise<string[]>;
  /** true only when the page is authoritatively gone (404 / trashed); throws on transient errors */
  pageGone(pageId: string): Promise<boolean>;
  /** records SOURCE_REMOVED for the page's sources (once each); never deletes */
  removePage(pageId: string): Promise<void>;
}

export const SWEEP_PAGE = 50;

/** One sweep step for the SWEEP_KEY chain: probe the next stored pages, flag the gone ones. Enqueues nothing. */
export async function sweepPages(deps: SweepDeps, cursor: string | null): Promise<SearchPage> {
  const refs = await deps.listPageRefs(cursor, SWEEP_PAGE);
  for (const id of refs) if (await deps.pageGone(id)) await deps.removePage(id);
  return { scanned: refs.length, jobs: [], next: refs.length === SWEEP_PAGE ? refs[refs.length - 1]! : null };
}
