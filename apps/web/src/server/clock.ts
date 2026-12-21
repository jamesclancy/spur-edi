import type { ClockLike } from '@spur/domain';

/**
 * The console's Clock (REQ-CON-006). The web app has no port adapters, so this is its one place
 * that reads the wall clock; everything else takes a ClockLike.
 */
export const systemClock: ClockLike = {
  // biome-ignore lint/plugin: this is the web app's Clock implementation, like adapters-local's.
  now: () => new Date(),
};
