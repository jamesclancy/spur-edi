import { sql } from 'drizzle-orm';
import type { TenantTx } from './tenant.ts';

/** Namespace of the per-tenant advisory lock that serializes configuration changes. */
export const CONFIG_LOCK_NAMESPACE = 'spur:config-bundle:import:';

/**
 * Serializes configuration changes of a tenant until the transaction ends: bundle imports and
 * the partner and channel mutations take it, so checks over several rows (a code or identifier
 * is free, a partner is unreferenced) still hold when the change commits.
 */
export async function lockConfig(tx: TenantTx, tenantId: string): Promise<void> {
  const key = CONFIG_LOCK_NAMESPACE + tenantId.toLowerCase();
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}
