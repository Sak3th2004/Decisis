import api, { getAppContext, route } from '@forge/api';
import Resolver from '@forge/resolver';
import { forgeDb } from '../../db/forgeDb';
import { migrationStatus } from '../../db/migrate';
import { S } from '../../frontend/strings';
import { toPlainText, type AdfNode } from '../../capture/adf/decisions';
import { budget, canAfford, chatJson, enrichDecision, spend, usageToday } from '../../intelligence/llm';
import { log } from '../../platform/log';
import { userAri } from '../../twg/client';
import { twgAsUser } from '../../twg/forge';
import { USER_TEAMS, type TeamNode } from '../../twg/queries';
import { listDecisions, pageDecisionCount, pageDecisions, registerFacets } from '../../ui-api/decisions';
import { getDashboard } from '../../ui-api/dashboard';
import { decisionDetail } from '../../ui-api/detail';
import { healthOf } from '../../domain/health';
import { contradictionsFor } from '../../guard/radar';
import { createVisibility, type Visibility } from '../../actions/visibility';
import { SourcesRepo } from '../../db/sources';
import { probe, readIssue } from '../actions/router';
import { myWorkDecisions } from '../../actions/mywork';
import { CALL_TIMEOUT_MS, withTimeout } from '../../actions/limits';
import { getImpactGraph } from '../../ui-api/impact';
import { getIssueGuard, recheckIssue, resolveConflict, type IssueView, type JiraAccess } from '../../ui-api/guard';
import { recordDecision } from '../../ui-api/record';
import { changeDecisionStatus, supersedeDecision } from '../../ui-api/lifecycle';
import { enqueueGuard } from '../../guard/queue';
import { jiraBaseUrl } from '../consumers/captureConsumer';
import { guardDeps } from './guardWiring';
import { adminAllowed } from '../../ui-api/admin';
import { getSettings, saveSettings } from '../../platform/settings';
import { kvGet, kvSet } from '../../platform/kvs';
import { effectiveCapMicros } from '../../intelligence/spend';
import { developerCapUsd, parseBackfillKey, validateSettingsForm, type SettingsForm } from '../../ui-api/adminSettings';
import { PURGE_CONFIRM_WORD, PURGE_STATUS_KEY, PurgeStatus, purgeRunning } from '../../ui-api/purge';
import { getBackfillStatus, startBackfill } from '../consumers/backfillConsumer';
import { maintenanceQueue } from '../triggers/lifecycle';

const resolver = new Resolver();
const fail = (code: string, message: string) => ({ ok: false as const, error: { code, message } });

type ResolverRequest = {
  payload: unknown;
  context: { moduleKey?: unknown; accountId?: unknown; [k: string]: unknown };
};
/** Wraps an admin resolver: admin page + Jira administrator only (see src/ui-api/admin.ts). */
const adminOnly =
  <T>(fn: (req: ResolverRequest) => Promise<T>) =>
  async (req: ResolverRequest) =>
    (await adminAllowed(req.context, isJiraAdmin))
      ? fn(req)
      : fail('NOT_ALLOWED', 'Only Jira administrators can do this.');

// Admin onboarding check: can this user read their teams from Teamwork Graph?
resolver.define(
  'getTeamworkGraphStatus',
  adminOnly(async ({ context }) => {
    const accountId: unknown = context.accountId;
    if (typeof accountId !== 'string' || !accountId) return fail('NO_USER', 'No user context.');
    const started = Date.now();
    const r = await twgAsUser().all<TeamNode>('userTeams', 'atlassianUserInTeams', USER_TEAMS, {
      userId: userAri(accountId),
    });
    const teams = r.nodes.filter((n) => n.__typename === 'AtlassianTeam').map((n) => n.displayName ?? '');
    log.info('twg.check', { teams: teams.length, complete: r.complete, ms: Date.now() - started });
    return { ok: true, data: { teams, complete: r.complete, notes: r.notes } };
  }),
);

// Admin diagnostics: database schema state and today's AI usage.
resolver.define(
  'getDiagnostics',
  adminOnly(async () => {
    try {
      const [db, usage, spent] = await Promise.all([
        migrationStatus(),
        usageToday().catch(() => null),
        spend.status().catch(() => null),
      ]);
      return { ok: true, data: { db, usage, spend: spent } };
    } catch (e) {
      log.error('diagnostics.failed', { message: e instanceof Error ? e.message : String(e) });
      return fail('DIAGNOSTICS_FAILED', 'Could not read the database status.');
    }
  }),
);

// Admin "Check AI" button: one tiny JSON round trip on the Haiku tier (about $0.0001), within the spend cap.
resolver.define(
  'runAiCheck',
  adminOnly(async () => {
    const system = 'You are a health check. Reply with exactly one JSON object and nothing else.';
    const user = 'Return {"status":"ok"}';
    try {
      // Same spend cap and daily budget as every other AI call.
      if (!(await canAfford('haiku', system + user, 20)))
        return fail(
          'AI_CAP_REACHED',
          'The AI spend cap for this site is reached. Precedent runs in deterministic mode.',
        );
      const r = await chatJson('health', 'haiku', system, user, 20);
      const parsed = (() => {
        try {
          return JSON.parse(r.text.replace(/```(?:json)?/gi, '').trim()) as { status?: string };
        } catch {
          return null;
        }
      })();
      return {
        ok: true,
        data: {
          model: r.model,
          json: parsed?.status === 'ok',
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
        },
      };
    } catch (e) {
      log.error('llm.check.failed', { message: e instanceof Error ? e.message : String(e) });
      return fail('AI_UNAVAILABLE', 'Forge LLMs could not be reached. Precedent will work in deterministic mode.');
    }
  }),
);

// Display names for owners, as the caller sees them. Failure just leaves names out.
async function userNames(accountIds: string[]): Promise<Map<string, string>> {
  const params = new URLSearchParams({ maxResults: String(accountIds.length) });
  for (const id of accountIds) params.append('accountId', id);
  const res = await api.asUser().requestJira(route`/rest/api/3/user/bulk?${params}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    log.warn('ui.users.failed', { status: res.status });
    return new Map();
  }
  const body = (await res.json()) as { values?: { accountId: string; displayName?: string }[] };
  return new Map((body.values ?? []).flatMap((u) => (u.displayName ? [[u.accountId, u.displayName] as const] : [])));
}

// Permission check before showing anything sourced from a page: the caller must be able to read it.
async function canViewPage(pageId: string): Promise<boolean> {
  const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok && res.status !== 403 && res.status !== 404) log.warn('ui.page.check', { pageId, status: res.status });
  return res.ok;
}

// Site-relative URL of the Jira global page (Register); Confluence and Jira share the site host.
const registerPath = () => {
  const { appAri, environmentAri } = getAppContext();
  return `/jira/apps/${appAri.appId}/${environmentAri.environmentId}`;
};

resolver.define('listDecisions', ({ payload, context }) => {
  // the Confluence macro shows the decisions of the space it sits in
  const space: unknown = context.extension?.space?.key;
  return listDecisions(
    forgeDb,
    payload,
    userNames,
    typeof space === 'string' ? space : undefined,
    createVisibility(probe),
  );
});

resolver.define('getRegisterFacets', () => registerFacets(forgeDb, userNames, createVisibility(probe)));

// Jira administrator, asked as the caller (may manage any decision they can view).
async function isJiraAdmin(): Promise<boolean> {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return false;
  const body = (await res.json()) as { permissions?: { ADMINISTER?: { havePermission?: boolean } } };
  return body.permissions?.ADMINISTER?.havePermission === true;
}

// The impact graph loads separately (getImpactGraph) so Teamwork Graph latency never holds up the page.
resolver.define('getDecisionDetail', ({ payload, context }) =>
  decisionDetail(forgeDb, payload, {
    visibility: createVisibility(probe),
    userNames,
    health: (db, id) => healthOf(db, id),
    contradictions: contradictionsFor,
    manager: { accountId: context.accountId, isAdmin: isJiraAdmin },
  }),
);

const lifecycleEnv = () => ({ visibility: createVisibility(probe), isAdmin: isJiraAdmin, enqueueGuard });
resolver.define('changeDecisionStatus', ({ payload, context }) =>
  changeDecisionStatus(forgeDb, payload, context.accountId, lifecycleEnv()),
);
resolver.define('supersedeDecision', ({ payload, context }) =>
  supersedeDecision(forgeDb, payload, context.accountId, lifecycleEnv()),
);

resolver.define('getDashboard', () =>
  getDashboard(forgeDb, { visibility: createVisibility(probe), spend: () => spend.status() }),
);

resolver.define('getPageDecisions', ({ payload }) => pageDecisions(forgeDb, payload, canViewPage, registerPath()));

// ---------- Jira issue panel ----------
// Both calls run as the user, so Jira's own permissions decide what the panel may show or change.
const jira: JiraAccess = {
  async readIssue(issueKey): Promise<IssueView | null> {
    const site = jiraBaseUrl(); // in parallel with the read
    site.catch(() => undefined); // awaited below only when the read succeeds
    const res = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,updated`, {
        headers: { Accept: 'application/json' },
      });
    if (!res.ok) {
      if (res.status !== 403 && res.status !== 404) log.warn('ui.issue.read', { issueKey, status: res.status });
      return null;
    }
    const body = (await res.json()) as {
      fields?: { summary?: string; description?: AdfNode | null; updated?: string };
    };
    const f = body.fields ?? {};
    return {
      text: [f.summary ?? '', f.description ? toPlainText(f.description) : ''].join('\n').trim(),
      updated: f.updated ?? '',
      url: `${await site}/browse/${issueKey}`,
    };
  },
  async canEditIssue(issueKey) {
    const res = await api
      .asUser()
      .requestJira(route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=EDIT_ISSUES`, {
        headers: { Accept: 'application/json' },
      });
    if (!res.ok) return false;
    const body = (await res.json()) as { permissions?: { EDIT_ISSUES?: { havePermission?: boolean } } };
    return body.permissions?.EDIT_ISSUES?.havePermission === true;
  },
};
const aiLimited = async () => (await spend.status()).exhausted || (await budget.isExhausted());

// Per-invocation visibility cache: one probe per source or work item, asked as the caller.
const canSeeDecision = (visibility: Visibility) => {
  const sources = new SourcesRepo(forgeDb);
  return async (decisionId: string) =>
    (await visibility.visibleSources(await sources.listByDecisions([decisionId]))).length > 0;
};

resolver.define('getIssueGuard', ({ payload }) => {
  const visibility = createVisibility(probe);
  return getIssueGuard(forgeDb, payload, guardDeps, jira, {
    registerPath: registerPath(),
    aiLimited,
    canSeeDecision: canSeeDecision(visibility),
    canViewIssue: visibility.canSeeIssue,
  });
});
resolver.define('resolveConflict', ({ payload, context }) =>
  resolveConflict(forgeDb, payload, context.accountId, guardDeps, jira),
);
resolver.define('recheckIssue', ({ payload }) => recheckIssue(payload, guardDeps, jira));
resolver.define('recordDecision', ({ payload, context }) =>
  recordDecision(forgeDb, payload, context.accountId, jira, enrichDecision, registerPath()),
);

// ---------- Impact graph and "decisions for my work" (Teamwork Graph and product reads as the user) ----------
const cloudIdOf = (context: { cloudId?: unknown }) =>
  typeof context.cloudId === 'string' && context.cloudId ? context.cloudId : null;

async function pageTitle(pageId: string): Promise<string | null> {
  const res = await withTimeout(
    api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, { headers: { Accept: 'application/json' } }),
    CALL_TIMEOUT_MS,
    null,
  );
  if (!res?.ok) return null;
  return ((await res.json()) as { title?: string }).title ?? null;
}

async function readWorkItem(issueKey: string, site: () => Promise<string>) {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return null;
  const body = (await res.json()) as { id?: string; fields?: { summary?: string } };
  if (!body.id) return null;
  return { id: body.id, summary: body.fields?.summary ?? '', url: `${await site()}/browse/${issueKey}` };
}

resolver.define('getImpactGraph', ({ payload, context }) => {
  let base: Promise<string> | undefined; // looked up once per request, only when a work item is shown
  const site = () => (base ??= jiraBaseUrl());
  return getImpactGraph(
    {
      db: forgeDb,
      visibility: createVisibility(probe),
      twg: twgAsUser(),
      cloudId: cloudIdOf(context),
      registerPath: registerPath(),
      pageTitle,
      readWorkItem: (issueKey: string) => readWorkItem(issueKey, site),
    },
    payload,
  );
});

resolver.define('getMyWorkDecisions', async ({ context }) => {
  const accountId: unknown = context.accountId;
  if (typeof accountId !== 'string' || !accountId) return fail('NO_USER', 'No user context.');
  try {
    const data = await myWorkDecisions(
      {
        db: forgeDb,
        visibility: createVisibility(probe),
        twg: twgAsUser,
        cloudId: cloudIdOf(context),
        // read view: stored guard verdicts (reused) + the deterministic check; opening a tab must never spend AI —
        // AI judgement happens when work items are created/edited and in the nightly reconcile
        adjudicate: null,
        readIssue,
      },
      accountId,
    );
    return { ok: true, data };
  } catch (e) {
    log.error('ui.mywork.failed', { message: e instanceof Error ? e.message : String(e) });
    return fail('MY_WORK_FAILED', 'Could not check your work items.');
  }
});

// Admin settings editor: current values plus the developer cap and the effective cap (USD) for the form hints.
const capsFor = (adminCap: number | undefined) => ({
  developerCapUsd: developerCapUsd(process.env.PRECEDENT_AI_CAP_USD),
  effectiveCapUsd: effectiveCapMicros(process.env.PRECEDENT_AI_CAP_USD, adminCap) / 1e6,
});
resolver.define(
  'getAdminSettings',
  adminOnly(async () => {
    const settings = await getSettings();
    return { ok: true, data: { settings, ...capsFor(settings.aiSpendCapUsd) } };
  }),
);
// Field errors come back as data ({ok:true, data:{errors}}); nothing is saved while any field is invalid.
resolver.define(
  'saveAdminSettings',
  adminOnly(async ({ payload }) => {
    const form = payload as SettingsForm;
    const result = validateSettingsForm(form, developerCapUsd(process.env.PRECEDENT_AI_CAP_USD), await getSettings());
    if (!result.ok) return { ok: true, data: { saved: false, errors: result.errors } };
    const settings = await saveSettings(result.settings);
    log.info('admin.settings.saved', {
      spaces: settings.captureSpaces.length,
      projects: settings.guardProjects.length,
    });
    return { ok: true, data: { saved: true, errors: {}, settings, ...capsFor(settings.aiSpendCapUsd) } };
  }),
);

// Live setup checks: Confluence reachable by the app, and whether any decision is stored.
resolver.define(
  'getSetupStatus',
  adminOnly(async () => {
    const confluence = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/spaces?limit=1`, { headers: { Accept: 'application/json' } })
      .then((r) => r.ok)
      .catch(() => false);
    const decisions = await forgeDb
      .query<{ n: number | string }>('SELECT COUNT(*) AS n FROM decisions')
      .then((rows) => Number(rows[0]?.n ?? 0))
      .catch(() => null);
    return { ok: true, data: { confluence, decisions } };
  }),
);

const backfillArgs = (payload: unknown) => {
  const p = (payload ?? {}) as { target?: unknown; key?: unknown };
  const target = p.target === 'space' ? ('space' as const) : p.target === 'project' ? ('project' as const) : null;
  const key = target && typeof p.key === 'string' ? parseBackfillKey(target, p.key) : null;
  return target && key ? { target, key } : null;
};
resolver.define(
  'startAdminBackfill',
  adminOnly(async ({ payload }) => {
    const a = backfillArgs(payload);
    if (!a) return fail('INVALID_KEY', 'Enter a valid space or project key.');
    const s = await startBackfill(a.target, a.key).catch(() => null);
    return s ? { ok: true, data: s } : fail('NOT_ALLOWED', 'This space is not in the captured spaces.');
  }),
);
resolver.define(
  'getAdminBackfillStatus',
  adminOnly(async ({ payload }) => {
    const a = backfillArgs(payload);
    if (!a) return fail('INVALID_KEY', 'Enter a valid space or project key.');
    return { ok: true, data: await getBackfillStatus(a.target, a.key) };
  }),
);

// Purge of all Precedent data: typed confirmation, then a self-re-enqueueing maintenance job.
resolver.define(
  'startPurge',
  adminOnly(async ({ payload }) => {
    if ((payload as { confirm?: unknown } | undefined)?.confirm !== PURGE_CONFIRM_WORD)
      return fail('NOT_CONFIRMED', 'Type DELETE to confirm.');
    if (purgeRunning(await kvGet(PURGE_STATUS_KEY, PurgeStatus), Date.now()))
      return fail('PURGE_RUNNING', 'A deletion is already running.');
    const at = new Date().toISOString();
    const status: PurgeStatus = { state: 'running', startedAt: at, updatedAt: at, deleted: 0 };
    await kvSet(PURGE_STATUS_KEY, status);
    await maintenanceQueue.push({ body: { kind: 'purge' } });
    log.info('purge.started', {});
    return { ok: true, data: status };
  }),
);
resolver.define(
  'getPurgeStatus',
  adminOnly(async () => ({ ok: true, data: await kvGet(PURGE_STATUS_KEY, PurgeStatus) })),
);

export const uiResolver = resolver.getDefinitions();

/** Byline `dynamicProperties` handler: "N decisions captured" as the byline title. */
export async function bylineProperties(payload: { extension?: { content?: { id?: unknown } } }) {
  const pageId = payload?.extension?.content?.id;
  if (typeof pageId !== 'string' || !/^\d+$/.test(pageId)) return {};
  try {
    return { title: S.bylineTitle(await pageDecisionCount(forgeDb, pageId)) };
  } catch (e) {
    log.error('ui.byline.failed', { pageId, message: e instanceof Error ? e.message : String(e) });
    return {};
  }
}
