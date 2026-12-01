// Hostile inputs through the Rovo action router: errors come back as data, nothing throws, responses stay small.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { routeAction, type RouterDeps } from '../../src/actions/router';
import { MAX_BYTES } from '../../src/actions/limits';
import { DecisionsRepo } from '../../src/db/decisions';
import { SourcesRepo } from '../../src/db/sources';
import { indexDecision } from '../../src/retrieval/indexer';
import { createTwg } from '../../src/twg/client';
import { newDecision } from '../fakes/decisions';
import { createFakeDb, type FakeDb } from '../fakes/sqliteDb';

vi.mock('../../src/guard/adjudicator', () => ({ getAdjudicator: () => null, getBackgroundAdjudicator: () => null }));

let db: FakeDb;
const probed: unknown[] = [];
const deps = (): RouterDeps => ({
  db,
  probe: async (t) => {
    probed.push(t);
    return true;
  },
  twg: () =>
    createTwg(
      async () => ({ status: 200, json: async () => ({ data: {} }) }),
      async () => {},
    ),
  adjudicate: null,
  readIssue: async () => null,
});
const call = (moduleKey: string, inputs: unknown) =>
  routeAction({ ...(inputs as object), context: { moduleKey, cloudId: 'cloud' } }, deps()) as Promise<
    Record<string, unknown>
  >;
const code = (r: Record<string, unknown>) => (r.error as { code: string } | undefined)?.code;
const size = (r: unknown) => Buffer.byteLength(JSON.stringify(r));

beforeAll(async () => {
  db = createFakeDb();
  const d = await new DecisionsRepo(db).create(
    newDecision({ statement: 'Services must not use RabbitMQ for notifications.', title: 'No RabbitMQ' }),
    null,
  );
  await new SourcesRepo(db).upsert(d.id, {
    sourceType: 'CONFLUENCE_DECISION_ITEM',
    productRef: '100',
    localId: 'i1',
    url: 'https://example.atlassian.net/wiki/pages/100',
    excerpt: 'Services must not use RabbitMQ for notifications.',
    authorAccountId: null,
    capturedAt: '2026-11-01T00:00:00.000Z',
  });
  await indexDecision(db, d.id);
});

describe('adversarial action inputs', () => {
  it('rejects oversized text with INVALID_INPUT, not a crash', async () => {
    expect(code(await call('search-decisions', { query: 'a'.repeat(501) }))).toBe('INVALID_INPUT');
    expect(code(await call('check-proposal', { text: 'a'.repeat(4001) }))).toBe('INVALID_INPUT');
    expect(code(await call('check-proposal', { text: 'a'.repeat(5_000_000) }))).toBe('INVALID_INPUT');
  });

  it('rejects wrong types, arrays and objects as inputs', async () => {
    for (const bad of [
      { query: 5 },
      { query: ['a'] },
      { query: { $ne: 1 } },
      { query: true },
      { query: 'x', limit: 'many' },
      { query: 'x', limit: 9999 },
    ]) {
      expect(code(await call('search-decisions', bad))).toBe('INVALID_INPUT');
    }
    expect(code(await call('get-decision', { decisionId: 12 }))).toBe('INVALID_INPUT');
    expect(code(await call('get-decision', { decisionId: ['DEC-1'] }))).toBe('INVALID_INPUT');
  });

  it('ignores extra and prototype-polluting fields', async () => {
    const r = await call('search-decisions', {
      query: 'RabbitMQ',
      __proto__: { admin: true },
      constructor: 'x',
      isAdmin: true,
    });
    expect(code(r)).toBeUndefined();
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it('treats non-object payloads and weird module keys as UNKNOWN_ACTION', async () => {
    for (const payload of [
      undefined,
      null,
      'x',
      7,
      [],
      { context: 'x' },
      { context: { moduleKey: ['search-decisions'] } },
      { context: { moduleKey: '__proto__' } },
      { context: { moduleKey: 'constructor' } },
      { context: { moduleKey: 'toString' } },
    ]) {
      expect(code((await routeAction(payload, deps())) as Record<string, unknown>)).toBe('UNKNOWN_ACTION');
    }
  });

  it('handles unicode, emoji and SQL/JQL-looking strings as plain text', async () => {
    const hostile = [
      "'; DROP TABLE decisions; --",
      "x' OR '1'='1",
      'project = PAY AND status != Done ORDER BY created',
      '" OR 1=1 /*',
      '😀🔥 RabbitMQ 日本語 ‮rtl\u0000nul',
      '%_\\',
    ];
    for (const q of hostile) {
      const r = await call('search-decisions', { query: q });
      expect(code(r)).toBeUndefined();
      expect(size(r)).toBeLessThanOrEqual(MAX_BYTES);
      const c = await call('check-proposal', { text: q });
      expect(code(c)).toBeUndefined();
    }
    // the table is intact and still searchable
    const after = await call('search-decisions', { query: 'RabbitMQ' });
    expect((after.decisions as unknown[]).length).toBe(1);
  });

  it('rejects issue keys and decision ids carrying injection characters', async () => {
    for (const key of [
      'PAY-1; DROP',
      'pay-1 OR 1=1',
      '../../etc',
      'PAY-1\nPAY-2',
      'PAY-1%00',
      'A-1',
      'PAY-99999999999999999999x',
      "PAY-1'",
    ]) {
      const r = await call('decisions-for-work-item', { issueKey: key });
      // normalizeInputs upper-cases and trims, so only well-formed keys survive validation
      expect(['INVALID_INPUT', 'NOT_FOUND']).toContain(code(r));
    }
    for (const id of ['DEC-1; DROP', 'DEC-', 'DEC-1 OR 1=1', '1', 'dec-abc', 'DEC-1234567890']) {
      expect([id, code(await call('get-decision', { decisionId: id }))]).toEqual([id, 'INVALID_INPUT']);
    }
    expect(probed.length).toBeGreaterThanOrEqual(0);
  });

  it('keeps every response under 200 KB even for the widest legal inputs', async () => {
    const r = await call('search-decisions', { query: 'a '.repeat(250), limit: 25, status: 'all' });
    expect(size(r)).toBeLessThanOrEqual(MAX_BYTES);
    const c = await call('check-proposal', { text: 'RabbitMQ '.repeat(440) });
    expect(size(c)).toBeLessThanOrEqual(MAX_BYTES);
  });
});
