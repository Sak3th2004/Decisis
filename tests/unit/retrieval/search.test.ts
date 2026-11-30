import { beforeEach, describe, expect, it } from 'vitest';
import type { Scope } from '../../../src/contracts';
import { DecisionsRepo } from '../../../src/db/decisions';
import { PredicatesRepo } from '../../../src/db/predicates';
import { buildPostings, indexDecision, readCorpusStats } from '../../../src/retrieval/indexer';
import { searchDecisions } from '../../../src/retrieval/search';
import { newDecision } from '../../fakes/decisions';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';
import { GOLDEN_DECISIONS, GOLDEN_QUERIES } from '../../fixtures/retrieval-golden';

let db: FakeDb;
let decisions: DecisionsRepo;
beforeEach(() => {
  db = createFakeDb();
  decisions = new DecisionsRepo(db);
});

const scope = (over: Partial<Scope> = {}): Scope => ({
  projects: [],
  spaces: [],
  components: [],
  labels: [],
  global: false,
  ...over,
});
const predicate = {
  polarity: 'MUST_NOT' as const,
  subject: 'legacy SOAP gateway',
  subjectTerms: ['soap', 'wsdl'],
  actionTerms: ['add', 'endpoint'],
  conditionText: null,
  quote: 'no new SOAP endpoints',
};
const postingsOf = (id: string) =>
  db.sqlite.prepare('SELECT term, field, tf FROM term_postings WHERE decision_id = ? ORDER BY term, field').all(id);

describe('indexDecision', () => {
  it('builds per-field postings and lengths', () => {
    const { postings, lens } = buildPostings({
      title: 'SOAP gateway',
      statement: 'No new SOAP endpoints, SOAP is retired',
      rationale: null,
      predicates: [predicate],
      searchTerms: ['wsdl', 'xml web service'],
    });
    expect(lens).toEqual({ title: 2, statement: 5, predicate: 7, rationale: 0, keywords: 4 });
    expect(postings).toContainEqual({ term: 'wsdl', field: 'keywords', tf: 1 });
    expect(postings).toContainEqual({ term: 'soap', field: 'statement', tf: 2 });
    expect(postings).toContainEqual({ term: 'wsdl', field: 'predicate', tf: 1 });
  });

  it('replaces postings on re-index, skips an already indexed version, and keeps corpus stats exact', async () => {
    const d = await decisions.create(newDecision({ title: 'SOAP gateway', statement: 'No new SOAP endpoints' }), null);
    await new PredicatesRepo(db).replaceForDecision(d.id, [predicate]);
    expect(await indexDecision(db, d.id)).toMatchObject({ status: 'indexed', version: 1 });
    expect(postingsOf(d.id)).toContainEqual({ term: 'soap', field: 'title', tf: 1 });
    expect(await indexDecision(db, d.id)).toEqual({ status: 'skipped', version: 1 });

    await decisions.updateVersioned(
      d.id,
      1,
      { title: 'Kafka topics', statement: 'Events go to Kafka' },
      { type: 'EDITED', actorAccountId: null },
    );
    expect(await indexDecision(db, d.id)).toMatchObject({ status: 'indexed', version: 2 });
    const terms = postingsOf(d.id).map((r) => (r as { term: string }).term);
    expect(terms).toContain('kafka');
    expect(terms.filter((t) => t === 'soap')).toHaveLength(1); // only the predicate one remains

    await new PredicatesRepo(db).replaceForDecision(d.id, []);
    expect(await indexDecision(db, d.id, { force: true })).toMatchObject({ status: 'indexed' });
    expect(postingsOf(d.id).map((r) => (r as { term: string }).term)).not.toContain('soap');

    const other = await decisions.create(newDecision({ title: 'One two three four', statement: 'x y' }), null);
    await indexDecision(db, other.id);
    const corpus = await readCorpusStats(db);
    expect(corpus.n).toBe(2);
    expect(corpus.avgLen.title).toBe((2 + 4) / 2);
    expect(await indexDecision(db, 'missing')).toEqual({ status: 'missing' });
  });

  it('rebuilds when the decision changes while it is being indexed', async () => {
    const d = await decisions.create(newDecision({ title: 'SOAP', statement: 'Old text' }), null);
    let bumped = false;
    const racing = {
      ...db,
      query: db.query,
      exec: async (sql: string, params?: readonly (string | number | null)[]) => {
        if (!bumped && sql.startsWith('REPLACE INTO doc_stats')) {
          bumped = true;
          await decisions.updateVersioned(
            d.id,
            1,
            { statement: 'New text about Kafka' },
            { type: 'EDITED', actorAccountId: null },
          );
        }
        return db.exec(sql, params);
      },
    };
    expect(await indexDecision(racing, d.id)).toMatchObject({ status: 'indexed', version: 2 });
    expect(postingsOf(d.id).map((r) => (r as { term: string }).term)).toContain('kafka');
  });
});

describe('searchDecisions', () => {
  async function add(title: string, statement: string, over: Parameters<typeof newDecision>[0] = {}) {
    const d = await decisions.create(newDecision({ title, statement, ...over }), null);
    await indexDecision(db, d.id);
    return d;
  }

  it('finds a decision through its enrichment search terms when the work item shares none of its words', async () => {
    const d = await add('Single sign-on', 'Every internal tool authenticates through the company identity provider', {
      searchTerms: ['okta', 'saml', 'login page', 'password form'],
    });
    await add('Release cadence', 'Releases ship every second Tuesday');
    const hits = await searchDecisions(db, { text: 'Build a username and password form for the admin console login' });
    expect(hits[0]?.decision.id).toBe(d.id);
    expect(hits[0]?.decision.searchTerms).toEqual(['okta', 'saml', 'login page', 'password form']);
  });

  it("ranks a match on a decision's own words above a match on another decision's search terms only", async () => {
    const own = await add('Kafka for events', 'Domain events are published to Kafka');
    const expanded = await add('Queues', 'Background jobs use the managed job queue', { searchTerms: ['kafka'] });
    const hits = await searchDecisions(db, { text: 'publish order events to kafka' });
    expect(hits.map((h) => h.decision.id)).toEqual([own.id, expanded.id]);
  });

  it('returns nothing for an empty corpus or a query of stopwords', async () => {
    expect(await searchDecisions(db, { text: 'soap gateway' })).toEqual([]);
    await add('SOAP gateway', 'No new SOAP endpoints');
    expect(await searchDecisions(db, { text: 'the and of' })).toEqual([]);
  });

  it('filters by status (ACCEPTED by default) and scope, and explains matches', async () => {
    const pay = await add('SOAP gateway', 'No new SOAP endpoints', { scope: scope({ projects: ['PAY'] }) });
    const ops = await add('SOAP gateway for ops', 'No new SOAP endpoints in ops', {
      scope: scope({ projects: ['OPS'] }),
    });
    const proposed = await add('SOAP proposal', 'Maybe drop SOAP', {
      status: 'PROPOSED',
      scope: scope({ global: true }),
    });

    const ids = async (q: Parameters<typeof searchDecisions>[1]) =>
      (await searchDecisions(db, q)).map((h) => h.decision.id);
    expect(await ids({ text: 'soap endpoint', scope: { project: 'PAY' } })).toEqual([pay.id]);
    expect((await ids({ text: 'soap endpoint' })).sort()).toEqual([pay.id, ops.id].sort());
    expect(await ids({ text: 'soap', statuses: ['PROPOSED'] })).toEqual([proposed.id]);
    expect(await ids({ text: 'soap', statuses: ['ACCEPTED', 'PROPOSED'], scope: { project: 'OPS' } })).toHaveLength(2);
    expect(await ids({ text: 'soap', limit: 1 })).toHaveLength(1);

    const [hit] = await searchDecisions(db, { text: 'Adding SOAP endpoints', scope: { project: 'PAY' } });
    expect(hit?.matchedTerms.sort()).toEqual(['endpoint', 'soap']);
    expect(hit?.score).toBeGreaterThan(0);
  });

  it('orders equal scores stably by decision id', async () => {
    const a = await add('Kafka', 'Kafka');
    const b = await add('Kafka', 'Kafka');
    const run = async () => (await searchDecisions(db, { text: 'kafka' })).map((h) => h.decision.id);
    expect(await run()).toEqual([a.id, b.id].sort());
    expect(await run()).toEqual(await run());
  });

  it('golden set: the relevant decision is in the top 3 for at least 90 % of queries', async () => {
    const idByKey = new Map<string, string>();
    for (const g of GOLDEN_DECISIONS) {
      const d = await decisions.create(
        newDecision({ title: g.title, statement: g.statement, rationale: g.rationale }),
        null,
      );
      await new PredicatesRepo(db).replaceForDecision(
        d.id,
        g.predicates.map((p) => ({ ...p, polarity: 'MUST_NOT', conditionText: null, quote: g.statement.slice(0, 20) })),
      );
      await indexDecision(db, d.id);
      idByKey.set(g.key, d.id);
    }
    const misses: string[] = [];
    for (const [text, key] of GOLDEN_QUERIES) {
      const top = (await searchDecisions(db, { text, limit: 3 })).map((h) => h.decision.id);
      if (!top.includes(idByKey.get(key)!)) misses.push(`${key}: ${text}`);
    }
    const hitRate = 1 - misses.length / GOLDEN_QUERIES.length;
    expect(hitRate, misses.join('\n')).toBeGreaterThanOrEqual(0.9);
  });

  it('answers a query over 1,000 decisions in under 400 ms', { timeout: 120_000 }, async () => {
    const words =
      'api gateway cache queue retry billing ledger tenant config region deploy cluster service token auth oauth ' +
      'search index kafka redis postgres mysql mobile frontend monorepo flag release audit log metric alert ' +
      'payment invoice customer partner endpoint schema migration backup restore latency timeout quota budget';
    const vocab = words.split(' ');
    let seed = 7;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pick = (n: number) => Array.from({ length: n }, () => vocab[Math.floor(rnd() * vocab.length)]).join(' ');
    for (let i = 0; i < 1000; i++) {
      const d = await decisions.create(newDecision({ title: pick(5), statement: pick(25), rationale: pick(15) }), null);
      await indexDecision(db, d.id);
    }
    expect((await readCorpusStats(db)).n).toBe(1000);
    const started = performance.now();
    const hits = await searchDecisions(db, {
      text: 'retry the payment webhook with redis cache and kafka queue',
      limit: 8,
    });
    const ms = performance.now() - started;
    expect(hits).toHaveLength(8);
    expect(ms).toBeLessThan(400);
  });
});
