import { SpurError } from '@spur/domain';
import { z } from 'zod';

/**
 * Sort position of an artifact: `createdAt` in epoch milliseconds, then id. Results are ordered
 * by both, descending; the id breaks ties between artifacts created in the same millisecond.
 */
export type SortKey = readonly [createdAtMs: number, id: string];

const sortKeySchema = z.tuple([z.number().int(), z.string().min(1)]);

export function sortKeyOf(doc: { createdAt: string; id: string }): SortKey {
  return [Date.parse(doc.createdAt), doc.id];
}

/** Negative when `a` comes first in the result order (newest first, then higher id first). */
export function compareSortKeys(a: SortKey, b: SortKey): number {
  if (a[0] !== b[0]) return b[0] - a[0];
  if (a[1] === b[1]) return 0;
  return a[1] < b[1] ? 1 : -1;
}

/** Opaque cursor: the `search_after` values of the last item on a page. */
export function encodeCursor(key: SortKey): string {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): SortKey {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    value = undefined;
  }
  const parsed = sortKeySchema.safeParse(value);
  if (!parsed.success) {
    // SPEC-Q-026: no catalogue code for an invalid API argument; FIELD_INVALID is the closest.
    throw new SpurError('FIELD_INVALID', 'Invalid page cursor', { details: { field: 'after' } });
  }
  return parsed.data;
}
