import { SpurError } from '@spur/domain';
import { z } from 'zod';

const DEV_SESSION_SECRET = 'dev-only-session-secret-change-me-0123456789';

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
    SESSION_SECRET: z.string().min(32).optional(),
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
    return {
      ...env,
      redirectUrl: env.OIDC_REDIRECT_URL ?? new URL('/auth/callback', app).href,
      sessionSecret: env.SESSION_SECRET ?? DEV_SESSION_SECRET,
      /** The only Origin the same-origin GraphQL route accepts (R-06). */
      appOrigin: app.origin,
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

/** Server configuration from process.env, validated at first use rather than at build time. */
export function webEnv(): WebEnv {
  cached ??= parseWebEnv(process.env);
  return cached;
}
