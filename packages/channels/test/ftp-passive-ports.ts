/**
 * Passive ports for the pure-ftpd twin (WP-716 deliverable 4). pure-ftpd announces its own port
 * numbers in EPSV and PASV replies, so each passive port is published on the same host port and
 * Docker cannot pick them. Probing a range for free ports and then asking Docker to bind it left
 * a window in which another process could take a port. Instead a random range is asked for
 * directly, and a start that fails because a port is taken is tried again on another range.
 */

/** Podman (`bind: address already in use`) and Docker (`port is already allocated`). */
const PORT_BIND_ERROR = /address already in use|port is already allocated|failed to bind|bind: /i;

export const isPortBindError = (error: unknown): boolean =>
  error instanceof Error && PORT_BIND_ERROR.test(error.message);

// Host ports the other stations reserve; the twin never asks for them.
const RESERVED_FROM = 42_400;
const RESERVED_TO = 42_999;

/** A random first port of `count` ports in 20000-59999, outside the reserved range. */
export function randomPassiveBase(count: number): number {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * (40_000 - count + 1));
    if (base + count - 1 < RESERVED_FROM || base > RESERVED_TO) return base;
  }
}

/**
 * Runs `start` with the first port of a random range of `count` ports, again on a new range
 * while it fails with a port bind error, up to `attempts` times. Other failures end at once.
 */
export async function startOnPassiveRange<T>(
  count: number,
  start: (base: number) => Promise<T>,
  options: { attempts?: number; pick?: () => number } = {},
): Promise<T> {
  const attempts = options.attempts ?? 10;
  const pick = options.pick ?? (() => randomPassiveBase(count));
  let last: unknown;
  const tried = new Set<number>();
  for (let attempt = 0; attempt < attempts; attempt++) {
    let base = pick();
    for (let guard = 0; tried.has(base) && guard < 100; guard++) base = pick();
    tried.add(base);
    try {
      return await start(base);
    } catch (error) {
      if (!isPortBindError(error)) throw error;
      last = error;
    }
  }
  throw last;
}
