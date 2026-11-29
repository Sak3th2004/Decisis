// Curated Teamwork Graph queries. `OP` is replaced with the prefixed operation name by the client.

export const USER_TEAMS = `query OP($userId: ID!, $first: Int, $after: String) {
  atlassianUserInTeams(userId: $userId, first: $first, after: $after) {
    edges { node { __typename ... on AtlassianTeam { id displayName } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

export type TeamNode = { __typename: string; id?: string; displayName?: string };
