import { SpurError } from '@spur/domain';
import type { JsonSchema } from '@spur/ui';
import { z } from 'zod';
import type { ConfigCodeListsQuery } from '../gql/graphql';

// Code list forms, entry edits and CSV export (WP-523, REQ-CL-001). `upsertCodeList` replaces
// every entry when it is given `entries`, so an edit to one row is applied to all entries, loaded
// page by page, never to the page on screen alone.

export type CodeListRow = ConfigCodeListsQuery['codeLists'][number];

export interface CodeListEntry {
  key: string;
  values: Record<string, string>;
}

/** Largest page the API serves (section 13 connections). */
export const ENTRY_PAGE_SIZE = 200;

const valuesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]).transform(String),
);

/** `CodeListEntry.values` is JSON on the wire: one string per column (REQ-CL-001). */
export function entryValues(raw: unknown): Record<string, string> {
  const parsed = valuesSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

/** Section 13 `CodeListInput` without entries: saving it leaves the entries as they are. */
export function codeListFormSchema(): JsonSchema {
  return {
    type: 'object',
    properties: {
      code: { type: 'string', minLength: 1, maxLength: 64, title: 'Code' },
      name: { type: 'string', minLength: 1, maxLength: 200, title: 'Name' },
      columns: {
        type: 'array',
        title: 'Columns',
        description: 'Named value columns; each entry has a key and one value per column.',
        minItems: 1,
        items: { type: 'string', minLength: 1 },
      },
    },
    required: ['code', 'name', 'columns'],
  };
}

export function codeListFormValues(list: CodeListRow): Record<string, unknown> {
  return { code: list.code, name: list.name, columns: list.columns };
}

// Column names may hold characters a form field path cannot (dots, brackets), so the entry form
// names its value fields by position and titles them with the column name.
const valueField = (i: number) => `value${i}`;

/** One entry: its key and one text field per column. */
export function entryFormSchema(columns: readonly string[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {
    key: { type: 'string', minLength: 1, title: 'Key' },
  };
  columns.forEach((column, i) => {
    properties[valueField(i)] = { type: 'string', title: column };
  });
  return { type: 'object', properties, required: ['key'] };
}

export function entryFormValues(
  columns: readonly string[],
  entry: CodeListEntry,
): Record<string, unknown> {
  const values: Record<string, unknown> = { key: entry.key };
  columns.forEach((column, i) => {
    const value = entry.values[column];
    if (value !== undefined && value !== '') values[valueField(i)] = value;
  });
  return values;
}

export function entryFromForm(
  columns: readonly string[],
  form: Record<string, unknown>,
): CodeListEntry {
  const values: Record<string, string> = {};
  columns.forEach((column, i) => {
    const value = form[valueField(i)];
    if (typeof value === 'string' && value !== '') values[column] = value;
  });
  return { key: String(form.key ?? ''), values };
}

export type EntryChange =
  { kind: 'put'; entry: CodeListEntry; originalKey?: string } | { kind: 'remove'; key: string };

/**
 * Most entries a row save reads and sends. `upsertCodeList` replaces every entry, so a row save
 * sends the whole list; above this size, CSV import (merge) is the way to change a list.
 */
export const MAX_ROW_SAVE_ENTRIES = 10_000;

export const ENTRY_GONE_MESSAGE =
  'This entry was changed or removed by someone else. Reload the page and try again.';

/**
 * Applies one row change to all entries. A key another entry already has is refused, and so is a
 * change to an entry that is no longer there (another editor removed or renamed it).
 */
export function applyEntryChange(
  entries: readonly CodeListEntry[],
  change: EntryChange,
): { entries: CodeListEntry[] } | { error: string } {
  const has = (key: string) => entries.some((e) => e.key === key);
  if (change.kind === 'remove') {
    if (!has(change.key)) return { error: ENTRY_GONE_MESSAGE };
    return { entries: entries.filter((e) => e.key !== change.key) };
  }
  const { entry, originalKey } = change;
  if (originalKey !== undefined && !has(originalKey)) return { error: ENTRY_GONE_MESSAGE };
  if (entry.key !== originalKey && has(entry.key)) {
    return { error: `Another entry already has the key ${entry.key}` };
  }
  if (originalKey === undefined) return { entries: [...entries, entry] };
  return { entries: entries.map((e) => (e.key === originalKey ? entry : e)) };
}

export interface EntryPage {
  entries: CodeListEntry[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  /** `CodeList.updatedAt` as this page saw it; a change between pages refuses the read. */
  updatedAt?: string;
}

const RELOAD = 'Reload the page and try again.';

/**
 * Every entry of a list, following `entries` cursors until the last page. Anything short of a
 * complete, consistent read throws a SpurError, because callers send or export the result as the
 * whole list: a cursor that does not advance, a list whose `updatedAt` changes between pages, a
 * key read twice, or more than `maxEntries` entries.
 */
export async function loadAllEntries(
  fetchPage: (after: string | null) => Promise<EntryPage>,
  options: { maxEntries?: number } = {},
): Promise<CodeListEntry[]> {
  const all: CodeListEntry[] = [];
  const keys = new Set<string>();
  let after: string | null = null;
  let updatedAt: string | undefined;
  for (let first = true; ; first = false) {
    const page = await fetchPage(after);
    if (first) updatedAt = page.updatedAt;
    else if (page.updatedAt !== updatedAt) {
      throw new SpurError('CONFLICT', `The code list changed while it was being read. ${RELOAD}`);
    }
    for (const entry of page.entries) {
      if (keys.has(entry.key)) {
        throw new SpurError(
          'CONFLICT',
          `The key ${entry.key} was read twice while the code list was being read. ${RELOAD}`,
        );
      }
      keys.add(entry.key);
      all.push(entry);
    }
    if (options.maxEntries !== undefined && all.length > options.maxEntries) {
      throw new SpurError(
        'CONFIG_INVALID',
        `Row edits are limited to code lists of at most ${options.maxEntries.toLocaleString('en')} ` +
          'entries. Use CSV import (merge) to change this list.',
      );
    }
    if (!page.pageInfo.hasNextPage) return all;
    const next = page.pageInfo.endCursor ?? null;
    if (next === null || next === after) {
      throw new SpurError(
        'INTERNAL',
        `The code list could not be read completely: the next page has no new cursor. ${RELOAD}`,
      );
    }
    after = next;
  }
}

const csvField = (value: string) =>
  /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

// SPEC-Q-224 (decided): the header is `key` followed by the list's columns, so an exported file
// imports again; one row per entry, RFC 4180 quoting, CRLF line ends.
/** A code list as CSV: header `key,<columns>`, then one row per entry (REQ-CL-001). */
export function codeListCsv(columns: readonly string[], entries: readonly CodeListEntry[]): string {
  const rows = [
    ['key', ...columns],
    ...entries.map((e) => [e.key, ...columns.map((c) => e.values[c] ?? '')]),
  ];
  return `${rows.map((r) => r.map(csvField).join(',')).join('\r\n')}\r\n`;
}
