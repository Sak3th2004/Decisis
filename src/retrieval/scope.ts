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
