import { forgeDb } from '../../db/forgeDb';
import { recomputeHealth } from '../../domain/health';
import { log } from '../../platform/log';

// Nightly: recompute every decision's health score. The deadline keeps it inside the default 55 s function timeout.
export async function nightly(): Promise<void> {
  const r = await recomputeHealth(forgeDb, { deadlineMs: 45_000 });
  log.info('health.recomputed', r);
}
