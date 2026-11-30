import { Queue } from '@forge/events';
import { log } from '../../platform/log';

export type MaintenanceJob = { kind: 'migrate' | 'purge' };
export const maintenanceQueue = new Queue<MaintenanceJob>({ key: 'maintenance-queue' });

// Install/upgrade: schedule schema migrations; the consumer has the long timeout DDL may need.
export async function onLifecycle(event: { eventType?: string }): Promise<void> {
  await maintenanceQueue.push({ body: { kind: 'migrate' } });
  log.info('lifecycle.migrate.enqueued', { eventType: event?.eventType ?? 'unknown' });
}
