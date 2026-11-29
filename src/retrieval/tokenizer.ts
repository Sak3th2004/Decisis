// Tokenizer shared by the BM25 index and query side (and usable by the predicate engine with keepNegations).
// Pure: no Forge imports.

/** Small English list. Negations are kept apart: they matter to predicates but carry no topical signal. */
export const STOPWORDS: ReadonlySet<string> = new Set(
  (
    'a an and any are as at be been being both but by can could did do does doing for from had has have having he ' +
    'her here hers him his how i if in into is it its itself just let may me might more most my of off on once only ' +
    'or other our ours out over own same she so some such than that the their theirs them then there these they ' +
    'this those through to too under until up very was we were what when where which while who whom why will with ' +
    'would you your yours e.g i.e etc also via per us'
  ).split(' '),
);

export const NEGATIONS: ReadonlySet<string> = new Set(
  (
    'not no never nor none without cannot dont doesnt didnt cant wont shouldnt mustnt isnt arent wasnt werent ' +
    'havent hasnt neither'
  ).split(' '),
);

export const MAX_TERM_LENGTH = 64; // term_postings.term is VARCHAR(64)

export interface TokenizeOptions {
  /** Keep negation words (for the predicate engine). Default false (BM25). */
  keepNegations?: boolean;
  /** Apply the light stemmer. Default true. */
  stem?: boolean;
}

// A word, optionally joined by - _ . to more words: eu-west-1, snake_case, v2.1.
const CHUNK = /[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu;

const camelSplit = (s: string): string[] =>
  s
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2') // getUser -> get User
    .replace(/(\p{Lu}{2,})(\p{Lu}\p{Ll})/gu, '$1 $2') // SOAPGateway -> SOAP Gateway (OAuth stays whole)
    .split(' ');

/** The whole lowercased chunk, plus its parts when it is compound, plus the letters of a letters+digits word. */
function expand(chunk: string): string[] {
  const whole = chunk.toLowerCase();
  const out = [whole];
  const parts = chunk.split(/[-_.]/).flatMap(camelSplit);
  if (parts.length > 1) out.push(...parts.map((p) => p.toLowerCase()));
  for (const t of parts.length > 1 ? out.slice(1) : out) {
    const m = /^(\p{L}{2,})\p{N}+$/u.exec(t); // ie11 -> ie, oauth2 -> oauth
    if (m) out.push(m[1]!);
  }
  return out;
}

export function tokenize(text: string, opts: TokenizeOptions = {}): string[] {
  const { keepNegations = false, stem: doStem = true } = opts;
  const norm = text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '') // café -> cafe
    .replace(/(\p{L})['’](\p{L})/gu, '$1$2'); // don't -> dont
  const out: string[] = [];
  for (const [chunk] of norm.matchAll(CHUNK)) {
    for (const t of expand(chunk)) {
      if (t.length > MAX_TERM_LENGTH) continue;
      if (NEGATIONS.has(t)) {
        if (keepNegations) out.push(t);
        continue;
      }
      if (STOPWORDS.has(t) || (t.length < 2 && !/\p{N}/u.test(t))) continue;
      out.push(doStem ? stem(t) : t);
    }
  }
  return out;
}

const VOWEL = /[aeiouy]/;
const isShort = (s: string) => s.length <= 3;

/**
 * Light suffix stripper in the spirit of Porter2 (inflections plus a few derivations). Only the same
 * function on both index and query side matters, not linguistic accuracy. Words with digits or ≤ 3 letters pass.
 */
export function stem(word: string): string {
  if (word.length <= 3 || !/^\p{Ll}+$/u.test(word)) return word;
  let w = word;
  // plurals
  if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('ies') && w.length > 4) w = `${w.slice(0, -3)}y`;
  else if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  // derivations
  for (const [suf, rep] of [
    ['ational', 'ate'],
    ['tional', 'tion'],
    ['ization', 'ize'],
    ['isation', 'ize'],
    ['ation', 'ate'],
    ['ness', ''],
  ] as const) {
    if (w.endsWith(suf) && w.length - suf.length >= 3) {
      w = w.slice(0, -suf.length) + rep;
      break;
    }
  }
  if (w.endsWith('ise') && w.length > 5) w = `${w.slice(0, -3)}ize`;
  // inflections
  if (w.endsWith('ied') && w.length > 4) w = `${w.slice(0, -3)}y`;
  else if (w.endsWith('eed')) w = w.slice(0, -1);
  else {
    const m = /^(.+?)(ingly|edly|ing|ed)$/.exec(w);
    if (m && VOWEL.test(m[1]!) && m[1]!.length >= 2) {
      w = m[1]!;
      if (/(at|bl|iz)$/.test(w)) w += 'e';
      else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      else if (isShort(w)) w += 'e';
    } else if (w.endsWith('ly') && w.length >= 6) w = w.slice(0, -2);
  }
  if (w.endsWith('e') && w.length > 4) w = w.slice(0, -1);
  return w;
}
