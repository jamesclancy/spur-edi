import { randomBytes } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isJSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Clock } from '@spur/ports';
import { z } from 'zod';
import { createSpurApiClient, type Fetch, TENANT_HEADER, ToolFailure } from './client.ts';
import { toolError } from './data-block.ts';
import { SessionTenantsQuery } from './documents.ts';
import {
  type HostedAuthConfig,
  KeysUnavailable,
  METADATA_PATH,
  metadataUrl,
  protectedResourceMetadata,
  type TokenChecker,
  wwwAuthenticate,
} from './hosted-auth.ts';
import { createSpurMcpServer, pinProtocolVersion } from './server.ts';

// The hosted MCP server (WP-819, REQ-MCP-001 to REQ-MCP-003, REQ-MCP-009): the pinned protocol's
// streamable HTTP transport, served by the SDK's web-standard transport (Request in, Response out),
// so the Node server and the Lambda handler share it and no web framework is imported (ADR-013
// condition 4). Every request is checked by hosted-auth.ts first. A session starts with a valid
// token and a tenant the caller belongs to, by the API's `me`; it is bound to the token's subject
// and that tenant, and every API request it makes carries the caller's latest token and the tenant.
// The hosted server never offers the local tools. Tokens and session ids are never logged.

/** REQ-MCP-009: tool calls per session per minute, by default. */
export const CALLS_PER_MINUTE = 60;
/** A session unused this long is closed. */
export const SESSION_IDLE_MS = 30 * 60_000;
/** At most this many open sessions per process; a new one beyond it is refused with 503. */
export const MAX_SESSIONS = 1_000;
/** At most this many per subject: a new one beyond it closes that subject's least recent one. */
export const MAX_SESSIONS_PER_SUBJECT = 10;
/** Largest request body read (the SDK's own default). */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MINUTE_MS = 60_000;

/** The query parameter naming the tenant of a new session; the tenant header works too. */
export const TENANT_PARAM = 'tenant';

/** One structured line per refused request or session event; never a token or session id. */
export type HostedLog = (line: { event: string; outcome: string; reason?: string }) => void;

export interface HostedDeps {
  auth: HostedAuthConfig;
  tokens: TokenChecker;
  /** The API's GraphQL endpoint. */
  endpoint: URL;
  clock: Clock;
  fetch?: Fetch;
  callsPerMinute?: number;
  idleMs?: number;
  maxSessions?: number;
  maxSessionsPerSubject?: number;
  /**
   * Browser origins allowed to call the endpoint (MCP 2025-11-25 transport, DNS rebinding). A
   * request with any other `Origin` is refused with 403; one without `Origin` is allowed.
   */
  allowedOrigins?: readonly string[];
  log?: HostedLog;
}

interface Session {
  subject: string;
  tenantId: string;
  slug: string;
  /** The latest access token the subject sent; the API client reads it at each request. */
  token: string;
  lastSeen: number;
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
}

export interface HostedHandler {
  handle(request: Request): Promise<Response>;
  /** Open sessions, for tests and metrics. */
  readonly sessions: number;
  close(): Promise<void>;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** A JSON-RPC error answered outside the transport (no request id is known). */
const rpcError = (
  status: number,
  code: number,
  message: string,
  headers?: Record<string, string>,
) => json(status, { jsonrpc: '2.0', id: null, error: { code, message } }, headers);

const tenantsResult = z.object({
  me: z.object({
    memberships: z.array(z.object({ tenant: z.object({ id: z.string(), slug: z.string() }) })),
  }),
});

export function createHostedHandler(deps: HostedDeps): HostedHandler {
  const { auth, tokens, clock } = deps;
  const limit = deps.callsPerMinute ?? CALLS_PER_MINUTE;
  const idleMs = deps.idleMs ?? SESSION_IDLE_MS;
  const maxSessions = deps.maxSessions ?? MAX_SESSIONS;
  const perSubject = deps.maxSessionsPerSubject ?? MAX_SESSIONS_PER_SUBJECT;
  const origins = new Set(deps.allowedOrigins ?? []);
  const sessions = new Map<string, Session>();
  /**
   * REQ-MCP-009: start times of each subject's tool calls in the last minute, oldest first. One
   * budget for all of a subject's sessions, so opening more sessions adds no calls; it outlives
   * the sessions until its calls age out.
   */
  const budgets = new Map<string, number[]>();
  const metadataPaths = new Set([METADATA_PATH, metadataUrl(auth.resource).pathname]);
  const mcpPath = auth.resource.pathname;
  const log: HostedLog = deps.log ?? (() => {});

  const unauthorized = (refused: boolean) =>
    rpcError(401, -32001, 'Unauthorized', {
      'www-authenticate': wwwAuthenticate(auth, refused ? 'invalid_token' : undefined),
    });

  const end = async (id: string) => {
    const session = sessions.get(id);
    if (session === undefined) return;
    sessions.delete(id);
    await session.server.close().catch(() => {});
  };

  const sweep = async (now: number) => {
    for (const [id, session] of sessions) {
      if (now - session.lastSeen > idleMs) await end(id);
    }
    for (const [subject, calls] of budgets) {
      if (calls.every((at) => now - at >= MINUTE_MS)) budgets.delete(subject);
    }
  };

  /** The tenant of a new session, by the API's `me` with the caller's own token. */
  async function tenantOf(token: string, named: string) {
    const client = createSpurApiClient({
      endpoint: deps.endpoint,
      apiKey: token,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    const { me } = await client.request(null, SessionTenantsQuery, {}, tenantsResult);
    return me.memberships.find((m) => m.tenant.slug === named || m.tenant.id === named)?.tenant;
  }

  async function start(request: Request, subject: string, token: string, body: unknown) {
    if (!isJSONRPCRequest(body) || body.method !== 'initialize') {
      return rpcError(400, -32000, 'No session: send initialize first');
    }
    const named = namedTenant(request);
    if (named === null) {
      return rpcError(400, -32000, `Name a tenant: ?${TENANT_PARAM}=<slug> on the server URL`);
    }
    let tenant: { id: string; slug: string } | undefined;
    try {
      tenant = await tenantOf(token, named);
    } catch (error) {
      const code = error instanceof ToolFailure ? error.code : 'INTERNAL';
      log({ event: 'session', outcome: 'refused', reason: code });
      if (code === 'UNAUTHENTICATED') return unauthorized(true);
      if (code === 'FORBIDDEN') return rpcError(403, -32003, 'The Spur API refused the caller');
      return rpcError(503, -32000, 'The Spur API could not be reached');
    }
    if (tenant === undefined) {
      log({ event: 'session', outcome: 'refused', reason: 'tenant' });
      return rpcError(403, -32003, 'You are not a member of that tenant');
    }
    const now = clock.now().getTime();
    await sweep(now);
    // A subject over its own cap loses its least recently used session, so no one user can fill
    // the process cap and lock everyone else out.
    const own = [...sessions].filter(([, s]) => s.subject === subject);
    if (own.length >= perSubject) {
      own.sort(([, a], [, b]) => a.lastSeen - b.lastSeen);
      for (const [oldId] of own.slice(0, own.length - perSubject + 1)) await end(oldId);
      log({ event: 'session', outcome: 'evicted', reason: 'subject_cap' });
    }
    if (sessions.size >= maxSessions) {
      log({ event: 'session', outcome: 'refused', reason: 'capacity' });
      return rpcError(503, -32000, 'Too many open sessions; try again later');
    }
    const id = randomBytes(32).toString('base64url');
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessionclosed: () => end(id),
    });
    const session: Session = {
      subject,
      tenantId: tenant.id,
      slug: tenant.slug,
      token,
      lastSeen: now,
      transport,
      server: createSpurMcpServer({
        client: createSpurApiClient({
          endpoint: deps.endpoint,
          apiKey: () => session.token,
          tenant: tenant.id,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        }),
        clock,
        mode: 'hosted',
      }),
    };
    await session.server.connect(pinProtocolVersion(transport));
    sessions.set(id, session);
    log({ event: 'session', outcome: 'started' });
    return transport.handleRequest(request, { parsedBody: body });
  }

  /** REQ-MCP-009: the retry time in seconds when the subject has used its calls, else null. */
  function overLimit(subject: string, now: number): number | null {
    const calls = budgets.get(subject) ?? [];
    budgets.set(subject, calls);
    while (calls.length > 0 && now - (calls[0] ?? 0) >= MINUTE_MS) calls.shift();
    if (calls.length < limit) {
      calls.push(now);
      return null;
    }
    return Math.max(1, Math.ceil(((calls[0] ?? now) + MINUTE_MS - now) / 1000));
  }

  async function handleMcp(request: Request): Promise<Response> {
    // MCP 2025-11-25 transport: a present, invalid Origin is refused with 403 (DNS rebinding).
    const origin = request.headers.get('origin');
    if (origin !== null && !origins.has(origin)) {
      log({ event: 'request', outcome: 'refused', reason: 'origin' });
      return rpcError(403, -32003, 'Origin not allowed');
    }
    let check: Awaited<ReturnType<TokenChecker['check']>>;
    try {
      check = await tokens.check(request.headers.get('authorization'));
    } catch (error) {
      if (!(error instanceof KeysUnavailable)) throw error;
      log({ event: 'token', outcome: 'refused', reason: 'keys' });
      return rpcError(503, -32000, 'The identity provider could not be reached');
    }
    if (!check.ok) {
      log({ event: 'token', outcome: 'refused', reason: check.reason });
      if (check.reason === 'scope') {
        // RFC 6750 section 3.1: a valid token without the scope is 403 insufficient_scope.
        return rpcError(403, -32003, 'Insufficient scope', {
          'www-authenticate': wwwAuthenticate(auth, 'insufficient_scope'),
        });
      }
      return unauthorized(check.reason !== 'missing');
    }
    let body: unknown;
    if (request.method === 'POST') {
      const parsed = await readJson(request);
      if (parsed instanceof Response) return parsed;
      body = parsed.body;
      // Protocol 2025-11-25 has no JSON-RPC batches; refusing them keeps every call counted.
      if (Array.isArray(body)) return rpcError(400, -32600, 'Batches are not supported');
    }
    const id = request.headers.get('mcp-session-id');
    if (id === null) {
      if (request.method !== 'POST') return rpcError(400, -32000, 'No session');
      return start(request, check.subject, check.token, body);
    }
    const now = clock.now().getTime();
    const session = sessions.get(id);
    // REQ-MCP-003: another subject's session is answered as unknown, with nothing passed on.
    if (session === undefined || session.subject !== check.subject) {
      return rpcError(404, -32001, 'Session not found');
    }
    if (now - session.lastSeen > idleMs) {
      await end(id);
      return rpcError(404, -32001, 'Session not found');
    }
    const named = namedTenant(request);
    if (named !== null && named !== session.slug && named !== session.tenantId) {
      log({ event: 'session', outcome: 'refused', reason: 'tenant' });
      return rpcError(403, -32003, 'This session is bound to another tenant');
    }
    session.token = check.token;
    session.lastSeen = now;
    if (isJSONRPCRequest(body) && body.method === 'tools/call') {
      const retry = overLimit(session.subject, now);
      if (retry !== null) {
        log({ event: 'tool_call', outcome: 'refused', reason: 'rate_limited' });
        const message = `More than ${limit} tool calls in a minute; retry after ${retry} seconds`;
        return json(
          200,
          { jsonrpc: '2.0', id: body.id, result: toolError('RATE_LIMITED', message, '') },
          { 'retry-after': String(retry) },
        );
      }
    }
    return session.transport.handleRequest(
      request,
      request.method === 'POST' ? { parsedBody: body } : undefined,
    );
  }

  return {
    async handle(request) {
      const url = new URL(request.url);
      if (metadataPaths.has(url.pathname)) {
        if (request.method !== 'GET') return rpcError(405, -32000, 'Method not allowed');
        return json(200, protectedResourceMetadata(auth), { 'cache-control': 'max-age=300' });
      }
      if (url.pathname !== mcpPath) return json(404, { error: 'not_found' });
      return handleMcp(request);
    },
    get sessions() {
      return sessions.size;
    },
    async close() {
      for (const id of [...sessions.keys()]) await end(id);
    },
  };
}

/** The tenant a request names, by query parameter or header; null when none. */
function namedTenant(request: Request): string | null {
  const named =
    new URL(request.url).searchParams.get(TENANT_PARAM) ?? request.headers.get(TENANT_HEADER);
  const trimmed = named?.trim();
  return trimmed ? trimmed : null;
}

/**
 * The POST body as JSON, or the error response: 413 as soon as more than MAX_BODY_BYTES arrive,
 * declared or not (the stream is read with a running count and cancelled), 400 for bad JSON.
 */
async function readJson(request: Request): Promise<{ body: unknown } | Response> {
  const tooLarge = () => rpcError(413, -32000, 'Request body too large');
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES) return tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  for (;;) {
    const next = await reader?.read();
    if (next === undefined || next.done) break;
    size += next.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader?.cancel().catch(() => {});
      return tooLarge();
    }
    chunks.push(next.value);
  }
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
  } catch {
    return rpcError(400, -32700, 'Parse error');
  }
}
