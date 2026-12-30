import {
  type EnvelopeProfileRow,
  type PartnerGroupRow,
  type PartnerRow,
  type PartnersRepository,
  type TenantTx,
  withTenant,
} from '@spur/db';
import type { Editype } from '@spur/domain';
import { newId } from '@spur/domain';
import {
  defined,
  type EnvelopeProfileRec,
  type PartnerGroupRec,
  type PartnerRec,
  type PartnersSource,
  recordChangeAudit,
  withArchivedAt,
} from '@spur/graphql';
import {
  type ConfigArea,
  changeConfig,
  conflict,
  inOrder,
  noSuch,
  refuseIf,
  tenantOf,
} from './config-shared.ts';

export interface PartnersDeps extends ConfigArea {
  partners: PartnersRepository;
}

const partnerRec = (row: PartnerRow): PartnerRec => withArchivedAt(row);
const groupRec = (row: PartnerGroupRow): PartnerGroupRec => withArchivedAt(row);
const profileRec = (row: EnvelopeProfileRow): EnvelopeProfileRec => ({
  ...withArchivedAt(row),
  editype: row.editype as Editype,
});
// Q-262: reactivating a partner or changing a group's members can make two rules tie.
const TIE_ON_ACTIVE = ['input', 'active'];
const TIE_ON_MEMBERS = ['input', 'memberIds'];
const identifierKey = (i: { standard: string; qualifier: string; value: string }) =>
  JSON.stringify([i.standard, i.qualifier, i.value]);

/**
 * Partners, groups and envelope profiles over Postgres for one request's tenant (WP-502). Every
 * call runs in a `withTenant` transaction (REQ-SEC-001); changes go through `changeConfig`.
 */
export function databasePartnersSource(
  deps: PartnersDeps,
  tenantId: string | null,
): PartnersSource {
  const { partners: repo, clock } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) =>
    withTenant(deps.db, tenantOf(tenantId), fn);
  /** A change that refuses a tie between two active rules, with errors on `tieField`. */
  const changeTied = <T>(tieField: string[], fn: (tx: TenantTx, tenant: string) => Promise<T>) =>
    changeConfig(deps, tenantId, fn, { tieField });

  return {
    getPartners: (ids) =>
      inTenant(async (tx) => inOrder(ids, await repo.getMany(tx, ids), partnerRec)),
    getPartnerGroups: (ids) =>
      inTenant(async (tx) => inOrder(ids, await repo.getGroups(tx, ids), groupRec)),
    getEnvelopeProfiles: (ids) =>
      inTenant(async (tx) => inOrder(ids, await repo.getProfiles(tx, ids), profileRec)),
    groupsOfPartners: (ids) =>
      inTenant(async (tx) => {
        const groups = (await repo.groupsOf(tx, ids)).map(groupRec);
        return ids.map((id) => groups.filter((g) => g.memberIds.includes(id)));
      }),
    envelopeProfilesOfPartners: (ids) =>
      inTenant(async (tx) => {
        const profiles = (await repo.profilesOf(tx, ids)).map(profileRec);
        return ids.map((id) => profiles.filter((p) => p.partnerId === id));
      }),
    listPartners: (filter, slice) =>
      inTenant(async (tx) => (await repo.list(tx, filter, slice)).map(partnerRec)),
    listPartnerGroups: (search, slice, includeArchived) =>
      inTenant(async (tx) =>
        (await repo.listGroups(tx, search, slice, includeArchived)).map(groupRec),
      ),

    upsertPartner: ({ id, identifiers, ackSlaMinutes, ...input }, record) =>
      changeTied(TIE_ON_ACTIVE, async (tx, tenant) => {
        const existing = id === undefined ? null : ((await repo.getMany(tx, [id]))[0] ?? null);
        if (id !== undefined && existing === null) refuseIf([noSuch(['input', 'id'], 'partner')]);
        const errors = [];
        if (await repo.codeTaken(tx, input.code, existing?.id ?? null)) {
          errors.push(conflict(['input', 'code'], 'Another partner has this code'));
        }
        const wanted = identifiers ?? [];
        const taken = new Set(
          (await repo.identifiersTaken(tx, wanted, existing?.id ?? null)).map(identifierKey),
        );
        wanted.forEach((identifier, i) => {
          if (taken.has(identifierKey(identifier))) {
            errors.push(
              conflict(['input', 'identifiers', String(i)], 'Another partner has this identifier'),
            );
          }
        });
        refuseIf(errors);

        const partnerId = existing?.id ?? newId(clock);
        const {
          id: _,
          identifiers: stored = [],
          ...fields
        } = {
          isSelf: false,
          active: true,
          attributes: {},
          ...existing,
          ...defined(input),
          // CR-032: null clears the deadline, so the tenant default applies; left out keeps it.
          ackSlaMinutes:
            ackSlaMinutes === undefined ? (existing?.ackSlaMinutes ?? null) : ackSlaMinutes,
        };
        if (existing === null) await repo.insert(tx, tenant, partnerId, fields);
        else await repo.update(tx, partnerId, fields);
        if (identifiers !== undefined) {
          // An identifier that stays keeps its id.
          const ids = new Map(stored.map((i) => [identifierKey(i), i.id]));
          await repo.replaceIdentifiers(
            tx,
            tenant,
            partnerId,
            identifiers.map((i) => ({ ...i, id: ids.get(identifierKey(i)) ?? newId(clock) })),
          );
        }
        const saved = partnerRec((await repo.getMany(tx, [partnerId]))[0] as PartnerRow);
        await record(
          recordChangeAudit('upsertPartner', 'partner', existing && partnerRec(existing), saved),
          tx,
        );
        return saved;
      }),

    async deletePartner(id, record) {
      const [visible] = await inTenant((tx) => repo.getMany(tx, [id]));
      if (visible === undefined) return null;
      return changeConfig(
        deps,
        tenantId,
        async (tx) => {
          const [partner] = await repo.getMany(tx, [id]);
          if (partner === undefined) refuseIf([noSuch(['id'], 'partner')]);
          // Q-074: refused, never cascaded.
          const uses = await repo.references(tx, id);
          if (uses.length > 0) {
            refuseIf([conflict(['id'], `The partner is still used by ${uses.join(', ')}`)]);
          }
          await repo.delete(tx, id);
          await record(
            recordChangeAudit('deletePartner', 'partner', partnerRec(partner as PartnerRow), null),
            tx,
          );
          return partnerRec(partner as PartnerRow);
        },
        { field: ['id'] },
      );
    },

    upsertPartnerGroup: ({ id, ...input }, record) =>
      changeTied(TIE_ON_MEMBERS, async (tx, tenant) => {
        const existing = id === undefined ? null : ((await repo.getGroups(tx, [id]))[0] ?? null);
        if (id !== undefined && existing === null) {
          refuseIf([noSuch(['input', 'id'], 'partner group')]);
        }
        const errors = [];
        if (await repo.groupCodeTaken(tx, input.code, existing?.id ?? null)) {
          errors.push(conflict(['input', 'code'], 'Another partner group has this code'));
        }
        const known = new Set((await repo.getMany(tx, input.memberIds)).map((p) => p.id));
        input.memberIds.forEach((memberId, i) => {
          if (!known.has(memberId)) {
            errors.push(noSuch(['input', 'memberIds', String(i)], 'partner'));
          }
        });
        refuseIf(errors);

        const groupId = existing?.id ?? newId(clock);
        await repo.saveGroup(tx, tenant, { ...input, id: groupId }, existing === null);
        const saved = groupRec((await repo.getGroups(tx, [groupId]))[0] as PartnerGroupRow);
        await record(
          recordChangeAudit(
            'upsertPartnerGroup',
            'partner_group',
            existing && groupRec(existing),
            saved,
          ),
          tx,
        );
        return saved;
      }),

    upsertEnvelopeProfile: ({ id, partnerId, ...input }, record) =>
      changeConfig(deps, tenantId, async (tx, tenant) => {
        const row = id === undefined ? undefined : (await repo.getProfiles(tx, [id]))[0];
        if (id !== undefined && row === undefined) {
          refuseIf([noSuch(['input', 'id'], 'envelope profile')]);
        }
        const existing = row === undefined ? null : profileRec(row);
        if (partnerId != null && (await repo.getMany(tx, [partnerId])).length === 0) {
          refuseIf([noSuch(['input', 'partnerId'], 'partner')]);
        }
        const profileId = existing?.id ?? newId(clock);
        const fields = {
          ...input,
          partnerId: partnerId === undefined ? (existing?.partnerId ?? null) : partnerId,
        };
        if (existing === null) await repo.insertProfile(tx, tenant, profileId, fields);
        else await repo.updateProfile(tx, profileId, fields);
        const saved = profileRec(
          (await repo.getProfiles(tx, [profileId]))[0] as EnvelopeProfileRow,
        );
        await record(
          recordChangeAudit('upsertEnvelopeProfile', 'envelope_profile', existing, saved),
          tx,
        );
        return saved;
      }),
  };
}
