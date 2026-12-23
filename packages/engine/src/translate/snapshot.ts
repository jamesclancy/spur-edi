import type {
  CompiledConfig,
  CompiledMappingBundle,
  CompiledPartner,
  ConfigSnapshots,
} from '@spur/ports';
import { GrammarLookup } from '../parse/config.ts';
import { createTranslationResolver, type TranslationResolver } from '../rules/resolve.ts';

/** What the translate step looks up in one snapshot version. */
export interface SnapshotIndex {
  readonly version: number;
  readonly resolve: TranslationResolver;
  /** By mapping version id. */
  readonly bundles: ReadonlyMap<string, CompiledMappingBundle>;
  readonly partnersById: ReadonlyMap<string, CompiledPartner>;
  readonly partnersByCode: ReadonlyMap<string, CompiledPartner>;
  readonly grammars: GrammarLookup;
}

/** Tenants whose index a worker keeps; the one indexed first goes first. */
const MAX_TENANTS = 50;

/**
 * Indexes each snapshot version once. A tenant's versions never change, but the snapshot store
 * hands out copies, so the version is the key and not the object.
 */
export class SnapshotIndexes {
  readonly #byStore = new WeakMap<ConfigSnapshots, Map<string, SnapshotIndex>>();

  get(store: ConfigSnapshots, config: CompiledConfig): SnapshotIndex {
    let tenants = this.#byStore.get(store);
    if (tenants === undefined) {
      tenants = new Map();
      this.#byStore.set(store, tenants);
    }
    const known = tenants.get(config.tenantId);
    if (known?.version === config.version) return known;
    const index = indexSnapshot(config);
    tenants.delete(config.tenantId);
    tenants.set(config.tenantId, index);
    const [oldest] = tenants.keys();
    if (tenants.size > MAX_TENANTS && oldest !== undefined) tenants.delete(oldest);
    return index;
  }
}

/** Invalid rules or groups throw CONFIG_INVALID, which fails the file. */
const indexSnapshot = (config: CompiledConfig): SnapshotIndex => ({
  version: config.version,
  resolve: createTranslationResolver(config),
  bundles: new Map(config.mappingBundles.map((b) => [b.mappingVersionId, b])),
  partnersById: new Map(config.partners.map((p) => [p.id, p])),
  partnersByCode: new Map(config.partners.map((p) => [p.code, p])),
  grammars: new GrammarLookup(config),
});
