import { describe, expect, it } from 'vitest';
import { isVerbatim, normalizeText } from '../../../src/intelligence/quote';

const SRC = 'We won’t call the “legacy” SOAP gateway — use the\n\n  REST​ API v2 instead.';

describe('isVerbatim', () => {
  it.each([
    ['exact span', 'call the “legacy” SOAP', true],
    ['straight quotes match curly ones', 'We won\'t call the "legacy" SOAP gateway', true],
    ['case and whitespace insensitive', 'use THE rest api   V2 instead', true],
    ['dash variants', 'SOAP gateway - use the REST', true],
    ['zero-width removed', 'REST API v2', true],
    ['paraphrase rejected', 'We will not call the legacy SOAP gateway', false],
    ['ellipsis splice rejected', 'We won’t call ... REST API v2', false],
    ['too short', 'SOAP', false],
    ['empty', '', false],
    ['null', null, false],
  ])('%s', (_n, quote, want) => expect(isVerbatim(quote, SRC)).toBe(want));

  it('honours a custom minimum length', () => expect(isVerbatim('SOAP', SRC, 4)).toBe(true));
});

describe('normalizeText', () => {
  it('applies NFKC (full-width and ligatures)', () => expect(normalizeText('ＡＰＩ ﬁx')).toBe('api fix'));
});
