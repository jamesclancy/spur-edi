import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  eventToRequest,
  handleEvent,
  lambdaLog,
  type McpHttpEvent,
  type McpRestEvent,
} from '../src/hosted-lambda.ts';
import {
  connectHosted,
  type HostedHarness,
  hostedHarness,
  INITIALIZE,
  token,
} from './hosted-harness.ts';

// WP-820 AC5 (REQ-SEC-018, REQ-CON-008): what the hosted server's handler logs holds no
// `Authorization` header and no token, on every path a request can take; and the REST API
// (payload format 1.0) events the WP-820 route sends reach the same handler.

const harnesses: HostedHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const hh of harnesses.splice(0)) await hh.handler.close();
});

/** Everything written to stdout and stderr while `run` runs, beside the handler's log lines. */
async function captured(run: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const keep = (chunk: unknown) => {
    out.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(keep);
  vi.spyOn(process.stderr, 'write').mockImplementation(keep);
  try {
    await run();
  } finally {
    vi.restoreAllMocks();
  }
  return out.join('');
}

/** A REST API proxy event (payload format 1.0) for the MCP endpoint. */
const restEvent = (over: Partial<McpRestEvent> = {}): McpRestEvent => ({
  httpMethod: 'POST',
  path: '/mcp',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  multiValueHeaders: {
    'content-type': ['application/json'],
    accept: ['application/json, text/event-stream'],
  },
  queryStringParameters: { tenant: 'acme' },
  multiValueQueryStringParameters: { tenant: ['acme'] },
  body: JSON.stringify(INITIALIZE),
  isBase64Encoded: false,
  requestContext: { domainName: 'mcp.spur.test' },
  ...over,
});

const withAuth = (value: string, over: Partial<McpRestEvent> = {}) =>
  restEvent({
    headers: { ...restEvent().headers, authorization: value },
    multiValueHeaders: { ...restEvent().multiValueHeaders, authorization: [value] },
    ...over,
  });

describe('WP-820 AC5 the hosted handler logs no Authorization header and no token', () => {
  it('WP-820 AC5 REQ-SEC-018 refused, started, called and rate-limited requests log only event, outcome and reason', async () => {
    const hh = hostedHarness({ callsPerMinute: 1, allowedOrigins: ['https://ok.test'] });
    harnesses.push(hh);
    const good = await token();
    const expired = await token({ exp: 1 });
    const foreign = await token({}, { foreignKey: true });
    const noScope = await token({ scope: 'openid' });
    const secrets = [good, expired, foreign, noScope, 'not-a-jwt-but-secret'];
    let sessionId = '';
    const output = await captured(async () => {
      // Refused: no token, a malformed one, an expired one, another key's, no scope, a bad origin.
      await handleEvent(hh.handler, restEvent());
      await handleEvent(hh.handler, withAuth('Bearer not-a-jwt-but-secret'));
      await handleEvent(hh.handler, withAuth(`Bearer ${expired}`));
      await handleEvent(hh.handler, withAuth(`Bearer ${foreign}`));
      await handleEvent(hh.handler, withAuth(`Bearer ${noScope}`));
      await handleEvent(
        hh.handler,
        withAuth(`Bearer ${good}`, {
          headers: { ...withAuth(`Bearer ${good}`).headers, origin: 'https://evil.test' },
        }),
      );
      // Started through the REST adapter, then a client session with two calls, the second over
      // the per-minute limit.
      const started = await handleEvent(hh.handler, withAuth(`Bearer ${good}`));
      expect(started.statusCode).toBe(200);
      const { client, sessionId: id } = await connectHosted(hh, good);
      sessionId = id;
      await client.callTool({ name: 'get_trace', arguments: { artifactId: 'x' } });
      const limited = await client.callTool({ name: 'get_trace', arguments: { artifactId: 'x' } });
      expect(limited.isError).toBe(true);
      await client.close();
    });
    const lines = hh.logs.map((line) => JSON.stringify(line));
    expect(hh.logs.map((l) => l.reason)).toEqual(
      expect.arrayContaining(['missing', 'origin', 'scope', 'rate_limited']),
    );
    expect(hh.logs.some((l) => l.outcome === 'started')).toBe(true);
    for (const line of hh.logs) {
      expect(Object.keys(line).every((k) => ['event', 'outcome', 'reason'].includes(k))).toBe(true);
    }
    const everything = [...lines, output].join('\n');
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(sessionId).not.toBe('');
    expect(everything).not.toContain(sessionId);
    expect(everything.toLowerCase()).not.toContain('authorization');
    expect(everything).not.toMatch(/bearer/i);
  });

  it('WP-820 AC5 the Lambda log sink writes one JSON line of event, outcome and reason, and drops anything else', async () => {
    const output = await captured(async () => {
      const smuggled = {
        event: 'token',
        outcome: 'refused',
        reason: 'invalid',
        authorization: 'Bearer secret-token',
        token: 'secret-token',
      };
      lambdaLog(smuggled);
      lambdaLog({ event: 'session', outcome: 'started' });
    });
    const written = output.trim().split('\n');
    expect(written.map((l) => JSON.parse(l) as unknown)).toEqual([
      { level: 'info', event: 'token', outcome: 'refused', reason: 'invalid' },
      { level: 'info', event: 'session', outcome: 'started' },
    ]);
    expect(output).not.toContain('secret-token');
  });
});

describe('WP-820 deliverable 2 the REST API route (payload format 1.0)', () => {
  it('WP-820 a REST event becomes the same Request: path, query, headers, base64 body, domain', async () => {
    const request = eventToRequest(
      restEvent({
        multiValueQueryStringParameters: { tenant: ['acme'], q: ['a b', 'c&d'] },
        multiValueHeaders: { 'x-two': ['1', '2'], 'content-type': ['application/json'] },
        body: Buffer.from('{"a":1}').toString('base64'),
        isBase64Encoded: true,
      }),
    );
    expect(request.url).toBe('https://mcp.spur.test/mcp?tenant=acme&q=a+b&q=c%26d');
    expect(request.method).toBe('POST');
    expect(request.headers.get('x-two')).toBe('1, 2');
    expect(await request.json()).toEqual({ a: 1 });
    // Single-value maps only, no domain, a GET without a body.
    const bare = eventToRequest({
      httpMethod: 'get',
      path: '/.well-known/oauth-protected-resource/mcp',
      headers: { accept: 'application/json' },
      queryStringParameters: { a: '1' },
      body: null,
      requestContext: {},
    });
    expect(bare.url).toBe('https://localhost/.well-known/oauth-protected-resource/mcp?a=1');
    expect(bare.headers.get('accept')).toBe('application/json');
    expect(bare.body).toBeNull();
    const nothing = eventToRequest({ httpMethod: 'DELETE', path: '/mcp', requestContext: {} });
    expect(nothing.url).toBe('https://localhost/mcp');
  });

  it('WP-820 the metadata, a 401 and a session start are served through REST events', async () => {
    const hh = hostedHarness();
    harnesses.push(hh);
    const metadata = await handleEvent(
      hh.handler,
      restEvent({
        httpMethod: 'GET',
        path: '/.well-known/oauth-protected-resource/mcp',
        body: null,
        multiValueQueryStringParameters: null,
        queryStringParameters: null,
      }),
    );
    expect(metadata.statusCode).toBe(200);
    expect(JSON.parse(metadata.body)).toMatchObject({ resource: 'https://mcp.spur.test/mcp' });
    expect((await handleEvent(hh.handler, restEvent())).statusCode).toBe(401);
    const started = await handleEvent(hh.handler, withAuth(`Bearer ${await token()}`));
    expect(started.statusCode).toBe(200);
    expect(started.headers['mcp-session-id']).toBeTruthy();
  });

  it('WP-820 HTTP API events (payload format 2.0) still work', () => {
    const event: McpHttpEvent = {
      rawPath: '/mcp',
      rawQueryString: 'tenant=acme',
      headers: {},
      requestContext: { domainName: 'mcp.spur.test', http: { method: 'POST' } },
    };
    expect(eventToRequest(event).url).toBe('https://mcp.spur.test/mcp?tenant=acme');
  });
});
