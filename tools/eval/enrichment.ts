// Recorded enrichments: what the real enrichment (src/intelligence enrichDecision, finalized) returned for each eval
// decision on the dev site, replayed into the offline corpus so retrieval sees the same predicates and search terms
// production decisions get. Keyed like adjudication recordings (decisionKey of statement + rationale).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { EnrichedDecision } from '../../src/contracts/llm';

/** Key of a decision in a recording: sha256(statement + "\n" + rationale), first 16 hex chars. */
export const decisionKey = (d: { statement: string; rationale?: string | null }) =>
  createHash('sha256')
    .update(`${d.statement}\n${d.rationale ?? ''}`)
    .digest('hex')
    .slice(0, 16);

export const RecordedEnrichment = z.strictObject({
  decisionKey: z.string().regex(/^[0-9a-f]{16}$/),
  enrichment: EnrichedDecision.nullable(),
  costMicroUsd: z.number().int().nonnegative().optional(),
});
export type EnrichmentRecording = Map<string, z.infer<typeof EnrichedDecision>>;

export function parseEnrichment(jsonl: string, where = 'enrichment'): EnrichmentRecording {
  const out: EnrichmentRecording = new Map();
  jsonl.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    const r = RecordedEnrichment.safeParse(JSON.parse(line));
    if (!r.success) throw new Error(`${where}:${i + 1}: ${z.prettifyError(r.error)}`);
    if (r.data.enrichment) out.set(r.data.decisionKey, r.data.enrichment);
  });
  return out;
}
export const loadEnrichment = (file: string) => parseEnrichment(readFileSync(file, 'utf8'), file);
