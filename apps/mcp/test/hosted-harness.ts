import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { OidcTokenVerifier } from '@spur/adapters-local';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import { createAuthenticator } from '../../api/src/auth.ts';
import { AUDIENCE, FakeRepo, FakeUserinfo, ISSUER } from '../../api/test/fakes.ts';
import { createHostedHandler, type HostedDeps } from '../src/hosted.ts';
import { createTokenChecker, type HostedAuthConfig } from '../src/hosted-auth.ts';
import { API_URL, apiHarness, NOW } from './harness.ts';

// The hosted server (WP-819) in process: a test issuer's key set signs the access tokens, which
// both the hosted server's checks and the API's own verifier accept, and the hosted handler reaches
// the API's test harness through its recording fetch. MCP clients talk to it over the SDK's
// streamable HTTP client transport, whose fetch calls the handler directly.

/** The MCP resource's audience and scope, and the MCP app client (CR-094). */
export const MCP_AUDIENCE = 'spur-mcp';
export const MCP_SCOPE = 'spur-mcp/tools';
export const MCP_CLIENT = 'spur-mcp-client';
export const RESOURCE = new URL('https://mcp.spur.test/mcp');

export const AUTH: HostedAuthConfig = {
  resource: RESOURCE,
  issuer: ISSUER,
  audience: MCP_AUDIENCE,
  scopes: [MCP_SCOPE],
};

const pair = await generateKeyPair('RS256');
export const keys = createLocalJWKSet({
  keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'h1', alg: 'RS256' }],
});
const other = await generateKeyPair('RS256');

const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

/**
 * An access token of the MCP app client for Ada, with `aud` naming both the MCP resource and the
 * API (as the local mock-oauth2-server issues them); `claims` override, undefined removes one.
 */
export function token(
  claims: Record<string, unknown> = {},
  options: { foreignKey?: boolean; header?: Record<string, unknown> } = {},
): Promise<string> {
  const payload: JWTPayload = {
    sub: 'sub-ada',
    email: 'ada@acme.test',
    email_verified: true,
    iss: ISSUER,
    aud: [AUDIENCE, MCP_AUDIENCE],
    client_id: MCP_CLIENT,
    scope: MCP_SCOPE,
    exp: seconds(NOW) + 3600,
  };
  for (const [name, value] of Object.entries(claims)) {
    if (value === undefined) delete payload[name];
    else payload[name] = value;
  }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'h1', ...options.header })
    .sign(options.foreignKey ? other.privateKey : pair.privateKey);
}

/** The hosted server over the API harness, with the clock `now` reads. */
export function hostedHarness(
  options: Partial<
    Pick<
      HostedDeps,
      | 'callsPerMinute'
      | 'idleMs'
      | 'maxSessions'
      | 'maxSessionsPerSubject'
      | 'allowedOrigins'
      | 'auth'
    >
  > & {
    repo?: FakeRepo;
    /** Documents the API trusts beside the manifests (console operations). */
    documents?: readonly string[];
  } = {},
) {
  const { repo = new FakeRepo(), documents, auth = AUTH, ...rest } = options;
  const clock = { at: NOW, now: () => clock.at };
  // As apps/api wiring builds it: the MCP client ids are audiences too (Q-1059).
  const verifier = new OidcTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    mcpClientIds: [MCP_CLIENT],
    keys,
    clock,
  });
  const h = apiHarness({
    repo,
    mcpClientIds: [MCP_CLIENT],
    ...(documents ? { documents } : {}),
    authenticator: createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    }),
  });
  const logs: Record<string, unknown>[] = [];
  const handler = createHostedHandler({
    auth,
    tokens: createTokenChecker(auth, { clock, keys }),
    endpoint: API_URL,
    clock,
    fetch: h.fetch,
    log: (line) => logs.push(line),
    ...rest,
  });
  return { ...h, repo, clock, handler, logs };
}

export type HostedHarness = ReturnType<typeof hostedHarness>;

/** The handler as a fetch, for the SDK's client transport. */
export const handlerFetch =
  (hh: HostedHarness) =>
  (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    hh.handler.handle(new Request(input, init));

/** An MCP client over streamable HTTP, signed in with `bearer`, for the tenant `tenant`. */
export async function connectHosted(hh: HostedHarness, bearer: string, tenant = 'acme') {
  const url = new URL(RESOURCE);
  url.searchParams.set('tenant', tenant);
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: handlerFetch(hh),
    requestInit: { headers: { authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name: 'spur-hosted-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport, sessionId: transport.sessionId ?? '' };
}

/** A raw JSON-RPC POST to the MCP endpoint. */
export function post(
  body: unknown,
  headers: Record<string, string> = {},
  url: URL | string = RESOURCE,
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

export const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'raw', version: '1' },
  },
};
