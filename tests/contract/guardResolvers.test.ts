import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnrichedDecision, PrecedentEntry, ResolutionCommand } from '../../src/contracts';
import { ConflictsRepo, type NewEvaluation } from '../../src/db/conflicts';
import { DbError } from '../../src/db/db';
import { DecisionsRepo, type DecisionRow } from '../../src/db/decisions';
import { EventsRepo } from '../../src/db/events';
import { LinksRepo } from '../../src/db/links';
import { PredicatesRepo } from '../../src/db/predicates';
import { SourcesRepo } from '../../src/db/sources';
import { S } from '../../src/frontend/strings';
import { workItemHash } from '../../src/guard/pipeline';
import {
  CHECKING_WINDOW_MS,
  getIssueGuard,
  recheckIssue,
  resolveConflict,
  type GuardDeps,
  type IssueView,
  type JiraAccess,
} from '../../src/ui-api/guard';
import type { Enrich } from '../../src/capture/persist';
import { recordDecision } from '../../src/ui-api/record';
import { newDecision, sha256 } from '../fakes/decisions';
import { createFakeDb, type FakeDb } from '../fakes/sqliteDb';

// the capture path reaches the contradiction radar; keep the Forge LLM runtime out of unit tests
vi.mock('../../src/guard/adjudicator', () => ({ getAdjudicator: () => null, getBackgroundAdjudicator: () => null }));

const KEY = 'PAY-7';
const NOW = new Date(Date.UTC(2026, 10, 1, 12, 0));
const ACTOR = 'acc-actor';
const REGISTER = '/jira/apps/app/env';

let db: FakeDb;
let decisions: DecisionsRepo;
let conflicts: ConflictsRepo;
beforeEach(() => {
  db = createFakeDb();
  decisions = new DecisionsRepo(db);
  conflicts = new ConflictsRepo(db);
});

const view = (over: Partial<IssueView> = {}): IssueView => ({
  text: 'Add invoice export endpoint to the SOAP gateway',
  updated: new Date(NOW.getTime() - 10 * CHECKING_WINDOW_MS).toISOString(),
  url: `https://site.example/browse/${KEY}`,
  ...over,
});
const jiraWith = (issue: IssueView | null = view(), edit = true): JiraAccess => ({
  readIssue: vi.fn(async () => issue),
  canEditIssue: vi.fn(async () => edit),
});

const ACTION_STATE = {
  ACK: 'ACKNOWLEDGED',
  SUPERSEDE: 'SUPERSEDING',
  DISMISS: 'DISMISSED',
  RESOLVE: 'RESOLVED',
} as const;
const ACTION_EVENT = {
  ACK: 'EXCEPTION_GRANTED',
  SUPERSEDE: 'SUPERSEDED',
  DISMISS: 'DISMISSED',
  RESOLVE: 'EDITED',
} as const;
/** Stand-in for the guard lifecycle: OPEN → target state, anything else is a stale transition. */
const lifecycle = (db: FakeDb, cmd: ResolutionCommand) =>
  new ConflictsRepo(db).transition(
    cmd.conflictId,
    'OPEN',
    { state: ACTION_STATE[cmd.action], resolvedBy: cmd.actorAccountId, resolutionNote: cmd.note || null },
    ACTION_EVENT[cmd.action],
  );
const guardWith = (over: Partial<GuardDeps> = {}): GuardDeps => ({
  applyResolution: vi.fn(lifecycle as GuardDeps['applyResolution']),
  findPrecedents: vi.fn(async () => [] as PrecedentEntry[]),
  enqueueGuard: vi.fn(async () => undefined),
  ...over,
});
const env = (aiLimited = false, canSee = true) => ({
  registerPath: REGISTER,
  aiLimited: async () => aiLimited,
  canSeeDecision: async () => canSee,
  canViewIssue: async (issueKey: string) => issueKey !== 'PAY-SECRET',
  now: () => NOW,
});

const evaluation = (d: DecisionRow, over: Partial<NewEvaluation> = {}): NewEvaluation => ({
  decisionId: d.id,
  decisionVersion: d.version,
  issueKey: KEY,
  issueTextHash: workItemHash(view().text),
  verdict: 'CONFLICT',
  confidence: 0.9,
  verified: true,
  decisionQuote: 'no new endpoints on the SOAP gateway',
  workItemQuote: 'Add invoice export endpoint to the SOAP gateway',
  explanation: 'Adds an endpoint to the gateway the decision closes.',
  ...over,
});
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute));

describe('getIssueGuard', () => {
  it('says the guard is not ready while it is not wired', async () => {
    const r = await getIssueGuard(db, { issueKey: KEY }, null, jiraWith(), env());
    expect(r).toEqual({ ok: false, error: { code: 'GUARD_NOT_READY', message: S.guardNotReady } });
  });

  it('rejects an invalid issue key', async () => {
    for (const bad of [{}, { issueKey: 'nope' }, undefined]) {
      const r = await getIssueGuard(db, bad, guardWith(), jiraWith(), env());
      expect(!r.ok && r.error.code).toBe('INVALID_INPUT');
    }
  });

  it('returns nothing when the caller cannot view the work item', async () => {
    const d = await decisions.create(newDecision(), null);
    await conflicts.upsertEvaluation(evaluation(d));
    const guard = guardWith();
    const r = await getIssueGuard(db, { issueKey: KEY }, guard, jiraWith(null), env());
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(guard.findPrecedents).not.toHaveBeenCalled();
  });

  it('is clear when nothing was found, and checking right after a change', async () => {
    const clear = await getIssueGuard(db, { issueKey: KEY }, guardWith(), jiraWith(), env(true));
    expect(clear).toEqual({
      ok: true,
      data: { conflicts: [], resolved: [], related: [], checking: false, aiLimited: true },
    });
    const fresh = view({ updated: new Date(NOW.getTime() - 5_000).toISOString() });
    const checking = await getIssueGuard(db, { issueKey: KEY }, guardWith(), jiraWith(fresh), env());
    expect(checking.ok && checking.data.checking).toBe(true);
    const odd = await getIssueGuard(db, { issueKey: KEY }, guardWith(), jiraWith(view({ updated: '' })), env());
    expect(odd.ok && odd.data.checking).toBe(false);
  });

  it('groups the latest evaluation per decision into conflicts, handled and related, with precedents', async () => {
    const binding = await decisions.create(newDecision({ title: 'SOAP freeze', ownerAccountId: 'acc-owner' }), null);
    const other = await decisions.create(newDecision({ title: 'REST first' }), null);
    const handled = await decisions.create(newDecision({ title: 'Handled' }), null);
    const aligned = await decisions.create(newDecision({ title: 'Aligned' }), null);
    // an older evaluation of the same decision is hidden by the newer one
    await conflicts.upsertEvaluation(evaluation(binding, { issueTextHash: sha256('old'), verdict: 'RELATED' }), at(1));
    await conflicts.upsertEvaluation(evaluation(binding, { verified: false }), at(2));
    await conflicts.upsertEvaluation(evaluation(other, { verdict: 'RELATED' }), at(3));
    await conflicts.upsertEvaluation(evaluation(aligned, { verdict: 'ALIGNED' }), at(4));
    const { conflict: h } = await conflicts.upsertEvaluation(evaluation(handled), at(5));
    await lifecycle(db, {
      conflictId: h.id,
      action: 'ACK',
      note: 'Approved by the architecture board',
      actorAccountId: 'x',
    });

    const precedent: PrecedentEntry = {
      decisionId: binding.ref,
      issueKey: 'PAY-2',
      note: 'One-off for the regulator',
      by: 'acc-2',
      at: '2026-10-01T00:00:00.000Z',
      similarity: 0.8,
    };
    const guard = guardWith({ findPrecedents: vi.fn(async () => [precedent]) });
    const r = await getIssueGuard(db, { issueKey: KEY }, guard, jiraWith(), env());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.conflicts).toEqual([
      expect.objectContaining({
        verified: false,
        state: 'OPEN',
        decisionQuote: 'no new endpoints on the SOAP gateway',
        workItemQuote: 'Add invoice export endpoint to the SOAP gateway',
        precedents: [precedent],
        decision: expect.objectContaining({
          ref: binding.ref,
          title: 'SOAP freeze',
          ownerAccountId: 'acc-owner',
          link: `${REGISTER}/decision/${binding.ref}`,
        }),
      }),
    ]);
    expect(r.data.related.map((i) => i.decision.ref)).toEqual([other.ref]);
    expect(r.data.resolved).toEqual([
      expect.objectContaining({ state: 'ACKNOWLEDGED', resolutionNote: 'Approved by the architecture board' }),
    ]);
    expect(r.data.checking).toBe(false);
    // precedents are looked up for open conflicts only, with the work item text, excluding the item itself
    expect(guard.findPrecedents).toHaveBeenCalledTimes(1);
    const call = vi.mocked(guard.findPrecedents).mock.calls[0]!;
    expect(call.slice(0, 4)).toEqual([db, binding.id, view().text, KEY]);
    // the caller's own work item visibility filters the precedent notes
    expect(await call[4]('PAY-SECRET')).toBe(false);
  });

  it('shows only the evaluation of the current text and decision version as live; older ones are history', async () => {
    const edited = await decisions.create(newDecision({ title: 'Edited since' }), null);
    const rewritten = await decisions.create(newDecision({ title: 'Work item rewritten' }), null);
    const closed = await decisions.create(newDecision({ title: 'Closed by the guard' }), null);
    const old = sha256('older text');
    // an evaluation of an older decision version is not live, even on the current text
    await conflicts.upsertEvaluation(evaluation(edited), at(1));
    await db.exec('UPDATE decisions SET version = version + 1 WHERE id = ?', [edited.id]);
    // an evaluation of an older text, still OPEN until the guard runs again: neither live nor history
    await conflicts.upsertEvaluation(evaluation(rewritten, { issueTextHash: old }), at(2));
    // an older text whose conflict the guard closed: history, with its note
    const { conflict: c } = await conflicts.upsertEvaluation(evaluation(closed, { issueTextHash: old }), at(3));
    await conflicts.transition(
      c.id,
      'OPEN',
      { state: 'RESOLVED', resolvedBy: null, resolutionNote: 'Work item changed; no longer conflicts.' },
      'STATUS_CHANGED',
    );
    const guard = guardWith();
    const r = await getIssueGuard(db, { issueKey: KEY }, guard, jiraWith(), env());
    expect(r).toMatchObject({
      ok: true,
      data: {
        conflicts: [],
        related: [],
        resolved: [expect.objectContaining({ id: c.id, state: 'RESOLVED', resolvedBy: null })],
      },
    });
    expect(guard.findPrecedents).not.toHaveBeenCalled();
    // nothing evaluated the current text yet: right after the change the panel says it is checking
    const fresh = view({ updated: new Date(NOW.getTime() - 5_000).toISOString() });
    const checking = await getIssueGuard(db, { issueKey: KEY }, guard, jiraWith(fresh), env());
    expect(checking.ok && checking.data.checking).toBe(true);
  });

  it('never shows a conflict whose decision sources the caller cannot view', async () => {
    const secret = await decisions.create(newDecision({ title: 'Restricted' }), null);
    await conflicts.upsertEvaluation(evaluation(secret), at(1));
    const r = await getIssueGuard(db, { issueKey: KEY }, guardWith(), jiraWith(), env(false, false));
    expect(r).toMatchObject({ ok: true, data: { conflicts: [], resolved: [], related: [] } });
  });

  it('degrades when the precedent lookup fails and reports other failures without details', async () => {
    const d = await decisions.create(newDecision(), null);
    await conflicts.upsertEvaluation(evaluation(d));
    const failing = guardWith({ findPrecedents: vi.fn(async () => Promise.reject(new Error('boom'))) });
    const r = await getIssueGuard(db, { issueKey: KEY }, failing, jiraWith(), env());
    expect(r.ok && r.data.conflicts[0]?.precedents).toEqual([]);

    const broken: JiraAccess = { ...jiraWith(), readIssue: async () => Promise.reject(new Error('net')) };
    const e = await getIssueGuard(db, { issueKey: KEY }, guardWith(), broken, env());
    expect(e).toEqual({ ok: false, error: { code: 'GUARD_FAILED', message: S.guardError } });
  });
});

describe('resolveConflict', () => {
  const open = async () => {
    const d = await decisions.create(newDecision(), null);
    return { d, c: (await conflicts.upsertEvaluation(evaluation(d))).conflict };
  };
  const ack = (conflictId: string, note = 'Approved by the architecture board') => ({
    conflictId,
    action: 'ACK',
    note,
  });

  it('needs the guard, a user and valid input', async () => {
    const { c } = await open();
    expect(await resolveConflict(db, ack(c.id), ACTOR, null, jiraWith())).toMatchObject({
      error: { code: 'GUARD_NOT_READY' },
    });
    expect(await resolveConflict(db, ack(c.id), undefined, guardWith(), jiraWith())).toMatchObject({
      error: { code: 'NO_USER' },
    });
    for (const bad of [ack(c.id, 'too short'), ack('not-a-uuid'), { conflictId: c.id, action: 'APPROVE' }, null]) {
      const r = await resolveConflict(db, bad, ACTOR, guardWith(), jiraWith());
      expect(!r.ok && r.error.code).toBe('INVALID_INPUT');
    }
    const short = await resolveConflict(db, ack(c.id, ' short   '), ACTOR, guardWith(), jiraWith());
    expect(!short.ok && short.error.message).toMatch(/10 characters/);
  });

  it('acknowledges as the context user and records the exception', async () => {
    const { d, c } = await open();
    const guard = guardWith();
    const r = await resolveConflict(db, { ...ack(c.id), actorAccountId: 'acc-spoofed' }, ACTOR, guard, jiraWith());
    expect(r).toEqual({ ok: true, data: { id: c.id, state: 'ACKNOWLEDGED' } });
    expect(guard.applyResolution).toHaveBeenCalledWith(db, {
      conflictId: c.id,
      action: 'ACK',
      note: 'Approved by the architecture board',
      actorAccountId: ACTOR,
    });
    const events = await new EventsRepo(db).listByDecision(d.id, { types: ['EXCEPTION_GRANTED'] });
    expect(events).toEqual([expect.objectContaining({ actorAccountId: ACTOR })]);
  });

  it('allows dismissing without a reason', async () => {
    const { c } = await open();
    const r = await resolveConflict(db, { conflictId: c.id, action: 'DISMISS' }, ACTOR, guardWith(), jiraWith());
    expect(r).toEqual({ ok: true, data: { id: c.id, state: 'DISMISSED' } });
  });

  it('refuses callers who cannot edit the work item, before changing anything', async () => {
    const { c } = await open();
    const jira = jiraWith(view(), false);
    const guard = guardWith();
    const r = await resolveConflict(db, ack(c.id), ACTOR, guard, jira);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(jira.canEditIssue).toHaveBeenCalledWith(KEY);
    expect(guard.applyResolution).not.toHaveBeenCalled();
    expect((await conflicts.getById(c.id))?.state).toBe('OPEN');
  });

  it('reports unknown conflicts and illegal transitions', async () => {
    const missing = await resolveConflict(
      db,
      ack('0190a0a0-0000-7000-8000-000000000000'),
      ACTOR,
      guardWith(),
      jiraWith(),
    );
    expect(!missing.ok && missing.error.code).toBe('NOT_FOUND');

    const { c } = await open();
    await resolveConflict(db, ack(c.id), ACTOR, guardWith(), jiraWith());
    const again = await resolveConflict(db, ack(c.id), ACTOR, guardWith(), jiraWith()); // lifecycle throws STATE_CONFLICT
    expect(again).toEqual({ ok: false, error: { code: 'ILLEGAL_TRANSITION', message: S.illegalTransition } });

    const { c: c2 } = await open();
    const typed = guardWith({ applyResolution: vi.fn(async () => Promise.reject({ code: 'ILLEGAL_TRANSITION' })) });
    expect(await resolveConflict(db, ack(c2.id), ACTOR, typed, jiraWith())).toMatchObject({
      error: { code: 'ILLEGAL_TRANSITION' },
    });
    const noop = guardWith({ applyResolution: vi.fn(async () => ({ ok: false })) });
    expect(await resolveConflict(db, ack(c2.id), ACTOR, noop, jiraWith())).toMatchObject({
      error: { code: 'ILLEGAL_TRANSITION' },
    });
    const gone = guardWith({ applyResolution: vi.fn(async () => Promise.reject(new DbError('NOT_FOUND', 'x'))) });
    expect(await resolveConflict(db, ack(c2.id), ACTOR, gone, jiraWith())).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    const boom = guardWith({ applyResolution: vi.fn(async () => Promise.reject(new Error('db down'))) });
    expect(await resolveConflict(db, ack(c2.id), ACTOR, boom, jiraWith())).toEqual({
      ok: false,
      error: { code: 'RESOLVE_FAILED', message: S.resolveError },
    });
  });
});

describe('recheckIssue', () => {
  it('queues a recheck for a visible work item', async () => {
    const guard = guardWith();
    expect(await recheckIssue({ issueKey: KEY }, guard, jiraWith())).toEqual({ ok: true, data: { queued: true } });
    expect(guard.enqueueGuard).toHaveBeenCalledWith(KEY, 'recheck');
  });

  it('handles not ready, bad input, forbidden and queue failures', async () => {
    expect(await recheckIssue({ issueKey: KEY }, null, jiraWith())).toMatchObject({
      error: { code: 'GUARD_NOT_READY' },
    });
    expect(await recheckIssue({ issueKey: 'x' }, guardWith(), jiraWith())).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    });
    const guard = guardWith();
    expect(await recheckIssue({ issueKey: KEY }, guard, jiraWith(null))).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(guard.enqueueGuard).not.toHaveBeenCalled();
    const failing = guardWith({ enqueueGuard: vi.fn(async () => Promise.reject(new Error('queue'))) });
    expect(await recheckIssue({ issueKey: KEY }, failing, jiraWith())).toMatchObject({
      error: { code: 'RECHECK_FAILED' },
    });
  });
});

describe('recordDecision', () => {
  const statement = 'We will not add new endpoints to the legacy SOAP gateway.';
  const unenriched = vi.fn(async () => null);
  const record = (raw: unknown, enrich: Enrich = unenriched, jira = jiraWith(), actor: unknown = ACTOR) =>
    recordDecision(db, raw, actor, jira, enrich, REGISTER, () => NOW);

  it('validates the user, the input and access to the work item', async () => {
    expect(await record({ statement }, unenriched, jiraWith(), '')).toMatchObject({ error: { code: 'NO_USER' } });
    for (const bad of [{ statement: 'short' }, { statement, issueKey: 'bad key' }, {}]) {
      expect(await record(bad)).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    }
    expect(await record({ statement, issueKey: KEY }, unenriched, jiraWith(null))).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(await decisions.list()).toMatchObject({ items: [] });
  });

  it('creates a PROPOSED decision owned by the caller, sourced from and linked to the work item', async () => {
    const r = await record({ statement: `  ${statement} `, rationale: 'SOAP is end of life', issueKey: KEY });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const d = (await decisions.getByRef(r.data.ref))!;
    expect(r.data).toEqual({ ref: d.ref, link: `${REGISTER}/decision/${d.ref}`, created: true, enriched: false });
    expect(d).toMatchObject({
      statement,
      rationale: 'SOAP is end of life',
      status: 'PROPOSED',
      ownerAccountId: ACTOR,
      scope: expect.objectContaining({ projects: ['PAY'] }),
    });
    expect(await new SourcesRepo(db).listByDecision(d.id)).toEqual([
      expect.objectContaining({ sourceType: 'MANUAL', productRef: KEY, url: view().url, authorAccountId: ACTOR }),
    ]);
    expect(await new LinksRepo(db).listByTarget('JIRA_ISSUE', KEY)).toEqual([
      expect.objectContaining({ decisionId: d.id, relation: 'SOURCE' }),
    ]);
    const captured = await new EventsRepo(db).listByDecision(d.id, { types: ['CAPTURED'] });
    expect(captured).toEqual([expect.objectContaining({ actorAccountId: ACTOR })]);
    const [indexed] = await db.query<{ v: unknown }>(
      'SELECT indexed_version AS v FROM doc_stats WHERE decision_id = ?',
      [d.id],
    );
    expect(Number(indexed?.v)).toBe(d.version);
    expect(unenriched).toHaveBeenCalledWith(
      expect.objectContaining({
        statement,
        projectKey: 'PAY',
        context: expect.stringContaining('SOAP is end of life'),
      }),
    );
  });

  it('applies enrichment, keeps the user rationale and the work item project, and re-indexes', async () => {
    const e: EnrichedDecision = {
      title: 'No new SOAP endpoints',
      rationale: 'enriched rationale',
      rationaleQuote: null,
      alternatives: [],
      scope: { projects: [], spaces: [], components: ['gateway'], labels: [], global: false },
      ownerHint: 'acc-hint',
      searchTerms: ['soap api', 'wsdl'],
      predicates: [
        {
          polarity: 'MUST_NOT',
          subject: 'legacy SOAP gateway',
          subjectTerms: ['soap', 'gateway'],
          actionTerms: ['add', 'endpoint'],
          conditionText: null,
          quote: 'not add new endpoints to the legacy SOAP gateway',
        },
      ],
    };
    const r = await record(
      { statement, issueKey: KEY, ownerAccountId: 'acc-owner' }, // a named owner is ignored
      vi.fn(async () => e),
    );
    expect(r.ok && r.data.enriched).toBe(true);
    if (!r.ok) return;
    const d = (await decisions.getByRef(r.data.ref))!;
    expect(d).toMatchObject({
      title: 'No new SOAP endpoints',
      rationale: 'enriched rationale',
      ownerAccountId: ACTOR,
      scope: expect.objectContaining({ projects: ['PAY'], components: ['gateway'] }),
      version: 2,
    });
    expect(await new PredicatesRepo(db).listByDecision(d.id)).toHaveLength(1);
    const [indexed] = await db.query<{ v: unknown }>(
      'SELECT indexed_version AS v FROM doc_stats WHERE decision_id = ?',
      [d.id],
    );
    expect(Number(indexed?.v)).toBe(2);
  });

  it('stores the decision when enrichment fails, and returns the existing one for a repeat', async () => {
    const first = await record(
      { statement, issueKey: KEY },
      vi.fn(async () => Promise.reject(new Error('llm'))),
    );
    expect(first.ok && first.data).toMatchObject({ created: true, enriched: false });
    const again = await record({ statement: statement.toUpperCase(), issueKey: KEY });
    if (!first.ok) return;
    expect(again.ok && again.data).toEqual({ ...first.data, created: false });
  });

  it('records several decisions from one work item, and never one without a work item', async () => {
    await record({ statement, issueKey: KEY });
    const second = await record({ statement: 'All new APIs go through the REST gateway.', issueKey: KEY });
    expect(second.ok && second.data.created).toBe(true);
    expect(await new SourcesRepo(db).listByProductRef(KEY, ['MANUAL'])).toHaveLength(2);

    // a source-less decision would be visible to nobody yet claim its statement when the team later writes it
    const enrich = vi.fn(async () => null);
    const loose = await record({ statement: 'Every service publishes an OpenAPI document.' }, enrich);
    expect(loose).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(enrich).not.toHaveBeenCalled();
    expect(await db.query('SELECT id FROM decisions')).toHaveLength(2);
  });

  it('reports storage failures without details', async () => {
    const broken = { ...db, query: async () => Promise.reject(new Error('sql down')) } as unknown as FakeDb;
    const r = await recordDecision(broken, { statement, issueKey: KEY }, ACTOR, jiraWith(), unenriched, REGISTER);
    expect(r).toEqual({ ok: false, error: { code: 'RECORD_FAILED', message: S.recordError } });
  });
});
