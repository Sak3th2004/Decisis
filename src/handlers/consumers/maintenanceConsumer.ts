import type { AsyncEvent } from '@forge/events';
import { kvs, WhereConditions } from '@forge/kvs';
import { MaintenanceJob } from '../../contracts';
import { forgeDb } from '../../db/forgeDb';
import { runMigrations } from '../../db/migrate';
import { kvGet, kvSet } from '../../platform/kvs';
import { log } from '../../platform/log';
import { purgeStep, PurgeStatus, PURGE_STATUS_KEY, type PurgeDeps } from '../../ui-api/purge';
import { maintenanceQueue } from '../triggers/lifecycle';

const purgeDeps: PurgeDeps = {
  db: forgeDb,
  async deleteCursorBatch() {
    const page = await kvs.query().where('key', WhereConditions.beginsWith('capture-cursor:')).limit(100).getMany();
    await Promise.all(page.results.map((r) => kvs.delete(r.key)));
    return page.results.length;
  },
  getStatus: () => kvGet(PURGE_STATUS_KEY, PurgeStatus),
  setStatus: (s) => kvSet(PURGE_STATUS_KEY, s),
  next: async () => void (await maintenanceQueue.push({ body: { kind: 'purge' } })),
  now: () => new Date().toISOString(),
};

export async function maintenanceConsumer(event: AsyncEvent): Promise<void> {
  const job = MaintenanceJob.safeParse(event.body);
  if (!job.success) {
    log.error('maintenance.job.invalid', {});
    return;
  }
  if (job.data.kind === 'purge') {
    const s = await purgeStep(purgeDeps); // throws on failure so the queue retries
    if (s.state === 'done') log.info('purge.finished', { deleted: s.deleted });
    return;
  }
  await runMigrations(); // throws on failure so the queue retries
}
