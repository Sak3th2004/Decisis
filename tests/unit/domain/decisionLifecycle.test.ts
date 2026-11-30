// Decision lifecycle: status machine, supersession (conflict closing + recheck), rights and the Register resolvers.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionSource, DecisionStatus } from '../../../src/contracts';
import { createVisibility, type Target } from '../../../src/actions/visibility';
import { ConflictsRepo, type ConflictRow } from '../../../src/db/conflicts';
import { DecisionsRepo, type DecisionRow } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { SourcesRepo } from '../../../src/db/sources';
import {
  DECISION_TRANSITIONS,
  SUPERSEDE_CONFLICTS_MAX,
  allowedTransitions,
  changeStatus,
  mayManage,
  supersede,
} from '../../../src/domain/decisionLifecycle';
import { decisionDetail } from '../../../src/ui-api/detail';
import { changeDecisionStatus, supersedeDecision, type LifecycleEnv } from '../../../src/ui-api/lifecycle';
import { newDecision, sha256 } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

const OWNER = 'acct-owner';
const AUTHOR = 'acct-author';
const ADMIN = 'acct-admin';
const OTHER = 'acct-other';
const STATUSES: DecisionStatus[] = ['PROPOSED', 'ACCEPTED', 'SUPERSEDED', 'DEPRECATED', 'REJECTED'];

let db: FakeDb;
let repo: DecisionsRepo;
let conflicts: ConflictsRepo;
beforeEach(() => {
  db = createFakeDb();
  repo = new DecisionsRepo(db);
  conflicts = new ConflictsRepo(db);
});

const source = (pageId: string, author: string | null = AUTHOR): DecisionSource => ({
  sourceType: 'CONFLUENCE_DECISION_ITEM',
  productRef: pageId,
  localId: 'x',
  url: `https://site.example/wiki/pages/${pageId}`,
  excerpt: 'excerpt',
  authorAccountId: author,
  capturedAt: '2026-11-01T00:00:00.000Z',
});

let pages = 0;
async function decision(status: DecisionStatus = 'ACCEPTED', owner: string | null = OWNER) {
  const d = await repo.create(newDecision({ status, ownerAccountId: owner }), null);
  await new SourcesRepo(db).upsert(d.id, source(String(++pages)));
  return d;
}
const reload = async (d: DecisionRow) => (await repo.getById(d.id))!;
const events = async (d: DecisionRow) => new EventsRepo(db).listByDecision(d.id);

async function conflict(d: DecisionRow, issueKey: string, state: ConflictRow['state'] = 'OPEN') {
  const c = (
    await conflicts.upsertEvaluation({
      decisionId: d.id,
      decisionVersion: d.version,
      issueKey,
      issueTextHash: sha256(`${issueKey}${Math.random()}`),
      verdict: 'CONFLICT',
      confidence: 0.9,
      verified: true,
      decisionQuote: 'q',
      workItemQuote: 'w',
      explanation: 'e',
    })
  ).conflict;
  if (state !== 'OPEN')
    await conflicts.transition(c.id, 'OPEN', { state, resolvedBy: OTHER, resolutionNote: null }, 'DISMISSED');
  return c;
}

// ---------------------------------------------------------------------------------------------------------------
describe('changeStatus', () => {
  const legal = STATUSES.flatMap((from) => DECISION_TRANSITIONS[from].map((to) => [from, to] as const));
  it.each(legal)('%s → %s is legal and recorded with from, to and note', async (from, to) => {
    const d = await decision(from);
    const r = await changeStatus(db, { decisionId: d.id, to, actorAccountId: OWNER, note: '  because  ' });
    expect(r.ok && r.decision.status).toBe(to);
    const e = (await events(d)).at(-1)!;
    expect(e).toMatchObject({ type: 'STATUS_CHANGED', actorAccountId: OWNER });
    expect(e.payload).toMatchObject({ from, to, note: 'because' });
  });

  const illegal = STATUSES.flatMap((from) =>
    STATUSES.filter((to) => !DECISION_TRANSITIONS[from].includes(to)).map((to) => [from, to] as const),
  );
  it.each(illegal)('%s → %s is refused', async (from, to) => {
    const d = await decision(from);
    const r = await changeStatus(db, { decisionId: d.id, to, actorAccountId: OWNER });
    expect(!r.ok && r.error.code).toBe('INVALID_TRANSITION');
    expect((await reload(d)).status).toBe(from);
  });

  it('SUPERSEDED only through supersede, and the UI is told so', async () => {
    expect(allowedTransitions('ACCEPTED')).toEqual(['DEPRECATED', 'SUPERSEDED']);
    expect(allowedTransitions('PROPOSED')).toEqual(['ACCEPTED', 'REJECTED']);
    expect(allowedTransitions('SUPERSEDED')).toEqual([]);
  });

  it('NOT_FOUND for an unknown decision', async () => {
    const r = await changeStatus(db, { decisionId: crypto.randomUUID(), to: 'ACCEPTED', actorAccountId: OWNER });
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('two concurrent changes: one wins, the other gets STATE_CONFLICT', async () => {
    const d = await decision('PROPOSED');
    const rs = await Promise.all([
      changeStatus(db, { decisionId: d.id, to: 'ACCEPTED', actorAccountId: OWNER }),
      changeStatus(db, { decisionId: d.id, to: 'REJECTED', actorAccountId: OWNER }),
    ]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.find((r) => !r.ok)).toMatchObject({ error: { code: 'STATE_CONFLICT' } });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('supersede', () => {
  const enqueue = () => vi.fn(async () => undefined);

  it('accepts a PROPOSED successor, supersedes the old one, closes its open conflicts and queues rechecks', async () => {
    const old = await decision('ACCEPTED');
    const next = await decision('PROPOSED');
    const open = await conflict(old, 'KEY-1');
    const superseding = await conflict(old, 'KEY-2', 'SUPERSEDING');
    const sameIssue = await conflict(old, 'KEY-1');
    const acked = await conflict(old, 'KEY-3', 'ACKNOWLEDGED');
    const enqueueGuard = enqueue();

    const r = await supersede(
      db,
      { oldId: old.id, successorId: next.id, actorAccountId: OWNER, note: 'v2' },
      { enqueueGuard },
    );
    expect(r).toMatchObject({ ok: true, resolvedConflicts: 3, recheckQueued: 2 });
    expect(await reload(old)).toMatchObject({ status: 'SUPERSEDED', supersededBy: next.id });
    expect((await reload(next)).status).toBe('ACCEPTED');
    expect((await events(old)).find((e) => e.type === 'SUPERSEDED')?.payload).toMatchObject({
      supersededBy: next.ref,
      note: 'v2',
    });
    expect((await events(next)).at(-1)?.payload).toMatchObject({
      from: 'PROPOSED',
      to: 'ACCEPTED',
      supersedes: old.ref,
    });
    for (const c of [open, superseding, sameIssue]) {
      expect(await conflicts.getById(c.id)).toMatchObject({
        state: 'RESOLVED',
        resolvedBy: OWNER,
        resolutionNote: `Decision superseded by ${next.ref}`,
      });
    }
    expect((await conflicts.getById(acked.id))?.state).toBe('ACKNOWLEDGED');
    expect(enqueueGuard.mock.calls).toEqual([
      ['KEY-1', 'recheck'],
      ['KEY-2', 'recheck'],
    ]);
  });

  it('an ACCEPTED successor gets no status event', async () => {
    const old = await decision();
    const next = await decision();
    const before = (await events(next)).length;
    const r = await supersede(
      db,
      { oldId: old.id, successorId: next.id, actorAccountId: OWNER },
      { enqueueGuard: enqueue() },
    );
    expect(r.ok).toBe(true);
    expect(await events(next)).toHaveLength(before);
  });

  it(`closes at most ${SUPERSEDE_CONFLICTS_MAX} conflicts per call`, async () => {
    const old = await decision();
    const next = await decision();
    for (let i = 0; i < SUPERSEDE_CONFLICTS_MAX + 5; i++) await conflict(old, `KEY-${i + 1}`);
    const enqueueGuard = enqueue();
    const r = await supersede(db, { oldId: old.id, successorId: next.id, actorAccountId: OWNER }, { enqueueGuard });
    expect(r).toMatchObject({ resolvedConflicts: SUPERSEDE_CONFLICTS_MAX, recheckQueued: SUPERSEDE_CONFLICTS_MAX });
    expect(enqueueGuard).toHaveBeenCalledTimes(SUPERSEDE_CONFLICTS_MAX);
  });

  it('a failed enqueue does not undo the supersession', async () => {
    const old = await decision();
    const next = await decision();
    await conflict(old, 'KEY-1');
    const r = await supersede(
      db,
      { oldId: old.id, successorId: next.id, actorAccountId: OWNER },
      { enqueueGuard: vi.fn(async () => Promise.reject(new Error('queue down'))) },
    );
    expect(r).toMatchObject({ ok: true, resolvedConflicts: 1, recheckQueued: 0 });
  });

  it.each([
    ['old is not accepted', 'PROPOSED', 'ACCEPTED'],
    ['old is deprecated', 'DEPRECATED', 'ACCEPTED'],
    ['successor is rejected', 'ACCEPTED', 'REJECTED'],
    ['successor is deprecated', 'ACCEPTED', 'DEPRECATED'],
    ['successor is superseded', 'ACCEPTED', 'SUPERSEDED'],
  ] as const)('INVALID_TRANSITION when %s', async (_, a, b) => {
    const old = await decision(a);
    const next = await decision(b);
    const r = await supersede(
      db,
      { oldId: old.id, successorId: next.id, actorAccountId: OWNER },
      { enqueueGuard: enqueue() },
    );
    expect(!r.ok && r.error.code).toBe('INVALID_TRANSITION');
    expect((await reload(old)).status).toBe(a);
  });

  it('refuses self-supersession and unknown decisions', async () => {
    const d = await decision();
    const self = await supersede(
      db,
      { oldId: d.id, successorId: d.id, actorAccountId: OWNER },
      { enqueueGuard: enqueue() },
    );
    expect(!self.ok && self.error.code).toBe('INVALID_TRANSITION');
    const gone = await supersede(
      db,
      { oldId: d.id, successorId: crypto.randomUUID(), actorAccountId: OWNER },
      { enqueueGuard: enqueue() },
    );
    expect(!gone.ok && gone.error.code).toBe('NOT_FOUND');
  });

  it('rejects a cycle through the successor chain', async () => {
    const old = await decision();
    const next = await decision();
    // inconsistent data (successor already points back at the old decision) must never close the loop
    await repo.updateVersioned(
      next.id,
      next.version,
      { supersededBy: old.id },
      { type: 'EDITED', actorAccountId: null },
    );
    const r = await supersede(
      db,
      { oldId: old.id, successorId: next.id, actorAccountId: OWNER },
      { enqueueGuard: enqueue() },
    );
    expect(!r.ok && r.error.code).toBe('CYCLE');
    expect((await reload(old)).status).toBe('ACCEPTED');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('mayManage', () => {
  const d = { ownerAccountId: OWNER, originalAuthorAccountId: AUTHOR };
  it.each([
    ['owner', OWNER, false, true],
    ['original source author', AUTHOR, false, true],
    ['Jira administrator', ADMIN, true, true],
    ['anyone else', OTHER, false, false],
    ['no account', '', true, false],
  ])('%s → %s', async (_, account, admin, expected) => {
    expect(await mayManage(d, account, async () => admin)).toBe(expected);
  });

  it('asks the admin check only when needed, and a failing check means no', async () => {
    const isAdmin = vi.fn(async () => true);
    await mayManage(d, OWNER, isAdmin);
    expect(isAdmin).not.toHaveBeenCalled();
    expect(await mayManage(d, OTHER, () => Promise.reject(new Error('403')))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('Register lifecycle resolvers', () => {
  /** Visibility of every page except `hidden`; admin rights only for ADMIN. */
  function env(hidden: string[] = []): LifecycleEnv & { enqueueGuard: ReturnType<typeof vi.fn> } {
    const probe = vi.fn(async (t: Target) => t.kind === 'page' && !hidden.includes(t.pageId));
    return {
      visibility: createVisibility(probe),
      isAdmin: vi.fn(async () => false),
      enqueueGuard: vi.fn(async () => undefined),
    };
  }
  const adminEnv = () => ({ ...env(), isAdmin: async () => true });

  it.each([
    ['owner', OWNER, env, true],
    ['source author', AUTHOR, env, true],
    ['admin', ADMIN, adminEnv, true],
    ['anyone else', OTHER, env, false],
  ] as const)('changeDecisionStatus authorisation: %s', async (_, account, mk, allowed) => {
    const d = await decision('PROPOSED');
    const r = await changeDecisionStatus(db, { decisionRef: d.ref.toLowerCase(), to: 'ACCEPTED' }, account, mk());
    if (allowed) expect(r).toEqual({ ok: true, data: { ref: d.ref, status: 'ACCEPTED', version: d.version + 1 } });
    else expect(!r.ok && r.error.code).toBe('NOT_ALLOWED');
  });

  it('restating a decision in a later source gives its author no rights over it', async () => {
    const d = await decision('ACCEPTED');
    // a later comment repeating the decision is attached as a second source of the same decision
    await new SourcesRepo(db).upsert(d.id, source(String(++pages), OTHER));
    const r = await changeDecisionStatus(db, { decisionRef: d.ref, to: 'DEPRECATED' }, OTHER, env());
    expect(!r.ok && r.error.code).toBe('NOT_ALLOWED');
    expect((await reload(d)).status).toBe('ACCEPTED');
    // the original author keeps the right
    const ok = await changeDecisionStatus(db, { decisionRef: d.ref, to: 'DEPRECATED' }, AUTHOR, env());
    expect(ok.ok).toBe(true);
  });

  it('a decision the caller cannot view is NOT_FOUND, even for its owner', async () => {
    const d = await decision('PROPOSED');
    const r = await changeDecisionStatus(db, { decisionRef: d.ref, to: 'ACCEPTED' }, OWNER, env([String(pages)]));
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect((await reload(d)).status).toBe('PROPOSED');
  });

  it.each([
    [{ decisionRef: 'nope', to: 'ACCEPTED' }],
    [{ decisionRef: 'DEC-1', to: 'DONE' }],
    [{ decisionRef: 'DEC-1', to: 'ACCEPTED', note: 'x'.repeat(2001) }],
    [null],
  ])('rejects invalid input %#', async (input) => {
    const r = await changeDecisionStatus(db, input, OWNER, env());
    expect(!r.ok && r.error.code).toBe('INVALID_INPUT');
  });

  it('needs a user, and passes lifecycle errors through as data', async () => {
    const d = await decision('ACCEPTED');
    expect(await changeDecisionStatus(db, { decisionRef: d.ref, to: 'DEPRECATED' }, undefined, env())).toMatchObject({
      ok: false,
      error: { code: 'NO_USER' },
    });
    const r = await changeDecisionStatus(db, { decisionRef: d.ref, to: 'REJECTED' }, OWNER, env());
    expect(!r.ok && r.error.code).toBe('INVALID_TRANSITION');
  });

  it('supersedeDecision: rights on the old decision, visibility of the successor', async () => {
    const old = await decision('ACCEPTED', OTHER);
    const next = await decision('PROPOSED', OWNER);
    await conflict(old, 'KEY-9');
    // owning the successor gives no rights on the old decision (AUTHOR wrote both sources, so use a third id)
    const stranger = await supersedeDecision(db, { decisionRef: old.ref, successorRef: next.ref }, OWNER, env());
    expect(!stranger.ok && stranger.error.code).toBe('NOT_ALLOWED');
    const hidden = await supersedeDecision(
      db,
      { decisionRef: old.ref, successorRef: next.ref },
      OTHER,
      env([String(pages)]),
    );
    expect(!hidden.ok && hidden.error.code).toBe('NOT_FOUND');

    const e = env();
    const r = await supersedeDecision(db, { decisionRef: old.ref, successorRef: next.ref, note: 'new rule' }, OTHER, e);
    expect(r).toEqual({
      ok: true,
      data: { ref: old.ref, supersededBy: next.ref, resolvedConflicts: 1, recheckQueued: 1 },
    });
    expect(e.enqueueGuard).toHaveBeenCalledWith('KEY-9', 'recheck');
  });

  it('supersedeDecision validates input', async () => {
    const d = await decision();
    for (const input of [{ decisionRef: d.ref, successorRef: d.ref }, { decisionRef: d.ref }, {}]) {
      const r = await supersedeDecision(db, input, OWNER, env());
      expect(!r.ok && r.error.code).toBe('INVALID_INPUT');
    }
    expect(await supersedeDecision(db, {}, '', env())).toMatchObject({ error: { code: 'NO_USER' } });
  });

  it('decision detail reports canManage and allowed transitions for the caller', async () => {
    const d = await decision('ACCEPTED');
    const base = { visibility: env().visibility, userNames: async () => new Map<string, string>() };
    const owner = await decisionDetail(
      db,
      { ref: d.ref },
      { ...base, manager: { accountId: OWNER, isAdmin: async () => false } },
    );
    expect(owner.ok && [owner.data.canManage, owner.data.allowedTransitions]).toEqual([
      true,
      ['DEPRECATED', 'SUPERSEDED'],
    ]);
    const other = await decisionDetail(
      db,
      { ref: d.ref },
      { ...base, manager: { accountId: OTHER, isAdmin: async () => false } },
    );
    expect(other.ok && [other.data.canManage, other.data.allowedTransitions]).toEqual([false, []]);
    const anonymous = await decisionDetail(db, { ref: d.ref }, base);
    expect(anonymous.ok && anonymous.data.canManage).toBe(false);
  });

  it('a status note shows on the timeline', async () => {
    const d = await decision('PROPOSED');
    await changeDecisionStatus(db, { decisionRef: d.ref, to: 'ACCEPTED', note: 'agreed in review' }, OWNER, env());
    const r = await decisionDetail(
      db,
      { ref: d.ref },
      { visibility: env().visibility, userNames: async () => new Map() },
    );
    expect(r.ok && r.data.timeline.find((t) => t.type === 'STATUS_CHANGED')).toMatchObject({
      from: 'PROPOSED',
      to: 'ACCEPTED',
      note: 'agreed in review',
    });
  });
});
