import { S } from '../../../src/frontend/strings';
import { ApiError, call } from './api';
import { asMyWork, groupByDecision } from './mywork';
import { Empty, ErrorState, ExternalLink, Notice, RouteLink, Skeleton, useLoad } from './ui';

/** Decisions that apply to the caller's open assigned work items (resolver `getMyWorkDecisions`). */
export function MyWork() {
  const [load, retry] = useLoad('mywork', async () => {
    const d = asMyWork(await call<unknown>('getMyWorkDecisions'));
    if (!d) throw new ApiError('BAD_RESPONSE');
    return d;
  });
  if (load.state === 'loading') return <Skeleton lines={5} label={S.myWork.loading} />;
  if (load.state === 'error') return <ErrorState message={S.myWork.error} onRetry={retry} />;
  const rows = groupByDecision(load.data);
  return (
    <>
      <p className="summary" aria-live="polite">
        {S.myWork.checked(load.data.checked)}
      </p>
      {load.data.notes.map((n) => (
        <Notice key={n}>{n}</Notice>
      ))}
      {rows.length === 0 ? (
        <Empty title={S.myWork.emptyTitle}>
          <p>{S.myWork.emptyHelp}</p>
        </Empty>
      ) : (
        <ul className="mywork">
          {rows.map((d) => (
            <li key={d.decisionId}>
              <span className="ref">{d.decisionId}</span>{' '}
              <RouteLink to={{ view: 'decision', ref: d.decisionId }} className="title-link">
                {d.title}
              </RouteLink>{' '}
              {d.conflict && <span className="lozenge tone-danger">{S.myWork.openConflict}</span>}
              <p className="muted small">
                {S.myWork.appliesTo}:{' '}
                {d.workItems.map((w, i) => (
                  <span key={w.issueKey}>
                    {i > 0 && ', '}
                    {w.url ? <ExternalLink href={w.url}>{w.issueKey}</ExternalLink> : w.issueKey}
                    {w.summary && ` ${w.summary}`}
                  </span>
                ))}
              </p>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
