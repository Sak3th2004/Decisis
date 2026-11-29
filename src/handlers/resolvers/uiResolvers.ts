import Resolver from '@forge/resolver';
import { migrationStatus } from '../../db/migrate';
import { chatJson, usageToday } from '../../intelligence/llm';
import { log } from '../../platform/log';
import { userAri } from '../../twg/client';
import { twgAsUser } from '../../twg/forge';
import { USER_TEAMS, type TeamNode } from '../../twg/queries';

const resolver = new Resolver();
const fail = (code: string, message: string) => ({ ok: false as const, error: { code, message } });

// Admin onboarding check: can this user read their teams from Teamwork Graph?
resolver.define('getTeamworkGraphStatus', async ({ context }) => {
  const accountId: unknown = context.accountId;
  if (typeof accountId !== 'string' || !accountId) return fail('NO_USER', 'No user context.');
  const started = Date.now();
  const r = await twgAsUser().all<TeamNode>('userTeams', 'atlassianUserInTeams', USER_TEAMS, {
    userId: userAri(accountId),
  });
  const teams = r.nodes.filter((n) => n.__typename === 'AtlassianTeam').map((n) => n.displayName ?? '');
  log.info('twg.check', { teams: teams.length, complete: r.complete, ms: Date.now() - started });
  return { ok: true, data: { teams, complete: r.complete, notes: r.notes } };
});

// Admin diagnostics: database schema state and today's AI usage.
resolver.define('getDiagnostics', async () => {
  try {
    const [db, usage] = await Promise.all([migrationStatus(), usageToday().catch(() => null)]);
    return { ok: true, data: { db, usage } };
  } catch (e) {
    log.error('diagnostics.failed', { message: e instanceof Error ? e.message : String(e) });
    return fail('DIAGNOSTICS_FAILED', 'Could not read the database status.');
  }
});

// Admin "Check AI" button: one tiny JSON round trip on the Haiku tier, usage recorded in llm_usage.
resolver.define('runAiCheck', async () => {
  try {
    const r = await chatJson(
      'health',
      'haiku',
      'You are a health check. Reply with exactly one JSON object and nothing else.',
      'Return {"status":"ok"}',
      20,
    );
    const parsed = (() => {
      try {
        return JSON.parse(r.text.replace(/```(?:json)?/gi, '').trim()) as { status?: string };
      } catch {
        return null;
      }
    })();
    return {
      ok: true,
      data: { model: r.model, json: parsed?.status === 'ok', inputTokens: r.inputTokens, outputTokens: r.outputTokens },
    };
  } catch (e) {
    log.error('llm.check.failed', { message: e instanceof Error ? e.message : String(e) });
    return fail('AI_UNAVAILABLE', 'Forge LLMs could not be reached. Precedent will work in deterministic mode.');
  }
});

export const uiResolver = resolver.getDefinitions();
