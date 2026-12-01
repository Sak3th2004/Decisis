// Deterministic synthetic corpus for perf tests: varied vocabulary from a small word bank, no real data.
import type { Db } from '../../src/db/db';
import { DecisionsRepo, type DecisionRow } from '../../src/db/decisions';
import { SourcesRepo } from '../../src/db/sources';
import { indexDecision } from '../../src/retrieval/indexer';
import { newDecision } from './decisions';

export const TECH = [
  'postgres',
  'kafka',
  'rabbitmq',
  'redis',
  'graphql',
  'terraform',
  'kubernetes',
  'webpack',
  'jenkins',
  'oauth',
  'protobuf',
  'grafana',
  'lambda',
  'cassandra',
  'nginx',
  'elastic',
];
export const AREA = [
  'billing',
  'notifications',
  'checkout',
  'identity',
  'search',
  'reporting',
  'onboarding',
  'inventory',
  'messaging',
  'analytics',
  'payments',
  'catalog',
];
const MODAL = ['must', 'must not', 'should', 'should avoid', 'will not', 'may only'];
const VERB = ['store', 'queue', 'cache', 'deploy', 'expose', 'migrate', 'encrypt', 'monitor', 'schedule', 'audit'];
const WHY = [
  'to reduce operational load',
  'because of audit requirements',
  'after the March outage',
  'for latency reasons',
  'to keep costs predictable',
];

/** mulberry32: small seeded PRNG so runs are repeatable. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function syntheticStatement(i: number, r: () => number): string {
  const p = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  return `Teams working on ${p(AREA)} ${p(MODAL)} ${p(VERB)} data in ${p(TECH)} ${p(WHY)} (case ${i}).`;
}

export async function seedCorpus(db: Db, n: number, seed = 7): Promise<DecisionRow[]> {
  const r = rng(seed);
  const decisions = new DecisionsRepo(db);
  const sources = new SourcesRepo(db);
  const out: DecisionRow[] = [];
  for (let i = 0; i < n; i++) {
    const statement = syntheticStatement(i, r);
    const d = await decisions.create(
      newDecision({ statement, title: statement.slice(0, 60), ownerAccountId: 'acc-owner' }),
      null,
    );
    await sources.upsert(d.id, {
      sourceType: 'CONFLUENCE_DECISION_ITEM',
      productRef: String(2000 + i),
      localId: `item-${i}`,
      url: `https://example.atlassian.net/wiki/pages/${2000 + i}`,
      excerpt: statement,
      authorAccountId: null,
      capturedAt: '2026-11-01T00:00:00.000Z',
    });
    out.push(d);
  }
  return out;
}

export async function indexAll(db: Db, rows: DecisionRow[]): Promise<void> {
  for (const d of rows) await indexDecision(db, d.id);
}

export const pct = (xs: number[], q: number) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]!;
