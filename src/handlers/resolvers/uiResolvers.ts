import Resolver from '@forge/resolver';
import { userAri } from '../../twg/client';
import { twgAsUser } from '../../twg/forge';
import { USER_TEAMS, type TeamNode } from '../../twg/queries';
import { log } from '../../platform/log';

const resolver = new Resolver();

// Admin onboarding check: can this user read their teams from Teamwork Graph?
resolver.define('getTeamworkGraphStatus', async ({ context }) => {
  const accountId: unknown = context.accountId;
  if (typeof accountId !== 'string' || !accountId)
    return { ok: false, error: { code: 'NO_USER', message: 'No user context.' } };
  const started = Date.now();
  const r = await twgAsUser().all<TeamNode>('userTeams', 'atlassianUserInTeams', USER_TEAMS, {
    userId: userAri(accountId),
  });
  const teams = r.nodes.filter((n) => n.__typename === 'AtlassianTeam').map((n) => n.displayName ?? '');
  log.info('twg.check', { teams: teams.length, complete: r.complete, ms: Date.now() - started });
  return { ok: true, data: { teams, complete: r.complete, notes: r.notes } };
});

export const uiResolver = resolver.getDefinitions();
