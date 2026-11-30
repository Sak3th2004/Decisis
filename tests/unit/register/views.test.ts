// Register Custom UI: URL state, and server-rendered views for filters, detail null fields and the dashboard.
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/bridge', () => ({
  invoke: vi.fn(),
  router: { open: vi.fn(() => Promise.resolve()) },
  view: { changeWindowTitle: vi.fn(() => Promise.resolve()) },
}));

import { S } from '../../../src/frontend/strings';
import type { Dashboard as DashboardT, DecisionDetail, TimelineEntry } from '../../../src/ui-api/types';
import { Dashboard } from '../../../static/register/src/Dashboard';
import { Detail, asGraph, describe as describeEvent } from '../../../static/register/src/Detail';
import { Register } from '../../../static/register/src/Register';
import {
  EMPTY_FILTERS,
  hasFilters,
  listPayload,
  parseLocation,
  toLocation,
  type Filters,
} from '../../../static/register/src/nav';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

describe('Register URL state', () => {
  it('round-trips list filters through the query string, omitting defaults', () => {
    const filters: Filters = {
      q: 'soap gateway',
      status: 'ACCEPTED',
      project: 'PAY',
      space: 'ENG',
      owner: 'acc-1',
      health: 'pressure',
      sort: 'health',
    };
    const loc = toLocation({ view: 'list', filters });
    expect(parseLocation(loc)).toEqual({ view: 'list', filters });
    expect(toLocation({ view: 'list', filters: EMPTY_FILTERS })).toEqual({ pathname: '/', search: '' });
    expect(toLocation({ view: 'list', filters: { ...EMPTY_FILTERS, status: 'PROPOSED' } }).search).toBe(
      '?status=PROPOSED',
    );
  });

  it('ignores unknown values instead of failing', () => {
    expect(parseLocation({ pathname: '/', search: '?status=MAYBE&health=great&sort=random&x=1' })).toEqual({
      view: 'list',
      filters: EMPTY_FILTERS,
    });
    expect(parseLocation({ pathname: '/somewhere/else' })).toEqual({ view: 'list', filters: EMPTY_FILTERS });
  });

  it('routes decision deep links (case-insensitive) and the dashboard', () => {
    expect(parseLocation({ pathname: '/decision/dec-12' })).toEqual({ view: 'decision', ref: 'DEC-12' });
    expect(parseLocation({ pathname: '/decision/DEC-12/' })).toEqual({ view: 'decision', ref: 'DEC-12' });
    expect(parseLocation({ pathname: '/dashboard' })).toEqual({ view: 'dashboard' });
    expect(toLocation({ view: 'decision', ref: 'DEC-3' })).toEqual({ pathname: '/decision/DEC-3' });
  });

  it('builds the listDecisions payload and knows when filters are active', () => {
    expect(listPayload(EMPTY_FILTERS, null, 50)).toEqual({
      query: undefined,
      status: undefined,
      project: undefined,
      space: undefined,
      owner: undefined,
      health: undefined,
      sort: 'activity',
      cursor: null,
      limit: 50,
    });
    expect(listPayload({ ...EMPTY_FILTERS, status: 'REJECTED' }, 'c', 10)).toMatchObject({
      status: ['REJECTED'],
      cursor: 'c',
    });
    expect(hasFilters(EMPTY_FILTERS)).toBe(false);
    expect(hasFilters({ ...EMPTY_FILTERS, sort: 'newest' })).toBe(false);
    expect(hasFilters({ ...EMPTY_FILTERS, owner: 'none' })).toBe(true);
  });
});

describe('Register filters', () => {
  it('shows the chosen filters, keeps a linked value selectable without facets, and offers to clear', () => {
    const out = html(
      h(Register, {
        filters: { ...EMPTY_FILTERS, status: 'ACCEPTED', project: 'PAY', owner: 'acc-me', health: 'watch' },
        me: 'acc-me',
      }),
    );
    expect(out).toContain('<option value="ACCEPTED" selected="">');
    expect(out).toContain('<option value="PAY" selected="">PAY</option>');
    expect(out).toContain(`<option value="acc-me" selected="">${S.ownerMe}</option>`);
    expect(out).toContain(`<option value="none">${S.noOwner}</option>`);
    expect(out).toContain('<option value="watch" selected="">');
    expect(out).toContain(S.clearFilters);
    for (const id of ['f-status', 'f-project', 'f-space', 'f-owner', 'f-health', 'f-sort'])
      expect(out).toContain(`<label for="${id}">`);
    expect(out).toContain('aria-busy="true"');
  });

  it('disables sorting while a text search ranks by relevance, and hides "clear" without filters', () => {
    const searching = html(h(Register, { filters: { ...EMPTY_FILTERS, q: 'queue' }, me: null }));
    expect(searching).toMatch(/<select id="f-sort" disabled="">/);
    expect(searching).not.toContain(`>${S.ownerMe}<`);
    const plain = html(h(Register, { filters: EMPTY_FILTERS, me: null }));
    expect(plain).not.toContain(S.clearFilters);
  });
});

const bare: DecisionDetail = {
  id: 'id-1',
  ref: 'DEC-1',
  title: 'One queue',
  statement: 'Use one queue',
  rationale: null,
  alternatives: [],
  status: 'ACCEPTED',
  scope: { projects: [], spaces: [], components: [], labels: [], global: false },
  owner: null,
  decidedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
  version: 1,
  confidence: 0.9,
  healthScore: null,
  supersededBy: null,
  predicates: [],
  sources: [],
  hiddenSources: 0,
  timeline: [],
  timelineTotal: 0,
  conflicts: [],
  hiddenConflicts: 0,
  notes: [],
  unavailable: [],
  canManage: false,
  allowedTransitions: [],
};
const event = (over: Partial<TimelineEntry>): TimelineEntry => ({
  id: Math.random().toString(),
  type: 'CAPTURED',
  at: '2026-11-01T00:00:00.000Z',
  actor: null,
  issueKey: null,
  note: null,
  from: null,
  to: null,
  version: null,
  pageId: null,
  ...over,
});

describe('Decision detail', () => {
  it('shows status actions only to a caller who may manage the decision', () => {
    expect(html(h(Detail, { d: bare }))).not.toContain(S.detail.manage.title);
    const out = html(
      h(Detail, { d: { ...bare, status: 'DEPRECATED', canManage: true, allowedTransitions: ['ACCEPTED'] } }),
    );
    expect(out).toContain(S.detail.manage.title);
    expect(out).toContain(`>${S.detail.manage.reinstate}</button>`);
    expect(out).toContain('<label for="manage-note">');
    const accepted = html(
      h(Detail, { d: { ...bare, canManage: true, allowedTransitions: ['DEPRECATED', 'SUPERSEDED'] } }),
    );
    expect(accepted).toContain(`>${S.detail.manage.action.DEPRECATED}</button>`);
    expect(accepted).toContain(`>${S.detail.manage.action.SUPERSEDED}</button>`);
  });

  it('renders every null or empty field as a designed state, without optional panels', () => {
    const out = html(h(Detail, { d: bare }));
    for (const s of [
      S.detail.noRationaleTitle,
      S.detail.noAlternatives,
      S.detail.noGuardRules,
      S.detail.noConflicts,
      S.detail.noExceptions,
      S.detail.scopeEverywhere,
      S.noOwner,
      S.notDated,
      S.health.unscored,
    ])
      expect(out).toContain(esc(s));
    expect(out).not.toContain(S.detail.health + '</h2>');
    expect(out).not.toContain(S.detail.contradictions);
    expect(out).toContain(S.detail.impactLoading); // connected work loads on its own after the decision
    expect(out).not.toContain(esc(S.detail.unavailable([S.detail.blockName.health])));
    expect(out).not.toContain('undefined');
    expect(out).not.toContain('null');
  });

  it('renders sources, rules, conflicts, exceptions, successor and the optional blocks when present', () => {
    const d: DecisionDetail = {
      ...bare,
      status: 'SUPERSEDED',
      rationale: 'It is being retired',
      owner: { accountId: 'a', name: 'Ana Lima' },
      healthScore: 42,
      scope: { projects: ['PAY'], spaces: [], components: [], labels: ['api'], global: false },
      supersededBy: { ref: 'DEC-2', title: 'Successor' },
      predicates: [{ polarity: 'MUST_NOT', subject: 'SOAP gateway', conditionText: null, quote: 'No new endpoints' }],
      sources: [
        {
          type: 'CONFLUENCE_DECISION_ITEM',
          url: 'https://site.example/wiki/x',
          excerpt: 'excerpt',
          capturedAt: bare.createdAt,
        },
      ],
      hiddenSources: 2,
      conflicts: [
        {
          id: 'c1',
          issueKey: 'PAY-9',
          issueLink: '/browse/PAY-9',
          state: 'OPEN',
          verified: true,
          confidence: 0.8,
          decisionQuote: 'No new endpoints',
          workItemQuote: 'Add an endpoint',
          explanation: 'Adds what the decision forbids',
          resolvedBy: null,
          resolutionNote: null,
          createdAt: bare.createdAt,
          updatedAt: bare.createdAt,
        },
      ],
      timeline: [
        event({ type: 'CAPTURED', to: 'ACCEPTED' }),
        event({
          type: 'EXCEPTION_GRANTED',
          issueKey: 'PAY-7',
          note: 'Legacy client',
          actor: { accountId: 'b', name: 'Bo' },
        }),
      ],
      timelineTotal: 40,
      health: {
        score: 42,
        underPressure: true,
        penalties: { noRationale: 25, noOwner: 15, openConflicts: 6, exceptions: 12, staleButActive: 0 },
        inputs: {
          hasRationale: false,
          hasOwner: false,
          openConflicts30d: 1,
          exceptions90d: 3,
          ageDays: 30,
          linkedActivity30d: 0,
        },
      },
      unavailable: ['contradictions'],
      contradictions: [
        {
          ref: 'DEC-5',
          title: 'Other',
          status: 'PROPOSED',
          explanation: 'Opposite',
          verified: false,
          decisionId: 'other-uuid',
          verdict: 'CONFLICT',
          confidence: 0.7,
          quotes: { thisDecision: 'Use SOAP for partners', otherDecision: 'Never use SOAP' },
          at: '2026-11-01T00:00:00.000Z',
        },
      ],
    };
    const out = html(
      h(Detail, {
        d,
        graph: {
          nodes: [
            { id: 'decision:DEC-1', type: 'decision', label: 'Root itself' },
            { id: 'team:1', type: 'team', label: 'Payments' },
          ],
          edges: [{ from: 'decision:DEC-1', to: 'team:1', relation: 'owner' }],
          truncated: true,
          notes: ['partial'],
        },
      }),
    );
    expect(out).toContain(S.detail.supersededBy('DEC-2'));
    expect(out).toContain('It is being retired');
    expect(out).toContain('Ana Lima');
    expect(out).toContain(S.detail.polarity.MUST_NOT);
    expect(out).toContain('Add an endpoint');
    expect(out).toContain(S.verifiedConflict);
    expect(out).toContain('Legacy client');
    expect(out).toContain(S.detail.hiddenSources(2));
    expect(out).toContain(S.detail.timelineOlder(2, 40));
    expect(out).toContain(S.detail.healthFactorsLabel);
    expect(out).toContain(S.healthFactor.exceptions(3));
    expect(out).toContain('-12');
    expect(out).toContain('Never use SOAP');
    expect(out).toContain(esc(S.detail.unavailable([S.detail.blockName.contradictions])));
    expect(out).toContain(S.detail.contradictions);
    expect(out).toContain('Payments');
    expect(out).toContain('partial');
    expect(out).toContain(S.detail.impactTruncated);
    expect(out).toContain(S.detail.impactTypes.team);
    expect(out).not.toContain('Root itself');
    expect(out).toContain('>PAY</span>');
  });

  it('describes timeline events in plain words, with work item keys only when given', () => {
    expect(describeEvent(event({ type: 'CAPTURED', to: 'PROPOSED' }))).toBe(
      S.timelineEvent.CAPTURED(S.status.PROPOSED),
    );
    expect(describeEvent(event({ type: 'EDITED', version: 3 }))).toBe('Edited (version 3)');
    expect(describeEvent(event({ type: 'CONFLICT_RAISED', issueKey: 'PAY-1' }))).toBe('Conflict raised on PAY-1');
    expect(describeEvent(event({ type: 'DISMISSED', issueKey: 'PAY-1', note: 'not related' }))).toBe(
      'Conflict dismissed on PAY-1 — “not related”',
    );
    expect(describeEvent(event({ type: 'LINKED', pageId: '12' }))).toBe(`Linked ${S.timelineLinkedPage}`);
    expect(describeEvent(event({ type: 'EXCEPTION_GRANTED' }))).toBe('Exception granted');
  });

  it('accepts impact graph data only in a valid shape', () => {
    const g = { nodes: [{ id: 'a', type: 'User', label: 'A' }, { id: 5 }], edges: [] };
    expect(asGraph({ ok: true, data: g })).toEqual({ nodes: [g.nodes[0]], edges: [], truncated: false, notes: [] });
    expect(asGraph(g)?.nodes).toHaveLength(1);
    expect(asGraph({ ok: false, error: { code: 'X', message: 'm' } })).toBeNull();
    expect(asGraph({ nodes: 'x' })).toBeNull();
    expect(asGraph(null)).toBeNull();
  });
});

const days = Array.from({ length: 30 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, '0')}`, count: 0 }));
const emptyDash: DashboardT = {
  generatedAt: '2026-11-30T12:00:00.000Z',
  decisions: {
    total: 0,
    byStatus: { PROPOSED: 0, ACCEPTED: 0, SUPERSEDED: 0, DEPRECATED: 0, REJECTED: 0 },
    missingRationale: 0,
    missingOwner: 0,
    underPressure: 0,
  },
  conflicts: {
    open: 0,
    opened7d: 0,
    opened30d: 0,
    byState: { OPEN: 0, ACKNOWLEDGED: 0, SUPERSEDING: 0, DISMISSED: 0, RESOLVED: 0 },
    dismissalRate: null,
    handled: 0,
  },
  capture: { last30d: 0, bySource: [], byDay: days },
  ai: null,
  underPressure: [],
  needsAttention: [],
  hidden: 0,
};

describe('Dashboard', () => {
  it('shows real zeroes and written empty states instead of empty charts', () => {
    const out = html(h(Dashboard, { d: emptyDash }));
    for (const s of [
      S.dash.perDayEmpty,
      S.dash.bySourceEmpty,
      S.dash.byStateEmpty,
      S.dash.aiUnknown,
      S.dash.underPressureEmpty,
      S.dash.attentionEmpty,
      S.dash.noneHandled,
    ])
      expect(out).toContain(esc(s));
    expect(out).not.toContain('<svg');
  });

  it('draws charts with a table view, a spend meter and decision lists', () => {
    const d: DashboardT = {
      ...emptyDash,
      decisions: { ...emptyDash.decisions, total: 3, byStatus: { ...emptyDash.decisions.byStatus, ACCEPTED: 3 } },
      conflicts: {
        ...emptyDash.conflicts,
        open: 2,
        byState: { ...emptyDash.conflicts.byState, OPEN: 2, DISMISSED: 1 },
        dismissalRate: 1,
        handled: 1,
      },
      capture: {
        last30d: 3,
        bySource: [{ type: 'JIRA_COMMENT', count: 3 }],
        byDay: days.map((x, i) => (i === 29 ? { ...x, count: 3 } : x)),
      },
      ai: { spentUsd: 1.45, capUsd: 1.5, exhausted: true, calls30d: 10, tokens30d: 5000 },
      underPressure: [
        {
          ref: 'DEC-4',
          title: 'Pressured',
          status: 'ACCEPTED',
          healthScore: 30,
          exceptions90d: 3,
          reasons: ['LOW_HEALTH', 'EXCEPTIONS'],
        },
      ],
      hidden: 2,
    };
    const out = html(h(Dashboard, { d }));
    expect(out).toContain(S.dash.viewTable);
    expect(out).toContain('role="meter"');
    expect(out).toContain('aria-valuenow="97"');
    expect(out).toContain('meter-danger');
    expect(out).toContain(S.dash.aiCapReached);
    expect(out).toContain(S.sourceLabel.JIRA_COMMENT);
    expect(out).toContain('Pressured');
    expect(out).toContain(S.dash.reasons.EXCEPTIONS(3));
    expect(out).toContain(S.dash.hidden(2));
    expect(out).toContain('100%');
  });
});
