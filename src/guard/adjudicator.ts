import type { Adjudicator } from '../contracts';

/** The adjudicator the guard consumer uses; null = deterministic mode until the LLM adjudicator is connected. */
export function getAdjudicator(): Adjudicator | null {
  return null;
}
