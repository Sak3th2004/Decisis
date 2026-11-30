import { useCallback, useEffect, useRef, useState } from 'react';
import { view } from '@forge/bridge';
import { S } from '../../../src/frontend/strings';
import { DashboardPage } from './Dashboard';
import { DetailPage } from './Detail';
import { Register } from './Register';
import { EMPTY_FILTERS, parseLocation, toLocation, type Filters, type Route } from './nav';
import { NavContext, RouteLink, Skeleton } from './ui';

type History = Awaited<ReturnType<typeof view.createHistory>>;

export function App() {
  const [route, setRoute] = useState<Route | null>(null);
  const [me, setMe] = useState<string | null>(null);
  const history = useRef<History | null>(null);
  const lastList = useRef<Filters>(EMPTY_FILTERS);
  const main = useRef<HTMLElement>(null);
  const moved = useRef(false);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    // Full-page modules keep the route in the URL (shareable, back button works); the Confluence macro has no
    // history API, so there the route lives in memory.
    view.createHistory().then(
      (h) => {
        history.current = h;
        setRoute(parseLocation(h.location));
        unlisten = h.listen((loc) => setRoute(parseLocation(loc)));
      },
      () => setRoute({ view: 'list', filters: EMPTY_FILTERS }),
    );
    view.getContext().then(
      (c) => setMe(typeof c.accountId === 'string' && c.accountId ? c.accountId : null),
      () => undefined,
    );
    return () => unlisten?.();
  }, []);

  const go = useCallback((r: Route) => {
    moved.current = true;
    if (history.current) history.current.push(toLocation(r));
    setRoute(r);
  }, []);

  useEffect(() => {
    if (!route) return;
    if (route.view === 'list') lastList.current = route.filters;
    if (route.view !== 'decision') void view.changeWindowTitle(S.registerTitle).catch(() => undefined);
    // after in-app navigation, move focus to the new view so screen readers announce it
    if (moved.current) main.current?.focus();
  }, [route]);

  return (
    <NavContext.Provider value={go}>
      <div className="app">
        <nav className="tabs" aria-label={S.tabsLabel}>
          <RouteLink to={{ view: 'list', filters: lastList.current }} className="tab" current={isTab(route, 'list')}>
            {S.tabDecisions}
          </RouteLink>
          <RouteLink to={{ view: 'dashboard' }} className="tab" current={isTab(route, 'dashboard')}>
            {S.tabDashboard}
          </RouteLink>
        </nav>
        <main ref={main} tabIndex={-1} className="page">
          {route?.view !== 'decision' && (
            <header className="page-head">
              <h1>{S.registerTitle}</h1>
              <p className="muted">{S.registerIntro}</p>
            </header>
          )}
          {!route && <Skeleton lines={6} label={S.loading} />}
          {route?.view === 'list' && <Register filters={route.filters} me={me} />}
          {route?.view === 'decision' && <DetailPage key={route.ref} refId={route.ref} backTo={lastList.current} />}
          {route?.view === 'dashboard' && <DashboardPage />}
        </main>
      </div>
    </NavContext.Provider>
  );
}

const isTab = (route: Route | null, tab: 'list' | 'dashboard') =>
  !!route && (tab === 'dashboard' ? route.view === 'dashboard' : route.view !== 'dashboard');
