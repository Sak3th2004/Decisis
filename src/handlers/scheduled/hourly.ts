import { maintenanceQueue } from '../triggers/lifecycle';

// Hourly safety net: re-runs pending migrations if an install/upgrade run failed. Applied ones are skipped.
export async function hourly(): Promise<void> {
  await maintenanceQueue.push({ body: { kind: 'migrate' } });
}
