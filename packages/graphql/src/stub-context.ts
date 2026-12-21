import { type ClockLike, SpurError } from '@spur/domain';
import type { SpurContext } from './builder.ts';
import { createMockWorld, FIXTURE_IDS, FIXTURE_NOW } from './mocks/fixtures.ts';
import type { World } from './records.ts';

/** A clock that always reads the same instant, so stub output is deterministic. */
export function fixedClock(iso: string = FIXTURE_NOW): ClockLike {
  const millis = Date.parse(iso);
  return { now: () => new Date(millis) };
}

/**
 * A context with a fixed principal (the first fixture user, admin of the first tenant),
 * so the stub resolvers run without authentication (WP-501 replaces it).
 */
export function createStubContext(
  world: World = createMockWorld(),
  clock: ClockLike = fixedClock(),
): SpurContext {
  const tenantId = FIXTURE_IDS.tenant[0];
  const data = world.data[tenantId];
  if (data === undefined) throw new SpurError('INTERNAL', 'No mock data for the stub tenant');
  return {
    principal: { userId: FIXTURE_IDS.user[0], tenantId, role: 'admin' },
    clock,
    world,
    data,
  };
}
