import type { Adjudicator } from '../contracts';
import { adjudicate } from '../intelligence/adjudicate';

/** The LLM adjudicator, spend-capped inside; it returns null when the cap or deadline is hit (deterministic mode). */
export function getAdjudicator(): Adjudicator | null {
  return adjudicate;
}
