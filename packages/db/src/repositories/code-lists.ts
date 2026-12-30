import { idSchema } from '@spur/domain';
import { and, asc, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { codeList, codeListEntry } from '../../schema/index.ts';
import { insertValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';
import { likePattern } from './grammars.ts';

// Code lists repository (WP-503, REQ-CL-001). Every call runs in a `withTenant` transaction, so
// row-level security keeps it to the caller's tenant (REQ-SEC-001).

/** `archivedAt` (CR-087) is null or absent when the list is not archived. */
export type CodeListRow = Omit<typeof codeList.$inferSelect, 'archivedAt'> & {
  archivedAt?: Date | null;
};

export interface CodeListEntryRow {
  key: string;
  values: Record<string, unknown>;
}

/** Rows per insert statement, well under Postgres' 65,535 bind parameters (4 per row). */
const INSERT_CHUNK = 1_000;

export interface CodeListsRepository {
  list(tx: TenantTx): Promise<CodeListRow[]>;
  /** Rows by id; ids that are not UUIDs match nothing. */
  getMany(tx: TenantTx, ids: readonly string[]): Promise<CodeListRow[]>;
  /** True when another list of the tenant has this code. */
  codeTaken(tx: TenantTx, code: string, exceptId: string | null): Promise<boolean>;
  insert(tx: TenantTx, row: typeof codeList.$inferInsert): Promise<void>;
  update(
    tx: TenantTx,
    id: string,
    values: Pick<CodeListRow, 'code' | 'name' | 'columns' | 'updatedAt'>,
  ): Promise<void>;
  /** Marks the list changed (an import). */
  touch(tx: TenantTx, id: string, updatedAt: Date): Promise<void>;
  /** Entries by key; `search` matches part of the key or of any value, case-insensitively. */
  entries(tx: TenantTx, listId: string, search?: string): Promise<CodeListEntryRow[]>;
  /**
   * The entries of several lists in one query (REQ-API-007), by list then key; lists that are not
   * UUIDs or not visible have none.
   */
  entriesOfLists(
    tx: TenantTx,
    listIds: readonly string[],
    search?: string,
  ): Promise<(CodeListEntryRow & { listId: string })[]>;
  /** Deletes every entry of the list and inserts `entries`. */
  replaceEntries(
    tx: TenantTx,
    tenantId: string,
    listId: string,
    entries: readonly CodeListEntryRow[],
  ): Promise<void>;
  /** Inserts `entries`, replacing the values of keys that exist (MERGE). */
  mergeEntries(
    tx: TenantTx,
    tenantId: string,
    listId: string,
    entries: readonly CodeListEntryRow[],
  ): Promise<void>;
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += INSERT_CHUNK) out.push(items.slice(i, i + INSERT_CHUNK));
  return out;
}

export function createCodeListsRepository(): CodeListsRepository {
  const rows = (tenantId: string, listId: string, entries: readonly CodeListEntryRow[]) =>
    entries.map((e) => ({ tenantId, listId, key: e.key, values: e.values }));
  const entriesOfLists: CodeListsRepository['entriesOfLists'] = async (tx, listIds, search) => {
    const ids = listIds.filter((id) => idSchema.safeParse(id).success);
    if (ids.length === 0) return [];
    const term = search?.trim();
    const found = await tx
      .select({
        listId: codeListEntry.listId,
        key: codeListEntry.key,
        values: codeListEntry.values,
      })
      .from(codeListEntry)
      .where(
        and(
          inArray(codeListEntry.listId, ids),
          term
            ? or(
                ilike(codeListEntry.key, likePattern(term)),
                ilike(sql`${codeListEntry.values}::text`, likePattern(term)),
              )
            : undefined,
        ),
      )
      .orderBy(asc(codeListEntry.listId), asc(codeListEntry.key));
    return found.map((r) => ({
      listId: r.listId,
      key: r.key,
      values: r.values as Record<string, unknown>,
    }));
  };
  return {
    list: (tx) => tx.select().from(codeList).orderBy(asc(codeList.code), asc(codeList.id)),
    async getMany(tx, ids) {
      const valid = ids.filter((id) => idSchema.safeParse(id).success);
      if (valid.length === 0) return [];
      return tx.select().from(codeList).where(inArray(codeList.id, valid));
    },
    async codeTaken(tx, code, exceptId) {
      const found = await tx
        .select({ id: codeList.id })
        .from(codeList)
        .where(
          and(
            eq(codeList.code, code),
            exceptId === null ? undefined : ne(codeList.id, exceptId),
            isNull(codeList.archivedAt), // CR-087: an archived item's code is free
          ),
        )
        .limit(1);
      return found.length > 0;
    },
    async insert(tx, row) {
      await tx.insert(codeList).values(row);
    },
    async update(tx, id, values) {
      await tx.update(codeList).set(values).where(eq(codeList.id, id));
    },
    async touch(tx, id, updatedAt) {
      await tx.update(codeList).set({ updatedAt }).where(eq(codeList.id, id));
    },
    async entries(tx, listId, search) {
      return (await entriesOfLists(tx, [listId], search)).map(({ key, values }) => ({
        key,
        values,
      }));
    },
    entriesOfLists,
    async replaceEntries(tx, tenantId, listId, entries) {
      await tx.delete(codeListEntry).where(eq(codeListEntry.listId, listId));
      for (const part of chunks(rows(tenantId, listId, entries))) {
        await insertValidated(tx, codeListEntry, part);
      }
    },
    async mergeEntries(tx, tenantId, listId, entries) {
      for (const part of chunks(rows(tenantId, listId, entries))) {
        await insertValidated(tx, codeListEntry, part).onConflictDoUpdate({
          target: [codeListEntry.listId, codeListEntry.key],
          set: { values: sql`excluded.values` },
        });
      }
    },
  };
}
