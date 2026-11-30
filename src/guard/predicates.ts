// Predicate engine: does work-item text pull against a decision's guard predicates? Pure, no Forge imports.
//
// A predicate says MUST / MUST_NOT / PREFER / AVOID about a subject (synonyms in subjectTerms) and actions.
// The engine finds subject mentions in the work item and looks around each one:
//   MUST_NOT / AVOID  forbidden action near the subject, not negated            → violation
//                     complying phrasing before it ("remove", "migrate off")    → alignment
//   MUST / PREFER     prescribed action negated near the subject ("instead of
//                     deleting", "without review")                              → violation
//                     opposing cue before it ("skip", "bypass", "turn off")    → opposition
//                     prescribed action performed                               → alignment
// Decisions without predicates (enrichment off) get predicates derived from the statement's own wording.
import type { GuardPredicate, Polarity } from '../contracts';
import { NEGATIONS, STOPWORDS, stem } from '../retrieval/tokenizer';

/** Tokens a negation reaches back over ("will not add" → add is negated). */
export const NEGATION_WINDOW = 3;
/** Tokens a cue like "remove" / "skip" reaches forward to the subject. */
export const CUE_WINDOW = 4;
/** Tokens between a subject and an action for them to count as related; multi-word subjects must fit in it. */
export const ACTION_WINDOW = 6;

export const TENSION = {
  /** forbidden action on a MUST_NOT subject, or a MUST's prescribed action explicitly negated */
  violation: { MUST: 1, MUST_NOT: 1, PREFER: 0.8, AVOID: 0.8 },
  /** opposing cue (skip, bypass, without …) scoping a MUST / PREFER subject */
  opposition: { MUST: 0.8, MUST_NOT: 0, PREFER: 0.6, AVOID: 0 },
  /** subject mentioned, nothing either way */
  mention: 0.3,
  /** multiplier when the predicate has a condition and none of its words occur */
  conditionUnmet: 0.5,
} as const;

// ---------- word stream ----------

const SENTENCE = '.';
const CLAUSE = ',';
interface Tok {
  /** stem, or SENTENCE / CLAUSE for boundaries */
  w: string;
  /** lowercase word without apostrophes or accents */
  raw: string;
  start: number;
  end: number;
}

const TOKEN = /[\p{L}\p{N}]+(?:['’]\p{L}+)*|[.!?;:](?=\s|$)|\n|[,()]/gu;

/** Every word kept (stopwords matter for scopes), stemmed like the BM25 index; offsets point into `text`. */
export function wordStream(text: string): Tok[] {
  const out: Tok[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const s = m[0];
    const at = { start: m.index, end: m.index + s.length };
    if (/^[.!?;:\n]$/.test(s)) out.push({ w: SENTENCE, raw: s, ...at });
    else if (/^[,()]$/.test(s)) out.push({ w: CLAUSE, raw: s, ...at });
    else {
      const raw = s
        .replace(/['’]/g, '')
        .normalize('NFKD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase();
      out.push({ w: stem(raw), raw, ...at });
    }
  }
  return out;
}

const isBoundary = (t: Tok | undefined) => !t || t.w === SENTENCE || t.w === CLAUSE;
/** Content stems of a term or phrase (stopwords dropped). */
const terms = (s: string) =>
  wordStream(s)
    .filter((t) => !isBoundary(t) && !STOPWORDS.has(t.raw) && !NEGATIONS.has(t.raw))
    .map((t) => t.w);
/** Cue phrases keep every word ("turn off", "instead of"). */
const cue = (s: string) => wordStream(s).map((t) => t.w);
const cues = (list: string) => list.split('|').map(cue);

// ---------- lexicons ----------

/** Stems of a verb's inflections: the light stemmer maps "adding" to "ad" but "add" to "add". */
function forms(word: string): string[] {
  const bare = word.replace(/e$/, '');
  return [...new Set([word, `${word}s`, `${word}ed`, `${word}ing`, `${bare}ed`, `${bare}ing`].map((w) => stem(w)))];
}

/** Action synonym classes; an action term expands to every class it belongs to. */
const CLASSES: string[][] = [
  'introduce add adopt stand spin provision create launch use consume choose onboard',
  'run execute invoke apply trigger',
  'install upgrade apply deploy',
  'store persist save write keep cache index dump export copy replicate log retain send sync',
  'load embed inject insert add render serve',
  'include enable offer give grant unlock provide allow expose open sell',
  'connect point query read access pull',
  'edit modify alter rewrite overwrite mutate tamper',
  'delete remove purge drop truncate erase wipe prune destroy',
  'bypass skip override circumvent disable ignore waive exempt',
  'gate wrap guard hide',
  'ship release launch deploy merge publish',
  'fix patch workaround reproduce debug',
  'approve accept review',
].map((c) => c.split(' ').flatMap(forms));

const VERBS = new Set(CLASSES.flat());
const expand = (words: readonly string[]): Set<string> =>
  new Set(words.flatMap((w) => [w, ...CLASSES.filter((c) => c.includes(w)).flat()]));

/** Text-side negation: flips the action or cue that follows. */
const NEGATION_CUES = [
  ...[...NEGATIONS].map((n) => [n]),
  ...cues('nobody|nothing|stop|avoid|prevent|instead of|rather than|refuse|forbid|prohibit'),
];
/** Work moves away from a MUST_NOT subject. */
const COMPLY_CUES = cues(
  'remove|deprecate|decommission|retire|sunset|replace|delete|eliminate|ban|block|forbid|prevent|disable|uninstall|' +
    'off|away from|phase out|shut down|get rid of|rip out|migrate from|move from|instead of|rather than|avoid|' +
    'stop|no longer|without|not|no|never',
);
/** Work undoes or sidesteps a MUST subject. */
const OPPOSE_CUES = cues(
  'remove|skip|drop|bypass|disable|delete|purge|exempt|defer|postpone|ignore|waive|override|circumvent|without|' +
    'deprecate|revert|strip|turn off|switch off|shut off|opt out|get rid of|rip out|no longer|instead of|rather than|stop',
);
/** Cue and negation scopes stop at these words (and at punctuation). */
const BREAKERS = new Set('and but with onto into then so while because after before until unless plus'.split(' '));

// Decision-side wording for derived predicates.
const DECISION_NEGATIONS = [
  ...[...NEGATIONS].map((n) => [n]),
  ...cues('nobody|nothing|nowhere|out of scope|prohibited|forbidden|disallowed|banned|not allowed'),
];
const AVOID_WORDS = cues('avoid|discouraged|should not|shouldnt');
const PREFER_WORDS = cues('prefer|preferred|preferably|should|recommended|ideally');
const CONDITION_WORDS = new Set('where when whenever if unless while'.split(' '));
const PRONOUNS = new Set('they them it its these those such'.split(' '));
const FILLER = new Set(
  'every all must only ever always new need needs shall should least most anyone someone anything everything one two thing things nobody against after before plus'.split(
    ' ',
  ),
);

// ---------- compiled predicates ----------

interface Compiled {
  polarity: Polarity;
  subjects: string[][];
  actions: Set<string>;
  condition: string[];
  /** distinct subject terms that must occur before the subject counts as mentioned */
  minHits: number;
  /** subject stems the decision writes as names (RabbitMQ, Safari, SAML): one of them near an action is enough */
  named: ReadonlySet<string>;
  quote: string;
}

const forbids = (p: Polarity) => p === 'MUST_NOT' || p === 'AVOID';

function compile(p: GuardPredicate): Compiled {
  const subjects = [p.subject, ...p.subjectTerms].map(terms).filter((t) => t.length > 0);
  const own = p.actionTerms.flatMap((a) => (terms(a).length === 1 ? forms(a.toLowerCase()) : terms(a)));
  return {
    polarity: p.polarity,
    subjects: [...new Map(subjects.map((s) => [s.join(' '), s])).values()],
    // a ban without named actions covers starting to use the subject at all
    actions: expand(own.length || !forbids(p.polarity) ? own : [stem('use')]),
    condition: p.conditionText ? terms(p.conditionText) : [],
    minHits: 1,
    named: new Set(),
    quote: p.quote,
  };
}

const endsAt = (s: Tok[], j: number, phrase: string[]) =>
  j - phrase.length + 1 >= 0 && phrase.every((w, k) => s[j - phrase.length + 1 + k]?.w === w);

/** Odd number of negations within reach before index i (double negatives cancel). */
function negated(s: Tok[], i: number): boolean {
  let count = 0;
  for (let j = i - 1, n = 0; j >= 0 && n < NEGATION_WINDOW; j--, n++) {
    if (isBoundary(s[j]) || BREAKERS.has(s[j]!.raw)) break;
    const hit = NEGATION_CUES.find((c) => endsAt(s, j, c));
    if (hit) {
      count++;
      j -= hit.length - 1;
    }
  }
  return count % 2 === 1;
}

/** A non-negated cue (not one of the predicate's own actions) ending shortly before position p. */
function cueBefore(s: Tok[], p: number, list: string[][], own: Set<string>): boolean {
  for (let j = p - 1, n = 0; j >= 0 && n < CUE_WINDOW; j--, n++) {
    if (isBoundary(s[j])) return false;
    const hit = list.find((c) => endsAt(s, j, c) && !(c.length === 1 && own.has(c[0]!)));
    if (hit && !negated(s, j - hit.length + 1)) return true;
    if (BREAKERS.has(s[j]!.raw)) return false;
  }
  return false;
}

/** Actions within the window of p, inside the same sentence: any free one, any negated one. */
function actionsNear(s: Tok[], p: number, actions: Set<string>, subjectWords: Set<string>) {
  let free = false;
  let neg = false;
  for (const dir of [-1, 1]) {
    for (let j = p + dir, n = 0; j >= 0 && j < s.length && n < ACTION_WINDOW; j += dir, n++) {
      const t = s[j]!;
      // looking back may cross commas ("instead of deleting it, keep the flag"); a verb after a comma
      // starts a new clause about something else ("write the guide, include mappings")
      if (t.w === SENTENCE || (dir === 1 && t.w === CLAUSE)) break;
      if (!actions.has(t.w) || subjectWords.has(t.w)) continue;
      if (negated(s, j)) neg = true;
      else free = true;
    }
  }
  return { free, neg };
}

/** Positions where a subject term occurs (multi-word terms: all words within the window), per term. */
function occurrences(s: Tok[], subjects: string[][]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  subjects.forEach((term, ti) => {
    for (let i = 0; i < s.length; i++) {
      if (s[i]!.w !== term[0]) continue;
      const near = (w: string) => s.slice(Math.max(0, i - ACTION_WINDOW), i + ACTION_WINDOW + 1).some((t) => t.w === w);
      if (term.slice(1).every(near)) out.set(ti, [...(out.get(ti) ?? []), i]);
    }
  });
  return out;
}

/**
 * Is the subject really at p? Enough distinct subject terms (minHits) within the action window, in the same
 * sentence, or one term the decision writes as a name.
 */
function subjectAt(s: Tok[], occ: Map<number, number[]>, p: number, c: Compiled): boolean {
  const sameSentence = (q: number) => s.slice(Math.min(p, q), Math.max(p, q)).every((t) => t.w !== SENTENCE);
  const near = [...occ].filter(([, at]) => at.some((q) => Math.abs(q - p) <= ACTION_WINDOW && sameSentence(q)));
  return near.length >= c.minHits || near.some(([ti]) => c.subjects[ti]!.every((w) => c.named.has(w)));
}

/** Stems the statement writes with a capital letter other than at the start of a sentence (product names). */
function namedStems(statement: string): Set<string> {
  const s = wordStream(statement);
  return new Set(
    s
      .filter((t, i) => i > 0 && s[i - 1]!.w !== SENTENCE && /\p{Lu}/u.test(statement.slice(t.start, t.end)))
      .map((t) => t.w),
  );
}

/** The sentence around token p, verbatim from the text (≤ 240 chars). */
function sentenceAt(text: string, s: Tok[], p: number): string {
  let a = p;
  let b = p;
  while (a > 0 && s[a - 1]!.w !== SENTENCE) a--;
  while (b < s.length - 1 && s[b + 1]!.w !== SENTENCE) b++;
  while (isBoundary(s[a]) && a < p) a++;
  while (isBoundary(s[b]) && b > p) b--;
  let from = s[a]!.start;
  let to = s[b]!.end;
  if (to - from > 240) {
    from = Math.max(from, s[p]!.start - 100);
    to = Math.min(to, from + 240);
  }
  return text.slice(from, to).trim();
}

export type EvidenceKind = 'violation' | 'opposition' | 'alignment' | 'mention';
export interface PredicateEvaluation {
  /** 0..1, how strongly the text pulls against the decision */
  tension: number;
  /** the text looks like it follows the decision (and nothing pulls against it) */
  aligned: boolean;
  evidence: { kind: EvidenceKind; polarity: Polarity; decisionQuote: string; workItemQuote: string } | null;
}

const RANK: Record<EvidenceKind, number> = { mention: 0, alignment: 1, opposition: 2, violation: 3 };

function evaluateOne(c: Compiled, s: Tok[], text: string): PredicateEvaluation {
  const occ = occurrences(s, c.subjects);
  if (occ.size === 0 || occ.size < Math.min(c.minHits, c.subjects.length)) {
    return { tension: 0, aligned: false, evidence: null };
  }
  const subjectWords = new Set(c.subjects.flat());
  const conditionMet = c.condition.length === 0 || s.some((t) => c.condition.includes(t.w));
  const forbidding = c.polarity === 'MUST_NOT' || c.polarity === 'AVOID';
  let best: { kind: EvidenceKind; p: number } | null = null;
  for (const p of [...new Set([...occ.values()].flat())].sort((a, b) => a - b)) {
    const act = actionsNear(s, p, c.actions, subjectWords);
    let kind: EvidenceKind;
    // a bag-of-words subject only pulls against the decision where enough of its words meet: scattered generic
    // words ("team" in the summary, "share" in the description) are a mention, never a violation
    if (!subjectAt(s, occ, p, c)) kind = 'mention';
    else if (forbidding) {
      if (cueBefore(s, p, COMPLY_CUES, c.actions)) kind = 'alignment';
      else if (act.free) kind = 'violation';
      else kind = act.neg ? 'alignment' : 'mention';
    } else if (act.neg && !act.free) kind = 'violation';
    else if (cueBefore(s, p, OPPOSE_CUES, c.actions)) kind = 'opposition';
    else kind = act.free ? 'alignment' : 'mention';
    if (!best || RANK[kind] > RANK[best.kind]) best = { kind, p };
  }
  const { kind, p } = best!;
  const base =
    kind === 'violation'
      ? TENSION.violation[c.polarity]
      : kind === 'opposition'
        ? TENSION.opposition[c.polarity]
        : kind === 'mention'
          ? TENSION.mention
          : 0;
  return {
    tension: kind === 'violation' || kind === 'opposition' ? base * (conditionMet ? 1 : TENSION.conditionUnmet) : base,
    aligned: kind === 'alignment',
    evidence: { kind, polarity: c.polarity, decisionQuote: c.quote, workItemQuote: sentenceAt(text, s, p) },
  };
}

function evaluateCompiled(compiled: Compiled[], text: string): PredicateEvaluation {
  const s = wordStream(text);
  let out: PredicateEvaluation = { tension: 0, aligned: false, evidence: null };
  for (const c of compiled) {
    const r = evaluateOne(c, s, text);
    const better =
      r.tension > out.tension ||
      (r.tension === out.tension && r.evidence && (!out.evidence || RANK[r.evidence.kind] > RANK[out.evidence.kind]));
    if (better) out = r;
  }
  return out;
}

/** Evaluates explicit predicates (LLM-enriched) against work-item text. */
export function evaluatePredicates(predicates: readonly GuardPredicate[], text: string): PredicateEvaluation {
  return evaluateCompiled(
    predicates.map((p) => compile(p)),
    text,
  );
}

// ---------- fallback: predicates from the statement itself ----------

const firstCue = (s: Tok[], list: string[][]) => s.findIndex((_, j) => list.some((c) => endsAt(s, j, c)));

/**
 * One predicate per sentence of the statement: polarity from its own wording ("do not", "never", "nobody",
 * "out of scope" → MUST_NOT; "avoid" → AVOID; "prefer", "should" → PREFER; else MUST), actions from known
 * verbs (for a ban: those after the negation), subject from the remaining content words, a condition from a
 * where/when/if clause. Sentences with pronouns borrow the previous sentence's subject words.
 */
export function derivePredicates(statement: string): GuardPredicate[] {
  const out: GuardPredicate[] = [];
  let previous: string[] = [];
  for (const sentence of statement.split(/(?<=[.!?;])\s+/)) {
    const quote = sentence.trim();
    const s = wordStream(quote).filter((t) => !isBoundary(t));
    if (s.length === 0) continue;
    const neg = firstCue(s, DECISION_NEGATIONS);
    const polarity: Polarity =
      neg >= 0
        ? 'MUST_NOT'
        : firstCue(s, AVOID_WORDS) >= 0
          ? 'AVOID'
          : firstCue(s, PREFER_WORDS) >= 0
            ? 'PREFER'
            : 'MUST';
    const cond = s.findIndex((t) => CONDITION_WORDS.has(t.raw));
    const main = cond > 0 ? s.slice(0, cond) : s;
    const content = (ts: Tok[]) =>
      ts.filter(
        (t) =>
          !STOPWORDS.has(t.raw) &&
          !NEGATIONS.has(t.raw) &&
          !FILLER.has(t.raw) &&
          !/^\d+$/.test(t.raw) &&
          t.raw.length > 1,
      );
    const actions = content(polarity === 'MUST_NOT' ? s.slice(neg + 1) : s)
      .map((t) => t.w)
      .filter((w) => VERBS.has(w));
    const own = content(main)
      .map((t) => t.w)
      .filter((w) => !VERBS.has(w));
    const subjects = [...new Set([...own, ...(s.some((t) => PRONOUNS.has(t.raw)) ? previous : [])])];
    previous = own;
    if (subjects.length === 0) continue;
    out.push({
      polarity,
      subject: quote.slice(0, 255),
      subjectTerms: subjects,
      actionTerms: [...new Set(actions)],
      conditionText:
        cond > 0
          ? content(s.slice(cond + 1))
              .map((t) => t.raw)
              .join(' ') || null
          : null,
      quote,
    });
  }
  return out;
}

/** Bag-of-words subjects from a statement need two distinct words to count (one when the subject is short). */
const derivedMinHits = (p: GuardPredicate) => (p.subjectTerms.length <= 4 ? 1 : 2);

/** Main entry: explicit predicates when the decision has them, otherwise ones derived from its statement. */
export function checkDecision(
  decision: { statement: string; predicates: readonly GuardPredicate[] },
  text: string,
): PredicateEvaluation {
  if (decision.predicates.length > 0) return evaluatePredicates(decision.predicates, text);
  const named = namedStems(decision.statement);
  return evaluateCompiled(
    // derived terms are already stems; the sentence itself is only the quote
    derivePredicates(decision.statement).map((p) => ({
      polarity: p.polarity,
      subjects: p.subjectTerms.map((t) => [t]),
      actions: expand(p.actionTerms.length || !forbids(p.polarity) ? p.actionTerms : [stem('use')]),
      condition: p.conditionText ? terms(p.conditionText) : [],
      minHits: derivedMinHits(p),
      named,
      quote: p.quote,
    })),
    text,
  );
}
