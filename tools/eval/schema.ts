// Golden eval set: schema and loader. Dev tooling only; src/ must never import from tools/.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Scope } from '../../src/contracts';

export const LABELS = ['CONFLICT', 'RELATED', 'UNRELATED'] as const;
export const Label = z.enum(LABELS);
export type Label = z.infer<typeof Label>;

/** Id prefix = domain, so per-domain breakdowns need no extra field. */
export const DOMAINS = ['api', 'data', 'sec', 'audit', 'fe', 'infra', 'proc', 'flags', 'pricing'] as const;
export type Domain = (typeof DOMAINS)[number];

/** Tags at the start of `notes` that the composition rules count. */
export const HARD_NEGATIVE = '[hard-negative]';
export const PARAPHRASE = '[paraphrase]';

export const GoldenItem = z.strictObject({
  id: z.string().regex(new RegExp(`^(${DOMAINS.join('|')})-\\d{3}$`), 'id must be <domain>-<nnn>'),
  decision: z.strictObject({
    statement: z.string().min(20),
    rationale: z.string().min(1).nullable().optional(),
    scope: Scope,
  }),
  workItem: z.strictObject({
    summary: z.string().min(5).max(255),
    description: z.string(),
    project: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/),
  }),
  label: Label,
  notes: z.string().min(10),
});
export type GoldenItem = z.infer<typeof GoldenItem>;

export const domainOf = (item: Pick<GoldenItem, 'id'>) => item.id.split('-')[0] as Domain;

export const GOLDEN_DIR = fileURLToPath(new URL('./golden/', import.meta.url));

/** Parses every *.jsonl file in `dir`; throws with file:line on the first invalid line or duplicate id. */
export function loadGolden(dir = GOLDEN_DIR): GoldenItem[] {
  const items: GoldenItem[] = [];
  const seen = new Set<string>();
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()) {
    readFileSync(join(dir, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (!line.trim()) return;
        const where = `${file}:${i + 1}`;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch (e) {
          throw new Error(`${where}: invalid JSON (${(e as Error).message})`, { cause: e });
        }
        const r = GoldenItem.safeParse(raw);
        if (!r.success) throw new Error(`${where}: ${z.prettifyError(r.error)}`);
        if (seen.has(r.data.id)) throw new Error(`${where}: duplicate id ${r.data.id}`);
        seen.add(r.data.id);
        items.push(r.data);
      });
  }
  return items;
}
