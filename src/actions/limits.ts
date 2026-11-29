// Hard caps for Rovo actions / MCP tools: time budget, item count and response size. Pure, no Forge imports.

export const BUDGET_MS = 8_000;
export const CALL_TIMEOUT_MS = 3_000;
export const MAX_ITEMS = 25;
export const MAX_BYTES = 200_000;
export const SHORTENED_NOTE = 'Some long text was shortened to keep the response small.';

export type ActionError = { error: { code: string; message: string } };
export const actionError = (code: string, message: string): ActionError => ({ error: { code, message } });

/** Resolves to `fallback` when `p` does not settle within `ms` (the work itself is not cancelled). */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

function shorten(v: unknown, max: number): unknown {
  if (typeof v === 'string') return v.length <= max ? v : `${v.slice(0, max - 1)}…`;
  if (Array.isArray(v)) return v.map((x) => shorten(x, max));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, max)]));
  return v;
}

function halveArrays(v: unknown): unknown {
  if (Array.isArray(v)) return v.slice(0, Math.ceil(v.length / 2)).map(halveArrays);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, halveArrays(x)]));
  return v;
}

/**
 * Keeps a response under MAX_BYTES: shortens long strings first (marking `truncated: true` with a note),
 * then halves lists as a last resort. Responses already within the cap are returned unchanged.
 */
export function fitResponse<T extends { notes?: string[] }>(out: T, maxBytes = MAX_BYTES): T {
  if (bytes(out) <= maxBytes) return out;
  const { notes = [], ...body } = out;
  let shaped: unknown = body;
  for (const max of [4000, 2000, 1000, 500, 200]) {
    shaped = shorten(body, max);
    if (bytes({ ...(shaped as object), notes, truncated: true }) <= maxBytes) break;
  }
  while (bytes({ ...(shaped as object), notes, truncated: true }) > maxBytes) {
    const next = halveArrays(shaped);
    if (bytes(next) === bytes(shaped)) break; // nothing left to cut
    shaped = next;
  }
  return { ...(shaped as object), notes: [...notes, SHORTENED_NOTE], truncated: true } as unknown as T;
}
