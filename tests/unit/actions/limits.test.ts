import { describe, expect, it } from 'vitest';
import { fitResponse, SHORTENED_NOTE, withTimeout } from '../../../src/actions/limits';

const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

describe('withTimeout', () => {
  it('returns the value when it settles in time', async () => {
    expect(await withTimeout(Promise.resolve(1), 50, 0)).toBe(1);
  });
  it('returns the fallback when it does not', async () => {
    expect(await withTimeout(new Promise<number>(() => {}), 5, 0)).toBe(0);
  });
});

describe('fitResponse', () => {
  it('leaves small responses untouched', () => {
    const out = { items: [{ a: 'x' }], notes: ['n'] };
    expect(fitResponse(out)).toBe(out);
  });

  it('shortens long strings, marks truncated and keeps notes', () => {
    const out = { items: Array.from({ length: 25 }, () => ({ text: 'é'.repeat(9000) })), notes: ['kept'] };
    const fitted = fitResponse(out, 200_000) as typeof out & { truncated?: boolean };
    expect(size(fitted)).toBeLessThanOrEqual(200_000);
    expect(fitted.items).toHaveLength(25);
    expect(fitted.items[0]!.text.endsWith('…')).toBe(true);
    expect(fitted.truncated).toBe(true);
    expect(fitted.notes).toEqual(['kept', SHORTENED_NOTE]);
  });

  it('drops list items as a last resort', () => {
    const out = { items: Array.from({ length: 5000 }, (_, i) => ({ id: i })), notes: [] as string[] };
    const fitted = fitResponse(out, 10_000);
    expect(size(fitted)).toBeLessThanOrEqual(10_000);
    expect(fitted.items.length).toBeLessThan(5000);
    expect(fitted.items[0]).toEqual({ id: 0 });
  });
});
