import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionSource, Scope } from '../../src/contracts';
import { DecisionsRepo } from '../../src/db/decisions';
import { SourcesRepo } from '../../src/db/sources';
import { S } from '../../src/frontend/strings';
import { indexDecision } from '../../src/retrieval/indexer';
import { listDecisions, pageDecisionCount, pageDecisions } from '../../src/ui-api/decisions';
import { newDecision } from '../fakes/decisions';
import { createFakeDb, type FakeDb } from '../fakes/sqliteDb';

let db: FakeDb;
let repo: DecisionsRepo;
let sources: SourcesRepo;
beforeEach(() => {
  db = createFakeDb();
  repo = new DecisionsRepo(db);
  sources = new SourcesRepo(db);
});

const noNames = async () => new Map<string, string>();
const scope = (over: Partial<Scope> = {}): Scope => ({
  projects: [],
  spaces: [],
  components: [],
  labels: [],
  global: false,
  ...over,
});
const pageSource = (pageId: string, localId: string): DecisionSource => ({
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: pageId,
  localId,
  url: `https://site.example/wiki/pages/${pageId}`,
  excerpt: 'excerpt',
  authorAccountId: null,
  capturedAt: '2026-11-01T00:00:00.000Z',
});
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute));

describe('listDecisions', () => {
  it('rejects invalid input with a code, not a throw', async () => {
    for (const bad of [{ limit: 0 }, { limit: 51 }, { status: ['MAYBE'] }, { cursor: 5 }, 'nope']) {
      const r = await listDecisions(db, bad, noNames);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
    }
  });

  it('returns an empty first page on an empty register', async () => {
    expect(await listDecisions(db, undefined, noNames)).toEqual({
      ok: true,
      data: { items: [], nextCursor: null, topOnly: false, hidden: 0 },
    });
  });

  it('returns rows with sources, owner names and keyset pages, newest activity first', async () => {
    const a = await repo.create(newDecision({ title: 'A', ownerAccountId: 'acc-1' }), null, at(1));
    const b = await repo.create(newDecision({ title: 'B', ownerAccountId: 'acc-2' }), null, at(2));
    const c = await repo.create(newDecision({ title: 'C', decidedAt: '2026-10-30T00:00:00.000Z' }), null, at(3));
    await sources.upsert(a.id, pageSource('100', 'x'));
    const names = vi.fn(async (ids: string[]) => new Map(ids.filter((i) => i === 'acc-1').map((i) => [i, 'Ana'])));

    const first = await listDecisions(db, { limit: 2 }, names);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.items.map((d) => d.ref)).toEqual([c.ref, b.ref]);
    expect(first.data.items[0]).toMatchObject({ owner: null, decidedAt: '2026-10-30T00:00:00.000Z', sources: [] });
    expect(first.data.items[1]?.owner).toEqual({ accountId: 'acc-2', name: null });
    expect(names).toHaveBeenCalledWith(['acc-2']);
    expect(first.data.nextCursor).not.toBeNull();

    const second = await listDecisions(db, { limit: 2, cursor: first.data.nextCursor }, names);
    expect(second.ok && second.data).toEqual({
      topOnly: false,
      hidden: 0,
      nextCursor: null,
      items: [
        expect.objectContaining({
          ref: a.ref,
          owner: { accountId: 'acc-1', name: 'Ana' },
          sources: [{ type: 'CONFLUENCE_DECISION_ITEM', url: 'https://site.example/wiki/pages/100' }],
        }),
      ],
    });
  });

  it('keeps rows when owner names cannot be read', async () => {
    await repo.create(newDecision({ ownerAccountId: 'acc-1' }), null);
    const r = await listDecisions(db, {}, () => Promise.reject(new Error('403')));
    expect(r.ok && r.data.items[0]?.owner).toEqual({ accountId: 'acc-1', name: null });
  });

  it('filters by status', async () => {
    await repo.create(newDecision({ status: 'ACCEPTED' }), null);
    const p = await repo.create(newDecision({ status: 'PROPOSED' }), null);
    const r = await listDecisions(db, { status: ['PROPOSED'] }, noNames);
    expect(r.ok && r.data.items.map((d) => d.id)).toEqual([p.id]);
  });

  it('looks a decision up by its id, case-insensitively, honouring the status filter', async () => {
    const d = await repo.create(newDecision(), null);
    await repo.create(newDecision(), null);
    const hit = await listDecisions(db, { query: ` ${d.ref.toLowerCase()} ` }, noNames);
    expect(hit.ok && hit.data).toEqual({
      items: [expect.objectContaining({ id: d.id })],
      nextCursor: null,
      topOnly: false,
      hidden: 0,
    });
    const miss = await listDecisions(db, { query: d.ref, status: ['REJECTED'] }, noNames);
    expect(miss.ok && miss.data.items).toEqual([]);
    const none = await listDecisions(db, { query: `${d.ref}99` }, noNames);
    expect(none.ok && none.data.items).toEqual([]);
  });

  it('searches text across all statuses when none is chosen', async () => {
    const soap = await repo.create(
      newDecision({ title: 'SOAP gateway', statement: 'No new endpoints on the SOAP gateway', status: 'PROPOSED' }),
      null,
    );
    const other = await repo.create(newDecision({ title: 'Billing', statement: 'Invoices are monthly' }), null);
    await indexDecision(db, soap.id);
    await indexDecision(db, other.id);
    const r = await listDecisions(db, { query: 'soap endpoints' }, noNames);
    expect(r.ok && r.data).toEqual({
      items: [expect.objectContaining({ id: soap.id })],
      nextCursor: null,
      topOnly: false,
      hidden: 0,
    });
  });

  it('applies the macro space when the caller gives none', async () => {
    const inSpace = await repo.create(newDecision({ scope: scope({ spaces: ['ENG'] }) }), null);
    await repo.create(newDecision({ scope: scope({ spaces: ['OPS'] }) }), null);
    const r = await listDecisions(db, {}, noNames, 'ENG');
    expect(r.ok && r.data.items.map((d) => d.id)).toEqual([inSpace.id]);
  });

  it('maps a tampered cursor to INVALID_CURSOR and storage failures to LIST_FAILED', async () => {
    const bad = await listDecisions(db, { cursor: 'not-a-cursor' }, noNames);
    expect(!bad.ok && bad.error.code).toBe('INVALID_CURSOR');
    const broken = { query: () => Promise.reject(new Error('down')), exec: () => Promise.reject(new Error('down')) };
    const failed = await listDecisions(broken, {}, noNames);
    expect(!failed.ok && failed.error).toEqual({ code: 'LIST_FAILED', message: 'Could not load decisions.' });
  });

  it('loads 50 decisions well inside the 1.5 s budget', async () => {
    for (let i = 0; i < 60; i++) {
      const d = await repo.create(newDecision({ ownerAccountId: `acc-${i % 5}` }), null, at(i));
      await sources.upsert(d.id, pageSource(String(1000 + i), 'x'));
    }
    const started = performance.now();
    const r = await listDecisions(db, { limit: 50 }, noNames);
    expect(r.ok && r.data.items).toHaveLength(50);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('pageDecisions', () => {
  const REGISTER = '/jira/apps/app/env';

  it('rejects a non-numeric page id without checking permissions', async () => {
    const canView = vi.fn(async () => true);
    for (const bad of [{ pageId: 'abc' }, { pageId: '' }, {}, null]) {
      const r = await pageDecisions(db, bad, canView, REGISTER);
      expect(!r.ok && r.error.code).toBe('INVALID_INPUT');
    }
    expect(canView).not.toHaveBeenCalled();
  });

  it('hides everything when the caller cannot view the page', async () => {
    const d = await repo.create(newDecision(), null);
    await sources.upsert(d.id, pageSource('42', 'x'));
    const r = await pageDecisions(db, { pageId: '42' }, async () => false, REGISTER);
    expect(r).toEqual({ ok: true, data: { visible: false, decisions: [] } });
  });

  it('returns an empty list for a visible page without decisions', async () => {
    const r = await pageDecisions(db, { pageId: '42' }, async () => true, REGISTER);
    expect(r).toEqual({ ok: true, data: { visible: true, decisions: [] } });
  });

  it('lists only this page’s decisions, once each, in id order, with Register links and short excerpts', async () => {
    const long = 'We will route every new public API through the REST gateway. '.repeat(5);
    const first = await repo.create(newDecision({ title: 'REST only', statement: long }), null);
    const second = await repo.create(newDecision({ title: 'Second', statement: 'Short', status: 'PROPOSED' }), null);
    const elsewhere = await repo.create(newDecision(), null);
    await sources.upsert(second.id, pageSource('42', 'b'));
    await sources.upsert(first.id, pageSource('42', 'a'));
    await sources.upsert(first.id, { ...pageSource('42', 'c'), sourceType: 'CONFLUENCE_DACI', localId: null });
    await sources.upsert(elsewhere.id, pageSource('43', 'a'));

    const r = await pageDecisions(db, { pageId: '42' }, async () => true, REGISTER);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.decisions.map((d) => d.ref)).toEqual([first.ref, second.ref]);
    expect(r.data.decisions[0]?.link).toBe(`${REGISTER}/decision/${first.ref}`);
    expect(r.data.decisions[0]?.excerpt.length).toBe(160);
    expect(r.data.decisions[0]?.excerpt.endsWith('…')).toBe(true);
    expect(r.data.decisions[1]).toMatchObject({ title: 'Second', excerpt: 'Short', status: 'PROPOSED' });
    expect(await pageDecisionCount(db, '42')).toBe(2);
    expect(await pageDecisionCount(db, '43')).toBe(1);
    expect(await pageDecisionCount(db, '44')).toBe(0);
  });

  it('fails closed when the permission check errors', async () => {
    const r = await pageDecisions(db, { pageId: '42' }, () => Promise.reject(new Error('network')), REGISTER);
    expect(!r.ok && r.error.code).toBe('PAGE_DECISIONS_FAILED');
  });
});

describe('strings', () => {
  it('pluralises counts', () => {
    expect(S.bylineTitle(1)).toBe('1 decision captured');
    expect(S.bylineTitle(0)).toBe('0 decisions captured');
    expect(S.aiUsage(1, 1)).toBe('AI usage today: 1 call, 1 token.');
    expect(S.aiUsage(2, 30)).toBe('AI usage today: 2 calls, 30 tokens.');
  });
});
