import { auditEventImageSchema, idSchema, SpurError } from '@spur/domain';
import { and, desc, eq, gte, lt, lte, or, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { auditEvent } from '../../schema/index.ts';
import { type TenantTx, type TransactionRunner, withTenant } from '../tenant.ts';

// Audit write repository (WP-513, REQ-API-008, REQ-SEC-008). audit_event is append-only for
// spur_app; the read side (WP-505) lists one tenant's events, filtered and keyset-paged. Images arrive redacted from the API's ctx.audit; the schema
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

/** `AuditFilter` of section 13; every field is optional and they combine with AND. */
export interface AuditListFilter {
  entityType?: string | null;
  entityId?: string | null;
  actorId?: string | null;
  action?: string | null;
  /** Inclusive bounds on `at`. */
  from?: Date | null;
  to?: Date | null;
}

/** Keyset position: the last event of the previous page. */
export interface AuditCursor {
  at: Date;
  id: string;
}

export interface AuditPage {
  items: AuditEventRow[];
  hasNextPage: boolean;
}

export interface AuditRepository {
  /**
   * One tenant's events, newest first: ordered by `at` then `id`, both descending, so the
   * order is stable when events share a time. `first` events after `after`.
   * SPEC-Q-213: the spec names the keys but not the direction; newest first is the reading.
   */
  list(
    tenantId: string,
    filter: AuditListFilter,
    first: number,
    after: AuditCursor | null,
  ): Promise<AuditPage>;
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
    list: (tenantId, filter, first, after) =>
      withTenant(db, tenantId, async (tx) => {
        const conditions: (SQL | undefined)[] = [
          filter.entityType == null ? undefined : eq(auditEvent.entityType, filter.entityType),
          filter.entityId == null ? undefined : eq(auditEvent.entityId, filter.entityId),
          filter.actorId == null ? undefined : eq(auditEvent.actorId, filter.actorId),
          filter.action == null ? undefined : eq(auditEvent.action, filter.action),
          filter.from == null ? undefined : gte(auditEvent.at, filter.from),
          filter.to == null ? undefined : lte(auditEvent.at, filter.to),
          after === null
            ? undefined
            : or(
                lt(auditEvent.at, after.at),
                and(eq(auditEvent.at, after.at), lt(auditEvent.id, after.id)),
              ),
        ];
        const rows = await tx
          .select()
          .from(auditEvent)
          .where(and(...conditions))
          .orderBy(desc(auditEvent.at), desc(auditEvent.id))
          .limit(first + 1);
        return {
          items: rows.slice(0, first).map((r) => auditEventRowSchema.parse(r)),
          hasNextPage: rows.length > first,
        };
      }),
    async insert(row, tx) {
      const valid = parseRow(row);
      if (tx) await write(tx, valid);
      else await withTenant(db, valid.tenantId, (t) => write(t, valid));
    },
  };
}
