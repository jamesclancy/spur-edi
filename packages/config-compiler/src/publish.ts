import { type TransactionRunner, withTenant } from '@spur/db';
import { configSnapshot } from '@spur/db/schema';
import type { Clock, ConfigSnapshots } from '@spur/ports';
import { sql } from 'drizzle-orm';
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

/** Namespace of the per-tenant advisory lock that serializes `publishTenantConfig`. */
export const PUBLISH_LOCK_NAMESPACE = 'spur:config-snapshot:';

/**
 * Compiles the tenant's configuration, publishes it as the next snapshot version and records
 * it in `config_snapshot` (REQ-ARC-006, REQ-CL-003). API mutations call this after every
 * configuration change (WP-502).
 *
 * Compile, publish and insert run in one tenant transaction that first takes a per-tenant
 * `pg_advisory_xact_lock`. Publishes of one tenant therefore compile in the order they publish:
 * a call that starts after a configuration change commits compiles after every earlier
 * publish has finished, so the highest version always holds the latest configuration. The
 * lock ends with the transaction, also on error.
 */
// SPEC-Q-028: the compile reads at read committed, so a change that commits while another
// publish compiles can be seen by some of its queries and not others. The publish that the
// change itself triggers waits for the lock and compiles afterwards, so the final version is
// consistent.
export async function publishTenantConfig(
  deps: PublishDeps,
  tenantId: string,
): Promise<PublishedSnapshot> {
  return withTenant(deps.db, tenantId, async (tx) => {
    const id = tenantId.toLowerCase();
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${PUBLISH_LOCK_NAMESPACE + id}, 0))`,
    );
    const config = await compileTenantConfig(tx, id, deps.clock);
    const version = await deps.snapshots.publish(config.tenantId, config);
    const blobKey = snapshotKey(config.tenantId, version);
    await tx.insert(configSnapshot).values({
      tenantId: config.tenantId,
      version,
      blobKey,
      checksum: config.checksum,
      createdAt: deps.clock.now(),
    });
    return { version, blobKey, checksum: config.checksum };
  });
}
