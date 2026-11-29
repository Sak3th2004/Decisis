// Resolver logic for the Register and the Confluence byline. Forge calls (permission check, user names) are
// injected so this stays testable against the in-memory database.
import {
  DecisionRef,
  DecisionStatus,
  ListDecisionsInput,
  PageDecisionsInput,
  err,
  ok,
  type ResolverResult,
  type SourceType,
} from '../contracts';
import { DbError, type Db } from '../db/db';
import { DecisionsRepo, type DecisionRow, type Page } from '../db/decisions';
import { SourcesRepo } from '../db/sources';
import { log } from '../platform/log';
import { scopeMatches } from '../retrieval/scope';
import { searchDecisions } from '../retrieval/search';
import type { PageDecisions, RegisterPage } from './types';

export type UserNames = (accountIds: string[]) => Promise<Map<string, string>>;

const PAGE_SOURCES: SourceType[] = ['CONFLUENCE_DECISION_ITEM', 'CONFLUENCE_DACI'];
const EXCERPT = 160;
const excerpt = (s: string) => (s.length > EXCERPT ? `${s.slice(0, EXCERPT - 1).trimEnd()}…` : s);
const firstIssue = (e: { issues: { message: string }[] }) => e.issues[0]?.message ?? 'Invalid input';

export async function listDecisions(
  db: Db,
  raw: unknown,
  userNames: UserNames,
  defaultSpace?: string,
): Promise<ResolverResult<RegisterPage>> {
  const parsed = ListDecisionsInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { status, query, project, cursor, limit } = parsed.data;
  const scope = { project, space: parsed.data.space ?? defaultSpace };
  const statuses = status?.length ? status : DecisionStatus.options;
  const repo = new DecisionsRepo(db);
  const q = query?.trim() ?? '';
  try {
    let page: Page<DecisionRow>;
    if (DecisionRef.safeParse(q.toUpperCase()).success) {
      const d = await repo.getByRef(q.toUpperCase());
      page = { items: d && statuses.includes(d.status) && scopeMatches(d.scope, scope) ? [d] : [], nextCursor: null };
    } else if (q) {
      // shortcut: text search returns one ranked page without a cursor; add paging if users need > 50 hits
      const hits = await searchDecisions(db, { text: q, statuses, scope, limit });
      page = { items: hits.map((h) => h.decision), nextCursor: null };
    } else {
      page = await repo.list({ statuses: status, ...scope }, cursor, limit);
    }

    const ids = page.items.map((d) => d.id);
    const owners = [...new Set(page.items.flatMap((d) => (d.ownerAccountId ? [d.ownerAccountId] : [])))];
    const [sources, names] = await Promise.all([
      new SourcesRepo(db).listByDecisions(ids),
      owners.length ? userNames(owners).catch(() => new Map<string, string>()) : new Map<string, string>(),
    ]);
    return ok({
      nextCursor: page.nextCursor,
      items: page.items.map((d) => ({
        id: d.id,
        ref: d.ref,
        title: d.title,
        statement: d.statement,
        status: d.status,
        owner: d.ownerAccountId ? { accountId: d.ownerAccountId, name: names.get(d.ownerAccountId) ?? null } : null,
        decidedAt: d.decidedAt,
        updatedAt: d.updatedAt,
        sources: sources.filter((s) => s.decisionId === d.id).map((s) => ({ type: s.sourceType, url: s.url })),
      })),
    });
  } catch (e) {
    if (e instanceof DbError && e.code === 'INVALID_CURSOR') return err('INVALID_CURSOR', e.message);
    log.error('ui.list.failed', { message: e instanceof Error ? e.message : String(e) });
    return err('LIST_FAILED', 'Could not load decisions.');
  }
}

/** Decisions captured from one Confluence page, after confirming the caller can view that page. */
export async function pageDecisions(
  db: Db,
  raw: unknown,
  canViewPage: (pageId: string) => Promise<boolean>,
  registerPath: string,
): Promise<ResolverResult<PageDecisions>> {
  const parsed = PageDecisionsInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const { pageId } = parsed.data;
  try {
    if (!(await canViewPage(pageId))) return ok({ visible: false, decisions: [] });
    const sources = await new SourcesRepo(db).listByProductRef(pageId, PAGE_SOURCES);
    const rows = await new DecisionsRepo(db).getByIds([...new Set(sources.map((s) => s.decisionId))]);
    return ok({
      visible: true,
      decisions: rows
        .sort((a, b) => a.seq - b.seq)
        .map((d) => ({
          ref: d.ref,
          title: d.title,
          excerpt: excerpt(d.statement),
          status: d.status,
          link: `${registerPath}/decision/${d.ref}`,
        })),
    });
  } catch (e) {
    log.error('ui.page.failed', { pageId, message: e instanceof Error ? e.message : String(e) });
    return err('PAGE_DECISIONS_FAILED', 'Could not load the decisions on this page.');
  }
}

/** Byline title for the page, e.g. "2 decisions captured". Counts only; no decision content. */
export async function pageDecisionCount(db: Db, pageId: string): Promise<number> {
  const sources = await new SourcesRepo(db).listByProductRef(pageId, PAGE_SOURCES);
  return new Set(sources.map((s) => s.decisionId)).size;
}
