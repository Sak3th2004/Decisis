import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ANSWER_TOOL,
  answerTool,
  completeJson,
  extractJson,
  parseJson,
  repairInstruction,
  toolArguments,
} from '../../../src/intelligence/json';

const S = z.object({ status: z.literal('ok'), n: z.number() });

describe('extractJson', () => {
  it.each([
    ['plain', '{"a":1}', { a: 1 }],
    ['fenced', '```json\n{"a":1}\n```', { a: 1 }],
    ['prose around', 'Sure! Here it is: {"a":{"b":[1,2]}} Hope that helps {x}', { a: { b: [1, 2] } }],
    ['braces in strings', '{"a":"} not the end {","b":"\\"q\\""}', { a: '} not the end {', b: '"q"' }],
    ['placeholder before real object', 'Use {placeholder} then {"a":2}', { a: 2 }],
  ])('%s', (_n, text, want) => expect(extractJson(text)).toEqual(want));

  it.each(['no json here', '{"a": 1', '', '{bad} {also bad}'])('throws for %j', (t) => {
    expect(() => extractJson(t)).toThrow();
  });
});

describe('parseJson', () => {
  it('validates against the schema and reports the failing path', () => {
    expect(parseJson(S, '{"status":"ok","n":1}')).toEqual({ ok: true, value: { status: 'ok', n: 1 } });
    const bad = parseJson(S, '{"status":"ok","n":"1"}');
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toMatch(/^n:/);
    expect(parseJson(S, 'nothing').ok).toBe(false);
  });
});

describe('completeJson', () => {
  const calls = (replies: (string | null)[]) => {
    const seen: (string | undefined)[] = [];
    return {
      seen,
      call: async (repair?: string) => {
        seen.push(repair);
        return replies.shift() ?? null;
      },
    };
  };

  it('returns the first valid reply without a repair', async () => {
    const f = calls(['{"status":"ok","n":1}']);
    expect(await completeJson(S, f.call)).toEqual({ status: 'ok', n: 1 });
    expect(f.seen).toEqual([undefined]);
  });

  it('repairs once with the invalid output attached', async () => {
    const f = calls(['{"status":"nope"}', '```{"status":"ok","n":2}```']);
    expect(await completeJson(S, f.call)).toEqual({ status: 'ok', n: 2 });
    expect(f.seen[1]).toContain('{"status":"nope"}');
  });

  it('fails closed after two invalid replies', async () => {
    const f = calls(['nope', 'still nope', '{"status":"ok","n":3}']);
    const reasons: [string, number][] = [];
    expect(await completeJson(S, f.call, (e, attempt) => reasons.push([e, attempt]))).toBeNull();
    expect(f.seen).toHaveLength(2);
    expect(reasons.map(([, a]) => a)).toEqual([1, 2]); // each rejection is reported, so failures are visible in logs
  });

  it('returns null without retrying when no call could be made', async () => {
    const f = calls([null]);
    expect(await completeJson(S, f.call)).toBeNull();
    expect(f.seen).toHaveLength(1);
    expect(await completeJson(S, calls(['bad', null]).call)).toBeNull();
  });

  it('repair instruction truncates long output', () => {
    expect(repairInstruction('x'.repeat(10_000), 'e').length).toBeLessThan(4500);
  });
});

describe('answer tool', () => {
  it('describes the schema as JSON Schema parameters, without the $schema key', () => {
    const t = answerTool(z.object({ verdict: z.enum(['A', 'B']), note: z.string().nullable() }));
    expect(t.function.name).toBe(ANSWER_TOOL);
    expect(t.function.parameters).not.toHaveProperty('$schema');
    expect(t.function.parameters).toMatchObject({
      type: 'object',
      properties: { verdict: { enum: ['A', 'B'] } },
      required: ['verdict', 'note'],
    });
  });

  it('reads the forced call arguments whether the platform sends a string or an object', () => {
    const call = (args: unknown) => ({ tool_calls: [{ function: { name: ANSWER_TOOL, arguments: args } }] });
    expect(toolArguments(call('{"a":1}'))).toBe('{"a":1}');
    expect(toolArguments(call({ a: 1 }))).toBe('{"a":1}');
    expect(toolArguments({})).toBeNull();
    expect(toolArguments({ tool_calls: [{ function: { name: 'other', arguments: '{}' } }] })).toBeNull();
  });
});
