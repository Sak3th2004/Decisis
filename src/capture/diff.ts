// Pure source diff for one product ref (page / issue description / comment): what is new, edited, unchanged or gone.
// Nothing is ever deleted: `removed` becomes a SOURCE_REMOVED event in storage. No Forge imports.
import type { DecisionCandidate, SourceType } from '../contracts';
import { hashStatement } from './candidates';

/** What storage already holds for this product ref. */
export interface StoredSource {
  sourceType: SourceType;
  localId: string | null;
  contentHash: string;
  decisionId: string;
}

export interface Matched {
  candidate: DecisionCandidate;
  previous: StoredSource;
  contentHash: string;
}

export interface SourceDiff {
  created: { candidate: DecisionCandidate; contentHash: string }[];
  edited: Matched[];
  unchanged: Matched[];
  removed: StoredSource[];
}

// Identity is (sourceType, localId): a DACI outcome or DECISION: comment has a null localId and is unique per ref.
const key = (sourceType: SourceType, localId: string | null) => `${sourceType}\u0000${localId ?? ''}`;

export function diffSources(stored: StoredSource[], candidates: DecisionCandidate[]): SourceDiff {
  const previous = new Map(stored.map((s) => [key(s.sourceType, s.localId), s]));
  const out: SourceDiff = { created: [], edited: [], unchanged: [], removed: [] };
  for (const candidate of candidates) {
    const k = key(candidate.source.sourceType, candidate.source.localId);
    const contentHash = hashStatement(candidate.statement);
    const prev = previous.get(k);
    if (!prev) out.created.push({ candidate, contentHash });
    else
      (prev.contentHash === contentHash ? out.unchanged : out.edited).push({ candidate, previous: prev, contentHash });
    previous.delete(k);
  }
  out.removed = [...previous.values()];
  return out;
}
