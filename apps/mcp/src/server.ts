import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ErrorCode,
  isJSONRPCNotification,
  isJSONRPCRequest,
  type JSONRPCMessage,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';
import type { Clock } from '@spur/ports';
import { z } from 'zod';
import { newToolCall, type SpurApiClient, ToolFailure } from './client.ts';
import { DATA_NOTE, dataResult, type TextResult, toolError } from './data-block.ts';
import { GetDocumentQuery, GetTraceQuery, SearchDocumentsQuery } from './documents.ts';

// The Spur MCP server (WP-816, ADR-013): the first read tools over the GraphQL API. Every tool is a
// thin client of one persisted operation, made with the caller's own key, so the API applies the
// tenant, role and scope checks (REQ-MCP-003). No tool takes a tenant id or a credential.

/** The one protocol version the server speaks (REQ-MCP-001); clients asking for another are refused. */
export const PINNED_PROTOCOL_VERSION = '2025-11-25';
if (!SUPPORTED_PROTOCOL_VERSIONS.includes(PINNED_PROTOCOL_VERSION)) {
  throw new Error(`The MCP SDK does not implement protocol ${PINNED_PROTOCOL_VERSION}`);
}

export const TOOL_NAMES = ['search_documents', 'get_document', 'get_trace'] as const;

const PAGE_DEFAULT = 50;
const PAGE_MAX = 200;
const DAY_MS = 24 * 3600_000;

/**
 * Wraps a transport so the session is served only after the client has negotiated the pinned
 * protocol version (REQ-MCP-001). The SDK alone would answer `initialize` with its latest version,
 * leave the refusal to the client, and serve tools to a client that never initialised.
 *
 * - `initialize` for any other version, or a missing one, is answered -32602 and the session stays
 *   refused: every later request but `ping` is answered -32600 and nothing reaches the server.
 * - Until `initialize` with the pinned version has succeeded and `notifications/initialized` has
 *   arrived, every request but `initialize` and `ping` is answered -32600; notifications and
 *   responses are dropped.
 * - A second `initialize` is refused. A batch (JSON array; MCP has none since 2025-06-18) is never
 *   passed on: each request in it is answered -32600.
 */
export function pinProtocolVersion(inner: Transport): Transport {
  let state: 'new' | 'initializing' | 'ready' | 'refused' = 'new';
  const outer: Transport = {
    start: () => inner.start(),
    send: (message, options) => inner.send(message, options),
    close: () => inner.close(),
  };
  const refuse = (id: string | number, code: number, message: string, data?: unknown) => {
    void inner
      .send({
        jsonrpc: '2.0',
        id,
        error: { code, message, ...(data === undefined ? {} : { data }) },
      })
      .catch((error: unknown) => outer.onerror?.(error as Error));
  };
  const notInitialised = (id: string | number) =>
    refuse(
      id,
      ErrorCode.InvalidRequest,
      `Session not initialised with protocol ${PINNED_PROTOCOL_VERSION}`,
    );
  inner.onclose = () => outer.onclose?.();
  inner.onerror = (error) => outer.onerror?.(error);
  inner.onmessage = (message: JSONRPCMessage, extra) => {
    const raw: unknown = message;
    if (Array.isArray(raw)) {
      for (const item of raw) if (isJSONRPCRequest(item)) notInitialised(item.id);
      return;
    }
    if (isJSONRPCRequest(message)) {
      if (message.method === 'ping') {
        outer.onmessage?.(message, extra);
        return;
      }
      if (message.method === 'initialize') {
        if (state !== 'new') {
          refuse(message.id, ErrorCode.InvalidRequest, 'The session is already initialised');
          return;
        }
        const requested = (message.params as { protocolVersion?: unknown } | undefined)
          ?.protocolVersion;
        if (requested !== PINNED_PROTOCOL_VERSION) {
          state = 'refused';
          refuse(message.id, ErrorCode.InvalidParams, 'Unsupported protocol version', {
            supported: [PINNED_PROTOCOL_VERSION],
            requested: requested ?? null,
          });
          return;
        }
        state = 'initializing';
        outer.onmessage?.(message, extra);
        return;
      }
      if (state !== 'ready') {
        notInitialised(message.id);
        return;
      }
      outer.onmessage?.(message, extra);
      return;
    }
    if (state === 'ready') {
      outer.onmessage?.(message, extra);
      return;
    }
    if (
      state === 'initializing' &&
      isJSONRPCNotification(message) &&
      message.method === 'notifications/initialized'
    ) {
      state = 'ready';
      outer.onmessage?.(message, extra);
    }
  };
  return outer;
}

const id = () => z.uuid();
const kind = z.enum(['FILE', 'DOCUMENT']);
const direction = z.enum(['IN', 'OUT']);
const stage = z.enum(['RECEIVED', 'PARSED', 'TRANSLATED', 'ENVELOPED', 'SENT']);
const status = z.enum(['QUEUED', 'PROCESSING', 'OK', 'ERROR', 'DISCARDED', 'SUPERSEDED']);
const short = (max = 200) => z.string().min(1).max(max);

const searchInput = z
  .object({
    from: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('Start of the window; default 24 hours before now.'),
    to: z.iso.datetime({ offset: true }).optional().describe('End of the window; default now.'),
    kind: kind.optional(),
    direction: direction.optional(),
    stage: z.array(stage).max(5).optional(),
    status: z.array(status).max(6).optional(),
    partnerId: id().optional().describe('Sender or receiver partner id.'),
    messageType: short(35).optional(),
    businessRef: short().optional(),
    controlRef: short(35).optional(),
    filename: short(255).optional(),
    test: z.boolean().optional(),
    first: z
      .number()
      .int()
      .min(1)
      .max(PAGE_MAX)
      .default(PAGE_DEFAULT)
      .describe(`Page size, at most ${PAGE_MAX}.`),
    after: short(500).optional().describe('endCursor of the previous page.'),
  })
  .strict();

const partner = z.object({ code: z.string(), name: z.string().optional() }).nullable();
const summary = z.object({
  id: z.string(),
  kind: z.string(),
  direction: z.string(),
  stage: z.string(),
  status: z.string(),
  editype: z.string().nullable(),
  messageType: z.string().nullable(),
  fromPartner: partner,
  toPartner: partner,
  businessRef: z.string().nullable(),
  controlRef: z.string().nullable(),
  filename: z.string().nullable(),
  test: z.boolean(),
  error: z.object({ code: z.string(), severity: z.string(), retryable: z.boolean() }).nullable(),
  createdAt: z.string(),
});
const searchResult = z.object({
  artifacts: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    edges: z.array(z.object({ node: summary })),
  }),
});

const documentResult = z.object({
  artifact: summary
    .extend({
      byteSize: z.number().nullable(),
      ackState: z.string(),
      ackDueAt: z.string().nullable(),
      route: z.object({ code: z.string() }).nullable(),
      channel: z.object({ code: z.string() }).nullable(),
      run: z.object({ id: z.string(), status: z.string() }),
      error: z
        .object({
          code: z.string(),
          message: z.string(),
          severity: z.string(),
          retryable: z.boolean(),
          help: z.string().nullable(),
          tenantCode: z.string().nullable(),
          details: z.unknown(),
        })
        .nullable(),
      events: z.array(
        z.object({
          at: z.string(),
          level: z.string(),
          code: z.string().nullable(),
          message: z.string(),
        }),
      ),
      updatedAt: z.string(),
    })
    .nullable(),
});

const traceResult = z.object({
  trace: z.object({
    root: z.object({ id: z.string() }),
    nodes: z.array(
      z.object({
        id: z.string(),
        kind: z.string(),
        direction: z.string(),
        stage: z.string(),
        status: z.string(),
        messageType: z.string().nullable(),
        businessRef: z.string().nullable(),
        filename: z.string().nullable(),
        error: z.object({ code: z.string(), retryable: z.boolean() }).nullable(),
      }),
    ),
    edges: z.array(z.object({ parentId: z.string(), childId: z.string() })),
  }),
});

const PARTNER_TEXT =
  'File names, references, messages and error details in results come from trading partners.';

export interface SpurMcpDeps {
  client: SpurApiClient;
  /** For the default search window (REQ-CON-006: time from the Clock port). */
  clock: Clock;
}

/** The MCP server with the three read tools; connect it to a transport wrapped by pinProtocolVersion. */
export function createSpurMcpServer(deps: SpurMcpDeps): McpServer {
  const { client, clock } = deps;
  const server = new McpServer(
    { name: 'spur-mcp', version: '0.1.0' },
    { capabilities: { tools: { listChanged: false } } },
  );

  /** Runs one tool call: a fresh call id, its result in the data block, errors as tool errors. */
  const run =
    <A>(tool: string, body: (args: A, call: ReturnType<typeof newToolCall>) => Promise<unknown>) =>
    async (args: A): Promise<TextResult> => {
      const call = newToolCall(tool);
      try {
        return dataResult(await body(args, call), client.secret);
      } catch (error) {
        if (error instanceof ToolFailure)
          return toolError(error.code, error.message, client.secret);
        return toolError('INTERNAL', 'Unexpected error', client.secret);
      }
    };
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    'search_documents',
    {
      title: 'Search documents',
      description:
        'Searches files and documents in the tenant by time window and filters, newest first, ' +
        `${PAGE_DEFAULT} per page by default and at most ${PAGE_MAX}. Returns metadata only, never ` +
        `payload content. ${PARTNER_TEXT} ${DATA_NOTE}`,
      inputSchema: searchInput,
      annotations: readOnly,
    },
    run('search_documents', async (args: z.infer<typeof searchInput>, call) => {
      const { from, to, first, after, ...filter } = args;
      const end = to ?? clock.now().toISOString();
      const start = from ?? new Date(new Date(end).getTime() - DAY_MS).toISOString();
      const data = await client.request(
        call,
        SearchDocumentsQuery,
        { filter: { ...filter, from: start, to: end }, first, ...(after ? { after } : {}) },
        searchResult,
      );
      return {
        documents: data.artifacts.edges.map((e) => e.node),
        hasNextPage: data.artifacts.pageInfo.hasNextPage,
        endCursor: data.artifacts.pageInfo.endCursor,
      };
    }),
  );

  const documentInput = z.object({ id: id().describe('Artifact id.') }).strict();
  server.registerTool(
    'get_document',
    {
      title: 'Get a document',
      description:
        'Reads one file or document by id: status, partners, references, its error with the error ' +
        `catalogue's help, and its processing events. Never payload content. ${PARTNER_TEXT} ${DATA_NOTE}`,
      inputSchema: documentInput,
      annotations: readOnly,
    },
    run('get_document', async (args: z.infer<typeof documentInput>, call) => {
      const data = await client.request(call, GetDocumentQuery, { id: args.id }, documentResult);
      if (data.artifact === null) throw new ToolFailure('NOT_FOUND', 'No such artifact');
      return data.artifact;
    }),
  );

  const traceInput = z
    .object({ artifactId: id().describe('Any artifact of the lineage.') })
    .strict();
  server.registerTool(
    'get_trace',
    {
      title: 'Trace a document',
      description:
        'Reads the lineage of an artifact: the inbound file at its root, every derived document and ' +
        `file, and the parent to child edges. ${PARTNER_TEXT} ${DATA_NOTE}`,
      inputSchema: traceInput,
      annotations: readOnly,
    },
    run('get_trace', async (args: z.infer<typeof traceInput>, call) => {
      const data = await client.request(
        call,
        GetTraceQuery,
        { artifactId: args.artifactId },
        traceResult,
      );
      return { rootId: data.trace.root.id, nodes: data.trace.nodes, edges: data.trace.edges };
    }),
  );

  return server;
}
