import type { AuditRepository, TenantTx } from '@spur/db';
import type { AuditWriter } from '@spur/graphql';

/**
 * `ctx.audit` over the audit write repository (REQ-API-008): inside the mutation's tenant
 * transaction when the resolver passes it, otherwise in a tenant transaction of its own.
 */
export function dbAuditWriter(repo: AuditRepository): AuditWriter {
  return {
    // The graphql package keeps `tx` opaque; here it is the `withTenant` transaction.
    write: (row, tx) => repo.insert(row, tx as TenantTx | undefined),
  };
}
