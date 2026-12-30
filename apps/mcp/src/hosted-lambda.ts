import { SystemClock } from '@spur/adapters-local';
import { parseHostedEnv } from './config.ts';
import { createHostedHandler, type HostedHandler, type HostedLog } from './hosted.ts';
import { createTokenChecker } from './hosted-auth.ts';

// The hosted server's Lambda entry point (WP-819; the function, route and WAF are WP-820's). It
// adapts API Gateway HTTP API (payload format 2.0) events to the shared handler. The response is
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

export interface McpHttpResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: false;
}

/** The web Request an event describes. */
export function eventToRequest(event: McpHttpEvent): Request {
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
  event: McpHttpEvent,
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

const log: HostedLog = (line) =>
  process.stdout.write(`${JSON.stringify({ level: 'info', ...line })}\n`);

/** The Lambda handler: configuration from the environment, read once per instance. */
export async function handler(event: McpHttpEvent): Promise<McpHttpResult> {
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
      log,
    });
  }
  return handleEvent(shared, event);
}
