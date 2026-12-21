import type { ClockLike } from '@spur/domain';
import type { Principal, SpurContext } from './builder.ts';
import { forbidden } from './errors.ts';
import type { TenantData, World } from './records.ts';
import { createLoaders, type Sources } from './sources/index.ts';

export interface ContextInput {
  principal: Principal;
  clock: ClockLike;
  sources: Sources;
  /** Mock records for the areas not yet on `sources`. */
  world: World;
}

/** A tenant with no records, for a tenant the mock world does not know. */
export function emptyTenantData(): TenantData {
  return {
    partners: [],
    partnerGroups: [],
    envelopeProfiles: [],
    channels: [],
    routes: [],
    rules: [],
    grammars: [],
    mappings: [],
    codeLists: [],
    counters: [],
    runs: [],
    artifacts: [],
    apiKeys: [],
    auditEvents: [],
    configBundles: [],
  };
}

/** The tenant of the request; FORBIDDEN before a tenant is chosen (Q-070). */
export function tenantIdOf(ctx: Pick<SpurContext, 'principal'>): string {
  if (ctx.principal.tenantId === null) throw forbidden('Choose a tenant first');
  return ctx.principal.tenantId;
}

/** Stands in for tenant data before a tenant is chosen: any read is FORBIDDEN (Q-070). */
const noTenantData = (): TenantData =>
  new Proxy({} as TenantData, {
    get() {
      throw forbidden('Choose a tenant first');
    },
  });

/**
 * The per-request context (WP-501): fresh loaders every time. A plain object (no getters), so
 * Yoga can merge it into its own context.
 */
export function createContext({ principal, clock, sources, world }: ContextInput): SpurContext {
  const tenantId = principal.tenantId;
  if (tenantId !== null) world.data[tenantId] ??= emptyTenantData();
  return {
    principal,
    clock,
    sources,
    loaders: createLoaders(sources),
    world,
    data: tenantId === null ? noTenantData() : (world.data[tenantId] as TenantData),
  };
}
