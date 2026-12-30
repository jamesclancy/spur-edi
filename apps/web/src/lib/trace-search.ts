import type { TraceSearchQuery } from '../gql/graphql';
import { rangeWindow } from './artifact-filter';
import { asIso, kindLabel } from './trace';

// Pure logic of the Trace landing page search (WP-843, SPEC-Q-1048): the same rules as the
// command palette, over 400 days (REQ-BLOB-003), with an id lookup when the text is a UUID.

/** One row of the landing page tables; the recent files query selects the same fields. */
export type SearchRow = NonNullable<TraceSearchQuery['byId']>;

const MIN = 2;
const MAX = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The trimmed search text from `?q=`, or null when it is too short or too long to search. */
export function searchText(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim();
  return text.length >= MIN && text.length <= MAX ? text : null;
}

export const isUuid = (text: string) => UUID.test(text);

/**
 * Variables of `TraceSearch` for a text. The filename search needs a letter or digit (the API
 * refuses it otherwise); the id lookup runs only for a UUID.
 */
export function searchVariables(q: string, now: Date) {
  return {
    q,
    ...rangeWindow('400d', now),
    byFile: /[\p{L}\p{N}]/u.test(q),
    id: q,
    byId: isUuid(q),
  };
}

const newestFirst = (a: SearchRow, b: SearchRow) =>
  asIso(b.createdAt).localeCompare(asIso(a.createdAt)) || a.id.localeCompare(b.id);

/** Every search's rows once each, newest first; `more` when any search had another page. */
export function mergeSearch(data: TraceSearchQuery): { rows: SearchRow[]; more: boolean } {
  const lists = [data.byRef, data.byControl, data.byFile].filter((l) => l != null);
  const byId = new Map<string, SearchRow>();
  for (const row of [...lists.flatMap((l) => l.edges.map((e) => e.node)), data.byId]) {
    if (row && !byId.has(row.id)) byId.set(row.id, row);
  }
  return {
    rows: [...byId.values()].sort(newestFirst),
    more: lists.some((l) => l.pageInfo.hasNextPage),
  };
}

/** "Inbound file orders.edi", "Outbound document PO-4711" or the kind and id. */
export function artifactLabel(row: SearchRow): string {
  return `${kindLabel(row)} ${row.filename ?? row.businessRef ?? row.id}`;
}
