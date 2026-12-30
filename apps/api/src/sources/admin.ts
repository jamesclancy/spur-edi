import {
  type ApiKeyRow,
  type ApiKeysRepository,
  type AuditRepository,
  type Database,
  generateApiKeyFor,
  hashApiKey,
  type MembersRepository,
  withTenant,
} from '@spur/db';
import { newId } from '@spur/domain';
import {
  type AdminSource,
  type ApiKeyRec,
  apiKeyCreatedAudit,
  apiKeyRevokedAudit,
  forbidden,
  type MembershipRec,
  memberRemovedAudit,
  memberScopeAudit,
  membershipAudit,
} from '@spur/graphql';
import type { Clock } from '@spur/ports';
import { setTenantMcpPayloadAccess, setTenantMfaRequired } from './tenant-settings.ts';

export interface AdminRepositories {
  db: Database;
  members: MembersRepository;
  apiKeys: ApiKeysRepository;
  audit: AuditRepository;
}

const toKey = (row: ApiKeyRow): ApiKeyRec => ({
  id: row.id,
  name: row.name,
  scopes: row.scopes,
  createdById: row.createdBy,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
});

/**
 * The admin area over Postgres for one request's tenant (WP-505). Every call runs in a
 * `withTenant` transaction, so row-level security keeps it to that tenant (REQ-SEC-001); each
 * mutation writes its audit row in the same transaction (REQ-API-008).
 */
export function databaseAdminSource(
  repos: AdminRepositories,
  tenantId: string | null,
  clock: Clock,
): AdminSource {
  const { db, members, apiKeys, audit } = repos;
  const tenant = () => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
  const inTenant = async <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
    withTenant(db, tenant(), fn);
  const membership = (
    userId: string,
    role: MembershipRec['role'],
    scope: MembershipRec['scope'] = null,
  ): MembershipRec => ({ tenantId: tenant(), userId, role, scope: scope ?? null });

  return {
    getApiKeys: (ids) =>
      inTenant(async (tx) => {
        const found = new Map((await apiKeys.list(tx)).map((k) => [k.id, toKey(k)]));
        return ids.map((id) => found.get(id) ?? null);
      }),
    members: (first, after) =>
      inTenant(async (tx) => {
        const page = await members.list(tx, first, after);
        return {
          items: page.items.map((m) => membership(m.userId, m.role, m.scope)),
          hasNextPage: page.hasNextPage,
        };
      }),
    setMembership: (userId, role, { requireMember, action, scope }, record) =>
      inTenant(async (tx) => {
        const before = await members.get(tx, userId);
        if (before === null && requireMember) return null;
        await members.upsert(tx, tenant(), {
          userId,
          role,
          ...(scope === undefined ? {} : { scope }),
        });
        await record(membershipAudit(action, userId, before?.role ?? null, role, scope), tx);
        return membership(userId, role, (await members.get(tx, userId))?.scope);
      }),
    setMemberScope: (userId, scope, record) =>
      inTenant(async (tx) => {
        // CR-090: the row is locked and the role checked by the repository, which refuses an
        // Admin or Developer membership with CONFIG_INVALID before writing.
        const before = await members.setScope(tx, tenant(), userId, scope);
        if (before === null) return null;
        const after = await members.get(tx, userId);
        if (after === null) return null;
        const rec = membership(userId, after.role, after.scope);
        await record(memberScopeAudit(membership(userId, before.role, before.scope), rec), tx);
        return rec;
      }),
    checkScope: (scope) => inTenant((tx) => members.checkScope(tx, scope)),
    removeMember: (userId, record) =>
      inTenant(async (tx) => {
        // WP-803, WP-841: the delete, the key revocations and their audit rows commit together;
        // a refusal or a not-found answer writes none of them.
        const before = await members.remove(tx, tenant(), userId);
        if (before === null) return null;
        await record(memberRemovedAudit(userId, before.role), tx);
        // WP-841: the member's keys in this tenant are revoked with the removal, so re-adding
        // them never brings a key back; each revocation is audited as a manual one is.
        for (const key of await apiKeys.revokeByCreator(tx, tenant(), userId, clock.now())) {
          await record(apiKeyRevokedAudit(toKey(key.before), toKey(key.after)), tx);
        }
        return membership(userId, before.role);
      }),
    userIdsByEmail: (email) => members.userIdsByEmail(email),
    apiKeys: () => inTenant(async (tx) => (await apiKeys.list(tx)).map(toKey)),
    createApiKey: ({ name, scopes, createdById }, record) =>
      inTenant(async (tx) => {
        // WP-841b: lock the creator's membership before anything else, so a key never outlives
        // it. If this create locks first, a concurrent removal waits for it to commit, then
        // revokes the new key. If the removal locks first, this waits, finds no membership and
        // refuses, with no key, secret or audit entry.
        if ((await members.lockMember(tx, tenant(), createdById)) === null) {
          // Q-1023: FORBIDDEN, as auth.ts answers a request for a tenant the user has not joined.
          throw forbidden('You are not a member of this tenant');
        }
        const id = newId(clock);
        // REQ-SEC-005: a random 32-byte key; only its salted hash is stored.
        const secret = generateApiKeyFor(id);
        const row = await apiKeys.insert(tx, {
          id,
          tenantId: tenant(),
          name,
          keyHash: hashApiKey(secret),
          scopes,
          createdBy: createdById,
        });
        const apiKey = toKey(row);
        await record(apiKeyCreatedAudit(apiKey), tx);
        return { apiKey, secret };
      }),
    revokeApiKey: (id, record) =>
      inTenant(async (tx) => {
        const before = await apiKeys.get(tx, id);
        if (before === null) return null;
        if (before.revokedAt !== null) return toKey(before);
        const after = await apiKeys.revoke(tx, id, clock.now());
        if (after === null) return null;
        await record(apiKeyRevokedAudit(toKey(before), toKey(after)), tx);
        return toKey(after);
      }),
    setTenantMfaRequired: (required, record) =>
      setTenantMfaRequired(db, tenant(), required, record),
    setTenantMcpPayloadAccess: (enabled, record) =>
      setTenantMcpPayloadAccess(db, tenant(), enabled, record),
    async auditEvents(filter, first, after) {
      const page = await audit.list(
        tenant(),
        {
          entityType: filter.entityType ?? null,
          entityId: filter.entityId ?? null,
          actorId: filter.actorId ?? null,
          action: filter.action ?? null,
          from: filter.from == null ? null : new Date(filter.from),
          to: filter.to == null ? null : new Date(filter.to),
        },
        first,
        after === null ? null : { at: new Date(after.at), id: after.id },
      );
      return {
        items: page.items.map((e) => ({
          id: e.id,
          actorId: e.actorId,
          action: e.action,
          entityType: e.entityType,
          entityId: e.entityId,
          before: e.before,
          after: e.after,
          at: e.at.toISOString(),
        })),
        hasNextPage: page.hasNextPage,
      };
    },
  };
}
