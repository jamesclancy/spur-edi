import { SpurError } from '@spur/domain';
import type { Clock } from '@spur/ports';
import { createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';
import { SystemClock } from './clock.ts';

/** Who the bearer is, as the identity provider says; the API adds tenant and role (Q-070). */
export interface VerifiedIdentity {
  subject: string;
  /**
   * The token's own `email` claim, for information only: REQ-SEC-013 never stores an email
   * taken from an access token alone; the API reads it from userinfo (CR-039).
   */
  email?: string;
  /** The token's `email_verified` claim; absent when the token has none. */
  emailVerified?: boolean;
  name?: string;
  /**
   * CR-041: true when the token states that MFA was used (`amr` holds `mfa`, `otp` or `hwk`);
   * false otherwise, including for an `amr` that is not a list of strings.
   */
  mfa: boolean;
  /**
   * CR-094: the OAuth client the token was issued to, from `client_id` (RFC 9068, Cognito) or,
   * without one, `azp`; absent when the token names none. The API treats tokens of the MCP app
   * client as MCP requests (WP-839).
   */
  clientId?: string;
  /**
   * CR-091, WP-810: the provider the user signed in through, from the pre-token trigger's claim
   * (`spur_idp`); absent for the platform sign-in. The API binds a tenant provider's user to
   * that tenant (REQ-SEC-016).
   */
  identityProvider?: string;
}

/** CR-041 open point 2, RFC 8176: the `amr` values that mean a second factor was used. */
export const MFA_AMR_VALUES: readonly string[] = ['mfa', 'otp', 'hwk'];

/**
 * Q-947: Cognito refuses to add `amr` from a pre-token-generation trigger, so the trigger
 * (packages/adapters-aws `pre-token-mfa.ts`) writes the same values under this claim.
 */
export const COGNITO_AMR_CLAIM = 'spur_amr';

/**
 * WP-810: the provider claim the trigger writes from the user's `identities` attribute
 * (packages/adapters-aws `pre-token-mfa.ts`, `IDP_CLAIM`).
 */
export const COGNITO_IDP_CLAIM = 'spur_idp';

/**
 * Cognito names a federated user `<provider>_<id>`; a tenant provider's name is `spur-` and 26
 * base32 characters (Q-1067). Native users have UUID names.
 */
const TENANT_USER_NAME = /^(spur-[a-z2-7]{26})_/i;

/** A claim as a list of `amr` values; anything that is not a list of strings counts as none. */
const amrClaim = z
  .unknown()
  .optional()
  .transform((v) =>
    Array.isArray(v) && v.every((item) => typeof item === 'string') ? (v as string[]) : [],
  );

/**
 * `email_verified` as a boolean. Some providers send the strings `"true"` and `"false"`; any
 * other value reads as not verified (REQ-SEC-013, CR-039).
 */
export const emailVerifiedClaim = z
  .unknown()
  .optional()
  .transform((v) => (v === undefined ? undefined : v === true || v === 'true'));

/**
 * Verifies an OIDC access token. The frozen `TokenVerifier` port returns a tenant-scoped
 * `Principal`, but an OIDC token names no tenant: per Q-070 the verifier checks identity and
 * the API layer completes the principal from the membership table.
 */
export interface IdentityVerifier {
  /** Rejects with SpurError NOT_FOUND (SPEC-Q-022) for a bad token, INTERNAL when JWKS fails. */
  verifyIdentity(bearer: string): Promise<VerifiedIdentity>;
}

/**
 * True when `endpoint` would leave https for an https `issuer` (REQ-SEC-004, WP-535). Under
 * `SPUR_RUNTIME=aws` the issuer is https, so its JWKS and userinfo endpoints, configured or
 * discovered, must be too; the local mock-oauth2-server issuer is http and keeps http endpoints.
 */
export function leavesHttps(issuer: string, endpoint: string): boolean {
  const scheme = (url: string) => (URL.canParse(url) ? new URL(url).protocol : undefined);
  return scheme(issuer) === 'https:' && scheme(endpoint) !== 'https:';
}

export const oidcVerifierConfigSchema = z
  .object({
    /** Issuer URL exactly as in the token's `iss`, for example `http://localhost:8080/spur-local`. */
    issuer: z.url(),
    /** Expected `aud`, or `client_id` for Cognito access tokens (ADR-010). */
    audience: z.string().min(1),
    /**
     * Q-1059 (WP-819): the MCP app client ids (`SPUR_MCP_CLIENT_IDS`), also accepted as `aud`, or
     * as `client_id` in a token without `aud`. Empty by default.
     */
    mcpClientIds: z.array(z.string().min(1)).default([]),
    /** JWKS URL; default from the issuer's OpenID discovery document. */
    jwksUri: z.url().optional(),
  })
  .refine((c) => c.jwksUri === undefined || !leavesHttps(c.issuer, c.jwksUri), {
    path: ['jwksUri'],
    message: 'Must be https when the issuer is',
  });
export type OidcVerifierConfig = z.infer<typeof oidcVerifierConfigSchema>;

export interface OidcVerifierOptions extends z.input<typeof oidcVerifierConfigSchema> {
  /** Key source for tests (jose `createLocalJWKSet`); default the remote JWKS, cached. */
  keys?: JWTVerifyGetKey;
  clock?: Clock;
}

/** Asymmetric algorithms only: a shared-secret token can never pass. */
const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384'];

const claimsSchema = z.object({
  sub: z.string().min(1),
  aud: z.union([z.string(), z.array(z.string())]).optional(),
  client_id: z.string().optional(),
  azp: z.string().optional(),
  token_use: z.string().optional(),
  email: z.string().optional(),
  email_verified: emailVerifiedClaim,
  name: z.string().optional(),
  amr: amrClaim,
  [COGNITO_AMR_CLAIM]: amrClaim,
  [COGNITO_IDP_CLAIM]: z.string().min(1).max(128).optional(),
  username: z.string().optional(),
});

const discoverySchema = z.object({ jwks_uri: z.url() });

const invalid = (reason: string, cause?: unknown) =>
  // SPEC-Q-022: no authentication code in the catalogue yet; the API maps this to UNAUTHENTICATED.
  new SpurError('NOT_FOUND', 'Invalid bearer token', { details: { reason }, cause });

type DiscoveryReason = 'redirect' | 'unreachable' | 'status' | 'document' | 'jwks_uri_not_https';

const REASON_TEXT: Record<DiscoveryReason, string> = {
  redirect: 'the discovery URL redirected, and redirects are refused',
  unreachable: 'the discovery URL could not be fetched',
  status: 'the discovery URL returned an error status',
  document: 'the discovery document is invalid',
  jwks_uri_not_https: 'the discovered jwks_uri is not https',
};

class DiscoveryFailure extends Error {
  readonly reason: DiscoveryReason;
  /** The HTTP status of a `status` failure: the number only, never the body or URL. */
  readonly status: number | undefined;
  constructor(reason: DiscoveryReason, cause?: unknown, status?: number) {
    super(REASON_TEXT[reason], { cause });
    this.reason = reason;
    this.status = status;
  }
}

/** Node's fetch rejects a refused redirect with a TypeError whose cause says so. */
const isRedirectRefusal = (error: unknown): boolean =>
  error instanceof TypeError &&
  error.cause instanceof Error &&
  error.cause.message === 'unexpected redirect';

/**
 * Generic OIDC JWT verification (ADR-010): signature against the issuer's JWKS, `iss`,
 * `aud` or `client_id`, `exp`, `nbf`, and `token_use` when present. The same code serves the
 * local mock-oauth2-server and Cognito. No AWS SDK.
 */
export class OidcTokenVerifier implements IdentityVerifier {
  readonly #config: OidcVerifierConfig;
  readonly #clock: Clock;
  #keys: Promise<JWTVerifyGetKey> | undefined;

  constructor(options: OidcVerifierOptions) {
    const parsed = oidcVerifierConfigSchema.safeParse(options);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid OIDC verifier config', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.#config = parsed.data;
    this.#clock = options.clock ?? new SystemClock();
    if (options.keys) this.#keys = Promise.resolve(options.keys);
  }

  async verifyIdentity(bearer: string): Promise<VerifiedIdentity> {
    const keys = await this.#keySource();
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(bearer, keys, {
        issuer: this.#config.issuer,
        algorithms: ALGORITHMS,
        currentDate: this.#clock.now(),
        requiredClaims: ['exp', 'sub'],
      }));
    } catch (error) {
      if (error instanceof errors.JWKSTimeout || !(error instanceof errors.JOSEError)) {
        throw new SpurError('INTERNAL', 'The identity provider keys could not be read', {
          cause: error,
        });
      }
      throw invalid(error.code, error);
    }
    const claims = claimsSchema.safeParse(payload);
    if (!claims.success) throw invalid('claims');
    const {
      sub,
      aud,
      client_id: clientId,
      azp,
      token_use: tokenUse,
      email,
      email_verified: emailVerified,
      name,
      amr,
      [COGNITO_AMR_CLAIM]: cognitoAmr,
      [COGNITO_IDP_CLAIM]: identityProvider,
      username,
    } = claims.data;
    // WP-810, REQ-SEC-016: a tenant provider's user always carries that provider's claim; a
    // token without it (a failed or missing trigger) would be unbound, so it is refused.
    const tenantUser = TENANT_USER_NAME.exec(username ?? '')?.[1];
    if (tenantUser !== undefined && tenantUser.toLowerCase() !== identityProvider?.toLowerCase()) {
      throw invalid('identity_provider');
    }
    const audiences = aud === undefined ? [] : [aud].flat();
    const accepted = [this.#config.audience, ...this.#config.mcpClientIds];
    const audienceOk =
      audiences.length > 0
        ? audiences.some((a) => accepted.includes(a))
        : clientId !== undefined && accepted.includes(clientId);
    if (!audienceOk) throw invalid('audience');
    // Cognito ID tokens carry token_use "id"; the API takes access tokens only (REQ-WEB-002).
    if (tokenUse !== undefined && tokenUse !== 'access') throw invalid('token_use');
    // Q-1034: the client from a verified token only, for the API's MCP client rule (CR-094).
    // Q-1059: a token whose `aud` names an MCP client id is that client's, whatever `client_id`
    // or `azp` say, so the API always treats it as an MCP request.
    const mcpAudience = audiences.find((a) => this.#config.mcpClientIds.includes(a));
    const client = mcpAudience ?? clientId ?? azp;
    return {
      subject: sub,
      ...(email === undefined ? {} : { email }),
      ...(emailVerified === undefined ? {} : { emailVerified }),
      ...(name === undefined ? {} : { name }),
      mfa: [...amr, ...cognitoAmr].some((value) => MFA_AMR_VALUES.includes(value)),
      ...(client === undefined ? {} : { clientId: client }),
      ...(identityProvider === undefined ? {} : { identityProvider }),
    };
  }

  #keySource(): Promise<JWTVerifyGetKey> {
    this.#keys ??= this.#discover().catch((error: unknown) => {
      this.#keys = undefined;
      const reason = error instanceof DiscoveryFailure ? error.reason : 'document';
      const status = error instanceof DiscoveryFailure ? error.status : undefined;
      // The reason is logged with the error; it names no URL, token or response content.
      throw new SpurError('INTERNAL', `OIDC discovery failed: ${REASON_TEXT[reason]}`, {
        details: status === undefined ? { reason } : { reason, status },
        cause: error,
      });
    });
    return this.#keys;
  }

  async #discover(): Promise<JWTVerifyGetKey> {
    let uri = this.#config.jwksUri;
    if (uri === undefined) {
      const base = this.#config.issuer.replace(/\/$/, '');
      let response: Response;
      try {
        // A redirect is refused, as by the userinfo client: the issuer's discovery document must
        // be served at its own URL, not wherever a response points (WP-722, REQ-SEC-002).
        response = await fetch(`${base}/.well-known/openid-configuration`, { redirect: 'error' });
      } catch (error) {
        throw new DiscoveryFailure(isRedirectRefusal(error) ? 'redirect' : 'unreachable', error);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new DiscoveryFailure('status', undefined, response.status);
      }
      uri = discoverySchema.parse(await response.json()).jwks_uri;
      // Refused before any key request: nothing is fetched from the downgraded URL.
      if (leavesHttps(this.#config.issuer, uri)) throw new DiscoveryFailure('jwks_uri_not_https');
    }
    // jose caches the key set and refetches on an unknown kid, at most every 30 s.
    return createRemoteJWKSet(new URL(uri));
  }
}
