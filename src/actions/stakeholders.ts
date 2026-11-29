// decision-stakeholders: who to ask about a decision, from Teamwork Graph as the calling user.
// Owner (stored) + source page owners/contributors + the owner's teams and their members.
import type { DecisionStakeholdersOutput } from '../contracts';
import { userAri } from '../twg/client';
import { PAGE_CONTRIBUTORS, PAGE_OWNERS, TEAM_MEMBERS, USER_TEAMS, type TeamNode, type UserNode } from '../twg/queries';
import { isError, loadVisible, type ActionContext } from './decisions';
import { CALL_TIMEOUT_MS, MAX_ITEMS, withTimeout, type ActionError } from './limits';

const MAX_PAGES = 2;
const MAX_TEAMS = 3;
const MAX_MEMBERS = 10;

export const EMPTY_TWG_NOTE =
  'Teamwork Graph returned no people or teams for this decision. Possible causes: the app has not been granted the Teamwork Graph scopes yet (read:graph:page:confluence, read:graph:user:atlassian, read:graph:team:atlassian), the source page has no owner or contributor data in Teamwork Graph yet, the owner is not in any Atlassian team, or you cannot view those records. Ask the decision owner if one is listed.';
const TIMEOUT_NOTE = 'Teamwork Graph did not answer in time, so some people may be missing.';

/** Confluence page ARI: ari:cloud:confluence:{siteId}:page/{pageId} (Teamwork Graph "Understanding ARIs"). */
const pageAri = (cloudId: string, pageId: string) => `ari:cloud:confluence:${cloudId}:page/${pageId}`;

type Person = { accountId: string; name?: string };
function people(nodes: UserNode[]): Person[] {
  const out = new Map<string, Person>();
  for (const n of nodes) {
    if (n.__typename !== 'AtlassianUser' || !n.accountId || out.has(n.accountId)) continue;
    out.set(n.accountId, n.name ? { accountId: n.accountId, name: n.name } : { accountId: n.accountId });
  }
  return [...out.values()];
}

export async function stakeholdersAction(
  input: { decisionId: string },
  ctx: ActionContext,
): Promise<DecisionStakeholdersOutput | ActionError> {
  const loaded = await loadVisible(ctx, input.decisionId);
  if (isError(loaded)) return loaded;
  const { record, sources } = loaded;
  const notes: string[] = [];
  const twg = ctx.twg();
  const run = <N>(op: string, field: string, query: string, vars: Record<string, unknown>) =>
    withTimeout(twg.all<N>(op, field, query, vars, 1), CALL_TIMEOUT_MS, {
      nodes: [] as N[],
      complete: false,
      notes: [TIMEOUT_NOTE],
    });

  const pageIds = [
    ...new Set(sources.filter((s) => s.sourceType.startsWith('CONFLUENCE_')).map((s) => s.productRef)),
  ].slice(0, MAX_PAGES);
  if (pageIds.length === 0)
    notes.push('No Confluence source page you can view, so page owners and contributors are not listed.');
  else if (!ctx.cloudId)
    notes.push('Page owners and contributors could not be looked up because the request had no site id.');
  const pages = ctx.cloudId ? pageIds.map((id) => ({ id: pageAri(ctx.cloudId!, id) })) : [];
  if (!record.ownerAccountId) notes.push('This decision has no recorded owner, so owner teams are not listed.');

  const [owners, contributors, teams] = await Promise.all([
    Promise.all(pages.map((v) => run<UserNode>('pageOwners', 'confluencePageOwners', PAGE_OWNERS, v))),
    Promise.all(
      pages.map((v) => run<UserNode>('pageContributors', 'confluencePageContributors', PAGE_CONTRIBUTORS, v)),
    ),
    record.ownerAccountId
      ? run<TeamNode>('userTeams', 'atlassianUserInTeams', USER_TEAMS, { userId: userAri(record.ownerAccountId) })
      : null,
  ]);
  const teamNodes = (teams?.nodes ?? []).filter((t) => t.__typename === 'AtlassianTeam' && t.id).slice(0, MAX_TEAMS);
  const members = await Promise.all(
    teamNodes.map((t) => run<UserNode>('teamMembers', 'atlassianTeamMembers', TEAM_MEMBERS, { teamAri: t.id })),
  );
  for (const r of [...owners, ...contributors, ...(teams ? [teams] : []), ...members]) notes.push(...r.notes);

  const pageOwners = people(owners.flatMap((r) => r.nodes)).slice(0, MAX_ITEMS);
  const pageContributors = people(contributors.flatMap((r) => r.nodes)).slice(0, MAX_ITEMS);
  const teamList = teamNodes.map((t, i) => ({
    name: t.displayName || 'Unnamed team',
    members: people(members[i]?.nodes ?? []).slice(0, MAX_MEMBERS),
  }));
  if ((teams?.nodes.length ?? 0) > teamNodes.length) notes.push(`Showing ${teamNodes.length} of the owner's teams.`);
  if (!pageOwners.length && !pageContributors.length && !teamList.length) notes.push(EMPTY_TWG_NOTE);

  const known = [...pageOwners, ...pageContributors, ...teamList.flatMap((t) => t.members)];
  const ownerName = known.find((p) => p.accountId === record.ownerAccountId)?.name;
  return {
    owner: record.ownerAccountId
      ? { accountId: record.ownerAccountId, ...(ownerName ? { name: ownerName } : {}) }
      : null,
    pageOwners,
    contributors: pageContributors,
    teams: teamList,
    notes: [...new Set([...notes, ...ctx.visibility.notes()])],
  };
}
