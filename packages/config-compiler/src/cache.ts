import { SpurError } from '@spur/domain';
import type { CompiledConfig } from '@spur/ports';

/**
 * Per-process snapshot cache (REQ-ARC-006): one entry per tenant holding its newest loaded
 * version, least recently used tenant evicted first once `maxTenants` is reached. Loading a new
 * version of a tenant drops the older one.
 */
export class SnapshotCache {
  readonly #entries = new Map<string, CompiledConfig>();
  readonly #maxTenants: number;

  constructor(maxTenants = 256) {
    if (!Number.isSafeInteger(maxTenants) || maxTenants < 1) {
      throw new SpurError('CONFIG_INVALID', 'Snapshot cache size must be a positive integer', {
        details: { maxTenants },
      });
    }
    this.#maxTenants = maxTenants;
  }

  /** The cached snapshot of `tenantId` at exactly `version`, marked most recently used. */
  get(tenantId: string, version: number): CompiledConfig | undefined {
    const entry = this.#entries.get(tenantId);
    if (entry === undefined || entry.version !== version) return undefined;
    this.#entries.delete(tenantId);
    this.#entries.set(tenantId, entry);
    return entry;
  }

  /** Stores a snapshot unless a newer version of the tenant is cached already. */
  set(config: CompiledConfig): void {
    const existing = this.#entries.get(config.tenantId);
    if (existing !== undefined && existing.version > config.version) return;
    this.#entries.delete(config.tenantId);
    this.#entries.set(config.tenantId, config);
    while (this.#entries.size > this.#maxTenants) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /** Cached version per tenant, least recently used first (for tests and diagnostics). */
  versions(): Array<[tenantId: string, version: number]> {
    return [...this.#entries].map(([tenantId, config]) => [tenantId, config.version]);
  }
}
