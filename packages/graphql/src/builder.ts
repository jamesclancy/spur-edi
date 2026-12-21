import SchemaBuilder from '@pothos/core';
import DataloaderPlugin from '@pothos/plugin-dataloader';
import RelayPlugin from '@pothos/plugin-relay';
import ScopeAuthPlugin from '@pothos/plugin-scope-auth';
import ZodPlugin from '@pothos/plugin-zod';
import type { ClockLike, Role } from '@spur/domain';
import { GraphQLError } from 'graphql';
import type { TenantData, World } from './records.ts';

/** The authenticated caller. WP-501 fills it from OIDC or an API key; stubs use a fixed one. */
export interface Principal {
  userId: string;
  tenantId: string;
  role: Role;
}

export interface SpurContext {
  principal: Principal;
  clock: ClockLike;
  /** Shared identity records (users, tenants, memberships). */
  world: World;
  /** Records of the principal's tenant. */
  data: TenantData;
}

/** Section 15 roles as scope-auth scopes. No field enforces them yet (WP-501). */
export interface AuthScopes {
  admin: boolean;
  developer: boolean;
  operator: boolean;
  viewer: boolean;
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
    authScopes: (ctx) => ({
      admin: ctx.principal.role === 'admin',
      developer: ctx.principal.role === 'developer',
      operator: ctx.principal.role === 'operator',
      viewer: ctx.principal.role === 'viewer',
    }),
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

builder.queryType({});
builder.mutationType({});
