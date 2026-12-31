import { SystemClock } from '@spur/adapters-local';
import { z } from 'zod';
import { parseHostedEnv } from './config.ts';
import { createHostedHandler, type HostedHandler, type HostedLog } from './hosted.ts';
import { createTokenChecker } from './hosted-auth.ts';

// The hosted server's Lambda entry point (WP-819; the function, route and WAF are WP-820's). It
// adapts API Gateway events to the shared handler: REST API proxy events (payload format 1.0),
// which the WP-820 route sends because AWS WAF attaches to REST API stages, and HTTP API events
// (payload format 2.0). The response, the same shape for both, is
// buffered, so the standalone SSE stream (GET) is answered 405, which the protocol allows. Sessions
// live in the instance's memory: a request that reaches another instance gets 404 and the client
// starts a new session.

// An HTTP header name (RFC 9110 token) and a value without the line breaks or NUL a Request refuses.
const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const headerValue = z.string().regex(/^[^\r\n\0]*$/);
const headerMap = z.record(headerName, headerValue.optional());
const stringMap = z.record(z.string(), z.string().optional());
const listMap = z.record(z.string(), z.array(z.string()).optional());
// Request paths are absolute, so they can't move the URL's host (`@evil.test`, `//evil.test`).
const path = z.string().regex(/^\/(?!\/)/);
const method = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const domainName = z.string().regex(/^[A-Za-z0-9.-]+(:\d+)?$/);

/** An HTTP API event (payload format 2.0), the fields the adapter reads. */
const httpEventSchema = z.object({
  rawPath: path,
  rawQueryString: z.string().optional(),
  headers: headerMap.optional(),
  body: z.string().optional(),
  isBase64Encoded: z.boolean().optional(),
  requestContext: z.object({
    domainName: domainName.optional(),
    http: z.object({ method }),
  }),
});

/** A REST API Lambda proxy event (payload format 1.0), as the WP-820 route sends it. */
const restEventSchema = z.object({
  httpMethod: method,
  path,
  headers: headerMap.nullish(),
  multiValueHeaders: z.record(headerName, z.array(headerValue).optional()).nullish(),
  queryStringParameters: stringMap.nullish(),
  multiValueQueryStringParameters: listMap.nullish(),
  body: z.string().nullish(),
  isBase64Encoded: z.boolean().nullish(),
  requestContext: z.object({ domainName: domainName.nullish() }),
});

export type McpHttpEvent = z.input<typeof httpEventSchema>;
export type McpRestEvent = z.input<typeof restEventSchema>;

/**
 * The event, if it is a well-formed REST or HTTP API event, else undefined (WP-820: Zod at the
 * boundary). A REST event is told apart by its `httpMethod`.
 */
export function parseEvent(input: unknown): McpHttpEvent | McpRestEvent | undefined {
  const isRestShape = typeof input === 'object' && input !== null && 'httpMethod' in input;
  const parsed = (isRestShape ? restEventSchema : httpEventSchema).safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

/** The payload 2.0 shape of a REST event: lists of values are joined as HTTP joins them. */
function fromRest(event: McpRestEvent): McpHttpEvent {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers[name] = value;
  }
  for (const [name, values] of Object.entries(event.multiValueHeaders ?? {})) {
    if (values !== undefined && values.length > 0) headers[name] = values.join(', ');
  }
  const query = new URLSearchParams();
  const multi = event.multiValueQueryStringParameters;
  if (multi) {
    for (const [name, values] of Object.entries(multi)) {
      for (const value of values ?? []) query.append(name, value);
    }
  } else {
    for (const [name, value] of Object.entries(event.queryStringParameters ?? {})) {
      if (value !== undefined) query.append(name, value);
    }
  }
  return {
    rawPath: event.path,
    rawQueryString: query.toString(),
    headers,
    ...(event.body == null ? {} : { body: event.body }),
    isBase64Encoded: event.isBase64Encoded === true,
    requestContext: {
      ...(event.requestContext.domainName == null
        ? {}
        : { domainName: event.requestContext.domainName }),
      http: { method: event.httpMethod },
    },
  };
}

const isRest = (event: McpHttpEvent | McpRestEvent): event is McpRestEvent => 'httpMethod' in event;

export interface McpHttpResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: false;
}

/** The web Request a well-formed event describes; `handleEvent` checks events with `parseEvent`. */
export function eventToRequest(input: McpHttpEvent | McpRestEvent): Request {
  const event = isRest(input) ? fromRest(input) : input;
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const host = event.requestContext.domainName ?? 'localhost';
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(name, value);
  }
  const method = event.requestContext.http.method.toUpperCase();
  const hasBody = event.body !== undefined && method !== 'GET' && method !== 'HEAD';
  return new Request(`https://${host}${event.rawPath}${query}`, {
    method,
    headers,
    ...(hasBody
      ? { body: event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64') : event.body }
      : {}),
  });
}

const badRequest = (): McpHttpResult => ({
  statusCode: 400,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32600, message: 'Bad Request' },
  }),
  isBase64Encoded: false,
});

/**
 * Runs one event through `handler`, buffering the response. An event that is not a well-formed
 * REST or HTTP API event, or that no Request can be built from, is answered 400 with a generic
 * body and logged by reason only: nothing it carried reaches `log` or the answer.
 */
export async function handleEvent(
  handler: HostedHandler,
  input: unknown,
  log: HostedLog = () => {},
): Promise<McpHttpResult> {
  const event = parseEvent(input);
  let request: Request | undefined;
  if (event !== undefined) {
    try {
      request = eventToRequest(event);
    } catch {
      // The schema rules out what the Request constructor refuses; this is a backstop.
      request = undefined;
    }
  }
  if (request === undefined) {
    log({ event: 'request', outcome: 'refused', reason: 'malformed_event' });
    return badRequest();
  }
  const response =
    request.method === 'GET' && request.headers.has('mcp-session-id')
      ? new Response(null, { status: 405, headers: { allow: 'POST, DELETE' } })
      : await handler.handle(request);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    statusCode: response.status,
    headers,
    body: await response.text(),
    isBase64Encoded: false,
  };
}

let shared: HostedHandler | undefined;

/**
 * The function's log sink (WP-820 AC5): one JSON line of `event`, `outcome` and `reason` only, so
 * no other field, a token or a header among them, can reach the log whatever a caller passes.
 */
export const lambdaLog: HostedLog = ({ event, outcome, reason }) =>
  process.stdout.write(
    `${JSON.stringify({ level: 'info', event, outcome, ...(reason === undefined ? {} : { reason }) })}\n`,
  );

/** The Lambda handler: configuration from the environment, read once per instance. */
export async function handler(event: unknown): Promise<McpHttpResult> {
  if (shared === undefined) {
    const config = parseHostedEnv(process.env);
    const clock = new SystemClock();
    shared = createHostedHandler({
      auth: config.auth,
      tokens: createTokenChecker(config.auth, { clock }),
      endpoint: config.endpoint,
      clock,
      callsPerMinute: config.callsPerMinute,
      allowedOrigins: config.allowedOrigins,
      log: lambdaLog,
    });
  }
  return handleEvent(shared, event, lambdaLog);
}
