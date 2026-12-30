import type { Role } from '@spur/domain';

/** Who is calling, after token verification. Tenant id comes from here, never from input (REQ-SEC-001). */
export interface Principal {
  kind: 'user' | 'api-key';
  /** OIDC subject for users, API key id for keys. */
  subject: string;
  tenantId: string;
  role: Role;
  /** API key scopes (REQ-SEC-005); empty for users. */
  scopes: string[];
  email?: string;
  name?: string;
  /** Users: true when the verified token states that MFA was used. Absent for API keys. */
  mfa?: boolean;
  /**
   * Scoped memberships only (REQ-SEC-015): the partner ids the principal may see and act on, with
   * partner groups already expanded. Absent means the whole tenant. Never empty: a scope that
   * resolves to no partner is refused at sign-in with FORBIDDEN.
   */
  partnerScope?: string[];
  /** Users only: the Spur provider name the user signed in through; absent for the platform sign-in. */
  identityProvider?: string;
}

export interface TokenVerifier {
  /** Rejects with SpurError when the token is unknown, expired or malformed. */
  verify(bearer: string): Promise<Principal>;
}
