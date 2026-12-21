import { idSchema, SpurError } from '@spur/domain';
import { sql } from 'drizzle-orm';
import type { Database } from './client.ts';

/** The transaction handle `withTenant` passes to its callback. */
export type TenantTx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** The part of a Drizzle client `withTenant` needs. */
export type TransactionRunner = Pick<Database, 'transaction'>;

/** Throws CONFIG_INVALID unless the value is a UUID; returns it in canonical lower case. */
export function parseTenantId(tenantId: unknown): string {
  const result = idSchema.safeParse(tenantId);
  if (!result.success) {
    throw new SpurError('CONFIG_INVALID', 'Tenant id must be a UUID');
  }
  return result.data.toLowerCase();
}

/**
 * Runs `fn` in a transaction bound to one tenant (REQ-DB-001): the transaction starts with
 * `select set_config('app.tenant_id', $1, true)`, so row-level security shows and accepts only
 * rows of that tenant, and the setting ends with the transaction. The id is validated first.
 */
export async function withTenant<T>(
  db: TransactionRunner,
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const id = parseTenantId(tenantId);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${id}, true)`);
    return fn(tx);
  });
}
