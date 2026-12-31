import { SystemClock } from '@spur/adapters-local';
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

export interface McpHttpEvent {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: { domainName?: string; http: { method: string } };
}

/** A REST API Lambda proxy event (payload format 1.0), as the WP-820 route sends it. */
export interface McpRestEvent {
  httpMethod: string;
  path: string;
  headers?: Record<string, string | undefined> | null;
  multiValueHeaders?: Record<string, string[] | undefined> | null;
  queryStringParameters?: Record<string, string | undefined> | null;
  multiValueQueryStringParameters?: Record<string, string[] | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext: { domainName?: string };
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
      ...(event.requestContext.domainName === undefined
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

/** The web Request an event describes. */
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

/** Runs one event through `handler`, buffering the response. */
export async function handleEvent(
  handler: HostedHandler,
  event: McpHttpEvent | McpRestEvent,
): Promise<McpHttpResult> {
  const request = eventToRequest(event);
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
export async function handler(event: McpHttpEvent | McpRestEvent): Promise<McpHttpResult> {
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
  return handleEvent(shared, event);
}
