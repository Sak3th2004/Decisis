import { useCallback, useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import type { DecisionStatus } from '../../../src/contracts';
import { S } from '../../../src/frontend/strings';
import {
  HEALTH_BANDS,
  NO_OWNER,
  REGISTER_SORTS,
  type RegisterFacets,
  type RegisterPage,
  type RegisterRow,
} from '../../../src/ui-api/types';
import { call, errorCode } from './api';
import { EMPTY_FILTERS, hasFilters, listPayload, type Filters } from './nav';
import { MyWork } from './MyWork';
import {
  Empty,
  ErrorState,
  Health,
  NavContext,
  Notice,
  Person,
  RouteLink,
  Skeleton,
  Status,
  When,
  useLoad,
  valueOf,
} from './ui';

const PAGE = 50;
const STATUSES = Object.keys(S.status) as DecisionStatus[];

type Paging = { state: 'loading' | 'idle' | 'more' } | { state: 'error'; code: string };

/** Register with an "All decisions" / "My work" switch. */
export function Register({ filters, me }: { filters: Filters; me: string | null }) {
  const [mine, setMine] = useState(false);
  return (
    <>
      <div className="segmented" role="group" aria-label={S.scopeLabel}>
        {([false, true] as const).map((m) => (
          <button key={String(m)} type="button" aria-pressed={mine === m} onClick={() => setMine(m)}>
            {m ? S.scopeMine : S.scopeAll}
          </button>
        ))}
      </div>
      {mine ? <MyWork /> : <AllDecisions filters={filters} me={me} />}
    </>
  );
}

function AllDecisions({ filters, me }: { filters: Filters; me: string | null }) {
  const go = useContext(NavContext);
  const set = (patch: Partial<Filters>) => go({ view: 'list', filters: { ...filters, ...patch } });
  const [facets] = useLoad('facets', () => call<RegisterFacets>('getRegisterFacets'));
  const [draft, setDraft] = useState(filters.q);
  useEffect(() => setDraft(filters.q), [filters.q]);

  const [rows, setRows] = useState<RegisterRow[]>([]);
  const [hidden, setHidden] = useState(0);
  const [topOnly, setTopOnly] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [paging, setPaging] = useState<Paging>({ state: 'loading' });
  const requestId = useRef(0);
  const key = JSON.stringify(filters);

  const run = useCallback(
    (after: string | null) => {
      const id = ++requestId.current;
      setPaging({ state: after ? 'more' : 'loading' });
      call<RegisterPage>('listDecisions', listPayload(JSON.parse(key) as Filters, after, PAGE)).then(
        (page) => {
          if (id !== requestId.current) return; // a newer request superseded this one
          setRows((prev) => (after ? [...prev, ...page.items] : page.items));
          setHidden((prev) => (after ? prev : 0) + page.hidden);
          setTopOnly(page.topOnly);
          setCursor(page.nextCursor);
          setPaging({ state: 'idle' });
        },
        (e: unknown) => id === requestId.current && setPaging({ state: 'error', code: errorCode(e) }),
      );
    },
    [key],
  );
  useEffect(() => run(null), [run]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    set({ q: draft.trim() });
  };
  const filtered = hasFilters(filters);
  const busy = paging.state === 'loading';
  const f = facets.state === 'ready' ? facets.data : { projects: [], spaces: [], owners: [] };
  // keep the current value selectable even before (or without) facets, e.g. from a shared link
  const withCurrent = (values: string[], current: string) =>
    current && !values.includes(current) ? [current, ...values] : values;
  const owners = f.owners.filter((o) => o.accountId !== me);
  const summary = busy
    ? S.loading
    : `${S.countShown(rows.length)} · ${filters.q ? S.sortedByRelevance : S.sortedBy(S.sort[filters.sort])}`;

  return (
    <>
      <form className="search" role="search" onSubmit={submit}>
        <label htmlFor="q" className="visually-hidden">
          {S.searchLabel}
        </label>
        <input
          id="q"
          type="search"
          value={draft}
          placeholder={S.searchPlaceholder}
          maxLength={500}
          onChange={(e) => setDraft(valueOf(e))}
        />
        <button type="submit" className="primary">
          {S.searchButton}
        </button>
      </form>

      <fieldset className="filters">
        <legend className="visually-hidden">{S.filtersLabel}</legend>
        <Select
          id="f-status"
          label={S.statusFilterLabel}
          value={filters.status}
          onChange={(v) => set({ status: v as DecisionStatus | '' })}
          options={[['', S.allStatuses], ...STATUSES.map((s): [string, string] => [s, S.status[s]])]}
        />
        <Select
          id="f-project"
          label={S.projectFilterLabel}
          value={filters.project}
          onChange={(project) => set({ project })}
          options={[
            ['', S.allProjects],
            ...withCurrent(f.projects, filters.project).map((p): [string, string] => [p, p]),
          ]}
        />
        <Select
          id="f-space"
          label={S.spaceFilterLabel}
          value={filters.space}
          onChange={(space) => set({ space })}
          options={[['', S.allSpaces], ...withCurrent(f.spaces, filters.space).map((s): [string, string] => [s, s])]}
        />
        <Select
          id="f-owner"
          label={S.ownerFilterLabel}
          value={filters.owner}
          onChange={(owner) => set({ owner })}
          options={[
            ['', S.anyOwner],
            ...(me ? [[me, S.ownerMe] as [string, string]] : []),
            [NO_OWNER, S.noOwner],
            ...owners.map((o): [string, string] => [o.accountId, o.name ?? S.unknownOwner]),
            ...(filters.owner &&
            filters.owner !== me &&
            filters.owner !== NO_OWNER &&
            !owners.some((o) => o.accountId === filters.owner)
              ? [[filters.owner, S.unknownOwner] as [string, string]]
              : []),
          ]}
        />
        <Select
          id="f-health"
          label={S.healthFilterLabel}
          value={filters.health}
          onChange={(v) => set({ health: v as Filters['health'] })}
          options={[['', S.anyHealth], ...HEALTH_BANDS.map((h): [string, string] => [h, S.health[h]])]}
        />
        <Select
          id="f-sort"
          label={S.sortLabel}
          value={filters.sort}
          disabled={!!filters.q}
          onChange={(v) => set({ sort: v as Filters['sort'] })}
          options={REGISTER_SORTS.map((s): [string, string] => [s, S.sort[s]])}
        />
        {filtered && (
          <button type="button" className="subtle" onClick={() => go({ view: 'list', filters: EMPTY_FILTERS })}>
            {S.clearFilters}
          </button>
        )}
      </fieldset>

      <p className="summary" aria-live="polite">
        {paging.state === 'error' ? S.listError : summary}
      </p>

      {topOnly && !busy && <Notice>{S.searchTop(rows.length)}</Notice>}
      {hidden > 0 && <Notice>{S.hiddenRows(hidden)}</Notice>}

      {paging.state === 'error' &&
        (paging.code === 'INVALID_CURSOR' ? (
          <ErrorState message={S.cursorError} onRetry={() => run(null)} />
        ) : (
          <ErrorState message={S.listError} onRetry={() => run(rows.length ? cursor : null)} />
        ))}

      {busy && <Skeleton lines={6} label={S.loading} />}

      {!busy &&
        paging.state !== 'error' &&
        rows.length === 0 &&
        (cursor ? (
          <Empty title={S.noMatchesTitle}>
            <p>{S.scanMore}</p>
          </Empty>
        ) : filtered ? (
          <Empty title={S.noMatchesTitle}>
            <p>{S.noMatchesHelp}</p>
            <button type="button" onClick={() => go({ view: 'list', filters: EMPTY_FILTERS })}>
              {S.clearSearch}
            </button>
          </Empty>
        ) : (
          <HowTo />
        ))}

      {!busy && rows.length > 0 && <Table rows={rows} />}

      {cursor && !busy && paging.state !== 'error' && (
        <button type="button" className="more" disabled={paging.state === 'more'} onClick={() => run(cursor)}>
          {paging.state === 'more' ? S.loadingMore : S.loadMore}
        </button>
      )}
    </>
  );
}

function Select(props: {
  id: string;
  label: string;
  value: string;
  options: [string, string][];
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="field">
      <label htmlFor={props.id}>{props.label}</label>
      <select id={props.id} value={props.value} disabled={props.disabled} onChange={(e) => props.onChange(valueOf(e))}>
        {props.options.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Table({ rows }: { rows: RegisterRow[] }) {
  return (
    <div className="table-wrap">
      <table>
        <caption className="visually-hidden">{S.registerTitle}</caption>
        <thead>
          <tr>
            <th scope="col">{S.colDecision}</th>
            <th scope="col">{S.colStatus}</th>
            <th scope="col">{S.colHealth}</th>
            <th scope="col">{S.colOwner}</th>
            <th scope="col">{S.colConflicts}</th>
            <th scope="col">{S.colActivity}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.id}>
              <td className="cell-decision">
                <span className="ref">{d.ref}</span>
                <RouteLink to={{ view: 'decision', ref: d.ref }} className="title-link">
                  {d.title}
                </RouteLink>
                {d.statement !== d.title && <span className="statement">{d.statement}</span>}
              </td>
              <td>
                <Status status={d.status} />
              </td>
              <td>
                <Health score={d.healthScore} />
              </td>
              <td>
                <Person person={d.owner} />
              </td>
              <td>
                {d.openConflicts > 0 ? (
                  <span className="lozenge tone-danger">{S.openConflicts(d.openConflicts)}</span>
                ) : (
                  <span className="muted">{S.none}</span>
                )}
              </td>
              <td className="nowrap">
                <When iso={d.updatedAt} relative />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function HowTo() {
  return (
    <Empty title={S.emptyTitle}>
      <p>{S.emptyHelp}</p>
      <ul>
        {S.emptyHow.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p className="muted">{S.emptyAfter}</p>
    </Empty>
  );
}
