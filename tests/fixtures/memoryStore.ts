import type { z } from 'zod';
import type { KvStore } from '../../src/intelligence/models';

/** In-memory stand-in for the KVS wrapper (same semantics: missing or invalid values read as null). */
export function memoryStore(init: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(init));
  const ttl = new Map<string, number | undefined>();
  const store: KvStore = {
    async get<T>(key: string, schema: z.ZodType<T>) {
      const r = schema.safeParse(data.get(key));
      return data.has(key) && r.success ? r.data : null;
    },
    async set(key, value, ttlSeconds) {
      data.set(key, value);
      ttl.set(key, ttlSeconds);
    },
  };
  return { data, ttl, store };
}
