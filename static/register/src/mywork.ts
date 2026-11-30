// "My work" view model: decisions that apply to the caller's open work items, grouped per decision.
// Structural types (the Custom UI does not import backend modules); a contract test keeps them assignable.
export interface MyWorkFinding {
  decisionId: string;
  title: string;
  verdict: string;
}
export interface MyWorkItemView {
  issueKey: string;
  summary: string;
  url: string | null;
  findings: MyWorkFinding[];
  openConflicts: MyWorkFinding[];
}
export interface MyWorkView {
  items: MyWorkItemView[];
  checked: number;
  notes: string[];
}
export interface AppliedDecision {
  decisionId: string;
  title: string;
  /** true when any listed work item has a conflict with it (open or verdict CONFLICT) */
  conflict: boolean;
  workItems: { issueKey: string; summary: string; url: string | null }[];
}

/** One row per decision, conflicts first, then by number of work items; each work item listed once per decision. */
export function groupByDecision(data: MyWorkView): AppliedDecision[] {
  const by = new Map<string, AppliedDecision>();
  for (const item of data.items) {
    const all = [
      ...item.openConflicts.map((f) => ({ f, c: true })),
      ...item.findings.map((f) => ({ f, c: f.verdict === 'CONFLICT' })),
    ];
    for (const { f, c } of all) {
      const d = by.get(f.decisionId) ?? { decisionId: f.decisionId, title: f.title, conflict: false, workItems: [] };
      d.conflict ||= c;
      if (!d.workItems.some((w) => w.issueKey === item.issueKey))
        d.workItems.push({ issueKey: item.issueKey, summary: item.summary, url: item.url });
      by.set(f.decisionId, d);
    }
  }
  return [...by.values()].sort(
    (a, b) =>
      Number(b.conflict) - Number(a.conflict) ||
      b.workItems.length - a.workItems.length ||
      a.decisionId.localeCompare(b.decisionId),
  );
}

/** Accepts the envelope-unwrapped payload; anything malformed is rejected. */
export function asMyWork(raw: unknown): MyWorkView | null {
  const r = raw as Partial<MyWorkView> | null;
  if (!r || !Array.isArray(r.items)) return null;
  const f = (x: unknown): MyWorkFinding[] =>
    Array.isArray(x)
      ? x.filter((y): y is MyWorkFinding => !!y && typeof y.decisionId === 'string' && typeof y.title === 'string')
      : [];
  const items = r.items
    .filter((i) => !!i && typeof i.issueKey === 'string')
    .map((i) => ({
      issueKey: i.issueKey,
      summary: typeof i.summary === 'string' ? i.summary : '',
      url: typeof i.url === 'string' ? i.url : null,
      findings: f(i.findings),
      openConflicts: f(i.openConflicts),
    }));
  return {
    items,
    checked: typeof r.checked === 'number' ? r.checked : items.length,
    notes: Array.isArray(r.notes) ? r.notes.filter((n): n is string => typeof n === 'string') : [],
  };
}
