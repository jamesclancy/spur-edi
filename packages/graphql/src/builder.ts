import SchemaBuilder from '@pothos/core';
import DataloaderPlugin from '@pothos/plugin-dataloader';
import RelayPlugin from '@pothos/plugin-relay';
import ScopeAuthPlugin from '@pothos/plugin-scope-auth';
import ZodPlugin from '@pothos/plugin-zod';
import type { ClockLike, Role } from '@spur/domain';
import { GraphQLError } from 'graphql';
import type { AuditLog } from './audit.ts';
import { forbidden } from './errors.ts';
import type { ContextLogger } from './log.ts';
import type { TenantData, World } from './records.ts';
import type { Loaders, Sources } from './sources/index.ts';

/**
 * The authenticated caller (WP-501), built by the API from a verified OIDC token or API key
 * and the membership table, never from client input alone (REQ-SEC-001, Q-070).
 */
export interface Principal {
  /**
   * `anonymous` only for a request without credentials whose every root field is public
   * (`signInOptions`, CR-091); it has no tenant and no role, and `userId` is ''.
   */
  kind: 'user' | 'api-key' | 'anonymous';
  /** app_user id; for an API key, the user who created it. */
  userId: string;
  /** Null until a tenant is chosen (Q-070): only `me` resolves then. */
  tenantId: string | null;
  /** Effective role in the tenant; for an API key, capped by its scopes (Q-071). */
  role: Role | null;
  apiKeyId?: string;
  /** Users: true when the verified token states that MFA was used (CR-041). Absent for keys. */
  mfa?: boolean;
  /**
   * Scoped memberships only (REQ-SEC-015, CR-090): the partner ids the principal may see and act
   * on, groups expanded, resolved at authentication for every request. Absent means the whole
   * tenant; never empty. An API key carries its creator's current scope (Q-1037).
   */
  partnerScope?: string[];
  /**
   * Users only (CR-091, WP-810): the provider the verified token says the user signed in
   * through; absent for the platform sign-in. A tenant provider binds the user to that tenant
   * (`boundTenantOf`, REQ-SEC-016).
   */
  identityProvider?: string;
}

/** How the API recognised an MCP request (CR-094); each rule is enough on its own. */
export type McpRule = 'headers' | 'manifest' | 'client';

/**
 * An MCP request as the API recognised it (CR-094): its `Spur-Mcp-Tool` and `Spur-Mcp-Call`
 * headers, a persisted document from the MCP manifest, or a token of an MCP OAuth app client.
 * Built by the API from the request, never from anything a resolver reads.
 */
export interface McpRequest {
  rules: readonly McpRule[];
  /** The tool-call id of `Spur-Mcp-Call`; null when the request was recognised otherwise. */
  callId: string | null;
}

export interface SpurContext {
  principal: Principal;
  /**
   * Set when the request is an MCP request (CR-094); payload fields are guarded on it
   * (REQ-MCP-010). Null for every other request.
   */
  mcp: McpRequest | null;
  clock: ClockLike;
  /** The data-source seam: one sub-interface per area (WP-501, WP-513). */
  sources: Sources;
  /** Per-request DataLoaders over the sources' batch methods (REQ-API-007). */
  loaders: Loaders;
  /** Writes one redacted `audit_event` per change (REQ-API-008); every mutation calls it. */
  audit: AuditLog;
  /** Structured logger with `tenantId` and operation name; never logs content (REQ-CON-008). */
  log: ContextLogger;
  /**
   * Mock records for the areas not yet on `sources` (WP-502 to WP-505 move them).
   * `world.users`, `world.tenants` and `world.memberships` back the admin mutations only.
   */
  world: World;
  /** Mock records of the principal's tenant; throws FORBIDDEN before a tenant is chosen. */
  readonly data: TenantData;
}

/** Section 15 roles as scope-auth scopes, hierarchical: admin ⊇ developer ⊇ operator ⊇ viewer. */
export interface AuthScopes {
  /** Any verified caller, with or without a tenant (`me`, Q-070). */
  authenticated: boolean;
  /** Anyone, signed in or not: `signInOptions` only (CR-091, rate limited by the API). */
  public: boolean;
  admin: boolean;
  developer: boolean;
  operator: boolean;
  viewer: boolean;
}

/** Higher rank includes every lower role (section 15). */
export const ROLE_RANK: Readonly<Record<Role, number>> = {
  viewer: 0,
  operator: 1,
  developer: 2,
  admin: 3,
};

/** True when `role` meets the minimum role `min`. */
export function hasRole(role: Role | null, min: Role): boolean {
  return role !== null && ROLE_RANK[role] >= ROLE_RANK[min];
}

export const builder = new SchemaBuilder<{
  Context: SpurContext;
  AuthScopes: AuthScopes;
  DefaultFieldNullability: false;
  DefaultEdgesNullability: false;
  DefaultNodeNullability: false;
  Scalars: {
    ID: { Input: string; Output: string };
    DateTime: { Input: string; Output: string };
    JSON: { Input: unknown; Output: unknown };
  };
}>({
  // scope-auth must come first so its checks wrap the other plugins.
  plugins: [ScopeAuthPlugin, RelayPlugin, ZodPlugin, DataloaderPlugin],
  defaultFieldNullability: false,
  scopeAuth: {
    authScopes: ({ principal: p }) => {
      const role = p.tenantId === null ? null : p.role;
      return {
        authenticated: p.kind !== 'anonymous',
        public: true,
        admin: hasRole(role, 'admin'),
        developer: hasRole(role, 'developer'),
        operator: hasRole(role, 'operator'),
        viewer: hasRole(role, 'viewer'),
      };
    },
    // REQ-API-004: a role failure is a GraphQL error with extensions.code FORBIDDEN.
    unauthorizedError: () => forbidden(),
  },
  relay: {
    // IDs are raw UUIDs, not Relay global ids (Q-011), so no Node interface or node queries.
    nodeQueryOptions: false,
    nodesQueryOptions: false,
    cursorType: 'String',
    clientMutationId: 'omit',
  },
  zod: {
    validationError: (error) =>
      new GraphQLError(error.issues.map((i) => i.message).join('; '), {
        extensions: { code: 'BAD_USER_INPUT' },
      }),
  },
});

// Every field needs a tenant role unless it opts out (`me`); mutation fields add their own
// minimum role from the section 15 matrix (WP-501).
builder.queryType({ authScopes: { viewer: true } });
builder.mutationType({ authScopes: { viewer: true } });
