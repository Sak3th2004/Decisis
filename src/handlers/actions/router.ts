// Forge adapter for every Rovo action / MCP tool (manifest function action-router-fn).
import api, { route } from '@forge/api';
import { CALL_TIMEOUT_MS, withTimeout } from '../../actions/limits';
import { routeAction } from '../../actions/router';
import type { ActionContext } from '../../actions/decisions';
import type { Probe } from '../../actions/visibility';
import { toPlainText, type AdfNode } from '../../capture/adf/decisions';
import { getAdjudicator } from '../../guard/adjudicator';
import { forgeDb } from '../../db/forgeDb';
import { twgAsUser } from '../../twg/forge';

/** Can the invoking user view this page / work item / comment? Asked as the user, so product permissions apply. */
export const probe: Probe = async (t) => {
  const user = api.asUser();
  const request =
    t.kind === 'page'
      ? user.requestConfluence(route`/wiki/api/v2/pages/${t.pageId}`)
      : t.kind === 'issue'
        ? user.requestJira(route`/rest/api/3/issue/${t.issueKey}?fields=id`)
        : user.requestJira(route`/rest/api/3/issue/${t.issueKey}/comment/${t.commentId}`);
  const res = await withTimeout(request, CALL_TIMEOUT_MS, null);
  if (!res) return null;
  if (res.ok) return true;
  return res.status === 403 || res.status === 404 ? false : null;
};

/** The work item as the calling user sees it (summary + description text, project, labels). */
export const readIssue: ActionContext['readIssue'] = async (issueKey) => {
  const res = await withTimeout(
    api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,labels,project`),
    CALL_TIMEOUT_MS,
    null,
  );
  if (!res || !res.ok) return null;
  const body = (await res.json()) as {
    fields?: { summary?: string; description?: AdfNode | null; labels?: string[]; project?: { key?: string } };
  };
  const f = body.fields ?? {};
  return {
    text: [f.summary ?? '', f.description ? toPlainText(f.description) : ''].filter(Boolean).join('\n'),
    project: f.project?.key ?? null,
    labels: f.labels ?? [],
  };
};

// Forge passes (payload, context); the action key and site id are read from payload.context.
export async function actionRouter(payload: unknown) {
  return routeAction(payload, { db: forgeDb, probe, twg: twgAsUser, adjudicate: getAdjudicator(), readIssue });
}
