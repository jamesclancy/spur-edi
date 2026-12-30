import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, parseHostedEnv } from '../src/config.ts';
import { CALLS_PER_MINUTE, createHostedHandler } from '../src/hosted.ts';
import { createTokenChecker, KeysUnavailable, metadataUrl } from '../src/hosted-auth.ts';
import { eventToRequest, handleEvent, type McpHttpEvent } from '../src/hosted-lambda.ts';
import { serveHosted } from '../src/hosted-node.ts';
import { NOW } from './harness.ts';
import { AUTH, hostedHarness, INITIALIZE, MCP_SCOPE, RESOURCE, token } from './hosted-harness.ts';

// WP-819 deliverable 1: the hosted server's configuration and its two entry points, the local Node
// server on Node's http module and the Lambda event adapter; and the issuer's keys by discovery.

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const ENV = {
  SPUR_API_URL: 'https://api.spur.test',
  SPUR_MCP_RESOURCE_URL: 'https://mcp.spur.test/mcp?x=1',
  SPUR_OIDC_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/pool',
  SPUR_MCP_OIDC_AUDIENCE: 'mcp-client-id',
  SPUR_MCP_OIDC_SCOPES: 'spur-mcp/tools',
};

describe('WP-819 deliverable 1 hosted configuration', () => {
  it('WP-819 REQ-MCP-002 reads the API, the resource, the issuer, the audience and the scopes; no API key', () => {
    const config = parseHostedEnv({ ...ENV, SPUR_API_KEY: 'spur_ignored_ignored_ignored' });
    expect(config).toEqual({
      endpoint: new URL('https://api.spur.test/graphql'),
      callsPerMinute: CALLS_PER_MINUTE,
      allowedOrigins: [],
      auth: {
        resource: new URL('https://mcp.spur.test/mcp'),
        issuer: ENV.SPUR_OIDC_ISSUER,
        audience: 'mcp-client-id',
        scopes: ['spur-mcp/tools'],
      },
    });
    const more = parseHostedEnv({
      ...ENV,
      SPUR_MCP_OIDC_SCOPES: 'a, b c',
      SPUR_OIDC_JWKS_URI: 'https://keys.test/jwks',
      SPUR_MCP_CALLS_PER_MINUTE: '10',
      SPUR_MCP_ALLOWED_ORIGINS: 'https://claude.ai, https://x.test',
    });
    expect(more.allowedOrigins).toEqual(['https://claude.ai', 'https://x.test']);
    expect(more.auth.scopes).toEqual(['a', 'b', 'c']);
    expect(more.auth.jwksUri).toBe('https://keys.test/jwks');
    expect(more.callsPerMinute).toBe(10);
  });

  it.each([
    [{ SPUR_API_URL: undefined }, /SPUR_API_URL is required/],
    [{ SPUR_MCP_RESOURCE_URL: undefined }, /SPUR_MCP_RESOURCE_URL/],
    [{ SPUR_MCP_RESOURCE_URL: 'http://mcp.spur.test/mcp' }, /must use https/],
    [{ SPUR_OIDC_ISSUER: 'nope' }, /SPUR_OIDC_ISSUER must be a URL/],
    [{ SPUR_MCP_OIDC_AUDIENCE: ' ' }, /SPUR_MCP_OIDC_AUDIENCE is required/],
    [{ SPUR_MCP_OIDC_SCOPES: undefined }, /SPUR_MCP_OIDC_SCOPES is required/],
    [{ SPUR_MCP_OIDC_SCOPES: ' ' }, /SPUR_MCP_OIDC_SCOPES is required/],
    [{ SPUR_MCP_OIDC_SCOPES: ' , ' }, /SPUR_MCP_OIDC_SCOPES is required/],
    [{ SPUR_MCP_CALLS_PER_MINUTE: '0' }, /at least 1/],
    [{ SPUR_MCP_CALLS_PER_MINUTE: 'x' }, /must be a number/],
  ])('WP-819 refuses %o', (change, message) => {
    expect(() => parseHostedEnv({ ...ENV, ...change })).toThrow(ConfigError);
    expect(() => parseHostedEnv({ ...ENV, ...change })).toThrow(message);
  });

  it('WP-819 AC1 the metadata URL inserts the well-known path before the resource path', () => {
    expect(metadataUrl(new URL('https://a.test/mcp/')).href).toBe(
      'https://a.test/.well-known/oauth-protected-resource/mcp',
    );
    expect(metadataUrl(new URL('https://a.test/')).href).toBe(
      'https://a.test/.well-known/oauth-protected-resource',
    );
  });
});

describe('WP-819 deliverable 1 local Node server', () => {
  it('WP-819 REQ-MCP-001 an MCP client lists and calls tools over real HTTP on a random port', async () => {
    const hh = hostedHarness();
    const served = await serveHosted(hh.handler, { port: 0, host: '127.0.0.1' });
    closers.push(() => served.close());
    const url = new URL(`${RESOURCE.pathname}?tenant=acme`, served.url);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${await token()}` } },
    });
    const client = new Client({ name: 'node-test', version: '1.0.0' });
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('get_trace');
    expect((await client.callTool({ name: 'list_runs', arguments: {} })).isError).toBeFalsy();
    await client.close();
    // Without a token: 401 with the challenge.
    const bare = await fetch(url, { method: 'POST', body: JSON.stringify(INITIALIZE) });
    expect(bare.status).toBe(401);
    expect(bare.headers.get('www-authenticate')).toContain('resource_metadata=');
  });
});

describe('WP-819 deliverable 1 Lambda adapter', () => {
  const event = (over: Partial<McpHttpEvent> = {}): McpHttpEvent => ({
    rawPath: '/mcp',
    rawQueryString: 'tenant=acme',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(INITIALIZE),
    requestContext: { domainName: 'mcp.spur.test', http: { method: 'POST' } },
    ...over,
  });

  it('WP-819 an HTTP API event becomes a Request; base64 bodies are decoded', async () => {
    const request = eventToRequest(
      event({ body: Buffer.from('{"a":1}').toString('base64'), isBase64Encoded: true }),
    );
    expect(request.url).toBe('https://mcp.spur.test/mcp?tenant=acme');
    expect(await request.json()).toEqual({ a: 1 });
    expect(
      eventToRequest(event({ rawQueryString: '', requestContext: { http: { method: 'get' } } }))
        .url,
    ).toBe('https://localhost/mcp');
  });

  it('WP-819 a session starts through the adapter; the SSE stream (GET) is answered 405', async () => {
    const hh = hostedHarness();
    const bearer = await token();
    const started = await handleEvent(
      hh.handler,
      event({ headers: { ...event().headers, authorization: `Bearer ${bearer}` } }),
    );
    expect(started.statusCode).toBe(200);
    expect(started.body).toContain('"protocolVersion":"2025-11-25"');
    const session = started.headers['mcp-session-id'] ?? '';
    expect(session).not.toBe('');
    const get = await handleEvent(
      hh.handler,
      event({
        body: undefined,
        headers: { authorization: `Bearer ${bearer}`, 'mcp-session-id': session },
        requestContext: { http: { method: 'GET' } },
      }),
    );
    expect(get.statusCode).toBe(405);
    const unauthorised = await handleEvent(hh.handler, event());
    expect(unauthorised.statusCode).toBe(401);
    await hh.handler.close();
  });
});

describe('WP-819 AC2 the issuer keys by discovery', () => {
  async function issuer(options: { jwksStatus?: number; discoveryStatus?: number } = {}) {
    const pair = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'd1', alg: 'RS256' };
    const server = createServer((req, res) => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (req.url === '/.well-known/openid-configuration') {
        res.writeHead(options.discoveryStatus ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ issuer: base, jwks_uri: `${base}/jwks` }));
        return;
      }
      res.writeHead(options.jwksStatus ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const sign = (claims: Record<string, unknown>) =>
      new SignJWT({
        sub: 's',
        iss: base,
        aud: 'spur-mcp',
        scope: MCP_SCOPE,
        exp: Math.floor(NOW.getTime() / 1000) + 60,
        ...claims,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'd1' })
        .sign(pair.privateKey);
    return { base, sign };
  }
  const clock = { now: () => NOW };

  it('WP-819 AC2 a token is checked against the keys the discovery document names', async () => {
    const { base, sign } = await issuer();
    const checker = createTokenChecker({ ...AUTH, issuer: base }, { clock });
    expect(await checker.check(`Bearer ${await sign({})}`)).toMatchObject({
      ok: true,
      subject: 's',
    });
    expect(await checker.check(`Bearer ${await sign({ aud: 'other' })}`)).toEqual({
      ok: false,
      reason: 'audience',
    });
  });

  it('WP-819 AC2 keys that cannot be read give KeysUnavailable (503), not a 401', async () => {
    const { base, sign } = await issuer({ discoveryStatus: 500 });
    const checker = createTokenChecker({ ...AUTH, issuer: base }, { clock });
    await expect(checker.check(`Bearer ${await sign({})}`)).rejects.toThrow(KeysUnavailable);
    const handler = createHostedHandler({
      auth: AUTH,
      tokens: checker,
      endpoint: new URL('http://127.0.0.1:1/graphql'),
      clock,
    });
    const response = await handler.handle(
      new Request(RESOURCE, {
        method: 'POST',
        headers: { authorization: `Bearer ${await sign({})}` },
        body: JSON.stringify(INITIALIZE),
      }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('www-authenticate')).toBeNull();
  });

  it('WP-819 AC2 an https issuer may not name an http key set', async () => {
    const checker = createTokenChecker(
      { ...AUTH, issuer: 'https://issuer.test', jwksUri: 'http://keys.test/jwks' },
      { clock },
    );
    await expect(checker.check(`Bearer ${await token()}`)).rejects.toThrow(KeysUnavailable);
  });
});
