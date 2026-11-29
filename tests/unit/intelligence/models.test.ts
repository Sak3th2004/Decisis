import { describe, expect, it } from 'vitest';
import { createModelResolver, pickModel, type ListedModel } from '../../../src/intelligence/models';
import { memoryStore } from '../../fixtures/memoryStore';

// Fixture ids are shaped like real ones but only exist in tests.
const m = (model: string, cls: string, status = 'active'): ListedModel => ({ model, class: cls, status });
const listed = [
  m('family-haiku-4-5-20251001', 'haiku'),
  m('family-haiku-5-5', 'haiku'),
  m('family-haiku-6', 'haiku', 'deprecated'),
  m('family-sonnet-4-6', 'sonnet'),
  m('family-sonnet-5', 'sonnet'),
  m('family-sonnet-5-5', 'sonnet'),
];

describe('pickModel', () => {
  it('picks the newest active model of the tier', () => {
    expect(pickModel(listed, 'haiku')).toBe('family-haiku-5-5');
    expect(pickModel(listed, 'sonnet')).toBe('family-sonnet-5-5');
  });

  it('skips deprecated models even when newer', () => {
    expect(pickModel([m('family-haiku-6', 'haiku', 'deprecated'), m('family-haiku-5', 'haiku')], 'haiku')).toBe(
      'family-haiku-5',
    );
  });

  it('returns null when the tier has no active model', () => {
    expect(pickModel(listed, 'opus')).toBeNull();
    expect(pickModel([], 'haiku')).toBeNull();
  });

  it('is case-insensitive on class and status', () => {
    expect(pickModel([m('family-haiku-5', 'HAIKU', 'ACTIVE')], 'haiku')).toBe('family-haiku-5');
  });
});

describe('createModelResolver', () => {
  const day = 24 * 60 * 60 * 1000;
  const setup = (lists: ListedModel[][]) => {
    let t = 1_000_000;
    const s = memoryStore();
    let fetches = 0;
    const resolve = createModelResolver(
      s.store,
      async () => {
        fetches++;
        return lists.shift() ?? [];
      },
      () => t,
    );
    return { s, resolve, fetches: () => fetches, advance: (ms: number) => (t += ms) };
  };

  it('caches list() for 24 h in KVS', async () => {
    const r = setup([listed, listed]);
    expect(await r.resolve('haiku')).toBe('family-haiku-5-5');
    expect(await r.resolve('sonnet')).toBe('family-sonnet-5-5');
    expect(r.fetches()).toBe(1);
    expect(r.s.ttl.get('llm:models')).toBe(86_400);
    r.advance(day + 1);
    await r.resolve('haiku');
    expect(r.fetches()).toBe(2);
  });

  it('fresh resolution replaces a retired model with the next active one of the tier', async () => {
    const r = setup([listed, [m('family-haiku-5-5', 'haiku', 'deprecated'), m('family-haiku-4-5-20251001', 'haiku')]]);
    expect(await r.resolve('haiku')).toBe('family-haiku-5-5');
    expect(await r.resolve('haiku', true)).toBe('family-haiku-4-5-20251001');
    expect(await r.resolve('haiku')).toBe('family-haiku-4-5-20251001');
    expect(r.fetches()).toBe(2);
  });
});
