import { type BundlesRepository, type ConfigBundleRow, type Database, withTenant } from '@spur/db';
import { newId } from '@spur/domain';
import {
  apiError,
  BUNDLE_CONTENT_TYPE,
  type BundlesSource,
  buildBundleArchive,
  bundleExportedAudit,
  bundleKey,
  type ConfigBundleRec,
  forbidden,
} from '@spur/graphql';
import type { BlobStore, Clock } from '@spur/ports';

export interface BundlesDeps {
  db: Database;
  bundles: BundlesRepository;
  blobs: Pick<BlobStore, 'put' | 'presignGet'>;
  clock: Clock;
  /** `SPUR_ENV` of this deployment, recorded as the bundle's `source_env`. */
  sourceEnv: string;
}

/** Config import is not implemented on the real stores yet (WP-522 part 2). */
export const IMPORT_NOT_IMPLEMENTED = 'Config import is not implemented yet; nothing was changed';
const importNotImplemented = () => apiError('BAD_USER_INPUT', IMPORT_NOT_IMPLEMENTED);

const toBundle = (row: ConfigBundleRow): ConfigBundleRec => ({
  id: row.id,
  version: row.version,
  manifest: row.manifest,
  sourceEnv: row.sourceEnv,
  createdById: row.createdBy,
  createdAt: row.createdAt.toISOString(),
});

/**
 * Config bundles over Postgres and the BlobStore for one request's tenant (WP-522). Every call
 * runs in a `withTenant` transaction, so row-level security keeps it to that tenant
 * (REQ-SEC-001).
 */
export function databaseBundlesSource(deps: BundlesDeps, tenantId: string | null): BundlesSource {
  const { db, bundles, blobs, clock } = deps;
  const tenant = () => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
  return {
    list: () => withTenant(db, tenant(), async (tx) => (await bundles.list(tx)).map(toBundle)),
    exportConfig: (scope, createdById, record) =>
      withTenant(db, tenant(), async (tx) => {
        const read = await bundles.readConfig(tx, tenant(), scope);
        if (!read.ok) return { missing: read.missing };
        const id = newId(clock);
        const createdAt = clock.now();
        const { bytes, manifest } = buildBundleArchive(read.entities, {
          bundleId: id,
          sourceTenant: read.tenantSlug,
          sourceEnv: deps.sourceEnv,
          exportedAt: createdAt.toISOString(),
          scope: scope.all ? 'all' : 'selected',
        });
        const version = await bundles.nextVersion(tx, tenant());
        const blobKey = bundleKey(tenant(), id);
        // REQ-BLOB-001: one new object per bundle; the row commits only after it is stored.
        await blobs.put(blobKey, bytes, {
          tenantId: tenant(),
          artifactId: id,
          contentType: BUNDLE_CONTENT_TYPE,
        });
        const row = await bundles.insert(tx, tenant(), {
          id,
          version,
          manifest,
          blobKey,
          sourceEnv: deps.sourceEnv,
          createdBy: createdById,
          createdAt,
        });
        const bundle = toBundle(row);
        await record(bundleExportedAudit(bundle), tx);
        return { bundle };
      }),
    async downloadUrl(bundle, ttlSeconds) {
      const row = await withTenant(db, tenant(), (tx) => bundles.get(tx, bundle.id));
      if (row === null) throw apiError('NOT_FOUND', `ConfigBundle ${bundle.id} not found`);
      return blobs.presignGet(row.blobKey, ttlSeconds);
    },
    // WP-522 part 2 delivers import; until then the real API refuses it and writes nothing.
    previewImport: async () => {
      throw importNotImplemented();
    },
    applyImport: async () => {
      throw importNotImplemented();
    },
  };
}
