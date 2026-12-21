import type { World } from '../records.ts';
import type { Sources } from './index.ts';

const pick = <T extends { id: string }>(list: readonly T[], ids: readonly string[]) =>
  ids.map((id) => list.find((r) => r.id === id) ?? null);

/** Every area of the seam over the WP-008 mock world (`pnpm api:mock`, unit tests). */
export function createMockSources(world: World): Sources {
  return {
    identity: {
      getUsers: async (ids) => pick(world.users, ids),
      getTenants: async (ids) => pick(world.tenants, ids),
      membershipsOfUser: async (userId) => world.memberships.filter((m) => m.userId === userId),
    },
  };
}
