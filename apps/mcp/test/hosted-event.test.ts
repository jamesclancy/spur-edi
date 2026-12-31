import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostedLog } from '../src/hosted.ts';
import { handleEvent, type McpHttpEvent } from '../src/hosted-lambda.ts';
import { type HostedHarness, hostedHarness, INITIALIZE, token } from './hosted-harness.ts';

// WP-820 (AGENTS.md "Validate every external input with Zod at the boundary"): an API Gateway
// event that is neither a well-formed REST (payload 1.0) nor HTTP API (payload 2.0) event is
// answered 400 with a generic body before the handler sees it, never a TypeError or a malformed
// Request, and nothing the event carried reaches the logs.

const harnesses: HostedHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const hh of harnesses.splice(0)) await hh.handler.close();
});

/** Everything written to stdout and stderr while `run` runs. */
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

const SECRET = 'secret-header-value-7f3a';

const rest = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  httpMethod: 'POST',
  path: '/mcp',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
  multiValueHeaders: { 'content-type': ['application/json'] },
  queryStringParameters: null,
  multiValueQueryStringParameters: null,
  body: JSON.stringify(INITIALIZE),
  isBase64Encoded: false,
  requestContext: { domainName: 'mcp.spur.test' },
  ...over,
});

const http = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  rawPath: '/mcp',
  rawQueryString: '',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
  body: JSON.stringify(INITIALIZE),
  requestContext: { domainName: 'mcp.spur.test', http: { method: 'POST' } },
  ...over,
});

const MALFORMED: [string, unknown][] = [
  ['not an object', 'GET /mcp'],
  ['null', null],
  ['neither shape', { method: 'POST', url: '/mcp' }],
  ['REST: headers not a map', rest({ headers: `authorization: Bearer ${SECRET}` })],
  ['REST: a header value not a string', rest({ headers: { 'x-n': 42, authorization: SECRET } })],
  ['REST: a header name HTTP refuses', rest({ headers: { 'bad name': SECRET } })],
  ['REST: a header value with a line break', rest({ headers: { 'x-a': `a\r\nx-b: ${SECRET}` } })],
  ['REST: missing method', rest({ httpMethod: undefined })],
  ['REST: method not a string', rest({ httpMethod: 7 })],
  ['REST: missing path', rest({ path: undefined })],
  ['REST: path not absolute', rest({ path: '@evil.test/mcp' })],
  ['REST: body not a string', rest({ body: { jsonrpc: '2.0' } })],
  ['REST: numeric body', rest({ body: 12 })],
  ['REST: multi-value header not a list', rest({ multiValueHeaders: { authorization: SECRET } })],
  ['REST: multi-value header list of numbers', rest({ multiValueHeaders: { 'x-n': [1, 2] } })],
  ['REST: multi-value query not a list', rest({ multiValueQueryStringParameters: { a: 'b' } })],
  ['REST: query value not a string', rest({ queryStringParameters: { a: 1 } })],
  ['REST: isBase64Encoded not a boolean', rest({ isBase64Encoded: 'yes' })],
  ['REST: missing requestContext', rest({ requestContext: undefined })],
  ['REST: domain not a host name', rest({ requestContext: { domainName: 'a/b@c' } })],
  ['HTTP: missing method', http({ requestContext: { domainName: 'mcp.spur.test' } })],
  ['HTTP: missing requestContext', http({ requestContext: undefined })],
  ['HTTP: path not a string', http({ rawPath: ['/mcp'] })],
  ['HTTP: headers not a map', http({ headers: [SECRET] })],
  ['HTTP: body not a string', http({ body: 5 })],
];

describe('WP-820 malformed API Gateway events are answered 400', () => {
  it.each(MALFORMED)(
    'WP-820 REQ-SEC-018 %s: 400, a generic body, the handler not called, nothing logged from the event',
    async (_name, event) => {
      const hh = hostedHarness();
      harnesses.push(hh);
      const handle = vi.spyOn(hh.handler, 'handle');
      const lines: Parameters<HostedLog>[0][] = [];
      let result: Awaited<ReturnType<typeof handleEvent>> | undefined;
      const output = await captured(async () => {
        result = await handleEvent(hh.handler, event, (line) => lines.push(line));
      });
      expect(result?.statusCode).toBe(400);
      expect(result?.headers['content-type']).toBe('application/json');
      expect(JSON.parse(result?.body ?? '')).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Bad Request' },
      });
      expect(handle).not.toHaveBeenCalled();
      expect(lines).toEqual([{ event: 'request', outcome: 'refused', reason: 'malformed_event' }]);
      const everything = [JSON.stringify(lines), output, result?.body ?? ''].join('\n');
      expect(everything).not.toContain(SECRET);
      expect(everything.toLowerCase()).not.toContain('authorization');
    },
  );

  it('WP-820 well-formed events of both shapes still reach the handler', async () => {
    const hh = hostedHarness();
    harnesses.push(hh);
    expect((await handleEvent(hh.handler, rest())).statusCode).toBe(401);
    expect((await handleEvent(hh.handler, http())).statusCode).toBe(401);
    // API Gateway sends null for absent maps and bodies.
    const bare = await handleEvent(
      hh.handler,
      rest({
        httpMethod: 'GET',
        path: '/.well-known/oauth-protected-resource/mcp',
        headers: null,
        multiValueHeaders: null,
        body: null,
      }),
    );
    expect(bare.statusCode).toBe(200);
  });
});

describe('WP-820 AC5 HTTP API (payload 2.0) events', () => {
  it('WP-820 AC5 REQ-SEC-018 a 2.0 event with a token, refused or started, logs no token and no Authorization header', async () => {
    const hh = hostedHarness();
    harnesses.push(hh);
    const good = await token();
    const expired = await token({ exp: 1 });
    const event = (bearer: string): McpHttpEvent => ({
      rawPath: '/mcp',
      rawQueryString: 'tenant=acme',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify(INITIALIZE),
      requestContext: { domainName: 'mcp.spur.test', http: { method: 'POST' } },
    });
    let started = 0;
    const output = await captured(async () => {
      expect((await handleEvent(hh.handler, event(expired))).statusCode).toBe(401);
      expect((await handleEvent(hh.handler, event('not-a-jwt-but-secret'))).statusCode).toBe(401);
      started = (await handleEvent(hh.handler, event(good))).statusCode;
    });
    expect(started).toBe(200);
    expect(hh.logs.some((l) => l.outcome === 'started')).toBe(true);
    expect(hh.logs.some((l) => l.outcome === 'refused')).toBe(true);
    const everything = [...hh.logs.map((l) => JSON.stringify(l)), output].join('\n');
    for (const secret of [good, expired, 'not-a-jwt-but-secret']) {
      expect(everything).not.toContain(secret);
    }
    expect(everything.toLowerCase()).not.toContain('authorization');
    expect(everything).not.toMatch(/bearer/i);
  });
});
