import { createHash, randomBytes } from 'node:crypto';
import { newId, type Role } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import { tenantIdOf } from '../context.ts';
import type {
  ApiKeyRec,
  AuditEventRec,
  ConfigBundleRec,
  MembershipRec,
  TenantRec,
  UserRec,
} from '../records.ts';
import { userOrNull } from '../sources/index.ts';
import {
  connectionOf,
  DeletePayload,
  done,
  failed,
  mustGet,
  notFound,
  page,
  pageArgs,
  payloadOf,
  RoleEnum,
  UserError,
  type UserErrorShape,
  validate,
  vocabEnum,
} from './common.ts';
import { presign, RunPayload, startRun } from './runs.ts';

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
  }),
});

const Membership = builder.objectRef<MembershipRec>('Membership').implement({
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
      resolve: (b, _, ctx) => presign(ctx, `bundles/${b.id}`).url,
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

interface ConfigChangeShape {
  entityType: string;
  code: string;
  action: 'create' | 'update' | 'delete';
  before: unknown;
  after: unknown;
}
const ConfigChange = builder.objectRef<ConfigChangeShape>('ConfigChange').implement({
  fields: (t) => ({
    entityType: t.exposeString('entityType'),
    code: t.exposeString('code'),
    action: t.expose('action', { type: ConfigChangeActionEnum }),
    before: t.expose('before', { type: 'JSON', nullable: true }),
    after: t.expose('after', { type: 'JSON', nullable: true }),
  }),
});

const ConfigDiff = builder
  .objectRef<{ diffHash: string; changes: ConfigChangeShape[] }>('ConfigDiff')
  .implement({
    fields: (t) => ({
      diffHash: t.exposeString('diffHash'),
      changes: t.expose('changes', { type: [ConfigChange] }),
    }),
  });

const MembershipPayload = payloadOf('MembershipPayload', 'membership', Membership);
const ConfigBundlePayload = payloadOf('ConfigBundlePayload', 'bundle', ConfigBundle);

/** The stub's import preview: the same fixed change for every upload key. */
export function previewImport(uploadKey: string) {
  const changes: ConfigChangeShape[] = [
    {
      entityType: 'partner',
      code: 'IMPORTED',
      action: 'create',
      before: null,
      after: { uploadKey },
    },
  ];
  const diffHash = createHash('sha256').update(JSON.stringify(changes)).digest('hex');
  return { diffHash, changes };
}

const emailSchema = z.email();
const uploadKeyError = (key: string): UserErrorShape[] =>
  key.trim() === ''
    ? [{ field: ['uploadKey'], code: 'CONFIG_INVALID', message: 'Must not be empty' }]
    : [];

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
    resolve: (_, { filter: f, ...args }, ctx) => {
      const rows = ctx.data.auditEvents.filter(
        (e) =>
          (f?.entityType == null || e.entityType === f.entityType) &&
          (f?.entityId == null || e.entityId === f.entityId) &&
          (f?.actorId == null || e.actorId === f.actorId) &&
          (f?.action == null || e.action === f.action) &&
          (f?.from == null || e.at >= f.from) &&
          (f?.to == null || e.at <= f.to),
      );
      return page(args, rows);
    },
  }),
  members: t.field({
    authScopes: { admin: true },
    type: connectionOf(Membership),
    description: "Members of the caller's tenant.",
    args: pageArgs(),
    resolve: (_, args, ctx) =>
      page(
        args,
        ctx.world.memberships.filter((m) => m.tenantId === tenantIdOf(ctx)),
      ),
  }),
  apiKeys: t.field({
    authScopes: { admin: true },
    type: [ApiKey],
    resolve: (_, __, ctx) => ctx.data.apiKeys,
  }),
  configBundles: t.field({
    authScopes: { admin: true },
    type: [ConfigBundle],
    resolve: (_, __, ctx) => ctx.data.configBundles,
  }),
}));

builder.mutationFields((t) => ({
  exportConfig: t.field({
    authScopes: { admin: true },
    type: ConfigBundlePayload,
    args: { scope: t.arg({ type: ConfigScopeInput, required: true }) },
    resolve: (_, { scope }, ctx) => {
      const ids = Object.entries(scope).filter(
        ([k, v]) => k !== 'all' && Array.isArray(v) && v.length > 0,
      );
      if (!scope.all && ids.length === 0) {
        return failed('bundle', [
          {
            field: ['scope'],
            code: 'CONFIG_INVALID',
            message: 'Choose all or at least one entity',
          },
        ]);
      }
      const bundle: ConfigBundleRec = {
        id: newId(ctx.clock),
        version: ctx.data.configBundles.length + 1,
        manifest: { formatVersion: 1, entries: [] },
        sourceEnv: 'local',
        createdById: ctx.principal.userId,
        createdAt: ctx.clock.now().toISOString(),
      };
      ctx.data.configBundles.push(bundle);
      return done('bundle', bundle);
    },
  }),
  previewConfigImport: t.field({
    authScopes: { admin: true },
    type: ConfigDiff,
    args: { uploadKey: t.arg.string({ required: true }) },
    resolve: (_, { uploadKey }) => previewImport(uploadKey),
  }),
  applyConfigImport: t.field({
    authScopes: { admin: true },
    type: RunPayload,
    args: {
      uploadKey: t.arg.string({ required: true }),
      expectedDiffHash: t.arg.string({ required: true }),
    },
    resolve: (_, { uploadKey, expectedDiffHash }, ctx) => {
      const errors = uploadKeyError(uploadKey);
      if (errors.length === 0 && previewImport(uploadKey).diffHash !== expectedDiffHash) {
        errors.push({
          field: ['expectedDiffHash'],
          code: 'CONFLICT',
          message: 'The configuration changed since the preview; preview again',
        });
      }
      if (errors.length > 0) return failed('run', errors);
      return startRun(ctx, 'manual', null);
    },
  }),
  inviteUser: t.field({
    authScopes: { admin: true },
    type: MembershipPayload,
    args: {
      email: t.arg.string({ required: true }),
      role: t.arg({ type: RoleEnum, required: true }),
    },
    resolve: (_, { email, role }, ctx) => {
      const v = validate(emailSchema, email, ['email']);
      if (!v.ok) return failed('membership', v.errors);
      let user = ctx.world.users.find((u) => u.email === v.value);
      if (user === undefined) {
        user = { id: newId(ctx.clock), email: v.value, name: null };
        ctx.world.users.push(user);
      }
      return done(
        'membership',
        setMembership(ctx.world.memberships, tenantIdOf(ctx), user.id, role),
      );
    },
  }),
  setRole: t.field({
    authScopes: { admin: true },
    type: MembershipPayload,
    args: { userId: t.arg.id({ required: true }), role: t.arg({ type: RoleEnum, required: true }) },
    resolve: (_, { userId, role }, ctx) => {
      mustGet(ctx.world.users, userId, 'User');
      return done(
        'membership',
        setMembership(ctx.world.memberships, tenantIdOf(ctx), userId, role),
      );
    },
  }),
  createApiKey: t.field({
    authScopes: { admin: true },
    type: ApiKeySecret,
    args: { name: t.arg.string({ required: true }), scopes: t.arg.stringList({ required: true }) },
    resolve: (_, { name, scopes }, ctx) => {
      const v = validate(
        z.object({
          name: z.string().trim().min(1, 'Must not be empty'),
          scopes: z.array(z.string().min(1)),
        }),
        { name, scopes },
        [],
      );
      if (!v.ok) return { apiKey: null, secret: null, errors: v.errors };
      const apiKey: ApiKeyRec = {
        id: newId(ctx.clock),
        ...v.value,
        createdById: ctx.principal.userId,
        lastUsedAt: null,
        revokedAt: null,
      };
      ctx.data.apiKeys.push(apiKey);
      return { apiKey, secret: `spur_${randomBytes(24).toString('base64url')}`, errors: [] };
    },
  }),
  revokeApiKey: t.field({
    authScopes: { admin: true },
    type: DeletePayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => {
      const key = mustGet(ctx.data.apiKeys, id, 'ApiKey');
      key.revokedAt ??= ctx.clock.now().toISOString();
      return { deletedId: id, errors: [] };
    },
  }),
}));

function setMembership(list: MembershipRec[], tenantId: string, userId: string, role: Role) {
  const existing = list.find((m) => m.tenantId === tenantId && m.userId === userId);
  if (existing) {
    existing.role = role;
    return existing;
  }
  const membership = { tenantId, userId, role };
  list.push(membership);
  return membership;
}
