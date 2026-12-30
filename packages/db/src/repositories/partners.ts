import { idSchema } from '@spur/domain';
import {
  and,
  asc,
  eq,
  exists,
  ilike,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  envelopeProfile,
  partner,
  partnerGroup,
  partnerGroupMember,
  partnerIdentifier,
  routeInbound,
  routeOutbound,
  translationRule,
} from '../../schema/index.ts';
import { insertValidated, updateValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';
import { likePattern } from './grammars.ts';

// Partners, identifiers, groups and envelope profiles (WP-502, REQ-DB-001). Every call runs in a
// `withTenant` transaction, so row-level security keeps it to the caller's tenant (REQ-SEC-001).

export type PartnerIdentifierRow = Pick<
  typeof partnerIdentifier.$inferSelect,
  'id' | 'standard' | 'qualifier' | 'value'
>;
export type PartnerFields = Omit<typeof partner.$inferSelect, 'id' | 'tenantId' | 'archivedAt'>;
export type PartnerRow = PartnerFields & {
  id: string;
  identifiers: PartnerIdentifierRow[];
  /** CR-087: null or absent when not archived. */
  archivedAt?: Date | null;
};
export interface PartnerGroupRow {
  id: string;
  code: string;
  name: string;
  memberIds: string[];
  /** CR-087: null when not archived; `saveGroup` never writes it. */
  archivedAt?: Date | null;
}
export type EnvelopeProfileFields = Omit<
  typeof envelopeProfile.$inferSelect,
  'id' | 'tenantId' | 'archivedAt'
>;
export type EnvelopeProfileRow = EnvelopeProfileFields & { id: string; archivedAt?: Date | null };

export interface PartnerListFilter {
  /** Case-insensitive part of the code or name. */
  search?: string | null;
  active?: boolean | null;
  isSelf?: boolean | null;
  groupId?: string | null;
  /** CR-090: only these partners (a scoped principal's scope); an empty list matches none. */
  partnerIds?: readonly string[];
  /** CR-087: archived partners too; left out by default. */
  includeArchived?: boolean;
}
export interface PageSlice {
  offset: number;
  limit: number;
}
/** What still points at a partner. */
export type PartnerReference = 'routes' | 'translation rules' | 'groups' | 'envelope profiles';

/** Batch reads return the visible rows in no set order; ids that are not UUIDs match nothing. */
export interface PartnersRepository {
  /** Partners by code. */
  list(tx: TenantTx, filter: PartnerListFilter, slice: PageSlice): Promise<PartnerRow[]>;
  getMany(tx: TenantTx, ids: readonly string[]): Promise<PartnerRow[]>;
  codeTaken(tx: TenantTx, code: string, exceptId: string | null): Promise<boolean>;
  /** The stored identifiers among `wanted` that belong to another partner. */
  identifiersTaken(
    tx: TenantTx,
    wanted: readonly Omit<PartnerIdentifierRow, 'id'>[],
    exceptId: string | null,
  ): Promise<Omit<PartnerIdentifierRow, 'id'>[]>;
  insert(tx: TenantTx, tenantId: string, id: string, fields: PartnerFields): Promise<void>;
  update(tx: TenantTx, id: string, fields: PartnerFields): Promise<void>;
  /** Deletes the partner's identifiers whose id is not in `rows` and inserts the new ones. */
  replaceIdentifiers(
    tx: TenantTx,
    tenantId: string,
    partnerId: string,
    rows: readonly PartnerIdentifierRow[],
  ): Promise<void>;
  references(tx: TenantTx, id: string): Promise<PartnerReference[]>;
  /** Deletes an unreferenced partner and its identifiers. */
  delete(tx: TenantTx, id: string): Promise<void>;

  /** Groups by code, with or without members (CR-024). */
  listGroups(
    tx: TenantTx,
    search: string | null,
    slice: PageSlice,
    includeArchived?: boolean,
  ): Promise<PartnerGroupRow[]>;
  getGroups(tx: TenantTx, ids: readonly string[]): Promise<PartnerGroupRow[]>;
  /** The groups that have any of these partners as a member, by code. */
  groupsOf(tx: TenantTx, partnerIds: readonly string[]): Promise<PartnerGroupRow[]>;
  groupCodeTaken(tx: TenantTx, code: string, exceptId: string | null): Promise<boolean>;
  /** Creates or updates the group and replaces its members. */
  saveGroup(tx: TenantTx, tenantId: string, group: PartnerGroupRow, isNew: boolean): Promise<void>;

  getProfiles(tx: TenantTx, ids: readonly string[]): Promise<EnvelopeProfileRow[]>;
  profilesOf(tx: TenantTx, partnerIds: readonly string[]): Promise<EnvelopeProfileRow[]>;
  insertProfile(
    tx: TenantTx,
    tenantId: string,
    id: string,
    fields: EnvelopeProfileFields,
  ): Promise<void>;
  updateProfile(tx: TenantTx, id: string, fields: EnvelopeProfileFields): Promise<void>;
}

const uuids = (ids: readonly string[]) => ids.filter((id) => idSchema.safeParse(id).success);
/** Code-point order, whatever the database collation. */
const byCode = (code: AnyPgColumn, id: AnyPgColumn) => [asc(sql`${code} collate "C"`), asc(id)];
const matches = (search: string | null | undefined, ...columns: AnyPgColumn[]) => {
  const term = search?.trim();
  return term ? or(...columns.map((c) => ilike(c, likePattern(term)))) : undefined;
};

const profileColumns = {
  id: envelopeProfile.id,
  partnerId: envelopeProfile.partnerId,
  editype: envelopeProfile.editype,
  settings: envelopeProfile.settings,
  archivedAt: envelopeProfile.archivedAt,
};

export function createPartnersRepository(): PartnersRepository {
  const withIdentifiers = async (
    tx: TenantTx,
    rows: (typeof partner.$inferSelect)[],
  ): Promise<PartnerRow[]> => {
    if (rows.length === 0) return [];
    const found = await tx
      .select()
      .from(partnerIdentifier)
      .where(
        inArray(
          partnerIdentifier.partnerId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(
        asc(partnerIdentifier.standard),
        asc(partnerIdentifier.qualifier),
        asc(partnerIdentifier.value),
      );
    return rows.map(({ tenantId: _, ...row }) => ({
      ...row,
      identifiers: found
        .filter((i) => i.partnerId === row.id)
        .map(({ id, standard, qualifier, value }) => ({ id, standard, qualifier, value })),
    }));
  };
  const withMembers = async (
    tx: TenantTx,
    rows: (typeof partnerGroup.$inferSelect)[],
  ): Promise<PartnerGroupRow[]> => {
    if (rows.length === 0) return [];
    const members = await tx
      .select({ groupId: partnerGroupMember.groupId, partnerId: partnerGroupMember.partnerId })
      .from(partnerGroupMember)
      .where(
        inArray(
          partnerGroupMember.groupId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(asc(partnerGroupMember.partnerId));
    return rows.map(({ id, code, name, archivedAt }) => ({
      id,
      code,
      name,
      archivedAt,
      memberIds: members.filter((m) => m.groupId === id).map((m) => m.partnerId),
    }));
  };
  const taken = async (
    tx: TenantTx,
    table: typeof partner | typeof partnerGroup,
    code: string,
    exceptId: string | null,
  ) => {
    const found = await tx
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.code, code),
          exceptId === null ? undefined : ne(table.id, exceptId),
          // CR-087: an archived group's code is free; partner codes stay unique in the database.
          table === partnerGroup ? isNull(partnerGroup.archivedAt) : undefined,
        ),
      )
      .limit(1);
    return found.length > 0;
  };

  return {
    async list(tx, filter, { offset, limit }) {
      if (filter.groupId != null && uuids([filter.groupId]).length === 0) return [];
      const only = filter.partnerIds === undefined ? undefined : uuids(filter.partnerIds);
      if (only !== undefined && only.length === 0) return [];
      const inGroup = (groupId: string): SQL =>
        exists(
          tx
            .select({ one: sql`1` })
            .from(partnerGroupMember)
            .where(
              and(
                eq(partnerGroupMember.partnerId, partner.id),
                eq(partnerGroupMember.groupId, groupId),
              ),
            ),
        );
      const rows = await tx
        .select()
        .from(partner)
        .where(
          and(
            matches(filter.search, partner.code, partner.name),
            filter.active == null ? undefined : eq(partner.active, filter.active),
            filter.isSelf == null ? undefined : eq(partner.isSelf, filter.isSelf),
            filter.includeArchived === true ? undefined : isNull(partner.archivedAt),
            filter.groupId == null ? undefined : inGroup(filter.groupId),
            only === undefined ? undefined : inArray(partner.id, only),
          ),
        )
        .orderBy(...byCode(partner.code, partner.id))
        .limit(limit)
        .offset(offset);
      return withIdentifiers(tx, rows);
    },
    async getMany(tx, ids) {
      const valid = uuids(ids);
      if (valid.length === 0) return [];
      return withIdentifiers(tx, await tx.select().from(partner).where(inArray(partner.id, valid)));
    },
    codeTaken: (tx, code, exceptId) => taken(tx, partner, code, exceptId),
    async identifiersTaken(tx, wanted, exceptId) {
      if (wanted.length === 0) return [];
      return tx
        .select({
          standard: partnerIdentifier.standard,
          qualifier: partnerIdentifier.qualifier,
          value: partnerIdentifier.value,
        })
        .from(partnerIdentifier)
        .where(
          and(
            exceptId === null ? undefined : ne(partnerIdentifier.partnerId, exceptId),
            or(
              ...wanted.map((w) =>
                and(
                  eq(partnerIdentifier.standard, w.standard),
                  eq(partnerIdentifier.qualifier, w.qualifier),
                  eq(partnerIdentifier.value, w.value),
                ),
              ),
            ),
          ),
        );
    },
    async insert(tx, tenantId, id, fields) {
      await insertValidated(tx, partner, { ...fields, id, tenantId });
    },
    async update(tx, id, fields) {
      await updateValidated(tx, partner, fields, eq(partner.id, id));
    },
    async replaceIdentifiers(tx, tenantId, partnerId, rows) {
      const stored = await tx
        .select({ id: partnerIdentifier.id })
        .from(partnerIdentifier)
        .where(eq(partnerIdentifier.partnerId, partnerId));
      const known = new Set(stored.map((r) => r.id));
      const kept = rows.filter((r) => known.has(r.id)).map((r) => r.id);
      await tx
        .delete(partnerIdentifier)
        .where(
          and(
            eq(partnerIdentifier.partnerId, partnerId),
            kept.length === 0 ? undefined : notInArray(partnerIdentifier.id, kept),
          ),
        );
      const added = rows.filter((r) => !known.has(r.id));
      if (added.length > 0) {
        await tx
          .insert(partnerIdentifier)
          .values(added.map((r) => ({ ...r, tenantId, partnerId })));
      }
    },
    async references(tx, id) {
      const uses = {
        inbound: tx
          .select({ one: sql`1` })
          .from(routeInbound)
          .where(
            or(eq(routeInbound.fixedFromPartnerId, id), eq(routeInbound.fixedToPartnerId, id)),
          ),
        outbound: tx
          .select({ one: sql`1` })
          .from(routeOutbound)
          .where(eq(routeOutbound.toPartnerId, id)),
        rules: tx
          .select({ one: sql`1` })
          .from(translationRule)
          .where(or(eq(translationRule.fromPartnerId, id), eq(translationRule.toPartnerId, id))),
        groups: tx
          .select({ one: sql`1` })
          .from(partnerGroupMember)
          .where(eq(partnerGroupMember.partnerId, id)),
        profiles: tx
          .select({ one: sql`1` })
          .from(envelopeProfile)
          .where(eq(envelopeProfile.partnerId, id)),
      };
      const found: PartnerReference[] = [];
      if ((await uses.inbound.limit(1)).length + (await uses.outbound.limit(1)).length > 0) {
        found.push('routes');
      }
      if ((await uses.rules.limit(1)).length > 0) found.push('translation rules');
      if ((await uses.groups.limit(1)).length > 0) found.push('groups');
      if ((await uses.profiles.limit(1)).length > 0) found.push('envelope profiles');
      return found;
    },
    async delete(tx, id) {
      await tx.delete(partnerIdentifier).where(eq(partnerIdentifier.partnerId, id));
      await tx.delete(partner).where(eq(partner.id, id));
    },

    async listGroups(tx, search, { offset, limit }, includeArchived = false) {
      const rows = await tx
        .select()
        .from(partnerGroup)
        .where(
          and(
            matches(search, partnerGroup.code, partnerGroup.name),
            includeArchived ? undefined : isNull(partnerGroup.archivedAt),
          ),
        )
        .orderBy(...byCode(partnerGroup.code, partnerGroup.id))
        .limit(limit)
        .offset(offset);
      return withMembers(tx, rows);
    },
    async getGroups(tx, ids) {
      const valid = uuids(ids);
      if (valid.length === 0) return [];
      return withMembers(
        tx,
        await tx.select().from(partnerGroup).where(inArray(partnerGroup.id, valid)),
      );
    },
    async groupsOf(tx, partnerIds) {
      const valid = uuids(partnerIds);
      if (valid.length === 0) return [];
      const groupIds = tx
        .select({ id: partnerGroupMember.groupId })
        .from(partnerGroupMember)
        .where(inArray(partnerGroupMember.partnerId, valid));
      const rows = await tx
        .select()
        .from(partnerGroup)
        .where(inArray(partnerGroup.id, groupIds))
        .orderBy(...byCode(partnerGroup.code, partnerGroup.id));
      return withMembers(tx, rows);
    },
    groupCodeTaken: (tx, code, exceptId) => taken(tx, partnerGroup, code, exceptId),
    async saveGroup(tx, tenantId, { id, code, name, memberIds }, isNew) {
      if (isNew) await tx.insert(partnerGroup).values({ id, tenantId, code, name });
      else {
        await tx.update(partnerGroup).set({ code, name }).where(eq(partnerGroup.id, id));
        await tx.delete(partnerGroupMember).where(eq(partnerGroupMember.groupId, id));
      }
      if (memberIds.length > 0) {
        await tx
          .insert(partnerGroupMember)
          .values(memberIds.map((partnerId) => ({ tenantId, groupId: id, partnerId })));
      }
    },

    async getProfiles(tx, ids) {
      const valid = uuids(ids);
      if (valid.length === 0) return [];
      return tx
        .select(profileColumns)
        .from(envelopeProfile)
        .where(inArray(envelopeProfile.id, valid));
    },
    async profilesOf(tx, partnerIds) {
      const valid = uuids(partnerIds);
      if (valid.length === 0) return [];
      return tx
        .select(profileColumns)
        .from(envelopeProfile)
        .where(inArray(envelopeProfile.partnerId, valid))
        .orderBy(asc(envelopeProfile.editype), asc(envelopeProfile.id));
    },
    async insertProfile(tx, tenantId, id, fields) {
      await insertValidated(tx, envelopeProfile, { ...fields, id, tenantId });
    },
    async updateProfile(tx, id, fields) {
      await updateValidated(tx, envelopeProfile, fields, eq(envelopeProfile.id, id));
    },
  };
}
