import { describe, expect, it } from 'vitest';
import {
  CONTINUE_DELAY_S,
  JOBS_PER_RUN,
  parseCqlPage,
  parseJqlPage,
  RECONCILE_JQL,
  RECONCILE_KEY,
  reconcileCql,
  RUN_BUDGET_MS,
  runBackfill,
  startBackfill,
  statusKey,
  sweepPages,
  SWEEP_PAGE,
  type BackfillDeps,
  type BackfillStatus,
  type SearchPage,
} from '../../../src/capture/backfill/engine';
import type { BackfillJob, CaptureJob } from '../../../src/contracts';

/** In-memory deps: `pages` is the search result sequence (cursor = index), `tick` advances the fake clock per search. */
function harness(pages: (SearchPage | null)[], tick = 1_000) {
  let clock = Date.parse('2026-11-29T10:00:00.000Z');
  const kv = new Map<string, BackfillStatus>();
  const captured: CaptureJob[] = [];
  const guarded: string[] = [];
  const pushed: { job: BackfillJob; delay?: number }[] = [];
  const deps: BackfillDeps = {
    async search(_t, _k, cursor) {
      clock += tick;
      const p = pages[Number(cursor ?? 0)];
      if (p === undefined) throw new Error('no such page');
      return p;
    },
    enqueueCaptures: async (jobs) => void captured.push(...jobs),
    enqueueGuards: async (keys) => void guarded.push(...keys),
    pushBackfill: async (job, delay) => void pushed.push({ job, delay }),
    getStatus: async (t, k) => kv.get(statusKey(t, k)) ?? null,
    setStatus: async (s) => void kv.set(statusKey(s.target, s.key), s),
    now: () => clock,
  };
  return { deps, captured, guarded, pushed, kv, advance: (ms: number) => (clock += ms) };
}

const pageJobs = (from: number, n: number): CaptureJob[] =>
  Array.from({ length: n }, (_, i) => ({ kind: 'page', pageId: String(from + i), spaceKey: 'ENG' }));
const pagesOf = (count: number, size: number): SearchPage[] =>
  Array.from({ length: count }, (_, i) => ({
    scanned: size,
    jobs: pageJobs(i * size, size),
    next: i + 1 < count ? String(i + 1) : null,
  }));

/** Drains the queue like the platform would: runs every pushed backfill message in order. */
async function drain(h: ReturnType<typeof harness>) {
  let runs = 0;
  while (h.pushed.length) {
    const { job } = h.pushed.shift()!;
    await runBackfill(h.deps, job);
    runs++;
  }
  return runs;
}

describe('backfill engine', () => {
  it('a 200-page space completes, resumable across runs, every page enqueued once', async () => {
    const h = harness(pagesOf(4, 50));
    const s = await startBackfill(h.deps, 'space', 'ENG');
    expect(s).toMatchObject({ done: false, processed: 0, cursor: null });
    await drain(h);
    const status = h.kv.get('capture-cursor:space:ENG')!;
    expect(status).toMatchObject({ done: true, processed: 200, enqueued: 200, errors: 0, cursor: null });
    expect(new Set(h.captured.map((j) => (j.kind === 'page' ? j.pageId : ''))).size).toBe(200);
  });

  it('stops after JOBS_PER_RUN and continues later with a delay (rate limit)', async () => {
    const h = harness(pagesOf(6, 50));
    await startBackfill(h.deps, 'space', 'ENG');
    await runBackfill(h.deps, h.pushed.shift()!.job);
    expect(h.captured).toHaveLength(JOBS_PER_RUN);
    expect(h.pushed).toEqual([{ job: expect.objectContaining({ cursor: '4' }), delay: CONTINUE_DELAY_S }]);
    const runs = await drain(h);
    expect(runs).toBe(1);
    expect(h.captured).toHaveLength(300);
  });

  it('stops before the function deadline and re-enqueues a continuation (fake clock)', async () => {
    const h = harness(pagesOf(10, 1), RUN_BUDGET_MS / 3);
    await startBackfill(h.deps, 'space', 'ENG');
    const s = await runBackfill(h.deps, h.pushed.shift()!.job);
    expect(s).toMatchObject({ done: false, processed: 3, cursor: '3' });
    expect(h.pushed).toHaveLength(1);
    await drain(h);
    expect(h.kv.get('capture-cursor:space:ENG')).toMatchObject({ done: true, processed: 10 });
  });

  it('a re-run retires the old chain and starts over; finished runs ignore redelivery', async () => {
    const h = harness(pagesOf(2, 10));
    await startBackfill(h.deps, 'project', 'PAY');
    const stale = h.pushed.shift()!.job;
    h.advance(5_000);
    await startBackfill(h.deps, 'project', 'PAY');
    expect(await runBackfill(h.deps, stale)).toMatchObject({ processed: 0 }); // superseded: no work
    await drain(h);
    expect(h.captured).toHaveLength(20);
    const done = h.kv.get('capture-cursor:project:PAY')!;
    expect(await runBackfill(h.deps, { ...stale, startedAt: done.startedAt })).toEqual(done);
    expect(h.captured).toHaveLength(20);
  });

  it('a rejected search ends the run with an error; transient errors throw for a queue retry', async () => {
    const h = harness([null]);
    await startBackfill(h.deps, 'space', 'ENG');
    expect(await runBackfill(h.deps, h.pushed.shift()!.job)).toMatchObject({ done: true, errors: 1 });

    const t = harness([]);
    await startBackfill(t.deps, 'space', 'ENG');
    await expect(runBackfill(t.deps, t.pushed.shift()!.job)).rejects.toThrow();
  });

  it('rejects keys that could inject CQL/JQL', async () => {
    const h = harness([]);
    await expect(startBackfill(h.deps, 'space', 'ENG" or type = blogpost')).rejects.toThrow();
    expect(await runBackfill(h.deps, { target: 'space', key: 'NONE', cursor: null, startedAt: 'x' })).toBeNull();
  });
});

const adf = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const decided = {
  type: 'decisionList',
  content: [
    {
      type: 'decisionItem',
      attrs: { localId: 'x', state: 'DECIDED' },
      content: [{ type: 'text', text: 'Use Postgres' }],
    },
  ],
};

describe('nightly reconcile', () => {
  it('queries only the last 26 h, within captureSpaces, never with unsafe keys', () => {
    expect(reconcileCql([])).toBe('type = page and lastmodified >= now("-26h")');
    expect(reconcileCql(['ENG', 'OPS'])).toBe('type = page and lastmodified >= now("-26h") and space in ("ENG","OPS")');
    expect(reconcileCql(['ENG', 'X" or type = blogpost', '_recent'])).toBe(
      'type = page and lastmodified >= now("-26h") and space in ("ENG")',
    );
    expect(reconcileCql(['bad"key'])).toContain('id = 0');
    expect(RECONCILE_JQL).toBe('updated >= -26h ORDER BY key ASC');
  });

  it('guard jobs count towards the per-run cap; the rest continue on the cursor', async () => {
    const page = (i: number): SearchPage => ({
      scanned: 50,
      jobs: pageJobs(i * 10, 10),
      guards: Array.from({ length: 40 }, (_, g) => `G${i}-${g}`),
      next: i < 5 ? String(i + 1) : null,
    });
    const h = harness(Array.from({ length: 6 }, (_, i) => page(i)));
    await startBackfill(h.deps, 'project', RECONCILE_KEY);
    await runBackfill(h.deps, h.pushed.shift()!.job);
    expect(h.captured.length + h.guarded.length).toBe(JOBS_PER_RUN);
    expect(h.pushed).toEqual([{ job: expect.objectContaining({ cursor: '4' }), delay: CONTINUE_DELAY_S }]);
    await drain(h);
    expect(h.captured).toHaveLength(60);
    expect(h.guarded).toHaveLength(240);
    expect(h.kv.get(statusKey('project', RECONCILE_KEY))).toMatchObject({ done: true, enqueued: 300 });
  });

  it('sweep: flags only gone pages, resumes after the last ref, enqueues nothing', async () => {
    const refs = Array.from({ length: SWEEP_PAGE + 3 }, (_, i) => String(1000 + i));
    const removed: string[] = [];
    const deps = {
      listPageRefs: async (after: string | null, limit: number) =>
        refs.filter((r) => after === null || r > after).slice(0, limit),
      pageGone: async (id: string) => id === '1001' || id === '1051',
      removePage: async (id: string) => void removed.push(id),
    };
    const first = await sweepPages(deps, null);
    expect(first).toEqual({ scanned: SWEEP_PAGE, jobs: [], next: refs[SWEEP_PAGE - 1] });
    const second = await sweepPages(deps, first.next);
    expect(second).toEqual({ scanned: 3, jobs: [], next: null });
    expect(removed).toEqual(['1001', '1051']);
  });
});

describe('search parsing', () => {
  it('CQL: page jobs and the cursor from _links.next', () => {
    const p = parseCqlPage(
      {
        results: [
          { content: { id: '101', type: 'page' } },
          { content: { id: '102', type: 'blogpost' } },
          { content: null },
        ],
        _links: { next: '/rest/api/search?cql=space%3DENG&limit=50&cursor=abc%3D%3D' },
      },
      'ENG',
    );
    expect(p).toEqual({ scanned: 3, jobs: [{ kind: 'page', pageId: '101', spaceKey: 'ENG' }], next: 'abc==' });
    expect(parseCqlPage({ results: [], _links: {} }, 'ENG').next).toBeNull();
    expect(() => parseCqlPage({ nope: 1 }, 'ENG')).toThrow();
  });

  it('CQL across spaces: the space comes from the result, then its container URL; none → skipped', () => {
    const p = parseCqlPage(
      {
        results: [
          { content: { id: '201', type: 'page', space: { key: 'OPS' } } },
          { content: { id: '202', type: 'page' }, resultGlobalContainer: { title: 'Eng', displayUrl: '/spaces/ENG' } },
          { content: { id: '203', type: 'page' } },
        ],
      },
      null,
    );
    expect(p.jobs).toEqual([
      { kind: 'page', pageId: '201', spaceKey: 'OPS' },
      { kind: 'page', pageId: '202', spaceKey: 'ENG' },
    ]);
  });

  it('JQL reconcile: guard keys only for allowed projects, capture jobs unchanged', () => {
    const p = parseJqlPage(
      {
        issues: [
          { key: 'PAY-1', fields: { project: { key: 'PAY' }, description: adf(decided) } },
          { key: 'OPS-1', fields: { project: { key: 'OPS' }, description: null } },
          { key: 'ENG-1', fields: { project: { key: 'ENG' }, description: null } },
        ],
      },
      (project) => project !== 'ENG',
    );
    expect(p.guards).toEqual(['PAY-1', 'OPS-1']);
    expect(p.jobs).toEqual([{ kind: 'issue', issueKey: 'PAY-1', field: 'description' }]);
  });

  it('JQL: only descriptions/comments that hold a decision, never app comments', () => {
    const p = parseJqlPage({
      issues: [
        {
          key: 'PAY-1',
          fields: {
            description: adf(decided),
            comment: {
              comments: [
                { id: '1', body: adf(para('DECISION: cache tenant config')) },
                { id: '2', body: adf(para('we made a decision yesterday')) },
                { id: '3', body: adf(para('DECISION: loop')), author: { accountType: 'app' } },
                { id: '4', body: adf(decided) },
              ],
            },
          },
        },
        { key: 'PAY-2', fields: { description: null } },
      ],
      nextPageToken: 'tok',
    });
    expect(p).toEqual({
      scanned: 2,
      next: 'tok',
      jobs: [
        { kind: 'issue', issueKey: 'PAY-1', field: 'description' },
        { kind: 'comment', issueKey: 'PAY-1', commentId: '1' },
        { kind: 'comment', issueKey: 'PAY-1', commentId: '4' },
      ],
    });
    expect(parseJqlPage({ issues: [] }).next).toBeNull();
  });
});
