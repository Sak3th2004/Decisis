// Register dashboard: every number is computed from Forge SQL (and the AI spend status from KVS) on request,
// over the decisions the caller can view a source of. Decisions they cannot view are counted only as "not shown".
import { ConflictState, DecisionStatus, SourceType, decisionRef, err, ok, type ResolverResult } from '../contracts';
import type { Visibility } from '../actions/visibility';
import { fromSqlDate, num, toSqlDate, type Db } from '../db/db';
import { SourcesRepo } from '../db/sources';
import { HEALTH } from '../domain/health';
import type { SpendStatus } from '../intelligence/spend';
import { log } from '../platform/log';
import { OPEN_CONFLICT_STATES, message, visibleDecisionIds } from './decisions';
import type { AttentionReason, Dashboard, DashboardDecision } from './types';

export interface DashboardEnv {
  visibility: Visibility;
  /** AI spend so far and the cap; null or a throw = unknown */
  spend: () => Promise<SpendStatus | null>;
  now?: () => Date;
}

const DAY_MS = 86_400_000;
const LIVE: readonly DecisionStatus[] = ['ACCEPTED', 'PROPOSED'];
const LIST_MAX = 5;
/** shortcut: the dashboard reads at most this many decisions (most recently active first); precompute beyond */
export const DASHBOARD_SCAN = 2000;

const zeroes = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

type DecisionRaw = {
  id: unknown;
  seq: unknown;
  title: unknown;
  status: unknown;
  health_score: unknown;
  owner_account_id: unknown;
  no_rationale: unknown;
  created_at: unknown;
};

export async function getDashboard(db: Db, env: DashboardEnv): Promise<ResolverResult<Dashboard>> {
  const now = (env.now ?? (() => new Date()))();
  const ago = (days: number) => toSqlDate(new Date(now.getTime() - days * DAY_MS));
  try {
    const [all, conflictRows, exceptionRows, usage, spend] = await Promise.all([
      db.query<DecisionRaw>(
        `SELECT id, seq, title, status, health_score, owner_account_id, CASE WHEN rationale IS NULL OR rationale = '' THEN 1 ELSE 0 END AS no_rationale, created_at FROM decisions ORDER BY updated_at DESC LIMIT ${DASHBOARD_SCAN}`,
      ),
      db.query<{ decision_id: unknown; state: unknown; created_at: unknown }>(
        'SELECT decision_id, state, created_at FROM conflicts WHERE verdict = ?',
        ['CONFLICT'],
      ),
      db.query<{ decision_id: unknown; n: unknown }>(
        'SELECT decision_id, COUNT(*) AS n FROM decision_events WHERE type = ? AND created_at >= ? GROUP BY decision_id',
        ['EXCEPTION_GRANTED', ago(HEALTH.exceptionDays)],
      ),
      db.query<{ calls: unknown; tokens: unknown }>(
        'SELECT SUM(calls) AS calls, SUM(input_tokens + output_tokens) AS tokens FROM llm_usage WHERE day >= ?',
        [ago(30).slice(0, 10)],
      ),
      env.spend().catch((e: unknown) => {
        log.warn('ui.dashboard.spend.failed', { message: message(e) });
        return null;
      }),
    ]);

    const visibleIds = await visibleDecisionIds(
      db,
      all.map((r) => String(r.id)),
      env.visibility,
    );
    const exceptions = new Map(exceptionRows.map((r) => [String(r.decision_id), num(r.n)]));
    const decisions = all
      .filter((r) => visibleIds.has(String(r.id)))
      .flatMap((r) => {
        const status = DecisionStatus.safeParse(r.status);
        if (!status.success) return [];
        const health = r.health_score == null ? null : num(r.health_score);
        const ex = exceptions.get(String(r.id)) ?? 0;
        const reasons: AttentionReason[] = [];
        if (health !== null && health < HEALTH.pressureScore) reasons.push('LOW_HEALTH');
        if (ex >= HEALTH.pressureExceptions) reasons.push('EXCEPTIONS');
        if (num(r.no_rationale) === 1) reasons.push('NO_RATIONALE');
        if (r.owner_account_id == null) reasons.push('NO_OWNER');
        const seq = num(r.seq);
        return [
          {
            id: String(r.id),
            seq,
            ref: decisionRef(seq),
            title: String(r.title),
            status: status.data,
            health,
            exceptions: ex,
            reasons,
            createdAt: fromSqlDate(r.created_at),
          },
        ];
      });
    type D = (typeof decisions)[number];

    // ---- decisions ----
    const byStatus = zeroes(DecisionStatus.options);
    for (const d of decisions) byStatus[d.status]++;
    const live = decisions.filter((d) => LIVE.includes(d.status));
    const pressured = live
      .filter((d) => d.reasons.includes('LOW_HEALTH') || d.reasons.includes('EXCEPTIONS'))
      .sort((a, b) => (a.health ?? 1000) - (b.health ?? 1000) || b.exceptions - a.exceptions || b.seq - a.seq);
    const attention = live
      .filter((d) => d.reasons.includes('NO_RATIONALE') || d.reasons.includes('NO_OWNER'))
      .sort((a, b) => b.reasons.length - a.reasons.length || b.seq - a.seq);

    // ---- conflicts on visible decisions ----
    const byState = zeroes(ConflictState.options);
    let opened7d = 0;
    let opened30d = 0;
    const since7 = now.getTime() - 7 * DAY_MS;
    const since30 = now.getTime() - 30 * DAY_MS;
    for (const c of conflictRows) {
      if (!visibleIds.has(String(c.decision_id))) continue;
      const s = ConflictState.safeParse(c.state);
      if (s.success) byState[s.data]++;
      const at = Date.parse(fromSqlDate(c.created_at));
      if (at >= since30) opened30d++;
      if (at >= since7) opened7d++;
    }
    const handled = byState.ACKNOWLEDGED + byState.SUPERSEDING + byState.DISMISSED + byState.RESOLVED;

    // ---- capture: decisions created in the last 30 days, by the source they were first captured from ----
    const recent = decisions.filter((d) => Date.parse(d.createdAt) >= since30);
    const firstType = new Map<string, SourceType>();
    for (const s of await new SourcesRepo(db).listByDecisions(recent.map((d) => d.id))) {
      if (!firstType.has(s.decisionId)) firstType.set(s.decisionId, s.sourceType);
    }
    const bySource = zeroes(SourceType.options);
    for (const t of firstType.values()) bySource[t]++;
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const byDay = Array.from({ length: 30 }, (_, i) => ({
      day: new Date(today - (29 - i) * DAY_MS).toISOString().slice(0, 10),
      count: 0,
    }));
    const dayIndex = new Map(byDay.map((d, i) => [d.day, i]));
    for (const d of recent) {
      const i = dayIndex.get(d.createdAt.slice(0, 10));
      if (i !== undefined) byDay[i]!.count++;
    }

    const item = (d: D): DashboardDecision => ({
      ref: d.ref,
      title: d.title,
      status: d.status,
      healthScore: d.health,
      exceptions90d: d.exceptions,
      reasons: d.reasons,
    });
    return ok({
      generatedAt: now.toISOString(),
      decisions: {
        total: decisions.length,
        byStatus,
        missingRationale: live.filter((d) => d.reasons.includes('NO_RATIONALE')).length,
        missingOwner: live.filter((d) => d.reasons.includes('NO_OWNER')).length,
        underPressure: pressured.length,
      },
      conflicts: {
        open: OPEN_CONFLICT_STATES.reduce((a, s) => a + byState[s], 0),
        opened7d,
        opened30d,
        byState,
        dismissalRate: handled ? byState.DISMISSED / handled : null,
        handled,
      },
      capture: {
        last30d: recent.length,
        bySource: SourceType.options
          .map((type) => ({ type, count: bySource[type] }))
          .filter((s) => s.count > 0)
          .sort((a, b) => b.count - a.count),
        byDay,
      },
      ai: spend
        ? {
            spentUsd: spend.spentMicros / 1e6,
            capUsd: spend.capMicros / 1e6,
            exhausted: spend.exhausted,
            calls30d: num(usage[0]?.calls),
            tokens30d: num(usage[0]?.tokens),
          }
        : null,
      underPressure: pressured.slice(0, LIST_MAX).map(item),
      needsAttention: attention.slice(0, LIST_MAX).map(item),
      hidden: all.length - decisions.length,
    });
  } catch (e) {
    log.error('ui.dashboard.failed', { message: message(e) });
    return err('DASHBOARD_FAILED', 'Could not load the dashboard.');
  }
}
