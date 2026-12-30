import { type Database, type TenantTx, validateJsonb, withTenant } from '@spur/db';
import { tenant as tenantTable } from '@spur/db/schema';
import { SpurError, type TenantSettings, tenantSettingsSchema } from '@spur/domain';
import {
  type RecordAudit,
  type TenantRec,
  tenantMcpPayloadAudit,
  tenantMfaAudit,
} from '@spur/graphql';
import type { TenantMfaPolicy } from '../auth.ts';

/**
 * The tenant's own row, through row-level security: `withTenant` shows and changes only that row
 * (REQ-DB-001), and the id is checked as well, so a policy fault can never reach another.
 * `lock` takes the row for update, so writers of different settings never undo each other's
 * change (CR-041: an alert rules write must not drop a concurrent `mfaRequired`).
 */
export async function readTenantRow(
  tx: TenantTx,
  tenant: string,
  options: { lock?: boolean } = {},
): Promise<TenantRec & { settings: TenantSettings }> {
  const query = tx
    .select({
      id: tenantTable.id,
      slug: tenantTable.slug,
      name: tenantTable.name,
      settings: tenantTable.settings,
    })
    .from(tenantTable);
  const rows = options.lock === true ? await query.for('update') : await query;
  const own = rows.length === 1 && rows[0]?.id === tenant ? rows[0] : undefined;
  if (own === undefined) throw new SpurError('INTERNAL', 'The tenant row is not visible');
  return {
    id: own.id,
    slug: own.slug,
    name: own.name,
    settings: tenantSettingsSchema.parse(own.settings ?? {}),
  };
}

/** The settings of the tenant's own row; see `readTenantRow`. */
export async function readSettings(
  tx: TenantTx,
  tenant: string,
  options: { lock?: boolean } = {},
): Promise<TenantSettings> {
  return (await readTenantRow(tx, tenant, options)).settings;
}

/** Replaces the settings of the tenant's own row; read them with `lock` first. */
export async function writeSettings(
  tx: TenantTx,
  tenant: string,
  settings: TenantSettings,
): Promise<void> {
  const written = await tx
    .update(tenantTable)
    .set(validateJsonb(tenantTable, { settings }))
    .returning({ id: tenantTable.id });
  // Throwing rolls the transaction back, whatever the update reached.
  if (written.length !== 1 || written[0]?.id !== tenant) {
    throw new SpurError('INTERNAL', 'The tenant settings update reached other rows');
  }
}

/**
 * CR-041: the tenant's `mfaRequired` setting, and CR-094: its `mcpPayloadAccess` setting, each
 * absent meaning false and read afresh at every call. A row that cannot be read or settings that
 * do not parse reject, so the request is refused (fail closed).
 */
export function databaseMfaPolicy(db: Database): TenantMfaPolicy {
  const read = (tenantId: string) =>
    withTenant(db, tenantId, (tx) => readSettings(tx, tenantId.toLowerCase()));
  return {
    mfaRequired: async (tenantId) => (await read(tenantId)).mfaRequired === true,
    mcpPayloadAccess: async (tenantId) => (await read(tenantId)).mcpPayloadAccess === true,
  };
}

/**
 * `setTenantMfaRequired` (CR-041): sets or clears the setting in the request tenant's own row
 * and writes the audit event, with before and after, in the same transaction (REQ-SEC-008).
 * Turning it off removes the key, since absent means false.
 */
export function setTenantMfaRequired(
  db: Database,
  tenantId: string,
  required: boolean,
  record: RecordAudit,
): Promise<TenantRec> {
  return withTenant(db, tenantId, async (tx) => {
    const tenant = tenantId.toLowerCase();
    const { settings, ...row } = await readTenantRow(tx, tenant, { lock: true });
    const { mfaRequired: before, ...rest } = settings;
    await writeSettings(tx, tenant, required ? { ...rest, mfaRequired: true } : rest);
    await record(tenantMfaAudit(tenant, before === true, required), tx);
    return { ...row, mfaRequired: required };
  });
}

/**
 * `setTenantMcpPayloadAccess` (CR-094): sets or clears the setting in the request tenant's own
 * row and writes the audit event, with before and after, in the same transaction (REQ-SEC-008).
 * Turning it off removes the key, since absent means false.
 */
export function setTenantMcpPayloadAccess(
  db: Database,
  tenantId: string,
  enabled: boolean,
  record: RecordAudit,
): Promise<TenantRec> {
  return withTenant(db, tenantId, async (tx) => {
    const tenant = tenantId.toLowerCase();
    const { settings, ...row } = await readTenantRow(tx, tenant, { lock: true });
    const { mcpPayloadAccess: before, ...rest } = settings;
    await writeSettings(tx, tenant, enabled ? { ...rest, mcpPayloadAccess: true } : rest);
    await record(tenantMcpPayloadAudit(tenant, before === true, enabled), tx);
    return { ...row, mcpPayloadAccess: enabled };
  });
}
