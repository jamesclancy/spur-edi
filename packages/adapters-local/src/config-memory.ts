import { SpurError } from '@spur/domain';
import type { CompiledConfig, ConfigSnapshots } from '@spur/ports';

/** In-memory ConfigSnapshots with monotonically increasing versions per tenant. */
export class MemoryConfigSnapshots implements ConfigSnapshots {
  readonly #byTenant = new Map<string, CompiledConfig[]>();

  async current(tenantId: string): Promise<CompiledConfig> {
    const latest = this.#byTenant.get(tenantId)?.at(-1);
    if (latest === undefined) {
      throw new SpurError('NOT_FOUND', 'No config snapshot published for tenant', {
        details: { tenantId },
      });
    }
    return structuredClone(latest);
  }

  async publish(tenantId: string, config: CompiledConfig): Promise<number> {
    if (config.tenantId !== tenantId) {
      throw new SpurError('CONFIG_INVALID', 'Snapshot tenant id does not match the target tenant', {
        details: { tenantId, snapshotTenantId: config.tenantId },
      });
    }
    const versions = this.#byTenant.get(tenantId) ?? [];
    const version = versions.length + 1;
    versions.push(structuredClone({ ...config, version }));
    this.#byTenant.set(tenantId, versions);
    return version;
  }
}
