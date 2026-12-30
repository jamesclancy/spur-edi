import { isSpurError, ROLES, type Role } from '@spur/domain';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  isScopedRole,
  keysetConnection,
  normalizeScope,
  SCOPE_ROLE_MESSAGE,
} from '../admin-helpers.ts';
import { builder, hasRole, type SpurContext } from '../builder.ts';
import { BUNDLE_DOWNLOAD_TTL_SECONDS, bundleDownloadAudit } from '../bundles.ts';
import { apiError, mcpSettingChangeRefused } from '../errors.ts';
import type {
  ApiKeyRec,
  AuditEventRec,
  ConfigBundleRec,
  ConfigChangeRec,
  ConfigDiffRec,
  MembershipRec,
  MembershipScopeRec,
  TenantRec,
  UserRec,
} from '../records.ts';
import { type RecordAudit, userOrNull } from '../sources/index.ts';
import { resolveUploadKey } from '../uploads.ts';
import {
  connectionOf,
  DEFAULT_PAGE_SIZE,
  DeletePayload,
  done,
  failed,
  idSchema,
  MAX_PAGE_SIZE,
  notFound,
  pageArgs,
  payloadOf,
  RoleEnum,
  UserError,
  type UserErrorShape,
  validate,
  vocabEnum,
} from './common.ts';
import { RunPayload } from './runs.ts';

/** The UserError message of an apply whose diff changed since the preview. */
const STALE_IMPORT = 'The configuration changed since the preview; preview again';

const throwNotFound = (what: string, id: string): never => {
  throw notFound(what, id);
};

const ConfigChangeActionEnum = vocabEnum('ConfigChangeAction', ['create', 'update', 'delete']);

export const User = builder.objectRef<UserRec>('User').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    email: t.exposeString('email'),
    name: t.exposeString('name', { nullable: true }),
  }),
});

const Tenant = builder.objectRef<TenantRec>('Tenant').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    slug: t.exposeString('slug'),
    name: t.exposeString('name'),
    mfaRequired: t.boolean({
      description: 'True when every user of this tenant must sign in with MFA (REQ-SEC-002).',
      resolve: (tenant, _, ctx) => ctx.sources.identity.mfaRequired(tenant.id),
    }),
    mcpPayloadAccess: t.boolean({
      description:
        'True when the MCP server may return payload content (trees, file contents, parse results) to\nOperators and above in this tenant. Off by default (Q-957).',
      resolve: (tenant, _, ctx) => ctx.sources.identity.mcpPayloadAccess(tenant.id),
    }),
  }),
});

export const Membership = builder.objectRef<MembershipRec>('Membership').implement({
  fields: (t) => ({
    tenant: t.field({
      type: Tenant,
      resolve: async (m, _, ctx) =>
        (await ctx.loaders.tenant.load(m.tenantId)) ?? throwNotFound('Tenant', m.tenantId),
    }),
    user: t.field({
      type: User,
      resolve: async (m, _, ctx) =>
        (await ctx.loaders.user.load(m.userId)) ?? throwNotFound('User', m.userId),
    }),
    role: t.expose('role', { type: RoleEnum }),
  }),
});

const Me = builder.objectRef<{ userId: string }>('Me').implement({
  fields: (t) => ({
    user: t.field({
      type: User,
      resolve: async (m, _, ctx) =>
        (await ctx.loaders.user.load(m.userId)) ?? throwNotFound('User', m.userId),
    }),
    memberships: t.field({
      type: [Membership],
      // Q-070: every tenant of the caller, read before a tenant is chosen.
      resolve: (m, _, ctx) => ctx.sources.identity.membershipsOfUser(m.userId),
    }),
    // CR-115: from the request's own principal only, never a source or an argument.
    role: t.field({
      type: RoleEnum,
      nullable: true,
      description:
        "The caller's effective role in the tenant of this request: the role the API checks it " +
        "against (section 15). For an API key, the key's own role, the lower of its highest role " +
        "scope and its creator's role (Q-071), which can be lower than its creator's role in " +
        '`memberships`. Null until a tenant is chosen (Q-070).',
      resolve: (_, __, ctx) => (ctx.principal.tenantId === null ? null : ctx.principal.role),
    }),
  }),
});

const ApiKey = builder.objectRef<ApiKeyRec>('ApiKey').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    name: t.exposeString('name'),
    scopes: t.exposeStringList('scopes'),
    createdBy: t.field({
      type: User,
      nullable: true,
      resolve: (k, _, ctx) => userOrNull(ctx, k.createdById),
    }),
    lastUsedAt: t.expose('lastUsedAt', { type: 'DateTime', nullable: true }),
    revokedAt: t.expose('revokedAt', { type: 'DateTime', nullable: true }),
  }),
});

const ApiKeySecret = builder
  .objectRef<{ apiKey: ApiKeyRec | null; secret: string | null; errors: UserErrorShape[] }>(
    'ApiKeySecret',
  )
  .implement({
    description: 'A new API key. The secret is shown only in this response (REQ-SEC-005).',
    fields: (t) => ({
      apiKey: t.expose('apiKey', { type: ApiKey, nullable: true }),
      secret: t.exposeString('secret', { nullable: true }),
      errors: t.expose('errors', { type: [UserError] }),
    }),
  });

const AuditEvent = builder.objectRef<AuditEventRec>('AuditEvent').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    actor: t.field({
      type: User,
      nullable: true,
      resolve: (e, _, ctx) => userOrNull(ctx, e.actorId),
    }),
    action: t.exposeString('action'),
    entityType: t.exposeString('entityType'),
    entityId: t.exposeID('entityId', { nullable: true }),
    before: t.expose('before', { type: 'JSON', nullable: true }),
    after: t.expose('after', { type: 'JSON', nullable: true }),
    at: t.expose('at', { type: 'DateTime' }),
  }),
});

const AuditFilter = builder.inputType('AuditFilter', {
  fields: (t) => ({
    entityType: t.string(),
    entityId: t.id(),
    actorId: t.id(),
    action: t.string(),
    from: t.field({ type: 'DateTime' }),
    to: t.field({ type: 'DateTime' }),
  }),
});

const ConfigBundle = builder.objectRef<ConfigBundleRec>('ConfigBundle').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    version: t.exposeInt('version'),
    manifest: t.expose('manifest', { type: 'JSON' }),
    sourceEnv: t.exposeString('sourceEnv', { nullable: true }),
    createdBy: t.field({
      type: User,
      nullable: true,
      resolve: (b, _, ctx) => userOrNull(ctx, b.createdById),
    }),
    createdAt: t.expose('createdAt', { type: 'DateTime' }),
    downloadUrl: t.string({
      authScopes: { admin: true },
      // Presigned for 300 seconds; every call is audited (REQ-API-005, REQ-SEC-008).
      resolve: async (b, _, ctx) => {
        const url = await ctx.sources.bundles.downloadUrl(b, BUNDLE_DOWNLOAD_TTL_SECONDS);
        await ctx.audit.record(bundleDownloadAudit(b));
        return url;
      },
    }),
  }),
});

const ConfigScopeInput = builder.inputType('ConfigScopeInput', {
  fields: (t) => ({
    all: t.boolean(),
    partnerIds: t.idList(),
    channelIds: t.idList(),
    routeIds: t.idList(),
    ruleIds: t.idList(),
    grammarIds: t.idList(),
    mappingIds: t.idList(),
    codeListIds: t.idList(),
  }),
});

const ConfigChange = builder.objectRef<ConfigChangeRec>('ConfigChange').implement({
  fields: (t) => ({
    entityType: t.exposeString('entityType'),
    code: t.exposeString('code'),
    action: t.expose('action', { type: ConfigChangeActionEnum }),
    before: t.expose('before', { type: 'JSON', nullable: true }),
    after: t.expose('after', { type: 'JSON', nullable: true }),
  }),
});

const ConfigDiff = builder.objectRef<ConfigDiffRec>('ConfigDiff').implement({
  fields: (t) => ({
    diffHash: t.exposeString('diffHash'),
    changes: t.expose('changes', { type: [ConfigChange] }),
  }),
});

export const MembershipPayload = payloadOf('MembershipPayload', 'membership', Membership);

/** CR-090: the partners and partner groups of a scope, as `setMemberScope` and `inviteUser` take them. */
export const MembershipScopeInput = builder.inputType('MembershipScopeInput', {
  fields: (t) => ({
    partnerIds: t.idList(),
    partnerGroupIds: t.idList(),
  }),
});

/** CR-090 open point 3: the most partners a scope may reach with groups expanded. */
export const MAX_SCOPE_PARTNERS = 500;

const scopeIdList = z.array(idSchema).max(MAX_SCOPE_PARTNERS).nullish();
/** `MembershipScopeInput`: UUIDs, stored lower-cased and once each, at least one id in all. */
export const membershipScopeInput = z
  .object({ partnerIds: scopeIdList, partnerGroupIds: scopeIdList })
  .transform((s) =>
    normalizeScope({ partnerIds: s.partnerIds ?? [], partnerGroupIds: s.partnerGroupIds ?? [] }),
  )
  .refine((s) => s.partnerIds.length + s.partnerGroupIds.length > 0, {
    error: 'Name at least one partner or partner group',
  });

/**
 * The UserErrors of a scope for `role` (CR-090): only an operator or viewer can be scoped, every
 * id must name a partner or group of the tenant (another tenant's id reads as unknown,
 * REQ-SEC-001), and the scope must reach between 1 and 500 partners.
 */
export async function scopeErrors(
  ctx: SpurContext,
  scope: MembershipScopeRec,
  role: Role | null,
): Promise<UserErrorShape[]> {
  if (role !== null && !isScopedRole(role)) {
    return [{ field: ['scope'], code: 'CONFIG_INVALID', message: SCOPE_ROLE_MESSAGE }];
  }
  const check = await ctx.sources.admin.checkScope(scope);
  const errors: UserErrorShape[] = [];
  for (const [field, ids] of [
    ['partnerIds', check.unknownPartnerIds],
    ['partnerGroupIds', check.unknownGroupIds],
  ] as const) {
    if (ids.length > 0) {
      errors.push({
        field: ['scope', field],
        code: 'NOT_FOUND',
        message: `Not found: ${ids.join(', ')}`,
      });
    }
  }
  if (errors.length > 0) return errors;
  if (check.partners === 0 || check.partners > MAX_SCOPE_PARTNERS) {
    const message =
      check.partners === 0
        ? 'The scope reaches no partner'
        : `A scope may reach at most ${MAX_SCOPE_PARTNERS} partners`;
    return [{ field: ['scope'], code: 'CONFIG_INVALID', message }];
  }
  return [];
}
const ConfigBundlePayload = payloadOf('ConfigBundlePayload', 'bundle', ConfigBundle);
const TenantPayload = payloadOf('TenantPayload', 'tenant', Tenant);

/** CR-041 open point 3: turning MFA on from a session without MFA would lock the caller out. */
export const MFA_LOCKOUT_MESSAGE =
  'Sign in with multi-factor authentication before requiring it for the tenant';

const scopeIds = z
  .array(idSchema)
  .nullish()
  .transform((ids) => [...new Set(ids ?? [])]);
/** `ConfigScopeInput`: `all`, or at least one id; lists are UUIDs, deduplicated. */
const exportScopeInput = z
  .object({
    all: z
      .boolean()
      .nullish()
      .transform((all) => all === true),
    partnerIds: scopeIds,
    channelIds: scopeIds,
    routeIds: scopeIds,
    ruleIds: scopeIds,
    grammarIds: scopeIds,
    mappingIds: scopeIds,
    codeListIds: scopeIds,
  })
  .refine((s) => s.all || Object.values(s).some((v) => Array.isArray(v) && v.length > 0), {
    error: 'Choose all or at least one entity',
  });

const uploadKeyError = (key: string): UserErrorShape[] =>
  key.trim() === ''
    ? [{ field: ['uploadKey'], code: 'CONFIG_INVALID', message: 'Must not be empty' }]
    : [];

const NOT_A_BUNDLE_KEY = 'Not an upload key of this tenant and purpose';
const IMPORT_NOT_PUBLISHED =
  'The configuration was imported but its snapshot was not published; preview and apply again to publish it';
/**
 * The config-bundle staging key, or null when it is another tenant's, another purpose's or
 * malformed (REQ-SEC-001, SPEC-Q-138: one answer for every case).
 */
function configUploadKey(ctx: Pick<SpurContext, 'principal'>, key: string): string | null {
  try {
    return resolveUploadKey(ctx, key, 'config_bundle');
  } catch (error) {
    if (isSpurError(error) && error.code === 'FIELD_INVALID') return null;
    throw error;
  }
}

/**
 * Adds or changes a membership. A change that would leave the tenant without an admin is
 * refused by the source, which writes nothing (Q-833 follow-up); it comes back as a UserError.
 */
export async function changeMembership(
  ctx: SpurContext,
  userId: string,
  role: Role,
  options: { requireMember: boolean; action: string; scope?: MembershipScopeRec | null },
): Promise<{ value: MembershipRec | null } | { membership: null; errors: UserErrorShape[] }> {
  try {
    return { value: await ctx.sources.admin.setMembership(userId, role, options, auditIn(ctx)) };
  } catch (error) {
    if (!isSpurError(error) || error.code !== 'CONFIG_INVALID') throw error;
    return failed('membership', [{ field: ['role'], code: error.code, message: error.message }]);
  }
}

builder.queryFields((t) => ({
  me: t.field({
    type: Me,
    // Q-070: `me` works before a tenant is chosen, so it skips the Query type's viewer scope.
    skipTypeScopes: true,
    authScopes: { authenticated: true },
    resolve: (_, __, ctx) => ({ userId: ctx.principal.userId }),
  }),
  auditEvents: t.field({
    authScopes: { admin: true },
    type: connectionOf(AuditEvent),
    args: { filter: t.arg({ type: AuditFilter }), ...pageArgs() },
    resolve: async (_, { filter, first, after }, ctx) => {
      const f = filter ?? {};
      for (const field of ['entityId', 'actorId'] as const) {
        if (f[field] != null && !idSchema.safeParse(f[field]).success) {
          throw apiError('BAD_USER_INPUT', `${field} must be a UUID`);
        }
      }
      if (f.from != null && f.to != null && f.from > f.to) {
        throw apiError('BAD_USER_INPUT', 'from must not be after to');
      }
      const page = await ctx.sources.admin.auditEvents(
        f,
        pageSize(first),
        after == null ? null : auditCursor(after),
      );
      return keysetConnection(page, (e) => encodeCursor([e.at, e.id]));
    },
  }),
  members: t.field({
    authScopes: { admin: true },
    type: connectionOf(Membership),
    description: "Members of the caller's tenant.",
    args: pageArgs(),
    resolve: async (_, { first, after }, ctx) => {
      const page = await ctx.sources.admin.members(
        pageSize(first),
        after == null ? null : memberCursor(after),
      );
      return keysetConnection(page, (m) => encodeCursor([m.userId]));
    },
  }),
  apiKeys: t.field({
    authScopes: { admin: true },
    type: [ApiKey],
    resolve: (_, __, ctx) => ctx.sources.admin.apiKeys(),
  }),
  configBundles: t.field({
    authScopes: { admin: true },
    type: [ConfigBundle],
    resolve: (_, __, ctx) => ctx.sources.bundles.list(),
  }),
}));

builder.mutationFields((t) => ({
  exportConfig: t.field({
    authScopes: { admin: true },
    type: ConfigBundlePayload,
    args: { scope: t.arg({ type: ConfigScopeInput, required: true }) },
    resolve: async (_, { scope }, ctx) => {
      const v = validate(exportScopeInput, scope, ['scope']);
      if (!v.ok) return failed('bundle', v.errors);
      const result = await ctx.sources.bundles.exportConfig(
        v.value,
        ctx.principal.userId,
        auditIn(ctx),
      );
      if ('missing' in result) {
        // REQ-SEC-001: an id of another tenant is reported like one that does not exist.
        return failed(
          'bundle',
          result.missing.map(({ field, ids }) => ({
            field: ['scope', field],
            code: 'NOT_FOUND',
            message: `Not found: ${ids.join(', ')}`,
          })),
        );
      }
      return done('bundle', result.bundle);
    },
  }),
  previewConfigImport: t.field({
    authScopes: { admin: true },
    type: ConfigDiff,
    args: { uploadKey: t.arg.string({ required: true }) },
    resolve: async (_, { uploadKey }, ctx) => {
      const key = configUploadKey(ctx, uploadKey);
      if (key === null) throw apiError('BAD_USER_INPUT', NOT_A_BUNDLE_KEY);
      const result = await ctx.sources.bundles.previewImport(key);
      // SPEC-Q-217 (point 5): ConfigDiff has no errors field, so a bad bundle is BAD_USER_INPUT.
      // A tie the import would cause keeps its own code as `reason` (Q-262).
      if ('invalid' in result) {
        const error = apiError('BAD_USER_INPUT', result.invalid);
        if (result.code !== undefined) error.extensions.reason = result.code;
        throw error;
      }
      return result;
    },
  }),
  applyConfigImport: t.field({
    authScopes: { admin: true },
    type: RunPayload,
    args: {
      uploadKey: t.arg.string({ required: true }),
      expectedDiffHash: t.arg.string({ required: true }),
    },
    resolve: async (_, { uploadKey, expectedDiffHash }, ctx) => {
      const errors = uploadKeyError(uploadKey);
      if (errors.length > 0) return failed('run', errors);
      const key = configUploadKey(ctx, uploadKey);
      if (key === null) {
        return failed('run', [
          { field: ['uploadKey'], code: 'FIELD_INVALID', message: NOT_A_BUNDLE_KEY },
        ]);
      }
      const result = await ctx.sources.bundles.applyImport(
        key,
        expectedDiffHash,
        ctx.principal.userId,
        auditIn(ctx),
      );
      // SPEC-Q-217 (point 5): the same faults as a CONFIG_INVALID UserError on uploadKey.
      if ('invalid' in result) {
        return failed('run', [
          {
            field: ['uploadKey'],
            code: result.code ?? 'CONFIG_INVALID',
            message: result.invalid,
          },
        ]);
      }
      if ('stale' in result) {
        return failed('run', [
          {
            field: ['expectedDiffHash'],
            code: 'CONFLICT',
            message:
              result.rolledBack === undefined
                ? STALE_IMPORT
                : `${STALE_IMPORT}; ${result.rolledBack}`,
          },
        ]);
      }
      if (!result.published) {
        // SPEC-Q-217 (point 6): applied and audited, but the snapshot publish failed.
        return {
          run: result.run,
          errors: [
            {
              field: ['uploadKey'],
              code: 'INTERNAL',
              message: IMPORT_NOT_PUBLISHED,
            },
          ],
        };
      }
      return done('run', result.run);
    },
  }),
  setRole: t.field({
    authScopes: { admin: true },
    type: MembershipPayload,
    args: { userId: t.arg.id({ required: true }), role: t.arg({ type: RoleEnum, required: true }) },
    resolve: async (_, { userId, role }, ctx) => {
      const membership = await changeMembership(ctx, userId, role, {
        requireMember: true,
        action: 'setRole',
      });
      if ('errors' in membership) return membership;
      // SPEC-Q-213: setRole changes an existing membership only; adding one is inviteUser.
      if (membership.value === null) throw notFound('Member', userId);
      return done('membership', membership.value);
    },
  }),
  removeMember: t.field({
    description:
      "Admin. Refused for the last admin. The user's API keys in this tenant stop working (Q-071).",
    authScopes: { admin: true },
    type: DeletePayload,
    args: { userId: t.arg.id({ required: true }) },
    resolve: async (_, { userId }, ctx) => {
      let removed: MembershipRec | null;
      try {
        removed = await ctx.sources.admin.removeMember(userId, auditIn(ctx));
      } catch (error) {
        // #359: the last admin stays; the refusal is a UserError, as for setRole.
        if (!isSpurError(error) || error.code !== 'CONFIG_INVALID') throw error;
        return {
          deletedId: null,
          errors: [{ field: ['userId'], code: error.code, message: error.message }],
        };
      }
      if (removed === null) throw notFound('Member', userId);
      return { deletedId: userId, errors: [] };
    },
  }),
  createApiKey: t.field({
    authScopes: { admin: true },
    type: ApiKeySecret,
    args: { name: t.arg.string({ required: true }), scopes: t.arg.stringList({ required: true }) },
    resolve: async (_, { name, scopes }, ctx) => {
      const v = validate(apiKeyInput(ctx.principal.role), { name, scopes }, []);
      if (!v.ok) return { apiKey: null, secret: null, errors: v.errors };
      const created = await ctx.sources.admin.createApiKey(
        { name: v.value.name, scopes: v.value.scopes, createdById: ctx.principal.userId },
        auditIn(ctx),
      );
      return { ...created, errors: [] };
    },
  }),
  setTenantMfaRequired: t.field({
    description: "Admin only. Turns the tenant's MFA requirement on or off (REQ-SEC-002).",
    authScopes: { admin: true },
    type: TenantPayload,
    args: { required: t.arg.boolean({ required: true }) },
    resolve: async (_, { required }, ctx) => {
      // CR-041 open point 3: only a session that used MFA may require it (an API key never has).
      if (required && ctx.principal.mfa !== true) {
        return failed('tenant', [
          { field: ['required'], code: 'MFA_REQUIRED', message: MFA_LOCKOUT_MESSAGE },
        ]);
      }
      return done('tenant', await ctx.sources.admin.setTenantMfaRequired(required, auditIn(ctx)));
    },
  }),
  setTenantMcpPayloadAccess: t.field({
    description:
      'Admin only. Turns MCP payload access on or off; audited with before and after values.',
    // CR-094, section 15 "Turn on MCP payload access for the tenant": Admin only.
    authScopes: { admin: true },
    type: TenantPayload,
    args: { enabled: t.arg.boolean({ required: true }) },
    resolve: async (_, { enabled }, ctx) => {
      // Q-957, CR-094: only a person, through the console's warning, changes the setting; an MCP
      // request never does, however it was recognised, so an assistant cannot grant itself access.
      if (ctx.mcp != null) throw mcpSettingChangeRefused();
      return done(
        'tenant',
        await ctx.sources.admin.setTenantMcpPayloadAccess(enabled, auditIn(ctx)),
      );
    },
  }),
  revokeApiKey: t.field({
    authScopes: { admin: true },
    type: DeletePayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      const key = await ctx.sources.admin.revokeApiKey(id, auditIn(ctx));
      if (key === null) throw notFound('ApiKey', id);
      return { deletedId: id, errors: [] };
    },
  }),
}));

/** `record` for a source: the audit row joins the source's transaction (REQ-API-008). */
export const auditIn =
  (ctx: SpurContext): RecordAudit =>
  (entry, tx) =>
    ctx.audit.record(entry, tx === undefined ? {} : { tx });

const badCursor = () => apiError('BAD_USER_INPUT', 'Unknown cursor');
const isoTime = z.iso.datetime();

/**
 * The position in an `auditEvents` cursor. Q-075 point 2: a cursor that does not hold an ISO
 * time and a UUID is BAD_USER_INPUT, checked before any query.
 */
function auditCursor(after: string): { at: string; id: string } {
  const parts = decodeCursor(after, 2);
  const [at, id] = parts ?? [];
  if (!isoTime.safeParse(at).success || !idSchema.safeParse(id).success) throw badCursor();
  return { at: at as string, id: id as string };
}

/** The user id in a `members` cursor; BAD_USER_INPUT unless it is a UUID (Q-075 point 2). */
function memberCursor(after: string): string {
  const id = decodeCursor(after, 1)?.[0];
  if (!idSchema.safeParse(id).success) throw badCursor();
  return id as string;
}

/** `first` with the REQ-API-002 default of 50 and maximum of 200. */
export const pageSize = (first: number | null | undefined) =>
  Math.min(first ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

/**
 * `createApiKey` input (Q-071): scopes are role names, at least one, none above the creator's
 * own role.
 */
const apiKeyInput = (creatorRole: Role | null) =>
  z.object({
    name: z.string().trim().min(1, 'Must not be empty').max(200),
    scopes: z
      .array(z.enum(ROLES, { error: `Each scope must be one of ${ROLES.join(', ')}` }))
      .min(1, 'Give at least one scope')
      .transform((list) => [...new Set(list)])
      .refine((list) => list.every((r) => hasRole(creatorRole, r)), {
        error: 'A scope must not be above your own role',
      }),
  });
