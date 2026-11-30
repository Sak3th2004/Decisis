// "Record a decision" from the Jira issue panel: a PROPOSED decision with a MANUAL source on the work item.
// Enrichment (spend-capped, may return null) and the Forge calls are injected so this is testable.
import { RecordDecisionInput, err, ok, type DecisionCandidate, type ResolverResult } from '../contracts';
import { CONTEXT_MAX } from '../capture/adf/decisions';
import { hashStatement } from '../capture/candidates';
import { titleFromStatement, type Enrich } from '../capture/persist';
import type { Db } from '../db/db';
import { DecisionsRepo } from '../db/decisions';
import { LinksRepo } from '../db/links';
import { PredicatesRepo } from '../db/predicates';
import { SourcesRepo } from '../db/sources';
import { S } from '../frontend/strings';
import { log } from '../platform/log';
import { checkContradictions } from '../guard/radar';
import { indexDecision } from '../retrieval/indexer';
import type { JiraAccess } from './guard';
import type { RecordedDecision } from './types';

const firstIssue = (e: { issues: { message: string }[] }) => e.issues[0]?.message ?? 'Invalid input';
const projectOf = (issueKey: string) => issueKey.slice(0, issueKey.lastIndexOf('-'));

export async function recordDecision(
  db: Db,
  raw: unknown,
  actorAccountId: unknown,
  jira: Pick<JiraAccess, 'readIssue'>,
  enrich: Enrich,
  registerPath: string,
  now: () => Date = () => new Date(),
): Promise<ResolverResult<RecordedDecision>> {
  if (typeof actorAccountId !== 'string' || !actorAccountId) return err('NO_USER', S.noUser);
  const parsed = RecordDecisionInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { issueKey } = parsed.data;
  const statement = parsed.data.statement.trim();
  const rationale = parsed.data.rationale?.trim() || null;
  const link = (ref: string) => `${registerPath}/decision/${ref}`;
  const decisions = new DecisionsRepo(db);
  try {
    const issue = issueKey ? await jira.readIssue(issueKey) : null;
    if (issueKey && !issue) return err('FORBIDDEN', S.guardForbidden);

    const contentHash = hashStatement(statement);
    const existing = await decisions.findByHash(contentHash);
    if (existing) return ok({ ref: existing.ref, link: link(existing.ref), created: false, enriched: false });

    const d = await decisions.create(
      {
        title: titleFromStatement(statement),
        statement,
        rationale,
        alternatives: [],
        status: 'PROPOSED',
        scope: {
          projects: issueKey ? [projectOf(issueKey)] : [],
          spaces: [],
          components: [],
          labels: [],
          global: false,
        },
        ownerAccountId: parsed.data.ownerAccountId || actorAccountId,
        decidedAt: null,
        confidence: 1,
        contentHash,
      },
      actorAccountId,
      now(),
    );
    let candidate: DecisionCandidate | null = null;
    if (issueKey && issue) {
      const source = {
        sourceType: 'MANUAL' as const,
        productRef: issueKey,
        localId: d.id, // several manual decisions can come from one work item
        url: issue.url,
        excerpt: statement,
        authorAccountId: actorAccountId,
        capturedAt: now().toISOString(),
      };
      await new SourcesRepo(db).upsert(d.id, source);
      await new LinksRepo(db).add(
        { decisionId: d.id, targetType: 'JIRA_ISSUE', targetRef: issueKey, relation: 'SOURCE' },
        actorAccountId,
        now(),
      );
      const context = [rationale, issue.text].filter(Boolean).join('\n\n').slice(0, CONTEXT_MAX);
      candidate = {
        statement,
        source,
        headingPath: [],
        context,
        confidence: 1,
        spaceKey: null,
        projectKey: projectOf(issueKey),
      };
    }
    // Searchable before enrichment, so a slow or capped AI call never loses the decision.
    await indexDecision(db, d.id);

    // shortcut: enrichment needs a source URL, so decisions recorded without a work item stay unenriched.
    const e = candidate
      ? await enrich(candidate).catch((x: unknown) => {
          log.warn('ui.record.enrich.failed', { ref: d.ref, message: x instanceof Error ? x.message : String(x) });
          return null;
        })
      : null;
    if (e) {
      await new PredicatesRepo(db).replaceForDecision(d.id, e.predicates);
      await decisions.updateVersioned(
        d.id,
        d.version,
        {
          title: e.title,
          rationale: rationale ?? e.rationale,
          alternatives: e.alternatives,
          // keep the work item's project in scope whatever enrichment inferred
          scope: { ...e.scope, projects: [...new Set([...d.scope.projects, ...e.scope.projects])] },
          searchTerms: e.searchTerms,
        },
        { type: 'ENRICHED', actorAccountId: null, payload: { predicates: e.predicates.length } },
        now(),
      );
      await indexDecision(db, d.id);
    }
    // a manually recorded decision may contradict an accepted one; flag it like captured decisions
    await checkContradictions(db, d.id).catch((x: unknown) =>
      log.warn('ui.record.radar.failed', { ref: d.ref, message: x instanceof Error ? x.message : String(x) }),
    );
    return ok({ ref: d.ref, link: link(d.ref), created: true, enriched: !!e });
  } catch (x) {
    log.error('ui.record.failed', { message: x instanceof Error ? x.message : String(x) });
    return err('RECORD_FAILED', S.recordError);
  }
}
