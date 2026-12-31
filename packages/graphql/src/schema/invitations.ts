import { z } from 'zod';
import { builder, type SpurContext } from '../builder.ts';
import { apiError } from '../errors.ts';
import { boundTenantOf, signInDomainOf } from '../identity-providers.ts';
import { INVITATION_NOT_FOUND, invitationTokenSchema } from '../invitations.ts';
import type {
  InvitationPreviewRec,
  InvitationRec,
  MembershipRec,
  MembershipScopeRec,
} from '../records.ts';
import { type InvitationMail, userOrNull } from '../sources/index.ts';
import {
  auditIn,
  changeMembership,
  Membership,
  MembershipScopeInput,
  membershipScopeInput,
  scopeErrors,
  User,
} from './admin.ts';
import {
  DeletePayload,
  idSchema,
  notFound,
  RoleEnum,
  UserError,
  type UserErrorShape,
  validate,
} from './common.ts';

// Email invitations (WP-804, CR-089, REQ-API-017, REQ-SEC-014, Q-965).

export const Invitation = builder.objectRef<InvitationRec>('Invitation').implement({
  // Q-1014 (point 1): `scope` is added with CR-090's MembershipScope type (member-scope.ts).
  fields: (t) => ({
    id: t.exposeID('id'),
    email: t.exposeString('email'),
    role: t.expose('role', { type: RoleEnum }),
    invitedBy: t.field({
      type: User,
      nullable: true,
      resolve: (i, _, ctx) => userOrNull(ctx, i.invitedById),
    }),
    createdAt: t.expose('createdAt', { type: 'DateTime' }),
    expiresAt: t.expose('expiresAt', { type: 'DateTime' }),
  }),
});

interface InvitationPayloadShape {
  invitation: InvitationRec | null;
  membership: MembershipRec | null;
  errors: UserErrorShape[];
}

const InvitationPayload = builder.objectRef<InvitationPayloadShape>('InvitationPayload').implement({
  fields: (t) => ({
    invitation: t.expose('invitation', { type: Invitation, nullable: true }),
    membership: t.expose('membership', { type: Membership, nullable: true }),
    errors: t.expose('errors', { type: [UserError] }),
  }),
});

const InvitationPreview = builder.objectRef<InvitationPreviewRec>('InvitationPreview').implement({
  fields: (t) => ({
    tenantName: t.exposeString('tenantName'),
    role: t.expose('role', { type: RoleEnum }),
    expiresAt: t.expose('expiresAt', { type: 'DateTime' }),
  }),
});

const emailSchema = z.email().transform((e) => e.toLowerCase());
const invitationFailed = (errors: UserErrorShape[]): InvitationPayloadShape => ({
  invitation: null,
  membership: null,
  errors,
});

/** REQ-SEC-014: one answer for every refused token or user; it never echoes the token. */
const invitationNotFound = () => apiError('NOT_FOUND', INVITATION_NOT_FOUND);

/**
 * The caller's verified email (REQ-SEC-013), or '' when they have none or are an API key: an
 * API key acts for its tenant, never as a person accepting an invitation.
 */
async function verifiedEmail(ctx: SpurContext): Promise<string> {
  if (ctx.principal.kind !== 'user') return '';
  return (await ctx.loaders.user.load(ctx.principal.userId))?.email ?? '';
}

/**
 * WP-810 (REQ-SEC-014, REQ-SEC-016): who may use an invitation. A user of a tenant's provider
 * may use only that tenant's (`onlyTenantId`); a malformed tenant provider name, none at all.
 */
async function invitee(ctx: SpurContext, token: string) {
  const email = await verifiedEmail(ctx);
  const bound = boundTenantOf(ctx.principal.identityProvider);
  if (email === '' || bound === null || !invitationTokenSchema.safeParse(token).success) {
    throw invitationNotFound();
  }
  return { email, ...(bound === undefined ? {} : { onlyTenantId: bound }) };
}

/** The tenant and inviter an email names; the admin's own tenant is always visible to them. */
async function mailOf(ctx: SpurContext): Promise<InvitationMail> {
  const { tenantId, userId } = ctx.principal;
  const [tenant, inviter] = await Promise.all([
    tenantId === null ? null : ctx.loaders.tenant.load(tenantId),
    ctx.loaders.user.load(userId),
  ]);
  return { tenantName: tenant?.name ?? '', inviterName: inviter?.name ?? '' };
}

builder.queryFields((t) => ({
  invitations: t.field({
    description: 'Admin. Pending invitations of the tenant.',
    authScopes: { admin: true },
    type: [Invitation],
    resolve: (_, __, ctx) => ctx.sources.invitations.list(),
  }),
  invitationPreview: t.field({
    description: 'Any signed-in user. Same NOT_FOUND for a wrong, used, revoked or expired token.',
    // Q-070: works before a tenant is chosen, as `me` does.
    skipTypeScopes: true,
    authScopes: { authenticated: true },
    type: InvitationPreview,
    nullable: true,
    args: { token: t.arg.string({ required: true }) },
    resolve: async (_, { token }, ctx) => {
      // Q-1014 (point 2): the preview, like accept, needs the invited verified email.
      const { email, onlyTenantId } = await invitee(ctx, token);
      const preview = await ctx.sources.invitations.preview(token, email, onlyTenantId);
      if (preview === null) throw invitationNotFound();
      return preview;
    },
  }),
}));

builder.mutationFields((t) => ({
  inviteUser: t.field({
    description:
      'Admin. Changed: for an email no verified user has, creates an invitation and emails a link.',
    authScopes: { admin: true },
    type: InvitationPayload,
    args: {
      email: t.arg.string({ required: true }),
      role: t.arg({ type: RoleEnum, required: true }),
      scope: t.arg({ type: MembershipScopeInput }),
    },
    resolve: async (_, { email, role, scope: scopeArg }, ctx) => {
      const v = validate(emailSchema, email.trim(), ['email']);
      if (!v.ok) return invitationFailed(v.errors);
      // CR-090: a scope is checked before anything is written; absent or null is the whole
      // tenant for a new membership, and leaves an existing member's scope unchanged (Q-1042).
      let scope: MembershipScopeRec | undefined;
      if (scopeArg != null) {
        const s = validate(membershipScopeInput, scopeArg, ['scope']);
        if (!s.ok) return invitationFailed(s.errors);
        const errors = await scopeErrors(ctx, s.value, role);
        if (errors.length > 0) return invitationFailed(errors);
        scope = s.value;
      }
      // REQ-SEC-013 (CR-039): stored emails are verified ones; a user without one is stored with
      // '' and never matched, because the input schema refuses ''.
      // WP-810 AC2 (REQ-SEC-016): a domain another tenant's provider holds is matched by no
      // user at once; an invitation goes out, and accepting it checks how the person signed in.
      // Only users of that tenant's own verified domains keep a stored email there (SPEC-Q-1077).
      const holder = await ctx.sources.identityProviders.signInOptions(signInDomainOf(v.value));
      const elsewhere = holder !== null && boundTenantOf(holder) !== ctx.principal.tenantId;
      const ids = elsewhere ? [] : await ctx.sources.admin.userIdsByEmail(v.value);
      // SPEC-Q-213: app_user.email is not unique; several matches are a CONFLICT, not a guess.
      if (ids.length > 1) {
        return invitationFailed([
          {
            field: ['email'],
            code: 'CONFLICT',
            message: 'Several users have this email; ask an operator to resolve it',
          },
        ]);
      }
      const [userId] = ids;
      if (userId !== undefined) {
        const membership = await changeMembership(ctx, userId, role, {
          requireMember: false,
          action: 'inviteUser',
          ...(scope === undefined ? {} : { scope }),
        });
        if ('errors' in membership) return invitationFailed(membership.errors);
        if (membership.value === null) throw notFound('User', userId);
        return { invitation: null, membership: membership.value, errors: [] };
      }
      // CR-089: nobody with this verified email has signed in; invite them by email.
      const created = await ctx.sources.invitations.create(
        {
          email: v.value,
          role,
          scope: scope ?? null,
          invitedById: ctx.principal.userId,
          mail: await mailOf(ctx),
        },
        auditIn(ctx),
      );
      if ('errors' in created) return invitationFailed(created.errors);
      return { invitation: created.ok, membership: null, errors: [] };
    },
  }),
  resendInvitation: t.field({
    description: 'Admin. Sends a new link and voids the old one.',
    authScopes: { admin: true },
    type: InvitationPayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      if (!idSchema.safeParse(id).success) throw notFound('Invitation', id);
      const resent = await ctx.sources.invitations.resend(id, await mailOf(ctx), auditIn(ctx));
      if (resent === null) throw notFound('Invitation', id);
      if ('errors' in resent) return invitationFailed(resent.errors);
      return { invitation: resent.ok, membership: null, errors: [] };
    },
  }),
  revokeInvitation: t.field({
    description: 'Admin.',
    authScopes: { admin: true },
    type: DeletePayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      if (!idSchema.safeParse(id).success) throw notFound('Invitation', id);
      const revoked = await ctx.sources.invitations.revoke(id, auditIn(ctx));
      if (revoked === null) throw notFound('Invitation', id);
      return { deletedId: id, errors: [] };
    },
  }),
  acceptInvitation: t.field({
    description: 'Signed-in user whose verified email equals the invited one (REQ-SEC-014).',
    // The user is not a member of the inviting tenant yet (Q-070).
    skipTypeScopes: true,
    authScopes: { authenticated: true },
    type: InvitationPayload,
    args: { token: t.arg.string({ required: true }) },
    resolve: async (_, { token }, ctx) => {
      const who = await invitee(ctx, token);
      const accepted = await ctx.sources.invitations.accept(
        token,
        { id: ctx.principal.userId, ...who },
        // The tenant comes from the invitation the token names, never from client input.
        (entry, tenantId, tx) => ctx.audit.record(entry, { tenantId, tx }),
      );
      if (accepted === null) throw invitationNotFound();
      // The caller's tenants were read at sign-in, before this membership existed.
      ctx.loaders.tenant.prime(accepted.tenant.id, accepted.tenant);
      return { invitation: accepted.invitation, membership: accepted.membership, errors: [] };
    },
  }),
}));
