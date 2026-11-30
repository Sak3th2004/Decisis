// Guard pipeline (architecture §5.2): retrieval → predicate tension → fused prefilter → adjudication (or the
// deterministic fallback) → verdict fusion → persist. Pure core: storage and the adjudicator are injected.
import { createHash } from 'node:crypto';
import type { AdjudicationResult, Adjudicator, DecisionRecord, FindingWithPrecedents, Verdict } from '../contracts';
import { ConflictsRepo, type ConflictRow } from '../db/conflicts';
import type { Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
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

const round3 = (n: number) => Math.round(Math.min(Math.max(n, 0), 1) * 1000) / 1000;

const DETERMINISTIC_EXPLANATION: Record<string, string> = {
  violation:
    'Possible conflict (not verified): the work item mentions what this decision rules out, together with an action it forbids.',
  opposition:
    'Possibly related (not verified): the work item seems to skip or remove something this decision requires.',
  alignment: 'Related (not verified): the work item touches this decision and appears to follow it.',
  mention: 'Related (not verified): the work item touches the subject of this decision.',
};

/**
 * Verdict fusion. LLM result: only a verified CONFLICT at or above τ_c stays CONFLICT; an unverified or
 * low-confidence CONFLICT becomes RELATED; ALIGNED / UNRELATED pass through. No result: deterministic verdict
 * from predicate tension and retrieval closeness, always unverified.
 */
export function fuseVerdict(
  res: AdjudicationResult | null,
  c: { bm25Norm: number; pre: number; ev: PredicateEvaluation; statement: string },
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
  const conflict = c.ev.tension >= t.deterministicTension && c.bm25Norm >= t.deterministicMinBm25;
  return {
    verdict: conflict ? 'CONFLICT' : 'RELATED',
    confidence: round3(c.pre),
    verified: false,
    decisionQuote: ev?.decisionQuote ?? c.statement,
    workItemQuote: ev?.workItemQuote ?? '',
    explanation: DETERMINISTIC_EXPLANATION[ev?.kind ?? 'mention']!,
  };
}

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
  const hash = textHash(text);
  const result: GuardResult = {
    textHash: hash,
    findings: [],
    raised: [],
    stats: { retrieved: 0, candidates: 0, adjudicated: 0, reused: 0, deterministic: 0 },
  };
  if (!text.trim()) return result;

  // ACCEPTED only: superseded, deprecated and proposed decisions never raise conflicts.
  const hits = await searchDecisions(deps.db, {
    text,
    statuses: ['ACCEPTED'],
    scope: { project: input.project ?? null, labels: input.labels ?? [] },
    limit: t.topK,
  });
  result.stats.retrieved = hits.length;
  const top = hits[0]?.score ?? 0;
  if (top <= 0) return result;

  const predicates = await new PredicatesRepo(deps.db).listByDecisions(hits.map((h) => h.decision.id));
  const candidates = hits
    .map((h) => {
      const bm25Norm = h.score / top;
      const ev = checkDecision(
        { statement: h.decision.statement, predicates: predicates.filter((p) => p.decisionId === h.decision.id) },
        text,
      );
      return { hit: h, bm25Norm, ev, pre: t.weights.bm25 * bm25Norm + t.weights.predicate * ev.tension };
    })
    .filter((c) => c.bm25Norm >= t.retrievalMin && c.pre >= t.prefilterMin)
    .sort((a, b) => b.pre - a.pre)
    .slice(0, maxAdj);
  result.stats.candidates = candidates.length;

  const decisions = new DecisionsRepo(deps.db);
  const conflicts = new ConflictsRepo(deps.db);
  const links = new LinksRepo(deps.db);
  const stored = input.issueKey ? await conflicts.listByIssue(input.issueKey) : [];

  for (const c of candidates) {
    const d = c.hit.decision;
    const record = await decisions.getRecord(d.id);
    if (!record) continue; // deleted between search and now
    const previous = stored.find(
      (r) => r.decisionId === d.id && r.decisionVersion === d.version && r.issueTextHash === hash,
    );
    let fused: Fused;
    let row: ConflictRow | null = previous ?? null;
    if (previous) {
      fused = fromRow(previous); // cost control: one evaluation per (decision version, text)
      result.stats.reused++;
    } else {
      const res = await adjudicateWithin(deps.adjudicate, record, input.issueKey, text, deadline, t.perCallMs);
      if (res) result.stats.adjudicated++;
      else result.stats.deterministic++;
      fused = fuseVerdict(res, { ...c, statement: d.statement }, t);
      if (persist) {
        ({ conflict: row } = await conflicts.upsertEvaluation(
          { decisionId: d.id, decisionVersion: d.version, issueKey: input.issueKey!, issueTextHash: hash, ...fused },
          now(),
        ));
      }
    }
    if (fused.verdict === 'UNRELATED') continue;

    const url = record.sources[0]?.url ?? '';
    if (persist && row && !previous) {
      const relation = fused.verdict === 'CONFLICT' ? 'CONFLICTS' : 'MENTIONS';
      const linked = await links.add(
        { decisionId: d.id, targetType: 'JIRA_ISSUE', targetRef: input.issueKey!, relation },
        null,
        now(),
      );
      if (linked && relation === 'CONFLICTS') {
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
      fused.verdict === 'CONFLICT' || fused.verdict === 'RELATED'
        ? await findPrecedents(deps.db, d.id, text, input.issueKey)
        : [];
    result.findings.push({
      decisionId: d.ref,
      title: d.title,
      ...fused,
      url,
      ...(precedents.length ? { precedents } : {}),
    });
  }
  return result;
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
