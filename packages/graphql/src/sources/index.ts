import DataLoader from 'dataloader';
import type { MembershipRec, TenantRec, UserRec } from '../records.ts';

/**
 * Identity area (WP-501): users, tenants and the caller's memberships. Batch methods return
 * one entry per id, in order, with null for an id that is missing or not visible.
 */
export interface IdentitySource {
  getUsers(ids: readonly string[]): Promise<(UserRec | null)[]>;
  getTenants(ids: readonly string[]): Promise<(TenantRec | null)[]>;
  /** Every membership of the user across tenants (Q-070); the API allows only the caller. */
  membershipsOfUser(userId: string): Promise<MembershipRec[]>;
}

/**
 * The data-source seam: one sub-interface per area. WP-501 moves identity; WP-513 adds the
 * other areas (partners, channels, routes, rules, grammars, mappings, code lists, counters,
 * artifacts and runs, stats, admin, uploads), and WP-502 to WP-505 move their resolvers off
 * `ctx.data`.
 */
export interface Sources {
  identity: IdentitySource;
}

/** Per-request DataLoaders, each over a batch method of its source (REQ-API-007). */
export interface Loaders {
  user: DataLoader<string, UserRec | null>;
  tenant: DataLoader<string, TenantRec | null>;
}

/** New loaders for one request; never share them between requests. */
export function createLoaders(sources: Sources): Loaders {
  return {
    user: new DataLoader((ids) => sources.identity.getUsers(ids)),
    tenant: new DataLoader((ids) => sources.identity.getTenants(ids)),
  };
}

/** A nullable user relation through the request's user loader. */
export function userOrNull(ctx: { loaders: Loaders }, id: string | null): Promise<UserRec | null> {
  return id === null ? Promise.resolve(null) : ctx.loaders.user.load(id);
}
