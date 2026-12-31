import type { IdentityVerifier, Logger, Userinfo, UserinfoClient } from '@spur/adapters-local';
import {
  apiKeyIdOf,
  type IdentityRepository,
  MAX_SCOPE_PARTNERS,
  type MembersRepository,
  type UserMembershipRow,
  verifyApiKey,
} from '@spur/db';
import { isSpurError, newId, ROLES, type Role } from '@spur/domain';
import {
  boundTenantOf,
  forbidden,
  type IdentitySource,
  type MembershipRec,
  mfaRequired,
  type Principal,
  ROLE_RANK,
  signInDomainOf,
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
  /**
   * The OAuth client a verified bearer token was issued to (CR-094); absent for API keys and for
   * tokens that name none. The server treats the MCP app clients' tokens as MCP requests.
   */
  clientId?: string;
}

export interface Authenticator {
  /** Rejects with a GraphQL error: UNAUTHENTICATED, or FORBIDDEN for a tenant not joined. */
  authenticate(headers: Headers): Promise<Session>;
}

/**
 * A tenant's security settings, read from `tenant.settings` at each request: the MFA requirement
 * (CR-041) and MCP payload access (CR-094).
 */
export interface TenantMfaPolicy {
  /** True when the tenant requires MFA. Rejects when it cannot tell, so the request fails. */
  mfaRequired(tenantId: string): Promise<boolean>;
  /** True when the tenant turned on MCP payload access. Rejects when it cannot tell (refused). */
  mcpPayloadAccess(tenantId: string): Promise<boolean>;
}

export interface AuthDeps {
  verifier: IdentityVerifier;
  repo: IdentityRepository;
  clock: Clock;
  /** The identity provider's userinfo, the only source of a user's email (REQ-SEC-013). */
  userinfo: UserinfoClient;
  /** Stores a refreshed email and name (CR-039, migration 0005). */
  profiles: Pick<MembersRepository, 'refreshProfile'>;
  /**
   * CR-041, REQ-SEC-002: refuses a user session without MFA in a tenant that requires it.
   * Required, so no wiring can leave the check out.
   */
  mfaPolicy: TenantMfaPolicy;
  /**
   * CR-091 sign-in discovery: the enabled tenant provider of a verified domain, or null. A
   * tenant provider's user keeps a verified email only for a domain that provider holds
   * (SPEC-Q-1077); without it, such a user has no stored email at all (fail closed).
   */
  providerForDomain?: (domain: string) => Promise<string | null>;
  /** Failure reasons only, never an email or a userinfo body (REQ-CON-008). */
  logger?: Logger;
  /** Bound on the in-process refresh map; default 10,000 (tests lower it). */
  maxTrackedSubjects?: number;
}

/** A stored profile older than this is refreshed from userinfo (CR-039 open point 3). */
export const PROFILE_REFRESH_MS = 24 * 60 * 60 * 1000;
/** After a userinfo failure the next request of that subject tries again after this. */
export const PROFILE_RETRY_MS = 60 * 1000;
/** Bound on the in-process refresh map (CR-039 option A); the oldest entry goes first. */
export const MAX_TRACKED_SUBJECTS = 10_000;

interface Profile {
  email: string;
  name: string;
}

/**
 * REQ-SEC-013: the email only when the provider states it is verified, '' otherwise; the name
 * as given, or the verified email, or ''.
 */
export function profileOf(info: Userinfo): Profile {
  const email = info.emailVerified === true && info.email !== undefined ? info.email : '';
  return { email, name: info.name ?? email };
}

type Credential = { kind: 'api-key'; key: string } | { kind: 'bearer'; token: string };

/** True when the request sends an API key or a bearer token, valid or not. */
export const hasCredential = (headers: Headers): boolean => credentialOf(headers) !== null;

/**
 * The session of a request without credentials whose every root field is public (CR-091:
 * `signInOptions`). No tenant, no role and no identity: every other field refuses it.
 */
export function anonymousSession(): Session {
  return {
    principal: { kind: 'anonymous', userId: '', tenantId: null, role: null },
    identity: {
      getUsers: async (ids) => ids.map(() => null),
      getTenants: async (ids) => ids.map(() => null),
      membershipsOfUser: async () => [],
      mfaRequired: async () => false,
      mcpPayloadAccess: async () => false,
    },
  };
}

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

/** CR-090: a scope that names no partner of the tenant (now) admits nothing, so it is refused. */
export const SCOPE_EMPTY_MESSAGE = 'Your membership scope names no partner of this tenant';
/** CR-090 open point 3: a scope that expands past MAX_SCOPE_PARTNERS partners is refused. */
export const SCOPE_TOO_LARGE_MESSAGE = `Your membership scope names more than ${MAX_SCOPE_PARTNERS} partners`;

/**
 * REQ-SEC-015, CR-090: the partner scope of `userId`'s membership in the tenant, groups expanded,
 * read on every request like the role, so a change applies to the next request (WP-806 AC8).
 * Absent for an unscoped membership; FORBIDDEN for a scope that names no partner or too many.
 */
async function partnerScopeOf(
  repo: IdentityRepository,
  tenantId: string,
  userId: string,
): Promise<{ partnerScope?: string[] }> {
  const scope = await repo.partnerScopeOf(tenantId, userId);
  if (scope === null) return {};
  if (scope.length === 0) throw forbidden(SCOPE_EMPTY_MESSAGE);
  if (scope.length > MAX_SCOPE_PARTNERS) throw forbidden(SCOPE_TOO_LARGE_MESSAGE);
  return { partnerScope: scope };
}

const toMembership =
  (userId: string) =>
  (m: UserMembershipRow): MembershipRec => ({
    tenantId: m.tenantId,
    userId,
    role: m.role,
    scope: m.scope,
  });

/** The identity area over the database, for one verified caller. */
function databaseIdentity(
  repo: IdentityRepository,
  mfaPolicy: TenantMfaPolicy,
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
    async mfaRequired(tenantId) {
      // REQ-SEC-001: only a tenant the caller belongs to; any other reads false.
      const mine = (await memberships()).some((m) => m.tenantId === tenantId);
      return mine && mfaPolicy.mfaRequired(tenantId);
    },
    async mcpPayloadAccess(tenantId) {
      // REQ-SEC-001: only a tenant the caller belongs to; any other reads false.
      const mine = (await memberships()).some((m) => m.tenantId === tenantId);
      return mine && mfaPolicy.mcpPayloadAccess(tenantId);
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
export function createAuthenticator({
  verifier,
  repo,
  clock,
  userinfo,
  profiles,
  mfaPolicy,
  providerForDomain,
  logger,
  maxTrackedSubjects = MAX_TRACKED_SUBJECTS,
}: AuthDeps): Authenticator {
  /** When each subject's profile is next due for a refresh, in epoch ms (CR-039 option A). */
  const nextRefresh = new Map<string, number>();
  const remember = (subject: string, at: number) => {
    nextRefresh.delete(subject);
    if (nextRefresh.size >= maxTrackedSubjects) {
      const oldest = nextRefresh.keys().next().value;
      if (oldest !== undefined) nextRefresh.delete(oldest);
    }
    nextRefresh.set(subject, at);
  };

  /**
   * The profile from userinfo when this subject is seen for the first time by this process or
   * its last refresh is more than 24 hours old; null when not due or when userinfo fails. A
   * failure never fails the request (CR-039 section 3).
   */
  async function dueProfile(
    token: string,
    subject: string,
    now: number,
    provider: string | undefined,
  ): Promise<Profile | null> {
    const due = nextRefresh.get(subject);
    if (due !== undefined && now <= due) return null;
    try {
      const info = await userinfo.fetchUserinfo(token, subject);
      // REQ-SEC-001: the client refuses another subject already; never trust it blindly.
      if (info.subject !== subject) throw new Error('userinfo subject mismatch');
      const profile = profileOf(info);
      return boundTenantOf(provider) === undefined || profile.email === ''
        ? profile
        : { ...profile, email: await ownDomainEmail(profile.email, provider) };
    } catch (error) {
      remember(subject, now + PROFILE_RETRY_MS);
      const reason = isSpurError(error) ? String(error.details?.reason ?? error.code) : 'subject';
      logger?.warn('userinfo refresh failed', { reason });
      return null;
    }
  }

  /**
   * SPEC-Q-1077: a tenant provider may assert any email; it is kept only when the provider holds
   * its domain (verified by DNS, provider on), so another company's address is never stored for
   * that user, and invitations and `inviteUser` never match it.
   */
  async function ownDomainEmail(email: string, provider: string | undefined): Promise<string> {
    if (providerForDomain === undefined) return '';
    const holder = await providerForDomain(signInDomainOf(email));
    return holder !== null && holder.toLowerCase() === provider?.toLowerCase() ? email : '';
  }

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
    // Q-1037, WP-807 AC3: a key stores no scope of its own; it acts with its creator's scope as
    // it is now, read on every request, so narrowing the creator's scope narrows the key at once
    // and the key never sees more than its creator can (Q-071).
    const scope = await partnerScopeOf(repo, row.tenantId, row.createdBy);
    await repo.touchApiKey(row.tenantId, row.id, clock.now());
    const principal: Principal = {
      kind: 'api-key',
      userId: row.createdBy,
      tenantId: row.tenantId,
      role,
      apiKeyId: row.id,
      ...scope,
    };
    // REQ-SEC-001: a key belongs to one tenant, so its session sees only that tenant, never the
    // creator's other memberships.
    const memberships = once(async () =>
      (await repo.membershipsOfUser(row.createdBy)).filter((m) => m.tenantId === row.tenantId),
    );
    return {
      principal,
      identity: databaseIdentity(repo, mfaPolicy, principal, null, memberships),
    };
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
    // REQ-SEC-013: the access token's own email is never stored; userinfo is the source.
    const now = clock.now().getTime();
    const provider = identity.identityProvider;
    const profile = await dueProfile(token, identity.subject, now, provider);
    const user = await repo.ensureUser({
      id: newId(clock),
      oidcSubject: identity.subject,
      email: profile?.email ?? '',
      name: profile?.name ?? '',
    });
    let self: UserRec = { id: user.id, email: user.email, name: user.name };
    if (profile !== null) {
      if (user.email !== profile.email || user.name !== profile.name) {
        await profiles.refreshProfile(identity.subject, profile.email, profile.name);
        self = { ...self, ...profile };
      }
      remember(identity.subject, now + PROFILE_REFRESH_MS);
    }
    // WP-810, REQ-SEC-016: a tenant provider's user has that tenant's membership only, so any
    // other tenant is FORBIDDEN below and `me` lists that one; a malformed tenant provider name
    // (bound to null) keeps none. Platform providers and the platform sign-in bind nothing.
    const bound = boundTenantOf(provider);
    const memberships = (await repo.membershipsOfUser(user.id)).filter(
      (m) => bound === undefined || m.tenantId === bound,
    );
    let chosen: UserMembershipRow | null = null;
    if (tenantHint !== null) {
      const hint = tenantHint.toLowerCase();
      chosen = memberships.find((m) => m.tenantSlug === tenantHint || m.tenantId === hint) ?? null;
      if (chosen === null) throw forbidden('You are not a member of this tenant');
    } else if (memberships.length === 1) {
      chosen = memberships[0] ?? null;
    }
    // CR-041: once the tenant scope is known, a session without MFA is refused in a tenant that
    // requires it, before any resolver runs. A failed lookup rejects too (fail closed).
    if (chosen !== null && !identity.mfa && (await mfaPolicy.mfaRequired(chosen.tenantId))) {
      throw mfaRequired();
    }
    const scope = chosen === null ? {} : await partnerScopeOf(repo, chosen.tenantId, user.id);
    const principal: Principal = {
      kind: 'user',
      userId: user.id,
      tenantId: chosen?.tenantId ?? null,
      role: chosen?.role ?? null,
      mfa: identity.mfa,
      ...scope,
      ...(provider === undefined ? {} : { identityProvider: provider }),
    };
    const all = async () => memberships;
    return {
      principal,
      identity: databaseIdentity(repo, mfaPolicy, principal, self, all),
      ...(identity.clientId === undefined ? {} : { clientId: identity.clientId }),
    };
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
