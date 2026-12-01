// Scale checks on the in-memory sqlite fake (NOT Forge SQL): numbers are relative, budgets are deliberately generous.
// Run alone with `npm run perf`.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Adjudicator } from '../../src/contracts';
import { recomputeHealth } from '../../src/domain/health';
import { runGuard } from '../../src/guard/pipeline';
import { indexDecision, readCorpusStats } from '../../src/retrieval/indexer';
import { searchDecisions } from '../../src/retrieval/search';
import { createFakeDb, type FakeDb } from '../fakes/sqliteDb';
import { AREA, TECH, indexAll, pct, rng, seedCorpus } from '../fakes/synthetic';

vi.mock('../../src/guard/adjudicator', () => ({ getAdjudicator: () => null, getBackgroundAdjudicator: () => null }));

const N = 1000;
const report = (name: string, o: Record<string, number | string>) =>
  console.log(
    `[perf] ${name} ${Object.entries(o)
      .map(([k, v]) => `${k}=${typeof v === 'number' ? v.toFixed(1) : v}`)
      .join(' ')}`,
  );

let db: FakeDb;
let rows: Awaited<ReturnType<typeof seedCorpus>>;

beforeAll(async () => {
  db = createFakeDb();
  rows = await seedCorpus(db, N);
}, 120_000);

const count = (t: string) => Number((db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
const issueText = (r: () => number) =>
  `Use ${TECH[Math.floor(r() * TECH.length)]} for ${AREA[Math.floor(r() * AREA.length)]} data\nWe will store it there and queue the jobs.`;

describe('1,000 decisions', () => {
  it('indexes all of them with exact corpus stats', async () => {
    const t0 = performance.now();
    await indexAll(db, rows);
    const ms = performance.now() - t0;
    report('index', { decisions: N, totalMs: ms, perDecisionMs: ms / N });
    expect((await readCorpusStats(db)).n).toBe(N);
    expect(count('doc_stats')).toBe(N);
    expect(ms).toBeLessThan(120_000);
    // re-indexing the same versions is a no-op
    expect(await indexDecision(db, rows[0]!.id)).toMatchObject({ status: 'skipped' });
  }, 180_000);

  it('search p95 stays far below the 8 s action budget', async () => {
    const r = rng(11);
    const times: number[] = [];
    let hits = 0;
    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      const res = await searchDecisions(db, { text: issueText(r), limit: 10 });
      times.push(performance.now() - t0);
      hits += res.length;
      expect(res.length).toBeLessThanOrEqual(10);
    }
    report('search', { queries: 200, p50Ms: pct(times, 0.5), p95Ms: pct(times, 0.95) });
    expect(hits).toBeGreaterThan(0);
    expect(pct(times, 0.95)).toBeLessThan(2_000);
  }, 120_000);

  it('deterministic dry-run guard p95 is under 5 s', async () => {
    const r = rng(13);
    const times: number[] = [];
    let candidates = 0;
    for (let i = 0; i < 60; i++) {
      const t0 = performance.now();
      const out = await runGuard({ db, adjudicate: null }, { issueKey: null, text: issueText(r) }, { mode: 'dryRun' });
      times.push(performance.now() - t0);
      candidates += out.stats.candidates;
    }
    report('guard-dryrun', { runs: 60, p50Ms: pct(times, 0.5), p95Ms: pct(times, 0.95), candidates });
    expect(pct(times, 0.95)).toBeLessThan(5_000);
  }, 120_000);

  it('50-issue burst: no duplicate evaluations, second pass is free', async () => {
    const adjudicate = vi.fn<Adjudicator>(async () => ({
      verdict: {
        verdict: 'RELATED',
        confidence: 0.6,
        decisionQuote: '',
        workItemQuote: '',
        explanation: 'Same topic, compatible.',
      },
      verified: true,
      model: 'test-model',
      escalated: false,
    }));
    const r = rng(17);
    const texts = Array.from({ length: 50 }, () => issueText(r));
    const pass = async () => {
      const t0 = performance.now();
      for (let i = 0; i < 50; i++) {
        await runGuard({ db, adjudicate }, { issueKey: `BURST-${i + 1}`, text: texts[i]! }, { mode: 'persist' });
      }
      return performance.now() - t0;
    };
    const first = await pass();
    const rowsAfterFirst = count('conflicts');
    const calls = adjudicate.mock.calls.length;
    const dupes = Number(
      (
        db.sqlite
          .prepare(
            'SELECT COUNT(*) AS n FROM (SELECT 1 FROM conflicts GROUP BY decision_id, decision_version, issue_key, issue_text_hash HAVING COUNT(*) > 1)',
          )
          .get() as { n: number }
      ).n,
    );
    const second = await pass();
    report('burst50', { firstMs: first, secondMs: second, conflictRows: rowsAfterFirst, adjudications: calls });
    expect(dupes).toBe(0);
    expect(count('conflicts')).toBe(rowsAfterFirst);
    expect(adjudicate.mock.calls.length).toBe(calls);
    expect(first).toBeLessThan(120_000);
  }, 300_000);

  it('health recompute covers every decision inside its 45 s budget', async () => {
    const t0 = performance.now();
    const res = await recomputeHealth(db, { deadlineMs: 45_000 });
    report('health', { decisions: N, ms: performance.now() - t0 });
    expect(res.complete).toBe(true);
    expect(res.scanned).toBe(N);
  }, 120_000);
});
