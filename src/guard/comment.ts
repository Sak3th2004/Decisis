// ADF body of the optional conflict comment (admin toggle, off by default). Pure, no Forge imports.
import type { RaisedConflict } from './pipeline';

const QUOTE_MAX = 300;

type Node = Record<string, unknown>;
const text = (t: string, marks?: Node[]): Node => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });

/** Warning panel: "Precedent: this work item may conflict with DEC-n — 'quote'. Owner: @owner. …" */
export function conflictCommentBody(c: Pick<RaisedConflict, 'ref' | 'decisionQuote' | 'ownerAccountId' | 'url'>): Node {
  const quote = c.decisionQuote.length > QUOTE_MAX ? `${c.decisionQuote.slice(0, QUOTE_MAX - 1)}…` : c.decisionQuote;
  const ref = c.url ? text(c.ref, [{ type: 'link', attrs: { href: c.url } }]) : text(c.ref);
  const content: Node[] = [text('Precedent: this work item may conflict with '), ref, text(` — “${quote}”.`)];
  if (c.ownerAccountId) content.push(text(' Owner: '), { type: 'mention', attrs: { id: c.ownerAccountId } }, text('.'));
  content.push(text(' Open the Precedent panel to acknowledge, supersede or dismiss.'));
  return {
    type: 'doc',
    version: 1,
    content: [{ type: 'panel', attrs: { panelType: 'warning' }, content: [{ type: 'paragraph', content }] }],
  };
}
