import { describe, expect, it } from 'vitest';
import { createTwg, PARTIAL_NOTE, type TwgRequest } from '../../../src/twg/client';

type Reply = { status: number; body: unknown } | Error;

function fake(replies: Reply[]) {
  const calls: { query: string; vars: Record<string, unknown>; op: string }[] = [];
  const request: TwgRequest = async (query, vars, op) => {
    calls.push({ query, vars, op });
    const r = replies.shift();
    if (!r) throw new Error('no more replies');
    if (r instanceof Error) throw r;
    return { status: r.status, json: async () => r.body };
  };
  return { calls, twg: createTwg(request, async () => {}) };
}

const Q = 'query OP($userId: ID!) { atlassianUserInTeams(userId: $userId) { edges { node { id } } } }';

describe('twg.query', () => {
  it('prefixes the operation name in the query text and the request', async () => {
    const { calls, twg } = fake([{ status: 200, body: { data: { x: 1 } } }]);
    const r = await twg.query('userTeams', Q, {});
    expect(r).toEqual({ ok: true, data: { x: 1 }, notes: [] });
    expect(calls[0]?.op).toBe('precdnt_userTeams');
    expect(calls[0]?.query.startsWith('query precdnt_userTeams(')).toBe(true);
  });

  it('treats HTTP 200 with errors as a failure', async () => {
    const { twg } = fake([
      {
        status: 200,
        body: { data: null, errors: [{ message: 'bad op', extensions: { classification: 'DataFetchingException' } }] },
      },
    ]);
    const r = await twg.query('userTeams', Q, {});
    expect(r).toEqual({ ok: false, error: 'DataFetchingException: bad op', notes: [PARTIAL_NOTE] });
  });

  it('treats HTTP 200 without data as a failure', async () => {
    const { twg } = fake([{ status: 200, body: {} }]);
    expect((await twg.query('userTeams', Q, {})).ok).toBe(false);
  });

  it('retries rate limits, then succeeds', async () => {
    const { calls, twg } = fake([
      { status: 429, body: {} },
      { status: 200, body: { errors: [{ message: 'RATE_LIMITED' }] } },
      { status: 200, body: { data: { ok: true } } },
    ]);
    expect((await twg.query('userTeams', Q, {})).ok).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it('gives up after 3 retries', async () => {
    const { calls, twg } = fake(Array.from({ length: 5 }, () => ({ status: 503, body: {} })));
    expect((await twg.query('userTeams', Q, {})).ok).toBe(false);
    expect(calls).toHaveLength(4);
  });

  it('does not retry permanent errors and never throws', async () => {
    const { calls, twg } = fake([new Error('NEEDS_AUTHENTICATION_ERR')]);
    const r = await twg.query('userTeams', Q, {});
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('rejects operation names that the gateway would refuse', async () => {
    const { calls, twg } = fake([]);
    expect(await twg.query('ab', Q, {})).toEqual({ ok: false, error: 'bad-operation-name', notes: [] });
    expect(calls).toHaveLength(0);
  });
});

describe('twg.all', () => {
  const page = (ids: string[], hasNextPage: boolean, endCursor: string | null = null) => ({
    status: 200,
    body: { data: { teams: { edges: ids.map((id) => ({ node: { id } })), pageInfo: { hasNextPage, endCursor } } } },
  });

  it('follows hasNextPage even when a page is short', async () => {
    const { calls, twg } = fake([page(['a'], true, 'c1'), page(['b', 'c'], false)]);
    const r = await twg.all<{ id: string }>('userTeams', 'teams', Q, { userId: 'u' });
    expect(r).toEqual({ nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], complete: true, notes: [] });
    expect(calls[1]?.vars).toMatchObject({ userId: 'u', first: 25, after: 'c1' });
  });

  it('stops at maxPages and says the result is truncated', async () => {
    const { twg } = fake([page(['a'], true, 'c1'), page(['b'], true, 'c2')]);
    const r = await twg.all('userTeams', 'teams', Q, {}, 2);
    expect(r.complete).toBe(false);
    expect(r.notes).toEqual(['Teamwork Graph results were truncated.']);
  });

  it('keeps rows already fetched when a later page fails', async () => {
    const { twg } = fake([page(['a'], true, 'c1'), { status: 200, body: { errors: [{ message: 'boom' }] } }]);
    const r = await twg.all('userTeams', 'teams', Q, {});
    expect(r).toEqual({ nodes: [{ id: 'a' }], complete: false, notes: [PARTIAL_NOTE] });
  });
});
