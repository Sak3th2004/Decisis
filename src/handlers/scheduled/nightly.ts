import { forgeDb } from '../../db/forgeDb';
import { recomputeHealth } from '../../domain/health';
import { log } from '../../platform/log';
import { startReconcile } from '../consumers/backfillConsumer';

// Nightly: start the reconcile chains (they run on the backfill queue, not here), then recompute every decision's
// health score. The deadline keeps it inside the default 55 s function timeout. A failed reconcile start must not
// cost the health recompute.
export async function nightly(): Promise<void> {
  await startReconcile().then(
    () => log.info('capture.reconcile.started', {}),
    (e: unknown) => log.error('capture.reconcile.failed', { message: e instanceof Error ? e.message : String(e) }),
  );
  const r = await recomputeHealth(forgeDb, { deadlineMs: 45_000 });
  log.info('health.recomputed', r);
}
