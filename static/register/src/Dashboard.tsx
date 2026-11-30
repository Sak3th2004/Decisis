// Register dashboard. Every number comes from getDashboard(); charts are plain SVG/HTML with a table view.
import type { ReactNode } from 'react';
import { S } from '../../../src/frontend/strings';
import type { Dashboard as DashboardT, DashboardDecision } from '../../../src/ui-api/types';
import { call } from './api';
import {
  Empty,
  ErrorState,
  Health,
  Notice,
  RouteLink,
  Section,
  Skeleton,
  Status,
  When,
  formatDate,
  useLoad,
} from './ui';

const pct = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 0 });
const int = new Intl.NumberFormat();
const usd = (v: number) => v.toFixed(v < 1 ? 3 : 2);

export function DashboardPage() {
  const [load, retry] = useLoad('dashboard', () => call<DashboardT>('getDashboard'));
  if (load.state === 'loading') return <Skeleton lines={8} label={S.dash.loading} />;
  if (load.state === 'error') return <ErrorState message={S.dash.error} onRetry={retry} />;
  return <Dashboard d={load.data} onRefresh={retry} />;
}

export function Dashboard({ d, onRefresh }: { d: DashboardT; onRefresh?: () => void }) {
  const live = d.decisions.byStatus.ACCEPTED + d.decisions.byStatus.PROPOSED;
  return (
    <div className="dashboard">
      <div className="dash-bar">
        <p className="muted small" aria-live="polite">
          {S.dash.updated(formatDate(d.generatedAt))} · <When iso={d.generatedAt} relative />
        </p>
        {onRefresh && (
          <button type="button" className="subtle" onClick={onRefresh}>
            {S.dash.refresh}
          </button>
        )}
      </div>

      <div className="tiles">
        <Tile label={S.dash.openConflicts} value={int.format(d.conflicts.open)}>
          {S.dash.openConflictsSub(d.conflicts.opened7d, d.conflicts.opened30d)}
        </Tile>
        <Tile label={S.dash.underPressure} value={int.format(d.decisions.underPressure)}>
          {S.dash.underPressureSub}
        </Tile>
        <Tile label={S.dash.missingRationale} value={int.format(d.decisions.missingRationale)}>
          {S.dash.ofLive(live)}
        </Tile>
        <Tile label={S.dash.missingOwner} value={int.format(d.decisions.missingOwner)}>
          {S.dash.ofLive(live)}
        </Tile>
        <Tile label={S.dash.captured} value={int.format(d.capture.last30d)}>
          {S.dash.capturedSub(d.decisions.total)}
        </Tile>
        <Tile
          label={S.dash.dismissalRate}
          value={d.conflicts.dismissalRate === null ? S.dash.notApplicable : pct.format(d.conflicts.dismissalRate)}
        >
          {d.conflicts.handled ? S.dash.dismissalSub(d.conflicts.handled) : S.dash.noneHandled}
        </Tile>
      </div>

      {d.hidden > 0 && <Notice>{S.dash.hidden(d.hidden)}</Notice>}

      <div className="dash-grid">
        <Section id="d-lists-pressure" title={S.dash.underPressureList}>
          <DecisionList items={d.underPressure} empty={S.dash.underPressureEmpty} />
        </Section>
        <Section id="d-lists-attention" title={S.dash.attentionList}>
          <DecisionList items={d.needsAttention} empty={S.dash.attentionEmpty} />
        </Section>

        <Section id="d-per-day" title={S.dash.perDay}>
          {d.capture.last30d ? <Columns days={d.capture.byDay} /> : <p className="muted">{S.dash.perDayEmpty}</p>}
        </Section>
        <Section id="d-by-source" title={S.dash.bySource} help={S.dash.bySourceHelp}>
          {d.capture.bySource.length ? (
            <Bars
              caption={S.dash.bySource}
              labelHead={S.dash.source}
              rows={d.capture.bySource.map((s) => [S.sourceLabel[s.type], s.count])}
            />
          ) : (
            <p className="muted">{S.dash.bySourceEmpty}</p>
          )}
        </Section>

        <Section id="d-by-state" title={S.dash.byState}>
          {Object.values(d.conflicts.byState).some((n) => n > 0) ? (
            <Bars
              caption={S.dash.byState}
              labelHead={S.dash.state}
              rows={(Object.keys(d.conflicts.byState) as (keyof typeof d.conflicts.byState)[]).map((s) => [
                S.stateLabel[s],
                d.conflicts.byState[s],
              ])}
            />
          ) : (
            <p className="muted">{S.dash.byStateEmpty}</p>
          )}
        </Section>
        <Section id="d-ai" title={S.dash.ai}>
          {d.ai ? (
            <>
              <p className="metric">{S.dash.aiOf(usd(d.ai.spentUsd), usd(d.ai.capUsd))}</p>
              <Meter
                value={d.ai.capUsd ? d.ai.spentUsd / d.ai.capUsd : 1}
                tone={d.ai.exhausted ? 'danger' : d.ai.spentUsd / (d.ai.capUsd || 1) > 0.8 ? 'warning' : 'brand'}
                label={S.dash.aiOf(usd(d.ai.spentUsd), usd(d.ai.capUsd))}
              />
              <p className="muted small">{S.dash.aiUsage(d.ai.calls30d, d.ai.tokens30d)}</p>
              {d.ai.exhausted && <Notice tone="warning">{S.dash.aiCapReached}</Notice>}
            </>
          ) : (
            <p className="muted">{S.dash.aiUnknown}</p>
          )}
        </Section>
      </div>
    </div>
  );
}

function Tile({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      <div className="tile-sub">{children}</div>
    </div>
  );
}

function DecisionList({ items, empty }: { items: DashboardDecision[]; empty: string }) {
  if (!items.length) return <Empty title={empty} />;
  return (
    <ul className="plain-list dash-list">
      {items.map((d) => (
        <li key={d.ref}>
          <div>
            <span className="ref">{d.ref}</span>{' '}
            <RouteLink to={{ view: 'decision', ref: d.ref }} className="title-link">
              {d.title}
            </RouteLink>
          </div>
          <div className="badges">
            <Status status={d.status} />
            <Health score={d.healthScore} />
            {d.reasons.map((r) => (
              <span key={r} className="lozenge">
                {r === 'EXCEPTIONS' ? S.dash.reasons.EXCEPTIONS(d.exceptions90d) : S.dash.reasons[r]}
              </span>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Horizontal bars, one series: label, bar, value as text. */
function Bars({ rows, caption, labelHead }: { rows: [string, number][]; caption: string; labelHead: string }) {
  const max = Math.max(1, ...rows.map(([, n]) => n));
  return (
    <table className="bars">
      <caption className="visually-hidden">{caption}</caption>
      <thead className="visually-hidden">
        <tr>
          <th scope="col">{labelHead}</th>
          <th scope="col">{S.dash.count}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, n]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td className="bar-cell">
              <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true" focusable="false">
                <rect className="bar-track" x="0" y="0" width="100" height="8" />
                {n > 0 && <rect className="bar-fill" x="0" y="0" width={Math.max(1, (n / max) * 100)} height="8" />}
              </svg>
            </td>
            <td className="bar-value">{int.format(n)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Meter({ value, tone, label }: { value: number; tone: 'brand' | 'warning' | 'danger'; label: string }) {
  const v = Math.min(Math.max(value, 0), 1);
  return (
    <svg
      className={`meter meter-${tone}`}
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v * 100)}
      aria-label={label}
    >
      <rect className="bar-track" x="0" y="0" width="100" height="8" />
      {v > 0 && <rect className="bar-fill" x="0" y="0" width={Math.max(1, v * 100)} height="8" />}
    </svg>
  );
}

const W = 600;
const H = 140;
const PAD_B = 20;
const dayLabel = (day: string) => formatDate(`${day}T12:00:00Z`);

/** Daily columns with a native tooltip per bar, and the same numbers as a table. */
function Columns({ days }: { days: { day: string; count: number }[] }) {
  const max = Math.max(1, ...days.map((d) => d.count));
  const slot = W / days.length;
  const plotH = H - PAD_B - 14;
  return (
    <figure className="columns">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={S.dash.perDay}>
        <line className="axis" x1="0" x2={W} y1={H - PAD_B} y2={H - PAD_B} />
        <text className="axis-label" x="0" y="10">
          {max}
        </text>
        <line className="grid" x1="0" x2={W} y1="14" y2="14" />
        {days.map((d, i) => {
          const h = (d.count / max) * plotH;
          return (
            <g key={d.day}>
              <title>{S.dash.barLabel(dayLabel(d.day), d.count)}</title>
              <rect className="hit" x={i * slot} y="0" width={slot} height={H - PAD_B} />
              {d.count > 0 && (
                <rect
                  className="bar-fill"
                  x={i * slot + slot * 0.15}
                  y={H - PAD_B - h}
                  width={slot * 0.7}
                  height={h}
                  rx="2"
                />
              )}
            </g>
          );
        })}
        <text className="axis-label" x="0" y={H - 4}>
          {dayLabel(days[0]!.day)}
        </text>
        <text className="axis-label" x={W} y={H - 4} textAnchor="end">
          {dayLabel(days[days.length - 1]!.day)}
        </text>
      </svg>
      <details>
        <summary>{S.dash.viewTable}</summary>
        <table className="data-table">
          <caption className="visually-hidden">{S.dash.perDay}</caption>
          <thead>
            <tr>
              <th scope="col">{S.dash.day}</th>
              <th scope="col">{S.dash.count}</th>
            </tr>
          </thead>
          <tbody>
            {days
              .filter((d) => d.count > 0)
              .map((d) => (
                <tr key={d.day}>
                  <td>{dayLabel(d.day)}</td>
                  <td>{d.count}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
