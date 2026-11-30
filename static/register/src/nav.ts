// Register routes and URL state. Pure functions so they can be tested without a browser.
//   /                      decisions list; filters in the query string (?q=&status=&project=&space=&owner=&health=&sort=)
//   /decision/<ref>        decision detail
//   /dashboard             dashboard
import type { DecisionStatus } from '../../../src/contracts';
import { HEALTH_BANDS, REGISTER_SORTS, type HealthBand, type RegisterSort } from '../../../src/ui-api/types';

export interface Filters {
  q: string;
  status: DecisionStatus | '';
  project: string;
  space: string;
  owner: string;
  health: HealthBand | '';
  sort: RegisterSort;
}
export type Route = { view: 'list'; filters: Filters } | { view: 'decision'; ref: string } | { view: 'dashboard' };
export interface Location {
  pathname: string;
  search?: string;
}

const STATUSES: readonly string[] = ['PROPOSED', 'ACCEPTED', 'SUPERSEDED', 'DEPRECATED', 'REJECTED'];
export const EMPTY_FILTERS: Filters = {
  q: '',
  status: '',
  project: '',
  space: '',
  owner: '',
  health: '',
  sort: 'activity',
};
const DECISION = /^\/decision\/(DEC-\d{1,9})\/?$/i;
const pick = <T extends string>(v: string | null, allowed: readonly string[], fallback: T): T =>
  v !== null && allowed.includes(v) ? (v as T) : fallback;

export function parseLocation(loc: Location): Route {
  const ref = DECISION.exec(loc.pathname)?.[1];
  if (ref) return { view: 'decision', ref: ref.toUpperCase() };
  if (/^\/dashboard\/?$/.test(loc.pathname)) return { view: 'dashboard' };
  const p = new URLSearchParams(loc.search ?? '');
  const text = (k: string, max: number) => (p.get(k) ?? '').trim().slice(0, max);
  return {
    view: 'list',
    filters: {
      q: text('q', 500),
      status: pick(p.get('status'), STATUSES, ''),
      project: text('project', 64),
      space: text('space', 64),
      owner: text('owner', 128),
      health: pick(p.get('health'), HEALTH_BANDS, ''),
      sort: pick(p.get('sort'), REGISTER_SORTS, 'activity'),
    },
  };
}

export function toLocation(route: Route): Location {
  if (route.view === 'decision') return { pathname: `/decision/${route.ref}` };
  if (route.view === 'dashboard') return { pathname: '/dashboard' };
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(route.filters)) {
    if (v && v !== EMPTY_FILTERS[k as keyof Filters]) p.set(k, v);
  }
  const search = p.toString();
  return { pathname: '/', search: search ? `?${search}` : '' };
}

export const hasFilters = (f: Filters) =>
  (Object.keys(EMPTY_FILTERS) as (keyof Filters)[]).some((k) => k !== 'sort' && f[k] !== EMPTY_FILTERS[k]);

/** The listDecisions payload for a set of filters. */
export const listPayload = (f: Filters, cursor: string | null, limit: number) => ({
  query: f.q || undefined,
  status: f.status ? [f.status] : undefined,
  project: f.project || undefined,
  space: f.space || undefined,
  owner: f.owner || undefined,
  health: f.health || undefined,
  sort: f.sort,
  cursor,
  limit,
});
