import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { CALLS_PER_MINUTE } from './hosted.ts';
import type { HostedAuthConfig } from './hosted-auth.ts';

// Configuration of the stdio server (WP-816, REQ-MCP-002, Q-954): the API URL and the tenant API
// key come from the environment only, as the CLI reads them; never from tool input, never OAuth.
// URL checks follow the CLI's `secureUrl` (apps/cli/src/config/client.ts). No message ever shows
// the key or the URL itself. SPUR_MCP_ROOT (WP-817) is the folder the local tools may read.

/** A configuration the server refuses to start with; bin.ts exits 2 with its message. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
/** A raw key as `generateApiKeyFor` writes it (REQ-SEC-005): `spur_` and URL-safe characters. */
const API_KEY = /^spur_[A-Za-z0-9_-]{16,256}$/;

/**
 * https, or http only on a loopback host, so the key never crosses a network in clear text
 * (REQ-SEC-003); no user information in the URL.
 */
export function secureUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${what} is not a URL`);
  }
  const ok = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.test(url.hostname));
  if (!ok) throw new ConfigError(`${what} must use https (http only for localhost)`);
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError(`${what} must not carry credentials`);
  }
  return url;
}

/** The GraphQL endpoint: the URL as given when it ends in /graphql, else `<url>/graphql`. */
export function graphqlEndpoint(api: string): URL {
  const url = secureUrl(api, 'SPUR_API_URL');
  if (!url.pathname.endsWith('/graphql')) {
    url.pathname = `${url.pathname.replace(/\/$/, '')}/graphql`;
  }
  url.search = '';
  url.hash = '';
  return url;
}

export interface McpConfig {
  endpoint: URL;
  apiKey: string;
  /** SPUR_MCP_ROOT as a real path; the local tools are offered only when it is set. */
  root?: string;
}

/** An absolute path to an existing folder, resolved through any links to its real path. */
function rootFolder(raw: string): string {
  if (!isAbsolute(raw)) throw new ConfigError('SPUR_MCP_ROOT must be an absolute path');
  let real: string;
  try {
    real = realpathSync(raw);
  } catch {
    throw new ConfigError('SPUR_MCP_ROOT does not exist');
  }
  if (!statSync(real).isDirectory()) throw new ConfigError('SPUR_MCP_ROOT is not a folder');
  return real;
}

export function parseMcpEnv(env: Readonly<Record<string, string | undefined>>): McpConfig {
  const api = env.SPUR_API_URL?.trim();
  if (!api) throw new ConfigError('SPUR_API_URL is required');
  const apiKey = env.SPUR_API_KEY?.trim();
  if (!apiKey) throw new ConfigError('SPUR_API_KEY is required');
  if (!API_KEY.test(apiKey)) throw new ConfigError('SPUR_API_KEY is not a Spur API key');
  const root = env.SPUR_MCP_ROOT?.trim();
  return { endpoint: graphqlEndpoint(api), apiKey, ...(root ? { root: rootFolder(root) } : {}) };
}

/** Configuration of the hosted server (WP-819, REQ-MCP-002): the API, the resource, the issuer. */
export interface HostedConfig {
  endpoint: URL;
  auth: HostedAuthConfig;
  callsPerMinute: number;
  allowedOrigins: string[];
}

const hostedEnvSchema = z.object({
  SPUR_MCP_RESOURCE_URL: z
    .string({ error: 'SPUR_MCP_RESOURCE_URL is required' })
    .min(1, 'SPUR_MCP_RESOURCE_URL is required'),
  SPUR_OIDC_ISSUER: z.url({ error: 'SPUR_OIDC_ISSUER must be a URL' }),
  SPUR_MCP_OIDC_AUDIENCE: z
    .string({ error: 'SPUR_MCP_OIDC_AUDIENCE is required' })
    .trim()
    .min(1, 'SPUR_MCP_OIDC_AUDIENCE is required'),
  // Required: a token must hold one of them, which also keeps out ID tokens, which hold none.
  SPUR_MCP_OIDC_SCOPES: z
    .string({ error: 'SPUR_MCP_OIDC_SCOPES is required' })
    .refine((v) => v.split(/[\s,]+/).some((x) => x !== ''), 'SPUR_MCP_OIDC_SCOPES is required'),
  /** Browser origins allowed to call the endpoint, comma separated; none by default. */
  SPUR_MCP_ALLOWED_ORIGINS: z.string().optional(),
  SPUR_OIDC_JWKS_URI: z.url('SPUR_OIDC_JWKS_URI must be a URL').optional(),
  SPUR_MCP_CALLS_PER_MINUTE: z.coerce
    .number('SPUR_MCP_CALLS_PER_MINUTE must be a number')
    .int('SPUR_MCP_CALLS_PER_MINUTE must be a whole number')
    .min(1, 'SPUR_MCP_CALLS_PER_MINUTE must be at least 1')
    .max(10_000, 'SPUR_MCP_CALLS_PER_MINUTE must be at most 10000')
    .default(CALLS_PER_MINUTE),
});

/**
 * The hosted server's environment. No API key is read: the hosted server takes only OAuth access
 * tokens, each from its own request (Q-954).
 */
export function parseHostedEnv(env: Readonly<Record<string, string | undefined>>): HostedConfig {
  const api = env.SPUR_API_URL?.trim();
  if (!api) throw new ConfigError('SPUR_API_URL is required');
  const endpoint = graphqlEndpoint(api);
  const parsed = hostedEnvSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError(parsed.error.issues[0]?.message ?? 'Invalid config');
  const e = parsed.data;
  const resource = secureUrl(e.SPUR_MCP_RESOURCE_URL, 'SPUR_MCP_RESOURCE_URL');
  resource.search = '';
  resource.hash = '';
  // The issuer is taken as the token's `iss` names it; hosted-auth.ts refuses a JWKS URL that
  // leaves https for an https issuer.
  const scopes = e.SPUR_MCP_OIDC_SCOPES.split(/[\s,]+/).filter((s) => s !== '');
  return {
    endpoint,
    callsPerMinute: e.SPUR_MCP_CALLS_PER_MINUTE,
    allowedOrigins: (e.SPUR_MCP_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter((o) => o !== ''),
    auth: {
      resource,
      issuer: e.SPUR_OIDC_ISSUER,
      audience: e.SPUR_MCP_OIDC_AUDIENCE,
      scopes,
      ...(e.SPUR_OIDC_JWKS_URI === undefined ? {} : { jwksUri: e.SPUR_OIDC_JWKS_URI }),
    },
  };
}
