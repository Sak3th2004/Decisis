// Contradiction radar: a decision just created or edited is checked against the ACCEPTED decisions it may
// contradict, with the guard's own retrieval, predicate tension, adjudicator and verdict fusion (the new
// statement plays the work item). A contradiction becomes a CONFLICTS link between the two decisions plus a
// CONFLICT_RAISED event on the new one. Nothing is ever superseded automatically: humans decide.
import { z } from 'zod';
import { Verdict, type Adjudicator, type DecisionStatus } from '../contracts';
import type { Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
import { EventsRepo } from '../db/events';
import { LinksRepo } from '../db/links';
import { PredicatesRepo } from '../db/predicates';
import { log } from '../platform/log';
import { searchDecisions } from '../retrieval/search';
import type { ScopeFilter } from '../retrieval/scope';
import { getBackgroundAdjudicator } from './adjudicator';
import { adjudicateWithin, fuseVerdict } from './pipeline';
import { checkDecision } from './predicates';
import { THRESHOLDS, type Thresholds } from './thresholds';

export const RADAR = {
  /** decisions compared per new decision version */
  candidates: 3,
  /** LLM calls per new decision version; the rest are judged deterministically */
  adjudications: 2,
  /** total adjudication time per run, ms (the capture consumer has 900 s) */
  budgetMs: 40_000,
} as const;

const CLOSED: readonly DecisionStatus[] = ['SUPERSEDED', 'DEPRECATED', 'REJECTED'];

/** CONFLICT_RAISED payload of a decision-vs-decision contradiction (a work item conflict has issueKey instead). */
const Contradiction = z.object({
  againstDecisionId: z.string(),
  decisionVersion: z.number(),
  verdict: Verdict,
  verified: z.boolean(),
  confidence: z.number(),
  /** from the older decision */
  decisionQuote: z.string(),
  /** from the decision the radar ran for */
  workItemQuote: z.string(),
  explanation: z.string(),
});

export interface RadarDeps {
  db: Db;
  /** null = deterministic only */
  adjudicate: Adjudicator | null;
  now?: () => Date;
  thresholds?: Thresholds;
}

export interface RadarResult {
  compared: number;
  adjudicated: number;
  /** refs of the decisions newly recorded as contradicted */
  raised: string[];
}

/** Where the new decision applies, as a retrieval filter. */
function scopeOf(s: { global: boolean; projects: string[]; spaces: string[]; labels: string[] }): ScopeFilter {
  if (s.global) return {};
  // shortcut: only the first project (else first space) narrows retrieval; fine while decisions name one place.
  const project = s.projects[0] ?? null;
  return { project, space: project ? null : (s.spaces[0] ?? null), labels: s.labels };
}

/** Checks one decision's current version. Idempotent per (decision version, other decision). */
export async function runRadar(deps: RadarDeps, decisionId: string): Promise<RadarResult> {
  const t = deps.thresholds ?? THRESHOLDS;
  const now = deps.now ?? (() => new Date());
  const result: RadarResult = { compared: 0, adjudicated: 0, raised: [] };
  const decisions = new DecisionsRepo(deps.db);
  const d = await decisions.getById(decisionId);
  if (!d || CLOSED.includes(d.status)) return result;
  const text = d.statement.slice(0, t.textMaxChars);

  const hits = (
    await searchDecisions(deps.db, {
      text,
      statuses: ['ACCEPTED'],
      scope: scopeOf(d.scope),
      limit: RADAR.candidates + 1,
    })
  )
    .filter((h) => h.decision.id !== d.id)
    .slice(0, RADAR.candidates);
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
    // cost control: the older decision's subject must appear in the new statement before an LLM is asked
    .filter((c) => c.bm25Norm >= t.retrievalMin && c.ev.tension > 0 && c.pre >= t.prefilterMin)
    .sort((a, b) => b.pre - a.pre);

  const events = new EventsRepo(deps.db);
  const done = new Set(
    (await events.listByDecision(d.id, { types: ['CONFLICT_RAISED'], limit: 500 })).flatMap((e) => {
      const p = Contradiction.safeParse(e.payload);
      return p.success && p.data.decisionVersion === d.version ? [p.data.againstDecisionId] : [];
    }),
  );
  const deadline = Date.now() + RADAR.budgetMs;

  for (const c of candidates) {
    const old = c.hit.decision;
    if (done.has(old.id)) continue;
    const record = await decisions.getRecord(old.id);
    if (!record) continue;
    result.compared++;
    const res =
      result.adjudicated < RADAR.adjudications
        ? await adjudicateWithin(deps.adjudicate, record, null, text, deadline, t.perCallMs)
        : null;
    if (res) result.adjudicated++;
    const fused = fuseVerdict(res, { ...c, statement: old.statement }, t);
    if (fused.verdict !== 'CONFLICT') continue;
    await events.append(
      {
        decisionId: d.id,
        type: 'CONFLICT_RAISED',
        actorAccountId: null,
        payload: { againstDecisionId: old.id, againstRef: old.ref, decisionVersion: d.version, ...fused },
      },
      now(),
    );
    await new LinksRepo(deps.db).add(
      { decisionId: d.id, targetType: 'DECISION', targetRef: old.id, relation: 'CONFLICTS' },
      null,
      now(),
    );
    result.raised.push(old.ref);
  }
  return result;
}

/** Capture hook: the radar with the background-billed adjudicator. Never throws: capture must not fail on it. */
export async function checkContradictions(db: Db, decisionId: string): Promise<void> {
  try {
    const r = await runRadar({ db, adjudicate: getBackgroundAdjudicator() }, decisionId);
    if (r.compared) log.info('radar.checked', { ...r, raised: r.raised.length });
  } catch (e) {
    log.warn('radar.failed', { message: e instanceof Error ? e.message : String(e) });
  }
}

export interface ContradictionView {
  /** the other decision's uuid: callers check the viewer may see it before showing it */
  decisionId: string;
  ref: string;
  title: string;
  verdict: Verdict;
  verified: boolean;
  confidence: number;
  quotes: { thisDecision: string; otherDecision: string };
  explanation: string;
  at: string;
}

/**
 * Open contradictions of a decision, both directions (it contradicts an older one, or a newer one contradicts
 * it). Pairs where the other decision is superseded, deprecated or rejected are left out.
 */
export async function contradictionsFor(db: Db, decisionId: string): Promise<ContradictionView[]> {
  const links = new LinksRepo(db);
  const pairs = [
    ...(await links.listByDecision(decisionId))
      .filter((l) => l.targetType === 'DECISION' && l.relation === 'CONFLICTS')
      .map((l) => ({ from: decisionId, other: l.targetRef })),
    ...(await links.listByTarget('DECISION', decisionId))
      .filter((l) => l.relation === 'CONFLICTS')
      .map((l) => ({ from: l.decisionId, other: l.decisionId })),
  ];
  if (pairs.length === 0) return [];
  const others = new Map(
    (await new DecisionsRepo(db).getByIds([...new Set(pairs.map((p) => p.other))])).map((r) => [r.id, r]),
  );
  const events = new EventsRepo(db);
  const out: ContradictionView[] = [];
  for (const { from, other } of pairs) {
    const o = others.get(other);
    if (!o || CLOSED.includes(o.status)) continue;
    const against = from === decisionId ? other : decisionId;
    const latest = (await events.listByDecision(from, { types: ['CONFLICT_RAISED'], limit: 500 }))
      .map((e) => ({ e, p: Contradiction.safeParse(e.payload) }))
      .filter((x) => x.p.success && x.p.data.againstDecisionId === against)
      .pop();
    if (!latest?.p.data) continue;
    const p = latest.p.data;
    const outgoing = from === decisionId;
    out.push({
      decisionId: o.id,
      ref: o.ref,
      title: o.title,
      verdict: p.verdict,
      verified: p.verified,
      confidence: p.confidence,
      quotes: {
        thisDecision: outgoing ? p.workItemQuote : p.decisionQuote,
        otherDecision: outgoing ? p.decisionQuote : p.workItemQuote,
      },
      explanation: p.explanation,
      at: latest.e.createdAt,
    });
  }
  return out;
}
