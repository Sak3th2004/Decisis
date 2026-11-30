// Why a decision applies to a piece of work: the scope reason and the work item's own words that matched.
// Pure: no Forge imports. Shown with every finding so an alert explains itself.
import type { Applicability, Scope } from '../contracts';
import { tokenize } from '../retrieval/tokenizer';

const MAX_TERMS = 8;

/** Scope reason, assuming appliesTo(scope, f) already held (retrieval filters on it). */
export function scopeReason(
  scope: Scope,
  f: { project?: string | null; labels?: readonly string[] },
): Pick<Applicability, 'reason' | 'project' | 'spaces' | 'labels'> {
  const base = { project: null, spaces: scope.spaces, labels: [] as string[] };
  if (scope.global) return { ...base, reason: 'GLOBAL' };
  const project = f.project?.toLowerCase();
  const p = project ? scope.projects.find((x) => x.toLowerCase() === project) : undefined;
  if (p) return { ...base, reason: 'PROJECT', project: p };
  const asked = new Set((f.labels ?? []).map((l) => l.toLowerCase()));
  const labels = scope.labels.filter((l) => asked.has(l.toLowerCase()));
  if (labels.length) return { ...base, reason: 'LABEL', labels };
  if (scope.spaces.length) return { ...base, reason: 'SPACE_WIDE' };
  return { ...base, reason: 'UNSCOPED' };
}

/** The work item's words (as written, first occurrence) whose search stems matched the decision; at most 8. */
export function matchedWords(text: string, stems: readonly string[]): string[] {
  const want = new Set(stems);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const word of tokenize(text, { stem: false })) {
    const s = tokenize(word)[0];
    if (!s || !want.has(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(word);
    if (out.length === MAX_TERMS) break;
  }
  return out;
}

/** Search stems the work item shares with the decision's own words and search terms (for stored conflicts). */
export function sharedStems(
  text: string,
  d: { title: string; statement: string; searchTerms?: readonly string[] },
): string[] {
  const mine = new Set(tokenize(`${d.title} ${d.statement} ${(d.searchTerms ?? []).join(' ')}`));
  return [...new Set(tokenize(text))].filter((t) => mine.has(t));
}

export function applicability(
  scope: Scope,
  f: { project?: string | null; labels?: readonly string[] },
  text: string,
  stems: readonly string[],
): Applicability {
  return { ...scopeReason(scope, f), matchedTerms: matchedWords(text, stems) };
}
