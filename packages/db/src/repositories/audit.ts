import { auditEventImageSchema, idSchema, SpurError } from '@spur/domain';
import { z } from 'zod';
import { auditEvent } from '../../schema/index.ts';
import { type TenantTx, type TransactionRunner, withTenant } from '../tenant.ts';

// Audit write repository (WP-513, REQ-API-008, REQ-SEC-008). audit_event is append-only for
// spur_app; the read side is WP-505. Images arrive redacted from the API's ctx.audit; the schema
// check below rejects any secret-named key that slipped through (REQ-SEC-003).

const auditEventRowSchema = z.object({
  id: idSchema,
  tenantId: idSchema,
  actorId: idSchema,
  action: z.string().min(1).max(100),
  entityType: z.string().min(1).max(100),
  entityId: idSchema,
  before: auditEventImageSchema,
  after: auditEventImageSchema,
  at: z.date(),
});
export type AuditEventRow = z.infer<typeof auditEventRowSchema>;

/** A row as callers build it; images are checked to be JSON without secret-named keys. */
export interface AuditEventInput {
  id: string;
  tenantId: string;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  at: Date;
}

export interface AuditRepository {
  /**
   * Inserts one row. With `tx` (a `withTenant` transaction of the row's tenant) the row commits
   * or rolls back with the mutation; without it the row gets a tenant transaction of its own.
   */
  insert(row: AuditEventInput, tx?: TenantTx): Promise<void>;
}

function parseRow(row: AuditEventInput): AuditEventRow {
  const parsed = auditEventRowSchema.safeParse(row);
  if (!parsed.success) {
    // Paths only: an image value could be a secret.
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('INTERNAL', 'Invalid audit event', { details: { problems } });
  }
  return parsed.data;
}

export function createAuditRepository(db: TransactionRunner): AuditRepository {
  const write = async (tx: TenantTx, row: AuditEventRow) => {
    await tx.insert(auditEvent).values(row);
  };
  return {
    async insert(row, tx) {
      const valid = parseRow(row);
      if (tx) await write(tx, valid);
      else await withTenant(db, valid.tenantId, (t) => write(t, valid));
    },
  };
}
