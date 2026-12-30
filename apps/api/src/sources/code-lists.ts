import {
  type CodeListEntryRow,
  type CodeListRow,
  type CodeListsRepository,
  type Database,
  type TenantTx,
  withTenant,
} from '@spur/db';
import { isSpurError, newId } from '@spur/domain';
import {
  type CodeListRec,
  type CodeListsSource,
  codeListImportAudit,
  codeListUpsertAudit,
  type UserErrorShape,
} from '@spur/graphql';
import type { BlobStore, Clock } from '@spur/ports';
import { parseCsv } from '../csv.ts';
import {
  type ConfigPublisher,
  compileOrRefuse,
  Refused,
  readBlob,
  refusable,
  tenantOf,
} from './config-shared.ts';
import type { SampleCodeList } from './grammars.ts';

/** Largest CSV `importCodeListCsv` reads (SPEC-Q-245). */
export const CODE_LIST_CSV_MAX_BYTES = 10 * 1024 * 1024;
/** Row errors reported per import; the rest are counted in the last message. */
export const MAX_ROW_ERRORS = 100;

export interface CodeListsDeps {
  db: Database;
  codeLists: CodeListsRepository;
  blobs: Pick<BlobStore, 'get'>;
  clock: Clock;
  publisher: ConfigPublisher;
}

const toRec = (row: CodeListRow): CodeListRec => ({
  id: row.id,
  code: row.code,
  name: row.name,
  columns: [...row.columns],
  updatedAt: row.updatedAt.toISOString(),
  ...(row.archivedAt == null ? {} : { archivedAt: row.archivedAt.toISOString() }),
});

const csvError = (message: string): UserErrorShape => ({
  field: ['uploadKey'],
  code: 'CONFIG_INVALID',
  message,
});

/**
 * The entries of a code list CSV (REQ-CL-001): a header row of the key column and then every
 * column of the list, each once, in any order; one entry per later row. Errors name their line.
 */
export function csvEntries(
  text: string,
  columns: readonly string[],
): { entries: CodeListEntryRow[] } | { errors: UserErrorShape[] } {
  const parsed = parseCsv(text);
  if (!parsed.ok) return { errors: [csvError(`Line ${parsed.line}: ${parsed.message}`)] };
  const [header, ...rows] = parsed.rows;
  if (header === undefined) return { errors: [csvError('Line 1: the file has no header row')] };
  const names = header.cells.slice(1);
  const expected = [...columns].sort();
  if (
    (header.cells[0] ?? '').trim() === '' ||
    names.length !== expected.length ||
    [...names].sort().some((n, i) => n !== expected[i])
  ) {
    return {
      errors: [
        csvError(
          `Line ${header.line}: the header must be the key column, then the columns ${columns.join(', ')}`,
        ),
      ],
    };
  }
  const errors: UserErrorShape[] = [];
  let more = 0;
  const fail = (message: string) => {
    if (errors.length < MAX_ROW_ERRORS) errors.push(csvError(message));
    else more += 1;
  };
  const seen = new Map<string, number>();
  const entries: CodeListEntryRow[] = [];
  for (const row of rows) {
    if (row.cells.length !== header.cells.length) {
      fail(`Line ${row.line}: expected ${header.cells.length} fields, found ${row.cells.length}`);
      continue;
    }
    const key = row.cells[0] as string;
    if (key.trim() === '') {
      fail(`Line ${row.line}: the key is empty`);
      continue;
    }
    const first = seen.get(key);
    if (first !== undefined) {
      fail(`Line ${row.line}: key ${JSON.stringify(key)} repeats line ${first}`);
      continue;
    }
    seen.set(key, row.line);
    entries.push({
      key,
      values: Object.fromEntries(names.map((n, i) => [n, row.cells[i + 1] as string])),
    });
  }
  if (more > 0) errors.push(csvError(`${more} more rows have errors`));
  return errors.length > 0 ? { errors } : { entries };
}

/**
 * Code lists over Postgres for one request's tenant (WP-503). Every call runs in a `withTenant`
 * transaction (REQ-SEC-001); each change writes its audit row in that transaction (REQ-API-008),
 * is compiled before it commits and publishes the tenant's snapshot after (REQ-CL-003).
 */
export function databaseCodeListsSource(
  deps: CodeListsDeps,
  tenantId: string | null,
): CodeListsSource {
  const { db, codeLists } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => withTenant(db, tenantOf(tenantId), fn);
  const refuse = (field: string[], code: string, message: string): never => {
    throw new Refused([{ field, code, message }]);
  };

  return {
    getCodeLists: (ids) =>
      inTenant(async (tx) => {
        const found = new Map((await codeLists.getMany(tx, ids)).map((r) => [r.id, toRec(r)]));
        return ids.map((id) => found.get(id) ?? null);
      }),
    list: () => inTenant(async (tx) => (await codeLists.list(tx)).map(toRec)),
    // One query for every list (REQ-API-007); row-level security hides other tenants' entries.
    entriesOfLists: (listIds, search) =>
      inTenant(async (tx) => {
        const byList = new Map<string, CodeListEntryRow[]>();
        for (const { listId, ...entry } of await codeLists.entriesOfLists(
          tx,
          listIds,
          search ?? undefined,
        )) {
          byList.set(listId, [...(byList.get(listId) ?? []), entry]);
        }
        return listIds.map((id) => byList.get(id) ?? []);
      }),

    async upsert(input, record) {
      const tenant = tenantOf(tenantId);
      const result = await refusable(() =>
        inTenant(async (tx) => {
          const existing =
            input.id === undefined ? null : ((await codeLists.getMany(tx, [input.id]))[0] ?? null);
          if (input.id !== undefined && existing === null) {
            refuse(['input', 'id'], 'NOT_FOUND', 'No such code list');
          }
          if (await codeLists.codeTaken(tx, input.code, existing?.id ?? null)) {
            refuse(['input', 'code'], 'CONFLICT', 'Another code list has this code');
          }
          const before = existing === null ? [] : await codeLists.entries(tx, existing.id);
          const beforeList = existing === null ? null : toRec(existing);
          const entries = (input.entries as CodeListEntryRow[] | undefined) ?? before;
          if (input.entries === undefined) {
            const allowed = new Set(input.columns);
            const stray = before.find((e) => Object.keys(e.values).some((k) => !allowed.has(k)));
            if (stray !== undefined) {
              refuse(
                ['input', 'columns'],
                'CONFIG_INVALID',
                `Entry ${JSON.stringify(stray.key)} has a value for a column the list would no longer have`,
              );
            }
          }
          const row: CodeListRow = {
            id: existing?.id ?? newId(deps.clock),
            tenantId: tenant,
            code: input.code,
            name: input.name,
            columns: input.columns,
            updatedAt: deps.clock.now(),
          };
          if (existing === null) await codeLists.insert(tx, row);
          else await codeLists.update(tx, row.id, row);
          if (input.entries !== undefined) {
            await codeLists.replaceEntries(tx, tenant, row.id, entries);
          }
          await compileOrRefuse(deps.publisher, tx, tenant, ['input']);
          const list = toRec(row);
          await record(
            codeListUpsertAudit(beforeList && { list: beforeList, entries: before }, {
              list,
              entries,
            }),
            tx,
          );
          return list;
        }),
      );
      if ('ok' in result) await deps.publisher.publish(tenant);
      return result;
    },

    async importCsv(listId, uploadKey, mode, record) {
      const tenant = tenantOf(tenantId);
      const list = (await inTenant((tx) => codeLists.getMany(tx, [listId])))[0];
      if (list === undefined) return null;
      let bytes: Uint8Array | null;
      try {
        bytes = await readBlob(deps.blobs, uploadKey, CODE_LIST_CSV_MAX_BYTES);
      } catch (error) {
        if (isSpurError(error) && error.code === 'NOT_FOUND') {
          return {
            errors: [
              {
                field: ['uploadKey'],
                code: 'NOT_FOUND',
                message: 'Nothing was uploaded to this key',
              },
            ],
          };
        }
        throw error;
      }
      if (bytes === null) {
        return { errors: [csvError(`The file is larger than ${CODE_LIST_CSV_MAX_BYTES} bytes`)] };
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return { errors: [csvError('The file is not UTF-8 text')] };
      }
      const parsed = csvEntries(text, list.columns);
      if ('errors' in parsed) return parsed;

      const result = await refusable(() =>
        inTenant(async (tx) => {
          // Read again inside the transaction: the list may have changed since.
          const row = (await codeLists.getMany(tx, [listId]))[0];
          if (row === undefined) refuse(['codeListId'], 'NOT_FOUND', 'No such code list');
          const current = row as CodeListRow;
          if (current.columns.join('\u0000') !== list.columns.join('\u0000')) {
            refuse(['codeListId'], 'CONFLICT', 'The list columns changed during the import');
          }
          const before = (await codeLists.entries(tx, listId)).length;
          if (mode === 'replace')
            await codeLists.replaceEntries(tx, tenant, listId, parsed.entries);
          else await codeLists.mergeEntries(tx, tenant, listId, parsed.entries);
          const updatedAt = deps.clock.now();
          await codeLists.touch(tx, listId, updatedAt);
          const after = (await codeLists.entries(tx, listId)).length;
          await compileOrRefuse(deps.publisher, tx, tenant, ['uploadKey']);
          const rec = toRec({ ...current, updatedAt });
          await record(
            codeListImportAudit(rec, mode, uploadKey, {
              before,
              after,
              rows: parsed.entries.length,
            }),
            tx,
          );
          return rec;
        }),
      );
      if ('ok' in result) await deps.publisher.publish(tenant);
      return result;
    },
  };
}

/**
 * Every code list of the tenant with its entries by key, for checking a sample's fields
 * (REQ-CL-002): two queries whatever the number of lists (REQ-API-007).
 */
export function tenantCodeLists(
  repo: Pick<CodeListsRepository, 'list' | 'entriesOfLists'>,
): (tx: TenantTx) => Promise<SampleCodeList[]> {
  return async (tx) => {
    const lists = await repo.list(tx);
    const entries = new Map<string, Record<string, unknown>>(lists.map((l) => [l.id, {}]));
    for (const e of await repo.entriesOfLists(
      tx,
      lists.map((l) => l.id),
    )) {
      const of = entries.get(e.listId);
      if (of !== undefined) of[e.key] = e.values;
    }
    return lists.map((l) => ({ code: l.code, entries: entries.get(l.id) ?? {} }));
  };
}
