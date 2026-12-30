import { isSpurError } from '@spur/domain';
import { normalizeScope } from '../admin-helpers.ts';
import { builder, type SpurContext } from '../builder.ts';
import type { MembershipScopeRec } from '../records.ts';
import { loadAll } from '../sources/index.ts';
import {
  auditIn,
  Membership,
  MembershipPayload,
  MembershipScopeInput,
  membershipScopeInput,
  scopeErrors,
} from './admin.ts';
import { done, failed, notFound, validate } from './common.ts';
import { Invitation } from './invitations.ts';
import { Partner, PartnerGroup } from './partners.ts';

// CR-090, Q-1035 (WP-807, REQ-SEC-015): the GraphQL surface of partner-scoped memberships. A
// scope names partners and partner groups; the API expands the groups at authentication.

/** A stored scope with the tenant it belongs to, whose partners the fields read. */
interface ScopeShape {
  tenantId: string;
  partnerIds: string[];
  partnerGroupIds: string[];
}

const MembershipScope = builder.objectRef<ScopeShape>('MembershipScope').implement({
  fields: (t) => ({
    partners: t.field({
      type: [Partner],
      resolve: (s, _, ctx) =>
        inRequestTenant(ctx, s) ? loadAll(ctx.loaders.partner, s.partnerIds) : [],
    }),
    partnerGroups: t.field({
      type: [PartnerGroup],
      resolve: (s, _, ctx) =>
        inRequestTenant(ctx, s) ? loadAll(ctx.loaders.partnerGroup, s.partnerGroupIds) : [],
    }),
  }),
});

/**
 * Q-1042: the records of a scope are read in the request's tenant only, so `me` lists the
 * partners of the chosen tenant's scope and empty lists for a scoped membership elsewhere.
 * A partner or group deleted since, or hidden by the reader's own scope, is left out.
 */
const inRequestTenant = (ctx: SpurContext, s: ScopeShape) => s.tenantId === ctx.principal.tenantId;

const shapeOf = (tenantId: string, scope: MembershipScopeRec | null | undefined) =>
  scope == null ? null : { tenantId, ...normalizeScope(scope) };

builder.objectField(Membership, 'scope', (t) =>
  t.field({
    type: MembershipScope,
    nullable: true,
    description: 'Null for the whole tenant (REQ-SEC-015).',
    resolve: (m) => shapeOf(m.tenantId, m.scope),
  }),
);

builder.objectField(Invitation, 'scope', (t) =>
  t.field({
    type: MembershipScope,
    nullable: true,
    resolve: (i) => shapeOf(i.tenantId, i.scope),
  }),
);

builder.mutationField('setMemberScope', (t) =>
  t.field({
    description: 'Admin. Null scope = whole tenant. Refused for Admin and Developer roles.',
    authScopes: { admin: true },
    type: MembershipPayload,
    args: {
      userId: t.arg.id({ required: true }),
      scope: t.arg({ type: MembershipScopeInput }),
    },
    resolve: async (_, args, ctx) => {
      let scope: MembershipScopeRec | null = null;
      if (args.scope != null) {
        const v = validate(membershipScopeInput, args.scope, ['scope']);
        if (!v.ok) return failed('membership', v.errors);
        // The role is checked by the source under the membership's row lock.
        const errors = await scopeErrors(ctx, v.value, null);
        if (errors.length > 0) return failed('membership', errors);
        scope = v.value;
      }
      try {
        const membership = await ctx.sources.admin.setMemberScope(args.userId, scope, auditIn(ctx));
        // As setRole (SPEC-Q-213): only an existing membership; another tenant's is unknown.
        if (membership === null) throw notFound('Member', args.userId);
        return done('membership', membership);
      } catch (error) {
        if (!isSpurError(error) || error.code !== 'CONFIG_INVALID') throw error;
        return failed('membership', [
          { field: ['scope'], code: error.code, message: error.message },
        ]);
      }
    },
  }),
);
