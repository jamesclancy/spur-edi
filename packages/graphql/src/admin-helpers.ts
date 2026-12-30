import { createHash } from 'node:crypto';
import { type Role, SPUR_ID_NAMESPACE } from '@spur/domain';
import type { AuditEntry } from './audit.ts';
import type { ApiKeyRec, MembershipRec, MembershipScopeRec } from './records.ts';
import type { KeysetPage } from './sources/index.ts';

// Shared by the admin resolvers and every AdminSource implementation (WP-505), so the mock and
// the database sources page and audit the same way.

/** `setTenantMfaRequired` (CR-041, REQ-SEC-008): the setting before and after. */
export function tenantMfaAudit(tenantId: string, before: boolean, after: boolean): AuditEntry {
  return {
    action: 'setTenantMfaRequired',
    entityType: 'tenant',
    entityId: tenantId,
    before: { mfaRequired: before },
    after: { mfaRequired: after },
  };
}

/** `setTenantMcpPayloadAccess` (CR-094, REQ-SEC-008): the setting before and after. */
export function tenantMcpPayloadAudit(
  tenantId: string,
  before: boolean,
  after: boolean,
): AuditEntry {
  return {
    action: 'setTenantMcpPayloadAccess',
    entityType: 'tenant',
    entityId: tenantId,
    before: { mcpPayloadAccess: before },
    after: { mcpPayloadAccess: after },
  };
}

/** The audit entry of a membership change (REQ-SEC-008 "role changes"). */
export function membershipAudit(
  action: string,
  userId: string,
  before: Role | null,
  after: Role,
  /** CR-090 (`inviteUser`): the scope stored with the membership, when one was given. */
  scope?: MembershipScopeRec | null,
): AuditEntry {
  return {
    action,
    entityType: 'membership',
    entityId: userId,
    before: before === null ? null : { userId, role: before },
    after: {
      userId,
      role: after,
      ...(scope === undefined ? {} : { scope: scope === null ? null : normalizeScope(scope) }),
    },
  };
}

/** CR-090: the roles a membership scope may restrict; Admins and Developers see every partner. */
export const isScopedRole = (role: Role) => role === 'operator' || role === 'viewer';

/** CR-090: the refusal of a scope for an Admin or Developer membership (`packages/db` too). */
export const SCOPE_ROLE_MESSAGE = 'Only an operator or viewer membership can have a partner scope';

/** A scope as stored: ids lower-cased, each once, in order, both lists present (CR-090). */
export function normalizeScope(scope: MembershipScopeRec): Required<MembershipScopeRec> {
  const ids = (list: readonly string[] | undefined) => [
    ...new Set((list ?? []).map((id) => id.toLowerCase())),
  ];
  return { partnerIds: ids(scope.partnerIds), partnerGroupIds: ids(scope.partnerGroupIds) };
}

/** `setMemberScope` (CR-090, REQ-SEC-008): the membership's role and scope before and after. */
export function memberScopeAudit(before: MembershipRec, after: MembershipRec): AuditEntry {
  const image = (m: MembershipRec) => ({ userId: m.userId, role: m.role, scope: m.scope ?? null });
  return {
    action: 'setMemberScope',
    entityType: 'membership',
    entityId: after.userId,
    before: image(before),
    after: image(after),
  };
}

/** `removeMember` (WP-803, REQ-API-013): the membership as it was; no after image. */
export function memberRemovedAudit(userId: string, before: Role): AuditEntry {
  return {
    action: 'removeMember',
    entityType: 'membership',
    entityId: userId,
    before: { userId, role: before },
    after: null,
  };
}

/** What an audit image keeps of an API key: never the secret or its hash (REQ-SEC-005). */
const keyImage = (k: ApiKeyRec) => ({
  name: k.name,
  scopes: k.scopes,
  revokedAt: k.revokedAt,
});

export function apiKeyCreatedAudit(key: ApiKeyRec): AuditEntry {
  return { action: 'createApiKey', entityType: 'api_key', entityId: key.id, after: keyImage(key) };
}

export function apiKeyRevokedAudit(before: ApiKeyRec, after: ApiKeyRec): AuditEntry {
  return {
    action: 'revokeApiKey',
    entityType: 'api_key',
    entityId: after.id,
    before: keyImage(before),
    after: keyImage(after),
  };
}

/** RFC 4122 UUIDv5 of `name` in `namespace`. */
function uuidV5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex');
  const bytes = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The audit entity id of a counter: counters are keyed by string, `audit_event.entity_id` is a
 * UUID, so it is the UUIDv5 of tenant and key (deterministic, REQ-CON-007).
 */
export function counterEntityId(tenantId: string, key: string): string {
  return uuidV5(`counter|${tenantId.toLowerCase()}|${key}`, SPUR_ID_NAMESPACE);
}

/** Opaque cursor text for a keyset position (REQ-API-002). */
export const encodeCursor = (parts: readonly string[]): string =>
  Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');

/** The parts of a cursor from `encodeCursor`, or null when it is not one of `size` strings. */
export function decodeCursor(cursor: string, size: number): string[] | null {
  try {
    const parts: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Array.isArray(parts) &&
      parts.length === size &&
      parts.every((p) => typeof p === 'string')
      ? parts
      : null;
  } catch {
    return null;
  }
}

/** A Relay connection over one keyset page; there is no backward paging. */
export function keysetConnection<T>(page: KeysetPage<T>, cursorOf: (item: T) => string) {
  const edges = page.items.map((node) => ({ cursor: cursorOf(node), node }));
  return {
    edges,
    pageInfo: {
      hasNextPage: page.hasNextPage,
      hasPreviousPage: false,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges.at(-1)?.cursor ?? null,
    },
  };
}

/**
 * A keyset page of an in-memory list for the mock sources: sorted by `compare`, the items
 * strictly after `isAfter`, at most `first`.
 */
export function keysetSlice<T>(
  items: readonly T[],
  compare: (a: T, b: T) => number,
  first: number,
  isAfter: ((item: T) => boolean) | null,
): KeysetPage<T> {
  const rest = [...items].sort(compare).filter((item) => isAfter === null || isAfter(item));
  return { items: rest.slice(0, first), hasNextPage: rest.length > first };
}
