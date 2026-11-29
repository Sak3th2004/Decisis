import { createHash } from 'node:crypto';
import type { NewDecision } from '../../src/db/decisions';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** A valid NewDecision for tests; statement defaults to something unique. */
export function newDecision(over: Partial<NewDecision> = {}): NewDecision {
  const statement = over.statement ?? `Statement ${Math.random()}`;
  return {
    title: 'A decision',
    statement,
    rationale: null,
    alternatives: [],
    status: 'ACCEPTED',
    scope: { projects: [], spaces: [], components: [], labels: [], global: true },
    ownerAccountId: null,
    decidedAt: null,
    confidence: 1,
    contentHash: sha256(statement),
    ...over,
  };
}
