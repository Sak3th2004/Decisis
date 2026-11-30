import { applyResolution } from '../../guard/lifecycle';
import { findPrecedents } from '../../guard/precedents';
import { enqueueGuard } from '../../guard/queue';
import type { GuardDeps } from '../../ui-api/guard';

// The panel resolvers expect a failed transition to throw with a code; the lifecycle returns it as data.
const PANEL_CODES: Record<string, string> = {
  INVALID_TRANSITION: 'ILLEGAL_TRANSITION',
  NOTE_REQUIRED: 'ILLEGAL_TRANSITION',
};

export const guardDeps: GuardDeps = {
  async applyResolution(db, cmd) {
    const r = await applyResolution(db, cmd);
    if (r.ok) return r.conflict;
    throw Object.assign(new Error(r.error.message), { code: PANEL_CODES[r.error.code] ?? r.error.code });
  },
  findPrecedents,
  enqueueGuard,
};
