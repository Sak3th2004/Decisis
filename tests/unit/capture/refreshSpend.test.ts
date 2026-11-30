import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AdfNode } from '../../../src/capture/adf/decisions';
import { pageCandidates, type SourceMeta } from '../../../src/capture/candidates';
import { captureTarget, persistCapture } from '../../../src/capture/persist';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

// Re-enrichment through the real enrichDecision adapter (Forge LLM, KVS and SQL replaced by in-memory stand-ins):
// once the background share of the spend cap is used up, a refresh makes no model call at all.
const h = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  db: null as unknown as FakeDb, // one database per file: the adapter's guard creates its ledger row once per module
  calls: 0,
}));

vi.mock('@forge/llm', () => ({
  list: async () => ({
    models: [
      {
        model: 'test-haiku-1',
        status: 'active',
        class: 'haiku',
        pricing: { inputCreditsPerMillionTokens: 10, outputCreditsPerMillionTokens: 10 },
      },
    ],
  }),
  chat: async () => {
    h.calls++;
    throw new Error('the model must not be called');
  },
}));
vi.mock('@forge/sql', () => ({
  sql: { prepare: () => ({ bindParams: () => ({ execute: async () => ({ rows: [] }) }) }) },
}));
vi.mock('../../../src/platform/kvs', () => ({
  kvGet: async <T>(k: string, s: z.ZodType<T>) => {
    const r = s.safeParse(h.kv.get(k));
    return h.kv.has(k) && r.success ? r.data : null;
  },
  kvSet: async (k: string, v: unknown) => void h.kv.set(k, v),
}));
vi.mock('../../../src/db/forgeDb', () => ({
  forgeDb: {
    query: (sql: string, p?: never[]) => h.db.query(sql, p),
    exec: (sql: string, p?: never[]) => h.db.exec(sql, p),
  },
}));
vi.mock('../../../src/guard/adjudicator', () => ({ getAdjudicator: () => null, getBackgroundAdjudicator: () => null }));

const { enrichDecision, spend } = await import('../../../src/intelligence/llm');

const meta: SourceMeta = {
  productRef: '9001',
  url: 'https://example.test/wiki/spaces/OPS/pages/9001',
  authorAccountId: null,
  capturedAt: '2026-11-29T09:00:00.000Z',
  spaceKey: 'OPS',
  projectKey: null,
};
const doc: AdfNode = {
  type: 'doc',
  content: [
    {
      type: 'decisionList',
      content: [
        {
          type: 'decisionItem',
          attrs: { localId: 'a1', state: 'DECIDED' },
          content: [{ type: 'text', text: 'Background jobs run on the shared queue cluster only.' }],
        },
      ],
    },
  ],
};

beforeEach(() => {
  h.kv.clear();
  h.db ??= createFakeDb();
  h.calls = 0;
  vi.stubEnv('PRECEDENT_AI_CAP_USD', '0.01'); // 10,000 micros; background may use 5,000
});

describe('re-enrichment spend', () => {
  it('background share used up → the refresh is refused without a model call and the decision is unchanged', async () => {
    const enrich = (c: Parameters<typeof enrichDecision>[0]) => enrichDecision(c, { background: true });
    const target = captureTarget({ kind: 'page', pageId: '9001', spaceKey: 'OPS' });
    let t = Date.parse('2026-11-29T09:00:00.000Z');
    const now = () => new Date(t);
    await spend.settle((await spend.reserve(5_000))!, 5_000);
    await persistCapture(h.db, enrich, target, pageCandidates(doc, meta), now);
    t += 3_600_000;
    const sum = await persistCapture(h.db, enrich, target, pageCandidates(doc, meta), now);
    expect(sum).toMatchObject({ unchanged: 1, refreshed: 1, enriched: 0 });
    expect(h.calls).toBe(0);
    expect(h.db.sqlite.prepare('SELECT version FROM decisions').all()).toEqual([{ version: 1 }]);
  });
});
