// Single entry for every Rovo action / MCP tool. The action key arrives in payload.context.moduleKey
// (Forge "Action" module reference). Validates inputs, enforces the time budget and response caps, and
// always returns data: { error: { code, message } } instead of throwing.
import type { z } from 'zod';
import {
  CheckProposalInput,
  DecisionStakeholdersInput,
  DecisionTimelineInput,
  DecisionsForWorkItemInput,
  GetDecisionInput,
  SearchDecisionsInput,
  type Adjudicator,
} from '../contracts';
import type { Db } from '../db/db';
import { log } from '../platform/log';
import type { createTwg } from '../twg/client';
import { getDecisionAction, searchAction, timelineAction, type ActionContext } from './decisions';
import { actionError, BUDGET_MS, fitResponse, withTimeout, type ActionError } from './limits';
import { checkProposalAction, decisionsForWorkItemAction } from './guard';
import { stakeholdersAction } from './stakeholders';
import { createVisibility, type Probe } from './visibility';

export interface RouterDeps {
  db: Db;
  probe: Probe;
  twg: () => ReturnType<typeof createTwg>;
  adjudicate: Adjudicator | null;
  readIssue: ActionContext['readIssue'];
}

type Output = { notes?: string[] } | ActionError;
type Handler = { input: z.ZodType; run: (input: never, ctx: ActionContext) => Promise<Output> };
const handler = <S extends z.ZodType>(input: S, run: (i: z.output<S>, ctx: ActionContext) => Promise<Output>) =>
  ({ input, run }) as Handler;

const HANDLERS: Record<string, Handler> = {
  'search-decisions': handler(SearchDecisionsInput, searchAction),
  'get-decision': handler(GetDecisionInput, getDecisionAction),
  'decision-timeline': handler(DecisionTimelineInput, timelineAction),
  'decision-stakeholders': handler(DecisionStakeholdersInput, stakeholdersAction),
  'check-proposal': handler(CheckProposalInput, checkProposalAction),
  'decisions-for-work-item': handler(DecisionsForWorkItemInput, decisionsForWorkItemAction),
};

const UPPER = new Set(['status', 'issueKey', 'project']);

/** Tolerates what an LLM sends: padded strings, "" for omitted inputs, lower-case enums, "dec-12" or "DEC 12". */
export function normalizeInputs(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, raw] of Object.entries(payload)) {
    if (k === 'context' || raw === null || raw === undefined) continue;
    let v = typeof raw === 'string' ? raw.trim() : raw;
    if (v === '') continue;
    if (typeof v === 'string' && UPPER.has(k)) v = v.toUpperCase();
    if (typeof v === 'string' && k === 'decisionId') v = v.replace(/^dec[\s_-]*(\d+)$/i, 'DEC-$1');
    out[k] = v;
  }
  return out;
}

function inputMessage(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => {
      const field = i.path.join('.') || 'input';
      return /received undefined/i.test(i.message) ? `${field} is required` : `${field}: ${i.message}`;
    })
    .join('; ');
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export async function routeAction(payload: unknown, deps: RouterDeps): Promise<Output> {
  const started = Date.now();
  const body = asRecord(payload);
  const invocation = asRecord(body.context);
  const key = typeof invocation.moduleKey === 'string' ? invocation.moduleKey : '';
  const done = (outcome: string, out: Output) => {
    log.info('action', { action: key, outcome, ms: Date.now() - started });
    return out;
  };

  const h = Object.hasOwn(HANDLERS, key) ? HANDLERS[key] : undefined; // "constructor" or "__proto__" are not actions
  if (!h) return done('unknown', actionError('UNKNOWN_ACTION', 'Precedent does not provide this action.'));
  const parsed = h.input.safeParse(normalizeInputs(body));
  if (!parsed.success) return done('invalid', actionError('INVALID_INPUT', inputMessage(parsed.error)));

  const ctx: ActionContext = {
    db: deps.db,
    visibility: createVisibility(deps.probe), // per invocation: never reuse another caller's answers
    twg: deps.twg,
    adjudicate: deps.adjudicate,
    readIssue: deps.readIssue,
    cloudId: typeof invocation.cloudId === 'string' && invocation.cloudId ? invocation.cloudId : null,
  };
  const timedOut = actionError('TIMEOUT', 'Precedent took too long to answer. Please try again or narrow the request.');
  try {
    const out = await withTimeout(
      (h.run as (i: unknown, c: ActionContext) => Promise<Output>)(parsed.data, ctx),
      BUDGET_MS,
      timedOut,
    );
    if ('error' in out) return done(out.error.code, out);
    return done('ok', fitResponse(out));
  } catch (e) {
    log.error('action.failed', { action: key, message: e instanceof Error ? e.message : String(e) });
    return done('error', actionError('INTERNAL', 'Precedent could not complete this request. Please try again.'));
  }
}
