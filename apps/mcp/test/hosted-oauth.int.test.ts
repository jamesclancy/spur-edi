import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Fetch } from '../src/client.ts';
import { createHostedHandler } from '../src/hosted.ts';
import { createTokenChecker, type HostedAuthConfig } from '../src/hosted-auth.ts';

// WP-819 test plan: the hosted server's token checks against the local stack's identity provider,
// mock-oauth2-server (image pinned in docker/compose.yaml), with its keys found by discovery.

const dockerDir = fileURLToPath(new URL('../../../docker/', import.meta.url));
/** The image pinned in docker/compose.yaml (section 17). */
const IMAGE =
  /\n {2}mock-oauth2-server:\n {4}image: (\S+)/.exec(
    readFileSync(`${dockerDir}compose.yaml`, 'utf8'),
  )?.[1] ?? 'missing';

const ISSUER_ID = 'spur-local';
const SUB = '00000000-0000-4000-8000-00000000a001';
const TENANT = '01940000-0000-7000-8000-000000000001';

const configPath = join(tmpdir(), `spur-mcp-oidc-${process.pid}.json`);

/** A config whose MCP user gets tokens for both the API and the MCP resource. */
function config(): string {
  const user = (match: string, aud: string[], scope: string) => ({
    requestParam: 'username',
    match,
    claims: { sub: SUB, email: 'admin@spur.local', email_verified: true, aud, scope },
  });
  const body = {
    interactiveLogin: false,
    tokenCallbacks: [
      {
        issuerId: ISSUER_ID,
        tokenExpiry: 3600,
        requestMappings: [
          user('mcp@spur.local', ['spur-api', 'spur-mcp'], 'spur-mcp/tools'),
          user('console@spur.local', ['spur-api'], 'openid'),
        ],
      },
    ],
  };
  writeFileSync(configPath, JSON.stringify(body));
  return configPath;
}

let container: StartedTestContainer | undefined;
let issuer = '';

beforeAll(async () => {
  container = await new GenericContainer(IMAGE)
    .withEnvironment({ SERVER_PORT: '8080', JSON_CONFIG_PATH: '/config/config.json' })
    .withCopyFilesToContainer([{ source: config(), target: '/config/config.json' }])
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forHttp(`/${ISSUER_ID}/.well-known/openid-configuration`, 8080))
    .start();
  issuer = `http://${container.getHost()}:${container.getMappedPort(8080)}/${ISSUER_ID}`;
});

afterAll(async () => {
  await container?.stop();
  rmSync(configPath, { force: true });
});

async function tokens(username: string): Promise<{ access: string; id: string }> {
  const response = await fetch(`${issuer}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      username,
      password: 'any',
      client_id: 'spur-mcp-client',
      client_secret: 'any',
      scope: 'openid',
    }),
  });
  const body = (await response.json()) as { access_token: string; id_token: string };
  return { access: body.access_token, id: body.id_token };
}

describe('WP-819 hosted server against mock-oauth2-server', () => {
  it('WP-819 AC1 AC2 REQ-MCP-002 an access token of the issuer for the MCP audience starts a session and is forwarded; others get 401', async () => {
    const resource = new URL('https://mcp.spur.local/mcp');
    const auth: HostedAuthConfig = {
      resource,
      issuer,
      audience: 'spur-mcp',
      scopes: ['spur-mcp/tools'],
    };
    const seen: string[] = [];
    // The API stand-in: answers `me` with one membership and records the bearer it got.
    const api: Fetch = async (_url, init) => {
      seen.push(new Headers(init.headers).get('authorization') ?? '');
      return Response.json({
        data: { me: { memberships: [{ tenant: { id: TENANT, slug: 'acme' } }] } },
      });
    };
    const handler = createHostedHandler({
      auth,
      tokens: createTokenChecker(auth, { clock: { now: () => new Date() } }),
      endpoint: new URL('http://127.0.0.1:1/graphql'),
      clock: { now: () => new Date() },
      fetch: api,
    });
    const initialize = (bearer: string) =>
      handler.handle(
        new Request(`${resource.href}?tenant=acme`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'int', version: '1' },
            },
          }),
        }),
      );

    const mcp = await tokens('mcp@spur.local');
    const ok = await initialize(mcp.access);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('mcp-session-id')).toBeTruthy();
    expect(seen).toEqual([`Bearer ${mcp.access}`]);

    // A console token (no MCP audience), an ID token (`aud` the client, no scope), an API key.
    const consoleTokens = await tokens('console@spur.local');
    const plain = await tokens('plain@spur.local');
    for (const bearer of [consoleTokens.access, plain.id, 'spur_0123456789abcdefghij']) {
      const refused = await initialize(bearer);
      expect(refused.status).toBe(401);
      expect(refused.headers.get('www-authenticate')).toContain('error="invalid_token"');
    }
    expect(seen).toHaveLength(1);
    await handler.close();
  });
});
