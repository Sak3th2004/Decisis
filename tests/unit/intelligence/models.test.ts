import { describe, expect, it } from 'vitest';
import { pickModel, type ListedModel } from '../../../src/intelligence/models';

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
