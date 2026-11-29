import type { AsyncEvent } from '@forge/events';
import { z } from 'zod';
import { runMigrations } from '../../db/migrate';
import { log } from '../../platform/log';

const Job = z.object({ kind: z.literal('migrate') });

export async function maintenanceConsumer(event: AsyncEvent): Promise<void> {
  if (!Job.safeParse(event.body).success) {
    log.error('maintenance.job.invalid', {});
    return;
  }
  await runMigrations(); // throws on failure so the queue retries
}
