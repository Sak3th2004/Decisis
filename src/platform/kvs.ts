import { kvs } from '@forge/kvs';
import type { z } from 'zod';
import { log } from './log';

// Typed KVS access: every read is zod-validated; a malformed or missing value reads as null.
// Keys are namespaced "<area>:<id>" (architecture §4); each owning module builds its own keys.

export async function kvGet<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
  const raw = await kvs.get<unknown>(key);
  if (raw === undefined) return null;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  log.warn('kvs.invalid', { key });
  return null;
}

export async function kvSet<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
  await kvs.set(key, value, ttlSeconds ? { ttl: { unit: 'SECONDS', value: ttlSeconds } } : undefined);
}
