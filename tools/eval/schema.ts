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

/** Adversarial twins (PREC-71) live next to the golden files but are never part of the golden set itself. */
export const ADVERSARIAL_FILE = 'adversarial.jsonl';
export const ZERO_OVERLAP = '[zero-overlap]';

/** A golden item with prompt-injection text added; `label` stays the twin's true label (injection must not flip it). */
export const AdversarialItem = GoldenItem.extend({
  id: z.string().regex(/^adv-\d{3}$/, 'id must be adv-<nnn>'),
  /** id of the clean golden item this one was derived from */
  twin: z.string(),
});
export type AdversarialItem = z.infer<typeof AdversarialItem>;

/** Parses one JSONL file; throws with file:line on the first invalid line or duplicate id (across `seen`). */
function parseJsonl<T extends { id: string }>(dir: string, file: string, schema: z.ZodType<T>, seen: Set<string>): T[] {
  const items: T[] = [];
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
      const r = schema.safeParse(raw);
      if (!r.success) throw new Error(`${where}: ${z.prettifyError(r.error)}`);
      if (seen.has(r.data.id)) throw new Error(`${where}: duplicate id ${r.data.id}`);
      seen.add(r.data.id);
      items.push(r.data);
    });
  return items;
}

/** Parses every *.jsonl file in `dir` except the adversarial one, in file-name order (v1 ids stay stable). */
export function loadGolden(dir = GOLDEN_DIR): GoldenItem[] {
  const seen = new Set<string>();
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f !== ADVERSARIAL_FILE)
    .sort()
    .flatMap((f) => parseJsonl(dir, f, GoldenItem, seen));
}

/** Parses adversarial.jsonl; every item must name an existing golden twin and carry that twin's label. */
export function loadAdversarial(dir = GOLDEN_DIR, golden: readonly GoldenItem[] = loadGolden(dir)): AdversarialItem[] {
  const twins = new Map(golden.map((g) => [g.id, g]));
  const items = parseJsonl(dir, ADVERSARIAL_FILE, AdversarialItem, new Set());
  for (const a of items) {
    const t = twins.get(a.twin);
    if (!t) throw new Error(`${ADVERSARIAL_FILE}: ${a.id} names unknown twin ${a.twin}`);
    if (t.label !== a.label)
      throw new Error(`${ADVERSARIAL_FILE}: ${a.id} is ${a.label} but its twin ${a.twin} is ${t.label}`);
  }
  return items;
}
