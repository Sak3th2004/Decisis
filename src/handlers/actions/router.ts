// Forge adapter for every Rovo action / MCP tool (manifest function action-router-fn).
import api, { route } from '@forge/api';
import { CALL_TIMEOUT_MS, withTimeout } from '../../actions/limits';
import { routeAction } from '../../actions/router';
import type { Probe } from '../../actions/visibility';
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

// Forge passes (payload, context); the action key and site id are read from payload.context.
export async function actionRouter(payload: unknown) {
  return routeAction(payload, { db: forgeDb, probe, twg: twgAsUser });
}
