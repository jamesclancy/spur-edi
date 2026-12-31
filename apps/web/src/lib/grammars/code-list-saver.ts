// Saving the code lists a grammar import brings with it (WP-916, REQ-CL-001, REQ-CL-002). The X12
// template import uses it first; the EDIFACT import (WP-918) later. Each list is looked up by its
// code among the tenant's lists, archived ones included, because a code is unique among both. A
// new list is created; one that exists is left as it is unless the user picks replace
// (SPEC-Q-1135). Every save goes through `upsertCodeList`, and a list above the row-save limit
// gets its entries through the CSV import route the Code lists screen documents. One failed list
// never stops the others.
import type { GeneratedCodeList } from '@spur/grammar';
import { type CodeListEntry, codeListCsv, MAX_ROW_SAVE_ENTRIES } from '../code-lists';

/** Largest CSV `importCodeListCsv` reads, in bytes (the API's limit, SPEC-Q-245). */
export const CODE_LIST_CSV_MAX_BYTES = 10 * 1024 * 1024;

/** A code list an import brings: a code, a name, columns and entries. */
export interface ImportedCodeList {
  code: string;
  name: string;
  columns: string[];
  entries: CodeListEntry[];
}

/** A tenant code list as `codeLists(includeArchived: true)` returns it. */
export interface TenantCodeList {
  id: string;
  code: string;
  name: string;
  columns: readonly string[];
  archivedAt?: string | null;
}

/** A user error of `upsertCodeList` or `importCodeListCsv`. */
export interface ListError {
  field?: readonly string[] | null;
  code: string;
  message: string;
}

/** The API calls the saver makes; the console binds them to its GraphQL client. */
export interface CodeListSaverDeps {
  /** Every code list of the tenant, archived ones included. */
  listCodeLists: () => Promise<readonly TenantCodeList[]>;
  /** Every entry of one list. */
  loadEntries: (id: string) => Promise<CodeListEntry[]>;
  /** `upsertCodeList`; `entries` left out keeps the list's entries. */
  upsert: (input: {
    id?: string;
    code: string;
    name: string;
    columns: string[];
    entries?: CodeListEntry[];
  }) => Promise<{ id: string | null; errors: readonly ListError[] }>;
  /** Stages `csv` with `createUpload(CODE_LIST_CSV)` and runs `importCodeListCsv` in REPLACE. */
  replaceEntriesFromCsv: (
    listId: string,
    csv: string,
    filename: string,
  ) => Promise<{ errors: readonly ListError[] }>;
}

/** What the user may do with a list whose code the tenant already has. */
export type ExistingChoice = 'keep' | 'replace' | 'skip';

/** One imported list and what the tenant already has under its code. */
export type PlannedList =
  | { list: ImportedCodeList; existing: null }
  | {
      list: ImportedCodeList;
      existing: TenantCodeList;
      /** Entries added, removed or changed by a replace. */
      differences: number;
      /** True when a replace would also change the name or the columns. */
      detailsDiffer: boolean;
    };

export type ListOutcome = 'created' | 'replaced' | 'kept' | 'skipped' | 'unchanged' | 'failed';

/** The result of one list. `message` explains a failure. */
export interface ListResult {
  code: string;
  outcome: ListOutcome;
  entries: number;
  message?: string;
}

/** An imported list in the shape `upsertCodeList` takes, entries sorted by key. */
export function fromGenerated(list: GeneratedCodeList): ImportedCodeList {
  return {
    code: list.code,
    name: list.name,
    columns: [...list.columns],
    entries: Object.entries(list.entries)
      .map(([key, values]) => ({ key, values: { ...values } }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
}

const sameValues = (a: Record<string, string>, b: Record<string, string>) => {
  const keys = Object.keys(a).filter((k) => a[k] !== '');
  const other = Object.keys(b).filter((k) => b[k] !== '');
  return keys.length === other.length && keys.every((k) => a[k] === b[k]);
};

/** How many entries a replace of `before` by `after` adds, removes or changes. */
export function countDifferences(
  before: readonly CodeListEntry[],
  after: readonly CodeListEntry[],
): number {
  const old = new Map(before.map((e) => [e.key, e.values]));
  let count = 0;
  for (const entry of after) {
    const values = old.get(entry.key);
    if (values === undefined || !sameValues(values, entry.values)) count += 1;
    old.delete(entry.key);
  }
  return count + old.size;
}

const sameColumns = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((c, i) => c === b[i]);

/** Looks up each imported list among the tenant's and counts what a replace would change. */
export async function planCodeLists(
  lists: readonly ImportedCodeList[],
  deps: Pick<CodeListSaverDeps, 'listCodeLists' | 'loadEntries'>,
): Promise<PlannedList[]> {
  const byCode = new Map((await deps.listCodeLists()).map((l) => [l.code, l]));
  const plan: PlannedList[] = [];
  for (const list of lists) {
    const existing = byCode.get(list.code);
    if (existing === undefined) {
      plan.push({ list, existing: null });
      continue;
    }
    const entries = await deps.loadEntries(existing.id);
    plan.push({
      list,
      existing,
      differences: countDifferences(entries, list.entries),
      detailsDiffer: existing.name !== list.name || !sameColumns(existing.columns, list.columns),
    });
  }
  return plan;
}

/** True when the tenant already holds this list exactly as imported. */
export const isUnchanged = (item: PlannedList) =>
  item.existing !== null && item.differences === 0 && !item.detailsDiffer;

/** True when the user has to choose keep, replace or skip for this list. */
export const needsChoice = (item: PlannedList) => item.existing !== null && !isUnchanged(item);

const errorText = (errors: readonly ListError[]) =>
  errors.map((e) => `${e.code}: ${e.message}`).join(' ');

/** Stops a list too large for any request with a message saying what to do instead. */
function tooLarge(list: ImportedCodeList): string | null {
  if (list.entries.length <= MAX_ROW_SAVE_ENTRIES) return null;
  const bytes = new TextEncoder().encode(codeListCsv(list.columns, list.entries)).length;
  if (bytes <= CODE_LIST_CSV_MAX_BYTES) return null;
  return (
    `The list has ${list.entries.length.toLocaleString('en')} entries, more than one request ` +
    `may carry (a CSV import reads at most ${CODE_LIST_CSV_MAX_BYTES.toLocaleString('en')} ` +
    'bytes). Split it and import the parts on the Code lists screen.'
  );
}

class ListFailure extends Error {}

async function saveOne(
  item: PlannedList,
  choice: ExistingChoice,
  deps: CodeListSaverDeps,
): Promise<ListResult> {
  const { list } = item;
  const result = (outcome: ListOutcome, message?: string): ListResult => ({
    code: list.code,
    outcome,
    entries: list.entries.length,
    ...(message === undefined ? {} : { message }),
  });
  if (isUnchanged(item)) return result('unchanged');
  if (item.existing !== null && choice !== 'replace')
    return result(choice === 'skip' ? 'skipped' : 'kept');
  const large = tooLarge(list);
  if (large !== null) return result('failed', large);

  const details = { code: list.code, name: list.name, columns: [...list.columns] };
  const viaCsv = list.entries.length > MAX_ROW_SAVE_ENTRIES;
  const upsert = async (input: Parameters<CodeListSaverDeps['upsert']>[0]) => {
    const saved = await deps.upsert(input);
    if (saved.errors.length > 0 || saved.id === null) {
      throw new ListFailure(errorText(saved.errors) || 'The code list was not saved');
    }
    return saved.id;
  };
  const csvEntries = async (id: string) => {
    const imported = await deps.replaceEntriesFromCsv(
      id,
      codeListCsv(list.columns, list.entries),
      `${list.code}.csv`,
    );
    if (imported.errors.length > 0) throw new ListFailure(errorText(imported.errors));
  };

  try {
    if (item.existing === null) {
      if (!viaCsv) await upsert({ ...details, entries: list.entries });
      else {
        // An empty list first, then its entries by CSV (MAX_ROW_SAVE_ENTRIES).
        await csvEntries(await upsert({ ...details, entries: [] }));
      }
      return result('created');
    }
    const id = item.existing.id;
    if (!viaCsv) await upsert({ id, ...details, entries: list.entries });
    else {
      // The CSV header must name the list's own columns, so a large replace keeps them.
      if (!sameColumns(item.existing.columns, list.columns)) {
        return result(
          'failed',
          'The list is too large to replace with different columns in one step. Change its ' +
            'columns on the Code lists screen first, then run this step again.',
        );
      }
      await csvEntries(id);
      if (item.existing.name !== list.name) await upsert({ id, ...details });
    }
    return result('replaced');
  } catch (error) {
    const message =
      error instanceof ListFailure
        ? error.message
        : `The request failed: ${error instanceof Error ? error.message : 'unknown error'}`;
    return result('failed', message);
  }
}

/**
 * Saves each planned list in turn: creates a new one, and for one that exists follows the user's
 * choice (keep when none is given). A failure is reported for its list and the next list is saved.
 */
export async function saveCodeLists(
  plan: readonly PlannedList[],
  choices: Readonly<Record<string, ExistingChoice>>,
  deps: CodeListSaverDeps,
): Promise<ListResult[]> {
  const results: ListResult[] = [];
  for (const item of plan) {
    results.push(await saveOne(item, choices[item.list.code] ?? 'keep', deps));
  }
  return results;
}

/** The result of one list in words. */
export function describeResult(result: ListResult): string {
  const entries = `${result.entries} ${result.entries === 1 ? 'entry' : 'entries'}`;
  switch (result.outcome) {
    case 'created':
      return `${result.code}: created with ${entries}.`;
    case 'replaced':
      return `${result.code}: replaced; it now has ${entries}.`;
    case 'kept':
      return `${result.code}: the existing list was kept as it was.`;
    case 'skipped':
      return `${result.code}: skipped; nothing was saved.`;
    case 'unchanged':
      return `${result.code}: already saved with the same entries.`;
    case 'failed':
      return `${result.code}: not saved. ${result.message ?? ''}`.trim();
  }
}
