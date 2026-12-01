// Pure ADF toolkit: plain text, decided decision items with heading path and section context,
// and the DACI / decision-template heuristic. No Forge imports.

export interface AdfNode {
  type: string;
  attrs?: Record<string, unknown>;
  text?: string;
  content?: AdfNode[];
}

export interface DecisionItem {
  localId: string;
  text: string;
  headingPath: string[];
  /** Text of the heading section the item sits in, windowed around the item. */
  context: string;
}

export interface DaciOutcome {
  text: string;
  headingPath: string[];
  /** Background / options sections, for enrichment. */
  context: string;
}

export const CONTEXT_MAX = 1500;

// Nodes whose children are inline content: their text is joined without separators.
const TEXTBLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'decisionItem', 'taskItem']);

/** Real documents nest well under 30 levels; deeper content is hostile or corrupt and is ignored (no stack overflow). */
export const MAX_ADF_DEPTH = 100;

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Plain text of any node. Inline content is concatenated; block children are separated by newlines. */
export function toPlainText(node: AdfNode, depth = 0): string {
  if (depth > MAX_ADF_DEPTH) return '';
  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hardBreak':
      return '\n';
    case 'mention':
    case 'status':
      return str(node.attrs?.text);
    case 'emoji':
      // attrs.text is sometimes an escaped surrogate pair ("\uD83D..."), shortName is always readable
      return str(node.attrs?.shortName) || str(node.attrs?.text);
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return str(node.attrs?.url);
    case 'date': {
      const d = new Date(Number(node.attrs?.timestamp));
      return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
    }
  }
  return (node.content ?? []).map((c) => toPlainText(c, depth + 1)).join(TEXTBLOCKS.has(node.type) ? '' : '\n');
}

/** Collapse all whitespace (incl. newlines) to single spaces. */
export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Collapse whitespace within lines and drop empty lines. */
const cleanLines = (s: string) => s.split('\n').map(oneLine).filter(Boolean).join('\n');

/** Cut `text` to CONTEXT_MAX chars, keeping the span [offset, offset+len) as central as possible. */
function windowAround(text: string, offset: number, len: number): string {
  if (text.length <= CONTEXT_MAX) return text;
  const start = Math.min(Math.max(0, offset - Math.floor((CONTEXT_MAX - len) / 2)), text.length - CONTEXT_MAX);
  return text.slice(start, start + CONTEXT_MAX);
}

interface Section {
  heading: string;
  headingPath: string[];
  text: string;
}

interface Scan {
  items: { localId: string; text: string; headingPath: string[]; section: number; offset: number }[];
  sections: Section[];
}

function scan(doc: AdfNode): Scan {
  const headings: string[] = []; // headings[level-1] = text of the most recent heading at that level
  const sections: Section[] = [{ heading: '', headingPath: [], text: '' }];
  const items: Scan['items'] = [];
  const seen = new Set<string>();
  const current = () => sections[sections.length - 1] as Section;
  const append = (s: string) => {
    const sec = current();
    if (s) sec.text += (sec.text ? '\n' : '') + s;
  };

  const visit = (node: AdfNode, depth = 0) => {
    if (depth > MAX_ADF_DEPTH) return;
    if (node.type === 'heading') {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      const text = oneLine(toPlainText(node));
      headings.length = level - 1;
      headings[level - 1] = text;
      sections.push({ heading: text, headingPath: headings.filter(Boolean), text: '' });
      return;
    }
    if (node.type === 'decisionItem') {
      const localId = node.attrs?.localId;
      const text = oneLine(toPlainText(node));
      const sec = current();
      // a copied item can repeat its localId; the first occurrence wins so identity stays stable
      if (node.attrs?.state === 'DECIDED' && typeof localId === 'string' && localId && text && !seen.has(localId)) {
        seen.add(localId);
        const offset = sec.text ? sec.text.length + 1 : 0;
        items.push({ localId, text, headingPath: headings.filter(Boolean), section: sections.length - 1, offset });
      }
      append(text);
      return;
    }
    if (TEXTBLOCKS.has(node.type)) {
      append(cleanLines(toPlainText(node)));
      return;
    }
    for (const child of node.content ?? []) visit(child, depth + 1);
  };

  visit(doc);
  return { items, sections };
}

/**
 * Decided decision items, in document order, with heading path and surrounding page text. The context window
 * spans neighbouring sections (with their headings) so a "Rationale" or "Context" section beside the decision
 * reaches enrichment.
 */
export function extractDecisionItems(doc: AdfNode): DecisionItem[] {
  const { items, sections } = scan(doc);
  const parts = sections.map((s) => [s.heading, s.text].filter(Boolean).join('\n'));
  const starts: number[] = [];
  let pos = 0;
  for (const p of parts) {
    starts.push(pos);
    pos += p.length + 1;
  }
  const page = parts.join('\n');
  return items.map(({ localId, text, headingPath, section, offset }) => {
    const heading = sections[section]?.heading;
    const at = (starts[section] ?? 0) + (heading ? heading.length + 1 : 0) + offset;
    return { localId, text, headingPath, context: windowAround(page, at, text.length) };
  });
}

/** Heading/label text reduced to lowercase words: emoji, punctuation and trailing colons removed. */
const label = (s: string) =>
  s
    .replace(/:[a-z0-9_+-]+:/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const OUTCOME = new Set(['outcome', 'outcomes', 'decision', 'decisions']);

function findAll(node: AdfNode, type: string, out: AdfNode[] = [], depth = 0): AdfNode[] {
  if (depth > MAX_ADF_DEPTH) return out;
  if (node.type === type) out.push(node);
  for (const child of node.content ?? []) findAll(child, type, out, depth + 1);
  return out;
}

/**
 * DACI / decision-template heuristic: a two-column table with a `Status` row whose value starts with "Decided"
 * (text or status lozenge) and an `Outcome`/`Decision` row. When that row is empty, a section headed
 * Outcome/Decision supplies the statement. No outcome, or status not decided, means no candidate.
 */
export function extractDaci(doc: AdfNode): DaciOutcome | null {
  for (const table of findAll(doc, 'table')) {
    const rows = new Map<string, string>();
    for (const row of table.content ?? []) {
      const [key, value] = row.content ?? [];
      if (key && value) {
        const k = label(toPlainText(key));
        if (!rows.has(k)) rows.set(k, cleanLines(toPlainText(value)));
      }
    }
    const status = rows.get('status');
    if (status === undefined) continue;
    if (!/^decided\b/i.test(oneLine(status))) return null;

    const { sections } = scan(doc);
    const context = sections
      .filter((s) => /background|option/.test(label(s.heading)))
      .map((s) => s.text)
      .join('\n')
      .slice(0, CONTEXT_MAX);

    const fromTable = [...rows].find(([k, v]) => OUTCOME.has(k) && v)?.[1];
    if (fromTable) return { text: oneLine(fromTable), headingPath: [], context };
    const section = sections.find((s) => OUTCOME.has(label(s.heading)) && s.text);
    return section ? { text: oneLine(section.text), headingPath: section.headingPath, context } : null;
  }
  return null;
}
