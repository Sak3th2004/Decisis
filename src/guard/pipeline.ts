// Guard pipeline (architecture §5.2): retrieval → predicate tension → fused prefilter → adjudication (or the
// deterministic fallback) → verdict fusion → persist. Pure core: storage and the adjudicator are injected.
import { applicability } from './applies';
import { createHash } from 'node:crypto';
import type { AdjudicationResult, Adjudicator, DecisionRecord, FindingWithPrecedents, Verdict } from '../contracts';
import { ConflictsRepo, type ConflictRow } from '../db/conflicts';
import { DbError, type Db } from '../db/db';
import { DecisionsRepo, type DecisionRow } from '../db/decisions';
import { EventsRepo } from '../db/events';
import { LinksRepo } from '../db/links';
import { PredicatesRepo } from '../db/predicates';
import { normalizeText } from '../intelligence/quote';
import { searchDecisions } from '../retrieval/search';
import { findPrecedents } from './precedents';
import { checkDecision, type PredicateEvaluation } from './predicates';
import { THRESHOLDS, type Thresholds } from './thresholds';

export interface GuardDeps {
  db: Db;
  /** null = deterministic mode (no LLM, budget spent, or not wired) */
  adjudicate: Adjudicator | null;
  /**
   * Can the caller view this work item? Precedent notes come from other work items, so without this check
   * (the app-context consumer) no precedents are attached at all.
   */
  canViewIssue?: (issueKey: string) => Promise<boolean>;
  /**
   * Can the caller view this decision (uuid)? Set for caller-scoped runs (Rovo, MCP, My work): decisions the caller
   * cannot view are skipped before they take a candidate slot, so they are never judged, counted or reported.
   */
  canSeeDecision?: (decisionId: string) => Promise<boolean>;
  now?: () => Date;
  thresholds?: Thresholds;
}

export interface GuardInput {
  /** null for free-text proposals (dry run only) */
  issueKey: string | null;
  text: string;
  project?: string | null;
  labels?: readonly string[];
}

export interface GuardOptions {
  mode: 'persist' | 'dryRun';
  /** default: 3 persist, 2 dry run */
  maxAdjudications?: number;
  /** total adjudication time for this run in ms; default from thresholds */
  budgetMs?: number;
}

/** A CONFLICT newly linked to this work item in this run (persist mode): the one-time comment hook. */
export interface RaisedConflict {
  conflictId: string;
  decisionId: string;
  ref: string;
  title: string;
  decisionQuote: string;
  ownerAccountId: string | null;
  url: string;
}

export interface GuardResult {
  textHash: string;
  findings: FindingWithPrecedents[];
  raised: RaisedConflict[];
  stats: { retrieved: number; candidates: number; adjudicated: number; reused: number; deterministic: number };
}

interface Fused {
  verdict: Verdict;
  confidence: number;
  verified: boolean;
  decisionQuote: string;
  workItemQuote: string;
  explanation: string;
}

export const textHash = (text: string) => createHash('sha256').update(normalizeText(text)).digest('hex');

/** The hash an evaluation is stored under: the guard reads (and hashes) at most textMaxChars of the text. */
export const workItemHash = (text: string, t: Thresholds = THRESHOLDS) => textHash(text.slice(0, t.textMaxChars));

const round3 = (n: number) => Math.round(Math.min(Math.max(n, 0), 1) * 1000) / 1000;

const DETERMINISTIC_EXPLANATION: Record<string, string> = {
  violation:
    'Possible conflict (not verified): the work item mentions what this decision rules out, together with an action it forbids.',
  opposition:
    'Possibly related (not verified): the work item seems to skip or remove something this decision requires.',
  alignment: 'Related (not verified): the work item touches this decision and appears to follow it.',
  mention: 'Related (not verified): the work item touches the subject of this decision.',
  none: 'Not related any more (not verified): the work item no longer touches this decision.',
};

/**
 * Verdict fusion. LLM result: only a verified CONFLICT at or above τ_c stays CONFLICT; an unverified or
 * low-confidence CONFLICT becomes RELATED; ALIGNED / UNRELATED pass through. No result: deterministic verdict
 * from predicate tension and retrieval closeness, always unverified.
 */
export function fuseVerdict(
  res: AdjudicationResult | null,
  c: {
    bm25Norm: number;
    pre: number;
    ev: PredicateEvaluation;
    statement: string;
    /** re-judging a conflict already raised on this work item (it may sit below the retrieval cut) */
    recheck?: boolean;
  },
  t: Thresholds = THRESHOLDS,
): Fused {
  if (res) {
    const v = res.verdict;
    const conflict = v.verdict === 'CONFLICT' && res.verified && v.confidence >= t.conflictConfidence;
    return {
      verdict: v.verdict === 'CONFLICT' && !conflict ? 'RELATED' : v.verdict,
      confidence: round3(v.confidence),
      verified: res.verified,
      decisionQuote: v.decisionQuote,
      workItemQuote: v.workItemQuote,
      explanation: v.explanation,
    };
  }
  const ev = c.ev.evidence;
  // a raised conflict is judged on the text alone: retrieval closeness decides whether to look, not the verdict
  const conflict = c.ev.tension >= t.deterministicTension && (c.recheck || c.bm25Norm >= t.deterministicMinBm25);
  // a re-check the text no longer even brings to the prefilter is unrelated, not a vague mention
  const gone = !conflict && c.recheck && c.pre < t.prefilterMin;
  return {
    verdict: conflict ? 'CONFLICT' : gone ? 'UNRELATED' : 'RELATED',
    confidence: round3(c.pre),
    verified: false,
    decisionQuote: ev?.decisionQuote ?? c.statement,
    workItemQuote: ev?.workItemQuote ?? '',
    explanation: DETERMINISTIC_EXPLANATION[gone ? 'none' : (ev?.kind ?? 'mention')]!,
  };
}

// marks a stored verdict as a deterministic guess (these strings are only ever written by fuseVerdict)
const DETERMINISTIC = new Set(Object.values(DETERMINISTIC_EXPLANATION));

const fromRow = (r: ConflictRow): Fused => ({
  verdict: r.verdict,
  confidence: r.confidence,
  verified: r.verified,
  decisionQuote: r.decisionQuote,
  workItemQuote: r.workItemQuote,
  explanation: r.explanation,
});

/** Runs the guard for one work item or proposal. Persist mode writes conflicts and links; dry run writes nothing. */
export async function runGuard(deps: GuardDeps, input: GuardInput, opts: GuardOptions): Promise<GuardResult> {
  const t = deps.thresholds ?? THRESHOLDS;
  const now = deps.now ?? (() => new Date());
  const persist = opts.mode === 'persist';
  if (persist && !input.issueKey) throw new Error('Persist mode needs a work item key');
  const maxAdj = opts.maxAdjudications ?? t.maxAdjudications[opts.mode];
  const deadline = Date.now() + (opts.budgetMs ?? t.budgetMs[opts.mode]);

  const text = input.text.slice(0, t.textMaxChars);
  const hash = workItemHash(text, t);
  const result: GuardResult = {
    textHash: hash,
    findings: [],
    raised: [],
    stats: { retrieved: 0, candidates: 0, adjudicated: 0, reused: 0, deterministic: 0 },
  };
  const decisions = new DecisionsRepo(deps.db);
  const conflicts = new ConflictsRepo(deps.db);
  const links = new LinksRepo(deps.db);
  const stored = input.issueKey ? await conflicts.listByIssue(input.issueKey) : [];
  // persist: every decision with an OPEN conflict from an earlier text is judged again on this one
  const recheck = new Set(
    persist
      ? stored
          .filter((r) => r.state === 'OPEN' && r.verdict === 'CONFLICT' && r.issueTextHash !== hash)
          .map((r) => r.decisionId)
      : [],
  );
  const candidates = await findCandidates(deps.db, text, input, t, maxAdj, result.stats, recheck, deps.canSeeDecision);
  /** decision id → what this run found, for closing stale conflicts */
  const evaluated = new Map<string, Judged>();

  for (const c of candidates) {
    const d = c.decision;
    const record = await decisions.getRecord(d.id);
    if (!record) continue; // deleted between search and now
    const previous = stored.find(
      (r) => r.decisionId === d.id && r.decisionVersion === d.version && r.issueTextHash === hash,
    );
    // cost control: one evaluation per (decision version, text), except that a deterministic guess is judged
    // again once the AI is available; a row a human has handled stays as it is
    const retry =
      previous?.state === 'OPEN' && !previous.verified && DETERMINISTIC.has(previous.explanation) && !!deps.adjudicate;
    const res =
      !previous || retry
        ? await adjudicateWithin(deps.adjudicate, record, input.issueKey, text, deadline, t.perCallMs)
        : null;
    if (res) result.stats.adjudicated++;

    let fused: Fused;
    let row: ConflictRow | null = previous ?? null;
    let fresh = false; // a new or rewritten evaluation: links (and the one-time raise) follow it
    if (previous && !res) {
      fused = fromRow(previous);
      result.stats.reused++;
    } else {
      if (!res) result.stats.deterministic++;
      fused = fuseVerdict(res, { ...c, statement: d.statement }, t);
      if (persist && previous) {
        row = await conflicts.updateVerdict(previous.id, fused, now());
        fresh = row !== null;
        if (!row) {
          // handled by a human meanwhile: their row stands
          row = previous;
          fused = fromRow(previous);
        }
      } else if (persist) {
        ({ conflict: row } = await conflicts.upsertEvaluation(
          { decisionId: d.id, decisionVersion: d.version, issueKey: input.issueKey!, issueTextHash: hash, ...fused },
          now(),
        ));
        fresh = true;
      }
    }
    if (persist && row && row.state === 'RESOLVED' && row.resolvedBy === null && fused.verdict === 'CONFLICT') {
      // the text is back to one whose conflict the guard closed on its own: it applies again
      row = await conflicts
        .transition(
          row.id,
          'RESOLVED',
          { state: 'OPEN', resolvedBy: null, resolutionNote: null },
          'STATUS_CHANGED',
          now(),
        )
        .catch(ignoreStale(row));
    }
    evaluated.set(d.id, {
      version: d.version,
      conflict: fused.verdict === 'CONFLICT',
      // an AI answer that could not be verified is not enough to close a raised conflict
      clear: fused.verdict !== 'CONFLICT' && (fused.verified || DETERMINISTIC.has(fused.explanation)),
    });
    if (fused.verdict === 'UNRELATED') continue;

    const url = record.sources[0]?.url ?? '';
    if (persist && row && fresh) {
      const relation = fused.verdict === 'CONFLICT' ? 'CONFLICTS' : 'MENTIONS';
      const linked = await links.add(
        { decisionId: d.id, targetType: 'JIRA_ISSUE', targetRef: input.issueKey!, relation },
        null,
        now(),
      );
      if (linked && relation === 'CONFLICTS') {
        // a new row recorded CONFLICT_RAISED itself; a rewritten one raises here, once per (work item, decision)
        if (previous) await raisedEvent(deps.db, row, now());
        result.raised.push({
          conflictId: row.id,
          decisionId: d.id,
          ref: d.ref,
          title: d.title,
          decisionQuote: fused.decisionQuote,
          ownerAccountId: d.ownerAccountId,
          url,
        });
      }
    }

    const precedents =
      deps.canViewIssue && (fused.verdict === 'CONFLICT' || fused.verdict === 'RELATED')
        ? await findPrecedents(deps.db, d.id, text, input.issueKey, deps.canViewIssue)
        : [];
    result.findings.push({
      decisionId: d.ref,
      title: d.title,
      ...fused,
      url,
      applies: applicability(d.scope, { project: input.project ?? null, labels: input.labels ?? [] }, text, c.matched),
      ...(precedents.length ? { precedents } : {}),
    });
  }
  if (persist) await closeStale(conflicts, stored, hash, evaluated, now());
  return result;
}

type Candidate = {
  decision: DecisionRow;
  bm25Norm: number;
  ev: PredicateEvaluation;
  pre: number;
  recheck: boolean;
  /** search stems that matched (none for a re-check loaded outside retrieval) */
  matched: string[];
};
type Judged = { version: number; conflict: boolean; clear: boolean };

/**
 * Retrieval → predicate tension → fused prefilter; the best `max` candidates. Re-checks (decisions with a raised
 * conflict on this work item) come first and skip the retrieval cut and the prefilter.
 */
async function findCandidates(
  db: Db,
  text: string,
  input: GuardInput,
  t: Thresholds,
  max: number,
  stats: GuardResult['stats'],
  recheck: ReadonlySet<string>,
  canSee?: (decisionId: string) => Promise<boolean>,
): Promise<Candidate[]> {
  // ACCEPTED only: superseded, deprecated and proposed decisions never raise conflicts.
  const hits = text.trim()
    ? await searchDecisions(db, {
        text,
        statuses: ['ACCEPTED'],
        scope: { project: input.project ?? null, labels: input.labels ?? [] },
        limit: t.topK,
      })
    : [];
  stats.retrieved = hits.length;
  const top = hits[0]?.score ?? 0;
  const missing = [...recheck].filter((id) => !hits.some((h) => h.decision.id === id));
  const extra = missing.length
    ? (await new DecisionsRepo(db).getByIds(missing)).filter((d) => d.status === 'ACCEPTED')
    : [];
  const pool = [
    ...(top > 0 ? hits : []),
    ...extra.map((decision) => ({ decision, score: 0, matchedTerms: [] as string[] })),
  ];
  if (pool.length === 0) return [];

  const predicates = await new PredicatesRepo(db).listByDecisions(pool.map((h) => h.decision.id));
  const scored = pool
    .map(({ decision, score, matchedTerms }) => {
      const bm25Norm = top > 0 ? score / top : 0;
      const ev = checkDecision(
        { statement: decision.statement, predicates: predicates.filter((p) => p.decisionId === decision.id) },
        text,
      );
      const pre = t.weights.bm25 * bm25Norm + t.weights.predicate * ev.tension;
      return { decision, bm25Norm, ev, pre, recheck: recheck.has(decision.id), matched: matchedTerms };
    })
    .sort((a, b) => b.pre - a.pre);
  const eligible = [
    ...scored.filter((c) => c.recheck),
    ...scored.filter((c) => !c.recheck && c.bm25Norm >= t.retrievalMin && c.pre >= t.prefilterMin),
  ];
  const candidates: Candidate[] = [];
  for (const c of eligible) {
    if (candidates.length === max) break;
    if (canSee && !(await canSee(c.decision.id))) continue;
    candidates.push(c);
  }
  stats.candidates = candidates.length;
  return candidates;
}

/** A concurrent run (or a human) changed the row first: keep what is stored. */
const ignoreStale = (row: ConflictRow) => (e: unknown) => {
  if (e instanceof DbError && e.code === 'STATE_CONFLICT') return row;
  throw e;
};

const raisedEvent = (db: Db, row: ConflictRow, now: Date) =>
  new EventsRepo(db).append(
    {
      decisionId: row.decisionId,
      type: 'CONFLICT_RAISED',
      actorAccountId: null,
      payload: { conflictId: row.id, issueKey: row.issueKey, verified: row.verified },
    },
    now,
  );

/**
 * Closes OPEN conflicts that no longer describe the work item: one from an earlier text, or from an older version
 * of the decision, once this run has judged the decision again on the current text. It is closed only when that
 * judgement is a newer CONFLICT (replaced) or a verified / deterministic non-conflict; a decision that was not
 * judged again (deleted, no longer accepted, over the per-run cap) keeps its conflict open. Rows a human has
 * handled are never touched, and history is kept.
 */
async function closeStale(
  conflicts: ConflictsRepo,
  stored: readonly ConflictRow[],
  hash: string,
  evaluated: ReadonlyMap<string, Judged>,
  now: Date,
): Promise<void> {
  for (const r of stored) {
    if (r.state !== 'OPEN' || r.verdict !== 'CONFLICT') continue;
    const current = evaluated.get(r.decisionId);
    if (!current || (r.issueTextHash === hash && r.decisionVersion === current.version)) continue;
    if (!current.conflict && !current.clear) continue;
    const note = `${r.issueTextHash !== hash ? 'Work item' : 'Decision'} changed; ${
      current.conflict ? 'replaced by a newer evaluation' : 'no longer conflicts'
    }.`;
    await conflicts
      .transition(r.id, 'OPEN', { state: 'RESOLVED', resolvedBy: null, resolutionNote: note }, 'STATUS_CHANGED', now)
      .catch(ignoreStale(r));
  }
}

/** One adjudication within what is left of the run's budget; any failure means deterministic mode. */
export async function adjudicateWithin(
  adjudicate: Adjudicator | null,
  record: DecisionRecord,
  issueKey: string | null,
  text: string,
  deadline: number,
  perCallMs: number,
): Promise<AdjudicationResult | null> {
  const left = deadline - Date.now();
  if (!adjudicate || left <= 0) return null;
  try {
    return await adjudicate(
      {
        decision: {
          ref: record.ref,
          title: record.title,
          statement: record.statement,
          rationale: record.rationale,
          sourceExcerpt: record.sources.map((s) => s.excerpt).join('\n') || record.statement,
          predicates: record.predicates,
        },
        workItem: { key: issueKey, text },
      },
      // escalation costs more and is not approved
      { allowEscalation: false, deadlineMs: Math.min(left, perCallMs) },
    );
  } catch {
    return null;
  }
}
