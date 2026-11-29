import { z } from 'zod';

// Pure model selection: newest active model of a tier, from the live `list()` response. No model ids in code.

export type Tier = 'haiku' | 'sonnet' | 'opus';
export interface ListedModel {
  model: string;
  status: string;
  class: string;
  pricing?: { inputCreditsPerMillionTokens: number; outputCreditsPerMillionTokens: number };
}

/** Version numbers embedded in a model id, e.g. "x-haiku-5-5" -> [5, 5], "x-haiku-4-5-20251001" -> [4, 5, 20251001]. */
const versionOf = (id: string): number[] => (id.match(/\d+/g) ?? []).map(Number);

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

export function pickModel(models: ListedModel[], tier: Tier): string | null {
  const candidates = models.filter((m) => m.class.toLowerCase() === tier && m.status.toLowerCase() === 'active');
  candidates.sort((a, b) => compareVersions(versionOf(b.model), versionOf(a.model)));
  return candidates[0]?.model ?? null;
}

/** The two KVS operations intelligence code needs (signature-compatible with src/platform/kvs.ts). */
export interface KvStore {
  get<T>(key: string, schema: z.ZodType<T>): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
}

const MODELS_KEY = 'llm:models';
const MODELS_TTL_S = 24 * 60 * 60;
const CachedModels = z.object({
  at: z.number(),
  models: z.array(
    z.object({
      model: z.string(),
      status: z.string(),
      class: z.string(),
      pricing: z
        .object({ inputCreditsPerMillionTokens: z.number(), outputCreditsPerMillionTokens: z.number() })
        .optional(),
    }),
  ),
});

/** Credit rates of a model from the cached `list()` response; null when unknown (callers assume the worst). */
export async function cachedPricing(store: KvStore, model: string): Promise<ListedModel['pricing'] | null> {
  const cached = await store.get(MODELS_KEY, CachedModels);
  return cached?.models.find((m) => m.model === model)?.pricing ?? null;
}

/**
 * Model resolution with the `list()` response cached in KVS for 24 h. `fresh` bypasses the cache,
 * used after a chat failure so a retired model is replaced by the next active one of its tier.
 */
export function createModelResolver(store: KvStore, fetchList: () => Promise<ListedModel[]>, now = Date.now) {
  return async (tier: Tier, fresh = false): Promise<string | null> => {
    const cached = fresh ? null : await store.get(MODELS_KEY, CachedModels);
    // TTL expiry in KVS is lazy (up to 48 h), so the timestamp is checked too.
    if (cached && now() - cached.at < MODELS_TTL_S * 1000) return pickModel(cached.models, tier);
    const models = (await fetchList()).map((m) => ({
      model: m.model,
      status: m.status,
      class: m.class,
      ...(m.pricing ? { pricing: m.pricing } : {}),
    }));
    await store.set(MODELS_KEY, { at: now(), models }, MODELS_TTL_S);
    return pickModel(models, tier);
  };
}
