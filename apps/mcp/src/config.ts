import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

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
