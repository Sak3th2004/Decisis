import { describe, expect, it } from 'vitest';
import { redact } from '../../../src/platform/log';

describe('redact', () => {
  it('hides secret-bearing keys', () => {
    expect(redact({ apiToken: 'x', password: 'y', Authorization: 'z', sessionCookie: 'c' })).toEqual({
      apiToken: '[redacted]',
      password: '[redacted]',
      Authorization: '[redacted]',
      sessionCookie: '[redacted]',
    });
  });

  it('keeps numeric counters whose names merely contain "token"', () => {
    expect(redact({ inputTokens: 120, outputTokens: 40 })).toEqual({ inputTokens: 120, outputTokens: 40 });
  });

  it('caps long strings at 80 characters', () => {
    const out = redact({ text: 'a'.repeat(100) }).text as string;
    expect(out).toHaveLength(81);
    expect(out.endsWith('…')).toBe(true);
  });
});
