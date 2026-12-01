// ADF body of the optional conflict comment (admin toggle, off by default). Pure, no Forge imports.
import type { RaisedConflict } from './pipeline';

type Node = Record<string, unknown>;
const text = (t: string): Node => ({ type: 'text', text: t });

/**
 * Warning panel: "Precedent: this work item may conflict with DEC-n. Owner: @owner. Open the Precedent panel…".
 * Everyone who can see the work item reads this comment, including people who cannot view the decision's source
 * page, so it carries no decision text and no source link (a page URL contains its title): the details live in the
 * Precedent panel, which checks each reader's permissions.
 */
export function conflictCommentBody(c: Pick<RaisedConflict, 'ref' | 'ownerAccountId'>): Node {
  const content: Node[] = [text(`Precedent: this work item may conflict with ${c.ref}.`)];
  if (c.ownerAccountId) content.push(text(' Owner: '), { type: 'mention', attrs: { id: c.ownerAccountId } }, text('.'));
  content.push(text(' Open the Precedent panel to see the decision and acknowledge, supersede or dismiss.'));
  return {
    type: 'doc',
    version: 1,
    content: [{ type: 'panel', attrs: { panelType: 'warning' }, content: [{ type: 'paragraph', content }] }],
  };
}
