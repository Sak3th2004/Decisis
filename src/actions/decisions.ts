// Read-only decision actions: search-decisions, get-decision, decision-timeline. Pure: storage, visibility
// and Teamwork Graph arrive through ActionContext, so tests run without Forge.
import type { Adjudicator } from '../contracts';
import {
  DecisionStatus,
  DecisionRef,
  type DecisionRecord,
  type DecisionSummary,
  type ExceptionEntry,
  type SearchDecisionsInput,
  type SearchDecisionsOutput,
  type DecisionTimelineOutput,
} from '../contracts';
import type { Db } from '../db/db';
import { DecisionsRepo, type DecisionRow } from '../db/decisions';
import { EventsRepo, type EventRow } from '../db/events';
import { SourcesRepo, type SourceRow } from '../db/sources';
import { searchDecisions } from '../retrieval/search';
import type { createTwg } from '../twg/client';
import { actionError, MAX_ITEMS, type ActionError } from './limits';
import type { Visibility } from './visibility';

export interface ActionContext {
  db: Db;
  /** per-invocation source visibility for the calling user */
  visibility: Visibility;
  /** Teamwork Graph as the calling user */
  twg: () => ReturnType<typeof createTwg>;
  /** site id from the action payload context, when present */
  cloudId: string | null;
  /** LLM adjudicator for guard dry runs; null = deterministic mode */
  adjudicate: Adjudicator | null;
  /** The work item as the calling user sees it; null when missing or not visible to them. */
  readIssue: (issueKey: string) => Promise<IssueText | null>;
}

export interface IssueText {
  text: string;
  project: string | null;
  labels: string[];
}

const SEARCH_POOL = 50; // over-fetch so hidden decisions do not empty the page

type Summarisable = Pick<DecisionRow, 'title' | 'statement' | 'status' | 'ownerAccountId' | 'decidedAt'> & {
  ref: string;
};
const summary = (d: Summarisable, url: string, score?: number): DecisionSummary => ({
  id: d.ref,
  title: d.title,
  statement: d.statement,
  status: d.status,
  owner: d.ownerAccountId ? { accountId: d.ownerAccountId } : null,
  decidedAt: d.decidedAt,
  url,
  ...(score === undefined ? {} : { score: Math.round(score * 1000) / 1000 }),
});

const short = (s: string) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);

export async function searchAction(input: SearchDecisionsInput, ctx: ActionContext): Promise<SearchDecisionsOutput> {
  const statuses = input.status === 'ALL' ? DecisionStatus.options : [input.status];
  const hits = await searchDecisions(ctx.db, {
    text: input.query,
    statuses,
    scope: input.project ? { project: input.project } : {},
    limit: Math.min(SEARCH_POOL, input.limit * 2),
  });
  const byDecision = new Map<string, SourceRow[]>();
  for (const s of await new SourcesRepo(ctx.db).listByDecisions(hits.map((h) => h.decision.id))) {
    byDecision.set(s.decisionId, [...(byDecision.get(s.decisionId) ?? []), s]);
  }
  const visible = await Promise.all(
    hits.map((h) => ctx.visibility.visibleSources(byDecision.get(h.decision.id) ?? [])),
  );

  const decisions: DecisionSummary[] = [];
  // Hidden matches are not counted: a count per query would tell the caller which words restricted decisions use.
  hits.forEach((h, i) => {
    const first = visible[i]?.[0];
    if (first && decisions.length < input.limit) decisions.push(summary(h.decision, first.url, h.score));
  });

  const notes = [...ctx.visibility.notes()];
  if (decisions.length === 0) {
    const which = input.status === 'ALL' ? '' : `${input.status.toLowerCase()} `;
    notes.push(
      `No ${which}decisions you can view matched "${short(input.query)}". Try other keywords${input.status === 'ALL' ? '' : ' or status ALL'}; if the decision was never written down, consider recording it.`,
    );
  }
  return { decisions, notes };
}

type Loaded = { record: DecisionRecord; sources: DecisionRecord['sources'] };

/** The decision and the sources the caller can see; NOT_FOUND (same message) when missing or fully hidden. */
export async function loadVisible(ctx: ActionContext, ref: string): Promise<Loaded | ActionError> {
  const repo = new DecisionsRepo(ctx.db);
  const row = await repo.getByRef(ref);
  const record = row ? await repo.getRecord(row.id) : null;
  const sources = record ? await ctx.visibility.visibleSources(record.sources) : [];
  if (!record || sources.length === 0) {
    return actionError(
      'NOT_FOUND',
      `${ref} was not found, or you do not have access to any of its sources. Use search-decisions to find decision ids.`,
    );
  }
  return { record, sources };
}

export const isError = (v: unknown): v is ActionError => !!v && typeof v === 'object' && 'error' in v;
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

export async function getDecisionAction(input: { decisionId: string }, ctx: ActionContext) {
  const loaded = await loadVisible(ctx, input.decisionId);
  if (isError(loaded)) return loaded;
  const { record, sources } = loaded;
  const notes: string[] = [];
  const hiddenSources = record.sources.length - sources.length;
  if (hiddenSources)
    notes.push(`${hiddenSources} source(s) of this decision are not shown because you cannot view them.`);

  const granted = await new EventsRepo(ctx.db).listByDecision(record.id, { types: ['EXCEPTION_GRANTED'], limit: 500 });
  const recent = granted.slice(-MAX_ITEMS);
  if (granted.length > recent.length)
    notes.push(`Showing the latest ${recent.length} of ${granted.length} exceptions.`);
  const entries = await Promise.all(recent.map((e) => exceptionEntry(e, ctx.visibility)));
  const exceptions = entries.filter((e): e is ExceptionEntry => e !== null);
  if (exceptions.length < entries.length)
    notes.push(
      `${entries.length - exceptions.length} exception(s) are not shown because you cannot view their work items.`,
    );
  notes.push(...ctx.visibility.notes());

  return {
    decision: {
      ...summary(record, sources[0]!.url),
      rationale: record.rationale,
      alternatives: record.alternatives.slice(0, MAX_ITEMS),
      scope: record.scope,
      predicates: record.predicates
        .slice(0, MAX_ITEMS)
        .map(({ polarity, subject, conditionText, quote }) => ({ polarity, subject, conditionText, quote })),
      sources: sources
        .slice(0, MAX_ITEMS)
        .map(({ sourceType, url, excerpt, capturedAt }) => ({ sourceType, url, excerpt, capturedAt })),
      health: record.healthScore,
      version: record.version,
    },
    exceptions,
    ...(record.supersededBy ? { supersededBy: record.supersededBy } : {}),
    notes,
  };
}

async function exceptionEntry(e: EventRow, visibility: Visibility): Promise<ExceptionEntry | null> {
  const issueKey = str(e.payload.issueKey);
  if (issueKey && !(await visibility.canSeeIssue(issueKey))) return null;
  return {
    issueKey: issueKey ?? '',
    note: str(e.payload.note) ?? str(e.payload.justification) ?? '',
    by: e.actorAccountId ?? '',
    at: e.createdAt,
  };
}

export async function timelineAction(
  input: { decisionId: string },
  ctx: ActionContext,
): Promise<DecisionTimelineOutput | ActionError> {
  const loaded = await loadVisible(ctx, input.decisionId);
  if (isError(loaded)) return loaded;
  const all = await new EventsRepo(ctx.db).listByDecision(loaded.record.id, { limit: 500 });
  const recent = all.slice(-MAX_ITEMS);
  const events = await Promise.all(
    recent.map(async (e) => ({
      type: e.type,
      at: e.createdAt,
      actor: e.actorAccountId,
      summary: await describe(e, ctx.visibility),
    })),
  );
  const notes = all.length > recent.length ? [`Showing the latest ${recent.length} of ${all.length} events.`] : [];
  return { events, notes: [...notes, ...ctx.visibility.notes()] };
}

/** One neutral line per event; work item keys and page ids appear only when the caller can view them. */
async function describe(e: EventRow, visibility: Visibility): Promise<string> {
  const p = e.payload;
  const onIssue = async () => {
    const key = str(p.issueKey);
    return key && (await visibility.canSeeIssue(key)) ? ` on ${key}` : '';
  };
  switch (e.type) {
    case 'CAPTURED':
      return `Decision captured${str(p.status) ? ` as ${p.status}` : ''}`;
    case 'ENRICHED':
      return 'Rationale, scope and guard rules extracted from the source';
    case 'EDITED':
      return `Decision edited${typeof p.version === 'number' ? ` (version ${p.version})` : ''}`;
    case 'STATUS_CHANGED':
      return str(p.from) && str(p.to) ? `Status changed from ${p.from} to ${p.to}` : 'Status changed';
    case 'CONFLICT_RAISED':
      return `Possible conflict raised${await onIssue()}`;
    case 'EXCEPTION_GRANTED':
      return `Exception granted${await onIssue()}`;
    case 'DISMISSED':
      return `Possible conflict dismissed${await onIssue()}`;
    case 'SUPERSEDED': {
      const by = [p.supersededBy, p.by].find((v) => DecisionRef.safeParse(v).success);
      return `Superseded${by ? ` by ${by}` : ''}`;
    }
    case 'LINKED': {
      const ref = str(p.targetRef);
      if (ref && p.targetType === 'JIRA_ISSUE' && (await visibility.canSeeIssue(ref)))
        return `Linked to work item ${ref}`;
      if (ref && p.targetType === 'CONFLUENCE_PAGE' && (await visibility.canSeePage(ref)))
        return `Linked to Confluence page ${ref}`;
      return 'Linked to another item';
    }
    case 'SOURCE_REMOVED':
      return 'A source of this decision was removed or changed';
  }
}
