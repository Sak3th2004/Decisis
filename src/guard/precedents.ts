// Precedents: past exceptions granted against the same decision, most similar to the new work item first.
import { z } from 'zod';
import type { PrecedentEntry } from '../contracts';
import type { Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
import { EventsRepo } from '../db/events';
import { tokenize } from '../retrieval/tokenizer';

export const MAX_PRECEDENTS = 3;

const ExceptionPayload = z.object({ issueKey: z.string(), note: z.string().nullable() });

/** Set cosine of the two texts' stemmed terms, 0..1. */
export function similarity(a: string, b: string): number {
  const x = new Set(tokenize(a));
  const y = new Set(tokenize(b));
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return Math.round((shared / Math.sqrt(x.size * y.size)) * 1000) / 1000;
}

/** How many of the most similar notes are permission-checked; bounds the product calls per decision. */
const CHECKED = 10;

/**
 * Up to three EXCEPTION_GRANTED notes of the decision (by uuid), ranked by similarity, then newest. A note is
 * written on another work item, so it is returned only when `canViewIssue` confirms the caller may view that item.
 */
export async function findPrecedents(
  db: Db,
  decisionId: string,
  workItemText: string,
  /** the work item being checked: its own past exceptions are not precedent for itself */
  excludeIssueKey: string | null,
  canViewIssue: (issueKey: string) => Promise<boolean>,
): Promise<PrecedentEntry[]> {
  const events = await new EventsRepo(db).listByDecision(decisionId, { types: ['EXCEPTION_GRANTED'], limit: 500 });
  if (events.length === 0) return [];
  const decision = await new DecisionsRepo(db).getById(decisionId);
  if (!decision) return [];
  const ranked = events
    .flatMap((e) => {
      const p = ExceptionPayload.safeParse(e.payload);
      if (!p.success || !p.data.note || p.data.issueKey === excludeIssueKey) return [];
      return [
        {
          decisionId: decision.ref,
          issueKey: p.data.issueKey,
          note: p.data.note,
          by: e.actorAccountId,
          at: e.createdAt,
          similarity: similarity(p.data.note, workItemText),
        },
      ];
    })
    .sort((a, b) => b.similarity - a.similarity || b.at.localeCompare(a.at))
    .slice(0, CHECKED);
  const visible = await Promise.all(ranked.map((p) => canViewIssue(p.issueKey).catch(() => false)));
  return ranked.filter((_, i) => visible[i] === true).slice(0, MAX_PRECEDENTS);
}
