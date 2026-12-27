import { type ClockLike, newId, SpurError } from '@spur/domain';
import { and, asc, eq, gt } from 'drizzle-orm';
import { auditEvent, mappingVersion, tenant } from '../schema/index.ts';
import { type TransactionRunner, withTenant } from './tenant.ts';
import { SYSTEM_ACTOR_ID } from './tenant-bootstrap.ts';

// The stored-script check of the `migrate` function's `recompile-mappings` command (WP-721,
// backlog #317 review). It reads a tenant's mapping versions page by page and writes the audit
// entries of a check; it never changes a version, which is immutable. Run it as the owner role,
// which row-level security still binds, so each statement runs inside `withTenant`.

/** One stored mapping version as the check compares it; its source never leaves the check. */
export interface StoredMappingVersion {
  id: string;
  mappingId: string;
  version: number;
  status: string;
  source: string;
  compiledJs: string | null;
  sourceMap: string | null;
  sdkVersion: string;
  sourceHash: string;
}

/** Why a stored version does not match a fresh compile of its source, first match wins. */
export const MAPPING_RECOMPILE_REASONS = [
  /** The stored script is set but the source no longer compiles. */
  'compile-failed',
  /** The source compiles but no script is stored. */
  'script-missing',
  'script-differs',
  'source-map-differs',
  'source-hash-differs',
  'sdk-version-differs',
] as const;
export type MappingRecompileReason = (typeof MAPPING_RECOMPILE_REASONS)[number];

/** One version whose stored script does not match its source. */
export interface MappingRecompileFlag {
  mappingId: string;
  versionId: string;
  version: number;
  reason: MappingRecompileReason;
}

/** Versions one page reads; their sources and scripts are held in memory together. */
export const MAPPING_RECOMPILE_PAGE_SIZE = 50;

/**
 * Up to `limit` of the tenant's mapping versions, drafts included, in id order after `afterId`
 * (keyset paging, so a large tenant is never read at once). Reads only.
 */
export async function listMappingVersionsPage(
  db: TransactionRunner,
  tenantId: string,
  afterId: string | null,
  limit = MAPPING_RECOMPILE_PAGE_SIZE,
): Promise<StoredMappingVersion[]> {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select({
        id: mappingVersion.id,
        mappingId: mappingVersion.mappingId,
        version: mappingVersion.version,
        status: mappingVersion.status,
        source: mappingVersion.source,
        compiledJs: mappingVersion.compiledJs,
        sourceMap: mappingVersion.sourceMap,
        sdkVersion: mappingVersion.sdkVersion,
        sourceHash: mappingVersion.sourceHash,
      })
      .from(mappingVersion)
      .where(
        and(
          eq(mappingVersion.tenantId, tenantId),
          afterId === null ? undefined : gt(mappingVersion.id, afterId),
        ),
      )
      .orderBy(asc(mappingVersion.id))
      .limit(limit),
  );
}

/** Audit rows per insert statement: 9 parameters each. */
const AUDIT_INSERT_CHUNK = 1_000;

export interface MappingRecompileCheck {
  /** How many versions were compared. */
  checked: number;
  flags: readonly MappingRecompileFlag[];
}

/**
 * Writes the audit entries of one check, by the system actor (REQ-SEC-008), in one transaction:
 * `recompileMappings` on the tenant with the counts, and `flagMappingVersion` on each differing
 * version with its mapping, number and reason (the flag; the schema has no column for it). No
 * entry holds a source, script or source map. Throws NOT_FOUND for a tenant that does not exist.
 */
export async function recordMappingRecompileCheck(
  db: TransactionRunner,
  tenantId: string,
  check: MappingRecompileCheck,
  options: { clock: ClockLike },
): Promise<void> {
  const { clock } = options;
  await withTenant(db, tenantId, async (tx) => {
    const [row] = await tx.select({ id: tenant.id }).from(tenant).where(eq(tenant.id, tenantId));
    if (row === undefined) {
      throw new SpurError('NOT_FOUND', 'No such tenant', { details: { tenantId } });
    }
    const entry = (
      action: string,
      entityType: string,
      entityId: string,
      after: Record<string, unknown>,
    ) => ({
      id: newId(clock),
      tenantId,
      actorId: SYSTEM_ACTOR_ID,
      action,
      entityType,
      entityId,
      before: null,
      after,
      at: clock.now(),
    });
    const flags = check.flags.map((f) =>
      entry('flagMappingVersion', 'mapping_version', f.versionId, {
        mappingId: f.mappingId,
        version: f.version,
        reason: f.reason,
      }),
    );
    const rows = [
      entry('recompileMappings', 'tenant', tenantId, {
        checked: check.checked,
        differing: check.flags.length,
      }),
      ...flags,
    ];
    // Chunked, so one statement stays well under PostgreSQL's 65,535 bind parameters.
    for (let i = 0; i < rows.length; i += AUDIT_INSERT_CHUNK) {
      await tx.insert(auditEvent).values(rows.slice(i, i + AUDIT_INSERT_CHUNK));
    }
  });
}
