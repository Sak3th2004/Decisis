import { migrationRunner } from '@forge/sql';
import { log } from '../platform/log';
import { MIGRATIONS } from './schema';

// The SDK allows a single migrationRunner chain per app, so it is built once here.
const runner = MIGRATIONS.reduce((r, [name, ddl]) => r.enqueue(name, ddl), migrationRunner);

/** Applies pending migrations. Already-applied ones are skipped by the runner; failures throw so the queue retries. */
export async function runMigrations(): Promise<string[]> {
  const started = Date.now();
  const applied = await runner.run();
  log.info('db.migrations.run', { applied: applied.length, total: MIGRATIONS.length, ms: Date.now() - started });
  return applied;
}

export async function migrationStatus(): Promise<{ applied: number; total: number }> {
  const done = await runner.list();
  return { applied: done.length, total: MIGRATIONS.length };
}
