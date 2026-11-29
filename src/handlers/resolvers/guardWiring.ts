import type { GuardDeps } from '../../ui-api/guard';

// The guard pipeline (applyResolution, findPrecedents, enqueueGuard) is built in parallel. The orchestrator
// connects it here in the integration commit once the guard merges; until then the issue panel resolvers
// answer GUARD_NOT_READY and the panel says so.
export const guardDeps: GuardDeps | null = null;
