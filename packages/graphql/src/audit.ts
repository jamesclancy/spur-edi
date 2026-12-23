import { auditImage, type ClockLike, newId } from '@spur/domain';
import type { Principal } from './builder.ts';
import { forbidden } from './errors.ts';
import type { AuditEventRec, World } from './records.ts';

/** What a mutation records (REQ-API-008); actor, tenant and time come from the context. */
export interface AuditEntry {
  action: string;
  entityType: string;
  entityId: string;
  /** Null or absent for a create. */
  before?: Record<string, unknown> | null;
  /** Null or absent for a delete. */
  after?: Record<string, unknown> | null;
}

/** One redacted `audit_event` row, ready to store. */
export interface AuditRow {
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

/**
 * Stores audit rows. The API's writer inserts into Postgres: inside `tx` when one is given (the
 * mutation's `withTenant` transaction, a `TenantTx` from @spur/db), otherwise in a tenant
 * transaction of its own. The mock writer keeps rows in memory.
 */
export interface AuditWriter {
  // `tx` is opaque here: packages/graphql does not depend on @spur/db.
  write(row: AuditRow, tx?: unknown): Promise<void>;
}

/** `ctx.audit`: every mutation records its change through it (REQ-API-008, REQ-SEC-008). */
export interface AuditLog {
  record(entry: AuditEntry, options?: { tx?: unknown }): Promise<void>;
}

/** Actions whose every value is a secret: only the fact of the change is kept (REQ-SEC-003). */
export const SECRET_ACTIONS: ReadonlySet<string> = new Set(['setChannelSecret']);

export const REDACTED = '[REDACTED]';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every leaf value replaced by REDACTED; keys and structure stay. */
function redactAll(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAll);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactAll(v)]));
  }
  return REDACTED;
}

/**
 * The image as stored: secret-named keys removed (domain `auditImage`, REQ-SEC-003), and for a
 * secret action every remaining value redacted.
 */
export function redactAuditImage(
  action: string,
  image: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  const stripped = auditImage(image);
  if (stripped === null) return null;
  return SECRET_ACTIONS.has(action) ? (redactAll(stripped) as Record<string, unknown>) : stripped;
}

/** `ctx.audit` for one request: actor from the principal, time from the clock. */
export function createAuditLog(deps: {
  principal: Principal;
  clock: ClockLike;
  writer: AuditWriter;
}): AuditLog {
  return {
    async record(entry, options = {}) {
      const { tenantId, userId } = deps.principal;
      if (tenantId === null) throw forbidden('Choose a tenant first');
      const row: AuditRow = {
        id: newId(deps.clock),
        tenantId,
        actorId: userId,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        before: redactAuditImage(entry.action, entry.before),
        after: redactAuditImage(entry.action, entry.after),
        at: deps.clock.now(),
      };
      await deps.writer.write(row, options.tx);
    },
  };
}

/** Keeps audit rows in the mock world's tenant data, so `pnpm api:mock` and `auditEvents` work. */
export function memoryAuditWriter(world: World): AuditWriter {
  return {
    async write(row) {
      const data = world.data[row.tenantId];
      if (data === undefined) return;
      const rec: AuditEventRec = {
        id: row.id,
        actorId: row.actorId,
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        before: row.before,
        after: row.after,
        at: row.at.toISOString(),
      };
      data.auditEvents.push(rec);
    },
  };
}

/** A source's `RecordAudit` over the request's `ctx.audit`. */
export const recordAudit =
  (ctx: { audit: AuditLog }) =>
  (entry: AuditEntry, tx?: unknown): Promise<void> =>
    ctx.audit.record(entry, { tx });
