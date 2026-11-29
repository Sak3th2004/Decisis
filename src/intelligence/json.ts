import type { z } from 'zod';

// Defensive structured-output handling: models may wrap JSON in fences or prose; we take the first
// top-level object, validate it, allow one repair round trip, then fail closed (null).

/** First balanced top-level JSON object in `text`, parsed; throws when there is none. */
export function extractJson(text: string): unknown {
  const stripped = text.replace(/```(?:json)?/gi, '');
  let start = stripped.indexOf('{');
  while (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < stripped.length; i++) {
      const c = stripped[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try {
          return JSON.parse(stripped.slice(start, i + 1));
        } catch {
          break; // balanced but not JSON (e.g. "{placeholder}" in prose): try the next '{'
        }
      }
    }
    start = stripped.indexOf('{', start + 1);
  }
  throw new Error('no JSON object in model output');
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseJson<T>(schema: z.ZodType<T>, text: string): ParseResult<T> {
  let raw: unknown;
  try {
    raw = extractJson(text);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const r = schema.safeParse(raw);
  if (r.success) return { ok: true, value: r.data };
  const issue = r.error.issues[0];
  return { ok: false, error: `${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'invalid'}` };
}

/** Appended to the original user prompt for the single repair attempt. */
export function repairInstruction(previous: string, error: string): string {
  return [
    'Your previous output was not valid. Problem: ' + error.slice(0, 200),
    '<previous_output>',
    previous.slice(0, 4000),
    '</previous_output>',
    'Return only one valid JSON object matching the schema described above. No prose, no code fences.',
  ].join('\n');
}

/**
 * Calls `call()` once, and once more with a repair instruction if the output does not validate.
 * `call` returns null when no call could be made (e.g. budget exhausted). Returns null to fail closed.
 */
export async function completeJson<T>(
  schema: z.ZodType<T>,
  call: (repair?: string) => Promise<string | null>,
): Promise<T | null> {
  const first = await call();
  if (first === null) return null;
  const a = parseJson(schema, first);
  if (a.ok) return a.value;
  const second = await call(repairInstruction(first, a.error));
  if (second === null) return null;
  const b = parseJson(schema, second);
  return b.ok ? b.value : null;
}
