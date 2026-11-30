import type { Scope } from '../contracts';

/** Where a query or listing is being asked from. All fields optional; nothing set = no scope filter. */
export interface ScopeFilter {
  project?: string | null;
  space?: string | null;
  labels?: readonly string[];
}

const lc = (xs: readonly string[]) => xs.map((x) => x.toLowerCase());

/**
 * A decision applies when it is global, when it has no scope at all (nothing says where it stops applying),
 * or when its projects/spaces/labels intersect the filter.
 */
export function scopeMatches(scope: Scope, f: ScopeFilter): boolean {
  const labels = lc(f.labels ?? []);
  if (!f.project && !f.space && labels.length === 0) return true;
  if (scope.global) return true;
  if (!scope.projects.length && !scope.spaces.length && !scope.components.length && !scope.labels.length) return true;
  return (
    (!!f.project && lc(scope.projects).includes(f.project.toLowerCase())) ||
    (!!f.space && lc(scope.spaces).includes(f.space.toLowerCase())) ||
    lc(scope.labels).some((l) => labels.includes(l))
  );
}

/**
 * Does a decision APPLY to work in this project/space? Unlike scopeMatches (where a decision belongs, used for
 * listings), each dimension restricts only when the decision lists values for it: a decision written in
 * Confluence space ARCH with no projects named still guards every Jira project; one scoped to [PAY] does not
 * guard WEB. Used for retrieval by the guard and search.
 */
export function appliesTo(scope: Scope, f: ScopeFilter): boolean {
  if (scope.global) return true;
  const allows = (listed: readonly string[], asked: string | null | undefined) =>
    !asked || listed.length === 0 || lc(listed).includes(asked.toLowerCase());
  const labels = lc(f.labels ?? []);
  const labelsOk = scope.labels.length === 0 || labels.length === 0 || lc(scope.labels).some((l) => labels.includes(l));
  return allows(scope.projects, f.project) && allows(scope.spaces, f.space) && labelsOk;
}
