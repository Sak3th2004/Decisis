// Recorded-shape Teamwork Graph replies (curated-query connections) and a scripted request for createTwg.
import { createTwg, type TwgRequest } from '../../src/twg/client';

export type Reply = { status: number; body: unknown };

/** A connection page as the gateway returns it: { data: { <field>: { edges, pageInfo } } }. */
export const connection = (field: string, nodes: unknown[], hasNextPage = false): Reply => ({
  status: 200,
  body: {
    data: {
      [field]: {
        edges: nodes.map((node) => ({ node })),
        pageInfo: { hasNextPage, endCursor: hasNextPage ? 'cursor-1' : null },
      },
    },
  },
});

/** HTTP 200 carrying a DataFetchingException (missing scope or failed resolver). */
export const dataFetchingError: Reply = {
  status: 200,
  body: {
    data: null,
    errors: [{ message: 'Failed to fetch', extensions: { classification: 'DataFetchingException' } }],
  },
};

export const rateLimited: Reply = {
  status: 429,
  body: { errors: [{ message: 'Too many requests', extensions: { classification: 'RATE_LIMITED' } }] },
};

export const user = (accountId: string, name: string) => ({
  __typename: 'AtlassianUser',
  id: `ari:cloud:identity::user/${accountId}`,
  accountId,
  name,
});

/**
 * Replies by prefixed operation name. An array is consumed one reply per call (the last one repeats);
 * operations without a reply get an empty successful response.
 */
export function scriptedTwg(replies: Record<string, Reply | Reply[]>) {
  const calls: { op: string; vars: Record<string, unknown>; query: string }[] = [];
  const request: TwgRequest = async (query, vars, op) => {
    calls.push({ op, vars, query });
    const r = replies[op];
    const reply = Array.isArray(r) ? (r.length > 1 ? r.shift()! : r[0]!) : (r ?? { status: 200, body: { data: {} } });
    return { status: reply.status, json: async () => reply.body };
  };
  return { calls, twg: createTwg(request, async () => {}) };
}
