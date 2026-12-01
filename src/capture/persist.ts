// Capture persistence: the candidates found in one page / issue description / comment, diffed against what storage
// holds for that product ref, become new decisions, new versions or SOURCE_REMOVED events. Nothing is deleted.
// Storage, enrichment and the clock are injected so this runs against the in-memory Db in tests.
import type { CaptureJob, DecisionCandidate, EnrichedDecision, Scope, SourceType } from '../contracts';
import type { Db } from '../db/db';
import { DecisionsRepo, type DecisionRow } from '../db/decisions';
import { EventsRepo } from '../db/events';
import { PredicatesRepo } from '../db/predicates';
import { SourcesRepo, type SourceFreshness } from '../db/sources';
import { checkContradictions } from '../guard/radar';
import { log } from '../platform/log';
import { indexDecision } from '../retrieval/indexer';
import { oneLine } from './adf/decisions';
import { hashContext } from './candidates';
import { groundedTitle } from '../intelligence/prompts/enrich';
import { diffSources, type StoredSource } from './diff';

export type Enrich = (c: DecisionCandidate) => Promise<EnrichedDecision | null>;
/** Runs after a decision is created or edited; must not throw. */
export type Radar = (db: Db, decisionId: string) => Promise<void>;

export interface CaptureTarget {
  productRef: string;
  sourceTypes: SourceType[];
}

export interface CaptureSummary {
  created: number;
  attached: number;
  edited: number;
  unchanged: number;
  removed: number;
  enriched: number;
  /** context-driven re-enrichment attempts of unchanged decisions */
  refreshed: number;
  /** stored titles replaced because they named nothing in the decision text (no AI) */
  titlesRepaired: number;
}

/** Re-enrichment of an unchanged decision whose surrounding text changed (or that was never enriched). */
export const REFRESH = {
  /** at most one attempt per decision in this window, whatever the outcome */
  intervalMs: 24 * 60 * 60 * 1000,
  /** attempts per capture job; the rest wait for the next capture of the ref */
  perJob: 5,
} as const;

type EnrichReason = 'captured' | 'edited' | 'never-enriched' | 'context-changed';
const CLOSED = new Set(['SUPERSEDED', 'DEPRECATED', 'REJECTED']);

/** Which stored sources a job's candidates replace: every source type that job kind can produce for its ref. */
export function captureTarget(job: CaptureJob): CaptureTarget {
  if (job.kind === 'page')
    return { productRef: job.pageId, sourceTypes: ['CONFLUENCE_DECISION_ITEM', 'CONFLUENCE_DACI'] };
  if (job.kind === 'issue') return { productRef: job.issueKey, sourceTypes: ['JIRA_DESCRIPTION'] };
  return { productRef: job.commentId, sourceTypes: ['JIRA_COMMENT'] };
}

/** Queue concurrency key: one capture at a time per product ref, so duplicate deliveries never race. */
export const captureConcurrencyKey = (job: CaptureJob): string =>
  `capture-${job.kind}-${captureTarget(job).productRef}`;

const TITLE_MAX = 80;

/** Deterministic title until enrichment provides one: the statement, cut at a word boundary. */
export function titleFromStatement(statement: string): string {
  const s = oneLine(statement);
  if (s.length <= TITLE_MAX) return s;
  const cut = s.slice(0, TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space >= TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const baseScope = (c: DecisionCandidate): Scope => ({
  projects: c.projectKey ? [c.projectKey] : [],
  spaces: c.spaceKey ? [c.spaceKey] : [],
  components: [],
  labels: [],
  global: false,
});

const norm = (s: string) => oneLine(s).toLowerCase();

export async function persistCapture(
  db: Db,
  enrich: Enrich,
  target: CaptureTarget,
  candidates: readonly DecisionCandidate[],
  now: () => Date = () => new Date(),
  radar: Radar = checkContradictions,
): Promise<CaptureSummary> {
  const decisions = new DecisionsRepo(db);
  const sources = new SourcesRepo(db);
  const predicates = new PredicatesRepo(db);
  const events = new EventsRepo(db);
  const sum: CaptureSummary = {
    created: 0,
    attached: 0,
    edited: 0,
    unchanged: 0,
    removed: 0,
    enriched: 0,
    refreshed: 0,
    titlesRepaired: 0,
  };

  const stored = await sources.listByProductRef(target.productRef, target.sourceTypes);
  const rows = new Map((await decisions.getByIds([...new Set(stored.map((s) => s.decisionId))])).map((d) => [d.id, d]));
  const state: StoredSource[] = stored.flatMap((s) => {
    const d = rows.get(s.decisionId);
    return d ? [{ sourceType: s.sourceType, localId: s.localId, contentHash: d.contentHash, decisionId: d.id }] : [];
  });
  const diff = diffSources(
    state,
    candidates.filter(
      (c) => c.source.productRef === target.productRef && target.sourceTypes.includes(c.source.sourceType),
    ),
  );
  sum.unchanged = diff.unchanged.length;

  /**
   * Enrich (null = store unenriched), write predicates, then index the resulting version. A successful enrichment
   * stamps the source's context hash. A failed refresh changes nothing, so it is neither re-indexed nor radar-checked;
   * a refresh keeps the statement, so the contradiction radar (more AI calls) only runs for new or edited statements.
   */
  const enrichAndIndex = async (
    d: DecisionRow,
    c: DecisionCandidate,
    reason: EnrichReason,
    sourceId: string | null,
  ) => {
    const e = await enrich(c).catch((err: unknown) => {
      log.warn('capture.enrich.failed', { ref: d.ref, message: err instanceof Error ? err.message : String(err) });
      return null;
    });
    if (e) {
      await predicates.replaceForDecision(d.id, e.predicates);
      await decisions.updateVersioned(
        d.id,
        d.version,
        {
          title: e.title,
          rationale: e.rationale,
          alternatives: e.alternatives,
          scope: e.scope,
          ownerAccountId: e.ownerHint ?? d.ownerAccountId,
          searchTerms: e.searchTerms,
        },
        { type: 'ENRICHED', actorAccountId: null, payload: { predicates: e.predicates.length, reason } },
        now(),
      );
      if (sourceId) await sources.setContextHash(sourceId, hashContext(c));
      sum.enriched++;
    } else if (reason === 'edited') {
      // Unenriched edit: keep only the predicates whose quote still appears in the new source text.
      const text = norm(`${c.statement}\n${c.source.excerpt}`);
      const old = await predicates.listByDecision(d.id);
      const kept = old.filter((p) => text.includes(norm(p.quote)));
      if (kept.length !== old.length) await predicates.replaceForDecision(d.id, kept);
    } else if (reason !== 'captured') return;
    await indexDecision(db, d.id);
    if (reason === 'captured' || reason === 'edited') await radar(db, d.id);
  };

  for (const { candidate: c, contentHash } of diff.created) {
    // The same statement captured elsewhere (another page, a DACI outcome repeated as an item) is one decision.
    const existing = await decisions.findByHash(contentHash);
    const d =
      existing ??
      (await decisions.create(
        {
          title: titleFromStatement(c.statement),
          statement: c.statement,
          rationale: null,
          alternatives: [],
          status: 'ACCEPTED',
          scope: baseScope(c),
          ownerAccountId: c.source.authorAccountId,
          decidedAt: null,
          confidence: c.confidence,
          contentHash,
        },
        null,
        now(),
      ));
    const { source } = await sources.upsert(d.id, c.source);
    if (source.decisionId !== d.id) log.warn('capture.source.taken', { ref: d.ref, type: c.source.sourceType });
    if (existing) {
      sum.attached++;
      continue;
    }
    sum.created++;
    await enrichAndIndex(d, c, 'captured', source.decisionId === d.id ? source.id : null);
  }

  for (const { candidate: c, previous, contentHash } of diff.edited) {
    const d = rows.get(previous.decisionId)!;
    const retitle = d.title === titleFromStatement(d.statement); // never enriched: keep the title in step
    const next = await decisions.updateVersioned(
      d.id,
      d.version,
      { statement: c.statement, contentHash, ...(retitle ? { title: titleFromStatement(c.statement) } : {}) },
      {
        type: 'EDITED',
        actorAccountId: null,
        payload: {
          sourceType: c.source.sourceType,
          productRef: c.source.productRef,
          localId: c.source.localId,
          previousHash: previous.contentHash,
        },
      },
      now(),
    );
    const { source } = await sources.upsert(d.id, c.source);
    sum.edited++;
    await enrichAndIndex(next, c, 'edited', source.id);
  }

  // Unchanged statements: re-enrich only when the text around them changed since their last enrichment (a never
  // enriched source has no hash), at most once per decision per REFRESH.intervalMs and REFRESH.perJob per job.
  const touched = new Set(diff.edited.map((m) => m.previous.decisionId));
  const pending = diff.unchanged.flatMap((m) => {
    const src = stored.find(
      (s) => s.sourceType === m.candidate.source.sourceType && s.localId === m.candidate.source.localId,
    );
    return src && !touched.has(src.decisionId) ? [{ c: m.candidate, src, hash: hashContext(m.candidate) }] : [];
  });
  const fresh = pending.length ? await sources.freshness(pending.map((p) => p.src.decisionId)) : [];
  const stamped = new Map(fresh.map((f) => [f.id, f.contextHash]));
  // No AI: a stored title that names nothing in the decision text (e.g. an older enrichment's placeholder) is
  // replaced by the statement even when re-enrichment is not due.
  const repairTitle = async (d: DecisionRow, c: DecisionCandidate) => {
    const title = groundedTitle(d.title, `${c.statement}\n${c.context}`, c.statement);
    if (title === d.title.trim()) return; // grounded already (whitespace alone is not worth a new version)
    await decisions.updateVersioned(
      d.id,
      d.version,
      { title },
      { type: 'EDITED', actorAccountId: null, payload: { field: 'title', reason: 'ungrounded-title' } },
      now(),
    );
    await indexDecision(db, d.id);
    sum.titlesRepaired++;
  };
  for (const { c, src, hash } of pending) {
    const d = rows.get(src.decisionId);
    if (!d || CLOSED.has(d.status)) continue;
    const t = now();
    const recent = (f: SourceFreshness) =>
      f.decisionId === d.id && f.refreshedAt !== null && t.getTime() - Date.parse(f.refreshedAt) < REFRESH.intervalMs;
    if (sum.refreshed >= REFRESH.perJob || stamped.get(src.id) === hash || fresh.some(recent)) {
      await repairTitle(d, c);
      continue;
    }
    // Stamp the attempt first: a refused or failed call must not be retried on every capture.
    await sources.setRefreshedAt(src.id, t);
    fresh.push({ id: src.id, decisionId: d.id, contextHash: null, refreshedAt: t.toISOString() });
    const enrichedBefore = (await events.listByDecision(d.id, { types: ['ENRICHED'], limit: 1 })).length > 0;
    sum.refreshed++;
    await enrichAndIndex(d, c, enrichedBefore ? 'context-changed' : 'never-enriched', src.id);
  }

  for (const r of diff.removed) {
    const same = (p: Record<string, unknown>) =>
      p.sourceType === r.sourceType && p.productRef === target.productRef && (p.localId ?? null) === r.localId;
    // shortcut: one SOURCE_REMOVED per source ever; a restored item keeps the flag until a "restored" event type exists.
    const seen = await events.listByDecision(r.decisionId, { types: ['SOURCE_REMOVED'], limit: 500 });
    if (seen.some((e) => same(e.payload))) continue;
    await events.append(
      {
        decisionId: r.decisionId,
        type: 'SOURCE_REMOVED',
        actorAccountId: null,
        payload: { sourceType: r.sourceType, productRef: target.productRef, localId: r.localId },
      },
      now(),
    );
    sum.removed++;
  }
  return sum;
}
