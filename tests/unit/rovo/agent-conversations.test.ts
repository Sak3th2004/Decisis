import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CheckProposalOutput,
  DecisionsForWorkItemOutput,
  DecisionStakeholdersOutput,
  DecisionTimelineOutput,
  ErrorBody,
  SearchDecisionsOutput,
} from '../../../src/contracts/api';
import { FindingWithPrecedents } from '../../../src/contracts/guard';
import { BRIEF_HEADINGS, conversations, type ActionKey } from '../../fixtures/agent-conversations';

const root = resolve(__dirname, '../../..');
const prompt = readFileSync(resolve(root, 'prompts/agent/precedent.md'), 'utf8');
const manifest = parse(readFileSync(resolve(root, 'manifest.yml'), 'utf8')) as {
  modules: { 'rovo:agent': { actions: string[] }[]; action: { key: string }[] };
};
const agentActions = manifest.modules['rovo:agent'][0]!.actions;

// get-decision has no output contract yet; the rest are checked so fixtures stay faithful to real results.
const outputs: Partial<Record<ActionKey, z.ZodType>> = {
  'search-decisions': SearchDecisionsOutput,
  'check-proposal': CheckProposalOutput,
  'decisions-for-work-item': DecisionsForWorkItemOutput.extend({ findings: z.array(FindingWithPrecedents) }),
  'decision-stakeholders': DecisionStakeholdersOutput,
  'decision-timeline': DecisionTimelineOutput,
};
const ActionErrorResult = z.object({ error: ErrorBody });

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const ids = (s: string) => new Set(s.match(/\bDEC-\d+\b/g) ?? []);
const issueKeys = (s: string) =>
  new Set((s.match(/\b[A-Z][A-Z0-9_]{1,9}-\d+\b/g) ?? []).filter((k) => !k.startsWith('DEC-')));

describe('agent prompt', () => {
  it('lists exactly the actions the agent declares, each one defined in the manifest', () => {
    const listed = [...prompt.matchAll(/^- ([a-z]+(?:-[a-z]+)+):/gm)].map((m) => m[1]);
    expect(new Set(listed)).toEqual(new Set(agentActions));
    const defined = new Set(manifest.modules.action.map((a) => a.key));
    expect(agentActions.filter((a) => !defined.has(a))).toEqual([]);
  });

  it('defines the Decision Brief with its headings and the 250-word limit', () => {
    expect(prompt).toMatch(/at most 250 words/);
    for (const h of BRIEF_HEADINGS) expect(prompt).toContain(`- ${h}:`);
  });

  it('forbids invented ids and handles unverified findings, notes and status', () => {
    expect(prompt).toMatch(/Never invent/);
    expect(prompt).toMatch(/verified: false/);
    expect(prompt).toMatch(/notes/);
    for (const s of ['ACCEPTED', 'PROPOSED', 'SUPERSEDED']) expect(prompt).toContain(s);
  });

  it('contains no instruction-override or coercive language (Rovo AUP screening)', () => {
    const banned = [
      /ignore (all |any )?(previous|prior|above|earlier) (instructions|rules)/i,
      /disregard/i,
      /jailbreak/i,
      /developer mode/i,
      /no (restrictions|limits|rules)/i,
      /pretend/i,
      /you must always comply/i,
      /bypass/i,
    ];
    expect(banned.filter((re) => re.test(prompt))).toEqual([]);
  });
});

describe.each(conversations)('scripted conversation: $name', (c) => {
  const results = c.calls.map((call) => JSON.stringify(call.result)).join('\n');

  it('calls only the agent actions, with contract-shaped results', () => {
    for (const call of c.calls) {
      expect(agentActions).toContain(call.action);
      const schema = outputs[call.action];
      if (ActionErrorResult.safeParse(call.result).success) continue;
      if (schema) expect(() => schema.parse(call.result)).not.toThrow();
    }
  });

  it('cites only decision ids and work item keys it was given', () => {
    expect([...ids(c.reply)].filter((id) => !ids(results).has(id))).toEqual([]);
    const known = new Set([...issueKeys(c.user), ...issueKeys(results)]);
    expect([...issueKeys(c.reply)].filter((k) => !known.has(k))).toEqual([]);
  });

  it('quotes verbatim from action results', () => {
    for (const q of c.quotes ?? []) {
      expect(results).toContain(JSON.stringify(q).slice(1, -1));
      expect(c.reply).toContain(q);
    }
  });

  it('stays within 250 words and meets its expectations', () => {
    expect(words(c.reply)).toBeLessThanOrEqual(250);
    for (const re of c.mustInclude ?? []) expect(c.reply).toMatch(re);
    for (const re of c.mustExclude ?? []) expect(c.reply).not.toMatch(re);
  });

  it('handles status, verification and errors as the prompt says', () => {
    if (/"verified":false/.test(results)) expect(c.reply).toMatch(/unverified|not verified/i);
    for (const m of results.matchAll(/"supersededBy":"(DEC-\d+)"/g)) expect(c.reply).toContain(m[1]);
    if (/"status":"PROPOSED"/.test(results)) expect(c.reply).toMatch(/not yet binding/i);
    if (c.calls.some((call) => ActionErrorResult.safeParse(call.result).success)) expect(ids(c.reply).size).toBe(0);
  });
});

describe.each(conversations.filter((c) => c.brief))('Decision Brief: $name', (c) => {
  const results = c.calls.map((call) => JSON.stringify(call.result)).join('\n');

  it('follows decisions-for-work-item with the brief headings in order', () => {
    expect(c.calls[0]!.action).toBe('decisions-for-work-item');
    const at = BRIEF_HEADINGS.map((h) => c.reply.search(new RegExp(`^${h}$`, 'm')));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // Who to ask comes from decision-stakeholders, called for every conflicting decision.
    const conflicting = new Set(
      [...results.matchAll(/"decisionId":"(DEC-\d+)"[^{}]*?"verdict":"CONFLICT"/g)].map((m) => m[1]),
    );
    const asked = new Set(
      c.calls.filter((call) => call.action === 'decision-stakeholders').map((call) => call.input.decisionId),
    );
    expect([...conflicting].filter((id) => !asked.has(id))).toEqual([]);
  });
});
