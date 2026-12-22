import type { ClockLike, PresignPutMetaLike } from '@spur/domain';
import { emptyTenantData } from '../context.ts';
import type { TenantData, World } from '../records.ts';
import type { Sources, UploadsSource } from './index.ts';

const pick = <T extends { id: string }>(list: readonly T[], ids: readonly string[]) =>
  ids.map((id) => list.find((r) => r.id === id) ?? null);

/** Staged uploads of the mock world: key to its metadata (the filename is never in the key). */
export type StagedUploads = Map<string, PresignPutMetaLike>;

/** Mock presigned URLs on a reserved domain; the filename is kept as metadata only. */
export function mockUploadsSource(
  clock: ClockLike,
  staged: StagedUploads = new Map(),
): UploadsSource {
  return {
    presignPut: async (key, ttlSeconds, meta) => {
      staged.set(key, { ...meta });
      const expires = new Date(clock.now().getTime() + ttlSeconds * 1000).toISOString();
      return `https://payloads.mock.invalid/${key}?method=put&expires=${expires}`;
    },
  };
}

/**
 * Every area of the seam over the WP-008 mock world (`pnpm api:mock`, unit tests), bound to one
 * tenant: tenant areas read that tenant's records live, so mutations show up at once. With no
 * tenant (before one is chosen, Q-070) tenant areas see no records.
 */
export function createMockSources(
  world: World,
  tenantId: string | null,
  clock: ClockLike,
): Sources {
  const empty = emptyTenantData();
  const data = (): TenantData => (tenantId === null ? empty : (world.data[tenantId] ?? empty));
  const groupsOf = (partnerId: string) =>
    data().partnerGroups.filter((g) => g.memberIds.includes(partnerId));
  return {
    identity: {
      getUsers: async (ids) => pick(world.users, ids),
      getTenants: async (ids) => pick(world.tenants, ids),
      membershipsOfUser: async (userId) => world.memberships.filter((m) => m.userId === userId),
    },
    partners: {
      getPartners: async (ids) => pick(data().partners, ids),
      getPartnerGroups: async (ids) => pick(data().partnerGroups, ids),
      getEnvelopeProfiles: async (ids) => pick(data().envelopeProfiles, ids),
      groupsOfPartners: async (ids) => ids.map(groupsOf),
      envelopeProfilesOfPartners: async (ids) =>
        ids.map((id) => data().envelopeProfiles.filter((e) => e.partnerId === id)),
    },
    channels: { getChannels: async (ids) => pick(data().channels, ids) },
    routes: { getRoutes: async (ids) => pick(data().routes, ids) },
    rules: { getRules: async (ids) => pick(data().rules, ids) },
    grammars: { getGrammars: async (ids) => pick(data().grammars, ids) },
    mappings: {
      getMappings: async (ids) => pick(data().mappings, ids),
      getMappingVersions: async (ids) =>
        pick(
          data().mappings.flatMap((m) => m.versions),
          ids,
        ),
    },
    codeLists: { getCodeLists: async (ids) => pick(data().codeLists, ids) },
    counters: {},
    runs: { getRuns: async (ids) => pick(data().runs, ids) },
    stats: {},
    admin: { getApiKeys: async (ids) => pick(data().apiKeys, ids) },
    uploads: mockUploadsSource(clock),
  };
}
