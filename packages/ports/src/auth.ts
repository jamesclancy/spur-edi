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
}

export interface TokenVerifier {
  /** Rejects with SpurError when the token is unknown, expired or malformed. */
  verify(bearer: string): Promise<Principal>;
}
