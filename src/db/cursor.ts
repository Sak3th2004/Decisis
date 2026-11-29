import { z } from 'zod';
import { DbError } from './db';

// Keyset cursor over (updated_at DESC, id DESC). Opaque to clients: base64url JSON.
const Cursor = z.tuple([z.string().min(1).max(32), z.string().min(1).max(36)]);
export type Cursor = { updatedAt: string; id: string };

export const encodeCursor = (c: Cursor): string =>
  Buffer.from(JSON.stringify([c.updatedAt, c.id])).toString('base64url');

export function decodeCursor(raw: string): Cursor {
  try {
    const [updatedAt, id] = Cursor.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    return { updatedAt, id };
  } catch {
    throw new DbError('INVALID_CURSOR', 'The page cursor is not valid');
  }
}

export const MAX_PAGE = 50;
export const pageSize = (limit: number | undefined): number => Math.min(Math.max(Math.trunc(limit ?? 25), 1), MAX_PAGE);
