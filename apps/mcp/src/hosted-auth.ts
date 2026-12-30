import type { Clock } from '@spur/ports';
import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from 'jose';
import { z } from 'zod';

// The hosted server as an OAuth protected resource (WP-819, REQ-MCP-002, Q-954, RFC 9728,
// RFC 6750): its metadata document names the deployment's authorization server, and every request
// carries an access token of that issuer for the MCP resource. API keys and ID tokens are refused
// here, before the API is called. The token itself is then forwarded to the API, which builds the
// principal and applies the tenant MFA policy and the role checks (REQ-SEC-002). No token, claim
// value or key is ever logged or put in a response.

/** Path of the protected resource metadata document (RFC 9728 section 3). */
export const METADATA_PATH = '/.well-known/oauth-protected-resource';

export interface HostedAuthConfig {
  /** The MCP endpoint's public URL, the `resource` of the metadata (e.g. https://mcp.x/mcp). */
  resource: URL;
  /** The deployment's issuer, exactly as in the token's `iss` (ADR-010). */
  issuer: string;
  /**
   * The MCP audience: an `aud` value, or, for tokens without `aud` (Cognito access tokens), the
   * MCP app client id carried as `client_id`.
   */
  audience: string;
  /** Scopes of the MCP resource; when set, a token must hold at least one of them. */
  scopes: readonly string[];
  /** JWKS URL; default from the issuer's OpenID discovery document. */
  jwksUri?: string;
}

/** The metadata document's URL: the well-known path, then the resource's own path. */
export function metadataUrl(resource: URL): URL {
  const path = resource.pathname === '/' ? '' : resource.pathname.replace(/\/$/, '');
  return new URL(`${METADATA_PATH}${path}`, resource.origin);
}

/** The protected resource metadata (RFC 9728 section 2). */
export function protectedResourceMetadata(config: HostedAuthConfig) {
  return {
    resource: config.resource.href,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ['header'],
    ...(config.scopes.length === 0 ? {} : { scopes_supported: [...config.scopes] }),
    resource_name: 'Spur MCP server',
  };
}

/**
 * The `WWW-Authenticate` value of a 401 or 403 (RFC 6750 section 3, RFC 9728 section 5.1). With no
 * token, no error code; else `invalid_token`, or `insufficient_scope` for a token without the
 * scope. The reason is never sent.
 */
export function wwwAuthenticate(
  config: HostedAuthConfig,
  error?: 'invalid_token' | 'insufficient_scope',
): string {
  const parts = [`resource_metadata="${metadataUrl(config.resource).href}"`];
  if (config.scopes.length > 0) parts.push(`scope="${config.scopes.join(' ')}"`);
  if (error !== undefined) parts.push(`error="${error}"`);
  return `Bearer ${parts.join(', ')}`;
}

/** Why a token was refused; logged as a reason code only. */
export type TokenRefusal =
  | 'missing'
  | 'api_key'
  | 'malformed'
  | 'signature'
  | 'issuer'
  | 'expired'
  | 'claims'
  | 'audience'
  | 'token_use'
  | 'id_token'
  | 'scope';

export type TokenCheck =
  { ok: true; subject: string; token: string } | { ok: false; reason: TokenRefusal };

/** The identity provider's keys could not be read; answered 503, not 401. */
export class KeysUnavailable extends Error {
  override name = 'KeysUnavailable';
}

/** Asymmetric algorithms only: a shared-secret token can never pass. */
const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384'];

const claimsSchema = z.object({
  sub: z.string().min(1),
  aud: z.union([z.string(), z.array(z.string())]).optional(),
  client_id: z.string().optional(),
  token_use: z.string().optional(),
  scope: z.string().optional(),
});

/** `typ` values of an access token (RFC 9068 section 2.1), or a plain JWT. */
const ACCESS_TYPES = new Set(['jwt', 'at+jwt', 'application/at+jwt']);

/** A raw Spur API key (REQ-SEC-005): never accepted by the hosted server (Q-954). */
const API_KEY = /^spur_/;

const JOSE_REASONS: Record<string, TokenRefusal> = {
  ERR_JWT_EXPIRED: 'expired',
  ERR_JWS_SIGNATURE_VERIFICATION_FAILED: 'signature',
  ERR_JWKS_NO_MATCHING_KEY: 'signature',
  ERR_JWS_INVALID: 'malformed',
  ERR_JWT_INVALID: 'malformed',
  ERR_JOSE_ALG_NOT_ALLOWED: 'signature',
};

export interface TokenChecker {
  check(authorization: string | null): Promise<TokenCheck>;
}

/**
 * Checks an `Authorization` header: a bearer JWT signed by the issuer's keys, `iss`, `exp` and
 * `nbf`, the MCP audience (`aud`, else `client_id`), `token_use` access when present, no ID token
 * markers, and one of the MCP scopes when scopes are configured.
 */
export function createTokenChecker(
  config: HostedAuthConfig,
  options: { clock: Clock; keys?: JWTVerifyGetKey },
): TokenChecker {
  let keys: Promise<JWTVerifyGetKey> | undefined = options.keys
    ? Promise.resolve(options.keys)
    : undefined;
  const keySource = () => {
    keys ??= discoverKeys(config).catch((error: unknown) => {
      keys = undefined;
      throw new KeysUnavailable('The identity provider keys could not be read', { cause: error });
    });
    return keys;
  };
  return {
    async check(authorization) {
      const match = /^Bearer ([^\s]+)$/i.exec(authorization?.trim() ?? '');
      const token = match?.[1];
      if (token === undefined) return { ok: false, reason: 'missing' };
      if (API_KEY.test(token)) return { ok: false, reason: 'api_key' };
      let typ: unknown;
      try {
        typ = decodeProtectedHeader(token).typ;
      } catch {
        return { ok: false, reason: 'malformed' };
      }
      if (typ !== undefined && !ACCESS_TYPES.has(String(typ).toLowerCase())) {
        return { ok: false, reason: 'id_token' };
      }
      const source = await keySource();
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, source, {
          issuer: config.issuer,
          algorithms: ALGORITHMS,
          currentDate: options.clock.now(),
          requiredClaims: ['exp', 'sub'],
        }));
      } catch (error) {
        if (error instanceof errors.JWKSTimeout || !(error instanceof errors.JOSEError)) {
          throw new KeysUnavailable('The identity provider keys could not be read', {
            cause: error,
          });
        }
        if (
          error instanceof errors.JWTClaimValidationFailed &&
          !(error instanceof errors.JWTExpired)
        ) {
          return { ok: false, reason: error.claim === 'iss' ? 'issuer' : 'claims' };
        }
        return { ok: false, reason: JOSE_REASONS[error.code] ?? 'malformed' };
      }
      const claims = claimsSchema.safeParse(payload);
      if (!claims.success) return { ok: false, reason: 'claims' };
      const { sub, aud, client_id: clientId, token_use: tokenUse, scope } = claims.data;
      // ID tokens: Cognito's say token_use "id"; OIDC Core's carry nonce or at_hash.
      if (tokenUse !== undefined && tokenUse !== 'access')
        return { ok: false, reason: 'token_use' };
      if ('nonce' in payload || 'at_hash' in payload) return { ok: false, reason: 'id_token' };
      const audiences = aud === undefined ? [] : [aud].flat();
      const audienceOk =
        audiences.length > 0 ? audiences.includes(config.audience) : clientId === config.audience;
      if (!audienceOk) return { ok: false, reason: 'audience' };
      if (config.scopes.length > 0) {
        const held = new Set((scope ?? '').split(' '));
        if (!config.scopes.some((s) => held.has(s))) return { ok: false, reason: 'scope' };
      }
      return { ok: true, subject: sub, token };
    },
  };
}

const discoverySchema = z.object({ jwks_uri: z.url() });

/** The issuer's JWKS, from the configured URL or its discovery document; no redirect followed. */
async function discoverKeys(config: HostedAuthConfig): Promise<JWTVerifyGetKey> {
  let uri = config.jwksUri;
  if (uri === undefined) {
    const base = config.issuer.replace(/\/$/, '');
    const response = await fetch(`${base}/.well-known/openid-configuration`, { redirect: 'error' });
    if (!response.ok) throw new Error(`discovery answered ${response.status}`);
    uri = discoverySchema.parse(await response.json()).jwks_uri;
  }
  if (new URL(config.issuer).protocol === 'https:' && new URL(uri).protocol !== 'https:') {
    throw new Error('jwks_uri is not https');
  }
  return createRemoteJWKSet(new URL(uri));
}
