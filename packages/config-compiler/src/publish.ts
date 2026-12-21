import { type TransactionRunner, withTenant } from '@spur/db';
import { configSnapshot } from '@spur/db/schema';
import type { Clock, ConfigSnapshots } from '@spur/ports';
import { compileTenantConfig } from './compile.ts';
import { snapshotKey } from './snapshots.ts';

export interface PublishDeps {
  db: TransactionRunner;
  snapshots: ConfigSnapshots;
  clock: Clock;
}

export interface PublishedSnapshot {
  version: number;
  blobKey: string;
  /** SHA-256 of the canonical configuration content (`CompiledConfig.checksum`). */
  checksum: string;
}

/**
 * Compiles the tenant's configuration, publishes it as the next snapshot version and records
 * it in `config_snapshot` (REQ-ARC-006, REQ-CL-003). API mutations call this after every
 * configuration change (WP-502).
 */
export async function publishTenantConfig(
  deps: PublishDeps,
  tenantId: string,
): Promise<PublishedSnapshot> {
  const config = await compileTenantConfig(deps.db, tenantId, deps.clock);
  const version = await deps.snapshots.publish(config.tenantId, config);
  const blobKey = snapshotKey(config.tenantId, version);
  await withTenant(deps.db, config.tenantId, (tx) =>
    tx.insert(configSnapshot).values({
      tenantId: config.tenantId,
      version,
      blobKey,
      checksum: config.checksum,
      createdAt: deps.clock.now(),
    }),
  );
  return { version, blobKey, checksum: config.checksum };
}
