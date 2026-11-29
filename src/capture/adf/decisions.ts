// Pure ADF walker: finds decided decision items and the heading path they sit under. No Forge imports.

export interface AdfNode {
  type: string;
  attrs?: Record<string, unknown>;
  text?: string;
  content?: AdfNode[];
}

export interface DecisionCandidate {
  localId: string;
  text: string;
  headingPath: string[];
}

/** Plain text of inline content: text, mentions, emoji, inline cards and hard breaks. */
export function inlineText(node: AdfNode): string {
  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hardBreak':
      return ' ';
    case 'mention':
    case 'emoji':
      return String(node.attrs?.text ?? node.attrs?.shortName ?? '');
    case 'inlineCard':
      return String(node.attrs?.url ?? '');
    default:
      return (node.content ?? []).map(inlineText).join('');
  }
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

export function extractDecisions(doc: AdfNode): DecisionCandidate[] {
  const out: DecisionCandidate[] = [];
  const headings: string[] = []; // headings[level-1] = text of the most recent heading at that level

  const visit = (node: AdfNode) => {
    if (node.type === 'heading') {
      const level = Number(node.attrs?.level ?? 1);
      headings.length = Math.max(0, level - 1);
      headings[level - 1] = clean(inlineText(node));
      return;
    }
    if (node.type === 'decisionItem') {
      const localId = node.attrs?.localId;
      const text = clean(inlineText(node));
      if (node.attrs?.state === 'DECIDED' && typeof localId === 'string' && localId && text) {
        out.push({ localId, text, headingPath: headings.filter(Boolean) });
      }
      return;
    }
    for (const child of node.content ?? []) visit(child);
  };

  visit(doc);
  return out;
}
