import { invoke } from '@forge/bridge';
import type { ResolverResult } from '../../../src/contracts';

/** A resolver error. Only `code` is used by the UI; the server message is never shown to people. */
export class ApiError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Calls a resolver and unwraps its envelope; transport failures become ApiError('NETWORK'). */
export async function call<T>(name: string, payload: Record<string, unknown> = {}): Promise<T> {
  let res: unknown;
  try {
    res = await invoke(name, payload);
  } catch {
    throw new ApiError('NETWORK');
  }
  const r = res as ResolverResult<T> | undefined;
  if (!r || typeof r !== 'object' || !('ok' in r)) throw new ApiError('BAD_RESPONSE');
  if (!r.ok) throw new ApiError(r.error.code);
  return r.data;
}

export const errorCode = (e: unknown) => (e instanceof ApiError ? e.code : 'UNKNOWN');
