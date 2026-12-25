import type { IdentityVerifier } from '@spur/adapters-local';
import {
  apiKeyIdOf,
  type IdentityRepository,
  type UserMembershipRow,
  verifyApiKey,
} from '@spur/db';
import { isSpurError, newId, ROLES, type Role } from '@spur/domain';
import {
  forbidden,
  type IdentitySource,
  type MembershipRec,
  type Principal,
  ROLE_RANK,
  type TenantRec,
  type UserRec,
  unauthenticated,
} from '@spur/graphql';
import type { Clock } from '@spur/ports';

/** Header naming the tenant a user acts in, by slug or id (Q-070). */
export const TENANT_HEADER = 'x-spur-tenant';
export const API_KEY_HEADER = 'x-api-key';

/** The verified caller and the identity area of the data-source seam for this request. */
export interface Session {
  principal: Principal;
  identity: IdentitySource;
}

export interface Authenticator {
  /** Rejects with a GraphQL error: UNAUTHENTICATED, or FORBIDDEN for a tenant not joined. */
  authenticate(headers: Headers): Promise<Session>;
}

export interface AuthDeps {
  verifier: IdentityVerifier;
  repo: IdentityRepository;
  clock: Clock;
}

type Credential = { kind: 'api-key'; key: string } | { kind: 'bearer'; token: string };

function credentialOf(headers: Headers): Credential | null {
  const apiKey = headers.get(API_KEY_HEADER)?.trim();
  if (apiKey) return { kind: 'api-key', key: apiKey };
  const match = /^Bearer\s+(\S+)\s*$/i.exec(headers.get('authorization') ?? '');
  if (!match?.[1]) return null;
  // REQ-API-003: CLI and automation send `Authorization: Bearer spur_...`.
  return match[1].startsWith('spur_')
    ? { kind: 'api-key', key: match[1] }
    : { kind: 'bearer', token: match[1] };
}

/** Q-071: a key acts with the lower of its highest scope and its creator's current role. */
export function effectiveKeyRole(scopes: readonly string[], creatorRole: Role): Role | null {
  const granted = ROLES.filter((r) => scopes.includes(r));
  if (granted.length === 0) return null;
  const highest = granted.reduce((a, b) => (ROLE_RANK[a] >= ROLE_RANK[b] ? a : b));
  return ROLE_RANK[highest] <= ROLE_RANK[creatorRole] ? highest : creatorRole;
}

const toMembership =
  (userId: string) =>
  (m: UserMembershipRow): MembershipRec => ({
    tenantId: m.tenantId,
    userId,
    role: m.role,
  });

/** The identity area over the database, for one verified caller. */
function databaseIdentity(
  repo: IdentityRepository,
  principal: Principal,
  self: UserRec | null,
  memberships: () => Promise<UserMembershipRow[]>,
): IdentitySource {
  return {
    async getUsers(ids) {
      const others = ids.filter((id) => id !== self?.id);
      const tenantId = principal.tenantId;
      const found =
        tenantId === null || others.length === 0 ? [] : await repo.usersByIds(tenantId, others);
      const byId = new Map<string, UserRec>(found.map((u) => [u.id, u]));
      if (self) byId.set(self.id, self);
      return ids.map((id) => byId.get(id) ?? null);
    },
    async getTenants(ids) {
      // The caller sees exactly the tenants they belong to.
      const mine = new Map<string, TenantRec>(
        (await memberships()).map((m) => [
          m.tenantId,
          { id: m.tenantId, slug: m.tenantSlug, name: m.tenantName },
        ]),
      );
      return ids.map((id) => mine.get(id) ?? null);
    },
    async membershipsOfUser(userId) {
      if (userId !== principal.userId) return [];
      return (await memberships()).map(toMembership(userId));
    },
  };
}

const once = <T>(fn: () => Promise<T>): (() => Promise<T>) => {
  let value: Promise<T> | undefined;
  return () => {
    value ??= fn();
    return value;
  };
};

/**
 * Authentication and tenant resolution (REQ-API-003, REQ-SEC-001, REQ-SEC-002, Q-070, Q-071).
 * The tenant comes from the verified identity and the membership table; the tenant header
 * only picks among the caller's own memberships.
 */
export function createAuthenticator({ verifier, repo, clock }: AuthDeps): Authenticator {
  async function fromApiKey(raw: string): Promise<Session> {
    const id = apiKeyIdOf(raw);
    const row = id === null ? null : await repo.apiKeyById(id);
    // R-05: an unknown or revoked key is refused before any hash; all three answers are the same.
    if (row === null || row.revokedAt !== null || !(await verifyApiKey(raw, row.keyHash))) {
      throw unauthenticated();
    }
    const creatorRole = await repo.roleOf(row.tenantId, row.createdBy);
    const role = creatorRole === null ? null : effectiveKeyRole(row.scopes, creatorRole);
    // Q-071: a key whose creator left the tenant, or with no role scope, authenticates nobody.
    if (role === null) throw unauthenticated();
    await repo.touchApiKey(row.tenantId, row.id, clock.now());
    const principal: Principal = {
      kind: 'api-key',
      userId: row.createdBy,
      tenantId: row.tenantId,
      role,
      apiKeyId: row.id,
    };
    // REQ-SEC-001: a key belongs to one tenant, so its session sees only that tenant, never the
    // creator's other memberships.
    const memberships = once(async () =>
      (await repo.membershipsOfUser(row.createdBy)).filter((m) => m.tenantId === row.tenantId),
    );
    return { principal, identity: databaseIdentity(repo, principal, null, memberships) };
  }

  async function fromBearer(token: string, tenantHint: string | null): Promise<Session> {
    let identity: Awaited<ReturnType<IdentityVerifier['verifyIdentity']>>;
    try {
      identity = await verifier.verifyIdentity(token);
    } catch (error) {
      // SPEC-Q-022: the verifier's NOT_FOUND is the authentication failure (Q-075).
      if (isSpurError(error) && error.code === 'NOT_FOUND') throw unauthenticated();
      throw error;
    }
    const email = identity.email ?? '';
    const user = await repo.ensureUser({
      id: newId(clock),
      oidcSubject: identity.subject,
      email,
      name: identity.name ?? email,
    });
    const memberships = await repo.membershipsOfUser(user.id);
    let chosen: UserMembershipRow | null = null;
    if (tenantHint !== null) {
      const hint = tenantHint.toLowerCase();
      chosen = memberships.find((m) => m.tenantSlug === tenantHint || m.tenantId === hint) ?? null;
      if (chosen === null) throw forbidden('You are not a member of this tenant');
    } else if (memberships.length === 1) {
      chosen = memberships[0] ?? null;
    }
    const principal: Principal = {
      kind: 'user',
      userId: user.id,
      tenantId: chosen?.tenantId ?? null,
      role: chosen?.role ?? null,
    };
    const self: UserRec = { id: user.id, email: user.email, name: user.name };
    const all = async () => memberships;
    return { principal, identity: databaseIdentity(repo, principal, self, all) };
  }

  return {
    async authenticate(headers) {
      const credential = credentialOf(headers);
      if (credential === null) throw unauthenticated();
      if (credential.kind === 'api-key') return fromApiKey(credential.key);
      return fromBearer(credential.token, headers.get(TENANT_HEADER)?.trim() || null);
    },
  };
}
