// Decision detail for the Register (/decision/<ref>). Everything sourced is permission-filtered for the caller:
// the decision itself (at least one visible source), its sources, conflicts and timeline entries on work items,
// and any related decision. Health breakdown and contradictions come from optional providers.
import { z } from 'zod';
import { DecisionRef, err, ok, type ResolverResult } from '../contracts';
import type { Visibility } from '../actions/visibility';
import { ConflictsRepo } from '../db/conflicts';
import type { Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
import { EventsRepo, type EventRow } from '../db/events';
import { SourcesRepo } from '../db/sources';
import { allowedTransitions, managers, mayManage } from '../domain/decisionLifecycle';
import type { HealthBreakdown } from '../domain/health';
import type { ContradictionView } from '../guard/radar';
import { log } from '../platform/log';
import { firstIssue, message, namesFor, type UserNames } from './decisions';
import type { Contradiction, DecisionDetail, DetailConflict, TimelineEntry } from './types';

export const DecisionDetailInput = z.object({
  ref: z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v), DecisionRef),
});

export interface DetailEnv {
  visibility: Visibility;
  userNames: UserNames;
  /** live health breakdown (src/domain/health healthOf); the section is left out when absent or failing */
  health?: (db: Db, decisionId: string) => Promise<HealthBreakdown | null>;
  /** open contradictions (src/guard/radar contradictionsFor); each other decision is permission-checked here */
  contradictions?: (db: Db, decisionId: string) => Promise<ContradictionView[]>;
  /** the caller, for canManage / allowedTransitions; without it the page is read-only */
  manager?: { accountId: unknown; isAdmin: () => Promise<boolean> };
}

/** Newest events shown on the timeline. */
export const TIMELINE_MAX = 100;
const EVENT_SCAN = 500;
const MAX_CONTRADICTIONS = 10;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

export async function decisionDetail(db: Db, raw: unknown, env: DetailEnv): Promise<ResolverResult<DecisionDetail>> {
  const parsed = DecisionDetailInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { ref } = parsed.data;
  const { visibility } = env;
  // same answer for "missing" and "hidden", so the response never confirms a restricted decision exists
  const notFound = () => err('NOT_FOUND', `${ref} was not found, or you cannot view any of its sources.`);
  try {
    const repo = new DecisionsRepo(db);
    const row = await repo.getByRef(ref);
    const record = row ? await repo.getRecord(row.id) : null;
    if (!record) return notFound();
    const sources = await visibility.visibleSources(record.sources);
    if (sources.length === 0) return notFound();

    const [events, conflictRows, successor] = await Promise.all([
      new EventsRepo(db).listByDecision(record.id, { limit: EVENT_SCAN }),
      new ConflictsRepo(db).listByDecision(record.id),
      record.supersededBy ? repo.getByRef(record.supersededBy) : Promise.resolve(null),
    ]);

    const conflictsSeen = await Promise.all(
      conflictRows
        .filter((c) => c.verdict === 'CONFLICT')
        .map(async (c) => ({ c, ok: await visibility.canSeeIssue(c.issueKey) })),
    );
    const conflicts = conflictsSeen.filter((x) => x.ok).map((x) => x.c);
    const recent = events.slice(-TIMELINE_MAX);
    const timeline = await Promise.all(recent.map((e) => timelineEntry(e, visibility)));

    const person = await namesFor(env.userNames, [
      record.ownerAccountId,
      ...recent.map((e) => e.actorAccountId),
      ...conflicts.map((c) => c.resolvedBy),
    ]);
    const successorVisible = successor ? await canSeeDecision(db, visibility, successor.id) : false;
    const { manager } = env;
    const canManage =
      typeof manager?.accountId === 'string' &&
      (await mayManage(await managers(db, record), manager.accountId, manager.isAdmin));

    const unavailable: DecisionDetail['unavailable'] = [];
    const [health, contradictions] = await Promise.all([
      optional('health', unavailable, async () => (env.health ? env.health(db, record.id) : null)),
      optional('contradictions', unavailable, async () =>
        env.contradictions ? resolveContradictions(db, visibility, await env.contradictions(db, record.id)) : null,
      ),
    ]);

    const detail: DecisionDetail = {
      id: record.id,
      ref: record.ref,
      title: record.title,
      statement: record.statement,
      rationale: str(record.rationale),
      alternatives: record.alternatives,
      status: record.status,
      scope: record.scope,
      owner: record.ownerAccountId ? person(record.ownerAccountId) : null,
      decidedAt: record.decidedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version: record.version,
      confidence: record.confidence,
      healthScore: record.healthScore,
      supersededBy: record.supersededBy
        ? { ref: record.supersededBy, title: successorVisible ? (successor?.title ?? null) : null }
        : null,
      predicates: record.predicates.map(({ polarity, subject, conditionText, quote }) => ({
        polarity,
        subject,
        conditionText,
        quote,
      })),
      sources: sources.map((s) => ({ type: s.sourceType, url: s.url, excerpt: s.excerpt, capturedAt: s.capturedAt })),
      hiddenSources: record.sources.length - sources.length,
      timeline: timeline.map((t) => ({ ...t, actor: t.actor ? person(t.actor.accountId) : null })),
      timelineTotal: events.length,
      conflicts: conflicts.map((c): DetailConflict => ({
        id: c.id,
        issueKey: c.issueKey,
        issueLink: `/browse/${c.issueKey}`,
        state: c.state,
        verified: c.verified,
        confidence: c.confidence,
        decisionQuote: c.decisionQuote,
        workItemQuote: c.workItemQuote,
        explanation: c.explanation,
        resolvedBy: c.resolvedBy ? person(c.resolvedBy) : null,
        resolutionNote: c.resolutionNote,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      })),
      hiddenConflicts: conflictsSeen.length - conflicts.length,
      notes: visibility.notes(),
      ...(health ? { health } : {}),
      ...(contradictions ? { contradictions } : {}),
      unavailable,
      canManage,
      allowedTransitions: canManage ? allowedTransitions(record.status) : [],
    };
    return ok(detail);
  } catch (e) {
    log.error('ui.detail.failed', { ref, message: message(e) });
    return err('DETAIL_FAILED', 'Could not load this decision.');
  }
}

/** An optional block never breaks the page: a failing provider is reported in `unavailable` instead. */
async function optional<T>(
  name: DecisionDetail['unavailable'][number],
  unavailable: DecisionDetail['unavailable'],
  load: () => Promise<T | null>,
): Promise<T | null> {
  try {
    return await load();
  } catch (e) {
    log.warn('ui.detail.optional.failed', { block: name, message: message(e) });
    unavailable.push(name);
    return null;
  }
}

async function canSeeDecision(db: Db, visibility: Visibility, decisionId: string): Promise<boolean> {
  return (await visibility.visibleSources(await new SourcesRepo(db).listByDecision(decisionId))).length > 0;
}

/** The radar's items, unchanged, for the other decisions the caller can view, with their current status. */
async function resolveContradictions(
  db: Db,
  visibility: Visibility,
  input: ContradictionView[],
): Promise<Contradiction[]> {
  const first = input.slice(0, MAX_CONTRADICTIONS);
  const others = new Map((await new DecisionsRepo(db).getByIds(first.map((c) => c.decisionId))).map((d) => [d.id, d]));
  const out = await Promise.all(
    first.map(async (c): Promise<Contradiction | null> => {
      const d = others.get(c.decisionId);
      return d && (await canSeeDecision(db, visibility, d.id)) ? { ...c, status: d.status } : null;
    }),
  );
  return out.filter((c): c is Contradiction => c !== null);
}

/** Work item keys, notes and page ids appear only when the caller can view that work item or page. */
async function timelineEntry(e: EventRow, visibility: Visibility): Promise<TimelineEntry> {
  const p = e.payload;
  const key = str(p.issueKey);
  const issueVisible = key ? await visibility.canSeeIssue(key) : false;
  const target = str(p.targetRef);
  const linkedIssue = p.targetType === 'JIRA_ISSUE' && target && (await visibility.canSeeIssue(target)) ? target : null;
  const linkedPage =
    p.targetType === 'CONFLUENCE_PAGE' && target && (await visibility.canSeePage(target)) ? target : null;
  return {
    id: e.id,
    type: e.type,
    at: e.createdAt,
    actor: e.actorAccountId ? { accountId: e.actorAccountId, name: null } : null,
    issueKey: issueVisible ? key : linkedIssue,
    note: key ? (issueVisible ? str(p.note) : null) : str(p.note),
    from: str(p.from) ?? null,
    to: str(p.to) ?? (e.type === 'CAPTURED' ? str(p.status) : null),
    version: typeof p.version === 'number' && e.type === 'EDITED' ? p.version : null,
    pageId: linkedPage,
  };
}
