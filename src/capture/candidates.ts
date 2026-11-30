// Pure builders: ADF from a Confluence page, Jira description or Jira comment → contract DecisionCandidates.
// No Forge imports; the capture consumer supplies the fetched document and source metadata.
import { createHash } from 'node:crypto';
import { ENRICHMENT_VERSION } from '../intelligence/prompts/enrich';
import type { DecisionCandidate, SourceType } from '../contracts';
import { CONTEXT_MAX, extractDaci, extractDecisionItems, oneLine, toPlainText, type AdfNode } from './adf/decisions';

export const ITEM_CONFIDENCE = 1; // explicit DECIDED marker or DECISION: prefix
export const DACI_CONFIDENCE = 0.8;
const STATEMENT_MAX = 2000;

export interface SourceMeta {
  productRef: string;
  url: string;
  authorAccountId: string | null;
  capturedAt: string;
  spaceKey: string | null;
  projectKey: string | null;
}

/** sha256 of the statement lowercased, punctuation stripped and whitespace collapsed: the dedupe/edit key. */
export function hashStatement(text: string): string {
  const norm = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(norm).digest('hex');
}

/** Hash of what enrichment reads besides the statement (heading path + surrounding text): drives re-enrichment. */
// Includes the enrichment version, so a better enrichment output re-enriches stored decisions once (throttled).
export const hashContext = (c: Pick<DecisionCandidate, 'headingPath' | 'context'>): string =>
  hashStatement(`v${ENRICHMENT_VERSION}\n${c.headingPath.join(' / ')}\n${c.context}`);

function candidate(
  sourceType: SourceType,
  localId: string | null,
  statement: string,
  excerpt: string,
  headingPath: string[],
  context: string,
  confidence: number,
  meta: SourceMeta,
): DecisionCandidate {
  return {
    statement: statement.slice(0, STATEMENT_MAX),
    source: {
      sourceType,
      productRef: meta.productRef,
      localId,
      url: meta.url,
      excerpt: excerpt.slice(0, STATEMENT_MAX),
      authorAccountId: meta.authorAccountId,
      capturedAt: meta.capturedAt,
    },
    headingPath,
    context,
    confidence,
    spaceKey: meta.spaceKey,
    projectKey: meta.projectKey,
  };
}

const items = (doc: AdfNode, sourceType: SourceType, meta: SourceMeta) =>
  extractDecisionItems(doc).map((d) =>
    candidate(sourceType, d.localId, d.text, d.text, d.headingPath, d.context, ITEM_CONFIDENCE, meta),
  );

export function pageCandidates(doc: AdfNode, meta: SourceMeta): DecisionCandidate[] {
  const out = items(doc, 'CONFLUENCE_DECISION_ITEM', meta);
  const daci = extractDaci(doc);
  // one DACI outcome per page, so it needs no localId to keep its identity across edits
  if (daci)
    out.push(
      candidate('CONFLUENCE_DACI', null, daci.text, daci.text, daci.headingPath, daci.context, DACI_CONFIDENCE, meta),
    );
  return out;
}

export function descriptionCandidates(doc: AdfNode, meta: SourceMeta): DecisionCandidate[] {
  return items(doc, 'JIRA_DESCRIPTION', meta);
}

const DECISION_PREFIX = /^\s*decision\s*:/i;

/**
 * `DECISION: <statement>` convention: the comment's text must start with the prefix. The statement is the first
 * non-empty line after it; the whole comment is the context. Casual uses of the word "decision" do not match.
 */
export function parseDecisionComment(text: string): { statement: string; context: string } | null {
  if (!DECISION_PREFIX.test(text)) return null;
  const statement = text.replace(DECISION_PREFIX, '').split('\n').map(oneLine).find(Boolean);
  return statement ? { statement, context: text.trim().slice(0, CONTEXT_MAX) } : null;
}

export function commentCandidates(doc: AdfNode, meta: SourceMeta): DecisionCandidate[] {
  const out = items(doc, 'JIRA_COMMENT', meta);
  const text = toPlainText(doc);
  const parsed = parseDecisionComment(text);
  if (parsed) {
    const excerpt = text.trim().split('\n').map(oneLine).filter(Boolean).join(' ');
    out.push(candidate('JIRA_COMMENT', null, parsed.statement, excerpt, [], parsed.context, ITEM_CONFIDENCE, meta));
  }
  return out;
}
