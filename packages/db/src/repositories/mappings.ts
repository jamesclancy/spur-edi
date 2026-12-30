import { idSchema } from '@spur/domain';
import { and, asc, eq, ilike, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import { mapping, mappingTestCase, mappingVersion } from '../../schema/index.ts';
import { insertValidated, updateValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';
import { likePattern } from './grammars.ts';

// Mappings repository (WP-503, REQ-SCR-001, REQ-SCR-010, REQ-SCR-011): mappings, their versions
// and their test cases. Every call runs in a `withTenant` transaction, so row-level security
// keeps it to the caller's tenant (REQ-SEC-001). Only draft versions are ever updated.

/** `archivedAt` (CR-087) is null or absent when the mapping is not archived. */
export type MappingRow = Omit<typeof mapping.$inferSelect, 'archivedAt'> & {
  archivedAt?: Date | null;
};
export type MappingVersionRow = typeof mappingVersion.$inferSelect;
/**
 * A version without its compiled script and source map, for listings; `compiled` is false for a
 * draft saved with compile errors (Q-250).
 */
export type MappingVersionSummary = Omit<MappingVersionRow, 'compiledJs' | 'sourceMap'> & {
  compiled: boolean;
};
export type MappingTestCaseRow = typeof mappingTestCase.$inferSelect;

/** The fields a draft save writes. */
export type MappingDraftWrite = Pick<
  MappingVersionRow,
  'source' | 'compiledJs' | 'sourceMap' | 'sdkVersion' | 'sourceHash' | 'createdBy' | 'createdAt'
>;

export interface MappingsRepository {
  /** Mappings by code; `search` matches part of the code or name, case-insensitively. */
  list(tx: TenantTx, search?: string): Promise<MappingRow[]>;
  /** Rows by id; ids that are not UUIDs match nothing. */
  getMany(tx: TenantTx, ids: readonly string[]): Promise<MappingRow[]>;
  /**
   * The mapping row locked for the rest of the transaction (`FOR UPDATE`), or null. Every write
   * to a mapping's drafts, versions or cases takes it first, so they run one at a time.
   */
  lock(tx: TenantTx, id: string): Promise<MappingRow | null>;
  /** True when another mapping of the tenant has this code. */
  codeTaken(tx: TenantTx, code: string, exceptId: string | null): Promise<boolean>;
  insert(tx: TenantTx, row: Omit<MappingRow, 'archivedAt'>): Promise<void>;
  update(
    tx: TenantTx,
    id: string,
    values: Omit<MappingRow, 'id' | 'tenantId' | 'currentVersionId' | 'archivedAt'>,
  ): Promise<void>;
  setCurrentVersion(tx: TenantTx, mappingId: string, versionId: string): Promise<void>;
  /** The versions of these mappings, oldest first, without script and source map. */
  versionsOf(tx: TenantTx, mappingIds: readonly string[]): Promise<MappingVersionSummary[]>;
  /** Versions by id, without script and source map. */
  versionsById(tx: TenantTx, ids: readonly string[]): Promise<MappingVersionSummary[]>;
  /** One whole version, or null. */
  version(tx: TenantTx, id: string): Promise<MappingVersionRow | null>;
  insertVersion(tx: TenantTx, row: MappingVersionRow): Promise<void>;
  /** Rewrites a draft; false when the row is not a draft. */
  updateDraft(tx: TenantTx, id: string, write: MappingDraftWrite): Promise<boolean>;
  /**
   * Draft to published with its notes; false when the row is not a draft or its source is no
   * longer the one with `sourceHash` (the one that was tested).
   */
  publishVersion(
    tx: TenantTx,
    id: string,
    notes: string | null,
    sourceHash: string,
  ): Promise<boolean>;
  /** The test cases of these mappings, by name. */
  testCasesOf(tx: TenantTx, mappingIds: readonly string[]): Promise<MappingTestCaseRow[]>;
  insertTestCase(tx: TenantTx, row: MappingTestCaseRow): Promise<void>;
  updateTestCase(
    tx: TenantTx,
    id: string,
    values: Pick<MappingTestCaseRow, 'name' | 'inputBlobKey' | 'expectedBlobKey' | 'ctxFixture'>,
  ): Promise<void>;
}

const validIds = (ids: readonly string[]) => ids.filter((id) => idSchema.safeParse(id).success);

const summary = {
  id: mappingVersion.id,
  tenantId: mappingVersion.tenantId,
  mappingId: mappingVersion.mappingId,
  version: mappingVersion.version,
  source: mappingVersion.source,
  sdkVersion: mappingVersion.sdkVersion,
  sourceHash: mappingVersion.sourceHash,
  status: mappingVersion.status,
  notes: mappingVersion.notes,
  createdBy: mappingVersion.createdBy,
  createdAt: mappingVersion.createdAt,
  compiled: sql<boolean>`${mappingVersion.compiledJs} is not null`,
};

export function createMappingsRepository(): MappingsRepository {
  const isDraft = (id: string) =>
    and(eq(mappingVersion.id, id), eq(mappingVersion.status, 'draft')) as SQL;
  return {
    async list(tx, search) {
      const term = search?.trim();
      return tx
        .select()
        .from(mapping)
        .where(
          term
            ? or(ilike(mapping.code, likePattern(term)), ilike(mapping.name, likePattern(term)))
            : undefined,
        )
        .orderBy(asc(mapping.code), asc(mapping.id));
    },
    async getMany(tx, ids) {
      const valid = validIds(ids);
      if (valid.length === 0) return [];
      return tx.select().from(mapping).where(inArray(mapping.id, valid));
    },
    async lock(tx, id) {
      if (!idSchema.safeParse(id).success) return null;
      const [row] = await tx.select().from(mapping).where(eq(mapping.id, id)).for('update');
      return row ?? null;
    },
    async codeTaken(tx, code, exceptId) {
      const found = await tx
        .select({ id: mapping.id })
        .from(mapping)
        .where(
          and(
            eq(mapping.code, code),
            exceptId === null ? undefined : ne(mapping.id, exceptId),
            isNull(mapping.archivedAt), // CR-087: an archived item's code is free
          ),
        )
        .limit(1);
      return found.length > 0;
    },
    async insert(tx, row) {
      await tx.insert(mapping).values(row);
    },
    async update(tx, id, values) {
      await tx.update(mapping).set(values).where(eq(mapping.id, id));
    },
    async setCurrentVersion(tx, mappingId, versionId) {
      await tx
        .update(mapping)
        .set({ currentVersionId: versionId })
        .where(eq(mapping.id, mappingId));
    },
    async versionsOf(tx, mappingIds) {
      const valid = validIds(mappingIds);
      if (valid.length === 0) return [];
      return tx
        .select(summary)
        .from(mappingVersion)
        .where(inArray(mappingVersion.mappingId, valid))
        .orderBy(asc(mappingVersion.version));
    },
    async versionsById(tx, ids) {
      const valid = validIds(ids);
      if (valid.length === 0) return [];
      return tx.select(summary).from(mappingVersion).where(inArray(mappingVersion.id, valid));
    },
    async version(tx, id) {
      if (!idSchema.safeParse(id).success) return null;
      const [row] = await tx.select().from(mappingVersion).where(eq(mappingVersion.id, id));
      return row ?? null;
    },
    async insertVersion(tx, row) {
      await tx.insert(mappingVersion).values(row);
    },
    async updateDraft(tx, id, write) {
      const rows = await tx
        .update(mappingVersion)
        .set(write)
        .where(isDraft(id))
        .returning({ id: mappingVersion.id });
      return rows.length === 1;
    },
    async publishVersion(tx, id, notes, sourceHash) {
      const rows = await tx
        .update(mappingVersion)
        .set({ status: 'published', notes })
        .where(and(isDraft(id), eq(mappingVersion.sourceHash, sourceHash)))
        .returning({ id: mappingVersion.id });
      return rows.length === 1;
    },
    async testCasesOf(tx, mappingIds) {
      const valid = validIds(mappingIds);
      if (valid.length === 0) return [];
      return tx
        .select()
        .from(mappingTestCase)
        .where(inArray(mappingTestCase.mappingId, valid))
        .orderBy(asc(mappingTestCase.name), asc(mappingTestCase.id));
    },
    async insertTestCase(tx, row) {
      await insertValidated(tx, mappingTestCase, row);
    },
    async updateTestCase(tx, id, values) {
      await updateValidated(tx, mappingTestCase, values, eq(mappingTestCase.id, id));
    },
  };
}
