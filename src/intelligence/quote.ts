// Quote verification: an LLM quote is evidence only if it is a verbatim (normalised) substring of the source.

export const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

export function normalizeText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** True when `quote` (≥ minLen chars after normalisation) occurs in `source`. */
export function isVerbatim(quote: string | null | undefined, source: string, minLen = 8): boolean {
  if (!quote) return false;
  const q = normalizeText(quote);
  return q.length >= minLen && normalizeText(source).includes(q);
}
