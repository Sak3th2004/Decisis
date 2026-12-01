// Resolver logic for the Register and the Confluence byline. Forge calls (permission check, user names) are
// injected so this stays testable against the in-memory database.
import { z } from 'zod';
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
import { targetOf, type Visibility } from '../actions/visibility';
import { DbError, fromJson, num, placeholders, toSqlDate, type Db, type SqlParam } from '../db/db';
import { DecisionsRepo, type DecisionRow } from '../db/decisions';
import { SourcesRepo, type SourceRow } from '../db/sources';
import { log } from '../platform/log';
import { scopeMatches } from '../retrieval/scope';
import { searchDecisions } from '../retrieval/search';
import {
  HEALTHY_FROM,
  HEALTH_BANDS,
  NO_OWNER,
  UNDER_PRESSURE_BELOW,
  REGISTER_SORTS,
  healthBand,
  type HealthBand,
  type PageDecisions,
  type Person,
  type RegisterFacets,
  type RegisterPage,
  type RegisterSort,
} from './types';

export type UserNames = (accountIds: string[]) => Promise<Map<string, string>>;

const PAGE_SOURCES: SourceType[] = ['CONFLUENCE_DECISION_ITEM', 'CONFLUENCE_DACI'];
const EXCERPT = 160;
const excerpt = (s: string) => (s.length > EXCERPT ? `${s.slice(0, EXCERPT - 1).trimEnd()}…` : s);
export const firstIssue = (e: { issues: { message: string }[] }) => e.issues[0]?.message ?? 'Invalid input';
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const RegisterInput = ListDecisionsInput.extend({
  /** an owner account id, or NO_OWNER */
  owner: z.string().min(1).max(128).optional(),
  health: z.enum(HEALTH_BANDS).optional(),
  sort: z.enum(REGISTER_SORTS).default('activity'),
});
type RegisterInput = z.infer<typeof RegisterInput>;

/** Display names as the caller sees them; a failed lookup just leaves names out. */
export async function namesFor(userNames: UserNames, ids: Iterable<string | null>): Promise<(id: string) => Person> {
  const unique = [...new Set([...ids].filter((i): i is string => !!i))];
  const names = unique.length ? await userNames(unique).catch(() => new Map<string, string>()) : new Map();
  return (accountId) => ({ accountId, name: names.get(accountId) ?? null });
}

/**
 * Keeps the decisions the caller can view at least one source of, with those sources.
 * Without a visibility checker (tests, trusted callers) everything is kept.
 */
export async function visibleOnly<T extends { id: string }>(
  db: Db,
  rows: T[],
  visibility?: Visibility,
): Promise<{ rows: T[]; sources: Map<string, SourceRow[]>; hidden: number }> {
  const sources = new Map<string, SourceRow[]>();
  for (const s of await new SourcesRepo(db).listByDecisions(rows.map((r) => r.id))) {
    sources.set(s.decisionId, [...(sources.get(s.decisionId) ?? []), s]);
  }
  if (!visibility) return { rows, sources, hidden: 0 };
  const seen = await Promise.all(
    rows.map(async (r) => {
      const visible = await visibility.visibleSources(sources.get(r.id) ?? []);
      sources.set(r.id, visible);
      return visible.length > 0;
    }),
  );
  const kept = rows.filter((_, i) => seen[i]);
  return { rows: kept, sources, hidden: rows.length - kept.length };
}

/**
 * Ids of the decisions whose sources the caller can view, for aggregates over many decisions. Each distinct
 * page / work item / comment is probed once (results are cached per invocation), `concurrency` at a time.
 */
export async function visibleDecisionIds(
  db: Db,
  ids: readonly string[],
  visibility: Visibility,
  concurrency = 10,
): Promise<Set<string>> {
  const sources = await new SourcesRepo(db).listByDecisions(ids);
  const firstPerTarget = new Map<string, SourceRow>();
  for (const s of sources) {
    const t = targetOf(s);
    if (t && !firstPerTarget.has(JSON.stringify(t))) firstPerTarget.set(JSON.stringify(t), s);
  }
  const probes = [...firstPerTarget.values()];
  for (let i = 0; i < probes.length; i += concurrency) {
    await Promise.all(probes.slice(i, i + concurrency).map((s) => visibility.canSee(s)));
  }
  const visible = new Set<string>();
  for (const s of sources) if (!visible.has(s.decisionId) && (await visibility.canSee(s))) visible.add(s.decisionId);
  return visible;
}

// ---------- browse (no text query): SQL filters + keyset over the chosen sort ----------
// Each sort orders by one key then seq in the same direction, so (key, seq) is a total order for the cursor.
const SORT_KEY: Record<RegisterSort, { expr: string; desc: boolean; of: (d: DecisionRow) => string | number }> = {
  activity: { expr: 'updated_at', desc: true, of: (d) => toSqlDate(d.updatedAt) },
  newest: { expr: 'seq', desc: true, of: (d) => d.seq },
  oldest: { expr: 'seq', desc: false, of: (d) => d.seq },
  // unscored decisions sort after every scored one
  health: { expr: 'COALESCE(health_score, 1000)', desc: false, of: (d) => d.healthScore ?? 1000 },
};
const HEALTH_SQL: Record<HealthBand, string> = {
  healthy: `health_score >= ${HEALTHY_FROM}`,
  watch: `health_score >= ${UNDER_PRESSURE_BELOW} AND health_score < ${HEALTHY_FROM}`,
  pressure: `health_score < ${UNDER_PRESSURE_BELOW}`,
  unscored: 'health_score IS NULL',
};
const RegisterCursor = z.tuple([z.enum(REGISTER_SORTS), z.union([z.string().max(32), z.number()]), z.number().int()]);
type Key = { key: string | number; seq: number };
const encodeCursor = (sort: RegisterSort, k: Key) =>
  Buffer.from(JSON.stringify([sort, k.key, k.seq])).toString('base64url');
function decodeCursor(raw: string, sort: RegisterSort): Key {
  try {
    const [s, key, seq] = RegisterCursor.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    if (s === sort) return { key, seq };
  } catch {
    // reported below
  }
  throw new DbError('INVALID_CURSOR', 'The page cursor is not valid');
}

/** Ranked text search returns at most this many matches (the search engine's own cap). */
export const SEARCH_TOP = 50;
const SCAN_BATCH = 200;
const SCAN_ROUNDS = 5;
type ScopeArg = { project?: string; space?: string };

/**
 * Status, owner and health filter in SQL; project/space scope (JSON) filters in memory over at most 1,000 scanned
 * rows per page, so a sparse scope can return a short page with a cursor to continue.
 */
async function browse(db: Db, f: RegisterInput, statuses: readonly DecisionStatus[], scope: ScopeArg) {
  const { expr, desc, of } = SORT_KEY[f.sort];
  const op = desc ? '<' : '>';
  const dir = desc ? 'DESC' : 'ASC';
  const batch = scope.project || scope.space ? SCAN_BATCH : f.limit + 1;
  const repo = new DecisionsRepo(db);
  let after = f.cursor ? decodeCursor(f.cursor, f.sort) : null;
  const items: DecisionRow[] = [];
  let more = false;
  scan: for (let round = 0; round < SCAN_ROUNDS; round++) {
    const where = [`status IN (${placeholders(statuses.length)})`];
    const params: SqlParam[] = [...statuses];
    if (f.owner === NO_OWNER) where.push('owner_account_id IS NULL');
    else if (f.owner) {
      where.push('owner_account_id = ?');
      params.push(f.owner);
    }
    if (f.health) where.push(HEALTH_SQL[f.health]);
    if (after) {
      where.push(`(${expr} ${op} ? OR (${expr} = ? AND seq ${op} ?))`);
      params.push(after.key, after.key, after.seq);
    }
    const ids = (
      await db.query<{ id: unknown }>(
        `SELECT id FROM decisions WHERE ${where.join(' AND ')} ORDER BY ${expr} ${dir}, seq ${dir} LIMIT ${batch}`,
        params,
      )
    ).map((r) => String(r.id));
    const byId = new Map((await repo.getByIds(ids)).map((d) => [d.id, d]));
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) continue;
      if (items.length === f.limit) {
        more = true;
        break scan;
      }
      after = { key: of(row), seq: row.seq };
      if (scopeMatches(row.scope, scope)) items.push(row);
    }
    more = ids.length === batch; // the scan budget may run out with rows left
    if (!more) break;
  }
  return { items, nextCursor: more && after ? encodeCursor(f.sort, after) : null };
}

export async function listDecisions(
  db: Db,
  raw: unknown,
  userNames: UserNames,
  defaultSpace?: string,
  visibility?: Visibility,
): Promise<ResolverResult<RegisterPage>> {
  const parsed = RegisterInput.safeParse(raw ?? {});
  if (!parsed.success) return err('INVALID_INPUT', firstIssue(parsed.error));
  const f = parsed.data;
  const scope = { project: f.project, space: f.space ?? defaultSpace };
  const statuses = f.status?.length ? f.status : DecisionStatus.options;
  const repo = new DecisionsRepo(db);
  const q = f.query?.trim() ?? '';
  // the filters browse() applies in SQL, for the id and text paths
  const keep = (d: DecisionRow) =>
    statuses.includes(d.status) &&
    scopeMatches(d.scope, scope) &&
    (!f.owner || d.ownerAccountId === (f.owner === NO_OWNER ? null : f.owner)) &&
    (!f.health || healthBand(d.healthScore) === f.health);
  try {
    let page: { items: DecisionRow[]; nextCursor: string | null };
    let topOnly = false;
    if (DecisionRef.safeParse(q.toUpperCase()).success) {
      const d = await repo.getByRef(q.toUpperCase());
      page = { items: d && keep(d) ? [d] : [], nextCursor: null };
    } else if (q) {
      // Ranked search returns the best SEARCH_TOP hits as one page; the UI says so when there may be more.
      const hits = await searchDecisions(db, { text: q, statuses, scope, limit: SEARCH_TOP });
      const kept = hits.map((h) => h.decision).filter(keep);
      topOnly = hits.length >= SEARCH_TOP || kept.length > f.limit;
      page = { items: kept.slice(0, f.limit), nextCursor: null };
    } else {
      page = await browse(db, f, statuses, scope);
    }

    const { rows, sources, hidden } = await visibleOnly(db, page.items, visibility);
    const ids = rows.map((d) => d.id);
    const [person, open] = await Promise.all([
      namesFor(
        userNames,
        rows.map((d) => d.ownerAccountId),
      ),
      openConflictCounts(db, ids),
    ]);
    return ok({
      nextCursor: page.nextCursor,
      topOnly,
      // only when browsing: a count per text query would tell the caller which words restricted decisions use
      hidden: q ? 0 : hidden,
      items: rows.map((d) => ({
        id: d.id,
        ref: d.ref,
        title: d.title,
        statement: d.statement,
        status: d.status,
        owner: d.ownerAccountId ? person(d.ownerAccountId) : null,
        decidedAt: d.decidedAt,
        updatedAt: d.updatedAt,
        sources: (sources.get(d.id) ?? []).map((s) => ({ type: s.sourceType, url: s.url })),
        healthScore: d.healthScore,
        openConflicts: open.get(d.id) ?? 0,
      })),
    });
  } catch (e) {
    if (e instanceof DbError && e.code === 'INVALID_CURSOR') return err('INVALID_CURSOR', e.message);
    log.error('ui.list.failed', { message: message(e) });
    return err('LIST_FAILED', 'Could not load decisions.');
  }
}

export const OPEN_CONFLICT_STATES = ['OPEN', 'SUPERSEDING'] as const;

async function openConflictCounts(db: Db, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db.query<{ decision_id: unknown; n: unknown }>(
    `SELECT decision_id, COUNT(*) AS n FROM conflicts WHERE verdict = ? AND state IN (?, ?) AND decision_id IN (${placeholders(ids.length)}) GROUP BY decision_id`,
    ['CONFLICT', ...OPEN_CONFLICT_STATES, ...ids],
  );
  return new Map(rows.map((r) => [String(r.decision_id), num(r.n)]));
}

const FACET_SCAN = 500;
const MAX_OWNERS = 200;

/** Projects, spaces and owners of the decisions the caller can view, for the filter menus. */
export async function registerFacets(
  db: Db,
  userNames: UserNames,
  visibility: Visibility,
): Promise<ResolverResult<RegisterFacets>> {
  try {
    // shortcut: options come from the 500 most recently active decisions; a value seen only in older ones can
    // still be typed into the URL. Precompute per-space facets if registers grow far beyond that.
    const all = await db.query<{ id: unknown; scope: unknown; owner_account_id: unknown }>(
      `SELECT id, scope, owner_account_id FROM decisions ORDER BY updated_at DESC LIMIT ${FACET_SCAN}`,
    );
    const visible = await visibleDecisionIds(
      db,
      all.map((r) => String(r.id)),
      visibility,
    );
    const rows = all.filter((r) => visible.has(String(r.id)));
    const projects = new Set<string>();
    const spaces = new Set<string>();
    const owners = new Set<string>();
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    for (const r of rows) {
      const scope = (fromJson(r.scope) ?? {}) as { projects?: unknown; spaces?: unknown };
      strings(scope.projects).forEach((p) => projects.add(p));
      strings(scope.spaces).forEach((s) => spaces.add(s));
      if (r.owner_account_id != null && owners.size < MAX_OWNERS) owners.add(String(r.owner_account_id));
    }
    const person = await namesFor(userNames, owners);
    const sorted = (xs: Set<string>) => [...xs].sort((a, b) => a.localeCompare(b));
    // named owners first, alphabetically; unnamed ones keep a stable order after them
    const byName = (a: Person, b: Person) =>
      a.name && b.name ? a.name.localeCompare(b.name) : a.name ? -1 : b.name ? 1 : 0;
    return ok({ projects: sorted(projects), spaces: sorted(spaces), owners: [...owners].map(person).sort(byName) });
  } catch (e) {
    log.error('ui.facets.failed', { message: message(e) });
    return err('FACETS_FAILED', 'Could not load the filter options.');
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
    log.error('ui.page.failed', { pageId, message: message(e) });
    return err('PAGE_DECISIONS_FAILED', 'Could not load the decisions on this page.');
  }
}

/** Byline title for the page, e.g. "2 decisions captured". Counts only; no decision content. */
export async function pageDecisionCount(db: Db, pageId: string): Promise<number> {
  const sources = await new SourcesRepo(db).listByProductRef(pageId, PAGE_SOURCES);
  return new Set(sources.map((s) => s.decisionId)).size;
}
