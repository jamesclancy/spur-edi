import type { ClockLike } from '@spur/domain';
import type { Principal, SpurContext } from './builder.ts';
import { createContext } from './context.ts';
import { createMockWorld, FIXTURE_IDS, FIXTURE_NOW } from './mocks/fixtures.ts';
import type { World } from './records.ts';
import { createMockSources } from './sources/mock.ts';

/** A clock that always reads the same instant, so stub output is deterministic. */
export function fixedClock(iso: string = FIXTURE_NOW): ClockLike {
  const millis = Date.parse(iso);
  return { now: () => new Date(millis) };
}

/** The first fixture user as admin of the first tenant. */
export const STUB_PRINCIPAL: Readonly<Principal> = {
  kind: 'user',
  userId: FIXTURE_IDS.user[0],
  tenantId: FIXTURE_IDS.tenant[0],
  role: 'admin',
};

/**
 * A context over the mock world with a fixed principal (admin of the first tenant unless
 * another is given), so the stub resolvers run without authentication (`pnpm api:mock`).
 */
export function createStubContext(
  world: World = createMockWorld(),
  clock: ClockLike = fixedClock(),
  principal: Principal = { ...STUB_PRINCIPAL },
): SpurContext {
  return createContext({
    principal,
    clock,
    sources: createMockSources(world, principal.tenantId, clock, principal.userId),
    world,
  });
}
