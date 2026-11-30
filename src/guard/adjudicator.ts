import type { Adjudicator } from '../contracts';
import { adjudicate, adjudicateInBackground } from '../intelligence/adjudicate';

/** The LLM adjudicator, spend-capped inside; it returns null when the cap or deadline is hit (deterministic mode). */
export function getAdjudicator(): Adjudicator | null {
  return adjudicate;
}

/** Same, for automatic work nobody waits on: billed to the background share of the spend cap. */
export function getBackgroundAdjudicator(): Adjudicator | null {
  return adjudicateInBackground;
}
