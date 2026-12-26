import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { primedWebSecrets } from './secrets';

const DEV_SESSION_SECRET = 'dev-only-session-secret-change-me-0123456789';

/** SPUR_S3_ENDPOINT's default in the local stack (packages/adapters-aws). */
const LOCAL_STORAGE_ORIGIN = 'http://127.0.0.1:7070';

/**
 * One CSP source origin and nothing else: `https://` (or `http://` for a loopback address or a
 * single-label compose name), a host that may start with `*.`, and an optional port. No path,
 * query, credentials, quotes or separators, since the value goes into the CSP unchanged (R-06).
 */
const ORIGIN =
  /^(?:https:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+))(?::\d{1,5})?$/;
const origin = z
  .string()
  .transform((s) => s.toLowerCase())
  .refine((s) => ORIGIN.test(s), {
    // Never echo the value: it is configuration, and the message reaches logs.
    message: 'Each entry must be an origin: scheme, host and optional port only',
  });

/** A comma-separated list of origins. */
const originList = z
  .string()
  .transform((list) =>
    list
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  )
  .pipe(z.array(origin));

const envSchema = z
  .object({
    NODE_ENV: z.string().default('development'),
    /** Public origin of the console; the OIDC redirect and cookie `Secure` flag derive from it. */
    APP_URL: z.url().default('http://localhost:3000'),
    SPUR_API_URL: z.url().default('http://127.0.0.1:4000/graphql'),
    OIDC_ISSUER: z.url().default('http://localhost:8080/spur-local'),
    OIDC_CLIENT_ID: z.string().min(1).default('spur-web'),
    /** Absent for a public client, which relies on PKCE alone. */
    OIDC_CLIENT_SECRET: z.string().min(1).optional(),
    OIDC_REDIRECT_URL: z.url().optional(),
    OIDC_SCOPE: z.string().default('openid email profile offline_access'),
    /**
     * The Cognito hosted domain's origin (WP-603b). Its discovery publishes no end-session or
     * revocation endpoint, so sign-out uses `<domain>/logout` and `<domain>/oauth2/revoke`.
     */
    OIDC_HOSTED_DOMAIN: z
      .url({ protocol: /^https$/ })
      .refine((u) => new URL(u).origin === u, {
        message: 'OIDC_HOSTED_DOMAIN must be an https origin without a path',
      })
      .optional(),
    SESSION_SECRET: z.string().min(32).optional(),
    /**
     * Origins of the payload store's presigned URLs, comma separated: the browser uploads to and
     * downloads from them directly, so the CSP's connect-src must name them (R-06, SPEC-Q-480).
     * Outside production it defaults to the local stack's S3 endpoint.
     */
    SPUR_STORAGE_ORIGINS: originList.optional(),
    /** The local stack's S3 endpoint, when a dev run moved it (packages/adapters-aws). */
    SPUR_S3_ENDPOINT: z.url().optional(),
    /** Refresh the access token when it expires within this many seconds (REQ-WEB-002). */
    SPUR_TOKEN_REFRESH_SECONDS: z.coerce.number().int().min(0).default(60),
  })
  .transform((env) => {
    if (env.NODE_ENV === 'production' && env.SESSION_SECRET === undefined) {
      throw new SpurError(
        'CONFIG_INVALID',
        'SESSION_SECRET (32 characters or more) is required in production',
        { details: { fields: ['SESSION_SECRET'] } },
      );
    }
    const app = new URL(env.APP_URL);
    const localStorage = new URL(env.SPUR_S3_ENDPOINT ?? LOCAL_STORAGE_ORIGIN).origin;
    const local = origin.safeParse(localStorage);
    return {
      ...env,
      redirectUrl: env.OIDC_REDIRECT_URL ?? new URL('/auth/callback', app).href,
      sessionSecret: env.SESSION_SECRET ?? DEV_SESSION_SECRET,
      /** The only Origin the same-origin GraphQL route accepts (R-06). */
      appOrigin: app.origin,
      storageOrigins:
        env.SPUR_STORAGE_ORIGINS ??
        (env.NODE_ENV === 'production' || !local.success ? [] : [local.data]),
      /** Off for a localhost origin: drives the cookie `Secure` flag and HSTS (REQ-SEC-004). */
      secureCookies: !['localhost', '127.0.0.1', '[::1]'].includes(app.hostname),
    };
  });

export type WebEnv = z.infer<typeof envSchema>;

let cached: WebEnv | undefined;

/** Validates server configuration (Zod at the boundary). */
export function parseWebEnv(source: Record<string, string | undefined>): WebEnv {
  return envSchema.parse(source);
}

/**
 * Server configuration from process.env, validated at first use rather than at build time. Under
 * `aws` the two secrets come from `primeWebSecrets` (the proxy awaits it), never the environment
 * (Q-692); before they are loaded this throws rather than fall back to a default.
 */
export function webEnv(): WebEnv {
  if (cached !== undefined) return cached;
  const secrets = primedWebSecrets();
  if (process.env.SPUR_RUNTIME === 'aws' && secrets === undefined) {
    throw new SpurError('INTERNAL', 'The web secrets are not loaded yet');
  }
  cached = parseWebEnv({ ...process.env, ...secrets });
  return cached;
}
