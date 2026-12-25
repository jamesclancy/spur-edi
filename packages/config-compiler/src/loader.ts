import { SpurError } from '@spur/domain';
import type { Clock, CompiledConfig, ConfigSnapshots } from '@spur/ports';

export interface SnapshotLoaderOptions {
  /**
   * How long a tenant's pointer read stays fresh, in milliseconds. Default 0: every call reads
   * the pointer. Workers may set a small TTL to save pointer reads.
   */
  pointerTtlMs?: number;
  /** Required when `pointerTtlMs` is above 0 (REQ-CON-006). */
  clock?: Clock;
}

export interface SnapshotLoader {
  /**
   * The tenant's current compiled config: the snapshot store's shared object, returned without a
   * copy (R-03). With `BlobConfigSnapshots` it is deep-frozen; treat it as read-only.
   */
  load(tenantId: string): Promise<CompiledConfig>;
}

/**
 * The worker's view of the config (REQ-ARC-006): `current(tenantId)` at most once per
 * `pointerTtlMs` per tenant. `current` itself keeps snapshots cached by version, so a worker
 * downloads a snapshot only when the pointer has moved.
 */
export function createSnapshotLoader(
  snapshots: ConfigSnapshots,
  options: SnapshotLoaderOptions = {},
): SnapshotLoader {
  const ttl = options.pointerTtlMs ?? 0;
  if (!Number.isSafeInteger(ttl) || ttl < 0) {
    throw new SpurError('CONFIG_INVALID', 'pointerTtlMs must be a non-negative integer', {
      details: { pointerTtlMs: ttl },
    });
  }
  const clock = options.clock;
  if (ttl === 0) return { load: (tenantId) => snapshots.current(tenantId) };
  if (clock === undefined) {
    throw new SpurError('CONFIG_INVALID', 'A snapshot loader with a pointer TTL needs a clock');
  }

  const fresh = new Map<string, { readAt: number; config: CompiledConfig }>();
  return {
    async load(tenantId) {
      const now = clock.now().getTime();
      const entry = fresh.get(tenantId);
      if (entry !== undefined && now - entry.readAt < ttl) return entry.config;
      const config = await snapshots.current(tenantId);
      fresh.set(tenantId, { readAt: now, config });
      return config;
    },
  };
}
