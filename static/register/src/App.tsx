import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { invoke, router, view } from '@forge/bridge';
import type { DecisionStatus, ResolverResult } from '../../../src/contracts';
import { S } from '../../../src/frontend/strings';
import type { RegisterPage, RegisterRow } from '../../../src/ui-api/types';

const STATUSES = Object.keys(S.status) as DecisionStatus[];
const PAGE = 50;
const DEEP_LINK = /^\/decision\/(DEC-\d+)$/i;

type Filter = { query: string; status: DecisionStatus | '' };
type Load = 'idle' | 'loading' | 'more' | 'error';

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

function fetchPage(f: Filter, cursor: string | null): Promise<RegisterPage> {
  return invoke('listDecisions', {
    query: f.query || undefined,
    status: f.status ? [f.status] : undefined,
    cursor,
    limit: PAGE,
  }).then((res) => {
    const r = res as ResolverResult<RegisterPage>;
    if (!r.ok) throw new Error(r.error.code);
    return r.data;
  });
}

// Sandboxed iframe: plain links do not navigate, so hand the URL to the host.
function openExternal(e: MouseEvent<HTMLAnchorElement>, url: string) {
  e.preventDefault();
  void router.open(url);
}

function Status({ status }: { status: DecisionStatus }) {
  return <span className={`status status-${status.toLowerCase()}`}>{S.status[status]}</span>;
}

function Row({ d }: { d: RegisterRow }) {
  return (
    <tr>
      <td>
        <div className="ref">{d.ref}</div>
        <div className="title">{d.title}</div>
        {d.statement !== d.title && <div className="statement">{d.statement}</div>}
      </td>
      <td>
        <Status status={d.status} />
      </td>
      <td>{d.owner ? (d.owner.name ?? S.unknownOwner) : <span className="muted">{S.noOwner}</span>}</td>
      <td>{d.decidedAt ? date.format(new Date(d.decidedAt)) : <span className="muted">{S.notDated}</span>}</td>
      <td>
        <ul className="sources">
          {d.sources.map((s) => (
            <li key={s.url}>
              <a href={s.url} onClick={(e) => openExternal(e, s.url)}>
                {S.sourceLabel[s.type]}
                <span className="visually-hidden"> {S.openSourceHint}</span>
              </a>
            </li>
          ))}
        </ul>
      </td>
    </tr>
  );
}

function HowTo() {
  return (
    <section className="empty" aria-labelledby="empty-title">
      <h2 id="empty-title">{S.emptyTitle}</h2>
      <p>{S.emptyHelp}</p>
      <ul>
        {S.emptyHow.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p className="muted">{S.emptyAfter}</p>
    </section>
  );
}

export function App() {
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState<Filter | null>(null);
  const [rows, setRows] = useState<RegisterRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>('loading');
  const requestId = useRef(0);

  // Deep link from the Confluence byline: /decision/<id> pre-fills the search. The macro has no history.
  useEffect(() => {
    view.createHistory().then(
      (h) => {
        const ref = DEEP_LINK.exec(h.location.pathname)?.[1]?.toUpperCase() ?? '';
        setDraft(ref);
        setFilter({ query: ref, status: '' });
      },
      () => setFilter({ query: '', status: '' }),
    );
  }, []);

  const run = useCallback((f: Filter, after: string | null) => {
    const id = ++requestId.current;
    setLoad(after ? 'more' : 'loading');
    if (!after) setRows([]);
    fetchPage(f, after).then(
      (page) => {
        if (id !== requestId.current) return; // a newer search superseded this one
        setRows((prev) => (after ? [...prev, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setLoad('idle');
      },
      () => id === requestId.current && setLoad('error'),
    );
  }, []);

  useEffect(() => {
    if (filter) run(filter, null);
  }, [filter, run]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setFilter((f) => ({ status: f?.status ?? '', query: draft.trim() }));
  };
  const clear = () => {
    setDraft('');
    setFilter({ query: '', status: '' });
  };

  const filtered = !!filter && (!!filter.query || !!filter.status);
  const busy = load === 'loading';

  return (
    <main className="register">
      <header>
        <h1>{S.registerTitle}</h1>
        <p className="muted">{S.registerIntro}</p>
      </header>

      <form className="filters" role="search" onSubmit={submit}>
        <label htmlFor="q" className="visually-hidden">
          {S.searchLabel}
        </label>
        <input
          id="q"
          type="search"
          value={draft}
          placeholder={S.searchPlaceholder}
          maxLength={500}
          onChange={(e) => setDraft(e.target.value)}
        />
        <label htmlFor="status">{S.statusFilterLabel}</label>
        <select
          id="status"
          value={filter?.status ?? ''}
          onChange={(e) => setFilter((f) => ({ query: f?.query ?? '', status: e.target.value as DecisionStatus | '' }))}
        >
          <option value="">{S.allStatuses}</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {S.status[s]}
            </option>
          ))}
        </select>
        <button type="submit">{S.searchLabel}</button>
      </form>

      <p className="visually-hidden" aria-live="polite">
        {busy ? S.loading : load === 'error' ? S.listError : S.countShown(rows.length)}
      </p>

      {load === 'error' && (
        <div className="error" role="alert">
          <p>{S.listError}</p>
          <button type="button" onClick={() => filter && run(filter, rows.length ? cursor : null)}>
            {S.retry}
          </button>
        </div>
      )}

      {busy && (
        <p className="muted" aria-busy="true">
          {S.loading}
        </p>
      )}

      {!busy && load !== 'error' && rows.length === 0 && filtered && (
        <section className="empty">
          <h2>{S.noMatchesTitle}</h2>
          <p>{S.noMatchesHelp}</p>
          <button type="button" onClick={clear}>
            {S.clearSearch}
          </button>
        </section>
      )}
      {!busy && load !== 'error' && rows.length === 0 && !filtered && <HowTo />}

      {!busy && rows.length > 0 && (
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">{S.registerTitle}</caption>
            <thead>
              <tr>
                <th scope="col">{S.colDecision}</th>
                <th scope="col">{S.colStatus}</th>
                <th scope="col">{S.colOwner}</th>
                <th scope="col">{S.colDecided}</th>
                <th scope="col">{S.colSources}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <Row key={d.id} d={d} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {cursor && !busy && load !== 'error' && (
        <button type="button" className="more" disabled={load === 'more'} onClick={() => filter && run(filter, cursor)}>
          {load === 'more' ? S.loadingMore : S.loadMore}
        </button>
      )}
    </main>
  );
}
