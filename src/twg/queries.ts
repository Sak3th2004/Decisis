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

// Field names from the Teamwork Graph object-type reference (JiraWorkItem, AtlassianGoal, ExternalPullRequest,
// ExternalDeployment); arguments from the curated-query reference.
/** Open and closed Jira work items assigned to a user; `userId` is a user ARI. */
export const USER_WORK_ITEMS = `query OP($userId: ID!, $first: Int, $after: String) {
  atlassianUserAssignedJiraWorkItems(userId: $userId, first: $first, after: $after) {
    edges { node { __typename ... on JiraWorkItem { id key summary webUrl status { statusCategory { key } } } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

export type WorkItemNode = {
  __typename: string;
  id?: string;
  key?: string | null;
  summary?: string | null;
  webUrl?: string | null;
  status?: { statusCategory?: { key?: string | null } | null } | null;
};

const fromWorkItem = (field: string, fragment: string) => `query OP($id: ID!, $first: Int, $after: String) {
  ${field}(id: $id, first: $first, after: $after) {
    edges { node { __typename ${fragment} } }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** Goals a work item contributes to; `id` is the work item ARI. */
export const WORK_ITEM_GOALS = fromWorkItem('jiraWorkItemGoals', '... on AtlassianGoal { id name url }');
/** Pull requests linked to a work item; `id` is the work item ARI. */
export const WORK_ITEM_PULL_REQUESTS = fromWorkItem(
  'jiraWorkItemLinkedExternalPullRequests',
  '... on ExternalPullRequest { id displayName url status }',
);
/** Deployments linked to a work item; `id` is the work item ARI. */
export const WORK_ITEM_DEPLOYMENTS = fromWorkItem(
  'jiraWorkItemLinkedExternalDeployments',
  '... on ExternalDeployment { id displayName url state }',
);

/** Any of the goal / pull request / deployment nodes above. */
export type LinkedNode = {
  __typename: string;
  id?: string;
  name?: string | null;
  displayName?: string | null;
  url?: string | null;
  status?: string | null;
  state?: string | null;
};
