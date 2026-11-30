import { Suspense, useEffect, useState } from 'react';
import { view } from '@forge/bridge';
import type { ConflictState, DecisionStatus } from '../../../src/contracts';
import { S } from '../../../src/frontend/strings';
import type { DecisionDetail, HealthView, ImpactGraphView, TimelineEntry } from '../../../src/ui-api/types';
import { ApiError, call, errorCode } from './api';
import { ImpactGraph } from './lazyGraph';
import type { Filters } from './nav';
import {
  Empty,
  ErrorState,
  ExternalLink,
  Health,
  Notice,
  Person,
  RouteLink,
  Section,
  Skeleton,
  Status,
  Verified,
  When,
  useLoad,
  valueOf,
} from './ui';

export function DetailPage({ refId, backTo }: { refId: string; backTo: Filters }) {
  const [load, retry] = useLoad(refId, () => call<DecisionDetail>('getDecisionDetail', { ref: refId }));

  useEffect(() => {
    if (load.state === 'ready')
      void view.changeWindowTitle(`${load.data.ref} ${load.data.title}`).catch(() => undefined);
  }, [load]);

  return (
    <>
      <RouteLink to={{ view: 'list', filters: backTo }} className="back">
        {S.backToList}
      </RouteLink>
      {load.state === 'loading' && <Skeleton lines={8} label={S.detail.loading} />}
      {load.state === 'error' &&
        (load.code === 'NOT_FOUND' || load.code === 'INVALID_INPUT' ? (
          <Empty title={S.detail.notFoundTitle}>
            <p>{S.detail.notFoundHelp}</p>
          </Empty>
        ) : (
          <ErrorState message={S.detail.error} onRetry={retry} />
        ))}
      {load.state === 'ready' && <Detail d={load.data} onChanged={retry} />}
    </>
  );
}

/** `graph` is for rendering without a resolver call (tests); normally the section loads its own data. */
export function Detail({
  d,
  graph,
  onChanged = () => undefined,
}: {
  d: DecisionDetail;
  graph?: ImpactGraphView;
  onChanged?: () => void;
}) {
  const firstSource = d.sources[0];
  const exceptions = d.timeline.filter((t) => t.type === 'EXCEPTION_GRANTED').reverse();
  return (
    <article className="detail" aria-labelledby="detail-title">
      <header className="detail-head">
        <div className="eyebrow">
          <span className="ref">{d.ref}</span>
          <Status status={d.status} />
          <Health score={d.healthScore} />
        </div>
        <h1 id="detail-title">{d.title}</h1>
      </header>
      {d.canManage && d.allowedTransitions.length > 0 && <Manage d={d} onChanged={onChanged} />}

      {d.supersededBy && (
        <Notice tone="warning">
          <strong>{S.detail.supersededBy(d.supersededBy.ref)}</strong>
          {d.supersededBy.title && <> — {d.supersededBy.title}</>}. {S.detail.supersededHelp}{' '}
          <RouteLink to={{ view: 'decision', ref: d.supersededBy.ref }}>{S.detail.openSuccessor}</RouteLink>
        </Notice>
      )}
      {d.notes.map((n) => (
        <Notice key={n}>{n}</Notice>
      ))}
      {d.unavailable.length > 0 && (
        <Notice tone="warning">{S.detail.unavailable(d.unavailable.map((b) => S.detail.blockName[b]))}</Notice>
      )}

      <div className="detail-grid">
        <div className="detail-main">
          <Section id="s-statement" title={S.detail.statement}>
            <blockquote className="statement-quote">{d.statement}</blockquote>
            {firstSource && (
              <ExternalLink href={firstSource.url} className="source-link">
                {S.detail.openSource}: {S.sourceLabel[firstSource.type]}
              </ExternalLink>
            )}
          </Section>

          <Section id="s-rationale" title={S.detail.rationale}>
            {d.rationale ? (
              <p className="prose">{d.rationale}</p>
            ) : (
              <div className="cta">
                <p className="cta-title">{S.detail.noRationaleTitle}</p>
                <p className="muted">{S.detail.noRationaleHelp}</p>
                {firstSource && (
                  <ExternalLink href={firstSource.url} className="button">
                    {S.detail.addRationale}
                  </ExternalLink>
                )}
              </div>
            )}
          </Section>

          <Section id="s-alternatives" title={S.detail.alternatives}>
            {d.alternatives.length ? (
              <ul className="plain-list">
                {d.alternatives.map((a) => (
                  <li key={a.option}>
                    <strong>{a.option}</strong>
                    {a.reasonRejected && (
                      <p className="muted">
                        {S.detail.rejectedBecause}: {a.reasonRejected}
                      </p>
                    )}
                    {a.quote && <blockquote className="small-quote">{a.quote}</blockquote>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{S.detail.noAlternatives}</p>
            )}
          </Section>

          <Section id="s-rules" title={S.detail.guardRules} help={S.detail.guardRulesHelp}>
            {d.predicates.length ? (
              <ul className="plain-list">
                {d.predicates.map((p, i) => (
                  <li key={i} className="rule">
                    <span className={`lozenge polarity-${p.polarity.toLowerCase()}`}>
                      {S.detail.polarity[p.polarity]}
                    </span>{' '}
                    <strong>{p.subject}</strong>
                    {p.conditionText && (
                      <span className="muted">
                        {' '}
                        · {S.detail.when}: {p.conditionText}
                      </span>
                    )}
                    <blockquote className="small-quote" aria-label={S.detail.quoted}>
                      {p.quote}
                    </blockquote>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{S.detail.noGuardRules}</p>
            )}
          </Section>

          <Section id="s-conflicts" title={S.detail.conflicts}>
            {d.conflicts.length ? (
              <ul className="plain-list">
                {d.conflicts.map((c) => (
                  <li key={c.id} className="conflict">
                    <div className="conflict-head">
                      <ExternalLink href={c.issueLink} className="issue-key">
                        {c.issueKey}
                      </ExternalLink>
                      <span className={`lozenge state-${c.state.toLowerCase()}`}>{stateLabel(c.state)}</span>
                      <Verified verified={c.verified} />
                      <span className="muted">{S.confidence(c.confidence)}</span>
                      <span className="muted push">
                        <When iso={c.updatedAt} relative />
                      </span>
                    </div>
                    <div className="quotes">
                      <figure>
                        <figcaption>{S.detail.workItemSays}</figcaption>
                        <blockquote>{c.workItemQuote || S.noQuote}</blockquote>
                      </figure>
                      <figure>
                        <figcaption>{S.detail.decisionSays}</figcaption>
                        <blockquote>{c.decisionQuote || S.noQuote}</blockquote>
                      </figure>
                    </div>
                    {c.explanation && <p className="muted">{c.explanation}</p>}
                    {(c.resolutionNote || c.resolvedBy) && (
                      <p className="resolution">
                        {c.resolutionNote && <q>{c.resolutionNote}</q>}{' '}
                        {c.resolvedBy && (
                          <span className="muted">{S.detail.resolvedBy(c.resolvedBy.name ?? S.unknownOwner)}</span>
                        )}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{S.detail.noConflicts}</p>
            )}
            {d.hiddenConflicts > 0 && <p className="muted small">{S.detail.hiddenConflicts(d.hiddenConflicts)}</p>}
          </Section>

          <Section id="s-exceptions" title={S.detail.exceptions} help={S.detail.exceptionsHelp}>
            {exceptions.length ? (
              <ul className="plain-list">
                {exceptions.map((e) => (
                  <li key={e.id} className="exception">
                    {e.note ? <q>{e.note}</q> : <span className="muted">{S.noQuote}</span>}
                    <div className="muted small">
                      {e.issueKey && <>{S.timelineOn(e.issueKey)} · </>}
                      {e.actor ? S.timelineBy(e.actor.name ?? S.unknownOwner) : S.timelineSystem} · <When iso={e.at} />
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{S.detail.noExceptions}</p>
            )}
          </Section>

          {d.contradictions && d.contradictions.length > 0 && (
            <Section id="s-contradictions" title={S.detail.contradictions} help={S.detail.contradictionsHelp}>
              <ul className="plain-list">
                {d.contradictions.map((c) => (
                  <li key={c.ref} className="conflict">
                    <div className="conflict-head">
                      <RouteLink to={{ view: 'decision', ref: c.ref }} className="issue-key">
                        {c.ref}
                      </RouteLink>
                      <span>{c.title}</span>
                      <Status status={c.status} />
                      <span className="lozenge">{c.verified ? S.detail.verified : S.detail.unverified}</span>
                    </div>
                    {(c.quotes.thisDecision || c.quotes.otherDecision) && (
                      <div className="quotes">
                        <figure>
                          <figcaption>{S.detail.thisSays}</figcaption>
                          <blockquote>{c.quotes.thisDecision || S.noQuote}</blockquote>
                        </figure>
                        <figure>
                          <figcaption>{S.detail.otherSays(c.ref)}</figcaption>
                          <blockquote>{c.quotes.otherDecision || S.noQuote}</blockquote>
                        </figure>
                      </div>
                    )}
                    <p className="muted">{c.explanation}</p>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          {graph ? <ImpactView refId={d.ref} graph={graph} /> : <Impact refId={d.ref} />}

          <Section id="s-timeline" title={S.detail.timeline}>
            <ol className="timeline">
              {[...d.timeline].reverse().map((e) => (
                <li key={e.id} className={`event event-${e.type.toLowerCase()}`}>
                  <span className="event-dot" aria-hidden="true" />
                  <div>
                    <div>{describe(e)}</div>
                    <div className="muted small">
                      {e.actor ? S.timelineBy(e.actor.name ?? S.unknownOwner) : S.timelineSystem} · <When iso={e.at} />
                    </div>
                  </div>
                </li>
              ))}
            </ol>
            {d.timelineTotal > d.timeline.length && (
              <p className="muted small">{S.detail.timelineOlder(d.timeline.length, d.timelineTotal)}</p>
            )}
          </Section>
        </div>

        <aside className="detail-side">
          <Section id="s-details" title={S.detail.details}>
            <dl className="facts">
              <dt>{S.detail.owner}</dt>
              <dd>
                <Person person={d.owner} />
              </dd>
              <dt>{S.detail.decided}</dt>
              <dd>{d.decidedAt ? <When iso={d.decidedAt} /> : <span className="muted">{S.notDated}</span>}</dd>
              <dt>{S.detail.captured}</dt>
              <dd>
                <When iso={d.createdAt} />
              </dd>
              <dt>{S.detail.lastActivity}</dt>
              <dd>
                <When iso={d.updatedAt} relative />
              </dd>
              <dt>{S.detail.version}</dt>
              <dd>{d.version}</dd>
              <dt>{S.detail.confidence}</dt>
              <dd>{S.detail.percent(d.confidence)}</dd>
            </dl>
          </Section>

          {d.health && (
            <Section id="s-health" title={S.detail.health}>
              <p className="metric">
                {S.healthScore(d.health.score)}
                {d.health.underPressure && (
                  <span className="lozenge health-pressure">{S.detail.healthUnderPressure}</span>
                )}
              </p>
              {healthFactors(d.health).length ? (
                <ul className="plain-list factors" aria-label={S.detail.healthFactorsLabel}>
                  {healthFactors(d.health).map((f) => (
                    <li key={f.label}>
                      <span>{f.label}</span>
                      <span className="factor-points">{f.points}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">{S.detail.healthNoFactors}</p>
              )}
            </Section>
          )}

          <Section id="s-scope" title={S.detail.scope}>
            <Scope scope={d.scope} />
          </Section>

          <Section id="s-sources" title={S.detail.sources}>
            <ul className="plain-list">
              {d.sources.map((s) => (
                <li key={s.url} className="source">
                  <ExternalLink href={s.url}>{S.sourceLabel[s.type]}</ExternalLink>
                  <span className="muted small">
                    {' '}
                    · <When iso={s.capturedAt} />
                  </span>
                  {s.excerpt && <blockquote className="small-quote">{s.excerpt}</blockquote>}
                </li>
              ))}
            </ul>
            {d.hiddenSources > 0 && <p className="muted small">{S.detail.hiddenSources(d.hiddenSources)}</p>}
          </Section>
        </aside>
      </div>
    </article>
  );
}

const stateLabel = (s: ConflictState) => S.stateLabel[s];

const M = S.detail.manage;
const REF = /^DEC-\d{1,9}$/;
const actionLabel = (from: DecisionStatus, to: DecisionStatus) =>
  from === 'DEPRECATED' && to === 'ACCEPTED' ? M.reinstate : M.action[to];

/** Status buttons and the two-step "superseded by" flow; shown only when the caller may manage the decision. */
export function Manage({ d, onChanged }: { d: DecisionDetail; onChanged: () => void }) {
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<'idle' | 'enter' | 'confirm'>('idle');
  const [successor, setSuccessor] = useState('');
  const [found, setFound] = useState<DecisionDetail | null>(null);

  const run = async (work: () => Promise<unknown>, after: () => void) => {
    setPending(true);
    setError(null);
    try {
      await work();
      after();
    } catch (e) {
      setError(M.error[errorCode(e)] ?? M.errorOther);
    } finally {
      setPending(false);
    }
  };
  const change = (to: DecisionStatus) =>
    run(() => call('changeDecisionStatus', { decisionRef: d.ref, to, note: note.trim() || undefined }), onChanged);
  const lookUp = () => {
    const ref = successor.trim().toUpperCase();
    if (!REF.test(ref)) return setError(M.badRef);
    if (ref === d.ref) return setError(M.selfRef);
    void run(
      async () => setFound(await call<DecisionDetail>('getDecisionDetail', { ref })),
      () => setStep('confirm'),
    );
  };
  const confirm = () =>
    found &&
    run(
      () =>
        call('supersedeDecision', {
          decisionRef: d.ref,
          successorRef: found.ref,
          note: note.trim() || undefined,
        }),
      onChanged,
    );
  const cancel = () => {
    setStep('idle');
    setFound(null);
    setError(null);
  };

  return (
    <section className="manage" aria-labelledby="manage-title" aria-busy={pending}>
      <h2 id="manage-title" className="manage-title">
        {M.title}
      </h2>
      <p className="muted">{M.help}</p>
      <div className="field">
        <label htmlFor="manage-note">{M.note}</label>
        <input
          id="manage-note"
          value={note}
          maxLength={2000}
          disabled={pending}
          onChange={(e) => setNote(valueOf(e))}
        />
      </div>
      {step === 'idle' && (
        <div className="manage-actions">
          {d.allowedTransitions.map((to) =>
            to === 'SUPERSEDED' ? (
              <button key={to} type="button" disabled={pending} onClick={() => setStep('enter')}>
                {M.action.SUPERSEDED}
              </button>
            ) : (
              <button
                key={to}
                type="button"
                className={to === 'ACCEPTED' ? 'primary' : undefined}
                disabled={pending}
                onClick={() => void change(to)}
              >
                {actionLabel(d.status, to)}
              </button>
            ),
          )}
        </div>
      )}
      {step === 'enter' && (
        <form
          className="manage-actions"
          onSubmit={(e) => {
            e.preventDefault();
            lookUp();
          }}
        >
          <div className="field">
            <label htmlFor="manage-successor">{M.successor}</label>
            <input
              id="manage-successor"
              autoFocus
              value={successor}
              disabled={pending}
              aria-describedby="manage-successor-help"
              autoComplete="off"
              onChange={(e) => setSuccessor(valueOf(e))}
            />
            <span id="manage-successor-help" className="muted">
              {M.successorHelp}
            </span>
          </div>
          <button type="submit" className="primary" disabled={pending}>
            {M.next}
          </button>
          <button type="button" className="subtle" disabled={pending} onClick={cancel}>
            {M.cancel}
          </button>
        </form>
      )}
      {step === 'confirm' && found && (
        <div className="manage-confirm">
          <p>
            <strong>{M.confirmSupersede(d.ref, found.ref)}</strong> — {found.title} <Status status={found.status} />
          </p>
          <p className="muted">{M.confirmHelp}</p>
          <div className="manage-actions">
            <button autoFocus type="button" className="primary" disabled={pending} onClick={() => void confirm()}>
              {M.confirm}
            </button>
            <button type="button" className="subtle" disabled={pending} onClick={cancel}>
              {M.cancel}
            </button>
          </div>
        </div>
      )}
      {pending && <p className="muted">{M.working}</p>}
      {error && (
        <p className="manage-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** Each health rule that took points off, in plain words. */
export function healthFactors(h: HealthView): { label: string; points: number }[] {
  const p = h.penalties;
  const all: [number, string][] = [
    [p.noRationale, S.healthFactor.noRationale],
    [p.noOwner, S.healthFactor.noOwner],
    [p.openConflicts, S.healthFactor.openConflicts(h.inputs.openConflicts30d)],
    [p.exceptions, S.healthFactor.exceptions(h.inputs.exceptions90d)],
    [p.staleButActive, S.healthFactor.staleButActive],
  ];
  return all.filter(([points]) => points > 0).map(([points, label]) => ({ label, points: -points }));
}

export function describe(e: TimelineEntry): string {
  const label = (() => {
    switch (e.type) {
      case 'CAPTURED':
        return S.timelineEvent.CAPTURED(e.to && e.to in S.status ? S.status[e.to as keyof typeof S.status] : null);
      case 'EDITED':
        return S.timelineEvent.EDITED(e.version);
      default:
        return S.timelineEvent[e.type];
    }
  })();
  const where = e.issueKey ? ` ${S.timelineOn(e.issueKey)}` : e.pageId ? ` ${S.timelineLinkedPage}` : '';
  const note = e.note && e.type !== 'EXCEPTION_GRANTED' ? ` — “${e.note}”` : '';
  return `${label}${where}${note}`;
}

function Scope({ scope }: { scope: DecisionDetail['scope'] }) {
  const kinds = (['projects', 'spaces', 'components', 'labels'] as const).filter((k) => scope[k].length);
  if (scope.global || kinds.length === 0) return <p className="muted">{S.detail.scopeEverywhere}</p>;
  return (
    <dl className="scope">
      {kinds.map((k) => (
        <div key={k}>
          <dt>{S.detail.scopeKinds[k]}</dt>
          <dd>
            {scope[k].map((v) => (
              <span key={v} className="chip">
                {v}
              </span>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Teamwork Graph impact data from the `getImpactGraph` resolver, loaded after the decision itself. */
function Impact({ refId }: { refId: string }) {
  const [load, retry] = useLoad(`impact:${refId}`, async () => {
    const g = asGraph(await call<unknown>('getImpactGraph', { decisionId: refId }));
    if (!g) throw new ApiError('BAD_RESPONSE');
    return g;
  });
  if (load.state === 'ready') return <ImpactView refId={refId} graph={load.data} />;
  return (
    <Section id="s-impact" title={S.detail.impact} help={S.detail.impactHelp}>
      {load.state === 'loading' ? (
        <Skeleton lines={2} label={S.detail.impactLoading} />
      ) : (
        <ErrorState message={S.detail.impactError} onRetry={retry} />
      )}
    </Section>
  );
}

function ImpactView({ refId, graph }: { refId: string; graph: ImpactGraphView }) {
  const [list, setList] = useState(false);
  // the decision itself is the graph's root; everything else is what it touches
  const around = graph.nodes.filter((n) => n.id !== `decision:${refId}`);
  const groups = new Map<string, ImpactGraphView['nodes']>();
  for (const n of around) groups.set(n.type, [...(groups.get(n.type) ?? []), n]);
  return (
    <Section
      id="s-impact"
      title={S.detail.impact}
      help={S.detail.impactHelp}
      aside={<span className="muted small">{S.detail.impactEdges(graph.edges.length)}</span>}
    >
      {graph.notes.map((n) => (
        <Notice key={n}>{n}</Notice>
      ))}
      {graph.truncated && <p className="muted small">{S.detail.impactTruncated}</p>}
      {around.length === 0 ? (
        <p className="muted">{S.detail.impactEmpty}</p>
      ) : (
        <>
          <div className="segmented" role="group" aria-label={S.detail.graphToggle}>
            {([false, true] as const).map((l) => (
              <button key={String(l)} type="button" aria-pressed={list === l} onClick={() => setList(l)}>
                {l ? S.detail.listView : S.detail.graphView}
              </button>
            ))}
          </div>
          {list ? (
            <dl className="scope">
              {[...groups].map(([type, nodes]) => (
                <div key={type}>
                  <dt>{S.detail.impactTypes[type] ?? type}</dt>
                  <dd>
                    {nodes.map((n) =>
                      n.url ? (
                        <ExternalLink key={n.id} href={n.url} className="chip">
                          {n.label}
                        </ExternalLink>
                      ) : (
                        <span key={n.id} className="chip">
                          {n.label}
                        </span>
                      ),
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <Suspense fallback={<Skeleton lines={4} label={S.detail.impactLoading} />}>
              <ImpactGraph graph={graph} rootId={`decision:${refId}`} />
            </Suspense>
          )}
        </>
      )}
    </Section>
  );
}

/** Accepts the resolver envelope or bare data; anything malformed renders nothing. */
export function asGraph(raw: unknown): ImpactGraphView | null {
  const r = raw as { ok?: boolean; data?: unknown } | null;
  const g = (r && typeof r === 'object' && 'ok' in r ? (r.ok ? r.data : null) : r) as Partial<ImpactGraphView> | null;
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.edges)) return null;
  const nodes = g.nodes.filter(
    (n): n is ImpactGraphView['nodes'][number] =>
      !!n && typeof n.id === 'string' && typeof n.type === 'string' && typeof n.label === 'string',
  );
  const notes = Array.isArray(g.notes) ? g.notes.filter((n): n is string => typeof n === 'string') : [];
  return { nodes, edges: g.edges, truncated: g.truncated === true, notes };
}
