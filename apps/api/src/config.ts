import { resolve } from 'node:path';
import { destinationPolicySchema } from '@spur/channels';
import { rateLimitEnvShape, SpurError } from '@spur/domain';
import { z } from 'zod';

/** A comma-separated list, trimmed, empty entries dropped. */
const commaList = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a !== '');

/** The OIDC URLs that must be https under `SPUR_RUNTIME=aws` (REQ-SEC-004). */
const OIDC_URLS = ['SPUR_OIDC_ISSUER', 'SPUR_OIDC_JWKS_URI', 'SPUR_OIDC_USERINFO_URI'] as const;

/** Environment of the API entry points, validated at the boundary (REQ-CON-003). */
export const apiEnvSchema = z
  .object({
    /** `production` accepts only persisted documents and turns GraphiQL off (REQ-API-006). */
    SPUR_ENV: z.enum(['development', 'production']).default('development'),
    /** Adapter set (REQ-ARC-002); `local` and `aws` need their adapters to have landed. */
    SPUR_RUNTIME: z.enum(['aws', 'local', 'memory']).default('memory'),
    PORT: z.coerce.number().int().min(0).max(65_535).default(4000),
    HOST: z.string().min(1).default('127.0.0.1'),
    /**
     * Connection as spur_app, for example `postgres://spur_app:...@127.0.0.1:5432/spur`. Under
     * `aws` it must not turn TLS off or make it optional (R-08, `connectionConfigFor`).
     */
    SPUR_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'A postgres:// URL'),
    SPUR_OIDC_ISSUER: z.url().default('http://localhost:8080/spur-local'),
    SPUR_OIDC_AUDIENCE: z.string().min(1).default('spur-api'),
    SPUR_OIDC_JWKS_URI: z.url().optional(),
    /** Userinfo URL; default from the issuer's discovery document (CR-039, REQ-SEC-013). */
    SPUR_OIDC_USERINFO_URI: z.url().optional(),
    /** Comma-separated fixed outbound addresses (NAT Elastic IPs in AWS), REQ-ARC-004. */
    SPUR_EGRESS_ADDRESSES: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((a) => a.trim())
          .filter((a) => a !== ''),
      )
      .pipe(z.array(z.union([z.ipv4(), z.ipv6()]))),
    /**
     * Comma-separated CIDRs (IPv4 and IPv6) that channels may reach even though they are
     * special-purpose, for partners on a private link: one list per environment, set by the
     * operator (REQ-SEC-012, CR-038 open point 2). Used only where the policy is enforced (`aws`).
     */
    SPUR_CHANNEL_ALLOWED_NETWORKS: z
      .string()
      .optional()
      .transform(commaList)
      .pipe(destinationPolicySchema.shape.allowedNetworks),
    /**
     * Root of the AS2 folder stub (WP-407) under `local` and `memory`, as the worker reads it:
     * absolute, or relative to the working directory (Q-666). An unusable folder does not stop the
     * API; the `as2` connection test answers a typed error.
     */
    SPUR_AS2_STUB_DIR: z
      .string()
      .min(1)
      .default('docker/as2-stub')
      .transform((dir) => resolve(dir)),
    /**
     * The console's base URL, for invitation links `<console>/invite/<token>` (WP-804, CR-089).
     * Default `http://localhost:3000` under `local` and `memory`; under `aws` it must be https,
     * and without it invitations to new emails are refused.
     */
    SPUR_CONSOLE_URL: z.url().optional(),
    /**
     * Under `aws`, the shared user pool and the console's app client that tenant identity
     * providers are created on and offered through (WP-809, CR-091). Without both, provider
     * changes are refused with a UserError. Ignored under `local` and `memory`.
     */
    SPUR_COGNITO_USER_POOL_ID: z
      .string()
      .regex(/^[\w-]+_[0-9a-zA-Z]+$/, 'Not a user pool id')
      .optional(),
    SPUR_COGNITO_CONSOLE_CLIENT_ID: z
      .string()
      .regex(/^[\w+]+$/, 'Not an app client id')
      .optional(),
    /** Requests per minute per API key, and per user and tenant (REQ-API-014, Q-960). */
    ...rateLimitEnvShape,
    /** Cost limit per operation (REQ-API-007, Q-075 point 3). */
    SPUR_API_MAX_COST: z.coerce.number().int().positive().default(10_000),
    /**
     * Comma-separated paths of the persisted-document manifests of the web and CLI builds
     * (REQ-API-006); required in production.
     */
    SPUR_PERSISTED_DOCUMENTS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p !== ''),
      ),
    /**
     * Comma-separated paths of the MCP server's persisted-document manifest (WP-816, REQ-MCP-004);
     * its hashes are trusted and recorded as MCP documents (CR-094). Optional.
     */
    SPUR_MCP_PERSISTED_DOCUMENTS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p !== ''),
      ),
    /**
     * Comma-separated OAuth client ids whose access tokens are MCP requests (CR-094; WP-819 sets
     * the hosted MCP server's client). Optional; empty means none.
     */
    SPUR_MCP_CLIENT_IDS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter((id) => id !== ''),
      ),
  })
  .refine((e) => e.SPUR_ENV !== 'production' || e.SPUR_PERSISTED_DOCUMENTS.length > 0, {
    path: ['SPUR_PERSISTED_DOCUMENTS'],
    message: 'Production needs at least one persisted-document manifest',
  })
  .superRefine((e, ctx) => {
    // REQ-SEC-004 (WP-535): in a deployment a bearer token or signing key never crosses the
    // network in clear text. `local` and `memory` keep http for the mock-oauth2-server. The issue
    // names the variable only, never its value.
    if (e.SPUR_RUNTIME !== 'aws') return;
    for (const name of [...OIDC_URLS, 'SPUR_CONSOLE_URL'] as const) {
      const value = e[name];
      if (value !== undefined && new URL(value).protocol !== 'https:') {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'Must be https under SPUR_RUNTIME=aws',
        });
      }
    }
  });
export type ApiEnv = z.infer<typeof apiEnvSchema>;

/** The local console, where `pnpm dev` serves it. */
export const LOCAL_CONSOLE_URL = 'http://localhost:3000';

/** The invitation link base of this deployment (WP-804); null under `aws` when it is not set. */
export const consoleUrlOf = (env: Pick<ApiEnv, 'SPUR_RUNTIME' | 'SPUR_CONSOLE_URL'>) =>
  env.SPUR_CONSOLE_URL ?? (env.SPUR_RUNTIME === 'aws' ? null : LOCAL_CONSOLE_URL);

export function parseApiEnv(env: Record<string, string | undefined>): ApiEnv {
  const parsed = apiEnvSchema.safeParse(env);
  if (!parsed.success) {
    // Paths and messages only: an env value can hold a password.
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Invalid API environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  return parsed.data;
}
