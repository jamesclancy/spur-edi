// The stored-script check of the `migrate` function (WP-721, backlog #317 review, REQ-SCR-001):
// every mapping version of a tenant is compiled again from its source, with the compiler and
// options of the publish path, and each version whose stored script, source map, source hash or
// SDK version differs from that compile is reported and flagged in the audit. No version is
// changed: versions are immutable. Sources and scripts are compared in memory only, never logged,
// returned or audited (REQ-CON-008).
import {
  listMappingVersionsPage,
  MAPPING_RECOMPILE_PAGE_SIZE,
  type MappingRecompileFlag,
  type MappingRecompileReason,
  recordMappingRecompileCheck,
  type StoredMappingVersion,
  type TransactionRunner,
} from '@spur/db';
import type { ClockLike } from '@spur/domain';
import { type CompileResult, compileMapping } from '@spur/script-runtime';

/**
 * The entry path every stored mapping was compiled under: `MAPPING_ENTRY_PATH` of apps/api
 * (`compileMappingSource`), which publish, drafts and bundle import share. The path is part of
 * the source map, so another one would report every version as differing.
 */
export const MAPPING_ENTRY_PATH = 'mapping.ts';

/** Compiles one stored source; `compileStoredMapping` unless a test swaps it. */
export type MappingCompiler = (source: string) => Promise<CompileResult>;

/** The compile of the publish path: no `@lib/*` modules, the compiler's allowlist and limits. */
export const compileStoredMapping: MappingCompiler = (source) =>
  compileMapping({ entry: { path: MAPPING_ENTRY_PATH, source } });

/** One differing version, as the command returns it (WP-721 deliverable 1). */
export interface RecompileMappingsEntry {
  tenantId: string;
  mappingId: string;
  versionId: string;
  reason: MappingRecompileReason;
}

export interface RecompileMappingsReport {
  /** How many versions, drafts included, were compared. */
  checked: number;
  differing: RecompileMappingsEntry[];
}

/**
 * Why `stored` does not match `fresh`, the compile of its source, or null when it does. A version
 * with no script whose source still does not compile (a draft saved with compile errors,
 * SPEC-Q-250) matches.
 */
export function recompileReason(
  stored: StoredMappingVersion,
  fresh: CompileResult,
): MappingRecompileReason | null {
  if (!fresh.ok) return stored.compiledJs === null ? null : 'compile-failed';
  if (stored.compiledJs === null) return 'script-missing';
  if (stored.compiledJs !== fresh.compiledJs) return 'script-differs';
  if (stored.sourceMap !== fresh.sourceMap) return 'source-map-differs';
  if (stored.sourceHash !== fresh.sourceHash) return 'source-hash-differs';
  if (stored.sdkVersion !== fresh.sdkVersion) return 'sdk-version-differs';
  return null;
}

export interface RecompileMappingsOptions {
  clock: ClockLike;
  compile?: MappingCompiler;
  pageSize?: number;
}

/**
 * Checks every mapping version of the tenant: reads them a page at a time, compiles each one
 * outside any transaction, one at a time, then writes the audit entries of the check in one
 * transaction (`recordMappingRecompileCheck`, which refuses an unknown tenant with NOT_FOUND).
 */
export async function recompileTenantMappings(
  db: TransactionRunner,
  tenantId: string,
  options: RecompileMappingsOptions,
): Promise<RecompileMappingsReport> {
  const compile = options.compile ?? compileStoredMapping;
  const pageSize = options.pageSize ?? MAPPING_RECOMPILE_PAGE_SIZE;
  const flags: MappingRecompileFlag[] = [];
  let checked = 0;
  let after: string | null = null;
  for (;;) {
    const page: StoredMappingVersion[] = await listMappingVersionsPage(
      db,
      tenantId,
      after,
      pageSize,
    );
    for (const v of page) {
      checked += 1;
      const reason = recompileReason(v, await compile(v.source));
      if (reason !== null) {
        flags.push({ mappingId: v.mappingId, versionId: v.id, version: v.version, reason });
      }
    }
    if (page.length < pageSize) break;
    after = page[page.length - 1]?.id ?? null;
  }
  await recordMappingRecompileCheck(db, tenantId, { checked, flags }, { clock: options.clock });
  return {
    checked,
    differing: flags.map((f) => ({
      tenantId,
      mappingId: f.mappingId,
      versionId: f.versionId,
      reason: f.reason,
    })),
  };
}
