// Pure model selection: newest active model of a tier, from the live `list()` response. No model ids in code.

export type Tier = 'haiku' | 'sonnet' | 'opus';
export interface ListedModel {
  model: string;
  status: string;
  class: string;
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
