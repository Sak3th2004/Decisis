// Shared building blocks for the Register views. Status and health always pair an icon with text.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { router } from '@forge/bridge';
import type { DecisionStatus } from '../../../src/contracts';
import { S } from '../../../src/frontend/strings';
import { healthBand, type Person as PersonT } from '../../../src/ui-api/types';
import { errorCode } from './api';
import { toLocation, type Route } from './nav';

// ---------- navigation ----------
export const NavContext = createContext<(route: Route) => void>(() => undefined);

export function RouteLink({
  to,
  children,
  className,
  current,
}: {
  to: Route;
  children: ReactNode;
  className?: string;
  current?: boolean;
}) {
  const go = useContext(NavContext);
  const loc = toLocation(to);
  return (
    <a
      className={className}
      aria-current={current ? 'page' : undefined}
      href={`${loc.pathname}${loc.search ?? ''}`}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        go(to);
      }}
    >
      {children}
    </a>
  );
}

/** Sandboxed iframe: plain links do not navigate, so the host opens them in a new tab. */
export function ExternalLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a
      className={className}
      href={href}
      onClick={(e) => {
        e.preventDefault();
        void router.open(href).catch(() => undefined); // the user declined the external-site prompt
      }}
    >
      {children}
      <span className="visually-hidden"> {S.openSourceHint}</span>
    </a>
  );
}

// ---------- formatting ----------
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['week', 604_800],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
];
export const formatDate = (iso: string) => dateFmt.format(new Date(iso));
export const formatDateTime = (iso: string) => dateTimeFmt.format(new Date(iso));
export function relativeTime(iso: string, now = Date.now()): string {
  const secs = (Date.parse(iso) - now) / 1000;
  for (const [unit, size] of STEPS) {
    if (Math.abs(secs) >= size) return rtf.format(Math.round(secs / size), unit);
  }
  return rtf.format(0, 'minute');
}

export function When({ iso, relative = false }: { iso: string; relative?: boolean }) {
  return (
    <time dateTime={iso} title={formatDateTime(iso)}>
      {relative ? relativeTime(iso) : formatDate(iso)}
    </time>
  );
}

// ---------- badges ----------
export function Status({ status }: { status: DecisionStatus }) {
  return <span className={`lozenge status-${status.toLowerCase()}`}>{S.status[status]}</span>;
}

export function Health({ score }: { score: number | null }) {
  const band = healthBand(score);
  return (
    <span className={`lozenge health-${band}`} title={S.healthBandHelp[band]}>
      {S.health[band]}
      {score !== null && <span className="lozenge-score">{S.healthScore(score)}</span>}
    </span>
  );
}

export function Verified({ verified }: { verified: boolean }) {
  return (
    <span className={`lozenge ${verified ? 'tone-danger' : 'tone-warning'}`}>
      {verified ? S.verifiedConflict : S.unverifiedConflict}
    </span>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');

export function Person({ person }: { person: PersonT | null }) {
  if (!person) return <span className="muted">{S.noOwner}</span>;
  const name = person.name ?? S.unknownOwner;
  return (
    <span className="person">
      <span className="avatar" aria-hidden="true">
        {person.name ? initials(person.name) : '?'}
      </span>
      <span className={person.name ? undefined : 'muted'}>{name}</span>
    </span>
  );
}

// ---------- layout & states ----------
export function Section({
  title,
  help,
  children,
  id,
  aside,
}: {
  title: string;
  help?: string;
  children: ReactNode;
  id: string;
  aside?: ReactNode;
}) {
  return (
    <section className="card" aria-labelledby={id}>
      <div className="card-head">
        <h2 id={id}>{title}</h2>
        {aside}
      </div>
      {help && <p className="card-help">{help}</p>}
      {children}
    </section>
  );
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'warning'; children: ReactNode }) {
  return (
    <div className={`notice notice-${tone}`} role="status">
      <span aria-hidden="true">{tone === 'warning' ? '⚠' : 'ℹ'}</span>
      <div>{children}</div>
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="error-state" role="alert">
      <p>{message}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          {S.retry}
        </button>
      )}
    </div>
  );
}

export function Skeleton({ lines = 3, label }: { lines?: number; label: string }) {
  return (
    <div className="skeleton" aria-busy="true" aria-label={label} role="progressbar">
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} className="skeleton-line" />
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

/** Value of an input/select change event; typed loosely so the view tests type-check under the DOM-free root tsconfig. */
export const valueOf = (e: { target: object }) => (e.target as { value: string }).value;

// ---------- data loading ----------
export type Load<T> = { state: 'loading' } | { state: 'error'; code: string } | { state: 'ready'; data: T };

/** Runs `fetch` when `key` changes; a stale response never overwrites a newer one. */
export function useLoad<T>(key: string, fetch: () => Promise<T>): [Load<T>, () => void] {
  const [load, setLoad] = useState<Load<T>>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);
  const fetchRef = useRef(fetch);
  fetchRef.current = fetch;
  useEffect(() => {
    const id = ++latest.current;
    setLoad({ state: 'loading' });
    fetchRef.current().then(
      (data) => id === latest.current && setLoad({ state: 'ready', data }),
      (e: unknown) => id === latest.current && setLoad({ state: 'error', code: errorCode(e) }),
    );
  }, [key, attempt]);
  return [load, useCallback(() => setAttempt((a) => a + 1), [])];
}
