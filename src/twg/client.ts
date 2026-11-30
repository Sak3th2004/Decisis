// Teamwork Graph client: curated queries only, user context only. Never throws to callers.

export type TwgRequest = (
  query: string,
  variables: Record<string, unknown>,
  operationName: string,
) => Promise<{ status: number; json(): Promise<unknown> }>;

export type TwgResult<T> = { ok: true; data: T; notes: string[] } | { ok: false; error: string; notes: string[] };

type GraphQLBody = { data?: unknown; errors?: { message?: string; extensions?: { classification?: string } }[] };

const PREFIX = 'precdnt_';
const TRANSIENT = /RATE_LIMIT|THROTTL|\b429\b|\b50[234]\b/i;
export const PARTIAL_NOTE = 'Teamwork Graph data may be incomplete.';

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createTwg(request: TwgRequest, sleep: (ms: number) => Promise<void> = defaultSleep) {
  /** Runs one curated query. `queryText` must declare `query OP(...)`; OP is replaced by the prefixed name. */
  async function query<T>(op: string, queryText: string, variables: Record<string, unknown>): Promise<TwgResult<T>> {
    const operationName = `${PREFIX}${op}`;
    if (!/^[a-z]{3,}_[A-Za-z]{4,}$/.test(operationName) || operationName.length > 100) {
      return { ok: false, error: 'bad-operation-name', notes: [] };
    }
    const text = queryText.replace(/\bquery\s+OP\b/, `query ${operationName}`);

    for (let attempt = 0; ; attempt++) {
      let status = 0;
      let body: GraphQLBody | null;
      try {
        const res = await request(text, variables, operationName);
        status = res.status;
        body = (await res.json().catch(() => null)) as GraphQLBody | null;
      } catch (e) {
        body = { errors: [{ message: e instanceof Error ? e.message : String(e) }] };
      }
      const err = body?.errors?.[0];
      // HTTP 200 counts as success only with data and no errors.
      if (!err && status < 400 && body?.data) return { ok: true, data: body.data as T, notes: [] };
      const reason = err ? `${err.extensions?.classification ?? 'error'}: ${err.message ?? ''}` : `http-${status}`;
      if (attempt < 3 && TRANSIENT.test(`${reason} ${status}`)) {
        await sleep(Math.min(1200, 200 * 2 ** attempt) + Math.random() * 250);
        continue;
      }
      return { ok: false, error: reason, notes: [PARTIAL_NOTE] };
    }
  }

  /** Follows a connection field's pageInfo until hasNextPage is false or maxPages is reached. */
  async function all<N>(
    op: string,
    field: string,
    queryText: string,
    variables: Record<string, unknown>,
    maxPages = 4,
  ): Promise<{ nodes: N[]; complete: boolean; notes: string[] }> {
    const nodes: N[] = [];
    let after: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const r: TwgResult<Record<string, Connection<N> | undefined>> = await query(op, queryText, {
        ...variables,
        first: 25,
        after,
      });
      if (!r.ok) return { nodes, complete: false, notes: r.notes };
      const conn: Connection<N> | undefined = r.data[field];
      for (const e of conn?.edges ?? []) if (e?.node) nodes.push(e.node);
      // Short pages can still have more: rely on the flag, never on the row count.
      if (!conn?.pageInfo?.hasNextPage) return { nodes, complete: true, notes: [] };
      after = conn.pageInfo.endCursor ?? null;
    }
    return { nodes, complete: false, notes: ['Teamwork Graph results were truncated.'] };
  }

  return { query, all };
}

type Connection<N> = {
  edges?: ({ node?: N } | null)[];
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
};

export const userAri = (accountId: string) => `ari:cloud:identity::user/${accountId}`;
/** Confluence page ARI: ari:cloud:confluence:{siteId}:page/{pageId} (Teamwork Graph "Understanding ARIs"). */
export const pageAri = (cloudId: string, pageId: string) => `ari:cloud:confluence:${cloudId}:page/${pageId}`;
/** Jira work item ARI from the numeric issue id: ari:cloud:jira:{siteId}:issue/{issueId} (same page). */
export const issueAri = (cloudId: string, issueId: string) => `ari:cloud:jira:${cloudId}:issue/${issueId}`;
