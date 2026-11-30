import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdjudicationResult, Adjudicator, GuardPredicate, LlmVerdict, Scope } from '../../../src/contracts';
import { DecisionsRepo, type DecisionRow } from '../../../src/db/decisions';
import { EventsRepo } from '../../../src/db/events';
import { LinksRepo } from '../../../src/db/links';
import { PredicatesRepo } from '../../../src/db/predicates';
import { SourcesRepo } from '../../../src/db/sources';
import { checkContradictions, contradictionsFor, RADAR, runRadar } from '../../../src/guard/radar';
import { adjudicateInBackground } from '../../../src/intelligence/adjudicate';
import { indexDecision } from '../../../src/retrieval/indexer';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

// Stand-in for the Forge LLM adapter: every call is refused, as when the background share of the cap is spent.
const llm = vi.hoisted(() => ({ completeJson: vi.fn(async (..._args: unknown[]) => null) }));
vi.mock('../../../src/intelligence/llm', () => ({
  completeJson: llm.completeJson,
  resolveModel: async (tier: string) => `recorded-${tier}`,
}));

const BROKERS = 'Teams do not stand up additional message brokers such as RabbitMQ or Amazon SQS for new services.';
const NEW_BROKER = 'The notification service will introduce RabbitMQ as its message broker for fan-out.';
const CACHE = 'Tenant configuration is cached for five minutes.';

const brokerRule: GuardPredicate = {
  polarity: 'MUST_NOT',
  subject: 'message brokers',
  subjectTerms: ['rabbitmq', 'broker'],
  actionTerms: ['introduce', 'add', 'run'],
  conditionText: null,
  quote: 'do not stand up additional message brokers',
};

let db: FakeDb;
beforeEach(() => {
  db = createFakeDb();
  llm.completeJson.mockClear();
});

const GLOBAL: Scope = { projects: [], spaces: [], components: [], labels: [], global: true };

async function decision(
  statement: string,
  over: { predicates?: GuardPredicate[]; status?: DecisionRow['status']; scope?: Scope } = {},
): Promise<DecisionRow> {
  const d = await new DecisionsRepo(db).create(
    newDecision({
      statement,
      title: statement.slice(0, 60),
      status: over.status ?? 'ACCEPTED',
      scope: over.scope ?? GLOBAL,
    }),
    null,
  );
  await new SourcesRepo(db).upsert(d.id, {
    sourceType: 'CONFLUENCE_DECISION_ITEM',
    productRef: String(1000 + d.seq),
    localId: `item-${d.seq}`,
    url: `https://example.atlassian.net/wiki/pages/${1000 + d.seq}`,
    excerpt: statement,
    authorAccountId: null,
    capturedAt: '2026-11-01T00:00:00.000Z',
  });
  if (over.predicates) await new PredicatesRepo(db).replaceForDecision(d.id, over.predicates);
  await indexDecision(db, d.id, { force: true });
  return d;
}

const verdict = (v: Partial<LlmVerdict> = {}): LlmVerdict => ({
  verdict: 'CONFLICT',
  confidence: 0.9,
  decisionQuote: 'do not stand up additional message brokers',
  workItemQuote: 'introduce RabbitMQ as its message broker',
  explanation: 'The new decision adds a broker the older one rules out.',
  ...v,
});
const adjudicator = (r: Partial<AdjudicationResult> | null = {}) =>
  vi.fn<Adjudicator>(async () =>
    r === null ? null : { verdict: verdict(), verified: true, model: 'test-model', escalated: false, ...r },
  );

const contradictionEvents = async (id: string) =>
  (await new EventsRepo(db).listByDecision(id, { types: ['CONFLICT_RAISED'] })).map((e) => e.payload);

describe('runRadar', () => {
  it('records a verified contradiction as a decision link and an event, visible from both decisions', async () => {
    const old = await decision(BROKERS, { predicates: [brokerRule] });
    const fresh = await decision(NEW_BROKER);
    const adjudicate = adjudicator();

    const r = await runRadar({ db, adjudicate }, fresh.id);

    expect(r).toEqual({ compared: 1, adjudicated: 1, raised: [old.ref] });
    const [input, opts] = adjudicate.mock.calls[0]!;
    expect(input.workItem).toEqual({ key: null, text: NEW_BROKER });
    expect(input.decision.ref).toBe(old.ref);
    expect(opts.allowEscalation).toBe(false);

    expect(await new LinksRepo(db).listByDecision(fresh.id)).toContainEqual(
      expect.objectContaining({ targetType: 'DECISION', targetRef: old.id, relation: 'CONFLICTS' }),
    );
    expect(await contradictionEvents(fresh.id)).toEqual([
      expect.objectContaining({ againstDecisionId: old.id, againstRef: old.ref, decisionVersion: fresh.version }),
    ]);

    expect(await contradictionsFor(db, fresh.id)).toEqual([
      expect.objectContaining({
        decisionId: old.id,
        ref: old.ref,
        verdict: 'CONFLICT',
        verified: true,
        quotes: {
          thisDecision: 'introduce RabbitMQ as its message broker',
          otherDecision: 'do not stand up additional message brokers',
        },
        explanation: 'The new decision adds a broker the older one rules out.',
      }),
    ]);
    // the older decision sees it too, quotes the other way round
    expect(await contradictionsFor(db, old.id)).toEqual([
      expect.objectContaining({
        ref: fresh.ref,
        quotes: {
          thisDecision: 'do not stand up additional message brokers',
          otherDecision: 'introduce RabbitMQ as its message broker',
        },
      }),
    ]);
  });

  it('does not flag a compatible decision, and never asks the LLM about an unrelated one', async () => {
    await decision(BROKERS, { predicates: [brokerRule] });
    await decision(CACHE);
    const fresh = await decision(NEW_BROKER);
    const adjudicate = adjudicator({ verdict: verdict({ verdict: 'RELATED', confidence: 0.8 }) });

    const r = await runRadar({ db, adjudicate }, fresh.id);

    expect(r.raised).toEqual([]);
    expect(adjudicate).toHaveBeenCalledTimes(1); // the cache decision shares no subject: no call
    expect(await contradictionEvents(fresh.id)).toEqual([]);
    expect(await contradictionsFor(db, fresh.id)).toEqual([]);
  });

  it('an unverified LLM CONFLICT is not recorded', async () => {
    await decision(BROKERS, { predicates: [brokerRule] });
    const fresh = await decision(NEW_BROKER);
    const r = await runRadar({ db, adjudicate: adjudicator({ verified: false }) }, fresh.id);
    expect(r.raised).toEqual([]);
  });

  it('is idempotent per (decision version, other decision)', async () => {
    await decision(BROKERS, { predicates: [brokerRule] });
    const fresh = await decision(NEW_BROKER);
    const adjudicate = adjudicator();

    await runRadar({ db, adjudicate }, fresh.id);
    const again = await runRadar({ db, adjudicate }, fresh.id);

    expect(again).toEqual({ compared: 0, adjudicated: 0, raised: [] });
    expect(adjudicate).toHaveBeenCalledTimes(1);
    expect(await contradictionEvents(fresh.id)).toHaveLength(1);
    expect(await contradictionsFor(db, fresh.id)).toHaveLength(1);
  });

  it('falls back to predicate tension when there is no adjudicator', async () => {
    const old = await decision(BROKERS, { predicates: [brokerRule] });
    const fresh = await decision(NEW_BROKER);

    const r = await runRadar({ db, adjudicate: null }, fresh.id);

    expect(r).toEqual({ compared: 1, adjudicated: 0, raised: [old.ref] });
    expect(await contradictionsFor(db, fresh.id)).toEqual([
      expect.objectContaining({ ref: old.ref, verdict: 'CONFLICT', verified: false }),
    ]);
  });

  it('bills the background share and, when the cap refuses, makes no call and stays deterministic', async () => {
    const old = await decision(BROKERS, { predicates: [brokerRule] });
    const fresh = await decision(NEW_BROKER);

    const r = await runRadar({ db, adjudicate: adjudicateInBackground }, fresh.id);

    expect(llm.completeJson).toHaveBeenCalledTimes(1);
    expect(llm.completeJson.mock.calls[0]![6]).toEqual({ background: true });
    expect(r).toEqual({ compared: 1, adjudicated: 0, raised: [old.ref] });
    expect((await contradictionsFor(db, fresh.id))[0]?.verified).toBe(false);
  });

  it(`asks the LLM about at most ${RADAR.adjudications} decisions`, async () => {
    for (const s of ['RabbitMQ brokers are banned.', 'No new message brokers.', 'Do not add a RabbitMQ broker.'])
      await decision(s, { predicates: [brokerRule] });
    const fresh = await decision(NEW_BROKER);
    const adjudicate = adjudicator();

    const r = await runRadar({ db, adjudicate }, fresh.id);

    expect(r.compared).toBe(3);
    expect(adjudicate).toHaveBeenCalledTimes(RADAR.adjudications);
    expect(r.adjudicated).toBe(RADAR.adjudications); // the third is judged by predicate tension alone
  });

  it('skips closed decisions, out-of-scope decisions and itself', async () => {
    const old = await decision(BROKERS, {
      predicates: [brokerRule],
      scope: { projects: ['WEB'], spaces: [], components: [], labels: [], global: false },
    });
    await decision('Superseded: do not introduce a RabbitMQ broker.', {
      predicates: [brokerRule],
      status: 'SUPERSEDED',
    });
    const fresh = await decision(NEW_BROKER, {
      scope: { projects: ['PAY'], spaces: [], components: [], labels: [], global: false },
    });
    const adjudicate = adjudicator();
    expect(await runRadar({ db, adjudicate }, fresh.id)).toEqual({ compared: 0, adjudicated: 0, raised: [] });
    expect(adjudicate).not.toHaveBeenCalled();
    // a superseded decision is never checked itself
    const closed = await decision(NEW_BROKER + ' Again.', { status: 'SUPERSEDED' });
    expect((await runRadar({ db, adjudicate }, closed.id)).compared).toBe(0);
    expect(await runRadar({ db, adjudicate }, 'missing-id')).toEqual({ compared: 0, adjudicated: 0, raised: [] });
    expect(old.status).toBe('ACCEPTED');
  });

  it('hides a contradiction once the other decision is superseded', async () => {
    const old = await decision(BROKERS, { predicates: [brokerRule] });
    const fresh = await decision(NEW_BROKER);
    await runRadar({ db, adjudicate: null }, fresh.id);
    await new DecisionsRepo(db).updateVersioned(
      old.id,
      old.version,
      { status: 'SUPERSEDED' },
      { type: 'STATUS_CHANGED', actorAccountId: 'acc-owner' },
    );
    expect(await contradictionsFor(db, fresh.id)).toEqual([]);
  });

  it('checkContradictions never throws', async () => {
    const broken = { query: async () => Promise.reject(new Error('db down')), exec: async () => ({ affectedRows: 0 }) };
    await expect(checkContradictions(broken, 'any')).resolves.toBeUndefined();
  });
});
