// Curated Teamwork Graph queries. `OP` is replaced with the prefixed operation name by the client.

export const USER_TEAMS = `query OP($userId: ID!, $first: Int, $after: String) {
  atlassianUserInTeams(userId: $userId, first: $first, after: $after) {
    edges { node { __typename ... on AtlassianTeam { id displayName } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

export type TeamNode = { __typename: string; id?: string; displayName?: string };

// Arguments and fields verified against the Teamwork Graph curated-query reference and the AtlassianUser type.
const usersOf = (field: string, arg: string) => `query OP($${arg}: ID!, $first: Int, $after: String) {
  ${field}(${arg}: $${arg}, first: $first, after: $after) {
    edges { node { __typename ... on AtlassianUser { id accountId name } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** Users who own a Confluence page; `id` is the page ARI. */
export const PAGE_OWNERS = usersOf('confluencePageOwners', 'id');
/** Users who contributed to a Confluence page; `id` is the page ARI. */
export const PAGE_CONTRIBUTORS = usersOf('confluencePageContributors', 'id');
/** Members of a team; `teamAri` is an AtlassianTeam node id read from another response. */
export const TEAM_MEMBERS = usersOf('atlassianTeamMembers', 'teamAri');

export type UserNode = { __typename: string; id?: string; accountId?: string; name?: string | null };
