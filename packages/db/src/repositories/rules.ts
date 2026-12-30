import { idSchema } from '@spur/domain';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { mapping, mappingVersion, translationRule } from '../../schema/index.ts';
import { insertValidated, updateValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';

// Translation rules (WP-502b, REQ-PRT-010). Every call runs in a `withTenant` transaction, so
// row-level security keeps it to the caller's tenant (REQ-SEC-001).

/** `archivedAt` (CR-087) is null or absent when the rule is not archived. */
export type RuleRow = Omit<typeof translationRule.$inferSelect, 'tenantId' | 'archivedAt'> & {
  archivedAt?: Date | null;
};
export type RuleFields = Omit<RuleRow, 'id' | 'archivedAt'>;

/** `RuleFilter`; absent and null both mean "any". */
export interface RuleListFilter {
  fromEditype?: string | null;
  fromMessageType?: string | null;
  mappingId?: string | null;
  /** The rule's sender or receiver partner. */
  partnerId?: string | null;
  active?: boolean | null;
}

/** What a rule's write checks of a mapping version (Q-027). */
export interface MappingVersionRef {
  id: string;
  mappingId: string;
  status: string;
}

export interface RulesRepository {
  /** Rules by editype, message type, `alt`, then highest priority first. */
  list(tx: TenantTx, filter: RuleListFilter): Promise<RuleRow[]>;
  /** Rows by id, in no set order; ids that are not UUIDs match nothing. */
  getMany(tx: TenantTx, ids: readonly string[]): Promise<RuleRow[]>;
  insert(tx: TenantTx, tenantId: string, id: string, fields: RuleFields): Promise<void>;
  update(tx: TenantTx, id: string, fields: RuleFields): Promise<void>;
  /** Ids among `ids` that name a mapping of the tenant. */
  mappingsExist(tx: TenantTx, ids: readonly string[]): Promise<string[]>;
  /** Mapping versions by id. */
  versions(tx: TenantTx, ids: readonly string[]): Promise<MappingVersionRef[]>;
  hasPublishedVersion(tx: TenantTx, mappingId: string): Promise<boolean>;
}

const uuids = (ids: readonly string[]) => ids.filter((id) => idSchema.safeParse(id).success);
const toRow = ({ tenantId: _, ...row }: typeof translationRule.$inferSelect): RuleRow => row;

export function createRulesRepository(): RulesRepository {
  return {
    async list(tx, f) {
      if (f.mappingId != null && uuids([f.mappingId]).length === 0) return [];
      if (f.partnerId != null && uuids([f.partnerId]).length === 0) return [];
      const rows = await tx
        .select()
        .from(translationRule)
        .where(
          and(
            f.fromEditype == null ? undefined : eq(translationRule.fromEditype, f.fromEditype),
            f.fromMessageType == null
              ? undefined
              : eq(translationRule.fromMessageType, f.fromMessageType),
            f.mappingId == null ? undefined : eq(translationRule.mappingId, f.mappingId),
            f.partnerId == null
              ? undefined
              : or(
                  eq(translationRule.fromPartnerId, f.partnerId),
                  eq(translationRule.toPartnerId, f.partnerId),
                ),
            f.active == null ? undefined : eq(translationRule.active, f.active),
          ),
        )
        .orderBy(
          asc(translationRule.fromEditype),
          asc(translationRule.fromMessageType),
          asc(translationRule.alt),
          desc(translationRule.priority),
          asc(translationRule.id),
        );
      return rows.map(toRow);
    },
    async getMany(tx, ids) {
      const valid = uuids(ids);
      if (valid.length === 0) return [];
      const rows = await tx
        .select()
        .from(translationRule)
        .where(inArray(translationRule.id, valid));
      return rows.map(toRow);
    },
    async insert(tx, tenantId, id, fields) {
      await insertValidated(tx, translationRule, { ...fields, id, tenantId });
    },
    async update(tx, id, fields) {
      await updateValidated(tx, translationRule, fields, eq(translationRule.id, id));
    },
    async mappingsExist(tx, ids) {
      const valid = uuids(ids);
      if (valid.length === 0) return [];
      const rows = await tx
        .select({ id: mapping.id })
        .from(mapping)
        .where(inArray(mapping.id, valid));
      return rows.map((r) => r.id);
    },
    async versions(tx, ids) {
      const valid = uuids(ids);
      if (valid.length === 0) return [];
      return tx
        .select({
          id: mappingVersion.id,
          mappingId: mappingVersion.mappingId,
          status: mappingVersion.status,
        })
        .from(mappingVersion)
        .where(inArray(mappingVersion.id, valid));
    },
    async hasPublishedVersion(tx, mappingId) {
      if (uuids([mappingId]).length === 0) return false;
      const found = await tx
        .select({ id: mappingVersion.id })
        .from(mappingVersion)
        .where(and(eq(mappingVersion.mappingId, mappingId), eq(mappingVersion.status, 'published')))
        .limit(1);
      return found.length > 0;
    },
  };
}
