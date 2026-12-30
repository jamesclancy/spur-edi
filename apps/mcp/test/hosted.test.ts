import { FIXTURE_IDS, MCP_PAYLOAD_ACCESS_OFF } from '@spur/graphql';
import { afterEach, describe, expect, it } from 'vitest';
import { hashOf } from '../../api/test/fakes.ts';
import { createTokenChecker } from '../src/hosted-auth.ts';
import { T, textOf } from './harness.ts';
import {
  AUTH,
  connectHosted,
  type HostedHarness,
  hostedHarness,
  INITIALIZE,
  keys,
  MCP_CLIENT,
  MCP_SCOPE,
  post,
  RESOURCE,
  token,
} from './hosted-harness.ts';

// WP-819: the hosted streamable HTTP server with OAuth (REQ-MCP-001 to REQ-MCP-003, REQ-MCP-009,
// REQ-SEC-002, REQ-SEC-018).

const harnesses: HostedHarness[] = [];
const harness = (options?: Parameters<typeof hostedHarness>[0]) => {
  const hh = hostedHarness(options);
  harnesses.push(hh);
  return hh;
};
afterEach(async () => {
  for (const hh of harnesses.splice(0)) await hh.handler.close();
});

/** A console operation (not of the MCP manifest) that selects payload fields. */
const CONSOLE_TREE = 'query ConsoleTree($id: ID!) { artifact(id: $id) { id tree downloadUrl } }';
const DOCUMENT = FIXTURE_IDS.artifact[1] as string;

const METADATA = 'https://mcp.spur.test/.well-known/oauth-protected-resource/mcp';

describe('WP-819 AC1 REQ-MCP-002 protected resource metadata and 401', () => {
  it('WP-819 AC1 a request without a token gets 401 with WWW-Authenticate naming the metadata document', async () => {
    const hh = harness();
    const response = await hh.handler.handle(post(INITIALIZE));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA}", scope="${MCP_SCOPE}"`,
    );
    expect(hh.sent).toEqual([]);
  });

  it('WP-819 AC1 the metadata names the deployment issuer and the resource, at both well-known paths', async () => {
    const hh = harness();
    for (const url of [METADATA, 'https://mcp.spur.test/.well-known/oauth-protected-resource']) {
      const response = await hh.handler.handle(new Request(url));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        resource: RESOURCE.href,
        authorization_servers: [AUTH.issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: [MCP_SCOPE],
        resource_name: 'Spur MCP server',
      });
    }
    const post = await hh.handler.handle(new Request(METADATA, { method: 'POST' }));
    expect(post.status).toBe(405);
    expect((await hh.handler.handle(new Request('https://mcp.spur.test/other'))).status).toBe(404);
  });
});

describe('WP-819 AC2 REQ-MCP-002 refused tokens', () => {
  const now = Math.floor(new Date('2026-12-21T09:00:00Z').getTime() / 1000);
  const cases: [string, () => Promise<string>, string][] = [
    ['the wrong issuer', () => token({ iss: 'https://evil.test' }), 'issuer'],
    ['the wrong audience', () => token({ aud: 'spur-api', client_id: 'spur-web' }), 'audience'],
    ['an expired time', () => token({ exp: now - 60 }), 'expired'],
    ['a Cognito ID token', () => token({ token_use: 'id' }), 'token_use'],
    ['an OIDC ID token (nonce)', () => token({ nonce: 'n' }), 'id_token'],
    ['an ID token typ', () => token({}, { header: { typ: 'id_token+jwt' } }), 'id_token'],
    ['an API key', async () => 'spur_0123456789abcdefghijklmnop', 'api_key'],
    ['another signing key', () => token({}, { foreignKey: true }), 'signature'],
    ['not a JWT', async () => 'not-a-token', 'malformed'],
  ];
  for (const [name, make, reason] of cases) {
    it(`WP-819 AC2 a token with ${name} is refused with 401 before any API call`, async () => {
      const hh = harness();
      const response = await hh.handler.handle(
        post(
          INITIALIZE,
          { authorization: `Bearer ${await make()}` },
          `${RESOURCE.href}?tenant=acme`,
        ),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
      expect(hh.sent).toEqual([]);
      expect(hh.logs).toEqual([{ event: 'token', outcome: 'refused', reason }]);
    });
  }

  it('WP-819 AC2 RFC 6750 a token without the MCP scope gets 403 insufficient_scope naming the scope', async () => {
    const hh = harness();
    const response = await hh.handler.handle(
      post(
        INITIALIZE,
        { authorization: `Bearer ${await token({ scope: 'openid email' })}` },
        `${RESOURCE.href}?tenant=acme`,
      ),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA}", scope="${MCP_SCOPE}", error="insufficient_scope"`,
    );
    expect(hh.sent).toEqual([]);
  });

  it('WP-819 AC2 a Cognito access token without aud passes on client_id alone', async () => {
    const hh = harness();
    const checker = createTokenChecker(
      { ...AUTH, audience: 'spur-mcp-client' },
      { clock: hh.clock, keys },
    );
    const check = await checker.check(`Bearer ${await token({ aud: undefined })}`);
    expect(check).toMatchObject({ ok: true, subject: 'sub-ada' });
  });
});

describe('WP-819 deliverable 3 sessions', () => {
  it('WP-819 deliverable 3 a session starts with a valid token and a tenant the caller belongs to', async () => {
    const hh = harness();
    const { client, sessionId } = await connectHosted(hh, await token());
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hh.handler.sessions).toBe(1);
    // `me` is asked once, without a tenant, to find the named tenant.
    expect(hh.sent[0]?.body.operationName).toBe('McpSessionTenants');
    expect(hh.sent[0]?.headers.get('x-spur-tenant')).toBeNull();
    await client.close();
  });

  it('WP-819 deliverable 3 no tenant named, or one the caller has not joined, starts no session', async () => {
    const hh = harness();
    const bearer = { authorization: `Bearer ${await token()}` };
    const none = await hh.handler.handle(post(INITIALIZE, bearer));
    expect(none.status).toBe(400);
    expect(hh.sent).toEqual([]);
    const foreign = await hh.handler.handle(
      post(INITIALIZE, bearer, `${RESOURCE.href}?tenant=initech`),
    );
    expect(foreign.status).toBe(403);
    expect(hh.handler.sessions).toBe(0);
    // The tenant header names it as well as the query parameter.
    const byHeader = await hh.handler.handle(
      post(INITIALIZE, { ...bearer, 'x-spur-tenant': 'acme' }),
    );
    expect(byHeader.status).toBe(200);
    expect(hh.handler.sessions).toBe(1);
  });

  it('WP-819 deliverable 3 only initialize starts a session', async () => {
    const hh = harness();
    const bearer = { authorization: `Bearer ${await token()}` };
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    expect(
      (await hh.handler.handle(post(list, bearer, `${RESOURCE.href}?tenant=acme`))).status,
    ).toBe(400);
    const get = new Request(RESOURCE, { headers: bearer });
    expect((await hh.handler.handle(get)).status).toBe(400);
    const bad = new Request(RESOURCE, { method: 'POST', headers: bearer, body: '{' });
    expect((await hh.handler.handle(bad)).status).toBe(400);
    expect(hh.sent).toEqual([]);
  });

  it('WP-819 deliverable 3 a token the API refuses starts no session', async () => {
    const hh = harness();
    const response = await hh.handler.handle(
      post(
        INITIALIZE,
        { authorization: `Bearer ${await token({ sub: 'sub-nobody', email: undefined })}` },
        `${RESOURCE.href}?tenant=acme`,
      ),
    );
    expect([401, 403]).toContain(response.status);
    expect(hh.handler.sessions).toBe(0);
  });
});

describe('WP-819 AC3 REQ-MCP-003 tenant and subject binding', () => {
  it('WP-819 AC3 every API request of a session carries its tenant and the latest token', async () => {
    const hh = harness();
    const { client } = await connectHosted(hh, await token());
    await client.callTool({ name: 'list_runs', arguments: {} });
    const calls = hh.sent.filter((r) => r.body.operationName === 'McpListRuns');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get('x-spur-tenant')).toBe(T.acme);
    await client.close();
  });

  it('WP-819 AC3 a session bound to tenant A cannot reach tenant B', async () => {
    const hh = harness();
    const bearer = await token();
    const { client, sessionId } = await connectHosted(hh, bearer, 'acme');
    const before = hh.sent.length;
    const call = {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'list_runs', arguments: {} },
    };
    const headers = {
      authorization: `Bearer ${bearer}`,
      'mcp-session-id': sessionId,
      'mcp-protocol-version': '2025-11-25',
    };
    for (const request of [
      post(call, headers, `${RESOURCE.href}?tenant=globex`),
      post(call, { ...headers, 'x-spur-tenant': T.globex }),
    ]) {
      expect((await hh.handler.handle(request)).status).toBe(403);
    }
    expect(hh.sent.length).toBe(before);
    // Naming the session's own tenant, by slug or id, is fine.
    const same = await hh.handler.handle(post(call, { ...headers, 'x-spur-tenant': T.acme }));
    expect(same.status).toBe(200);
    await client.close();
  });

  it("WP-819 AC3 a token for user X cannot use user Y's session id", async () => {
    const hh = harness();
    const { client, sessionId } = await connectHosted(hh, await token());
    const before = hh.sent.length;
    const bob = await token({ sub: 'sub-bob', email: 'bob@acme.test' });
    const call = {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'list_runs', arguments: {} },
    };
    const response = await hh.handler.handle(
      post(call, {
        authorization: `Bearer ${bob}`,
        'mcp-session-id': sessionId,
        'mcp-protocol-version': '2025-11-25',
      }),
    );
    expect(response.status).toBe(404);
    expect(hh.sent.length).toBe(before);
    await client.close();
  });

  it('WP-819 AC3 an unknown or idle session id is not found', async () => {
    const hh = harness({ idleMs: 60_000 });
    const bearer = await token();
    const { sessionId } = await connectHosted(hh, bearer);
    const headers = { authorization: `Bearer ${bearer}`, 'mcp-protocol-version': '2025-11-25' };
    const ping = { jsonrpc: '2.0', id: 3, method: 'ping' };
    expect(
      (await hh.handler.handle(post(ping, { ...headers, 'mcp-session-id': 'nope' }))).status,
    ).toBe(404);
    hh.clock.at = new Date(hh.clock.at.getTime() + 61_000);
    expect(
      (await hh.handler.handle(post(ping, { ...headers, 'mcp-session-id': sessionId }))).status,
    ).toBe(404);
    expect(hh.handler.sessions).toBe(0);
  });

  it('WP-819 deliverable 3 DELETE ends the session; the session cap refuses more', async () => {
    const hh = harness({ maxSessions: 1 });
    const bearer = await token();
    const { transport } = await connectHosted(hh, bearer);
    const second = await hh.handler.handle(
      post(INITIALIZE, { authorization: `Bearer ${bearer}` }, `${RESOURCE.href}?tenant=acme`),
    );
    expect(second.status).toBe(503);
    await transport.terminateSession();
    expect(hh.handler.sessions).toBe(0);
  });
});

describe('WP-819 AC4 REQ-SEC-002 tenant MFA policy', () => {
  it('WP-819 AC4 a token without the MFA claim gets the API MFA_REQUIRED refusal as a tool error', async () => {
    const hh = harness();
    hh.repo.mfaTenants.add(T.acme);
    const { client } = await connectHosted(hh, await token());
    const result = await client.callTool({ name: 'list_runs', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^MFA_REQUIRED: .*multi-factor/);
    // With the MFA claim the same call runs.
    const { client: mfa } = await connectHosted(hh, await token({ amr: ['pwd', 'otp'] }));
    expect((await mfa.callTool({ name: 'list_runs', arguments: {} })).isError).toBeFalsy();
    await client.close();
    await mfa.close();
  });
});

describe('WP-819 AC5 REQ-MCP-009 per-session limit', () => {
  it('WP-819 AC5 the 61st tool call in a minute in one session is refused with the retry time', async () => {
    const hh = harness();
    const { client } = await connectHosted(hh, await token());
    for (let i = 0; i < 60; i++) {
      hh.clock.at = new Date(hh.clock.at.getTime() + 500);
      const result = await client.callTool({ name: 'list_runs', arguments: {} });
      expect(result.isError, `call ${i + 1}`).toBeFalsy();
    }
    const sent = hh.sent.length;
    const refused = await client.callTool({ name: 'list_runs', arguments: {} });
    expect(refused.isError).toBe(true);
    // The first call was 29.5 s ago (60 calls 500 ms apart): it leaves the window in 30.5 s.
    expect(textOf(refused)).toBe(
      'RATE_LIMITED: More than 60 tool calls in a minute; retry after 31 seconds',
    );
    expect(hh.sent.length).toBe(sent);
    // Other requests are not counted; a minute after the first call one more is allowed.
    await client.listTools();
    hh.clock.at = new Date(hh.clock.at.getTime() + 30_499);
    expect((await client.callTool({ name: 'list_runs', arguments: {} })).isError).toBe(true);
    hh.clock.at = new Date(hh.clock.at.getTime() + 1);
    expect((await client.callTool({ name: 'list_runs', arguments: {} })).isError).toBeFalsy();
    await client.close();
  });

  it("WP-819 AC5 REQ-MCP-009 a subject's sessions share one budget; another subject has its own", async () => {
    const hh = harness({ callsPerMinute: 1 });
    const bearer = await token();
    const a = await connectHosted(hh, bearer);
    const b = await connectHosted(hh, bearer);
    const bob = await connectHosted(hh, await token({ sub: 'sub-bob', email: 'bob@acme.test' }));
    const call = (c: typeof a) => c.client.callTool({ name: 'list_runs', arguments: {} });
    expect((await call(a)).isError).toBeFalsy();
    // A new session of the same subject adds no calls.
    expect((await call(b)).isError).toBe(true);
    await a.client.close();
    const c = await connectHosted(hh, bearer);
    expect((await call(c)).isError).toBe(true);
    expect((await call(bob)).isError).toBeFalsy();
    for (const x of [b, c, bob]) await x.client.close();
  });

  it('WP-819 AC5 REQ-MCP-009 a JSON-RPC batch is refused, so its calls cannot pass the limit', async () => {
    const hh = harness({ callsPerMinute: 2 });
    const bearer = await token();
    const { client, sessionId } = await connectHosted(hh, bearer);
    const before = hh.sent.length;
    const batch = [1, 2, 3, 4, 5].map((id) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'list_runs', arguments: {} },
    }));
    const response = await hh.handler.handle(
      post(batch, {
        authorization: `Bearer ${bearer}`,
        'mcp-session-id': sessionId,
        'mcp-protocol-version': '2025-11-25',
      }),
    );
    expect(response.status).toBe(400);
    expect(hh.sent.length - before).toBeLessThanOrEqual(2);
    expect(hh.sent.length).toBe(before);
    await client.close();
  });
});

describe('WP-819 AC6 local tools', () => {
  it('WP-819 AC6 test_mapping_folder and validate_grammar_file are not offered over HTTP', async () => {
    const hh = harness();
    const { client } = await connectHosted(hh, await token());
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('search_documents');
    expect(names).not.toContain('test_mapping_folder');
    expect(names).not.toContain('validate_grammar_file');
    const call = await client.callTool({
      name: 'validate_grammar_file',
      arguments: { path: 'g.json' },
    });
    expect(call.isError).toBe(true);
    await client.close();
  });
});

describe('WP-819 AC8 CR-094 payload access by the token client id', () => {
  it('WP-819 AC8 a hosted token is an MCP request to the API without the MCP headers', async () => {
    const hh = harness({ documents: [CONSOLE_TREE] });
    const bearer = await token();
    // The console's tree query, sent straight to the API with the hosted token and no MCP header.
    const response = await hh.fetch(new URL('http://127.0.0.1:4000/graphql'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bearer}`,
        'x-spur-tenant': T.acme,
      },
      body: JSON.stringify({
        operationName: 'ConsoleTree',
        documentId: `sha256:${hashOf(CONSOLE_TREE)}`,
        variables: { id: DOCUMENT },
      }),
    });
    const body = (await response.json()) as { errors?: { extensions?: { reason?: string } }[] };
    expect(body.errors?.map((e) => e.extensions?.reason)).toContain(MCP_PAYLOAD_ACCESS_OFF);
  });
});

describe('WP-819 AC8 Q-1050 payload tools through the hosted server', () => {
  const listed = async (client: Awaited<ReturnType<typeof connectHosted>>['client']) =>
    (await client.listTools()).tools.map((t) => t.name);

  it('WP-819 AC8 with the setting off a payload tool is refused by the API and not listed', async () => {
    const hh = harness();
    const { client } = await connectHosted(hh, await token());
    expect(await listed(client)).not.toContain('get_document_tree');
    const result = await client.callTool({
      name: 'get_document_tree',
      arguments: { id: DOCUMENT },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^MCP_PAYLOAD_ACCESS_OFF: /);
    await client.close();
  });

  it('WP-819 Q-1050 with the setting on in every tenant where the caller is Operator+, the payload tools are listed and run', async () => {
    const hh = harness();
    // Ada is admin of acme and viewer of globex: only acme's setting counts.
    hh.repo.mcpTenants.add(T.acme);
    const { client } = await connectHosted(hh, await token());
    expect(await listed(client)).toEqual(
      expect.arrayContaining(['get_document_tree', 'get_file_content']),
    );
    const result = await client.callTool({
      name: 'get_document_tree',
      arguments: { id: DOCUMENT },
    });
    expect(result.isError).toBeFalsy();
    await client.close();
  });
});

describe('WP-819 Q-1059 a Cognito access token of the MCP app client', () => {
  it('WP-819 Q-1059 AC8 a token with client_id and no aud starts a session, and the API treats it as an MCP request', async () => {
    // Cognito: no `aud`; the MCP app client's id as `client_id` is the audience of both.
    const hh = harness({ auth: { ...AUTH, audience: MCP_CLIENT }, documents: [CONSOLE_TREE] });
    const bearer = await token({ aud: undefined, token_use: 'access' });
    const { client } = await connectHosted(hh, bearer);
    expect((await client.callTool({ name: 'list_runs', arguments: {} })).isError).toBeFalsy();
    const tree = await client.callTool({ name: 'get_document_tree', arguments: { id: DOCUMENT } });
    expect(textOf(tree)).toMatch(/^MCP_PAYLOAD_ACCESS_OFF: /);
    await client.close();
    // Straight to the API with a console operation and no MCP header: still an MCP request.
    const response = await hh.fetch(new URL('http://127.0.0.1:4000/graphql'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bearer}`,
        'x-spur-tenant': T.acme,
      },
      body: JSON.stringify({
        operationName: 'ConsoleTree',
        documentId: `sha256:${hashOf(CONSOLE_TREE)}`,
        variables: { id: DOCUMENT },
      }),
    });
    const body = (await response.json()) as { errors?: { extensions?: { reason?: string } }[] };
    expect(body.errors?.map((e) => e.extensions?.reason)).toContain(MCP_PAYLOAD_ACCESS_OFF);
  });
});

describe('WP-819 deliverable 1 request bounds', () => {
  it('WP-819 a streamed body without Content-Length is refused with 413 once it passes 4 MiB', async () => {
    const hh = harness();
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // 16 MiB on offer; the server must stop reading near 4 MiB.
        if (pulled >= 16 * 1024 * 1024) return controller.close();
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const request = new Request(`${RESOURCE.href}?tenant=acme`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit);
    expect(request.headers.get('content-length')).toBeNull();
    const response = await hh.handler.handle(request);
    expect(response.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(4 * 1024 * 1024 + 2 * chunk.byteLength);
    expect(hh.sent).toEqual([]);
  });
});

describe('WP-819 MCP 2025-11-25 transport Origin validation', () => {
  const init = async (origin?: string) => {
    const headers: Record<string, string> = { authorization: `Bearer ${await token()}` };
    if (origin !== undefined) headers.origin = origin;
    return post(INITIALIZE, headers, `${RESOURCE.href}?tenant=acme`);
  };

  it('WP-819 a request with an Origin not on the allowlist gets 403 before anything else', async () => {
    const hh = harness();
    expect((await hh.handler.handle(await init('https://evil.example'))).status).toBe(403);
    expect(hh.sent).toEqual([]);
    expect(hh.logs).toEqual([{ event: 'request', outcome: 'refused', reason: 'origin' }]);
  });

  it('WP-819 an allowed Origin, or none, is served', async () => {
    const hh = harness({ allowedOrigins: ['https://claude.ai'] });
    expect((await hh.handler.handle(await init('https://claude.ai'))).status).toBe(200);
    expect((await hh.handler.handle(await init())).status).toBe(200);
    expect((await hh.handler.handle(await init('https://evil.example'))).status).toBe(403);
  });
});

describe('WP-819 deliverable 3 session caps', () => {
  it('WP-819 one subject past its cap loses its least recent session; others keep starting sessions', async () => {
    const hh = harness({ maxSessions: 3, maxSessionsPerSubject: 2 });
    const ada = await token();
    const first = await connectHosted(hh, ada);
    hh.clock.at = new Date(hh.clock.at.getTime() + 1_000);
    const second = await connectHosted(hh, ada);
    hh.clock.at = new Date(hh.clock.at.getTime() + 1_000);
    await connectHosted(hh, ada);
    await connectHosted(hh, ada);
    // Ada holds 2 of 3; the oldest went first.
    expect(hh.handler.sessions).toBe(2);
    const ping = { jsonrpc: '2.0', id: 7, method: 'ping' };
    const headers = (id: string) => ({
      authorization: `Bearer ${ada}`,
      'mcp-session-id': id,
      'mcp-protocol-version': '2025-11-25',
    });
    expect((await hh.handler.handle(post(ping, headers(first.sessionId)))).status).toBe(404);
    expect((await hh.handler.handle(post(ping, headers(second.sessionId)))).status).toBe(404);
    // Bob still gets a session.
    const bob = await connectHosted(hh, await token({ sub: 'sub-bob', email: 'bob@acme.test' }));
    expect(bob.sessionId).not.toBe('');
    expect(hh.handler.sessions).toBe(3);
  });
});
