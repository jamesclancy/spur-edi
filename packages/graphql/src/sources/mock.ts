import type { ClockLike, PresignPutMetaLike } from '@spur/domain';
import type { World } from '../records.ts';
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

/** Every area of the seam over the WP-008 mock world (`pnpm api:mock`, unit tests). */
export function createMockSources(world: World, clock: ClockLike): Sources {
  return {
    identity: {
      getUsers: async (ids) => pick(world.users, ids),
      getTenants: async (ids) => pick(world.tenants, ids),
      membershipsOfUser: async (userId) => world.memberships.filter((m) => m.userId === userId),
    },
    uploads: mockUploadsSource(clock),
  };
}
